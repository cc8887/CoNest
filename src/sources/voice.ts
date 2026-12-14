/**
 * Decoupled Voice Surface Source (`kind: 'voice'`):
 * Consumes authenticated `voice`-capable sessions from `LanGatewayServer` / `DeviceRegistry` without owning mDNS or device tokens.
 * Routes member utterances into CoNest's private router & shared ticket queue, and streams replies/subtitles/PCM audio back.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, type ChannelRef, type OutboundMessage, type ReceiveResult, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { allowedSender } from '../policy.ts'
import type { DeviceRegistry } from '../app/devices/registry.ts'
import type { LanVoiceSession, VoiceSessionCallbacks } from '../app/devices/ws-gateway.ts'
import type { Members } from '../app/members.ts'
import type { Store } from '../app/store.ts'
import type { SourceKind } from './kind.ts'
import { personalTrigger } from './personal.ts'

const VOICE = 'voice'
const PCM_FRAME_BYTES = 640 // 20ms of 16 kHz mono 16-bit little-endian PCM

export interface VoiceSpeechProvider {
  /** Transcribe a segmented 16 kHz mono s16le PCM utterance into text; returning empty string ignores background noise. */
  transcribe?(pcm16kMonoLe: Buffer, meta: { deviceId: string; memberId: string }, signal: AbortSignal): Promise<string>
  /** Synthesize reply text into 16 kHz mono s16le PCM audio buffer (optional; when omitted, text subtitle is still delivered). */
  synthesize?(text: string, meta: { deviceId: string; memberId: string }, signal: AbortSignal): Promise<Buffer | undefined>
}

const VoiceConfigSchema = z.object({
  vadRmsThreshold: z.number().int().min(50).max(10_000).default(450),
  vadSilenceMs: z.number().int().min(200).max(5_000).default(700),
  maxUtteranceMs: z.number().int().min(2_000).max(30_000).default(15_000),
}).strict()

export type VoiceConfig = z.infer<typeof VoiceConfigSchema>

const addressSchema = z.object({
  scope: z.literal('dm'),
  deviceId: z.string().min(1).max(120),
  memberId: z.string().min(1).max(80),
  conversationId: z.string().min(1).max(120),
  messageId: z.string().min(1).max(256),
})

export function voiceChannel(deviceId: string, memberId: string, messageId: string): ChannelRef {
  return {
    source: VOICE,
    thread: `voice:${key(deviceId, memberId)}`,
    address: {
      scope: 'dm',
      deviceId,
      memberId,
      conversationId: deviceId,
      messageId,
    },
  }
}

function pcmRms(frame: Buffer): number {
  const samples = Math.floor(frame.byteLength / 2)
  if (samples === 0) return 0
  let sumSquares = 0
  for (let i = 0; i + 1 < frame.byteLength; i += 2) {
    const sample = frame.readInt16LE(i)
    sumSquares += sample * sample
  }
  return Math.sqrt(sumSquares / samples)
}

interface LiveVoiceDevice {
  readonly session: LanVoiceSession
  playbackAbort?: AbortController
}

export interface VoiceSurfaceHost {
  readonly store: Store
  readonly members: Pick<Members, 'isActiveMember' | 'isolated'>
  readonly devices: DeviceRegistry
  readonly speech?: VoiceSpeechProvider
  readonly lifetime: AbortSignal
  personalEnabled(): boolean
  config(): VoiceConfig
  receive(trigger: Trigger): ReceiveResult
  frameIntervalMs?: number
}

export class VoiceSurface {
  private readonly liveDevices = new Map<string, LiveVoiceDevice>()

