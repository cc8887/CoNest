/**
 * Generic device/vision event ingress (`POST /lan/events` and `POST /lan/events/:eventType`).
 *
 * Accepts arbitrary structured events perceived by paired `vision` / `pineacam` devices (such as
 * `water_prep`, `baby_food_prep`, `formula_prep`, `medication`, or custom life/home events), authenticates
 * via `SurfaceIdentityResolver`, builds same-day same-type + same-category timelines, and commits them as
 * native CoNest personal Triggers/Tickets in the single SQLite Store.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { latestReport, ticketStage } from '../../core/index.ts'
import {
  formatDeviceEventTriggerText,
  isValidEventTypeSlug,
  parseDeviceEvent,
  type DeviceEventDailyContext,
  type DeviceEventEnvelope,
} from '../../ingress/device-events.ts'
import type { SurfacePrincipal } from '../../ingress/identity.ts'
import { formatLocalTime } from '../../infra/time.ts'
import { KV } from '../../kv.ts'
import { personalTrigger } from '../../sources/personal.ts'
import type { Portal } from '../portal.ts'
import type { Store } from '../store.ts'
import type { SurfaceIdentityResolver } from '../surface-identity.ts'
import type { LanHttpEndpoint, PortalMemberExtension } from './endpoints.ts'
import type { DeviceRegistry } from './registry.ts'
import type { LanDeviceRecord } from './types.ts'

export interface DeviceEventRecord extends DeviceEventEnvelope {
  readonly owner: string
  readonly triggerId: string
  readonly recordedAt: string
}

export interface DeviceEventView extends DeviceEventRecord {
  readonly ticketId?: string
  readonly ticketTitle?: string
  readonly ticketStage?: string
  readonly diagnosisSummary?: string
}

export interface DeviceEventFilter {
  readonly eventType?: string
  readonly category?: string
  readonly limit?: number
}

export interface DeviceEventMemberSummary {
  readonly todayDate: string
  readonly todayCount: number
  readonly todayByType: Readonly<Record<string, number>>
  readonly todayByCategory: Readonly<Record<string, number>>
  readonly totalEvents: number
  readonly latest?: DeviceEventView
  readonly events: readonly DeviceEventView[]
}

export interface DeviceEventIngressOptions {
  readonly store: Store
  readonly devices: DeviceRegistry
  readonly identity?: Pick<SurfaceIdentityResolver, 'resolveDeviceToken' | 'resolveDeviceRecord'>
  readonly portal?: Pick<Portal, 'submit'>
  /** Explicit subscriber resolver for non-private (`household`/`shared`) vision devices. */
  readonly resolveSubscriber?: (deviceId: string) => string | undefined
  readonly timeZone?: string
  readonly onRecord?: (record: DeviceEventRecord) => void
}

const MAX_EVENT_JSON_BYTES = 24_576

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

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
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

/** Receives authenticated generic CAM/sensor events and routes them into CoNest's single Store with cross-event daily timelines. */
export class DeviceEventIngress {
  private readonly store: Store
  private readonly devices: DeviceRegistry
  private readonly identity?: Pick<SurfaceIdentityResolver, 'resolveDeviceToken' | 'resolveDeviceRecord'>
  private readonly portal?: Pick<Portal, 'submit'>
  private readonly resolveSubscriber?: (deviceId: string) => string | undefined
  private readonly timeZone?: string
  private readonly onRecord?: (record: DeviceEventRecord) => void

  constructor(options: DeviceEventIngressOptions) {
    this.store = options.store
    this.devices = options.devices
    this.identity = options.identity
    this.portal = options.portal
    this.resolveSubscriber = options.resolveSubscriber
    this.timeZone = options.timeZone
    this.onRecord = options.onRecord
  }

  private isEventDevice(device: LanDeviceRecord): boolean {
    return device.surfaces.includes('vision') || device.surfaces.includes('pineacam')
  }

  private authenticate(req: IncomingMessage): { ok: true; device: LanDeviceRecord; principal: SurfacePrincipal } | { ok: false; status: number } {
    const token = extractBearer(req)
    if (!token) return { ok: false, status: 401 }

    if (this.identity) {
      const asVision = this.identity.resolveDeviceToken(token, {
        requiredSurface: 'vision',
        allowPublicFallback: true,
        source: 'vision',
      })
      if (asVision.device && asVision.principal.kind !== 'denied') {
        return { ok: true, device: asVision.device, principal: asVision.principal }
      }
      if (asVision.device && asVision.device.surfaces.includes('pineacam')) {
        const asCam = this.identity.resolveDeviceRecord(asVision.device, {
          requiredSurface: 'pineacam',
          allowPublicFallback: true,
          source: 'pineacam',
        })
        if (asCam.kind !== 'denied') return { ok: true, device: asVision.device, principal: asCam }
      }
      const status = asVision.principal.kind === 'denied' && asVision.principal.reason === 'wrong_surface' ? 403 : 401
      return { ok: false, status }
    }

    const device = this.devices.authenticateInboundToken(token)
    if (!device) return { ok: false, status: 401 }
    if (!this.isEventDevice(device)) return { ok: false, status: 403 }
    const principal: SurfacePrincipal = device.access.scope === 'private'
      ? {
        kind: 'member',
        memberId: device.access.ownerMemberId,
        verification: 'device_owner',
        source: device.surfaces.includes('vision') ? 'vision' : 'pineacam',
        accountRef: device.id,
      }
      : {
        kind: 'public',
        spaceId: device.id,
        scope: device.access.scope,
        verification: 'public_fallback',
        source: device.surfaces.includes('vision') ? 'vision' : 'pineacam',
      }
    return { ok: true, device, principal }
  }

