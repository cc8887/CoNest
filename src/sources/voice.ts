/**
 * Decoupled Voice Surface Source (`kind: 'voice'`):
 * Consumes authenticated `voice`-capable sessions from `LanGatewayServer` / `DeviceRegistry` without owning mDNS or device tokens.
 * Routes member utterances into CoNest's private router & shared ticket queue, and streams replies/subtitles/PCM audio back.
 */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, type ChannelRef, type OutboundMessage, type ReceiveResult, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { allowedSender } from '../policy.ts'
import type { DeviceRegistry } from '../app/devices/registry.ts'
import type { LanVoiceSession, VoiceSessionCallbacks } from '../app/devices/ws-gateway.ts'
import type { Members } from '../app/members.ts'
import type { Store } from '../app/store.ts'
import type { VoiceGuests } from '../app/voice-guests.ts'
import type { PerformanceMetric } from '../app/performance-types.ts'
import type { HealthEntry } from '../infra/health.ts'
import { until } from '../executor/background.ts'
import type { SourceKind } from './kind.ts'
import { personalTrigger } from './personal.ts'
import type { VoiceAnalyzerFactory } from './voice/analysis.ts'
import { AmbientVoice } from './voice/ambient.ts'
import { VoiceVad } from './voice/pcm.ts'

const VOICE = 'voice'
const PCM_FRAME_BYTES = 640 // 20ms of 16 kHz mono 16-bit little-endian PCM

export interface VoiceSpeechProvider {
  /** Transcribe a segmented 16 kHz mono s16le PCM utterance into text; returning empty string ignores background noise. */
  transcribe?(pcm16kMonoLe: Buffer, meta: { deviceId: string; memberId: string }, signal: AbortSignal): Promise<string>
  /** Synthesize reply text into 16 kHz mono s16le PCM audio buffer (optional; when omitted, text subtitle is still delivered). */
  synthesize?(text: string, meta: { deviceId: string; memberId: string }, signal: AbortSignal): Promise<Buffer | undefined>
}

