/**
 * Device-authenticated camera formula ingress supporting both:
 *   1. Continuous 2 fps video stream (`POST /lan/stream/formula` & `/flush`) analyzed via OpenBMB funnel
 *   2. Direct autonomous CAM event push (`POST /lan/events/formula`) when CAM/edge performs perception
 *
 * Converts verified events into native CoNest personal Triggers/Tickets in the single Store, enriched with
 * the same member's same-day feeding history for CoNest diagnosis and daily summary.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { latestReport, ticketStage } from '../../core/index.ts'
import type { SurfacePrincipal } from '../../ingress/identity.ts'
import { formatLocalTime } from '../../infra/time.ts'
import { KV } from '../../kv.ts'
import { personalTrigger } from '../../sources/personal.ts'
import {
  DEFAULT_GRAMS_PER_SCOOP,
  FormulaStreamSession,
  formatFormulaTriggerText,
  parseAutonomousFormulaEvent,
  type FormulaDailyContext,
  type FormulaEvent,
  type FormulaSessionOptions,
  type FormulaVisionProvider,
} from '../../sources/formula.ts'
import type { Portal } from '../portal.ts'
import type { Store } from '../store.ts'
import type { SurfaceIdentityResolver } from '../surface-identity.ts'
import type { LanHttpEndpoint, PortalMemberExtension } from './endpoints.ts'
import type { DeviceEventIngress } from './event-ingress.ts'
import type { DeviceRegistry } from './registry.ts'
import type { LanDeviceRecord } from './types.ts'

export interface FormulaEventRecord extends FormulaEvent {
  readonly owner: string
  readonly triggerId: string
  readonly recordedAt: string
}

export interface FormulaEventView extends FormulaEventRecord {
  readonly ticketId?: string
  readonly ticketTitle?: string
  readonly ticketStage?: string
  readonly diagnosisSummary?: string
}

export interface FormulaMemberSummary {
  readonly todayDate: string
  readonly todayCount: number
  readonly todayGrams: number
  readonly totalEvents: number
  readonly latest?: FormulaEventView
  readonly events: readonly FormulaEventView[]
}

export interface FormulaIngressOptions {
  readonly store: Store
  readonly devices: DeviceRegistry
  readonly identity?: Pick<SurfaceIdentityResolver, 'resolveDeviceToken' | 'resolveDeviceRecord'>
  readonly portal?: Pick<Portal, 'submit'>
  readonly deviceEvents?: Pick<DeviceEventIngress, 'recordMirroredEvent'>
  readonly provider?: FormulaVisionProvider
  /** Optional explicit subscriber resolver for non-private (`household`/`shared`) cameras. */
  readonly resolveSubscriber?: (deviceId: string) => string | undefined
  readonly sessionTiming?: Partial<Omit<FormulaSessionOptions, 'deviceId' | 'deviceName' | 'provider' | 'onEvent' | 'onError'>>
  readonly onRecord?: (record: FormulaEventRecord) => void
  readonly onError?: (error: unknown) => void
}

const MAX_FRAME_BYTES = 262_144
const MAX_EVENT_JSON_BYTES = 16_384

function extractBearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header === 'string' && /^Bearer\s+\S+$/i.test(header.trim())) {
    return header.trim().replace(/^Bearer\s+/i, '').trim()
  }
  return undefined
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) return undefined
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function isJpeg(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8
}

/** Receives authenticated pineacam continuous streams or autonomous events and emits CoNest Triggers for diagnosis & logging. */
export class FormulaIngress {
  private readonly store: Store
  private readonly devices: DeviceRegistry
  private readonly identity?: Pick<SurfaceIdentityResolver, 'resolveDeviceToken' | 'resolveDeviceRecord'>
  private readonly portal?: Pick<Portal, 'submit'>
  private readonly deviceEvents?: Pick<DeviceEventIngress, 'recordMirroredEvent'>
  private readonly provider?: FormulaVisionProvider
  private readonly resolveSubscriber?: (deviceId: string) => string | undefined
  private readonly sessionTiming?: FormulaIngressOptions['sessionTiming']
  private readonly onRecord?: (record: FormulaEventRecord) => void
  private readonly onError?: (error: unknown) => void
  private readonly sessions = new Map<string, FormulaStreamSession>()

