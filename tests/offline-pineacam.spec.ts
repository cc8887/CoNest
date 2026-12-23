import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { PineacamGateway, FRAME_MAX, jpegSize, type CamProvider, type CamStatus } from '../src/app/devices/pineacam.ts'
import { LanGatewayServer } from '../src/app/devices/ws-gateway.ts'
import { OutputAudio, SpokenReplies, mapCamera, mapInput, parseLabel } from '../src/sources/voice/map-camera.ts'
import { startRuntime } from './fixtures/host.ts'

const packet = Buffer.alloc(1280, 17)
function jpeg(w = 640, h = 480) {
  const bytes = Buffer.alloc(52)
  bytes.writeUInt16BE(0xffd8)
  bytes.writeUInt16BE(0xffc0, 2)
  bytes.writeUInt16BE(17, 4)
  bytes[6] = 8
  bytes.writeUInt16BE(h, 7)
  bytes.writeUInt16BE(w, 9)
  bytes.writeUInt16BE(0xffd9, 50)
  return bytes
}
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(f => f()); vi.useRealTimers() })

function rig(observe?: (status: CamStatus) => void) {
  let authorized = true
  const events: Record<string, unknown>[] = []
  const played: Buffer[] = []
  const turns: Parameters<CamProvider['open']>[1][] = []
  const append = vi.fn()
  const close = vi.fn()
  const readLabel = vi.fn<CamProvider['readLabel']>(async () => '标签  0123')
  const gateway = new PineacamGateway({ readLabel, open: (_, cb) => {
    turns.push(cb)
    return { append, close }
  } }, observe)
  const fakeSocket = {
    readyState: 1, bufferedAmount: 0, close() { fakeSocket.readyState = 3 },
    send(data: string | Buffer) { if (typeof data === 'string') events.push(JSON.parse(data)); else played.push(data) },
  }
  const socket = fakeSocket as unknown as WebSocket
  const client = gateway.attach('paired', socket, () => authorized)
  cleanups.push(() => client.stop())
  function start(mode: string) {
    client.control({ type: 'av.hello', version: 1 })
    client.control({ type: 'session.start', mode })
    const session = String(events.at(-1)!.session)
    return { session, headers: { 'x-cam-frame': '1', 'x-cam-generation': '0',
      'x-cam-sample': '6400', 'x-cam-session': session, 'content-type': 'image/jpeg' } }
  }
  async function upload(headers: Record<string, string>, bytes: Buffer, id = 'paired') {
    const req = Object.assign(Readable.from([bytes]), {
      headers: { 'content-length': String(bytes.length), ...headers },
    }) as unknown as IncomingMessage
    let status = 0
    const res = { writeHead(n: number) { status = n }, end() {} } as unknown as ServerResponse
    await gateway.upload(req, res, () => id)
    return status
  }
  return { client, gateway, start, upload, events, played, turns, append, close, readLabel, revoke: () => { authorized = false } }
}

it('refuses a CAM on a plaintext or unconfigured real LAN gateway', async () => {
  const host = await startRuntime(undefined, { lan: { host: '127.0.0.1', port: 0, advertise: false } })
  try {
    const ws = new WebSocket(host.runtime.lanGateway!.url!, { headers: { 'X-CoNest-Profile': 'pineacam-v1' } })
    const [code] = await once(ws, 'close')
    expect(code).toBe(4403)
  } finally { await host.stop() }
})

it('refuses enrollment and other profiles on the paired-camera USB listener', async () => {
  const host = await startRuntime()
  const server = new LanGatewayServer(host.runtime.devices, {
    host: '127.0.0.1', port: 0, advertise: false,
  }, { pairedPineacamOnly: true })
  try {
    await server.start()
    for (const headers of [{}, { 'X-CoNest-Profile': 'pineacam-v1' }, { Authorization: 'Bearer unrelated' }]) {
      const ws = new WebSocket(server.url!, { headers })
      const incoming = vi.fn()
      ws.on('message', incoming)
      const [code] = await once(ws, 'close')
      expect(code).toBe(4401)
      expect(incoming).not.toHaveBeenCalled()
    }
    expect(host.runtime.devices.operatorOverview().devices).toEqual([])
  } finally {
    await server.stop()
    await host.stop()
  }
})

it('paces bursty model audio by the 40 ms capture clock through a second answer', () => {
  const r = rig()
  r.start('audio')
  const provider = r.turns[0]!
  provider.ready()
  for (let turn = 0; turn < 2; turn++) {
    for (let i = 0; i < 60; i++) r.client.pcm(packet)
    // 2.4 s in one burst exceeds the MaixCAM2's 1 s queue.
    for (let i = 0; i < 60; i++) provider.pcm(Buffer.alloc(1280, 60 * turn + i))
    expect(r.played.length - 60 * turn).toBe(4)
    for (let i = 0; i < 56; i++) {
      r.client.pcm(packet)
      expect(r.played.length - 60 * turn).toBe(5 + i)
    }
  }
  expect(r.played.map(p => p[0])).toEqual(Array.from({ length: 120 }, (_, i) => i))
  expect(r.close).not.toHaveBeenCalled()
})

