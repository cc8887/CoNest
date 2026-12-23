/**
 * Generic device/vision event contract decoupled from Human-Computer Interaction (HCI) fast-reply surfaces.
 *
 * Cameras and environmental sensors emit structured life/care/home events of any type (for example
 * `water_prep`, `baby_food_prep`, `formula_prep`, `medication`, or custom slugs) through this uniform
 * envelope so CoNest can maintain cross-event same-day timelines and generate durable diagnosis summaries
 * without hardcoding each event domain into separate HTTP routes or ticket tables.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { formatLocalTime } from '../sources/formula.ts'

export type DeviceEventConfidence = 'high' | 'medium' | 'low'

export type DeviceEventMetricValue = string | number | boolean

export interface DeviceEventEnvelope {
  readonly eventId: string
  readonly eventType: string
  readonly category: string
  readonly title: string
  readonly summary: string
  readonly deviceId: string
  readonly deviceName: string
  readonly occurredAt: string
  readonly endedAt?: string
  readonly localTime: string
  readonly confidence: DeviceEventConfidence
  readonly payload: Readonly<Record<string, DeviceEventMetricValue>>
  readonly evidence?: readonly string[]
  readonly uncertaintyNote?: string
}

export interface DeviceEventTimelineItem {
  readonly eventId: string
  readonly eventType: string
  readonly title: string
  readonly localTime: string
  readonly summary: string
}

export interface DeviceEventDailyContext {
  readonly date: string
  readonly sameTypePriorCount: number
  readonly sameTypeCumulativeCount: number
  readonly sameCategoryPriorCount: number
  readonly sameCategoryCumulativeCount: number
  readonly minutesSinceLastInCategory?: number
  readonly minutesSinceLastSameType?: number
  readonly priorCategoryEntries: readonly DeviceEventTimelineItem[]
}

const EVENT_TYPE_SLUG = /^[a-z][a-z0-9_-]{0,47}$/
const CATEGORY_SLUG = /^[a-z][a-z0-9_-]{0,31}$/
const PAYLOAD_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/
const CONTROL_AND_BIDI = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g

const BUILTIN_EVENT_LABELS: Readonly<Record<string, { title: string; defaultCategory: string }>> = {
  formula_prep: { title: '冲奶', defaultCategory: 'feeding' },
  water_prep: { title: '准备水', defaultCategory: 'feeding' },
  baby_food_prep: { title: '准备辅食', defaultCategory: 'feeding' },
  feeding_note: { title: '喂养记录', defaultCategory: 'feeding' },
  medication: { title: '用药提醒', defaultCategory: 'care' },
  diaper_change: { title: '换尿布', defaultCategory: 'care' },
}

function sanitizeText(raw: string, maxChars: number): string {
  const singleLine = raw.replace(CONTROL_AND_BIDI, ' ').replace(/\s+/g, ' ').trim()
  return [...singleLine].slice(0, maxChars).join('')
}

function sanitizePayload(raw: unknown): Record<string, DeviceEventMetricValue> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, DeviceEventMetricValue> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= 24) break
    if (!PAYLOAD_KEY.test(k)) continue
    if (typeof v === 'string') {
      const cleaned = sanitizeText(v, 160)
      if (cleaned) out[k] = cleaned
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v
    } else if (typeof v === 'boolean') {
      out[k] = v
    }
  }
  return out
}

const rawDeviceEventSchema = z.object({
  eventId: z.string().trim().min(1).max(120).optional(),
  eventType: z.string().trim().regex(EVENT_TYPE_SLUG).optional(),
  category: z.string().trim().regex(CATEGORY_SLUG).optional(),
  title: z.string().trim().min(1).max(60).optional(),
  summary: z.string().trim().min(1).max(400),
  occurredAt: z.string().trim().min(1).max(64).optional(),
  startedAt: z.string().trim().min(1).max(64).optional(),
  endedAt: z.string().trim().min(1).max(64).optional(),
  localTime: z.string().trim().min(1).max(64).optional(),
  confidence: z.enum(['high', 'medium', 'low']).optional().default('medium'),
  payload: z.record(z.string(), z.unknown()).optional(),
  metrics: z.record(z.string(), z.unknown()).optional(),
  evidence: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
  uncertaintyNote: z.string().trim().max(240).optional(),
}).strict()

export function isValidEventTypeSlug(value: string): boolean {
  return EVENT_TYPE_SLUG.test(value)
}

export function defaultEventLabel(eventType: string): { title: string; defaultCategory: string } {
  return BUILTIN_EVENT_LABELS[eventType] ?? { title: eventType, defaultCategory: 'general' }
}

/** Validate and normalize a generic CAM/sensor event JSON payload into a safe `DeviceEventEnvelope`. */
export function parseDeviceEvent(
  raw: unknown,
  device: { id: string; displayName: string },
  options: { eventTypeOverride?: string; timeZone?: string; nowMs?: number } = {},
): DeviceEventEnvelope | undefined {
  const parsed = rawDeviceEventSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const data = parsed.data

  const eventType = options.eventTypeOverride ?? data.eventType
  if (!eventType || !EVENT_TYPE_SLUG.test(eventType)) return undefined

  const defaults = defaultEventLabel(eventType)
  const category = data.category ?? defaults.defaultCategory
  const title = sanitizeText(data.title ?? defaults.title, 60) || defaults.title
  const summary = sanitizeText(data.summary, 400)
  if (!summary) return undefined

  const nowMs = options.nowMs ?? Date.now()
  const occurredSource = data.occurredAt ?? data.startedAt
  const occurredMs = occurredSource ? Date.parse(occurredSource) : nowMs
  const safeOccurredMs = Number.isFinite(occurredMs) ? occurredMs : nowMs
  const endedMs = data.endedAt ? Date.parse(data.endedAt) : undefined
  const safeEndedAt = endedMs !== undefined && Number.isFinite(endedMs)
    ? new Date(Math.max(safeOccurredMs, endedMs)).toISOString()
    : undefined

  const localTime = data.localTime
    ? sanitizeText(data.localTime, 64)
    : formatLocalTime(safeOccurredMs, options.timeZone)

  const payload = sanitizePayload({ ...(data.metrics ?? {}), ...(data.payload ?? {}) })
  const evidence = data.evidence?.map(item => sanitizeText(item, 180)).filter(Boolean)
  const uncertaintyNote = data.uncertaintyNote ? sanitizeText(data.uncertaintyNote, 240) : undefined

  const rawEventId = data.eventId ? sanitizeText(data.eventId, 120) : `${eventType}-${randomUUID().slice(0, 12)}`
  const eventId = rawEventId.replace(/[^A-Za-z0-9._:-]/g, '_') || `${eventType}-${randomUUID().slice(0, 12)}`

  return {
    eventId,
    eventType,
    category,
    title,
    summary,
    deviceId: device.id,
    deviceName: sanitizeText(device.displayName, 80) || device.id,
    occurredAt: new Date(safeOccurredMs).toISOString(),
    ...(safeEndedAt ? { endedAt: safeEndedAt } : {}),
    localTime,
    confidence: data.confidence,
    payload,
    ...(evidence?.length ? { evidence } : {}),
    ...(uncertaintyNote ? { uncertaintyNote } : {}),
  }
}

