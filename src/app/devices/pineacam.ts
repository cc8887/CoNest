import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebSocket } from 'ws'

export interface CamStream {
  append(pcm: Buffer, jpeg?: Buffer): void
  close(): void
}

export interface CamProvider {
  readLabel(jpeg: Buffer, signal: AbortSignal): Promise<string>
  open(mode: 'audio' | 'video', callbacks: {
    ready(): void
    pcm(data: Buffer): void
    turnEnd?(reason?: 'listen' | 'turn_eos'): void
    error(): void
  }): CamStream
}

// The capture clock paces playout across Wi-Fi. Front-load 160 ms and then
// replenish one packet per 40 ms tick. The DAC has its own clock and queue.
const AUDIO_LEAD = 4
const MAX_PENDING_AUDIO = 250
const MAX_PAUSE_TICKS = 25

// No device, session, token, transcript or media fields. Only fixed states and counters.
export interface CamStatus {
  event: 'connected' | 'starting' | 'listening' | 'reply' | 'model_end' | 'interrupt' | 'video_gap' | 'audio_drop' | 'closed'
  mode?: 'audio' | 'video' | 'photo'
  inputPackets: number
  frames: number
  outputPackets: number
  peakBufferedMs: number
  reason?: string
}
type ObserveCam = (status: CamStatus) => void

export const FRAME_MAX = 2 * 1024 * 1024

/** Inspect JPEG SOF, never decode untrusted image data into a full raster. */
export function jpegSize(data: Buffer): string | undefined {
  if (data.length < 32 || data.length > FRAME_MAX || data.readUInt16BE() !== 0xffd8 ||
    data.readUInt16BE(data.length - 2) !== 0xffd9) return
  let p = 2
  while (p + 9 < data.length && data[p] === 255) {
    const marker = data[p + 1], length = data.readUInt16BE(p + 2)
    if (length < 2 || p + 2 + length > data.length) return
    if (marker === 0xc0 || marker === 0xc2) {
      if (length < 11 || data[p + 4] !== 8) return
      return data.readUInt16BE(p + 7) + 'x' + data.readUInt16BE(p + 5)
    }
    p += 2 + length
  }
}

/** Enforces one active device across the control socket and the bounded image endpoint. */
export class PineacamGateway {
  private active?: CamSession
  constructor(private readonly provider: CamProvider, private readonly observe?: ObserveCam) {}

  attach(id: string, socket: WebSocket, authorized: () => boolean): CamSession {
    const client = new CamSession(id, socket, this.provider, authorized, () => {
      if (this.active) return false
      this.active = client
      return true
    }, () => { if (this.active === client) this.active = undefined }, this.observe)
    return client
  }

  async upload(req: IncomingMessage, res: ServerResponse, identify: () => string | undefined): Promise<void> {
    const reply = (status: number) => {
      res.writeHead(status, status === 204 ? {} : { connection: 'close' })
      res.end()
    }
    const client = this.active
    if (!client || client.deviceId !== identify() || !client.accepts(req.headers)) return reply(403)
    const length = Number(req.headers['content-length'])
    if (req.headers['content-type'] !== 'image/jpeg' || !Number.isInteger(length) || length <= 0 ||
      length > FRAME_MAX || client.uploading) return reply(400)
    client.uploading = true
    const started = performance.now()
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > length) return reply(413)
        chunks.push(chunk)
      }
      if (client !== this.active || client.deviceId !== identify() || !client.accepts(req.headers) ||
          performance.now() - started > 2000) return reply(409)
      reply(size === length && client.frame(req.headers, Buffer.concat(chunks)) ? 204 : 422)
    } catch { if (!res.headersSent) reply(400) }
    finally { client.uploading = false }
  }
}