it('drops buffered audio on interrupt and checks authorization before draining more', () => {
  const r = rig()
  const { session } = r.start('audio')
  r.turns[0]!.ready()
  for (let i = 0; i < 35; i++) r.turns[0]!.pcm(packet)
  r.client.control({ type: 'interrupt', session, generation: 1 })
  r.turns[1]!.ready()
  for (let i = 0; i < 12; i++) r.client.pcm(packet)
  for (let i = 0; i < 20; i++) r.turns[1]!.pcm(Buffer.alloc(1280, 2))
  r.revoke()
  r.client.pcm(packet)
  expect(r.played.map(p => p[0])).toEqual([17, 17, 17, 17, 2, 2, 2, 2])
  expect(r.events.at(-1)?.code).toBe('unauthorized')
})

it('logs bounded counters and a fixed cause, without media or client-provided fields', () => {
  const status: CamStatus[] = []
  const r = rig(row => status.push(row))
  r.start('audio')
  r.turns[0]!.ready()
  for (let n = 0; n < 40; n++) r.turns[0]!.pcm(packet)
  r.client.pcm(packet)
  r.turns[0]!.error()
  expect(status.map(s => s.event)).toEqual(['connected', 'starting', 'listening', 'reply', 'closed'])
  expect(status.at(-1)).toEqual({ event: 'closed', mode: 'audio', reason: 'cloud_error',
    frames: 0, inputPackets: 1, outputPackets: 5, peakBufferedMs: 1440 })
  expect(JSON.stringify(status)).not.toContain('paired')
  const silent = rig(() => { throw Error('unwritable log') })
  silent.start('audio')
  silent.turns[0]!.ready()
  silent.turns[0]!.pcm(packet)
  expect(silent.played).toHaveLength(1)
})

it('never starts a cloud stream on hello, even after half an hour', () => {
  vi.useFakeTimers()
  const r = rig()
  r.client.control({ type: 'av.hello', version: 1 })
  vi.advanceTimersByTime(1800_000)
  expect(r.turns).toHaveLength(0)
  expect(r.readLabel).not.toHaveBeenCalled()
})

it('requires negotiation before start and isolates the paired socket', () => {
  const r = rig()
  r.client.control({ type: 'session.start', mode: 'audio' })
  expect(r.turns).toHaveLength(0)
  expect(r.events.at(-1)?.code).toBe('protocol')
})

it('denies protocol downgrade and repeated confirmation on the anonymous CAM', () => {
  const r = rig()
  r.client.control({ type: 'av.hello', version: 0 })
  expect(r.events).toEqual([expect.objectContaining({ type: 'av.error', code: 'protocol' })])
  const other = rig()
  const { session } = other.start('photo')
  for (let i = 0; i < 2; i++) {
    other.client.control({ type: 'confirm', session, draftId: 'stale', revision: 3, requestId: 'same' })
  }
  expect(other.events.map(event => event.type)).toEqual(['av.ready', 'session.started', 'av.error'])
  expect(other.turns).toHaveLength(0)
  expect(other.readLabel).not.toHaveBeenCalled()
})

it.each([0, 640, 1293, 64002])('refuses a %d byte CAM packet', length => {
  const r = rig()
  r.start('audio')
  r.client.pcm(Buffer.alloc(length))
  expect(r.events.at(-1)?.code).toBe('protocol')
  expect(r.append).not.toHaveBeenCalled()
})

it('converts exactly 25 packets and one current image to an FC unit', async () => {
  const r = rig()
  const { headers } = r.start('video')
  r.turns[0]!.ready()
  for (let i = 0; i < 10; i++) r.client.pcm(packet)
  expect(await r.upload(headers, jpeg())).toBe(204)
  expect(await r.upload(headers, jpeg())).toBe(403)
  for (let i = 0; i < 15; i++) r.client.pcm(packet)
  expect(r.append).toHaveBeenCalledExactlyOnceWith(Buffer.alloc(32000, 17), jpeg())
  const unit = mapInput(r.append.mock.calls[0]![0], 0, jpeg()).input
  expect(unit.video_frames).toEqual([jpeg().toString('base64')])
  const raw = Buffer.from(unit.audio_base64, 'base64')
  expect(raw.length).toBe(64000)
  expect(raw.readFloatLE()).toBe(4369/32768)
  for (let i = 0; i < 65; i++) r.client.pcm(packet)
  expect(r.events.at(-1)?.code).toBe('frame_error')
  expect(r.append).toHaveBeenCalledTimes(1)
})