  constructor(options: FormulaIngressOptions) {
    this.store = options.store
    this.devices = options.devices
    this.identity = options.identity
    this.portal = options.portal
    this.deviceEvents = options.deviceEvents
    this.provider = options.provider
    this.resolveSubscriber = options.resolveSubscriber
    this.sessionTiming = options.sessionTiming
    this.onRecord = options.onRecord
    this.onError = options.onError
  }

  get enabled(): boolean {
    return !!this.provider
  }

  private authenticate(req: IncomingMessage): { ok: true; device: LanDeviceRecord; principal?: SurfacePrincipal } | { ok: false; status: number } {
    const token = extractBearer(req)
    if (!token) return { ok: false, status: 401 }
    if (this.identity) {
      const resolved = this.identity.resolveDeviceToken(token, {
        requiredSurface: 'pineacam',
        allowPublicFallback: true,
        source: 'pineacam',
      })
      if (!resolved.device || resolved.principal.kind === 'denied') {
        const status = resolved.principal.kind === 'denied' && resolved.principal.reason === 'wrong_surface' ? 403 : 401
        return { ok: false, status }
      }
      return { ok: true, device: resolved.device, principal: resolved.principal }
    }
    const device = this.devices.authenticateInboundToken(token)
    if (!device) return { ok: false, status: 401 }
    if (!device.surfaces.includes('pineacam')) return { ok: false, status: 403 }
    return { ok: true, device }
  }

  private resolveTargetMember(device: LanDeviceRecord): string | undefined {
    const fresh = this.store.get(KV.devices.record(device.id))
    if (!fresh || fresh.status !== 'active' || !fresh.surfaces.includes('pineacam')) return undefined
    if (fresh.access.scope === 'private') {
      return this.devices.memberPermission(fresh.access.ownerMemberId, fresh) === 'control'
        ? fresh.access.ownerMemberId
        : undefined
    }
    const subscriber = this.resolveSubscriber?.(fresh.id)
    if (!subscriber) return undefined
    return this.devices.memberPermission(subscriber, fresh) === 'control' ? subscriber : undefined
  }

  private buildDailyContext(memberId: string, event: FormulaEvent): FormulaDailyContext {
    const date = event.localTime.slice(0, 10)
    const eventMs = Date.parse(event.startedAt)
    const prior = this.listEventsForMember(memberId, 100)
      .filter(rec => rec.eventId !== event.eventId && rec.localTime.slice(0, 10) === date)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    const priorGrams = prior.reduce((sum, rec) => sum + rec.formulaGrams, 0)
    const prev = prior.at(-1)
    const prevMs = prev ? Date.parse(prev.startedAt) : NaN
    const minutesSinceLast = Number.isFinite(eventMs) && Number.isFinite(prevMs) && eventMs >= prevMs
      ? Math.round((eventMs - prevMs) / 60_000)
      : undefined
    return {
      date,
      priorCount: prior.length,
      priorGrams,
      cumulativeCount: prior.length + 1,
      cumulativeGrams: priorGrams + event.formulaGrams,
      ...(minutesSinceLast !== undefined ? { minutesSinceLast } : {}),
      priorEntries: prior.slice(-8).map(r => ({
        localTime: r.localTime,
        formulaGrams: r.formulaGrams,
        scoopCount: r.scoopCount,
      })),
    }
  }

  private commitEvent(device: LanDeviceRecord, event: FormulaEvent): {
    record: FormulaEventRecord
    daily: FormulaDailyContext
  } | undefined {
    if (!this.portal) return undefined
    const memberId = this.resolveTargetMember(device)
    if (!memberId) return undefined

    const committedResult = this.store.atomic(() => {
      const existing = this.store.get(KV.formula.event(event.eventId))
      const daily = this.buildDailyContext(memberId, existing ?? event)
      if (existing) return { record: existing, daily }
      const reqId = 'formula:' + event.eventId
      const text = formatFormulaTriggerText(event, daily)
      const triggerId = personalTrigger(memberId, reqId, text).id
      if (!this.store.triggers.get(triggerId)) {
        this.portal!.submit(memberId, reqId, text)
      }
      const stored = this.store.triggers.get(triggerId)
      if (!stored || stored.actor.id !== memberId) {
        throw new Error('Formula ingress trigger intake failed')
      }
      const committed: FormulaEventRecord = {
        ...event,
        owner: memberId,
        triggerId,
        recordedAt: new Date().toISOString(),
      }
      this.store.set(KV.formula.event(event.eventId), committed)
      this.deviceEvents?.recordMirroredEvent(memberId, triggerId, {
        eventId: event.eventId,
        eventType: 'formula_prep',
        category: 'feeding',
        title: '冲奶',
        summary: `冲奶 ${event.formulaGrams}g（${event.scoopCount} 勺，${event.gramsPerScoop}g/勺）${event.brandHint ? ` · ${event.brandHint}` : ''}`,
        deviceId: event.deviceId,
        deviceName: event.deviceName,
        occurredAt: event.startedAt,
        endedAt: event.endedAt,
        localTime: event.localTime,
        confidence: event.confidence,
        payload: {
          scoopCount: event.scoopCount,
          gramsPerScoop: event.gramsPerScoop,
          formulaGrams: event.formulaGrams,
          audited: event.audited,
          ...(event.brandHint ? { brandHint: event.brandHint } : {}),
        },
        ...(event.uncertaintyNote ? { uncertaintyNote: event.uncertaintyNote } : {}),
      })
      return { record: committed, daily }
    })
    if (committedResult) this.onRecord?.(committedResult.record)
    return committedResult
  }

