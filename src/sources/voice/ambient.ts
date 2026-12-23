/** The room-facing voice source. Each accepted local span has one speaker and one Live connection. */
import { randomUUID } from 'node:crypto'
import QRCode from 'qrcode'
import type { LanVoiceSession, VoiceSessionCallbacks } from '../../app/devices/ws-gateway.ts'
import type { VoiceGuests } from '../../app/voice-guests.ts'
import type { PerformanceMetric } from '../../app/performance-types.ts'
import type { MemberPrincipal, PublicPrincipal } from '../../ingress/identity.ts'
import { leadingCall } from '../../ingress/group-address.ts'
import type { VoiceAnalyzer } from './analysis.ts'
import { streamLive, type LiveHistory } from './live.ts'
import { bytesPerMs, rms, VoiceVad, type VadConfig } from './pcm.ts'

const outputSilenceRms = 100
const outputSilenceTailMs = 200

export interface MemberDelegationResult {
  readonly accepted: boolean
  readonly requestId?: string
  readonly message?: string
}

interface AmbientOptions {
  session: LanVoiceSession; analyzer: VoiceAnalyzer; config: VadConfig; valid(): boolean
  principal: MemberPrincipal | PublicPrincipal
  key: string; endpoint?: string; voice: string; wakeNames: string[]; taskEnabled: boolean; frameIntervalMs?: number
  persona(): { revision: number; text: string }
  portalOrigin(): string | undefined
  guests: VoiceGuests
  delegateMember?(input: { deviceId: string; captureId: string; utteranceId: string; text: string; memberId: string }): MemberDelegationResult
  measure(metric: PerformanceMetric, elapsed: number): void
  health(ready: boolean): void
}

interface PendingQuestion { speaker: string; history: LiveHistory[]; until: number }
interface Turn {
  abort: AbortController; deadline: ReturnType<typeof setTimeout>; speaker: string; text: string; lastVoice: number
  caption: string; queue: Buffer[]; queueBytes: number; firstAudio: boolean; outputSilenceMs: number
  delegated?: string; requestId?: string
}

/** Owns one terminal capture, ephemeral speakers and the currently authorized Live turn. */
export class AmbientVoice implements VoiceSessionCallbacks {
  private readonly capture = randomUUID()
  private readonly guests = new Map<string, string>()
  private readonly speakers = new Map<string, number>()
  private readonly vad = new VoiceVad()
  private format = false
  private closed = false
  private analysis?: AbortController
  private turn?: Turn
  private playback?: ReturnType<typeof setTimeout>
  private idle?: ReturnType<typeof setTimeout>
  private echoUntil = 0
  private question?: PendingQuestion

  constructor(private readonly options: AmbientOptions) {}

  onFormat(format: { encoding: string; rate: number; channels: number }): void {
    this.format = format.encoding === 'pcm_s16le' && format.rate === 16000 && format.channels === 1
    if (!this.format) this.onInterrupt()
    this.options.session.sendVoiceState(this.format ? 'listening' : 'error')
  }

  onPcmFrame(frame: Buffer): void {
    if (this.closed || !this.format || performance.now() < this.echoUntil) return
    const utterance = this.vad.frame(frame, this.options.config)
    if (!utterance || this.analysis) return
    const analysis = this.analysis = new AbortController()
    void this.analyze(utterance.pcm, utterance.lastVoice, analysis.signal).catch(() => {
      if (analysis.signal.aborted || this.closed) return
      this.options.health(false)
      this.options.session.sendVoiceState('error')
    }).finally(() => { if (this.analysis === analysis) this.analysis = undefined })
  }