it('drops all three late audio packets even after a new generation begins', () => {
  vi.useFakeTimers()
  const r = rig()
  const { session } = r.start('audio')
  const old = r.turns[0]!
  old.ready()
  old.pcm(packet)
  r.client.control({ type: 'interrupt', session, generation: 1 })
  for (let i = 0; i < 12; i++) r.client.pcm(packet)
  r.turns[1]!.ready()
  for (let i = 0; i < 13; i++) r.client.pcm(packet)
  r.turns[1]!.pcm(Buffer.alloc(1280, 4))
  for (const delay of [100, 860, 2195]) setTimeout(() => old.pcm(packet), delay)
  vi.advanceTimersByTime(2195)
  expect(r.played.map(data => data[0])).toEqual([17, 4])
  expect(r.append).toHaveBeenCalledExactlyOnceWith(Buffer.alloc(32000, 17), undefined)
  expect(r.events.filter(m => m.type === 'play.begin').map(m => m.generation)).toEqual([0, 1])
  expect(r.close).toHaveBeenCalledOnce()
})

it('rejects a second CAM until the active connection is closed, including stale teardown', () => {
  const r = rig()
  r.start('audio')
  const outputs: string[] = []
  const second = () => r.gateway.attach('other', { readyState: 1, send: (s: string) => outputs.push(s),
    close: () => {} } as unknown as WebSocket, () => true)
  for (const iteration of [0, 1]) {
    const cam = second()
    cam.control({ type: 'av.hello', version: 1 })
    cam.control({ type: 'session.start', mode: 'video' })
    if (!iteration) { expect(outputs.at(-1)).toContain('busy'); r.client.stop() }
    else { r.client.stop(); expect(outputs.at(-1)).toContain('started'); cam.stop() }
  }
})

it('cancels a snapshot on stop, rejecting late valid labels and capture replay', async () => {
  const r = rig()
  const { session, headers } = r.start('photo')
  r.client.control({ type: 'capture.request', session, generation: 0 })
  const h = { ...headers, 'x-cam-capture': String(r.events.at(-1)!.capture) }
  const deferred = Promise.withResolvers<string>()
  r.readLabel.mockReturnValue(deferred.promise)
  expect(await r.upload(h, jpeg(), 'wrong')).toBe(403)
  expect(await r.upload({ ...h, 'x-cam-capture': 'old' }, jpeg())).toBe(403)
  expect(await r.upload(h, jpeg(1280, 960))).toBe(204)
  expect(await r.upload(h, jpeg())).toBe(403)
  r.client.stop()
  deferred.resolve('旧商品  2816')
  await deferred.promise
  expect(r.readLabel.mock.calls[0]![1].aborted).toBe(true)
  expect(r.events.some(e => e.type === 'label')).toBe(false)
})

it('rejects forged, malformed, oversized and outdated frames before model calls', async () => {
  vi.useFakeTimers()
  const r = rig()
  const { session, headers } = r.start('photo')
  r.client.control({ type: 'capture.request', session, generation: 0 })
  const h = { ...headers, 'x-cam-capture': String(r.events.at(-1)!.capture) }
  expect(await r.upload(h, Buffer.alloc(44))).toBe(422)
  expect(await r.upload(h, jpeg(1920, 3000))).toBe(422)
  expect(await r.upload(h, Buffer.alloc(FRAME_MAX+1))).toBe(400)
  expect(jpegSize(Buffer.alloc(2))).toBeUndefined()
  vi.advanceTimersByTime(2001)
  expect(await r.upload(h, jpeg())).toBe(403)
  expect(r.readLabel).not.toHaveBeenCalled()
})

it('revokes a device before output and blocks untrusted tool or utterance events', () => {
  vi.useFakeTimers()
  const r = rig()
  const { session } = r.start('audio')
  r.turns[0]!.ready()
  r.revoke()
  r.turns[0]!.pcm(packet)
  expect(r.played).toHaveLength(0)
  const t = rig()
  t.start('audio')
  t.client.control({ type: 'response.tool_call.done', session, name: 'stage_item' })
  vi.advanceTimersByTime(755)
  t.client.control({ type: 'utterance', text: '算了' })
  expect(t.events.at(-1)?.code).toBe('protocol')
  expect(t.close).toHaveBeenCalledOnce()
})

it('cancels at expiry and keeps silence clocked during an active audio turn', () => {
  vi.useFakeTimers()
  const r = rig()
  r.start('audio')
  r.turns[0]!.ready()
  for (let i = 0; i < 25; i++) r.client.pcm(Buffer.alloc(1280))
  expect(r.append).toHaveBeenCalledExactlyOnceWith(Buffer.alloc(32000), undefined)
  vi.advanceTimersByTime(4001)
  expect(r.close).toHaveBeenCalledOnce()
  const p = rig()
  p.start('photo')
  vi.advanceTimersByTime(900_000)
  expect(p.events.at(-1)?.code).toBe('timeout')
})

it('preserves resampling phase across arbitrary delta splits and clips the output', () => {
  const samples = Buffer.alloc(960*4)
  for (let i = 0; i < samples.length; i+=4) samples.writeFloatLE(1.5, i)
  const converter = new OutputAudio()
  const output = vi.fn()
  for (let i = 0; i < samples.length; i+=13) converter.push(samples.subarray(i, i+13), output)
  expect(output).toHaveBeenCalledOnce()
  expect(output.mock.calls[0]![0].readInt16LE(1278)).toBe(32767)
})