  private sessionFor(device: LanDeviceRecord): FormulaStreamSession {
    let session = this.sessions.get(device.id)
    if (!session) {
      session = new FormulaStreamSession({
        ...this.sessionTiming,
        deviceId: device.id,
        deviceName: device.displayName,
        provider: this.provider!,
        onEvent: event => { this.commitEvent(device, event) },
        onError: error => { this.onError?.(error) },
      })
      this.sessions.set(device.id, session)
    }
    return session
  }

  /** Handle `POST /lan/stream/formula` carrying one continuous JPEG frame from a paired pineacam. */
  async handleFrameHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.provider) {
      sendJson(res, 503, { error: 'Formula monitor vision provider is not configured' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
      res.end()
      return
    }
    const auth = this.authenticate(req)
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.status === 401 ? 'Unauthorized' : 'Forbidden' })
      return
    }
    const jpeg = await readBinaryBody(req, MAX_FRAME_BYTES)
    if (!jpeg) {
      sendJson(res, 413, { error: 'Frame exceeds 256 KB limit' })
      return
    }
    if (!isJpeg(jpeg)) {
      sendJson(res, 400, { error: 'Expected raw image/jpeg body' })
      return
    }

    const rawTs = Number(req.headers['x-conest-timestamp-ms'])
    const atMs = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : Date.now()
    const rawMotion = req.headers['x-conest-motion']
    const parsedMotion = rawMotion !== undefined ? Number(rawMotion) : undefined
    const motion = parsedMotion !== undefined && Number.isFinite(parsedMotion) ? parsedMotion : undefined

    const session = this.sessionFor(auth.device)
    const { event, status } = await session.pushFrame({ atMs, jpeg, ...(motion !== undefined ? { motion } : {}) })
    const committed = event ? this.store.get(KV.formula.event(event.eventId)) : undefined
    sendJson(res, 200, {
      ok: true,
      phase: status.phase,
      bufferedFrames: status.bufferedFrames,
      scouts: status.scouts,
      analyses: status.analyses,
      audits: status.audits,
      ...(event ? { event } : {}),
      ...(committed ? { triggerId: committed.triggerId } : {}),
    })
  }

  /** Handle `POST /lan/stream/formula/flush` to finalize any in-progress recording at stream end. */
  async handleFlushHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.provider) {
      sendJson(res, 503, { error: 'Formula monitor vision provider is not configured' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
      res.end()
      return
    }
    const auth = this.authenticate(req)
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.status === 401 ? 'Unauthorized' : 'Forbidden' })
      return
    }
    const session = this.sessions.get(auth.device.id)
    const event = session ? await session.flush() : undefined
    const committed = event ? this.store.get(KV.formula.event(event.eventId)) : undefined
    sendJson(res, 200, {
      ok: true,
      ...(event ? { event } : {}),
      ...(committed ? { triggerId: committed.triggerId } : {}),
    })
  }

  /** Handle `POST /lan/events/formula` for autonomous CAM-perceived formula events pushed directly to CoNest. */
  async handleEventHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
      res.end()
      return
    }
    const auth = this.authenticate(req)
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.status === 401 ? 'Unauthorized' : 'Forbidden' })
      return
    }
    const raw = await readBinaryBody(req, MAX_EVENT_JSON_BYTES)
    if (!raw) {
      sendJson(res, 413, { error: 'Payload too large' })
      return
    }
    let bodyJson: unknown
    try {
      bodyJson = JSON.parse(raw.toString('utf8'))
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' })
      return
    }
    const event = parseAutonomousFormulaEvent(
      bodyJson,
      { id: auth.device.id, displayName: auth.device.displayName },
      { gramsPerScoop: this.sessionTiming?.gramsPerScoop ?? DEFAULT_GRAMS_PER_SCOOP, timeZone: this.sessionTiming?.timeZone },
    )
    if (!event) {
      sendJson(res, 400, { error: 'Invalid formula event fields' })
      return
    }
    const committed = this.commitEvent(auth.device, event)
    if (!committed) {
      sendJson(res, 409, { error: 'No active authorized member bound to this camera' })
      return
    }
    sendJson(res, 202, {
      ok: true,
      event: committed.record,
      triggerId: committed.record.triggerId,
      dailySummary: committed.daily,
    })
  }

  /** Return persisted formula-making event records owned exclusively by `memberId` (newest first). */
  listEventsForMember(memberId: string, limit = 20): FormulaEventRecord[] {
    const out: FormulaEventRecord[] = []
    for (const key of this.store.keys(KV.formula.event)) {
      const record = this.store.get(key)
      if (record && record.owner === memberId) out.push(record)
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit)
  }

  /** Build authenticated personal-space feeding summary joining each event with its CoNest diagnosis Ticket. */
  memberSummary(memberId: string, limit = 20): FormulaMemberSummary {
    const all = this.listEventsForMember(memberId, 200)
    const todayDate = formatLocalTime(Date.now(), this.sessionTiming?.timeZone).slice(0, 10)
    const ticketsByTrigger = new Map(this.store.tickets.list().map(t => [t.origin.triggerId, t]))

    const todayEvents = all.filter(rec => rec.localTime.slice(0, 10) === todayDate)
    const todayGrams = todayEvents.reduce((sum, rec) => sum + rec.formulaGrams, 0)

    const enriched: FormulaEventView[] = all.slice(0, limit).map(rec => {
      const ticket = ticketsByTrigger.get(rec.triggerId)
      const stage = ticket ? (ticket.ended?.outcome ?? ticketStage(ticket).stage) : undefined
      const diagnosisSummary = ticket ? (latestReport(ticket)?.summary ?? '') : ''
      return {
        ...rec,
        ...(ticket ? { ticketId: ticket.id, ticketTitle: ticket.title, ticketStage: stage } : {}),
        ...(diagnosisSummary ? { diagnosisSummary } : {}),
      }
    })
    return {
      todayDate,
      todayCount: todayEvents.length,
      todayGrams,
      totalEvents: all.length,
      ...(enriched[0] ? { latest: enriched[0] } : {}),
      events: enriched,
    }
  }

  /** Expose `/lan/stream/formula`, `/lan/stream/formula/flush`, and `/lan/events/formula` as a decoupled `LanHttpEndpoint`. */
  lanEndpoint(): LanHttpEndpoint {
    return {
      name: 'formula-vision',
      info: () => ({
        ...(this.enabled ? { formulaStreamPath: '/lan/stream/formula' } : {}),
        formulaEventPath: '/lan/events/formula',
      }),
      handle: async (req, res, url) => {
        if (url.pathname === '/lan/stream/formula') {
          await this.handleFrameHttp(req, res)
          return true
        }
        if (url.pathname === '/lan/stream/formula/flush') {
          await this.handleFlushHttp(req, res)
          return true
        }
        if (url.pathname === '/lan/events/formula') {
          await this.handleEventHttp(req, res)
          return true
        }
        return false
      },
    }
  }

  /** Expose `/t/<memberId>/api/formula/summary` as a decoupled `PortalMemberExtension`. */
  portalExtension(): PortalMemberExtension {
    return {
      name: 'formula-summary',
      reservedTaskPrefixes: ['formula:'],
      handle: ({ memberId, method, action, parts, sendJson }) => {
        if (action !== 'formula' || method !== 'GET' || parts.length !== 5 || parts[4] !== 'summary') return false
        sendJson(200, this.memberSummary(memberId))
        return true
      },
    }
  }

  /** Stop all active device stream sessions on shutdown. */
  dispose(): void {
    for (const session of this.sessions.values()) session.dispose()
    this.sessions.clear()
  }
}