/** Public, anonymous CAM only. No personal trigger, MCP or voice fallback. */
export class CamSession {
  uploading = false
  private sid?: string
  private greeted = false
  private mode?: 'audio' | 'video' | 'photo'
  private generation = 0
  private deadline?: NodeJS.Timeout
  private watchdog?: NodeJS.Timeout
  private lastInterrupt = -Infinity
  private stream?: CamStream
  private ready = false
  private turn = 1
  private playingTurn = 0
  private endedPlayingTurn = 0
  private mutedTurn = 0
  private pausedTurn = 0
  private pausedTicks = 0
  private unitsSent = 0
  private lastEndedTurn = 0
  private lastEndedReason?: 'listen' | 'turn_eos'
  private lastEndedAtUnit = 0
  private missedFrame = false
  private overflow = false
  private inputPackets = 0
  private frames = 0
  private outputPackets = 0
  private peakPending = 0
  private audioLead = AUDIO_LEAD
  private pendingAudio: { turn: number; data: Buffer }[] = []
  private packets: Buffer[] = []
  private recent: Buffer[] = []
  private sample = 0
  private lastUnit = 0
  private seq = 0
  private image?: { jpeg: Buffer; sample: number; at: number }
  private capture?: { id: string; at: number }
  private review?: AbortController
  private reviewTimer?: NodeJS.Timeout
  private lastReview = -Infinity
  private readonly cancel = new AbortController()

  constructor(readonly deviceId: string, private readonly ws: WebSocket, private readonly provider: CamProvider,
    private readonly authorized: () => boolean, private readonly acquire: () => boolean,
    private readonly release: () => void, private readonly observe?: ObserveCam) {}

  private report(event: CamStatus['event'], reason?: string): void {
    try {
      this.observe?.({ event, mode: this.mode, inputPackets: this.inputPackets, frames: this.frames,
        outputPackets: this.outputPackets, peakBufferedMs: this.peakPending * 40, reason })
    } catch { /* Diagnostic storage must not affect the media path. */ }
  }

  private send(type: string, fields: Record<string, unknown> = {}): void {
    if (this.ws.readyState === 1 && !this.cancel.signal.aborted)
      this.ws.send(JSON.stringify({ type, session: this.sid, generation: this.generation, ...fields }))
  }

  private fail(code = 'cloud_error'): void {
    this.send('av.error', { code })
    this.end(code)
    if (this.ws.readyState === 1) this.ws.close(4400, code)
  }

  stop(): void { this.end('link_closed') }

  private end(reason: string): void {
    if (this.cancel.signal.aborted) return
    this.cancel.abort()
    this.cancelReview()
    clearTimeout(this.deadline)
    clearTimeout(this.watchdog)
    this.generation++
    this.stream?.close()
    this.pendingAudio = []
    this.packets = []
    this.recent = []
    this.image = undefined
    this.release()
    this.report('closed', reason)
  }

  private timeout(ms: number): void {
    clearTimeout(this.watchdog)
    this.watchdog = setTimeout(() => this.fail('timeout'), ms)
    this.watchdog.unref()
  }

  private cancelReview(): void {
    clearTimeout(this.reviewTimer)
    this.capture = undefined
    const active = this.review
    this.review = undefined
    active?.abort()
  }

  private completeReview(id: string, gen: number, text = ''): void {
    if (this.capture?.id !== id || !this.valid(gen)) return
    this.cancelReview()
    if (this.mode === 'photo') clearTimeout(this.watchdog)
    this.send('label', { capture: id, text })
  }

  private valid(gen: number): boolean {
    if (this.cancel.signal.aborted || gen !== this.generation || this.ws.readyState !== 1) return false
    if (!this.authorized()) { this.fail('unauthorized'); return false }
    return true
  }