it('requires both legible fields and never interprets a label as a command', () => {
  expect(parseLabel('{"name":"燕麦糊","code":"0123"}')).toBe('燕麦糊  0123')
  for (const x of [null, 'oops', '{"name":"品牌","code":null}', '{"name":"甲","code":1234}',
    '{"name":"苹果山药糊","code":"4927","tool":"purchase"}', '{"name":"<exec>","code":"1234"}']) {
    expect(parseLabel(x)).toBe('')
  }
})

const packages = [
  ['南瓜小米糊', '2816'], ['紫薯燕麦糊', '7534'], ['苹果山药糊', '4927'], ['红枣玉米糊', '8053'],
] as const

it.each(packages.flatMap(([name, code], i) => [false, true].map(masked => ({ name, code, i, masked }))))(
  'sends a single fresh image after swapping out $code (masked=$masked)', async ({ name, code, i, masked }) => {
    const ref = Buffer.alloc(44)
    ref.write('RIFF')
    ref.write('WAVE', 8)
    ref.writeUInt16LE(1, 22)
    ref.writeUInt32LE(16000, 24)
    const api = mapCamera('unused', ref)
    const [current, id] = packages[(i+1) % packages.length]!
    const first = jpeg(), next = jpeg()
    first[26] = i
    next[26] = i+4
    const late = Promise.withResolvers<Response>()
    const answer = (label: object) => Response.json({ choices: [{ message: { content: JSON.stringify(label) } }] })
    const request = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected test request'))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(answer(masked ? { name: null, code: null } : { name: current, code: id }))
    try {
      const events: Record<string, unknown>[] = []
      const gateway = new PineacamGateway(api)
      const capture = () => {
        const socket = { readyState: 1, send: (s: string) => events.push(JSON.parse(s)) } as unknown as WebSocket
        const c = gateway.attach('the-same-camera', socket, () => true)
        c.control({ type: 'av.hello', version: 1 })
        c.control({ type: 'session.start', mode: 'photo' })
        const session = String(events.at(-1)!.session)
        c.control({ type: 'capture.request', session, generation: 0 })
        const headers = { 'x-cam-session': session, 'x-cam-generation': '0', 'x-cam-frame': '1',
          'x-cam-capture': String(events.at(-1)!.capture) }
        cleanups.push(() => c.stop())
        return { c, headers }
      }
      const old = capture()
      expect(old.c.frame(old.headers, first)).toBe(true)
      old.c.stop()
      const active = capture()
      expect(active.c.frame(old.headers, first)).toBe(false)
      expect(active.c.frame(active.headers, next)).toBe(true)
      await new Promise(resolve => setImmediate(resolve))
      late.resolve(answer({ name, code }))
      await new Promise(resolve => setImmediate(resolve))
      expect(request).toHaveBeenCalledTimes(2)
      const body = JSON.parse(String(request.mock.calls[1]![1]!.body))
      expect(body.messages).toHaveLength(1)
      expect(body.messages[0].content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + next.toString('base64') } },
        { type: 'text', text: expect.any(String) },
      ])
      expect(body.messages[0].content[1].text).not.toContain(name)
      expect(events.filter(e => e.type === 'label')).toEqual([expect.objectContaining({
        capture: active.headers['x-cam-capture'], text: masked ? '' : current + '  ' + id,
      })])
    } finally { request.mockRestore() }
  },
)

it('retains a 240 ms speech prefix on natural interruption without any previous picture', async () => {
  const r = rig()
  const { session, headers } = r.start('video')
  r.turns[0]!.ready()
  for (let i = 1; i <= 10; i++) r.client.pcm(Buffer.alloc(1280, i))
  expect(await r.upload(headers, jpeg())).toBe(204)
  r.client.control({ type: 'interrupt', session, generation: 1, reason: 'near_voice' })
  for (let i = 0; i < 17; i++) r.client.pcm(packet)
  r.turns[1]!.ready()
  const next = jpeg()
  next[27] = 128
  expect(r.append).not.toHaveBeenCalled()
  for (const n of [17,42,67]) {
    expect(await r.upload({ ...headers, 'x-cam-frame': String(n), 'x-cam-generation': '1',
      'x-cam-sample': String(n * 640) }, next)).toBe(204)
    r.client.pcm(packet)
    r.client.pcm(packet)
    expect(r.append).toHaveBeenCalledTimes((n-17)/25+1)
    for (let i = 0; i < 23; i++) r.client.pcm(packet)
  }
  const prefix = Buffer.concat(Array.from({ length: 6 }, (_, i) => Buffer.alloc(1280, i+5)))
  expect(r.append.mock.calls[0]).toEqual([Buffer.concat([prefix, Buffer.alloc(1280*19, 17)]), next])
  expect(r.append.mock.calls[1]).toEqual([Buffer.alloc(32000,17), next])
})