/** Format a generic device event plus its same-day cross-event timeline into a CoNest Trigger prompt. */
export function formatDeviceEventTriggerText(
  event: DeviceEventEnvelope,
  daily?: DeviceEventDailyContext,
): string {
  const confidenceZh = event.confidence === 'high' ? '高' : event.confidence === 'medium' ? '中' : '低'
  const payloadPairs = Object.entries(event.payload).map(([k, v]) => `${k}=${v}`)
  const lines = [
    `【${event.title}事件通知（来自设备「${event.deviceName}」）】`,
    `- 事件类型：${event.eventType}（分类：${event.category}）`,
    `- 发生时间：${event.localTime}`,
    `- 事件摘要：${event.summary}`,
    `- 识别置信度：${confidenceZh}`,
    ...(payloadPairs.length ? [`- 结构化明细：${payloadPairs.join('，')}`] : []),
    ...(event.evidence?.length ? [`- 端侧依据：${event.evidence.join('；')}`] : []),
    ...(event.uncertaintyNote ? [`- 备注提示：${event.uncertaintyNote}`] : []),
  ]
  if (daily) {
    lines.push(
      `- 当日同类型累计（${daily.date}）：本条为今日第 ${daily.sameTypeCumulativeCount} 次「${event.title}」`,
      `- 当日同分类累计（${event.category}）：本条为今日第 ${daily.sameCategoryCumulativeCount} 条相关记录`,
    )
    if (daily.minutesSinceLastInCategory !== undefined) {
      lines.push(`- 距上次同分类事件间隔：约 ${daily.minutesSinceLastInCategory} 分钟`)
    }
    if (daily.priorCategoryEntries.length > 0) {
      lines.push(
        `- 今日此前同分类记录：${daily.priorCategoryEntries.map(item => `${item.localTime.slice(11, 16)} ${item.title}（${item.summary}）`).join('；')}`,
      )
    }
  }
  lines.push(
    '请作为个人生活与照护助手，整理并记录本次事件的日期时间、关键信息与当日关联汇总；若发现与今日此前相关事件存在衔接或异常间隔，请给出简明友好的诊断提示。',
  )
  return lines.join('\n')
}