  private resolveTargetMember(device: LanDeviceRecord, principal: SurfacePrincipal): string | undefined {
    const fresh = this.devices.activeDevice(device.id)
    if (!fresh || !this.isEventDevice(fresh)) return undefined
    if (principal.kind === 'member') {
      return this.devices.memberPermission(principal.memberId, fresh) === 'control'
        ? principal.memberId
        : undefined
    }
    if (principal.kind === 'public') {
      const subscriber = this.resolveSubscriber?.(fresh.id)
      if (!subscriber) return undefined
      return this.devices.memberPermission(subscriber, fresh) === 'control' ? subscriber : undefined
    }
    return undefined
  }

  private buildDailyContext(memberId: string, event: DeviceEventEnvelope): DeviceEventDailyContext {
    const date = event.localTime.slice(0, 10)
    const eventMs = Date.parse(event.occurredAt)
    const sameDay = this.listEventsForMember(memberId, { limit: 200 })
      .filter(rec => rec.eventId !== event.eventId && rec.localTime.slice(0, 10) === date)
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))

    const sameType = sameDay.filter(rec => rec.eventType === event.eventType)
    const sameCategory = sameDay.filter(rec => rec.category === event.category)

    const gapSince = (list: readonly DeviceEventRecord[]): number | undefined => {
      const prev = list.at(-1)
      const prevMs = prev ? Date.parse(prev.occurredAt) : NaN
      if (!Number.isFinite(eventMs) || !Number.isFinite(prevMs) || eventMs < prevMs) return undefined
      return Math.round((eventMs - prevMs) / 60_000)
    }

    return {
      date,
      sameTypePriorCount: sameType.length,
      sameTypeCumulativeCount: sameType.length + 1,
      sameCategoryPriorCount: sameCategory.length,
      sameCategoryCumulativeCount: sameCategory.length + 1,
      ...(gapSince(sameCategory) !== undefined ? { minutesSinceLastInCategory: gapSince(sameCategory) } : {}),
      ...(gapSince(sameType) !== undefined ? { minutesSinceLastSameType: gapSince(sameType) } : {}),
      priorCategoryEntries: sameCategory.slice(-10).map(rec => ({
        eventId: rec.eventId,
        eventType: rec.eventType,
        title: rec.title,
        localTime: rec.localTime,
        summary: rec.summary,
      })),
    }
  }

  /**
   * Mirror a specialized adapter event (such as legacy `FormulaIngress`) into the unified event timeline
   * inside the caller's existing transaction without creating a second Trigger.
   */
  recordMirroredEvent(owner: string, triggerId: string, event: DeviceEventEnvelope): DeviceEventRecord {
    const existing = this.store.get(KV.deviceEvents.event(event.eventId))
    if (existing) return existing
    const record: DeviceEventRecord = {
      ...event,
      owner,
      triggerId,
      recordedAt: new Date().toISOString(),
    }
    this.store.set(KV.deviceEvents.event(event.eventId), record)
    return record
  }

  /** Commit a verified generic device event atomically into the target member's personal CoNest queue. */
  commitEvent(
    device: LanDeviceRecord,
    principal: SurfacePrincipal,
    event: DeviceEventEnvelope,
  ): { record: DeviceEventRecord; daily: DeviceEventDailyContext } | undefined {
    if (!this.portal) return undefined
    const memberId = this.resolveTargetMember(device, principal)
    if (!memberId) return undefined

    const committedResult = this.store.atomic(() => {
      const existing = this.store.get(KV.deviceEvents.event(event.eventId))
      const daily = this.buildDailyContext(memberId, existing ?? event)
      if (existing) return { record: existing, daily }
      const reqId = 'event:' + event.eventId
      const text = formatDeviceEventTriggerText(event, daily)
      const triggerId = personalTrigger(memberId, reqId, text).id
      if (!this.store.triggers.get(triggerId)) {
        this.portal!.submit(memberId, reqId, text)
      }
      const stored = this.store.triggers.get(triggerId)
      if (!stored || stored.actor.id !== memberId) {
        throw new Error('Device event trigger intake failed')
      }
      const committed: DeviceEventRecord = {
        ...event,
        owner: memberId,
        triggerId,
        recordedAt: new Date().toISOString(),
      }
      this.store.set(KV.deviceEvents.event(event.eventId), committed)
      return { record: committed, daily }
    })
    if (committedResult) this.onRecord?.(committedResult.record)
    return committedResult
  }

  /** Handle `POST /lan/events` and `POST /lan/events/:eventType` for arbitrary CAM/sensor-perceived events. */
  async handleEventHttp(req: IncomingMessage, res: ServerResponse, eventTypeOverride?: string): Promise<void> {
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
    const raw = await readBody(req, MAX_EVENT_JSON_BYTES)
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
    const event = parseDeviceEvent(
      bodyJson,
      { id: auth.device.id, displayName: auth.device.displayName },
      { eventTypeOverride, timeZone: this.timeZone },
    )
    if (!event) {
      sendJson(res, 400, { error: 'Invalid device event payload' })
      return
    }
    const committed = this.commitEvent(auth.device, auth.principal, event)
    if (!committed) {
      sendJson(res, 409, { error: 'No active authorized member bound to this device' })
      return
    }
    sendJson(res, 202, {
      ok: true,
      event: committed.record,
      triggerId: committed.record.triggerId,
      dailyContext: committed.daily,
    })
  }

  /** List persisted device events owned exclusively by `memberId` (newest first), with optional type/category filters. */
  listEventsForMember(memberId: string, filter: DeviceEventFilter = {}): DeviceEventRecord[] {
    const limit = Math.min(Math.max(1, filter.limit ?? 50), 200)
    const out: DeviceEventRecord[] = []
    for (const keyName of this.store.keys(KV.deviceEvents.event)) {
      const record = this.store.get(keyName)
      if (!record || record.owner !== memberId) continue
      if (filter.eventType && record.eventType !== filter.eventType) continue
      if (filter.category && record.category !== filter.category) continue
      out.push(record)
    }
    return out.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, limit)
  }

  /** Build authenticated personal-space multi-event summary joining each event with its CoNest diagnosis Ticket. */
  memberSummary(memberId: string, filter: DeviceEventFilter = {}): DeviceEventMemberSummary {
    const limit = Math.min(Math.max(1, filter.limit ?? 30), 100)
    const all = this.listEventsForMember(memberId, {
      ...(filter.eventType ? { eventType: filter.eventType } : {}),
      ...(filter.category ? { category: filter.category } : {}),
      limit: 200,
    })
    const todayDate = formatLocalTime(Date.now(), this.timeZone).slice(0, 10)
    const ticketsByTrigger = new Map(this.store.tickets.list().map(t => [t.origin.triggerId, t]))

    const todayEvents = all.filter(rec => rec.localTime.slice(0, 10) === todayDate)
    const todayByType: Record<string, number> = {}
    const todayByCategory: Record<string, number> = {}
    for (const rec of todayEvents) {
      todayByType[rec.eventType] = (todayByType[rec.eventType] ?? 0) + 1
      todayByCategory[rec.category] = (todayByCategory[rec.category] ?? 0) + 1
    }

    const enriched: DeviceEventView[] = all.slice(0, limit).map(rec => {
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
      todayByType,
      todayByCategory,
      totalEvents: all.length,
      ...(enriched[0] ? { latest: enriched[0] } : {}),
      events: enriched,
    }
  }

  /** Expose `/lan/events` and `/lan/events/:eventType` as a decoupled `LanHttpEndpoint`. */
  lanEndpoint(): LanHttpEndpoint {
    return {
      name: 'device-events',
      info: () => ({ eventPath: '/lan/events' }),
      handle: async (req, res, url) => {
        if (url.pathname === '/lan/events') {
          await this.handleEventHttp(req, res)
          return true
        }
        if (url.pathname.startsWith('/lan/events/')) {
          const eventType = url.pathname.slice('/lan/events/'.length)
          if (isValidEventTypeSlug(eventType)) {
            await this.handleEventHttp(req, res, eventType)
            return true
          }
        }
        return false
      },
    }
  }

  /** Expose `/t/<memberId>/api/events` as a decoupled `PortalMemberExtension`. */
  portalExtension(): PortalMemberExtension {
    const querySchema = z.object({
      type: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/).optional(),
      category: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    return {
      name: 'device-events',
      reservedTaskPrefixes: ['event:'],
      handle: ({ memberId, method, action, parts, url, sendJson }) => {
        if (action !== 'events' || method !== 'GET' || parts.length !== 4) return false
        const query = querySchema.parse(Object.fromEntries(url.searchParams))
        sendJson(200, this.memberSummary(memberId, {
          ...(query.type ? { eventType: query.type } : {}),
          ...(query.category ? { category: query.category } : {}),
          ...(query.limit ? { limit: query.limit } : {}),
        }))
        return true
      },
    }
  }
}
