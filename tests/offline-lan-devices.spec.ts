import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { HttpMcpDriver } from '../src/app/devices/http-mcp-driver.ts'
import type { OperatorDevicesView, PersonalView } from '../src/app/portal-types.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { MemoryLanNetwork } from '../src/infra/lan-discovery.ts'
import type { AcousticUtterance } from '../src/sources/voice/analysis.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const alice = 'lan-alice'
const bob = 'lan-bob'

it('uses the configured HTTPS proxy for a GPT-Live WebSocket', async () => {
  let target: string | undefined
  const proxy = createHttpServer()
  proxy.on('connect', (request, socket) => {
    target = request.url
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  try {
    const port = (proxy.address() as { port: number }).port
    const transport = new URL('../src/sources/voice/live.ts', import.meta.url)
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      import { streamLive } from ${JSON.stringify(transport.href)}
      await new Promise(resolve => streamLive({ url: 'wss://voice.invalid/v1/live/sessions', apiKey: 'offline-live-key',
        voice: 'marin', instructions: '', history: [], pcm: Buffer.alloc(0), signal: new AbortController().signal,
        onAudio() {}, onCaption() {}, onDelegation() {}, onError: resolve }))
    `], { env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: `http://127.0.0.1:${port}` }, timeout: 3000 })
    expect(target).toBe('voice.invalid:443')
  } finally {
    await new Promise<void>(resolve => proxy.close(() => resolve()))
  }
})

it('isolates a failed LAN listener and opens it again through the running backend', async () => {
  const collision = createServer()
  await new Promise<void>(resolve => collision.listen(0, '127.0.0.1', resolve))
  const port = (collision.address() as { port: number }).port
  const host = await startRuntime(undefined, { lan: { host: '127.0.0.1', port, advertise: false } })
  try {
    expect(host.runtime.health.runtime?.state).toBe('ready')
    expect(host.runtime.health.lan?.state).toBe('error')
    expect((await host.registration('POST', 'api/devices/gateway', { enabled: false })).status).toBe(200)
    await new Promise<void>(resolve => collision.close(() => resolve()))
    expect((await host.registration('POST', 'api/devices/gateway', { enabled: true })).status).toBe(200)
    const response = await fetch(`http://127.0.0.1:${port}/lan/info`)
    expect(await response.json()).toMatchObject({ serverId: host.runtime.devices.serverId })
    expect(host.runtime.health.runtime?.state).toBe('ready')
  } finally {
    if (collision.listening) collision.close()
    await host.stop()
  }
})

it('keeps Feishu work running with preset, disabled or unavailable GPT-Live configuration', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'conest-voice-disabled-'))
  vi.stubEnv('OPENAI_API_KEY_FILE', join(stateDir, 'absent-key'))
  vi.stubEnv('OPENAI_API_KEY', 'offline-legacy-key')
  vi.stubEnv('CONEST_VOICE_MODELS', join(stateDir, 'absent-models'))
  let host: Host | undefined
  try {
    host = await startRuntime(store => {
      const settings = store.settings()
      store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 }, sources: { ...settings.sources,
        voice: { enabled: false, config: { wakeNames: '小助手', liveDevices: [{ deviceId: 'dev-0000000000000001' }] } } } })
    }, { stateDir, portal: true, lan: { host: '127.0.0.1', port: 0, advertise: false } })
    const { runtime } = host
    const lanUrl = runtime.lanGateway!.url
    expect(runtime.health.voice?.state).toBe('paused')
    expect(runtime.sources.instance('voice')?.config.liveDevices).toEqual([{ deviceId: 'dev-0000000000000001' }])

    const first = await host.acceptedTicket(feishu('4201', '@bot 处理第一张验证单'))
    const worker = host.agents.get(first.sessionId)
    expect(worker).toBeDefined()
    const master = host.agents.get(runtime.masterId)!
    const evalConfig = runtime.store.settings().eval

    expect((await host.registration('POST', 'api/devices/voice', { enabled: true })).status).toBe(200)
    expect(runtime.health.voice?.state).toBe('error')
    expect(runtime.health.runtime?.state).toBe('ready')
    const { body: { problems } } = await host.api('GET', 'overview')
    expect(problems).toContainEqual(expect.objectContaining({ kind: 'source-error', source: expect.objectContaining({ id: 'voice' }) }))
    expect(problems).not.toContainEqual(expect.objectContaining({ kind: 'runtime-error', name: 'voice' }))
    expect(runtime.lanGateway?.url).toBe(lanUrl)
    expect(runtime.store.settings().eval).toEqual(evalConfig)
    expect(host.agents.get(first.sessionId)).toBe(worker)
    const second = await host.acceptedTicket(feishu('4202', '@bot 处理第二张验证单'))
    expect(host.agents.has(second.sessionId)).toBe(false)

    expect((await host.registration('POST', 'api/devices/voice', { enabled: false })).status).toBe(200)
    expect(runtime.health.voice?.state).toBe('paused')
    expect(master.inject.mock.calls.some(([message]) => message.content.some(part =>
      part.type === 'text' && part.text.includes('"settings_saved":"source:voice"')))).toBe(false)
    await host.runTool(first.sessionId, 'orchestrator_report', { state: 'ready', summary: '验证完成', human_action: null })
    workerIdle(host, first.sessionId)
    await runtime.idle()
    expect(runtime.store.tickets.get(first.ticket.id)?.ended?.outcome).toBe('completed')
    expect(host.agents.has(second.sessionId)).toBe(true)
  } finally {
    try { await host?.stop() } finally { vi.unstubAllEnvs(); rmSync(stateDir, { recursive: true, force: true }) }
  }
})