export const VoiceConfigSchema = z.object({
  vadRmsThreshold: z.number().int().min(50).max(10_000).default(450),
  vadSilenceMs: z.number().int().min(200).max(5_000).default(700),
  maxUtteranceMs: z.number().int().min(2_000).max(30_000).default(15_000),
  liveDevices: z.array(z.object({ deviceId: z.string().regex(/^dev-[a-f0-9]{16}$/) }).strict()).max(32).default([]),
  wakeNames: z.string().trim().min(1).max(200).default('CoNest,共栖'),
  liveVoice: z.string().regex(/^[a-z][a-z_-]{0,31}$/).default('marin'),
  guests: z.boolean().default(true),
  groupWork: z.boolean().default(true),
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
  readonly guests: VoiceGuests
  readonly analyze?: VoiceAnalyzerFactory
  readonly liveEndpoint?: string
  readonly health: HealthEntry
  liveKey(): string | undefined
  persona(): { revision: number; text: string }
  portalOrigin(): string | undefined
  measure(metric: PerformanceMetric, elapsed: number): void
  enabled(): boolean
  personalEnabled(): boolean
  config(): VoiceConfig
  receive(trigger: Trigger): ReceiveResult
  frameIntervalMs?: number
}

/** Binds paired terminals to their configured private or room-facing voice surface. */
export class VoiceSurface {
  private readonly liveDevices = new Map<string, LiveVoiceDevice>()
  private readonly ambientDevices = new Map<string, AmbientVoice>()

  readonly kind: SourceKind<VoiceConfig> = {
    kind: VOICE,
    schema: VoiceConfigSchema,
    health: ['voice'],
    title: { zh: '局域网语音终端', en: 'LAN voice terminal' },
    description: { zh: '已配对局域网语音终端的实时对话与结果播报。', en: 'Live voice interaction and audio replies for paired LAN terminals.' },
    fields: [
      { key: 'liveDevices', type: 'rows', label: { zh: '现场多人语音终端', en: 'Shared room terminals' },
        columns: [{ key: 'deviceId', type: 'text', label: { zh: '已配对设备 ID', en: 'Paired device ID' } }] },
      { key: 'wakeNames', type: 'text', label: { zh: 'Agent 唤起名称', en: 'Agent names' }, hint: { zh: '多个名称用逗号分隔', en: 'Separate names with commas' } },
      { key: 'guests', type: 'switch', label: { zh: '访客对话', en: 'Guest conversations' } },
      { key: 'groupWork', type: 'switch', label: { zh: '现场群聊发单', en: 'Room task requests' } },
      { key: 'liveVoice', type: 'text', label: { zh: 'GPT-Live 音色', en: 'GPT-Live voice' }, advanced: true },
    ],
    scope: () => ({ listened: false, reason: 'voice_private_intake_required' }),
    recordedScope: meta => this.host.guests.scope(meta),
    channel: {
      allowed: address => this.canDeliver(address),
      link: () => ({ url: '', label: { zh: '语音终端', en: 'Voice terminal' } }),
      send: (_host, message) => this.deliver(message),
    },
  }

  constructor(private readonly host: VoiceSurfaceHost) {}

  canDeliver(address: Record<string, string>): boolean {
    const parsed = addressSchema.safeParse(address).data
    return !!parsed && this.authorizedMember(parsed.deviceId) === parsed.memberId
  }

  private ambient(deviceId: string): boolean { return this.host.config().liveDevices.some(device => device.deviceId === deviceId) }

  status(lanEnabled: boolean): void {
    const { health } = this.host
    if (!lanEnabled || !this.host.enabled()) health.set({ state: 'paused', detail: 'LAN gateway or voice source is off' })
    else if (this.host.config().guests && this.host.config().liveDevices.length && (!this.host.analyze || !this.host.liveKey()))
      health.set({ state: 'error', detail: 'GPT-Live requires a readable OpenAI key (OPENAI_API_KEY_FILE or OPENAI_API_KEY) and local voice models' })
    else health.set({ state: 'ready', detail: 'Accepting authorized voice terminals' })
  }

  accepted(deviceId: string, requestId: string): void { this.ambientDevices.get(deviceId)?.accepted(requestId) }

  private authorizedMember(deviceId: string): string | undefined {
    if (!this.host.enabled() || this.host.lifetime.aborted) return undefined
    if (this.ambient(deviceId)) return undefined
    const owner = this.host.devices.voiceSurfaceMember(deviceId)
    if (!owner || !this.host.members.isActiveMember(owner) || !this.host.personalEnabled()) return undefined
    if (!allowedSender(this.host.store.settings(), { source: 'personal', id: owner })) return undefined
    return owner
  }

  /** Callback passed to `LanGatewayServer.subscribeVoice` to bind an authenticated `voice` device stream. */
  attachSession = (session: LanVoiceSession): VoiceSessionCallbacks | undefined => {
    if (!this.host.enabled() || this.host.lifetime.aborted) return undefined
    if (this.ambient(session.deviceId)) return this.attachAmbient(session)
    const { memberId } = session
    if (!memberId || this.authorizedMember(session.deviceId) !== memberId) return undefined
    const live: LiveVoiceDevice = { session }
    this.liveDevices.set(session.deviceId, live)
    session.sendVoiceState('listening')

    const vad = new VoiceVad()
    let transcribingAbort: AbortController | undefined

    const cancelPlaybackAndTranscribe = () => {
      live.playbackAbort?.abort()
      live.playbackAbort = undefined
      transcribingAbort?.abort()
      transcribingAbort = undefined
      vad.reset()
    }

    const flushUtterance = (pcm: Buffer) => {
      if (!this.host.speech?.transcribe || this.host.lifetime.aborted) return
      if (this.authorizedMember(session.deviceId) !== memberId) return
      transcribingAbort?.abort()
      const abort = transcribingAbort = new AbortController()
      const signal = AbortSignal.any([this.host.lifetime, abort.signal])
      session.sendVoiceState('thinking')
      void this.host.speech.transcribe(pcm, { deviceId: session.deviceId, memberId }, signal)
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
        const utterance = vad.frame(frame, this.host.config())
        if (utterance) flushUtterance(utterance.pcm)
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

  private attachAmbient(session: LanVoiceSession): VoiceSessionCallbacks | undefined {
    const { host } = this
    const config = host.config(), analyze = host.analyze
    if (!config.guests || !analyze || !host.devices.hasVoiceSurface(session.deviceId)) return undefined
    const key = host.liveKey()
    if (!key) return undefined
    let analyzer: ReturnType<VoiceAnalyzerFactory>
    try { analyzer = analyze() } catch {
      host.health.set({ state: 'error', detail: 'Local voice analysis could not start' })
      return undefined
    }
    const ambient: AmbientVoice = new AmbientVoice({ session, analyzer, config, key, endpoint: host.liveEndpoint, voice: config.liveVoice,
      wakeNames: config.wakeNames.split(/[,，]/u).map(name => name.trim()).filter(Boolean), guests: host.guests,
      taskEnabled: config.groupWork && host.members.isolated(), frameIntervalMs: host.frameIntervalMs,
      valid: () => host.enabled() && !host.lifetime.aborted && this.ambientDevices.get(session.deviceId) === ambient && host.devices.hasVoiceSurface(session.deviceId),
      persona: () => host.persona(), portalOrigin: () => host.portalOrigin(), measure: (metric, elapsed) => host.measure(metric, elapsed),
      health: ready => host.health.set({ state: ready ? 'ready' : 'error', detail: ready ? 'Room voice is listening' : 'Room voice turn failed' }),
    })
    // A reconnect supersedes the previous transport even before its WebSocket close event arrives.
    this.ambientDevices.get(session.deviceId)?.onClose()
    this.ambientDevices.set(session.deviceId, ambient)
    return { onFormat: format => ambient.onFormat(format), onPcmFrame: pcm => ambient.onPcmFrame(pcm), onInterrupt: () => ambient.onInterrupt(), onClose: () => {
      ambient.onClose()
      if (this.ambientDevices.get(session.deviceId) === ambient) this.ambientDevices.delete(session.deviceId)
    } }
  }

  /** Submit a verified member voice utterance into CoNest's private router & ticket pipeline. */
  submitUtterance(session: LanVoiceSession, rawText: string, explicitId?: string): ReceiveResult {
    const text = rawText.trim().slice(0, 8000)
    if (!text || this.host.lifetime.aborted) return 'filtered'
    if (this.liveDevices.get(session.deviceId)?.session !== session) return 'filtered'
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
      const pcm = await until(this.host.speech.synthesize(
        message.text,
        { deviceId: parsed.deviceId, memberId: parsed.memberId },
        signal,
      ).catch(() => undefined), signal)
      if (pcm && pcm.byteLength > 0 && !signal.aborted) {
        const intervalMs = this.host.frameIntervalMs ?? 20
        for (let offset = 0; offset < pcm.byteLength && !signal.aborted; offset += PCM_FRAME_BYTES) {
          const frame = pcm.subarray(offset, Math.min(offset + PCM_FRAME_BYTES, pcm.byteLength))
          if (!session.sendPcmFrame(frame)) break
          if (intervalMs > 0 && offset + PCM_FRAME_BYTES < pcm.byteLength) {
            await delay(intervalMs, undefined, { signal }).catch(() => undefined)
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
