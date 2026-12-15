/** Native CoNest/DSH test driven by a headless PCM terminal and local model endpoints. */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { readModelRequest } from './mock-http.mjs'

process.umask(0o077)
const repo = resolve(import.meta.dirname, '..')
const dsh = process.env.CONEST_MOCK_DSH_BIN || join(repo, 'containers/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')
assert(existsSync(dsh), 'Install the pinned CLI with npm ci --prefix containers/dsh --ignore-scripts')
assert.equal(JSON.parse(readFileSync(join(dirname(dsh), '../package.json'))).version,
  JSON.parse(readFileSync(join(repo, 'containers/dsh/package.json'))).dependencies['@deepseek-ai/dsh'])
assert(existsSync(join(repo, 'lib/voice-sherpa-worker.js')), 'Run pnpm build first')

const [mode, inputFile, replyFile] = process.argv.slice(2)
assert(!mode || mode === '--live-audio' && inputFile && replyFile, 'Use --live-audio <input.pcm> <reply.wav>')
const liveAudio = mode === '--live-audio'
const actualModels = process.env.CONEST_VOICE_MODELS
if (liveAudio) assert(actualModels, 'Set CONEST_VOICE_MODELS to the installed local voice models')
const started = performance.now(), root = mkdtempSync(join(tmpdir(), 'conest-voice-e2e-'))
const mockKeyFile = process.env.CONEST_VOICE_MOCK_KEY_FILE || join(root, 'openai-api-key')
const stateDir = join(root, 'runtime'), dshDir = join(root, 'dsh'), profile = join(dshDir, 'profiles/voice-mock')
const models = liveAudio ? actualModels : join(root, 'acoustic')
const addon = join(models, 'node_modules/sherpa-onnx-node')
const certificate = join(root, 'pickup.crt'), privateKey = join(root, 'pickup.key')
const persona = 'VOICE_E2E_PUBLIC_PERSONA', privatePrompt = 'VOICE_E2E_PRIVATE_PROMPT'
const opened = [], routed = new Set(), waitingWorkers = new Set()
const usedModels = new Set()
let processHandle, processExit, terminal, operatorOrigin, operatorCookie, portalOrigin, log = '', fixtureError, holdWorkers = true, sequence = 0
let liveKey

