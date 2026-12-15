import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import https from 'node:https'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { bytesPerMs } from './pcm.ts'

export const liveModel = 'gpt-live-1.1'
const endpoint = 'wss://api.openai.com/v1/live/sessions'

/** Read the mounted credential only when room voice needs it. The key stays out of the process environment. */
export function configuredLiveKey(): string | undefined {
  const path = process.env.OPENAI_API_KEY_FILE?.trim()
  if (!path) return process.env.OPENAI_API_KEY?.trim() || undefined
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    if (!fstatSync(fd).isFile()) return undefined
    const bytes = Buffer.alloc(4097)
    const used = readSync(fd, bytes)
    if (used === bytes.length) return undefined
    const key = bytes.toString('utf8', 0, used).trim()
    return /^[!-~]+$/u.test(key) ? key : undefined
  } catch { return undefined }
  finally { if (fd !== undefined) closeSync(fd) }
}

export interface LiveHistory { role: 'user' | 'assistant'; text: string }
interface LiveOptions {
  apiKey: string; url?: string; voice: string; instructions: string; history: LiveHistory[]; frameIntervalMs?: number
  pcm: Buffer; signal: AbortSignal
  onAudio(pcm: Buffer): void; onCaption(delta: string): void; onDelegation(id: string): void; onError(): void
}

/** One selected local utterance per primary connection, so a late delegation cannot address another speaker. */
export function streamLive(options: LiveOptions): { commentary(id: string, text: string): void } {
  const { signal } = options
  const url = options.url ?? endpoint
  // ws provides its own TLS connection unless given an agent. Use Node's configured HTTPS proxy for secure connections.
  const ws = new WebSocket(url, { agent: new URL(url).protocol === 'wss:' ? https.globalAgent : undefined,
    headers: { Authorization: `Bearer ${options.apiKey}` }, handshakeTimeout: 6_000,
    maxPayload: 512_000, perMessageDeflate: false })
  let started = false, closing = false
  const timeout = setTimeout(() => fail(), 7_000)
  let fallback: ReturnType<typeof setTimeout> | undefined
  const send = (type: string, fields: Record<string, unknown> = {}) => {
    if (ws.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify({ type, event_id: randomUUID(), ...fields }))
    return true
  }
  const close = () => {
    if (closing) return
    closing = true
    clearTimeout(timeout)
    if (started && send('session.close')) fallback = setTimeout(() => ws.terminate(), 1_000)
    else ws.terminate()
  }
  const fail = () => { if (!closing && !signal.aborted) options.onError(); close() }
  signal.addEventListener('abort', close, { once: true })
  ws.on('close', () => {
    clearTimeout(timeout); clearTimeout(fallback)
    signal.removeEventListener('abort', close)
    if (!closing && !signal.aborted) options.onError()
  })
  ws.on('error', fail)
  ws.on('open', () => send('session.start', { session: {
    model: liveModel, instructions: options.instructions, store: false,
    audio: { format: { type: 'audio/pcm', rate: 16000 }, output: { voice: options.voice } },
    delegation: { type: 'client', acknowledgement_delay_ms: 800 },
    ...(options.history.length ? { input: options.history.map(({ role, text }) => ({ type: 'message', role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] })) } : {}),
  } }))
  const sendAudio = async () => {
    // Once the approved span ends, silence allows Live to detect the end without receiving more room audio.
    const pcm = Buffer.concat([options.pcm, Buffer.alloc(800 * bytesPerMs)])
    const frameBytes = 80 * bytesPerMs
    for (let i = 0; i < pcm.length && !closing && !signal.aborted; i += frameBytes) {
      if (ws.bufferedAmount > 512_000 || !send('session.input_audio.append', { audio: pcm.subarray(i, i + frameBytes).toString('base64') })) return fail()
      if ((options.frameIntervalMs ?? 80) > 0) await sleep(options.frameIntervalMs ?? 80, undefined, { signal })
    }
  }
  ws.on('message', (data, binary) => {
    if (binary) return
    let event: Record<string, unknown>
    try { event = JSON.parse(data.toString()) } catch { return fail() }
    if (!event || typeof event !== 'object') return fail()
    if (event.type === 'session.closed') { ws.close(); return }
    if (closing || signal.aborted) return
    if (event.type === 'error') return fail()
    if (event.type === 'session.started' && !started) {
      started = true; clearTimeout(timeout)
      void sendAudio().catch(fail)
      return
    }
    if (!started) return
    if (event.type === 'session.output_audio.delta' && typeof event.delta === 'string') {
      const pcm = Buffer.from(event.delta, 'base64')
      if (pcm.length && pcm.length % 2 === 0) options.onAudio(pcm)
    } else if (event.type === 'session.output_transcript.delta' && typeof event.delta === 'string') options.onCaption(event.delta)
    else if (event.type === 'session.delegation.created' && event.delegation && typeof event.delegation === 'object'
      && 'target' in event.delegation && event.delegation.target === 'client' && 'id' in event.delegation && typeof event.delegation.id === 'string'
      && event.delegation.id.length > 0 && event.delegation.id.length <= 256) {
      send('session.thinking.append', { delegation_id: event.delegation.id, content: '' })
      options.onDelegation(event.delegation.id)
    }
  })
  if (signal.aborted) close()
  return { commentary: (id, text) => { if (!closing && !signal.aborted) send('session.commentary.append', { delegation_id: id, content: text }) } }
}