  control(msg: Record<string, unknown>): void {
    if (!this.valid(this.generation)) return
    if (msg.type === 'av.hello' && !this.greeted && msg.version === 1) {
      this.greeted = true
      this.report('connected')
      return this.send('av.ready', { version: 1, replyCuts: true, replyPause: true })
    }
    const mode = msg.mode
    if (msg.type === 'session.start' && this.greeted && !this.sid &&
      (mode === 'audio' || mode === 'video' || mode === 'photo')) {
      if (!this.acquire()) return this.fail('busy')
      this.sid = randomUUID()
      this.mode = mode
      this.report('starting')
      this.deadline = setTimeout(() => this.fail('timeout'), 900_000)
      this.deadline.unref()
      this.send('session.started', { mode })
      if (mode !== 'photo') this.open(mode)
      return
    }
    if (!this.sid || msg.session !== this.sid) return this.fail('protocol')
    if (msg.type === 'session.stop') return this.fail('stopped')
    if (msg.type === 'capture.cancel' && this.mode === 'video' && msg.generation === this.generation) {
      if (msg.capture === this.capture?.id) this.cancelReview()
      return
    }
    if (msg.type === 'capture.request' && msg.generation === this.generation &&
        ((this.mode === 'photo' && this.seq === 0) || (this.mode === 'video' && this.ready))) {
      const now = performance.now()
      if (this.capture || now - this.lastReview < 2500) return this.send('capture.busy')
      this.lastReview = now
      const id = randomUUID(), gen = this.generation
      this.capture = { id, at: now }
      this.reviewTimer = setTimeout(() => this.completeReview(id, gen), 2000)
      this.reviewTimer.unref()
      return this.send('capture.ready', { capture: id })
    }
    if (msg.type === 'play.pause' && this.ready && this.stream && msg.generation === this.generation &&
        typeof msg.turn === 'number' && Number.isSafeInteger(msg.turn) && msg.turn > 0 &&
        msg.turn <= this.playingTurn) {
      if (msg.turn !== this.playingTurn || msg.turn <= this.mutedTurn || msg.turn <= this.endedPlayingTurn) return
      if (this.pausedTurn !== msg.turn) {
        this.pausedTurn = msg.turn
        this.pausedTicks = 0
      }
      return
    }
    if (msg.type === 'play.resume' && this.ready && this.stream && msg.generation === this.generation &&
        typeof msg.turn === 'number' && Number.isSafeInteger(msg.turn) && msg.turn > 0 &&
        msg.turn <= this.playingTurn) {
      if (msg.turn !== this.pausedTurn) return
      this.pausedTurn = 0
      this.pausedTicks = 0
      this.audioLead = AUDIO_LEAD
      this.playNext()
      return
    }
    if (msg.type === 'play.cut' && this.ready && this.stream && msg.generation === this.generation &&
        typeof msg.turn === 'number' && Number.isSafeInteger(msg.turn) && msg.turn > 0 &&
        msg.turn <= this.playingTurn) {
      // The acknowledgement and PCM share the ordered control socket. Never
      // retag late packets from a cut answer as the next reply. Input, clock,
      // pending camera frames and cloud conversation continue uninterrupted.
      if (msg.turn !== this.playingTurn || msg.turn <= this.mutedTurn) return
      this.mutedTurn = msg.turn
      if (this.pausedTurn <= this.mutedTurn) { this.pausedTurn = 0; this.pausedTicks = 0 }
      this.pendingAudio = this.pendingAudio.filter(chunk => chunk.turn > this.mutedTurn)
      this.audioLead = AUDIO_LEAD
      this.report('interrupt', msg.reason === 'near_voice' ? 'near_voice' : 'manual')
      this.send('play.cut', { turn: msg.turn })
      this.playNext()
      return
    }
    if (msg.type === 'interrupt' && msg.generation === this.generation + 1 &&
        (this.mode === 'audio' || this.mode === 'video') && this.stream) {
      if (performance.now() - this.lastInterrupt < 700) return this.fail('busy')
      this.lastInterrupt = performance.now()
      this.report('interrupt')
      this.cancelReview()
      // Start a fresh cloud turn. Never assign late packets to a new playback epoch.
      this.generation++
      this.stream.close()
      this.image = undefined
      // Spoken interruptions take several frames to detect. The new cloud
      // stream starts with that syllable, never with an old image or reply.
      this.packets = msg.reason === 'near_voice' ? this.recent : []
      this.recent = []
      this.lastUnit = -640 * this.packets.length
      this.sample = 0
      this.open(this.mode)
      return
    }
    this.fail('protocol')
  }

