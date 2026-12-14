import { expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { HttpMcpDriver } from '../src/app/devices/http-mcp-driver.ts'
import type { OperatorDevicesView, PersonalView } from '../src/app/portal-types.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { MemoryLanNetwork } from '../src/infra/lan-discovery.ts'
import type { VoiceSpeechProvider } from '../src/sources/voice.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const alice = 'lan-alice'
const bob = 'lan-bob'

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
    throw new Error(`Timed out waiting for WebSocket message; seen: ${JSON.stringify(this.controlMessages)}`)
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

  const transcribedPcmLengths: number[] = []
  const voiceSpeech: VoiceSpeechProvider = {
    transcribe: async pcm => {
      transcribedPcmLengths.push(pcm.byteLength)
      return '把客厅空调调到 24 度并在我的屏幕上显示提醒'
    },
    synthesize: async text => Buffer.alloc(1280, text.length % 127), // 2 frames (40ms) of deterministic 16kHz PCM
  }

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
    voiceSpeech,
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

    // 5. Voice conversation over binary 16kHz PCM -> VAD -> ASR -> CoNest private router -> Ticket worker -> MCP Tools!
    terminal.sendJson({ type: 'format', encoding: 'pcm_s16le', rate: 16000, channels: 1 })
    // Send 4 high-energy speech frames (80ms) followed by 12 silence frames (240ms >= 200ms vadSilenceMs) to trigger VAD flush.
    for (let i = 0; i < 4; i++) terminal.sendPcm(makeSpeechFrame(3500))
    for (let i = 0; i < 12; i++) terminal.sendPcm(makeSpeechFrame(0))

    await expect.poll(() => transcribedPcmLengths.length, { timeout: 5000 }).toBe(1)
    await terminal.waitForMessage(m => m.type === 'voice_state' && m.state === 'thinking')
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
    await terminal.waitForMessage(m => m.type === 'tool_progress' && m.text === '正在调节客厅空调并同步提醒')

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

    // Complete Alice's ticket so Bob's queued worker starts, AND verify voice reply streams back to Alice's terminal!
    await host.runTool(aliceWorker, 'orchestrator_report', { state: 'ready', summary: '客厅空调已调至 24 度，屏幕已显示提醒。', human_action: null })
    workerIdle(host, aliceWorker)
    await host.runtime.idle()
    await host.runTool(aliceRouterId, 'orchestrator_reply', {
      ticket_id: aliceTicketId,
      purpose: 'result',
      text: '已为你把客厅空调调到 24 度，并在屏幕显示提醒。',
    })
    await terminal.waitForMessage(m => m.type === 'subtitle' && m.text.includes('24 度'))
    await terminal.waitForMessage(m => m.type === 'voice_state' && m.state === 'turn_complete')
    expect(terminal.receivedPcm.reduce((sum, b) => sum + b.byteLength, 0)).toBe(1280)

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
    await host.stop()
  }
}, 25_000)
