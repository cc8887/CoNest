/**
 * Full-Duplex Voice Interaction Surface (`kind: 'voice'`).
 *
 * Replaces the legacy `VAD -> ASR -> text Router -> TTS` pipeline completely: every voice terminal uses a
 * full-duplex speech model (`AmbientVoice` / GPT-Live here, or on-device O5 Realtime via `HarnessMcpBridge`)
 * as its fast-reply layer, and resolves pre-interaction identity through the unified `SurfaceIdentityResolver`:
 *   - Bound `private` device (`principal.kind === 'member'`): full-duplex fast conversation + direct escalation
 *     into that member's personal space (`/t/<memberId>/`).
 *   - Shared/unassigned `household` or `shared` device (`principal.kind === 'public'`): full-duplex fast
 *     conversation with zero private data access + isolated guest pickup escalation (`VoiceGuests`).
 */
import { z } from 'zod'
import { key } from '../core/index.ts'
import { allowedSender } from '../policy.ts'
import type { DeviceRegistry } from '../app/devices/registry.ts'
import type { LanVoiceSession, VoiceSessionCallbacks } from '../app/devices/ws-gateway.ts'
import type { Members } from '../app/members.ts'
import type { Store } from '../app/store.ts'
import type { SurfaceIdentityResolver } from '../app/surface-identity.ts'
import type { VoiceGuests } from '../app/voice-guests.ts'
import type { PerformanceMetric } from '../app/performance-types.ts'
import type { SurfaceDescriptor } from '../ingress/surface.ts'
import type { HealthEntry } from '../infra/health.ts'
import type { SourceKind } from './kind.ts'
import type { VoiceAnalyzerFactory } from './voice/analysis.ts'
import { AmbientVoice } from './voice/ambient.ts'

const VOICE = 'voice'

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

export interface VoiceSurfaceHost {
  readonly store: Store
  readonly members: Pick<Members, 'isActiveMember' | 'isolated'>
  readonly devices: DeviceRegistry
  readonly identity: Pick<SurfaceIdentityResolver, 'resolveVoiceDevice'>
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
  submitMemberTask?(memberId: string, requestId: string, text: string): boolean
  frameIntervalMs?: number
}

/** Binds paired LAN voice terminals to the full-duplex voice fast-reply layer using unified pre-interaction identity. */
export class VoiceSurface {
  private readonly ambientDevices = new Map<string, AmbientVoice>()

  readonly descriptor: SurfaceDescriptor = {
    id: 'voice-live',
    source: VOICE,
    modality: 'voice',
    fastReplyEngine: 'full_duplex_voice',
    fallbackPolicy: 'fallback_public',
    supportsGroupOrPublic: true,
    defaultResultDelivery: 'durable_personal_space',
    label: { zh: '全双工局域网语音终端', en: 'Full-duplex LAN voice terminal' },
  }

  readonly kind: SourceKind<VoiceConfig> = {
    kind: VOICE,
    schema: VoiceConfigSchema,
    health: ['voice'],
    title: { zh: '局域网语音终端', en: 'LAN voice terminal' },
    description: { zh: '已配对局域网语音终端的全双工实时对话与任务委托。', en: 'Full-duplex live voice interaction and task delegation for paired LAN terminals.' },
    fields: [
      { key: 'liveDevices', type: 'rows', label: { zh: '现场多人语音终端', en: 'Shared room terminals' },
        columns: [{ key: 'deviceId', type: 'text', label: { zh: '已配对设备 ID', en: 'Paired device ID' } }] },
      { key: 'wakeNames', type: 'text', label: { zh: 'Agent 唤起名称', en: 'Agent names' }, hint: { zh: '多个名称用逗号分隔', en: 'Separate names with commas' } },
      { key: 'guests', type: 'switch', label: { zh: '访客对话', en: 'Guest conversations' } },
      { key: 'groupWork', type: 'switch', label: { zh: '现场群聊发单', en: 'Room task requests' } },
      { key: 'liveVoice', type: 'text', label: { zh: 'GPT-Live 音色', en: 'GPT-Live voice' }, advanced: true },
    ],
    scope: () => ({ listened: false, reason: 'voice_full_duplex_intake_required' }),
    recordedScope: meta => this.host.guests.scope(meta),
    channel: {
      // Full-duplex voice delivers durable slow results via personal space or guest pickup pages, never legacy TTS streaming.
      allowed: () => false,
      link: () => ({ url: '', label: { zh: '语音终端', en: 'Voice terminal' } }),
      send: async () => 'gone',
    },
  }

  constructor(private readonly host: VoiceSurfaceHost) {}

  private liveConfigured(deviceId: string): boolean {
    return this.host.config().liveDevices.some(device => device.deviceId === deviceId)
  }