it('routes addressed room speech through GPT-Live and recovers independent guest tickets and pickup access', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'conest-voice-'))
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const calls: { events: Record<string, any>[]; socket: WebSocket }[] = []
  upstream.on('connection', socket => {
    const index = calls.length, events: Record<string, any>[] = []
    calls.push({ events, socket })
    const send = (event: unknown) => socket.send(JSON.stringify(event))
    let answered = false
    socket.on('message', raw => {
      const event = JSON.parse(raw.toString())
      events.push(event)
      if (event.type === 'session.start') send({ type: 'session.started', session: { id: `live-${index}` } })
      if (event.type === 'session.close') send({ type: 'session.closed' })
      if (event.type !== 'session.input_audio.append' || answered) return
      answered = true
      if (index === 0) {
        const silence = { type: 'session.output_audio.delta', delta: makeSpeechFrame(0).toString('base64') }
        send(silence)
        send({ type: 'session.output_transcript.delta', delta: '您需要哪种格式？' })
        send({ type: 'session.output_audio.delta', delta: makeSpeechFrame(6000).toString('base64') })
        const keepStreaming = setInterval(() => send(silence), 20)
        socket.once('close', () => clearInterval(keepStreaming))
      } else {
        const delegated = { type: 'session.delegation.created', delegation: { id: `del-${index}`, target: 'client' } }
        send(delegated); send(delegated)
      }
    })
  })
  await new Promise<void>(resolve => upstream.once('listening', resolve))

  let host: Host | undefined, terminal: SimulatedVoiceTerminal | undefined
  const pending: Array<() => Promise<AcousticUtterance[]>> = []
  let analyzed = 0, capturesClosed = 0
  const options = { stateDir, portal: true, lan: true, voiceFrameIntervalMs: 0,
    voiceAnalyzer: () => ({ analyze: async () => { analyzed++; return pending.shift()!() }, close: () => { capturesClosed++ } }),
    voiceLiveEndpoint: `ws://127.0.0.1:${(upstream.address() as { port: number }).port}/v1/live/sessions`, voiceLiveKey: () => 'offline-live-key' }
  try {
    host = await startRuntime(store => {
      const settings = store.settings()
      store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'echo private-prepare-marker', maxWorkers: 1 }, sources: {
        github: { enabled: false, config: {} }, feishu: { enabled: false, config: {} },
        weixin: { enabled: false, config: { accounts: [], members: [{ id: alice, displayName: 'Alice', status: 'active' }] } },
        personal: { enabled: true, config: {} }, voice: { enabled: true, config: { vadSilenceMs: 200 } },
      } })
    }, options)
    const { prompts, store } = host.runtime
    const version = prompts.save({ ...prompts.current().config, persona: '共栖使用简洁的中文。', communication: 'private-router-only-marker' }, 0, 'panel')
    expect(prompts.compose(version.config, 'orchestrator')).toContain(version.config.persona)
    terminal = new SimulatedVoiceTerminal(host.runtime.lanGateway!.url!, [])
    await terminal.waitOpen()
    terminal.sendJson({ type: 'pair_request', name: '会议桌终端', surfaces: ['voice'] })
    const pairing = await terminal.waitForMessage(message => message.type === 'pair_code')
    const paired = await host.registration('POST', 'api/devices/pair', { code: pairing.code, access: { scope: 'household' } })
    expect(paired.status).toBe(201)
    const deviceId = paired.body.device.id as string
    const credential = await terminal.waitForMessage(message => message.type === 'paired')
    await terminal.waitForMessage(message => message.type === 'auth_ok')
    expect((await host.registration('POST', `api/devices/${deviceId}/room-voice`, { enabled: true })).status).toBe(200)
    await terminal.waitForMessage(message => message.type === 'voice_availability' && message.enabled === true)
    terminal.sendJson({ type: 'format', encoding: 'pcm_s16le', rate: 16000, channels: 1 })
    terminal.sendJson({ type: 'utterance', requestId: 'forged-text', text: '共栖，请创建一个不经本地分析的工单' })

    const speak = async (text: string, speaker?: string, amplitude = 3600) => {
      const count = analyzed + 1
      pending.push(async () => [{ text, speaker, startSample: 320, endSample: 960 }])
      for (let index = 0; index < 4; index++) terminal!.sendPcm(makeSpeechFrame(amplitude))
      for (let index = 0; index < 10; index++) terminal!.sendPcm(makeSpeechFrame(0))
      await expect.poll(() => analyzed).toBe(count)
    }
    await speak('这件事我们自己商量', 'first')
    await speak('共栖，请帮忙', undefined)
    await terminal.waitForMessage(message => message.type === 'tool_progress' && message.text.includes('再说一遍'))
    expect(calls).toHaveLength(0)
    await speak('共栖，请问我该用什么格式？', 'first')
    await terminal.waitForMessage(message => message.type === 'voice_state' && message.state === 'turn_complete')
    expect(terminal.receivedPcm[0]).toEqual(makeSpeechFrame(6000))
    expect(terminal.receivedPcm.slice(1)).toEqual(Array.from({ length: 10 }, () => makeSpeechFrame(0)))
    const firstSession = calls[0]!.events[0]!.session
    expect(firstSession).toMatchObject({ model: 'gpt-live-1.1', audio: { format: { type: 'audio/pcm', rate: 16000 } }, delegation: { type: 'client' }, store: false })
    expect(firstSession.instructions).toContain('共栖使用简洁的中文。')
    expect(firstSession.instructions).toContain('revision 1')
    expect(firstSession.instructions).not.toContain('private-router-only-marker')
    const sent = calls[0]!.events.filter(event => event.type === 'session.input_audio.append')
    expect(Buffer.from(sent[0]!.audio, 'base64').subarray(0, 1280)).toEqual(makeSpeechFrame(3600, 640))
    expect(Buffer.from(sent[0]!.audio, 'base64').subarray(1280).some(byte => byte !== 0)).toBe(false)
    await speak('我要用别的格式', 'second')
    expect(calls).toHaveLength(1)

    const guestApi = (pickup: URL, action: string, cookie?: string, value?: unknown) => fetch(
      `${host!.runtime.portalServer!.origin}${pickup.pathname}api/${action}`, { method: value ? 'POST' : 'GET',
        headers: { 'x-conest-request': '1', ...cookie ? { cookie } : {}, ...value ? { 'content-type': 'application/json' } : {} },
        body: value ? JSON.stringify(value) : undefined })
    async function file(text: string, speaker: string, index: number) {
      await speak(text, speaker)
      await expect.poll(() => terminal!.controlMessages.filter(message => message.type === 'voice_pickup').length).toBe(index)
      const pickup = new URL(terminal!.controlMessages.filter(message => message.type === 'voice_pickup')[index - 1]!.url)
      const code = new URLSearchParams(pickup.hash.slice(1)).get('code')!
      const exchange = await guestApi(pickup, 'exchange', undefined, { code })
      expect(exchange.status).toBe(200)
      const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
      expect((await guestApi(pickup, 'exchange', undefined, { code })).status).toBe(401)
      expect(await (await guestApi(pickup, 'state', cookie)).json()).toMatchObject({ text, status: 'received' })
      expect(terminal!.controlMessages.filter(message => message.type === 'tool_progress' && message.text.startsWith('已接单'))).toHaveLength(index - 1)
      await host!.runtime.idle()
      const candidate = host!.deliveries.mock.calls.findLast(([message]) => {
        const card = JSON.parse(message.text)
        return card.kind === 'candidate' && card.text === text
      })?.[0]
      expect(candidate).toBeDefined()
      const triggerId = JSON.parse(candidate!.text).trigger_id as string
      const result = await host!.runTool(candidate!.sessionId, 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: triggerId,
        title: `访客任务 ${index}`, worktree_name: `voice-task-${index}`, acknowledgement: '已接单' }] })
      const ticketId = (result.results as { ticket: { ticket_id: string } }[])[0]!.ticket.ticket_id
      await expect.poll(() => terminal!.controlMessages.filter(message => message.type === 'tool_progress' && message.text.startsWith('已接单')).length).toBe(index)
      return { pickup, cookie, router: candidate!.sessionId, ticketId, triggerId }
    }
    const first = await file('请帮我起草一份 Markdown 会议议程', 'first', 1)
    const second = await file('共栖，帮我整理一份参观清单', 'second', 2)
    expect(calls).toHaveLength(3)
    expect(terminal.controlMessages.filter(message => message.type === 'voice_speaker').map(message => message.label))
      .toEqual(['发言人 1', '发言人 1', '发言人 2'])
    expect(terminal.controlMessages.filter(message => message.type === 'voice_pickup').every(message => message.qr?.startsWith('data:image/png;base64,'))).toBe(true)
    expect(calls[1]!.events[0]!.session.input).toMatchObject([{ role: 'user' }, { role: 'assistant', content: [{ text: '您需要哪种格式？' }] }])
    expect(calls[2]!.events[0]!.session.input).toBeUndefined()
    expect(first.router).not.toBe(second.router)
    await expect(host.runTool(first.router, 'orchestrator_read', { resource: `ticket/${second.ticketId}` })).rejects.toThrow('inaccessible')
    expect(host.tools.get(first.router)?.has('lan_device_call')).toBe(false)
    expect(host.tools.get(first.router)?.has('orchestrator_schedule_create')).toBe(false)
    expect((await guestApi(second.pickup, 'state', first.cookie)).status).toBe(401)
    expect((await guestApi(first.pickup, 'state', second.cookie)).status).toBe(401)
    expect((await fetch(`${host.runtime.portalServer!.origin}/t/${alice}/api/state`, {
      headers: { 'x-conest-request': '1', cookie: first.cookie }, })).status).toBe(401)
    expect(host.runtime.portal.personal(alice).tasks).toEqual([])
    expect(store.tickets.list()).toHaveLength(2)
    expect(store.tickets.list().every(ticket => ticket.execution?.directory.startsWith(join(stateDir, 'guest-work')))).toBe(true)
    expect(host.subprocess.spawn.mock.calls.some(([spec]) => spec.argv.includes('echo private-prepare-marker'))).toBe(false)
    expect(store.read.recentTriggers(0, 100).filter(trigger => trigger.source === 'voice')).toHaveLength(2)
    await host.runtime.idle()
    expect(host.runtime.executor.activeCount()).toBe(1)

    let finishAnalysis: (spans: AcousticUtterance[]) => void = () => {}
    pending.push(() => new Promise(resolve => { finishAnalysis = resolve }))
    const expected = analyzed + 1
    terminal.sendPcm(makeSpeechFrame(3900))
    for (let index = 0; index < 10; index++) terminal.sendPcm(makeSpeechFrame(0))
    await expect.poll(() => analyzed).toBe(expected)
    expect((await host.registration('POST', 'api/devices/voice', { enabled: false })).status).toBe(200)
    await terminal.waitForMessage(message => message.type === 'voice_availability' && !message.enabled && message.generation > 1)
    finishAnalysis([{ text: '共栖，帮我创建关闭后的工单', speaker: 'other', startSample: 0, endSample: 100 }])
    expect(capturesClosed).toBe(1)
    await expect.poll(() => calls[2]!.events.some(event => event.type === 'session.close')).toBe(true)
    expect(calls).toHaveLength(3)
    expect(host.runtime.executor.activeCount()).toBe(1)
    expect((await host.registration('POST', 'api/devices/gateway', { enabled: false })).status).toBe(200)
    expect(host.runtime.lanGateway?.url).toBeUndefined()
    const serverId = host.runtime.devices.serverId
    await host.stop()
    host = undefined

    host = await startRuntime(undefined, options)
    await host.runtime.idle()
    expect(host.runtime.devices.serverId).toBe(serverId)
    expect(host.runtime.lanGateway?.url).toBeUndefined()
    expect(host.runtime.sources.instance('voice')?.enabled).toBe(false)
    expect(host.runtime.executor.activeCount()).toBe(1)
    const [working, queued] = host.agents.get(workerSessionId(first.ticketId))?.status === 'running' ? [first, second] : [second, first]
    const firstWorker = workerSessionId(working.ticketId), secondWorker = workerSessionId(queued.ticketId)
    const receivedAnswer = (worker: string, text: string) => host!.deliveries.mock.calls.some(([message]) =>
      message.sessionId === worker && message.text.startsWith('{') && JSON.parse(message.text).text === text)
    const question = '议程需要多长时间？'
    await host.runTool(firstWorker, 'orchestrator_report', { state: 'progress', summary: '等待发言人补充', human_action: question })
    workerIdle(host, firstWorker)
    await host.runtime.idle()
    expect(await (await guestApi(working.pickup, 'state', working.cookie)).json()).toMatchObject({ ticket: { id: working.ticketId, question } })
    const answer = { requestId: 'guest-answer', text: '安排 45 分钟' }
    expect((await guestApi(working.pickup, 'answer', working.cookie, answer)).status).toBe(202)
    expect((await guestApi(working.pickup, 'answer', queued.cookie, answer)).status).toBe(401)
    expect(receivedAnswer(firstWorker, answer.text)).toBe(false)
    await host.runTool(secondWorker, 'orchestrator_report', { state: 'ready', summary: '排队访客的结果', human_action: null })
    workerIdle(host, secondWorker)
    await expect.poll(() => receivedAnswer(firstWorker, answer.text), { timeout: 8000 }).toBe(true)
    expect(receivedAnswer(secondWorker, answer.text)).toBe(false)
    await host.runTool(firstWorker, 'orchestrator_report', { state: 'ready', summary: '补充回答后的结果', human_action: null })
    expect((await guestApi(working.pickup, 'answer', working.cookie, answer)).status).toBe(202)
    expect(await (await guestApi(working.pickup, 'state', working.cookie)).json()).toMatchObject({ status: 'ended', ticket: { summary: '补充回答后的结果', ended: 'completed' } })
    expect(await (await guestApi(queued.pickup, 'state', queued.cookie)).json()).toMatchObject({ status: 'ended', ticket: { summary: '排队访客的结果', ended: 'completed' } })

    expect((await host.registration('POST', 'api/devices/gateway', { enabled: true })).status).toBe(200)
    terminal = new SimulatedVoiceTerminal(host.runtime.lanGateway!.url!, [], credential.token)
    expect(await terminal.waitForMessage(message => message.type === 'auth_ok')).toMatchObject({ deviceId })
    await terminal.waitForMessage(message => message.type === 'voice_availability' && !message.enabled)
    expect((await host.registration('POST', 'api/devices/voice', { enabled: true, groupWork: false })).status).toBe(200)
    await terminal.waitForMessage(message => message.type === 'voice_availability' && message.enabled)
    terminal.sendJson({ type: 'format', encoding: 'pcm_s16le', rate: 16000, channels: 1 })
    await speak('共栖，请帮我准备第三份材料', 'third')
    await expect.poll(() => calls[3]?.events.some(event => event.type === 'session.commentary.append' && event.content.includes('个人空间'))).toBe(true)
    expect(host.runtime.store.tickets.list()).toHaveLength(2)
  } finally {
    terminal?.close()
    try { await host?.stop() } finally {
      for (const socket of upstream.clients) socket.terminate()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
      rmSync(stateDir, { recursive: true, force: true })
    }
  }
}, 20_000)