  private open(mode: 'video' | 'audio'): void {
    const gen = this.generation
    this.ready = this.missedFrame = this.overflow = false
    this.playingTurn = this.endedPlayingTurn = this.mutedTurn = 0
    this.pausedTurn = this.pausedTicks = 0
    this.unitsSent = this.lastEndedTurn = this.lastEndedAtUnit = 0
    this.lastEndedReason = undefined
    this.turn = 1
    this.pendingAudio = []
    this.audioLead = AUDIO_LEAD
    this.timeout(24_000)
    try {
      this.stream = this.provider.open(mode, {
        ready: () => {
          if (!this.valid(gen)) return
          this.ready = true
          this.timeout(5000)
          this.send('listening')
          this.report('listening')
        },
        pcm: data => {
          if (!this.valid(gen) || !this.ready) return
          if (data.length !== 1280) return this.fail('protocol')
          if (this.turn <= this.mutedTurn) return
          // Preempt stale queued audio from an earlier turn once O5 begins a
          // new reply after yielding ('listen'), after a newer 1s uplink unit,
          // or while the device holds that earlier turn paused on barge-in.
          if (this.playingTurn > 0 && this.playingTurn < this.turn &&
              this.playingTurn > this.mutedTurn && this.playingTurn > this.endedPlayingTurn &&
              (this.pausedTurn === this.playingTurn ||
               (this.lastEndedTurn >= this.playingTurn &&
                (this.lastEndedReason === 'listen' || this.unitsSent > this.lastEndedAtUnit)))) {
            const stale = this.playingTurn
            this.mutedTurn = this.turn - 1
            this.pausedTurn = 0
            this.pausedTicks = 0
            this.pendingAudio = this.pendingAudio.filter(chunk => chunk.turn > this.mutedTurn)
            this.audioLead = AUDIO_LEAD
            this.report('interrupt', 'superseded')
            this.send('play.cut', { turn: stale, reason: 'superseded' })
          }
          if (this.pendingAudio.length >= MAX_PENDING_AUDIO) {
            this.pendingAudio.shift()
            if (!this.overflow) this.report('audio_drop')
            this.overflow = true
          }
          this.pendingAudio.push({ turn: this.turn, data })
          this.playNext()
          this.peakPending = Math.max(this.peakPending, this.pendingAudio.length)
        },
        turnEnd: reason => {
          if (!this.valid(gen) || !this.ready) return
          // A cloud output boundary is not proof of user speech or local playout.
          if (reason === 'listen' || reason === 'turn_eos') this.report('model_end', reason)
          this.lastEndedTurn = this.turn
          this.lastEndedReason = reason
          this.lastEndedAtUnit = this.unitsSent
          // Preserve the distinction between an inter-unit pause and a
          // completed reply, including when TTS is ahead of Wi-Fi playout.
          if (this.playingTurn === this.turn && this.turn > this.mutedTurn &&
              this.pendingAudio.at(-1)?.turn !== this.turn) {
            this.endedPlayingTurn = this.turn
            if (this.pausedTurn === this.turn) { this.pausedTurn = 0; this.pausedTicks = 0 }
            this.send('play.end', { turn: this.turn })
          }
          this.turn++
        },
        error: () => { if (this.valid(gen)) this.fail() },
      })
    } catch { this.fail() }
  }

  private playNext(): void {
    if (!this.audioLead || !this.pendingAudio.length || !this.valid(this.generation)) return
    if (this.pausedTurn && this.pendingAudio[0]!.turn === this.pausedTurn) return
    if (this.ws.bufferedAmount > 128_000) return
    this.audioLead--
    const { turn, data } = this.pendingAudio.shift()!
    if (this.pendingAudio.length < MAX_PENDING_AUDIO / 2) this.overflow = false
    const first = this.playingTurn !== turn
    if (first) {
      this.playingTurn = turn
      this.send('play.begin', { turn })
    }
    this.ws.send(data, { binary: true })
    this.outputPackets++
    if (first) this.report('reply')
    if (turn < this.turn && this.pendingAudio[0]?.turn !== turn) {
      this.endedPlayingTurn = turn
      if (this.pausedTurn === turn) { this.pausedTurn = 0; this.pausedTicks = 0 }
      this.send('play.end', { turn })
    }
  }