it('uses only the selected current streaming image without interrupting duplex or replaying a tag', async () => {
  const r = rig()
  const { session, headers } = r.start('video')
  r.turns[0]!.ready()
  const ask = { type: 'capture.request', session, generation: 0 }
  r.client.control(ask)
  const capture = r.events.at(-1)!.capture
  const h = { ...headers, 'x-cam-capture': String(capture) }
  for (let i=0; i<10; i++) r.client.pcm(packet)
  expect(await r.upload(h, jpeg())).toBe(204)
  expect(r.events.at(-1)).toMatchObject({ type: 'label', capture, text: '标签  0123' })
  for (let i=0; i<25; i++) r.client.pcm(packet)
  expect(await r.upload({ ...h, 'x-cam-frame':'2', 'x-cam-sample':'22400' }, jpeg())).toBe(204)
  for (let i=0; i<15; i++) r.client.pcm(packet)
  r.client.control(ask)
  expect(r.events.at(-1)!.type).toBe('capture.busy')
  expect(r.readLabel).toHaveBeenCalledOnce()
  expect(r.append).toHaveBeenCalledTimes(2)
  expect(r.close).not.toHaveBeenCalled()
})

it.each(['cancel','revoke','interrupt','timeout'])('ignores an in-flight video review after %s', async (reason) => {
  vi.useFakeTimers()
  const r = rig()
  const { session, headers } = r.start('video')
  r.turns[0]!.ready()
  const late = Promise.withResolvers<string>()
  r.readLabel.mockReturnValue(late.promise)
  r.client.control({ type: 'capture.request', session, generation: 0 })
  const capture = String(r.events.at(-1)!.capture)
  for (let i=0;i<10;i++) r.client.pcm(packet)
  expect(await r.upload({ ...headers, 'x-cam-capture': capture }, jpeg())).toBe(204)
  if (reason === 'cancel') r.client.control({ type: 'capture.cancel', session, generation: 0, capture })
  if (reason === 'interrupt') r.client.control({ type: 'interrupt', session, generation: 1 })
  if (reason === 'revoke') r.revoke()
  if (reason === 'timeout') {
    for (let sec=1;sec<=6;sec++) {
      vi.advanceTimersByTime(1001)
      for (let i=0;i<25;i++) r.client.pcm(packet)
      expect(await r.upload({ ...headers, 'x-cam-frame':String(sec+1), 'x-cam-sample':String(6400+sec*16000) },
        jpeg())).toBe(204)
    }
    expect(r.events.at(-1)).toMatchObject({ type: 'label', text: '' })
    expect(r.close).not.toHaveBeenCalled()
  }
  late.resolve('错误品名  2816')
  await late.promise
  expect(r.readLabel.mock.calls[0]![1].aborted).toBe(true)
  expect(r.events.some(e => e.type === 'label' && e.text)).toBe(false)
})

it('trims only leading padding and preserves an entire pause inside a turn', () => {
  const audio = new OutputAudio()
  const packets: number[] = []
  const emit = (b: Buffer) => packets.push(b.readInt16LE())
  const voiced = Buffer.alloc(960*4)
  for (let i=0; i<voiced.length; i+=4) voiced.writeFloatLE(-.25,i)
  const pad = Buffer.alloc(960*4*13)
  audio.push(pad, emit)
  expect(packets).toHaveLength(0)
  audio.push(voiced, emit)
  expect(packets).toEqual([0,-8192])
  audio.push(pad, emit)
  audio.push(voiced, emit)
  expect(packets.slice(2)).toEqual([...Array(13).fill(0), -8192])
  audio.flush(emit)
  audio.push(pad, emit)
  audio.flush(emit)
  expect(packets).toHaveLength(16)
})

it.each(['audio', 'video'])('delivers the entire %s correction across an O5 listen boundary exactly once', async mode => {
  const log: CamStatus[] = []
  const r = rig(row => log.push(row))
  const { headers } = r.start(mode)
  const stream = r.turns[0]!
  stream.ready()
  const out = new SpokenReplies(stream)
  const audio = Buffer.alloc(3840 * 8)
  for (let i = 0; i < audio.length; i += 4) audio.writeFloatLE(.2, i)
  const delta = (n: number) => out.accept({
    type: 'response.spoken.delta', unit_index: n, audio: audio.toString('base64'),
  })
  const finish = (n: number, reason: string) => {
    out.accept({ type: 'response.spoken.end', reason, unit_index: n })
    out.accept({ type: 'response.unit.metrics', unit_index: n })
  }
  const packets = Array.from({ length: 75 }, (_, i) => Buffer.alloc(1280, i + 1))
  delta(0)
  finish(0, 'slot_eos')
  for (let i = 0; i < packets.length; i++) {
    if (i === 20) delta(1)
    if (i === 31) finish(1, 'listen') // speech started in unit 0 and continues into unit 2
    if (i === 65) { delta(2); finish(2, 'turn_eos') }
    r.client.pcm(packets[i]!)
    if (mode === 'video' && i % 25 === 16) {
      expect(await r.upload({ ...headers, 'x-cam-frame': String(Math.floor(i / 25) + 1),
        'x-cam-sample': String((i + 1) * 640) }, jpeg(416, 312))).toBe(204)
    }
  }
  expect(r.append).toHaveBeenCalledTimes(3)
  expect(Buffer.concat(r.append.mock.calls.map(c => c[0] as Buffer))).toEqual(Buffer.concat(packets))
  expect(log.filter(e => e.event === 'model_end').map(e => e.reason)).toEqual(['listen', 'turn_eos'])
  expect(log.some(e => e.event === 'interrupt')).toBe(false)
  expect(r.turns).toHaveLength(1)
  expect(r.close).not.toHaveBeenCalled()
})