  readonly kind: SourceKind<VoiceConfig> = {
    kind: VOICE,
    schema: VoiceConfigSchema,
    health: [],
    title: { zh: '局域网语音终端', en: 'LAN voice terminal' },
    description: { zh: '已配对局域网语音终端的实时对话与结果播报。', en: 'Live voice interaction and audio replies for paired LAN terminals.' },
    fields: [],
    scope: () => ({ listened: false, reason: 'voice_private_intake_required' }),
    channel: {
      allowed: address => {
        const parsed = addressSchema.safeParse(address).data
        return !!parsed && this.authorizedMember(parsed.deviceId) === parsed.memberId
      },
      link: () => ({ url: '', label: { zh: '语音终端', en: 'Voice terminal' } }),
      send: (_host, message) => this.deliver(message),
    },
  }

  constructor(private readonly host: VoiceSurfaceHost) {}

  private authorizedMember(deviceId: string): string | undefined {
    const owner = this.host.devices.voiceSurfaceMember(deviceId)
    if (!owner || !this.host.members.isActiveMember(owner) || !this.host.personalEnabled()) return undefined
    if (!allowedSender(this.host.store.settings(), { source: 'personal', id: owner })) return undefined
    return owner
  }

  /** Callback passed to `LanGatewayServer.subscribeVoice` to bind an authenticated `voice` device stream. */
  attachSession = (session: LanVoiceSession): VoiceSessionCallbacks | undefined => {
    if (this.authorizedMember(session.deviceId) !== session.memberId) return undefined
    const live: LiveVoiceDevice = { session }
    this.liveDevices.set(session.deviceId, live)
    session.sendVoiceState('listening')

    let preRoll: Buffer[] = []
    let speechChunks: Buffer[] = []
    let speechBytes = 0
    let silenceMs = 0
    let speaking = false
    let transcribingAbort: AbortController | undefined

    const cancelPlaybackAndTranscribe = () => {
      live.playbackAbort?.abort()
      live.playbackAbort = undefined
      transcribingAbort?.abort()
      transcribingAbort = undefined
      speechChunks = []
      speechBytes = 0
      silenceMs = 0
      speaking = false
    }

    const flushUtterance = (pcm: Buffer) => {
      if (!this.host.speech?.transcribe || this.host.lifetime.aborted) return
      if (this.authorizedMember(session.deviceId) !== session.memberId) return
      transcribingAbort?.abort()
      const abort = transcribingAbort = new AbortController()
      const signal = AbortSignal.any([this.host.lifetime, abort.signal])
      session.sendVoiceState('thinking')
      void this.host.speech.transcribe(pcm, { deviceId: session.deviceId, memberId: session.memberId }, signal)
        .then(text => {
          if (signal.aborted) return
          const trimmed = text.trim()
          if (!trimmed) {
            session.sendVoiceState('listening')
            return
          }
          this.submitUtterance(session, trimmed)
        })
        .catch(() => {
          if (!signal.aborted) session.sendVoiceState('error')
        })
    }

    return {
      onFormat: () => {
        session.sendVoiceState('listening')
      },
      onPcmFrame: frame => {
        if (!this.host.speech?.transcribe) return
        const cfg = this.host.config()
        const frameMs = Math.max(5, Math.round((frame.byteLength / 2 / 16000) * 1000))
        const rms = pcmRms(frame)
        if (!speaking) {
          preRoll.push(frame)
          if (preRoll.length > 10) preRoll.shift()
          if (rms >= cfg.vadRmsThreshold) {
            speaking = true
            silenceMs = 0
            speechChunks = [...preRoll]
            speechBytes = speechChunks.reduce((sum, b) => sum + b.byteLength, 0)
            preRoll = []
          }
          return
        }
        speechChunks.push(frame)
        speechBytes += frame.byteLength
        if (rms >= cfg.vadRmsThreshold) {
          silenceMs = 0
        } else {
          silenceMs += frameMs
        }
        const durationMs = (speechBytes / 2 / 16000) * 1000
        if (silenceMs >= cfg.vadSilenceMs || durationMs >= cfg.maxUtteranceMs) {
          const complete = Buffer.concat(speechChunks)
          speechChunks = []
          speechBytes = 0
          silenceMs = 0
          speaking = false
          flushUtterance(complete)
        }
      },
      onUtteranceText: (rawText, requestId) => {
        const trimmed = rawText.trim()
        if (!trimmed) return
        this.submitUtterance(session, trimmed, requestId)
      },
      onInterrupt: () => {
        cancelPlaybackAndTranscribe()
        session.sendVoiceState('turn_complete')
      },
      onClose: () => {
        cancelPlaybackAndTranscribe()
        if (this.liveDevices.get(session.deviceId) === live) {
          this.liveDevices.delete(session.deviceId)
        }
      },
    }
  }