  status(lanEnabled: boolean): void {
    const { health } = this.host
    if (!lanEnabled || !this.host.enabled()) {
      health.set({ state: 'paused', detail: 'LAN gateway or voice source is off' })
    } else if (this.host.config().guests && this.host.config().liveDevices.length && (!this.host.analyze || !this.host.liveKey())) {
      health.set({ state: 'error', detail: 'GPT-Live requires a readable OpenAI key (OPENAI_API_KEY_FILE or OPENAI_API_KEY) and local voice models' })
    } else {
      health.set({ state: 'ready', detail: 'Accepting authorized full-duplex voice terminals' })
    }
  }

  accepted(deviceId: string, requestId: string): void {
    this.ambientDevices.get(deviceId)?.accepted(requestId)
  }

  /** Callback passed to `LanGatewayServer.subscribeVoice` to bind an authenticated full-duplex voice terminal. */
  attachSession = (session: LanVoiceSession): VoiceSessionCallbacks | undefined => {
    const { host } = this
    if (!host.enabled() || host.lifetime.aborted) return undefined
    const principal = host.identity.resolveVoiceDevice(session.deviceId, {
      requiredSurface: 'voice',
      allowPublicFallback: true,
      source: VOICE,
    })
    if (principal.kind === 'denied') return undefined

    const config = host.config()
    const analyze = host.analyze
    if (principal.kind === 'public' && (!this.liveConfigured(session.deviceId) || !config.guests)) {
      return undefined
    }
    if (!analyze || !host.devices.hasVoiceSurface(session.deviceId)) return undefined
    const keyValue = host.liveKey()
    if (!keyValue) return undefined

    let analyzer: ReturnType<VoiceAnalyzerFactory>
    try { analyzer = analyze() } catch {
      host.health.set({ state: 'error', detail: 'Local voice analysis could not start' })
      return undefined
    }

    const ambient: AmbientVoice = new AmbientVoice({
      session,
      analyzer,
      config,
      principal,
      key: keyValue,
      endpoint: host.liveEndpoint,
      voice: config.liveVoice,
      wakeNames: config.wakeNames.split(/[,，]/u).map(name => name.trim()).filter(Boolean),
      guests: host.guests,
      taskEnabled: config.groupWork && host.members.isolated(),
      frameIntervalMs: host.frameIntervalMs,
      valid: () => {
        if (!host.enabled() || host.lifetime.aborted || this.ambientDevices.get(session.deviceId) !== ambient) return false
        const current = host.identity.resolveVoiceDevice(session.deviceId, {
          requiredSurface: 'voice',
          allowPublicFallback: true,
          source: VOICE,
        })
        if (current.kind !== principal.kind) return false
        if (current.kind === 'member' && principal.kind === 'member') return current.memberId === principal.memberId
        return true
      },
      persona: () => host.persona(),
      portalOrigin: () => host.portalOrigin(),
      delegateMember: principal.kind === 'member' ? ({ deviceId, captureId, utteranceId, text, memberId }) => {
        const verified = host.identity.resolveVoiceDevice(deviceId, {
          requiredSurface: 'voice',
          allowPublicFallback: false,
          source: VOICE,
        })
        if (verified.kind !== 'member' || verified.memberId !== memberId) {
          return { accepted: false, message: '设备绑定状态已失效，请在个人空间重新确认。' }
        }
        if (!host.personalEnabled() || !allowedSender(host.store.settings(), { source: 'personal', id: memberId })) {
          return { accepted: false, message: '请在已登录的个人空间提交任务。' }
        }
        const requestId = `voice-live:${key(deviceId, captureId, utteranceId)}`
        const ok = host.submitMemberTask?.(memberId, requestId, text) ?? false
        return ok
          ? { accepted: true, requestId, message: '已提交到你的个人空间，正在评估。' }
          : { accepted: false, message: '提交未完成，请在个人空间查看。' }
      } : undefined,
      measure: (metric, elapsed) => host.measure(metric, elapsed),
      health: ready => host.health.set({
        state: ready ? 'ready' : 'error',
        detail: ready ? 'Full-duplex voice terminal is listening' : 'Voice turn failed',
      }),
    })

    // A reconnect supersedes the previous transport even before its WebSocket close event arrives.
    this.ambientDevices.get(session.deviceId)?.onClose()
    this.ambientDevices.set(session.deviceId, ambient)
    return {
      onFormat: format => ambient.onFormat(format),
      onPcmFrame: pcm => ambient.onPcmFrame(pcm),
      onInterrupt: () => ambient.onInterrupt(),
      onClose: () => {
        ambient.onClose()
        if (this.ambientDevices.get(session.deviceId) === ambient) this.ambientDevices.delete(session.deviceId)
      },
    }
  }
}