  pcm(data: Buffer): void {
    if (data.length !== 1280 || !this.stream || this.cancel.signal.aborted || this.ws.readyState !== 1)
      return this.fail('protocol')
    this.inputPackets++
    if (this.ready) {
      if (this.pausedTurn) {
        this.pausedTicks++
        if (this.pausedTicks >= MAX_PAUSE_TICKS) {
          this.pausedTurn = 0
          this.pausedTicks = 0
          this.audioLead = AUDIO_LEAD
        }
      }
      if (!this.pausedTurn) {
        this.audioLead = Math.min(AUDIO_LEAD, this.audioLead + 1)
        this.playNext()
        if (this.cancel.signal.aborted) return
      }
    }
    this.sample += 640
    this.packets.push(data)
    this.recent.push(data)
    if (this.recent.length > 6) this.recent.shift()
    if (this.packets.length > 75) return this.fail('congested')
    if (this.ready && this.packets.length >= 25) {
      if (!this.valid(this.generation)) return
      const picture = this.image
      if (this.mode === 'video' && (!picture || picture.sample <= this.lastUnit ||
          picture.sample > this.lastUnit + 16000 || performance.now() - picture.at > 1600)) {
        // A lost HTTPS request must not splice a future frame onto old audio.
        // Allow 600 ms jitter, then skip one incomplete unit. A persistent
        // video failure still stops capture and requires new consent.
        if (this.packets.length < 40 && (!picture || picture.sample <= this.lastUnit + 16000)) return
        if (this.missedFrame) return this.fail('frame_error')
        this.missedFrame = true
        this.lastUnit += 16000
        this.packets.splice(0, 25)
        if (picture && picture.sample <= this.lastUnit) this.image = undefined
        this.report('video_gap')
        return
      }
      this.missedFrame = false
      this.lastUnit += 16000
      this.image = undefined
      this.timeout(4000)
      this.unitsSent++
      try { this.stream.append(Buffer.concat(this.packets.splice(0, 25)), picture?.jpeg) }
      catch { this.fail() }
    }
  }

  accepts(h: IncomingMessage['headers']): boolean {
    const sample = Number(h['x-cam-sample']), seq = Number(h['x-cam-frame'])
    if (!this.sid || this.sid !== h['x-cam-session'] || String(this.generation) !== h['x-cam-generation'] ||
        !Number.isSafeInteger(seq) || seq <= this.seq || !this.valid(this.generation)) return false
    if (this.mode === 'photo') return !this.review && !!this.capture && this.capture.id === h['x-cam-capture'] &&
      performance.now() - this.capture.at <= 2000
    return this.mode === 'video' && Number.isSafeInteger(sample) && sample > 0 &&
      sample > (this.image?.sample ?? this.lastUnit) && sample <= this.sample + 3200
  }

  frame(h: IncomingMessage['headers'], jpeg: Buffer): boolean {
    if (!this.accepts(h)) return false
    const size = jpegSize(jpeg)
    if (size !== '640x480' && !(this.mode === 'photo' && size === '1280x960') &&
        !(this.mode === 'video' && size === '416x312')) return false
    this.frames++
    this.seq = Number(h['x-cam-frame'])
    if (this.mode === 'video') {
      this.image = { jpeg, sample: Number(h['x-cam-sample']), at: performance.now() }
      // Stale review tags may race cancellation. Consume the valid video
      // frame as usual, but never issue a speculative label request.
      if (!h['x-cam-capture']) return true
    }
    const capture = this.capture
    if (capture && h['x-cam-capture'] === capture.id && !this.review &&
        performance.now() - capture.at <= 2000) {
      const gen = this.generation
      this.review = new AbortController()
      clearTimeout(this.reviewTimer)
      this.reviewTimer = setTimeout(() => this.completeReview(capture.id, gen), this.mode === 'video' ? 6000 : 17000)
      this.reviewTimer.unref()
      void this.provider.readLabel(jpeg, this.review.signal).then(
        text => this.completeReview(capture.id, gen, text),
        () => this.completeReview(capture.id, gen))
    }
    return true
  }
}