  /** Submit a verified member voice utterance into CoNest's private router & ticket pipeline. */
  submitUtterance(session: LanVoiceSession, rawText: string, explicitId?: string): ReceiveResult {
    const text = rawText.trim().slice(0, 8000)
    if (!text || this.host.lifetime.aborted) return 'filtered'
    const owner = this.authorizedMember(session.deviceId)
    if (!owner || owner !== session.memberId) return 'filtered'

    const messageId = explicitId?.trim().slice(0, 120) || randomUUID()
    const reference = key(VOICE, session.deviceId, messageId)
    const base = personalTrigger(owner, reference, text)
    const channel = voiceChannel(session.deviceId, owner, messageId)
    const trigger: Trigger = {
      ...base,
      channel,
      meta: { ...base.meta, voice: { deviceId: session.deviceId, messageId } },
    }

    const result = this.host.store.atomic(() => {
      if (this.authorizedMember(session.deviceId) !== owner) return 'filtered'
      if (this.host.store.triggers.get(trigger.id)) return 'duplicate'
      this.host.store.set(KV.members.trigger(trigger.id), owner)
      return this.host.receive(trigger)
    })

    if (result === 'stored') {
      session.sendVoiceState('thinking')
      session.sendToolProgress('正在思考…')
    }
    return result
  }

  private async deliver(message: OutboundMessage): Promise<'sent' | 'gone'> {
    const parsed = addressSchema.safeParse(message.channel.address).data
    if (!parsed) return 'gone'
    const owner = this.authorizedMember(parsed.deviceId)
    if (!owner || owner !== parsed.memberId) return 'gone'

    const live = this.liveDevices.get(parsed.deviceId)
    // Voice streams are live ephemeral surfaces while durable task history lives in `/t/<memberId>/`.
    // When the device is asleep/offline, settle the outbox item cleanly without blocking future messages.
    if (!live) return 'sent'

    const { session } = live
    if (message.kind === 'acknowledgement') {
      session.sendVoiceState('thinking')
      session.sendToolProgress(message.text)
      return 'sent'
    }

    live.playbackAbort?.abort()
    const abort = live.playbackAbort = new AbortController()
    const signal = AbortSignal.any([this.host.lifetime, abort.signal])

    session.sendSubtitle(message.text)
    if (this.host.speech?.synthesize) {
      const pcm = await this.host.speech.synthesize(
        message.text,
        { deviceId: parsed.deviceId, memberId: parsed.memberId },
        signal,
      ).catch(() => undefined)
      if (pcm && pcm.byteLength > 0 && !signal.aborted) {
        const intervalMs = this.host.frameIntervalMs ?? 20
        for (let offset = 0; offset < pcm.byteLength && !signal.aborted; offset += PCM_FRAME_BYTES) {
          const frame = pcm.subarray(offset, Math.min(offset + PCM_FRAME_BYTES, pcm.byteLength))
          session.sendPcmFrame(frame)
          if (intervalMs > 0 && offset + PCM_FRAME_BYTES < pcm.byteLength) {
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, intervalMs)
              signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
            })
          }
        }
      }
    }
    if (!signal.aborted) {
      session.sendVoiceState('turn_complete')
    }
    return 'sent'
  }
}