function workerIdle(host: Host, sessionId: string): void {
  const agent = host.agents.get(sessionId)!
  agent.status = 'idle'
  host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}

function makeSpeechFrame(amplitude: number, samples = 320): Buffer {
  const buf = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2)
  }
  return buf
}

class SimulatedVoiceTerminal {
  readonly ws: WebSocket
  readonly controlMessages: Record<string, any>[] = []
  readonly receivedPcm: Buffer[] = []
  readonly invokedTools: { name: string; arguments: Record<string, unknown> }[] = []
  closeCode?: number
  private toolsCatalog: Record<string, unknown>[]

  constructor(url: string, tools: Record<string, unknown>[], bearerToken?: string) {
    this.toolsCatalog = tools
    this.ws = new WebSocket(url, bearerToken ? { headers: { authorization: `Bearer ${bearerToken}` } } : undefined)
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.receivedPcm.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
        return
      }
      const msg = JSON.parse(data.toString()) as Record<string, any>
      this.controlMessages.push(msg)
      if (msg.type === 'mcp' && msg.payload?.id !== undefined) {
        const { id, method, params } = msg.payload
        if (method === 'tools/list') {
          this.sendJson({ type: 'mcp', payload: { jsonrpc: '2.0', id, result: { tools: this.toolsCatalog } } })
        } else if (method === 'tools/call') {
          this.invokedTools.push({ name: params.name, arguments: params.arguments ?? {} })
          this.sendJson({
            type: 'mcp',
            payload: {
              jsonrpc: '2.0',
              id,
              result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, echoed: params.arguments }) }], isError: false },
            },
          })
        }
      }
    })
    this.ws.on('close', code => { this.closeCode = code })
  }

  async waitOpen(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise<void>((resolve, reject) => {
      this.ws.once('open', () => resolve())
      this.ws.once('error', reject)
    })
  }

  sendJson(payload: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(payload))
  }

  sendPcm(frame: Buffer): void {
    this.ws.send(frame, { binary: true })
  }

  async waitForMessage(predicate: (msg: Record<string, any>) => boolean, timeoutMs = 5000): Promise<Record<string, any>> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = this.controlMessages.find(predicate)
      if (found) return found
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    throw new Error(`Timed out waiting for WebSocket message; seen: ${this.controlMessages.map(message => message.type).join(', ')}`)
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close()
    }
  }
}