const maxWait = 25_000
async function until(check, description) {
  const deadline = Date.now() + maxWait
  let lastError
  while (Date.now() < deadline) {
    if (fixtureError) throw fixtureError
    if (processHandle?.exitCode != null) throw new Error(`DSH exited while waiting for ${description}`)
    try { const result = await check(); if (result) return result } catch (error) { lastError = error }
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? ` (${lastError.message})` : ''}`)
}

const model = createServer(async (incoming, outgoing) => {
  try {
    assert.equal(incoming.url, '/v2/chat/completions')
    const body = await readModelRequest(incoming)
    assert.equal(body.stream, true)
    const isWorker = body.tools?.some(tool => tool.function?.name === 'orchestrator_report')
    assert.equal(body.model, isWorker ? 'hy4' : 'hy4-flash')
    usedModels.add(body.model)
    const content = JSON.stringify(body.messages)
    const requests = new Set([...content.matchAll(/VOICE_CASE_([AB])/g)].map(match => match[1]))
    assert.equal(requests.size, 1, 'A model turn must contain exactly one guest request')
    assert(!content.includes(privatePrompt), 'Guest model prompt contained a private instruction')
    const [id] = requests, last = body.messages.at(-1)
    let tool
    if (isWorker && last?.role !== 'tool') {
      if (holdWorkers) {
        outgoing.writeHead(200, { 'content-type': 'text/event-stream' }); outgoing.flushHeaders()
        waitingWorkers.add(outgoing)
        await once(outgoing, 'close')
        waitingWorkers.delete(outgoing)
        return
      }
      tool = { name: 'orchestrator_report', args: id === 'A' && !content.includes('VOICE_ANSWER_A')
        ? { state: 'progress', summary: '等待议程信息', human_action: '议程需要多长时间？' }
        : { state: 'ready', summary: `VOICE_RESULT_${id}`, human_action: null } }
    } else if (!isWorker) {
      const candidate = body.messages.filter(message => message.role === 'user').flatMap(({ content }) => {
        try { return [JSON.parse(typeof content === 'string' ? content : content.map(item => item.text ?? '').join(''))] } catch { return [] }
      }).find(card => card.kind === 'candidate' && !routed.has(card.trigger_id))
      if (candidate) {
        routed.add(candidate.trigger_id)
        tool = { name: 'orchestrator_route', args: { decisions: [{ kind: 'accept', trigger_id: candidate.trigger_id,
          title: `VOICE_CASE_${id}`, worktree_name: `guest-voice-${id.toLowerCase()}`, acknowledgement: '已接单。' }] } }
      }
    }
    const number = ++sequence
    outgoing.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = (delta, finish_reason = null) => outgoing.write(`data: ${JSON.stringify({ id: `voice-e2e-${number}`,
      object: 'chat.completion.chunk', model: body.model, created: 1, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    if (tool) emit({ role: 'assistant', tool_calls: [{ type: 'function', index: 0, id: `call-${number}`,
      function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] })
    else emit({ role: 'assistant', content: 'MOCK_OK' })
    emit({}, tool ? 'tool_calls' : 'stop')
    outgoing.end('data: [DONE]\n\n')
  } catch (error) {
    fixtureError = error
    if (!outgoing.headersSent) outgoing.writeHead(500)
    outgoing.end()
  }
})

const live = new WebSocketServer({ server: model, path: '/v1/live/sessions' })
const audioReply = Buffer.alloc(640, 11)
live.on('connection', (socket, incoming) => {
  const turn = { delegated: false, started: false, closed: false, level: undefined }
  opened.push(turn)
  const send = value => socket.send(JSON.stringify(value))
  socket.on('message', raw => {
    try {
      assert.equal(incoming.headers.authorization, 'Bearer voice-mock-key')
      const event = JSON.parse(raw.toString())
      if (event.type === 'session.start') {
        assert(!turn.started)
        assert.equal(event.session.model, 'gpt-live-1.1')
        assert.deepEqual(event.session.audio.format, { type: 'audio/pcm', rate: 16000 })
        assert.equal(event.session.delegation.type, 'client')
        assert(event.session.instructions.includes(persona) && !event.session.instructions.includes(privatePrompt))
        turn.started = true
        send({ type: 'session.started', session: { id: `mock-live-${opened.length}` } })
      } else if (event.type === 'session.input_audio.append') {
        assert(turn.started)
        const pcm = Buffer.from(event.audio, 'base64')
        let level = 0
        for (let offset = 0; offset < pcm.length; offset += 2) level = Math.max(level, Math.abs(pcm.readInt16LE(offset)))
        if (level === 0) return
        if (turn.level !== undefined) { assert.equal(level, turn.level, 'Room audio changed speakers inside a Live turn'); return }
        turn.level = level
        if (turn.level === 2000) {
          send({ type: 'session.output_transcript.delta', delta: '你好，欢迎。' })
          send({ type: 'session.output_audio.delta', delta: audioReply.toString('base64') })
        } else {
          assert([3000, 4000].includes(turn.level), 'Background or mixed audio reached GPT-Live')
          turn.delegated = true
          const created = { type: 'session.delegation.created', delegation: { id: `mock-delegation-${opened.length}`, target: 'client' } }
          send(created); send(created)
        }
      } else if (event.type === 'session.close') {
        turn.closed = true
        send({ type: 'session.closed' })
      }
    } catch (error) { fixtureError = error; socket.terminate() }
  })
})

async function reservedPort() {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  return port
}

async function operator(path, method = 'GET', body) {
  const response = await fetch(operatorOrigin + path, { method, headers: { 'x-orchestrator-request': '1', origin: operatorOrigin, cookie: operatorCookie,
    ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  assert.equal(response.status, 200, `${method} ${path}`)
  return response.json()
}
const api = (path, ...args) => operator(`/orchestrator/api/${path}`, ...args)
const devices = (path = '', ...args) => operator(`/orchestrator/registration/api/devices${path}`, ...args)

async function start(mockPort) {
  log = ''; operatorOrigin = undefined; operatorCookie = undefined
  const preload = liveAudio ? [] : ['--require', join(repo, 'scripts/mock-voice-live-preload.cjs')]
  processHandle = spawn(process.execPath, [...preload, dsh, '--profile', 'voice-mock', '--no-open'], { cwd: repo,
    env: { ...process.env, DSH_HOME: dshDir, CONEST_VOICE_MODELS: models, OPENAI_API_KEY: liveKey,
      OPENAI_API_KEY_FILE: liveAudio ? undefined : mockKeyFile, CONEST_OFFLINE_MODEL_KEY: 'offline-model-key',
      CONEST_MOCK_LIVE_URL: `ws://127.0.0.1:${mockPort}/v1/live/sessions` }, stdio: ['ignore', 'pipe', 'pipe'] })
  processExit = once(processHandle, 'exit')
  const collect = chunk => { log += chunk.toString() }
  processHandle.stdout.on('data', collect); processHandle.stderr.on('data', collect)
  await until(async () => {
    const urls = log.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([\w-]+)/)
    if (!urls) return false
    operatorOrigin = `http://127.0.0.1:${urls[1]}`
    if (!operatorCookie) {
      const response = await fetch(`${operatorOrigin}/?token=${urls[2]}`, { redirect: 'manual' })
      operatorCookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    }
    return operatorCookie && (await api('state')).health.runtime.state === 'ready'
  }, 'authenticated native Runtime')
}

async function stop() {
  if (!processHandle || processHandle.exitCode !== null || processHandle.signalCode !== null) return
  processHandle.kill('SIGINT')
  const timeout = setTimeout(() => processHandle.kill('SIGKILL'), 8_000)
  try { await processExit } finally { clearTimeout(timeout) }
}

async function connect(lanUrl, token) {
  const socket = new WebSocket(lanUrl, token && { headers: { Authorization: `Bearer ${token}` } })
  const messages = [], pcm = []
  let firstAudioAt
  socket.on('message', (data, binary) => {
    if (binary) { firstAudioAt ??= performance.now(); pcm.push(data); return }
    const message = JSON.parse(data.toString())
    messages.push(message)
    if (message.type === 'mcp' && message.payload.method === 'tools/list') socket.send(JSON.stringify({ type: 'mcp', payload: {
      jsonrpc: '2.0', id: message.payload.id, result: { tools: [] },
    } }))
  })
  await once(socket, 'open')
  return { socket, messages, pcm, get firstAudioAt() { return firstAudioAt }, send: message => socket.send(JSON.stringify(message)),
    wait: (check, since = 0) => until(() => messages.slice(since).find(check), 'terminal event') }
}

function wave(pcm) {
  const sampleRate = 16000
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

async function verifyLiveAudio() {
  const pcm = readFileSync(inputFile)
  assert(pcm.length >= 16000 && pcm.length <= 480000 && pcm.length % 2 === 0, 'Expected mono PCM16 at 16 kHz for 0.5 to 15 seconds')
  let inputEnd
  for (let offset = 0; offset < pcm.length; offset += 640) {
    terminal.socket.send(pcm.subarray(offset, offset + 640))
    inputEnd = performance.now()
    await delay(20)
  }
  const silence = Buffer.alloc(640)
  for (let i = 0; i < 45; i++) {
    terminal.socket.send(silence)
    await delay(20)
  }
  const turn = await terminal.wait(event => event.type === 'voice_state' && ['turn_complete', 'error'].includes(event.state))
  assert.equal(turn.state, 'turn_complete', 'CoNest reported an error in the live turn')
  const speaker = terminal.messages.find(message => message.type === 'voice_speaker')?.label
  assert.equal(speaker, '发言人 1')
  const answer = terminal.messages.findLast(message => message.type === 'subtitle')?.text ?? ''
  const reply = Buffer.concat(terminal.pcm)
  assert(reply.length >= 6400 && reply.length % 2 === 0 && reply.some(byte => byte !== 0), 'Expected nonempty PCM reply')
  writeFileSync(replyFile, wave(reply))
  assert.match(answer, /十一|\b11\b/u, 'Expected the answer to 4 + 7')
  assert.equal((await api('tickets?state=open&limit=10')).items.length, 0)
  assert.equal((await api('tickets?state=ended&limit=10')).items.length, 0)
  const result = { platform: `${process.platform}/${process.arch}`, model: 'gpt-live-1.1', acoustics: 'local real models', speaker,
    inputPcmBytes: pcm.length, replyPcmBytes: reply.length, inputMs: Math.round(pcm.length / 32), replyMs: Math.round(reply.length / 32),
    endOfInputToFirstAudioMs: Math.round(terminal.firstAudioAt - inputEnd), transcript: answer, pcmFrames: terminal.pcm.length, tickets: 0 }
  if (process.env.CONEST_VOICE_MOCK_REPORT) writeFileSync(process.env.CONEST_VOICE_MOCK_REPORT, JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
}

const analysisLog = join(models, 'analysis.jsonl')
const analyzed = () => existsSync(analysisLog) ? readFileSync(analysisLog, 'utf8').trim().split('\n').map(Number) : []
async function speak(level, waitForAnalysis = true) {
  const before = analyzed().length, frame = Buffer.alloc(640)
  for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(level, i)
  for (let i = 0; i < 33; i++) terminal.socket.send(frame)
  for (let i = 0; i < 40; i++) terminal.socket.send(Buffer.alloc(frame.length))
  if (waitForAnalysis) await until(() => analyzed().slice(before).includes(level), 'local acoustic child')
}

function pickup(path, { code, cookie, answer } = {}) {
  const payload = code ? { code } : answer
  return new Promise((resolve, reject) => {
    const req = request(portalOrigin + path, { method: payload ? 'POST' : 'GET', ca: readFileSync(certificate), headers: { origin: portalOrigin,
      'x-conest-request': '1', ...(cookie ? { cookie } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) } }, async res => {
      try {
        const body = await readModelRequest(res)
        resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0]?.split(';')[0], body })
      } catch (error) { reject(error) }
    })
    req.setTimeout(3000, () => req.destroy(new Error('Guest portal request timed out'))).on('error', reject)
    req.end(payload ? JSON.stringify(payload) : undefined)
  })
}

const enabled = value => event => event.type === 'voice_availability' && event.enabled === value
const format = { type: 'format', encoding: 'pcm_s16le', rate: 16000, channels: 1 }
try {
  mkdirSync(join(profile, 'node_modules'), { recursive: true })
  symlinkSync(repo, join(profile, 'node_modules/dsh-superagent'), 'dir')
  if (liveAudio) {
    const input = createInterface({ input: process.stdin, terminal: false })
    console.log('READY_FOR_PRIVATE_INPUT')
    try { [liveKey] = await once(input, 'line', { signal: AbortSignal.timeout(45_000) }) }
    finally { input.close(); process.stdin.pause() }
    assert(/^sk-[\w-]{20,}$/.test(liveKey), 'Expected a project API key on standard input')
  } else {
    mkdirSync(addon, { recursive: true })
    copyFileSync(join(repo, 'scripts/mock-voice-acoustics.cjs'), join(addon, 'index.js'))
    if (!process.env.CONEST_VOICE_MOCK_KEY_FILE) writeFileSync(mockKeyFile, 'voice-mock-key\n')
    assert(readFileSync(mockKeyFile, 'utf8').trim() === 'voice-mock-key', 'Use only a synthetic key with the mock transport')
  }
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'voice-mock', private: true, dependencies: { 'dsh-superagent': `link:${repo}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-superagent'] } } }))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', privateKey, '-out', certificate,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: ['ignore', 'ignore', 'pipe'] })
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  const mockPort = model.address().port, webPort = await reservedPort(), portalPort = await reservedPort()
  portalOrigin = `https://127.0.0.1:${portalPort}`
  const runtimeConfig = [`stateDir: ${JSON.stringify(stateDir)}`, 'lanEnabled: true', 'lanHost: 127.0.0.1', 'lanPort: 0', 'lanAdvertise: false',
    `portalPort: ${portalPort}`, `portalTlsCertFile: ${JSON.stringify(certificate)}`, `portalTlsKeyFile: ${JSON.stringify(privateKey)}`]
  const patch = readFileSync(join(repo, 'examples/weixin.profile.cordis.patch.yml'), 'utf8')
    .replace('port: 3088', `port: ${webPort}`)
    .replace('https://copilot.tencent.com/v2/', `http://127.0.0.1:${mockPort}/v2/`)
    .replace('apiKeyEnv: CONEST_TEST_API_KEY', 'apiKeyEnv: CONEST_OFFLINE_MODEL_KEY')
    .replace('    stateDir: <absolute private Runtime state directory>', runtimeConfig.map(line => `    ${line}`).join('\n'))
    .replace('- id: dsh-superagent-weixin\n  disabled: false', '- id: dsh-superagent-weixin\n  disabled: true')
  writeFileSync(join(profile, 'cordis.patch.yml'), patch)
  execFileSync(process.execPath, [join(repo, 'lib/weixin-setup.js'), '--state-dir', stateDir, '--web', '--provider', 'conest', '--model', 'hy4'])
  await start(mockPort)
  if (!liveAudio) {
    const { current: previousPrompt } = await api('prompts')
    await api('prompts', 'PUT', { baseRevision: previousPrompt.revision, config: { ...previousPrompt.config, persona, communication: privatePrompt } })
    await devices('/voice', 'POST', { enabled: false })
  }
  const wakeName = liveAudio && process.env.CONEST_VOICE_LIVE_WAKE_NAME
  if (wakeName) {
    const { sources } = await api('settings')
    const { value, revision } = sources.find(source => source.id === 'voice')
    const wakeNames = `${value.config.wakeNames},${wakeName}`
    await api('settings/source:voice', 'PUT', { value: { ...value, config: { ...value.config, wakeNames } }, revision })
  }
  const initial = await devices()
  terminal = await connect(initial.lanUrl)
  terminal.send({ type: 'pair_request', name: 'Headless voice terminal', surfaces: ['voice'], tools: [] })
  const pair = await terminal.wait(event => event.type === 'pair_code')
  const pairResponse = await fetch(`${operatorOrigin}/orchestrator/registration/api/devices/pair`, { method: 'POST',
    headers: { origin: operatorOrigin, 'x-orchestrator-request': '1', cookie: operatorCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ code: pair.code, access: { scope: 'household' } }) })
  assert.equal(pairResponse.status, 201)
  const credential = await terminal.wait(event => event.type === 'paired')
  await terminal.wait(event => event.type === 'auth_ok')
  const admission = await devices(`/${credential.deviceId}/room-voice`, 'POST', { enabled: true })
  assert(admission.voice.guests && admission.voice.groupWork)
  assert.equal(admission.voice.enabled, liveAudio)
  if (!liveAudio) {
    await terminal.wait(enabled(false))
    terminal.send(format)
    await speak(2000, false)
    const pong = once(terminal.socket, 'pong', { signal: AbortSignal.timeout(3_000) })
    terminal.socket.ping()
    await pong
    assert.equal((await devices()).voice.status, 'LAN gateway or voice source is off')
    assert.equal((await api('state')).health.runtime.state, 'ready')
    assert.equal(analyzed().length, 0)
    assert.equal(opened.length, 0)
    await devices('/voice', 'POST', { enabled: true })
  }
  await terminal.wait(enabled(true)); terminal.send(format)

  if (liveAudio) await verifyLiveAudio()
  else await verifyMockVoice(mockPort, credential)
} catch (error) {
  const redact = value => value.replace(/([?&]token=)[\w-]+/g, '$1[redacted]').replace(/sk-[\w-]{20,}/g, '[redacted]')
  console.error(redact(log).slice(-5000))
  console.error({ analyzed: analyzed(), liveTurns: opened, terminal: terminal?.messages.map(({ type, state }) => [type, state]) })
  console.error(redact(error.stack ?? String(error)))
  process.exitCode = 1
} finally {
  terminal?.socket.terminate()
  await stop()
  for (const socket of live.clients) socket.terminate()
  live.close()
  model.closeAllConnections()
  await new Promise(resolve => model.close(resolve))
  rmSync(root, { recursive: true, force: true })
}

async function verifyMockVoice(mockPort, credential) {
  await speak(1000)
  await speak(5000)
  await terminal.wait(event => event.type === 'tool_progress' && event.text.includes('再说一遍'))
  assert.equal(opened.length, 0)
  await speak(2000)
  await terminal.wait(event => event.type === 'voice_state' && event.state === 'turn_complete')
  assert.deepEqual(terminal.pcm, [audioReply])
  assert.equal(opened.length, 1)

  async function file(level, marker) {
    const since = terminal.messages.length
    await speak(level)
    const receipt = await terminal.wait(event => event.type === 'voice_pickup', since)
    assert(receipt.qr.startsWith('data:image/png;base64,'))
    const link = new URL(receipt.url)
    assert.equal(link.origin, portalOrigin)
    const base = `${link.pathname}api`, code = new URLSearchParams(link.hash.slice(1)).get('code')
    const session = await pickup(`${base}/exchange`, { code })
    assert.equal(session.status, 200)
    assert.equal((await pickup(`${base}/exchange`, { code })).status, 401)
    const get = async () => (await pickup(`${base}/state`, session)).body
    const state = await until(async () => { const value = await get(); return value.ticket && value }, 'ticket creation')
    assert(state.text.includes(marker))
    assert(terminal.messages.slice(since).some(event => event.type === 'tool_progress' && event.text.startsWith('已收到')))
    return { base, cookie: session.cookie, id: state.ticket.id, get }
  }
  const a = await file(3000, 'VOICE_CASE_A'), b = await file(4000, 'VOICE_CASE_B')
  assert.notEqual(a.id, b.id)
  assert.deepEqual(terminal.messages.filter(event => event.type === 'voice_speaker').map(event => event.label), ['发言人 1', '发言人 1', '发言人 2'])
  const forged = `${b.cookie.split('=')[0]}=${a.cookie.slice(a.cookie.indexOf('=') + 1)}`
  assert.equal((await pickup(`${b.base}/state`, { cookie: forged })).status, 401)
  await until(() => waitingWorkers.size === 1, 'one held worker')
  assert.deepEqual((await api('state')).load, { queued: 1, running: 1, maxWorkers: 1 })
  const before = analyzed().length, since = terminal.messages.length
  await devices('/voice', 'POST', { enabled: false }); await terminal.wait(enabled(false), since)
  await speak(3000, false)
  await until(() => opened[2]?.closed, 'Live session closed after disabling voice')
  assert.equal(terminal.socket.readyState, WebSocket.OPEN)
  assert.equal(analyzed().length, before)
  assert.equal((await api('state')).health.runtime.state, 'ready')
  await stop()

  holdWorkers = false
  await start(mockPort)
  terminal = await connect((await devices()).lanUrl, credential.token)
  await terminal.wait(event => event.type === 'auth_ok' && event.deviceId === credential.deviceId)
  await terminal.wait(enabled(false))
  const attention = await until(async () => { const value = await a.get(); return value.ticket?.question && value }, 'post-restart guest follow-up')
  assert.equal(attention.ticket.id, a.id)
  const followUp = { requestId: 'native-voice-reply', text: 'VOICE_ANSWER_A 45 分钟' }
  assert.equal((await pickup(`${a.base}/answer`, { cookie: a.cookie, answer: followUp })).status, 202)
  for (const [label, guest] of [['A', a], ['B', b]]) {
    const result = await until(async () => { const value = await guest.get(); return value.ticket?.ended === 'completed' && value }, 'guest result')
    assert.equal(result.ticket.id, guest.id)
    assert.equal(result.ticket.summary, `VOICE_RESULT_${label}`)
  }
  assert.equal((await pickup(`${a.base}/answer`, { cookie: a.cookie, answer: followUp })).status, 202)
  const ended = (await api('tickets?state=ended&limit=10')).items
  assert.deepEqual(ended.map(ticket => ticket.id).sort(), [a.id, b.id].sort())
  assert.equal((await api('tickets?state=open&limit=10')).items.length, 0)
  assert.equal(routed.size, 2)
  const report = { platform: `${process.platform}/${process.arch}`, elapsedMs: Math.round(performance.now() - started), liveSessions: opened.length,
    headlessTerminal: true, keyFromFile: true, configuredWhileDisabled: true, modelRoutes: [...usedModels].sort(),
    filteredBackgroundAndOverlap: true, speakerLabels: 'stable and distinct', guestTickets: 2,
    queueBeforeRestart: { running: 1, queued: 1 }, hotStop: 'kept LAN socket and Runtime', originalDeviceTokenAfterRestart: true,
    recoveredPickupAndFollowUp: true, crossTicketAccessRejected: true, duplicateDelegationDeduplicated: true }
  if (process.env.CONEST_VOICE_MOCK_REPORT) writeFileSync(process.env.CONEST_VOICE_MOCK_REPORT, JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
}