  private async analyze(pcm: Buffer, lastVoice: number, signal: AbortSignal): Promise<void> {
    const { session, wakeNames, analyzer, principal } = this.options
    const spans = await analyzer.analyze(pcm, signal)
    if (signal.aborted || this.closed || !this.options.valid()) return
    this.options.health(true)
    const question = this.question
    for (const span of spans) {
      const text = span.text.trim().slice(0, 8000)
      const called = leadingCall(text, wakeNames, true)
      const speakerId = span.speaker ?? (principal.kind === 'member' ? 'owner' : undefined)
      const history = question && question.speaker === speakerId && question.until > Date.now() ? question.history : undefined
      if (!text || !called && !history) continue
      if (!speakerId) { if (called) session.sendToolProgress('没听清，请再说一遍。'); continue }
      if (!Number.isInteger(span.startSample) || !Number.isInteger(span.endSample)
        || span.startSample < 0 || span.startSample >= span.endSample || span.endSample * 2 > pcm.length) continue
      this.finish()
      this.question = undefined
      this.options.measure('voice_address', performance.now() - lastVoice)
      const label = this.speakers.get(speakerId) ?? this.speakers.size + 1
      this.speakers.set(speakerId, label)
      session.sendSpeakerLabel(principal.kind === 'member' ? '已绑定成员' : `发言人 ${label}`)
      session.sendVoiceState('thinking')
      this.converse(pcm.subarray(span.startSample * 2, span.endSample * 2), speakerId, text, lastVoice, history ?? [])
      return
    }
  }

  private converse(pcm: Buffer, speaker: string, text: string, lastVoice: number, history: LiveHistory[]): void {
    const { session, measure } = this.options
    const fail = () => {
      if (this.turn !== turn) return
      this.finish()
      this.options.health(false)
      session.sendVoiceState('error')
    }
    const turn: Turn = { abort: new AbortController(), deadline: setTimeout(fail, 18_000 + pcm.length / bytesPerMs), speaker, text, lastVoice,
      caption: '', queue: [], queueBytes: 0, firstAudio: false, outputSilenceMs: 0 }
    this.turn = turn
    const utteranceId = randomUUID()
    const persona = this.options.persona()
    const { principal } = this.options
    const roleGuidance = principal.kind === 'member'
      ? [
        'You speak through this member’s paired personal voice terminal. Answer conversational questions directly and briefly. Ask one clear question when you need clarification.',
        'Delegate only an explicit request to do a task or operate a device.',
        'Only mention a received or accepted task after the application sends that exact status. Keep detailed task results off the speaker; full results appear in the personal space.',
      ]
      : [
        'You speak through a shared terminal in a physical room. Answer conversational questions directly and briefly. Ask one clear question when you need clarification.',
        'Delegate only an explicit request to do a task. For member data, accounts or device control, tell the speaker to sign in and submit it in their personal space.',
        'Only mention a received or accepted task after the application sends that exact status. Keep detailed task results and pickup codes off the speaker.',
      ]
    const live = streamLive({ apiKey: this.options.key, url: this.options.endpoint, voice: this.options.voice, pcm, history,
      signal: turn.abort.signal, frameIntervalMs: this.options.frameIntervalMs,
      instructions: [persona.text || 'You are CoNest. Use the speaker’s language and answer briefly.', `Shared persona revision ${persona.revision}.`,
        ...roleGuidance].join('\n'),
      onAudio: chunk => {
        if (this.turn !== turn) return
        for (let i = 0; i < chunk.length; i += 640) {
          const frame = chunk.subarray(i, i + 640)
          // Live can stream silence continuously. Preserve a short tail and let playback finish during longer silence.
          if (rms(frame) < outputSilenceRms) {
            if ((!turn.firstAudio && !turn.queue.length) || turn.outputSilenceMs >= outputSilenceTailMs) continue
            turn.outputSilenceMs += frame.length / bytesPerMs
          } else turn.outputSilenceMs = 0
          if (turn.queueBytes + frame.length > 4_000 * bytesPerMs) return fail()
          turn.queue.push(frame)
          turn.queueBytes += frame.length
        }
        if (turn.queue.length) this.play(turn, fail)
      },
      onCaption: delta => {
        if (this.turn !== turn) return
        turn.caption = (turn.caption + delta).slice(-2000)
        session.sendSubtitle(turn.caption.slice(-240))
        if (turn.firstAudio && !turn.queue.length && !this.playback) this.scheduleEnd(turn)
      },
      onDelegation: id => {
        if (this.turn !== turn || turn.delegated || !this.options.valid()) return
        turn.delegated = id
        if (principal.kind === 'member' && this.options.delegateMember) {
          try {
            const outcome = this.options.delegateMember({
              deviceId: session.deviceId,
              captureId: this.capture,
              utteranceId,
              text,
              memberId: principal.memberId,
            })
            if (!outcome.accepted) {
              live.commentary(id, outcome.message ?? '请在已登录的个人空间提交任务。')
              return
            }
            turn.requestId = outcome.requestId
            session.sendToolProgress('已收到，等待评估。')
            measure('voice_receipt', performance.now() - lastVoice)
            live.commentary(id, outcome.message ?? '已提交到你的个人空间，正在评估。')
          } catch {
            session.sendToolProgress('提交未完成，请重试。')
            live.commentary(id, '提交未完成，请重试。')
          }
          return
        }
        const origin = this.options.portalOrigin()
        if (!this.options.taskEnabled || !origin) { live.commentary(id, '请在已登录的个人空间提交任务。'); return }
        try {
          const receipt = this.options.guests.submit(session.deviceId, this.capture, utteranceId, text, this.guests.get(speaker))
          if (!receipt) return
          this.guests.set(speaker, receipt.guestId)
          turn.requestId = receipt.requestId
          session.sendToolProgress('已收到，等待评估。')
          const pickup = `${origin}/g/${receipt.requestId}/#code=${receipt.code}`
          void QRCode.toDataURL(pickup, { width: 256, margin: 3 }).then(qr => {
            if (!this.closed && this.options.valid()) session.sendVoicePickup(pickup, qr)
          }).catch(() => {
            if (!this.closed && this.options.valid()) session.sendVoicePickup(pickup)
          })
          measure('voice_receipt', performance.now() - lastVoice)
          live.commentary(id, '已收到请求，正在评估。请用屏幕上的取件链接查看进度。')
        } catch { session.sendToolProgress('提交未完成，请重试。'); live.commentary(id, '提交未完成，请重试。') }
      },
      onError: fail,
    })
  }