it('discovers CoNest and smart appliances via mDNS, pairs a voice terminal, enforces multi-tenant MCP tool isolation, and revokes on suspension', async () => {
  const lanNet = new MemoryLanNetwork()
  const serverMdns = lanNet.createNode({ defaultHost: '127.0.0.1', defaultAddresses: ['127.0.0.1'] })
  const clientMdns = lanNet.createNode({ defaultHost: '127.0.0.1', defaultAddresses: ['127.0.0.1'] })
  const smartHomeMdns = lanNet.createNode({ defaultHost: 'smart-hub.local', defaultAddresses: ['192.168.50.10'] })

  // Mock outbound HTTP MCP smart-home appliance (simulating Home Assistant MCP Server on the LAN with DHCP IP drift).
  const applianceCalls: { url: string; method: string; params: any }[] = []
  const httpMcp = new HttpMcpDriver(async (input, init) => {
    const url = String(input)
    const rpc = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params: any }
    applianceCalls.push({ url, method: rpc.method, params: rpc.params })
    if (rpc.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2024-11-05' } }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (rpc.method === 'tools/list') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [
            {
              name: 'climate.get_state',
              description: 'Read living room temperature and AC mode',
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'climate.set_temperature',
              description: 'Set living room AC target temperature',
              inputSchema: {
                type: 'object',
                properties: { celsius: { type: 'number', minimum: 16, maximum: 30 } },
                required: ['celsius'],
              },
            },
          ],
        },
      }), { headers: { 'content-type': 'application/json' } })
    }
    if (rpc.method === 'tools/call') {
      return new Response(`event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ applied: rpc.params, endpoint: url }) }] },
      })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response('Method not found', { status: 404 })
  })

  const liveUpstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const liveCalls: Record<string, any>[][] = []
  liveUpstream.on('connection', socket => {
    const events: Record<string, any>[] = []
    liveCalls.push(events)
    const send = (event: unknown) => socket.send(JSON.stringify(event))
    let delegated = false
    socket.on('message', raw => {
      const event = JSON.parse(raw.toString())
      events.push(event)
      if (event.type === 'session.start') send({ type: 'session.started', session: { id: `private-live-${liveCalls.length}` } })
      if (event.type === 'session.close') send({ type: 'session.closed' })
      if (event.type === 'session.input_audio.append' && !delegated) {
        delegated = true
        send({ type: 'session.delegation.created', delegation: { id: `del-private-${liveCalls.length}`, target: 'client' } })
      }
    })
  })
  await new Promise<void>(resolve => liveUpstream.once('listening', resolve))
  const analyzedPcmLengths: number[] = []

  const host = await startRuntime(store => {
    const settings = store.settings()
    store.saveSettings({
      ...settings,
      sources: {
        github: { enabled: false, config: {} },
        feishu: { enabled: false, config: {} },
        qq: { enabled: false, config: {} },
        weixin: {
          enabled: false,
          config: {
            accounts: [],
            members: [
              { id: alice, displayName: 'Alice', status: 'active' },
              { id: bob, displayName: 'Bob', status: 'active' },
            ],
          },
        },
        personal: { enabled: true, config: {} },
        voice: { enabled: true, config: { vadRmsThreshold: 400, vadSilenceMs: 200, maxUtteranceMs: 10000 } },
      },
      executor: { ...settings.executor, maxWorkers: 1 },
    })
  }, {
    portal: true,
    lan: true,
    lanDiscovery: serverMdns,
    httpMcp,
    voiceAnalyzer: () => ({
      analyze: async pcm => {
        analyzedPcmLengths.push(pcm.byteLength)
        return [{ text: '共栖，把客厅空调调到 24 度并在我的屏幕上显示提醒', speaker: 'alice', startSample: 0, endSample: Math.min(640, pcm.byteLength / 2) }]
      },
      close: () => {},
    }),
    voiceLiveEndpoint: `ws://127.0.0.1:${(liveUpstream.address() as { port: number }).port}/v1/live/sessions`,
    voiceLiveKey: () => 'offline-live-key',
    voiceFrameIntervalMs: 0,
  })

  const terminals: SimulatedVoiceTerminal[] = []
  try {
    // 1. Verify Android/peer client discovers CoNest's `_conest._tcp.local.` advertisement via mDNS.
    const discoveredCoNest: { port: number; txt: Record<string, string> }[] = []
    const stopWatch = clientMdns.watch({ type: '_conest._tcp.local.' }, event => {
      if (event.kind === 'up') discoveredCoNest.push({ port: event.peer.port, txt: { ...event.peer.txt } })
    })
    expect(discoveredCoNest).toHaveLength(1)
    expect(discoveredCoNest[0]).toMatchObject({
      port: host.runtime.lanGateway!.port,
      txt: { v: '1', sid: host.runtime.devices.serverId, path: '/lan/ws', tls: '0' },
    })
    stopWatch()

    const wsUrl = `ws://127.0.0.1:${discoveredCoNest[0]!.port}${discoveredCoNest[0]!.txt.path}`

    // 2. Authenticate Alice and Bob in their personal web spaces.
    const origin = host.runtime.portalServer!.origin!
    const portalHttp = (member: string, path: string, cookie = '', method = 'GET', body?: object) =>
      fetch(`${origin}/t/${member}/api/${path}`, {
        method,
        headers: {
          'x-conest-request': '1',
          origin,
          cookie,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    const login = async (member: string) => {
      const link = await host.registration('POST', `api/members/${member}/invite`)
      expect(link.status).toBe(200)
      const invite = new URL(String(link.body.inviteUrl)).hash.slice('#invite='.length)
      const session = await portalHttp(member, 'exchange', '', 'POST', { invite })
      expect(session.status).toBe(200)
      return session.headers.get('set-cookie')!.split(';')[0]!
    }
    const aliceCookie = await login(alice)
    const bobCookie = await login(bob)

    // 3. Unpaired voice-terminal connects, requests 6-digit pairing code, and Alice claims it as her private terminal.
    const initialTools = [
      {
        name: 'self.status.get',
        description: 'Read terminal status',
        readOnly: true,
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'self.screen.show_notice',
        description: 'Show a notice on the pixel screen',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', maxLength: 120 } },
          required: ['text'],
        },
      },
      {
        name: 'self.audio.speak',
        description: 'Proactively speak a voice announcement aloud on the terminal',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', maxLength: 120 } },
          required: ['text'],
        },
      },
    ]
    const terminal = new SimulatedVoiceTerminal(wsUrl, initialTools)
    terminals.push(terminal)
    await terminal.waitOpen()
    const hello = await terminal.waitForMessage(m => m.type === 'hello')
    expect(hello).toMatchObject({ authRequired: true, serverId: host.runtime.devices.serverId })

    terminal.sendJson({ type: 'pair_request', name: 'HUAWEI nova 8 SE', surfaces: ['voice'], tools: initialTools })
    const pairCodeMsg = await terminal.waitForMessage(m => m.type === 'pair_code')
    expect(pairCodeMsg.code).toMatch(/^\d{6}$/)

    // Invalid code is rejected cleanly.
    expect((await portalHttp(bob, 'devices/pair', bobCookie, 'POST', { code: '000000' })).status).toBe(404)

    // Alice claims the 6-digit code in her personal space.
    const pairRes = await portalHttp(alice, 'devices/pair', aliceCookie, 'POST', {
      code: pairCodeMsg.code,
      displayName: '书房语音终端',
    })
    expect(pairRes.status).toBe(201)
    const pairedMsg = await terminal.waitForMessage(m => m.type === 'paired')
    expect(pairedMsg).toMatchObject({
      displayName: '书房语音终端',
      serverId: host.runtime.devices.serverId,
      token: expect.any(String),
    })
    const privateDeviceId = pairedMsg.deviceId as string
    const deviceToken = pairedMsg.token as string

    // 4. Outbound mDNS smart-home hub discovery + onboarding + DHCP IP/port drift auto-update.
    await smartHomeMdns.publish({
      name: 'HomeAssistant-LivingRoom',
      type: '_home-assistant._tcp',
      port: 8123,
      addresses: ['192.168.50.10'],
      txt: { path: '/mcp_server/http' },
    })
    const adminOverview = await host.registration('GET', 'api/devices')
    expect(adminOverview.status).toBe(200)
    const overviewBody = adminOverview.body as OperatorDevicesView
    expect(overviewBody.discovered).toContainEqual(expect.objectContaining({
      name: 'HomeAssistant-LivingRoom',
      type: 'home-assistant',
      port: 8123,
    }))
    const discoveredKey = overviewBody.discovered[0]!.key

    const onboarded = await host.registration('POST', 'api/devices/outbound', {
      displayName: '客厅家电中枢',
      mdnsKey: discoveredKey,
      access: { scope: 'household', allowControlForAll: true },
    })
    expect(onboarded.status).toBe(201)
    const householdDeviceId = onboarded.body.device.id as string

    // Simulate DHCP reassigning the smart-home hub from 192.168.50.10:8123 -> 192.168.50.88:18123!
    await smartHomeMdns.updatePublished({
      name: 'HomeAssistant-LivingRoom',
      type: '_home-assistant._tcp',
      port: 18123,
      addresses: ['192.168.50.88'],
      txt: { path: '/mcp_server/http' },
    })

    // 5. Full-duplex voice on Alice's paired private terminal -> unified identity resolves `member` -> direct personal escalation!
    terminal.sendJson({ type: 'format', encoding: 'pcm_s16le', rate: 16000, channels: 1 })
    // Legacy plain-text utterance frames must be ignored now that the legacy ASR/text-router voice path is removed.
    terminal.sendJson({ type: 'utterance', requestId: 'legacy-utterance', text: '旧路径直写文本不应生效' })
    // Send 4 high-energy speech frames (80ms) followed by 12 silence frames (240ms >= 200ms vadSilenceMs) to trigger full-duplex turn.
    for (let i = 0; i < 4; i++) terminal.sendPcm(makeSpeechFrame(3500))
    for (let i = 0; i < 12; i++) terminal.sendPcm(makeSpeechFrame(0))

    await expect.poll(() => analyzedPcmLengths.length, { timeout: 5000 }).toBe(1)
    await terminal.waitForMessage(m => m.type === 'voice_state' && m.state === 'thinking')
    await terminal.waitForMessage(m => m.type === 'tool_progress' && m.text.includes('已收到'))
    // Private bound device escalates directly into Alice's personal space (no guest pickup QR required).
    expect(terminal.controlMessages.some(m => m.type === 'voice_pickup')).toBe(false)
    await expect.poll(() => liveCalls[0]?.some(event => event.type === 'session.commentary.append' && event.content.includes('个人空间'))).toBe(true)
    await expect.poll(() => host.deliveries.mock.calls.some(([message]) => {
      const card = JSON.parse(message.text) as { kind: string; text?: string; trigger_id?: string }
      return card.kind === 'candidate' && !!card.text?.includes('把客厅空调调到 24 度') && !!card.trigger_id
    }), { timeout: 5000 }).toBe(true)
    await host.runtime.idle()

    const aliceCandidate = host.deliveries.mock.calls.findLast(([message]) => {
      const card = JSON.parse(message.text) as { kind: string; text?: string; trigger_id?: string }
      return card.kind === 'candidate' && card.text?.includes('把客厅空调调到 24 度') && !!card.trigger_id
    })?.[0]
    expect(aliceCandidate).toBeDefined()
    const aliceRouterId = aliceCandidate!.sessionId
    const aliceTriggerId = JSON.parse(aliceCandidate!.text).trigger_id as string

    const acceptVerdict = await host.runTool(aliceRouterId, 'orchestrator_route', {
      decisions: [{
        kind: 'accept',
        trigger_id: aliceTriggerId,
        title: '调空调并推送屏幕提醒',
        worktree_name: 'ac-and-screen',
        acknowledgement: '正在调节客厅空调并同步提醒',
      }],
    })
    const aliceTicketId = (acceptVerdict.results as any[])[0].ticket.ticket_id as string
    await host.runtime.idle()

    // Also open a ticket for Bob so we can test cross-tenant tool isolation from Bob's worker!
    expect((await portalHttp(bob, 'tasks', bobCookie, 'POST', { requestId: 'bob-task-1', text: '查看家里设备' })).status).toBe(202)
    await host.runtime.idle()
    const bobCandidate = host.deliveries.mock.calls.findLast(([message]) => {
      const card = JSON.parse(message.text) as { kind: string; text?: string; trigger_id?: string }
      return card.kind === 'candidate' && card.text === '查看家里设备' && !!card.trigger_id
    })?.[0]!
    const bobAccept = await host.runTool(bobCandidate.sessionId, 'orchestrator_route', {
      decisions: [{
        kind: 'accept',
        trigger_id: JSON.parse(bobCandidate.text).trigger_id,
        title: '查看家里设备',
        worktree_name: 'bob-devices',
        acknowledgement: '已接单',
      }],
    })
    const bobTicketId = (bobAccept.results as any[])[0].ticket.ticket_id as string
    await host.runtime.idle()

    const aliceWorker = workerSessionId(aliceTicketId)
    const bobWorker = workerSessionId(bobTicketId)

    const voiceSettings = host.runtime.store.settings().sources.voice!
    const setVoice = (enabled: boolean) => host.runtime.settings.save('source:voice', { ...voiceSettings, enabled },
      host.runtime.store.blockRevision('source:voice'), 'panel')
    const beforeToggle = host.runtime.store.tickets.list()
    expect(await setVoice(false)).toMatchObject({ restarting: false })
    await terminal.waitForMessage(m => m.type === 'voice_availability' && m.enabled === false, 1000)
    terminal.sendJson({ type: 'utterance', text: '关闭后不接收的语音', requestId: 'voice-off' })
    for (let i = 0; i < 4; i++) terminal.sendPcm(makeSpeechFrame(3500))
    for (let i = 0; i < 12; i++) terminal.sendPcm(makeSpeechFrame(0))

    // Alice's worker sees BOTH her private voice terminal AND the household appliance.
    const aliceList = await host.runTool(aliceWorker, 'lan_device_list', {}) as { devices: any[] }
    expect(aliceList.devices.map(d => d.deviceId).sort()).toEqual([privateDeviceId, householdDeviceId].sort())

    // Alice's worker calls `self.screen.show_notice` and `self.audio.speak` on her own voice terminal over WebSocket MCP!
    const screenCall = await host.runTool(aliceWorker, 'lan_device_call', {
      device_id: privateDeviceId,
      tool: 'self.screen.show_notice',
      arguments: { text: '客厅空调已设为 24°C' },
    })
    expect(screenCall).toMatchObject({ deviceId: privateDeviceId, tool: 'self.screen.show_notice' })
    const speakCall = await host.runTool(aliceWorker, 'lan_device_call', {
      device_id: privateDeviceId,
      tool: 'self.audio.speak',
      arguments: { text: '空调温度已调整完毕' },
    })
    expect(speakCall).toMatchObject({ deviceId: privateDeviceId, tool: 'self.audio.speak' })
    expect(analyzedPcmLengths).toHaveLength(1)
    expect(host.runtime.store.read.recentTriggers(0, 100).some(trigger => trigger.text.includes('旧路径直写文本不应生效'))).toBe(false)
    expect(host.runtime.store.read.recentTriggers(0, 100).some(trigger => trigger.text.includes('关闭后不接收的语音'))).toBe(false)
    expect(host.runtime.store.tickets.list()).toEqual(beforeToggle)
    expect(await setVoice(true)).toMatchObject({ restarting: false })
    await terminal.waitForMessage(m => m.type === 'voice_availability' && m.enabled === true && m.generation > 1, 1000)
    expect(terminal.ws.readyState).toBe(WebSocket.OPEN)
    expect(terminal.invokedTools).toEqual([
      { name: 'self.screen.show_notice', arguments: { text: '客厅空调已设为 24°C' } },
      { name: 'self.audio.speak', arguments: { text: '空调温度已调整完毕' } },
    ])

    // Alice's worker calls `climate.set_temperature` on the household MCP hub — hitting the DHCP-updated IP 192.168.50.88:18123!
    const acCall = await host.runTool(aliceWorker, 'lan_device_call', {
      device_id: householdDeviceId,
      tool: 'climate.set_temperature',
      arguments: { celsius: 24 },
    }) as any
    expect(JSON.stringify(acCall.result)).toContain('http://192.168.50.88:18123/mcp_server/http')

    // Complete Alice's ticket and verify the durable result lands in Alice's `/t/<memberId>/` personal space (not legacy TTS).
    await host.runTool(aliceWorker, 'orchestrator_report', { state: 'ready', summary: '客厅空调已调至 24 度，屏幕已显示提醒。', human_action: null })
    workerIdle(host, aliceWorker)
    await host.runtime.idle()
    await host.runTool(aliceRouterId, 'orchestrator_reply', {
      ticket_id: aliceTicketId,
      purpose: 'result',
      text: '已为你把客厅空调调到 24 度，并在屏幕显示提醒。',
    })

    // Verify the voice-originated ticket is simultaneously visible in Alice's `/t/<memberId>/` personal space!
    const aliceWebState = await (await portalHttp(alice, 'state', aliceCookie)).json() as PersonalView
    expect(aliceWebState.tasks).toContainEqual(expect.objectContaining({
      id: aliceTicketId,
      title: '调空调并推送屏幕提醒',
      stage: 'ended',
      ended: 'completed',
    }))

    // 6. Cross-tenant isolation: Bob's worker sees ONLY the household appliance, and is REFUSED access to Alice's private terminal!
    const bobList = await host.runTool(bobWorker, 'lan_device_list', {}) as { devices: any[] }
    expect(bobList.devices.map(d => d.deviceId)).toEqual([householdDeviceId])
    await expect(host.runTool(bobWorker, 'lan_device_call', {
      device_id: privateDeviceId,
      tool: 'self.screen.show_notice',
      arguments: { text: '越权推送' },
    })).rejects.toThrow('Unknown or inaccessible LAN device')
    expect((await portalHttp(bob, `devices/${privateDeviceId}`, bobCookie, 'DELETE')).status).toBe(404)

    // 7. OpenClaw-style Capability Pinning: terminal reconnects advertising an unapproved escalated tool `self.system.reboot`.
    terminal.close()
    const escalatedTools = [
      ...initialTools,
      {
        name: 'self.system.reboot',
        description: 'Reboot the terminal device',
        inputSchema: { type: 'object', properties: {} },
      },
    ]
    const reconnected = new SimulatedVoiceTerminal(wsUrl, escalatedTools, deviceToken)
    terminals.push(reconnected)
    await reconnected.waitOpen()
    await reconnected.waitForMessage(m => m.type === 'auth_ok')
    // Wait for `tools/list` roundtrip to populate `pendingTools`.
    await expect.poll(() => host.runtime.devices.listForMember(alice)[0]?.pendingToolsCount).toBe(4)

    // Unapproved `self.system.reboot` is blocked even for Alice's own router until Alice explicitly approves it!
    await expect(host.runTool(aliceRouterId, 'lan_device_call', {
      device_id: privateDeviceId,
      tool: 'self.system.reboot',
      arguments: {},
    })).rejects.toThrow('pending owner/operator approval')

    // Alice approves the updated tool catalog in her personal space -> now callable!
    expect((await portalHttp(alice, `devices/${privateDeviceId}/approve-tools`, aliceCookie, 'POST')).status).toBe(200)
    const rebootResult = await host.runTool(aliceRouterId, 'lan_device_call', {
      device_id: privateDeviceId,
      tool: 'self.system.reboot',
      arguments: {},
    })
    expect(rebootResult).toMatchObject({ deviceId: privateDeviceId, tool: 'self.system.reboot' })

    // 8. Instant revocation when Alice is suspended by the operator!
    host.runtime.portal.status(alice, 'disabled')
    await expect.poll(() => reconnected.closeCode).toBe(4401)

    const revokedAttempt = new SimulatedVoiceTerminal(wsUrl, escalatedTools, deviceToken)
    terminals.push(revokedAttempt)
    const authErr = await revokedAttempt.waitForMessage(m => m.type === 'auth_error')
    expect(authErr.reason).toBe('invalid_or_revoked_token')
  } finally {
    for (const t of terminals) t.close()
    await smartHomeMdns.close()
    await clientMdns.close()
    try { await host.stop() } finally {
      for (const socket of liveUpstream.clients) socket.terminate()
      await new Promise<void>(resolve => liveUpstream.close(() => resolve()))
    }
  }
}, 25_000)