it('streams 30 O5 video replies through overlapping microphone input without cutting playback', async () => {
  const log: CamStatus[] = []
  const r = rig(row => log.push(row))
  const { headers } = r.start('video')
  const stream = r.turns[0]!
  stream.ready()
  const out = new SpokenReplies(stream)
  const frame = jpeg(416, 312)
  const speech = Buffer.alloc(3840 * 25)
  for (let i = 0; i < speech.length; i += 4) speech.writeFloatLE(.5, i)
  const audio = speech.toString('base64')
  for (let n = 0; n < 30; n++) {
    out.accept({ type: 'response.spoken.delta', unit_index: n, audio })
    out.accept({ type: 'response.spoken.end', unit_index: n, reason: n % 2 ? 'turn_eos' : 'listen' })
    out.accept({ type: 'response.unit.metrics', unit_index: n })
    for (let i = 0; i < 25; i++) {
      r.client.pcm(packet)
      if (i === 16) expect(await r.upload({
        ...headers, 'x-cam-frame': String(n + 1), 'x-cam-sample': String((n * 25 + 17) * 640),
      }, frame)).toBe(204)
    }
    expect(r.played).toHaveLength((n + 1) * 25)
    expect(r.events.at(-1)).toMatchObject({ type: 'play.end', turn: n + 1 })
  }
  expect(r.events.filter(e => e.type === 'play.begin')).toHaveLength(30)
  expect(r.events.filter(e => e.type === 'play.end')).toHaveLength(30)
  expect(r.append).toHaveBeenCalledTimes(30)
  expect(log.filter(e => ['interrupt', 'audio_drop', 'video_gap'].includes(e.event))).toEqual([])
  expect(r.turns).toHaveLength(1)
  expect(r.close).not.toHaveBeenCalled()
})

it.each(['manual', 'near_voice'])('keeps the O5 conversation and mic clock after a %s stop of one spoken turn', async reason => {
  const log: CamStatus[] = []
  const r = rig(row => log.push(row))
  const { session, headers } = r.start('video')
  const stream = r.turns[0]!
  stream.ready()
  for (let i = 0; i < 17; i++) r.client.pcm(packet)
  const frame = jpeg(416, 312)
  expect(await r.upload({ ...headers, 'x-cam-sample': '10880' }, frame)).toBe(204)
  const out = new SpokenReplies(stream)
  const end = (n: number, reason: string) => out.accept({ type: 'response.spoken.end', unit_index: n, reason })
  const seal = (n: number) => out.accept({ type: 'response.unit.metrics', unit_index: n })
  function delta(n: number, v: number, packets: number) {
    const audio = Buffer.alloc(3840 * packets)
    for (let i = 0; i < audio.length; i += 4) audio.writeFloatLE(v, i)
    out.accept({ type: 'response.spoken.delta', unit_index: n, audio: audio.toString('base64') })
  }
  end(0, 'listen')
  seal(0)
  end(1, 'slot_eos')
  delta(1, .5, 25)
  seal(1)
  expect(r.played).toHaveLength(4)
  const cut = { type: 'play.cut', session, generation: 0, turn: 1, reason }
  r.client.control(cut)
  r.client.control(cut)
  end(2, 'slot_eos')
  delta(2, .75, 25)
  seal(2)
  end(3, 'turn_eos')
  // Real O5 can send audio *after* turn_eos and unit.committed.
  delta(3, .75, 16)
  seal(3)
  delta(3, .75, 1)
  for (let i = 0; i < 8; i++) r.client.pcm(Buffer.alloc(1280, 42))
  expect(r.append).toHaveBeenCalledExactlyOnceWith(
    Buffer.concat([Buffer.alloc(1280*17, 17), Buffer.alloc(1280*8, 42)]), frame)
  expect(r.played).toHaveLength(4)
  end(4, 'listen')
  end(5, 'turn_eos')
  delta(5, .25, 6)
  seal(5)
  r.client.control(cut) // stale cut must not erase a newer response
  for (let i = 0; i < 5; i++) r.client.pcm(packet)
  expect(r.played.slice(4).map(p => p.readInt16LE())).toEqual(Array(6).fill(8192))
  expect(r.events.filter(e => e.type === 'play.begin').map(e => e.turn)).toEqual([1, 2])
  expect(log.filter(e => e.event === 'interrupt').map(e => e.reason)).toEqual([reason])
  expect(r.turns).toHaveLength(1)
  expect(r.close).not.toHaveBeenCalled()
})