  private play(turn: Turn, fail: () => void): void {
    if (this.playback || this.turn !== turn) return
    clearTimeout(this.idle)
    const frame = turn.queue.shift()
    if (!frame) { this.scheduleEnd(turn); return }
    turn.queueBytes -= frame.length
    if (!this.options.session.sendPcmFrame(frame)) return fail()
    if (!turn.firstAudio) {
      turn.firstAudio = true
      this.options.measure('voice_first_audio', performance.now() - turn.lastVoice)
    }
    const now = performance.now()
    this.echoUntil = Math.max(now + 240, this.echoUntil) + frame.length / bytesPerMs
    this.playback = setTimeout(() => { this.playback = undefined; this.play(turn, fail) }, this.options.frameIntervalMs ?? frame.length / bytesPerMs)
  }

  private scheduleEnd(turn: Turn): void {
    clearTimeout(this.idle)
    this.idle = setTimeout(() => {
      if (this.turn !== turn) return
      if (!turn.delegated && /[?？]\s*$/u.test(turn.caption)) this.question = { speaker: turn.speaker,
        history: [{ role: 'user', text: turn.text }, { role: 'assistant', text: turn.caption }], until: Date.now() + 15_000 }
      this.finish()
      this.options.session.sendVoiceState('turn_complete')
    }, 600)
  }

  private finish(): void {
    const turn = this.turn
    this.turn = undefined
    if (turn) { clearTimeout(turn.deadline); turn.abort.abort() }
    clearTimeout(this.playback); this.playback = undefined
    clearTimeout(this.idle); this.idle = undefined
  }

  accepted(requestId: string): void {
    const turn = this.turn
    if (turn?.requestId !== requestId) return
    this.options.session.sendToolProgress('已接单，可在取件页查看进度。')
  }

  onInterrupt(): void {
    this.analysis?.abort()
    this.analysis = undefined
    this.finish()
    this.question = undefined
    this.echoUntil = performance.now() + 240
    this.vad.reset()
  }

  onClose(): void {
    if (this.closed) return
    this.closed = true
    this.onInterrupt()
    this.options.analyzer.close()
    this.guests.clear()
    this.speakers.clear()
  }
}