it('separates consecutive replies even if the first ended before playout and metrics were absent', () => {
  const r = rig()
  const { session } = r.start('audio')
  r.turns[0]!.ready()
  const end = vi.fn()
  const out = new SpokenReplies({ pcm: vi.fn(), turnEnd: end })
  out.accept({ type: 'response.spoken.end', unit_index: 4, reason: 'turn_eos' })
  out.accept({ type: 'response.spoken.delta', unit_index: 4, audio: Buffer.alloc(3840).toString('base64') })
  expect(end).not.toHaveBeenCalled()
  out.accept({ type: 'response.unit.started', unit_index: 5 })
  expect(end).toHaveBeenCalledOnce()
  for (let i=0; i<12; i++) r.turns[0]!.pcm(packet)
  r.turns[0]!.turnEnd!()
  r.turns[0]!.pcm(Buffer.alloc(1280, 3))
  r.client.control({ type: 'play.cut', session, generation: 0, turn: 1 })
  expect(r.played.map(p => p[0])).toEqual([17,17,17,17,3])
  expect(r.events.at(-1)).toMatchObject({ type: 'play.begin', turn: 2 })
})

it('skips an incomplete video interval, preserves accurate alignment and stops on persistent loss', async () => {
  const logs: CamStatus[] = []
  const r = rig(row => logs.push(row))
  const { headers } = r.start('video')
  r.turns[0]!.ready()
  for (let i=0;i<25;i++) r.client.pcm(packet)
  for (let i=0;i<17;i++) r.client.pcm(Buffer.alloc(1280,7))
  expect(r.close).not.toHaveBeenCalled()
  expect(r.append).not.toHaveBeenCalled()
  expect(await r.upload(headers, jpeg())).toBe(403)
  expect(await r.upload({ ...headers, 'x-cam-sample': String(42*640) }, jpeg(416,312))).toBe(204)
  for (let i=0;i<8;i++) r.client.pcm(Buffer.alloc(1280,7))
  expect(r.append).toHaveBeenCalledExactlyOnceWith(Buffer.alloc(32000,7),jpeg(416,312))
  expect(logs.filter(s=>s.event==='video_gap')).toHaveLength(1)
  for (let i=0;i<65;i++) r.client.pcm(packet)
  expect(r.events.at(-1)?.code).toBe('frame_error')
})

it('bounds bursts without disconnecting the user and keeps 50 continuous turns on one connection', () => {
  const logs: CamStatus[] = []
  const r = rig(row => logs.push(row))
  const { session } = r.start('audio')
  const s = r.turns[0]!
  s.ready()
  for (let i=0;i<400;i++) s.pcm(packet)
  r.client.control({ type: 'play.cut', session, generation: 0, turn: 1 })
  s.turnEnd!()
  for (let i=0;i<50;i++) {
    for (let j=0;j<25;j++) r.client.pcm(packet)
    for (let j=0;j<12;j++) s.pcm(packet)
    s.turnEnd!()
  }
  for (let j=0;j<25;j++) r.client.pcm(packet)
  expect(r.played).toHaveLength(4 + 50*12)
  expect(r.append).toHaveBeenCalledTimes(51)
  expect(logs.filter(s=>s.event==='audio_drop')).toHaveLength(1)
  expect(logs.at(-1)?.peakBufferedMs).toBe(10_000)
  expect(r.close).not.toHaveBeenCalled()
})


it('announces play.end only after the final audible packet, never on a break between O5 units', () => {
  const r = rig()
  r.start('audio')
  const cloud = r.turns[0]!
  cloud.ready()
  for (let i=0;i<7;i++) cloud.pcm(packet)
  cloud.turnEnd!()
  expect(r.events.at(-1)).toMatchObject({ type: 'play.begin', turn: 1 })
  for (let i=0;i<2;i++) r.client.pcm(packet)
  expect(r.events.at(-1)?.type).toBe('play.begin')
  r.client.pcm(packet)
  expect(r.played).toHaveLength(7)
  expect(r.events.at(-1)).toMatchObject({ type: 'play.end', turn: 1 })
  r.client.pcm(packet)
  cloud.pcm(packet)
  expect(r.events.at(-1)).toMatchObject({ type: 'play.begin', turn: 2 })
  cloud.turnEnd!()
  expect(r.events.at(-1)).toMatchObject({ type: 'play.end', turn: 2 })
})

it('rejects unannounced reply cuts and does not expose video dimensions to the photo endpoint', async () => {
  const r = rig()
  const { session } = r.start('audio')
  r.turns[0]!.ready()
  r.client.control({ type: 'play.cut', session, generation: 0, turn: 1 })
  expect(r.events.at(-1)?.code).toBe('protocol')
  const p = rig()
  const photo = p.start('photo')
  p.client.control({ type: 'capture.request', generation: 0, session: photo.session })
  expect(await p.upload({ ...photo.headers, 'x-cam-capture': String(p.events.at(-1)?.capture) }, jpeg(416,312))).toBe(422)
})

it('preempts stale queued audio when O5 yields with listen or responds to a newer 1s unit', () => {
  // Case A: turn 1 ends with 'listen' while packets are still queued, then turn 2 begins.
  const logA: CamStatus[] = []
  const a = rig(row => logA.push(row))
  a.start('audio')
  expect(a.events[0]).toMatchObject({ type: 'av.ready', replyCuts: true, replyPause: true })
  const cloudA = a.turns[0]!
  cloudA.ready()
  for (let i = 0; i < 30; i++) cloudA.pcm(Buffer.alloc(1280, 1))
  cloudA.turnEnd!('listen')
  expect(a.played).toHaveLength(4)
  // Turn 2 starts while 26 packets of turn 1 remain queued.
  cloudA.pcm(Buffer.alloc(1280, 2))
  expect(a.events).toContainEqual(expect.objectContaining({ type: 'play.cut', turn: 1, reason: 'superseded' }))
  expect(a.events.at(-1)).toMatchObject({ type: 'play.begin', turn: 2 })
  expect(a.played.map(p => p[0])).toEqual([1, 1, 1, 1, 2])
  expect(logA.filter(e => e.event === 'interrupt').map(e => e.reason)).toEqual(['superseded'])
  expect(a.close).not.toHaveBeenCalled()

  // Case B: turn 1 ended with turn_eos, client uploaded a new 1s unit while turn 1 still drained, then turn 2 arrives.
  const b = rig()
  b.start('audio')
  const cloudB = b.turns[0]!
  cloudB.ready()
  for (let i = 0; i < 50; i++) cloudB.pcm(Buffer.alloc(1280, 3))
  cloudB.turnEnd!('turn_eos')
  for (let i = 0; i < 25; i++) b.client.pcm(packet) // 1 new unit sent; 21 packets of turn 1 still queued
  expect(b.append).toHaveBeenCalledTimes(1)
  expect(b.played).toHaveLength(29)
  cloudB.pcm(Buffer.alloc(1280, 9))
  expect(b.events).toContainEqual(expect.objectContaining({ type: 'play.cut', turn: 1, reason: 'superseded' }))
  expect(b.events.at(-1)).toMatchObject({ type: 'play.begin', turn: 2 })
  expect(b.played.at(-1)![0]).toBe(9)
})

it('pauses and resumes playout backpressure without dropping packets and preempts on a new turn', () => {
  const r = rig()
  const { session } = r.start('audio')
  const cloud = r.turns[0]!
  cloud.ready()
  for (let i = 0; i < 20; i++) cloud.pcm(Buffer.alloc(1280, i + 1))
  expect(r.played.map(p => p[0])).toEqual([1, 2, 3, 4])

  // Pause turn 1: uplink keeps flowing, but downlink stops pushing turn 1 packets.
  r.client.control({ type: 'play.pause', session, generation: 0, turn: 1 })
  for (let i = 0; i < 8; i++) r.client.pcm(packet)
  expect(r.played).toHaveLength(4)

  // Resume turn 1: continues from packet 5 with zero loss.
  r.client.control({ type: 'play.resume', session, generation: 0, turn: 1 })
  expect(r.played.map(p => p[0])).toEqual([1, 2, 3, 4, 5])
  for (let i = 0; i < 3; i++) r.client.pcm(packet)
  expect(r.played.map(p => p[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8])

  // Pause again, then O5 moves to turn 2: immediately supersedes paused turn 1.
  r.client.control({ type: 'play.pause', session, generation: 0, turn: 1 })
  cloud.turnEnd!('turn_eos')
  cloud.pcm(Buffer.alloc(1280, 77))
  expect(r.events).toContainEqual(expect.objectContaining({ type: 'play.cut', turn: 1, reason: 'superseded' }))
  expect(r.events.at(-1)).toMatchObject({ type: 'play.begin', turn: 2 })
  expect(r.played.at(-1)![0]).toBe(77)

  // Safety auto-resume cap: a client that pauses without resuming cannot deadlock playout.
  const c = rig()
  const { session: s2 } = c.start('audio')
  const cloud2 = c.turns[0]!
  cloud2.ready()
  for (let i = 0; i < 12; i++) cloud2.pcm(Buffer.alloc(1280, i + 1))
  c.client.control({ type: 'play.pause', session: s2, generation: 0, turn: 1 })
  for (let i = 0; i < 24; i++) c.client.pcm(packet)
  expect(c.played).toHaveLength(4)
  c.client.pcm(packet) // 25th tick hits MAX_PAUSE_TICKS -> resumes
  expect(c.played).toHaveLength(5)
  expect(c.played[4]![0]).toBe(5)

  // Unannounced pause fails protocol.
  const bad = rig()
  const { session: s3 } = bad.start('audio')
  bad.turns[0]!.ready()
  bad.client.control({ type: 'play.pause', session: s3, generation: 0, turn: 1 })
  expect(bad.events.at(-1)?.code).toBe('protocol')
})
