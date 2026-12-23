/**
 * Continuous video-stream formula-making detector & scoop counter backed by OpenBMB (MiniCPM-V).
 *
 * Three-stage funnel + conditional auditor designed for high recall and low false-positive rate:
 *   L0: Local RAM ring buffer + motion gate (0 cloud tokens while idle).
 *   L1: Single-frame objective state scout (`MiniCPM-V-4.7-1B`) requiring `tin_visible && (lid_open || scooping)`.
 *   L2: Motion-weighted multi-frame scoop counter (`MiniCPM-V-4.7-35B-A3B`) with per-scoop visual evidence,
 *       1.8 s temporal NMS deduplication, and conditional Pass-2 skeptical audit on uncertain/conflicting clips.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'

export const DEFAULT_GRAMS_PER_SCOOP = 30

export interface FormulaFrame {
  readonly atMs: number
  readonly jpeg: Buffer
  /** Optional 0–100 motion score computed on the camera or edge node. */
  readonly motion?: number
}

export interface FormulaScoutResult {
  readonly tinVisible: boolean
  readonly lidOpen: boolean
  readonly scooping: boolean
}

export interface FormulaScoopDetail {
  readonly index: number
  readonly liftSec: number
  readonly pourSec?: number
  readonly hasPowder: boolean
  readonly poured: boolean
  readonly note: string
}

export interface FormulaCountResult {
  readonly isFormulaMaking: boolean
  readonly scoopCount: number
  readonly powderLifts?: number
  readonly scoops: readonly FormulaScoopDetail[]
  readonly confidence: 'high' | 'medium' | 'low'
  readonly brandHint?: string
  readonly uncertaintyNote?: string
  readonly audited?: boolean
  /** Internal flag signaling whether Pass-1 had ambiguity/mismatch warranting a Pass-2 audit. */
  readonly needsAudit?: boolean
}

export interface FormulaEvent {
  readonly eventId: string
  readonly deviceId: string
  readonly deviceName: string
  readonly startedAt: string
  readonly endedAt: string
  readonly localTime: string
  readonly durationSec: number
  readonly scoopCount: number
  readonly gramsPerScoop: number
  readonly formulaGrams: number
  readonly scoops: readonly FormulaScoopDetail[]
  readonly confidence: 'high' | 'medium' | 'low'
  readonly audited: boolean
  readonly brandHint?: string
  readonly uncertaintyNote?: string
  readonly frameCount: number
}

export interface FormulaStreamStatus {
  readonly phase: 'idle' | 'recording'
  readonly bufferedFrames: number
  readonly scouts: number
  readonly analyses: number
  readonly audits: number
  readonly eventsEmitted: number
  readonly lastEvent?: FormulaEvent
}

export interface FormulaVisionProvider {
  scoutFrame(jpeg: Buffer, signal?: AbortSignal): Promise<FormulaScoutResult>
  countScoops(frames: readonly { offsetSec: number; jpeg: Buffer }[], signal?: AbortSignal): Promise<FormulaCountResult>
  verifyScoops?(
    frames: readonly { offsetSec: number; jpeg: Buffer }[],
    firstPass: FormulaCountResult,
    signal?: AbortSignal,
  ): Promise<FormulaCountResult>
}

export interface OpenBmbFormulaOptions {
  readonly apiKey: string
  readonly endpoint?: string
  readonly scoutModel?: string
  readonly countModel?: string
  readonly scoutTimeoutMs?: number
  readonly countTimeoutMs?: number
  readonly fetchFn?: typeof fetch
}

export interface FormulaSessionOptions {
  readonly deviceId: string
  readonly deviceName: string
  readonly provider: FormulaVisionProvider
  readonly onEvent?: (event: FormulaEvent) => void | Promise<void>
  readonly onError?: (error: unknown) => void
  readonly gramsPerScoop?: number
  readonly timeZone?: string
  readonly scoutIntervalMs?: number
  readonly idleHeartbeatMs?: number
  readonly motionThreshold?: number
  readonly startHits?: number
  readonly endMisses?: number
  readonly minActiveDurationMs?: number
  readonly maxIdleLidOpenMs?: number
  readonly preRollMs?: number
  readonly postRollMs?: number
  readonly maxSessionMs?: number
  readonly cooldownMs?: number
  readonly maxRingMs?: number
  readonly maxRingFrames?: number
  readonly maxClipFrames?: number
}

const DEFAULT_ENDPOINT = 'https://api.modelbest.cn/v1/chat/completions'
const DEFAULT_SCOUT_MODEL = 'MiniCPM-V-4.7-1B'
const DEFAULT_COUNT_MODEL = 'MiniCPM-V-4.7-35B-A3B'
const MIN_SCOOP_GAP_SEC = 1.8
const CONTROL_AND_BIDI = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g

function cleanText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  const single = raw.replace(CONTROL_AND_BIDI, ' ').replace(/\s+/g, ' ').trim()
  return [...single].slice(0, maxChars).join('')
}

function stripFence(raw: string): string {
  const trimmed = raw.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  if (fenced) return fenced[1]!.trim()
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1)
  return trimmed
}

/** Single-frame L1 prompt requiring visible formula tin + open lid or active scooping. */
export const FORMULA_SCOUT_PROMPT =
  '只观察画面中是否有婴幼儿奶粉罐，严格判断三个可见事实：' +
  '1) tin_visible：画面中是否清晰可见奶粉罐？' +
  '2) lid_open：该奶粉罐的翻盖/罐盖此刻是否是掀开打开状态（露出罐口内部）？盖严合上必须填 false。' +
  '3) scooping：此刻是否有手正拿着奶粉量勺在罐口伸入、舀粉或举起准备倒粉？仅拿水杯、奶瓶、剪刀或路过必须填 false。' +
  '仅返回严格JSON：{"tin_visible": true/false, "lid_open": true/false, "scooping": true/false}'

/** Multi-frame L2 prompt tracking every dip-lift-pour cycle (including fast low-rim pours) while rejecting empty lid actions. */
export const FORMULA_COUNT_PROMPT =
  '以上是一段连续冲奶监控片段（每帧前标注了相对秒数 [t=X.Xs]）。' +
  '请按时间顺序仔细逐帧追踪量勺：每一次完整的“勺子伸进奶粉罐→带白色奶粉舀起（即使起勺高度很低、贴近罐口或动作很快）→向罐外/奶瓶方向倾倒后变空”都计为 1 勺。' +
  '关键防错规则：' +
  '1) 奶瓶口经常在奶粉罐正前方或画面下沿外，人冲奶时常贴着罐沿就快速倾斜倒粉，不要因为勺子没举很高或看不见奶瓶口就漏数这一勺；只要清晰看到勺子伸进罐内、带白色奶粉抬起并前倾倒出（随后空勺再次入罐或卡回盖内），就必须计入；' +
  '2) 严禁把“开盖后首次取出空勺”、“只开合盖看一眼”、“最后把空勺卡回罐盖”算作舀勺——这些动作勺内没有奶粉（has_powder=false），若全程没有任何带粉起勺倾倒，则 is_formula_making 填 false、scoop_count 填 0；' +
  '3) 同一勺在空中停留的多帧只算 1 勺（相邻两勺间隔通常大于 2 秒）；请同时数出全片“勺子带白色奶粉起勺”的总次数 powder_lifts 供交叉核对。' +
  '仅返回严格JSON：{"is_formula_making": true/false, "brand_hint": "若看清奶粉品牌或段数否则null", ' +
  '"powder_lifts": 整数, "scoops": [{"index": 1, "lift_sec": 6.0, "pour_sec": 7.5, "has_powder": true, "poured": true, "note": "简述"}], ' +
  '"scoop_count": 整数, "confidence": "high|medium|low", "uncertainty_note": "若有遮挡或奶瓶口不在画面内请简述，否则null"}'

/** Conditional Pass-2 skeptical auditor prompt triggered only on ambiguous/conflicting Pass-1 outputs. */
export function buildFormulaAuditPrompt(firstPass: FormulaCountResult): string {
  const summary = firstPass.scoops.length
    ? firstPass.scoops.map(s => `#${s.index}@${s.liftSec.toFixed(1)}s(${s.poured ? '倒出' : '未倒'})`).join('、')
    : '未列出勺次'
  return (
    `你是冲奶视觉复核员。初检结果：is_formula_making=${firstPass.isFormulaMaking}，powder_lifts=${firstPass.powderLifts ?? firstPass.scoopCount}，` +
    `scoop_count=${firstPass.scoopCount}（${summary}），置信度=${firstPass.confidence}。` +
    '请独立从头到尾逐帧核对每一秒画面，重点检查：' +
    'A) 是否漏数了最后一勺贴近罐沿、动作很快的带粉起勺倾倒（每次勺子伸进罐内后带白色奶粉抬起并倒空都算 1 勺）；' +
    'B) 是否把“只开关盖/空勺取出或卡回罐盖”误算成舀勺（若全程无带粉起勺，scoop_count 必须为 0、is_formula_making 为 false）；' +
    'C) 同一勺多帧不能重复计数（相邻两勺间隔通常 >2 秒）。' +
    '仅返回严格JSON：{"is_formula_making": true/false, "brand_hint": "若看清否则null", ' +
    '"powder_lifts": 整数, "scoops": [{"index": 1, "lift_sec": 6.0, "pour_sec": 7.5, "has_powder": true, "poured": true, "note": "复核依据"}], ' +
    '"scoop_count": 整数, "confidence": "high|medium|low", "uncertainty_note": "简述，否则null"}'
  )
}

const scoutSchema = z.object({
  tin_visible: z.boolean().optional(),
  lid_open: z.boolean(),
  scooping: z.boolean(),
})

const scoopItemSchema = z.object({
  index: z.number().int().min(1).max(30).optional(),
  lift_sec: z.number().finite().min(0).max(600).optional(),
  t_sec: z.number().finite().min(0).max(600).optional(),
  pour_sec: z.number().finite().min(0).max(600).nullable().optional(),
  has_powder: z.boolean().optional().default(true),
  poured: z.boolean().optional().default(true),
  note: z.string().optional().default(''),
  action: z.string().optional(),
})

const countSchema = z.object({
  is_formula_making: z.boolean().optional().default(true),
  brand_hint: z.string().nullable().optional(),
  powder_lifts: z.number().int().min(0).max(20).optional(),
  scoops: z.array(scoopItemSchema).max(24).optional().default([]),
  scoop_count: z.number().int().min(0).max(20),
  confidence: z.enum(['high', 'medium', 'low']).optional().default('medium'),
  uncertainty_note: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
})

/** Parse & validate L1 scout JSON safely; fails closed to all-false on malformed output. */
export function parseScoutResponse(raw: unknown): FormulaScoutResult {
  if (typeof raw !== 'string' || !raw.trim()) return { tinVisible: false, lidOpen: false, scooping: false }
  try {
    const parsed = scoutSchema.safeParse(JSON.parse(stripFence(raw)))
    if (!parsed.success) return { tinVisible: false, lidOpen: false, scooping: false }
    const tinVisible = parsed.data.tin_visible ?? (parsed.data.lid_open || parsed.data.scooping)
    if (!tinVisible) return { tinVisible: false, lidOpen: false, scooping: false }
    return { tinVisible: true, lidOpen: parsed.data.lid_open, scooping: parsed.data.scooping }
  } catch {
    return { tinVisible: false, lidOpen: false, scooping: false }
  }
}

/**
 * Deterministically audit per-scoop visual evidence and apply 1.8 s temporal NMS deduplication.
 * Prevents empty lid-returns or adjacent frames of the same lifted scoop from inflating scoopCount.
 */
export function reconcileCountResult(raw: FormulaCountResult): FormulaCountResult {
  const sorted = [...raw.scoops].sort((a, b) => a.liftSec - b.liftSec)
  const valid: FormulaScoopDetail[] = []
  let hadMergedDuplicate = false
  let hadInvalidScoop = false

  for (const item of sorted) {
    if (!item.poured || !item.hasPowder) {
      hadInvalidScoop = true
      continue
    }
    const prev = valid.at(-1)
    if (prev && item.liftSec - prev.liftSec < MIN_SCOOP_GAP_SEC) {
      hadMergedDuplicate = true
      continue
    }
    valid.push({ ...item, index: valid.length + 1 })
  }

  const hasPerScoopEvidence = raw.scoops.length > 0
  const reconciledCount = hasPerScoopEvidence ? valid.length : raw.scoopCount
  const countDisagreement = (hasPerScoopEvidence && valid.length !== raw.scoopCount)
    || (typeof raw.powderLifts === 'number' && raw.powderLifts !== reconciledCount)
  const isMaking = raw.isFormulaMaking && reconciledCount > 0
  const needsAudit = raw.audited
    ? false
    : (
      raw.confidence !== 'high'
      || countDisagreement
      || hadMergedDuplicate
      || hadInvalidScoop
      || (raw.isFormulaMaking && reconciledCount === 0)
      || reconciledCount >= 6
    )

  return {
    ...raw,
    isFormulaMaking: isMaking,
    scoopCount: isMaking ? reconciledCount : 0,
    scoops: isMaking ? valid : [],
    needsAudit,
  }
}

/** Parse & validate L2 scoop-count JSON safely, then run host-side evidence reconciliation & NMS. */
export function parseCountResponse(raw: unknown, audited = false): FormulaCountResult {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { isFormulaMaking: false, scoopCount: 0, scoops: [], confidence: 'low', uncertaintyNote: '模型输出为空', audited, needsAudit: !audited }
  }
  try {
    const parsed = countSchema.safeParse(JSON.parse(stripFence(raw)))
    if (!parsed.success) {
      return { isFormulaMaking: false, scoopCount: 0, scoops: [], confidence: 'low', uncertaintyNote: '模型输出格式异常', audited, needsAudit: !audited }
    }
    const d = parsed.data
    const scoops: FormulaScoopDetail[] = d.scoops.map((item, i) => ({
      index: item.index ?? i + 1,
      liftSec: Number((item.lift_sec ?? item.t_sec ?? 0).toFixed(1)),
      ...(typeof item.pour_sec === 'number' ? { pourSec: Number(item.pour_sec.toFixed(1)) } : {}),
      hasPowder: item.has_powder !== false,
      poured: item.poured !== false,
      note: cleanText(item.note || item.action || '', 60),
    }))
    const brandHint = cleanText(d.brand_hint ?? '', 40)
    const uncertaintyNote = cleanText(d.uncertainty_note ?? d.note ?? '', 120)
    return reconcileCountResult({
      isFormulaMaking: d.is_formula_making && d.scoop_count > 0,
      scoopCount: d.scoop_count,
      ...(typeof d.powder_lifts === 'number' ? { powderLifts: d.powder_lifts } : {}),
      scoops,
      confidence: d.confidence,
      audited,
      ...(brandHint ? { brandHint } : {}),
      ...(uncertaintyNote ? { uncertaintyNote } : {}),
    })
  } catch {
    return { isFormulaMaking: false, scoopCount: 0, scoops: [], confidence: 'low', uncertaintyNote: 'JSON 解析失败', audited, needsAudit: !audited }
  }
}

/** Create an OpenBMB MAP vision provider (`MiniCPM-V-4.7-1B` scout + `MiniCPM-V-4.7-35B-A3B` counter & auditor). */
export function createOpenBmbFormulaProvider(options: OpenBmbFormulaOptions): FormulaVisionProvider {
  const apiKey = options.apiKey.trim()
  if (!apiKey || /\s/.test(apiKey)) throw new Error('Invalid OpenBMB MAP API key')
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT
  const scoutModel = options.scoutModel ?? DEFAULT_SCOUT_MODEL
  const countModel = options.countModel ?? DEFAULT_COUNT_MODEL
  const scoutTimeoutMs = options.scoutTimeoutMs ?? 12_000
  const countTimeoutMs = options.countTimeoutMs ?? 45_000
  const doFetch = options.fetchFn ?? fetch

  async function callModel(
    model: string,
    content: readonly Record<string, unknown>[],
    maxTokens: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const combined = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)
    const response = await doFetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      redirect: 'error',
      signal: combined,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: maxTokens,
        stream: false,
        messages: [{ role: 'user', content }],
      }),
    })
    if (!response.ok) throw new Error(`OpenBMB MAP request failed (${response.status})`)
    const json = await response.json() as { choices?: { message?: { content?: unknown } }[] }
    const text = json.choices?.[0]?.message?.content
    return typeof text === 'string' ? text : ''
  }

  function buildClipParts(frames: readonly { offsetSec: number; jpeg: Buffer }[], prompt: string): Record<string, unknown>[] {
    const content: Record<string, unknown>[] = []
    for (const frame of frames) {
      content.push({ type: 'text', text: `[t=${frame.offsetSec.toFixed(1)}s]` })
      content.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + frame.jpeg.toString('base64') } })
    }
    content.push({ type: 'text', text: prompt })
    return content
  }

  return {
    async scoutFrame(jpeg, signal) {
      const content = [
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + jpeg.toString('base64') } },
        { type: 'text', text: FORMULA_SCOUT_PROMPT },
      ]
      const raw = await callModel(scoutModel, content, 90, scoutTimeoutMs, signal)
      return parseScoutResponse(raw)
    },
    async countScoops(frames, signal) {
      if (!frames.length) return { isFormulaMaking: false, scoopCount: 0, scoops: [], confidence: 'low', needsAudit: false }
      const raw = await callModel(countModel, buildClipParts(frames, FORMULA_COUNT_PROMPT), 950, countTimeoutMs, signal)
      return parseCountResponse(raw, false)
    },
    async verifyScoops(frames, firstPass, signal) {
      if (!frames.length) return { ...firstPass, audited: true, needsAudit: false }
      const raw = await callModel(countModel, buildClipParts(frames, buildFormulaAuditPrompt(firstPass)), 950, countTimeoutMs, signal)
      return parseCountResponse(raw, true)
    },
  }
}

/** Load OpenBMB formula provider from `CONEST_MAP_API_KEY_FILE` when configured on the host. */
export function configuredOpenBmbFormulaProvider(): FormulaVisionProvider | undefined {
  const file = process.env.CONEST_MAP_API_KEY_FILE?.trim()
  if (!file || !existsSync(file)) return undefined
  const key = readFileSync(file, 'utf8').trim()
  return key ? createOpenBmbFormulaProvider({ apiKey: key }) : undefined
}

/** Format epoch milliseconds into readable local `YYYY-MM-DD HH:mm` (honoring optional IANA timeZone). */
export function formatLocalTime(ms: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    ...(timeZone ? { timeZone } : {}),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

export interface FormulaDailyContext {
  readonly date: string
  readonly priorCount: number
  readonly priorGrams: number
  readonly cumulativeCount: number
  readonly cumulativeGrams: number
  readonly minutesSinceLast?: number
  readonly priorEntries: readonly { localTime: string; formulaGrams: number; scoopCount: number }[]
}

const CONFIDENCE_LABELS: Record<'high' | 'medium' | 'low', string> = {
  high: '高置信度',
  medium: '中等置信度，建议复核',
  low: '低置信度，请家长核对',
}

/** Format a verified `FormulaEvent` (+ optional same-day member history) into a CoNest diagnosis & summary Trigger. */
export function formatFormulaTriggerText(event: FormulaEvent, daily?: FormulaDailyContext): string {
  const noteClean = event.uncertaintyNote?.replace(/[。.]+$/, '') ?? ''
  const auditTag = event.audited ? '，已二轮复核' : ''
  const brandPart = event.brandHint ? `，奶粉参考：${event.brandHint}` : ''
  const notePart = noteClean ? `；视觉提示：${noteClean}` : ''

  let historyPart = ''
  if (daily) {
    const gapPart = daily.minutesSinceLast !== undefined
      ? `，距上次冲奶间隔约 ${daily.minutesSinceLast} 分钟`
      : '，为今日首次记录'
    const priorList = daily.priorEntries.length
      ? `（此前记录：${daily.priorEntries.map(e => `${e.localTime.slice(11)} ${e.formulaGrams}g`).join('、')}）`
      : ''
    historyPart = ` 当日累计：${daily.date} 已记录 ${daily.cumulativeCount} 次、共 ${daily.cumulativeGrams}g${gapPart}${priorList}。`
  }

  return (
    `[松果CAM 冲奶自主感知事件] 冲奶日期时间：${event.localTime}；本次奶粉克数：${event.formulaGrams}g` +
    `（按每勺 ${event.gramsPerScoop}g 计，共 ${event.scoopCount} 勺；${CONFIDENCE_LABELS[event.confidence]}${auditTag}）` +
    `${brandPart}${notePart}。${historyPart}` +
    `请由 CoNest 完成本次事件诊断与汇总记录：` +
    `1) 明确记录本次日期时间（${event.localTime}）与冲奶克数（${event.formulaGrams}g）；` +
    `2) 汇总今日累计次数与总克数（如间隔异常偏短或存在视觉提示，请在诊断中提醒核对）；` +
    `3) 仅作客观喂养记录与事件数据诊断汇总，不给出医疗结论、喂养配比修改或处方建议。`
  )
}

const autonomousEventInput = z.object({
  eventId: z.string().trim().regex(/^[A-Za-z0-9_-]{4,64}$/).optional(),
  startedAt: z.string().datetime().optional(),
  endedAt: z.string().datetime().optional(),
  scoopCount: z.number().int().min(1).max(20),
  gramsPerScoop: z.number().int().min(1).max(100).optional(),
  confidence: z.enum(['high', 'medium', 'low']).optional().default('high'),
  audited: z.boolean().optional().default(false),
  brandHint: z.string().max(60).optional(),
  uncertaintyNote: z.string().max(160).optional(),
  frameCount: z.number().int().min(0).max(500).optional().default(0),
  scoops: z.array(z.object({
    index: z.number().int().min(1).max(20).optional(),
    liftSec: z.number().finite().min(0).max(600),
    pourSec: z.number().finite().min(0).max(600).optional(),
    hasPowder: z.boolean().optional().default(true),
    poured: z.boolean().optional().default(true),
    note: z.string().max(80).optional().default(''),
  }).strict()).max(20).optional().default([]),
}).strict()

/** Validate and normalize an autonomous formula event reported directly by a paired CAM (`POST /lan/events/formula`). */
export function parseAutonomousFormulaEvent(
  raw: unknown,
  device: { id: string; displayName: string },
  options: { gramsPerScoop?: number; timeZone?: string; nowMs?: number } = {},
): FormulaEvent | undefined {
  const parsed = autonomousEventInput.safeParse(raw)
  if (!parsed.success) return undefined
  const d = parsed.data
  const nowMs = options.nowMs ?? Date.now()
  const startedMs = d.startedAt ? Date.parse(d.startedAt) : nowMs
  const endedMs = d.endedAt ? Math.max(startedMs, Date.parse(d.endedAt)) : startedMs
  if (!Number.isFinite(startedMs) || !Number.isFinite(endedMs)) return undefined
  const gramsPerScoop = d.gramsPerScoop ?? options.gramsPerScoop ?? DEFAULT_GRAMS_PER_SCOOP
  const brandHint = cleanText(d.brandHint ?? '', 40)
  const uncertaintyNote = cleanText(d.uncertaintyNote ?? '', 120)
  const scoops: FormulaScoopDetail[] = d.scoops.map((s, i) => ({
    index: s.index ?? i + 1,
    liftSec: Number(s.liftSec.toFixed(1)),
    ...(s.pourSec !== undefined ? { pourSec: Number(s.pourSec.toFixed(1)) } : {}),
    hasPowder: s.hasPowder,
    poured: s.poured,
    note: cleanText(s.note, 60),
  }))
  return {
    eventId: d.eventId ?? deterministicEventId(device.id, startedMs, endedMs),
    deviceId: device.id,
    deviceName: device.displayName,
    startedAt: new Date(startedMs).toISOString(),
    endedAt: new Date(endedMs).toISOString(),
    localTime: formatLocalTime(startedMs, options.timeZone),
    durationSec: Math.max(1, Math.round((endedMs - startedMs) / 1000)),
    scoopCount: d.scoopCount,
    gramsPerScoop,
    formulaGrams: d.scoopCount * gramsPerScoop,
    scoops,
    confidence: d.confidence,
    audited: d.audited,
    ...(brandHint ? { brandHint } : {}),
    ...(uncertaintyNote ? { uncertaintyNote } : {}),
    frameCount: d.frameCount,
  }
}

/**
 * Activity-weighted clip frame selector: preserves an evenly spaced backbone across the full
 * clip (opening + closing context) and fills remaining slots densely inside the active scooping window
 * prioritized by motion score so fast scoops are never dropped by uniform subsampling.
 */
export function selectClipFrames(
  frames: readonly FormulaFrame[],
  activeStartMs: number,
  activeEndMs: number,
  maxFrames: number,
): FormulaFrame[] {
  if (frames.length <= maxFrames) return [...frames]
  const picked = new Set<number>()
  const lastIdx = frames.length - 1

  // 1. Backbone: ~35% evenly spaced across the full clip so lid open & close are always retained.
  const backboneCount = Math.max(4, Math.min(maxFrames, Math.floor(maxFrames * 0.35)))
  for (let i = 0; i < backboneCount; i++) {
    picked.add(Math.round((i * lastIdx) / (backboneCount - 1)))
  }

  // 2. Remaining slots: prioritize frames inside the active scooping window, weighted by motion.
  const remaining = maxFrames - picked.size
  if (remaining > 0) {
    const scored: { idx: number; score: number }[] = []
    for (let i = 0; i < frames.length; i++) {
      if (picked.has(i)) continue
      const f = frames[i]!
      const inActive = f.atMs >= activeStartMs && f.atMs <= activeEndMs
      const motion = typeof f.motion === 'number' ? f.motion : 5
      // Active-window frames strongly beat pre/post tail frames; higher motion wins tie-breaks.
      scored.push({ idx: i, score: (inActive ? 1000 : 0) + motion })
    }
    scored.sort((a, b) => b.score - a.score)
    for (const item of scored.slice(0, remaining)) picked.add(item.idx)
  }

  return [...picked].sort((a, b) => a - b).map(i => frames[i]!)
}

function deterministicEventId(deviceId: string, startMs: number, endMs: number): string {
  const bucket = Math.floor(startMs / 10_000)
  return 'fm_' + createHash('sha256').update(`${deviceId}:${bucket}:${Math.floor(endMs / 10_000)}`).digest('hex').slice(0, 20)
}

/**
 * Stateful per-camera continuous video monitor combining a bounded RAM ring buffer,
 * motion gate, L1 lid/scoop hysteresis state machine, and L2 audited scoop counter.
 */
export class FormulaStreamSession {
  private readonly deviceId: string
  private readonly deviceName: string
  private readonly provider: FormulaVisionProvider
  private readonly onEvent?: (event: FormulaEvent) => void | Promise<void>
  private readonly onError?: (error: unknown) => void
  private readonly gramsPerScoop: number
  private readonly timeZone?: string
  private readonly scoutIntervalMs: number
  private readonly idleHeartbeatMs: number
  private readonly motionThreshold: number
  private readonly startHits: number
  private readonly endMisses: number
  private readonly minActiveDurationMs: number
  private readonly maxIdleLidOpenMs: number
  private readonly preRollMs: number
  private readonly postRollMs: number
  private readonly maxSessionMs: number
  private readonly cooldownMs: number
  private readonly maxRingMs: number
  private readonly maxRingFrames: number
  private readonly maxClipFrames: number

  private readonly ring: FormulaFrame[] = []
  private readonly abort = new AbortController()
  private phase: 'idle' | 'recording' = 'idle'
  private hitStreak = 0
  private missStreak = 0
  private firstHitAtMs = 0
  private activeStartMs = 0
  private lastActiveMs = 0
  private lastScoopActiveMs = 0
  private lastScoutAtMs = -Infinity
  private cooldownUntilMs = -Infinity
  private scouts = 0
  private analyses = 0
  private audits = 0
  private eventsEmitted = 0
  private lastEvent?: FormulaEvent
  private work: Promise<void> = Promise.resolve()

  constructor(options: FormulaSessionOptions) {
    this.deviceId = options.deviceId
    this.deviceName = options.deviceName
    this.provider = options.provider
    this.onEvent = options.onEvent
    this.onError = options.onError
    this.gramsPerScoop = options.gramsPerScoop && options.gramsPerScoop > 0 ? options.gramsPerScoop : DEFAULT_GRAMS_PER_SCOOP
    this.timeZone = options.timeZone
    this.scoutIntervalMs = options.scoutIntervalMs ?? 2_000
    this.idleHeartbeatMs = options.idleHeartbeatMs ?? 8_000
    this.motionThreshold = options.motionThreshold ?? 2.0
    this.startHits = options.startHits ?? 2
    this.endMisses = options.endMisses ?? 2
    this.minActiveDurationMs = options.minActiveDurationMs ?? 3_000
    this.maxIdleLidOpenMs = options.maxIdleLidOpenMs ?? 25_000
    this.preRollMs = options.preRollMs ?? 6_000
    this.postRollMs = options.postRollMs ?? 2_000
    this.maxSessionMs = options.maxSessionMs ?? 90_000
    this.cooldownMs = options.cooldownMs ?? 10_000
    this.maxRingMs = options.maxRingMs ?? 100_000
    this.maxRingFrames = options.maxRingFrames ?? 220
    this.maxClipFrames = options.maxClipFrames ?? 48
  }

  /** Push the next continuous JPEG frame; buffers immediately and runs L1/L2 asynchronously when due. */
  async pushFrame(frame: FormulaFrame): Promise<{ event?: FormulaEvent; status: FormulaStreamStatus }> {
    if (this.abort.signal.aborted) return { status: this.status() }
    this.ring.push(frame)
    this.pruneRing(frame.atMs)

    if (frame.atMs - this.lastScoutAtMs < this.scoutIntervalMs) {
      return { status: this.status() }
    }
    if (this.phase === 'idle' && frame.atMs < this.cooldownUntilMs) {
      return { status: this.status() }
    }
    if (
      this.phase === 'idle'
      && this.hitStreak === 0
      && typeof frame.motion === 'number'
      && frame.motion < this.motionThreshold
      && frame.atMs - this.lastScoutAtMs < this.idleHeartbeatMs
    ) {
      return { status: this.status() }
    }

    this.lastScoutAtMs = frame.atMs
    let emitted: FormulaEvent | undefined
    const job = this.work.then(async () => {
      if (this.abort.signal.aborted) return
      emitted = await this.runScoutStep(frame)
    }).catch(error => {
      this.onError?.(error)
    })
    this.work = job
    await job
    return { ...(emitted ? { event: emitted } : {}), status: this.status() }
  }

  /** Flush any in-progress recording at stream end (e.g. MP4 replay completion or camera stop). */
  async flush(): Promise<FormulaEvent | undefined> {
    let emitted: FormulaEvent | undefined
    const job = this.work.then(async () => {
      if (this.abort.signal.aborted) return
      if (this.phase === 'recording') {
        const tailAt = this.ring.at(-1)?.atMs ?? this.lastActiveMs
        emitted = await this.finalizeClip(tailAt)
      }
    }).catch(error => {
      this.onError?.(error)
    })
    this.work = job
    await job
    return emitted
  }

  status(): FormulaStreamStatus {
    return {
      phase: this.phase,
      bufferedFrames: this.ring.length,
      scouts: this.scouts,
      analyses: this.analyses,
      audits: this.audits,
      eventsEmitted: this.eventsEmitted,
      ...(this.lastEvent ? { lastEvent: this.lastEvent } : {}),
    }
  }

  dispose(): void {
    this.abort.abort()
    this.ring.length = 0
  }

  private pruneRing(nowMs: number): void {
    const cutoff = nowMs - this.maxRingMs
    while (this.ring.length > this.maxRingFrames || (this.ring.length > 0 && this.ring[0]!.atMs < cutoff)) {
      this.ring.shift()
    }
  }

  private async runScoutStep(frame: FormulaFrame): Promise<FormulaEvent | undefined> {
    this.scouts++
    const scout = await this.provider.scoutFrame(frame.jpeg, this.abort.signal)
    const active = scout.tinVisible && (scout.lidOpen || scout.scooping)

    if (this.phase === 'idle') {
      if (active) {
        if (this.hitStreak === 0) this.firstHitAtMs = frame.atMs
        this.hitStreak++
        if (this.hitStreak >= this.startHits) {
          this.phase = 'recording'
          this.activeStartMs = this.firstHitAtMs
          this.lastActiveMs = frame.atMs
          this.lastScoopActiveMs = frame.atMs
          this.missStreak = 0
        }
      } else {
        this.hitStreak = 0
        this.firstHitAtMs = 0
      }
      return undefined
    }

    // Recording phase: stay active while lid is open (with idle-open guard if user forgot to close lid).
    if (active) {
      this.lastActiveMs = frame.atMs
      if (scout.scooping) this.lastScoopActiveMs = frame.atMs
      this.missStreak = 0
      const sessionElapsed = frame.atMs - this.activeStartMs
      const lidIdleElapsed = frame.atMs - this.lastScoopActiveMs
      if (sessionElapsed >= this.maxSessionMs || (!scout.scooping && lidIdleElapsed >= this.maxIdleLidOpenMs)) {
        return this.finalizeClip(frame.atMs)
      }
      return undefined
    }

    this.missStreak++
    if (this.missStreak >= this.endMisses) {
      return this.finalizeClip(frame.atMs)
    }
    return undefined
  }

  private async finalizeClip(endMs: number): Promise<FormulaEvent | undefined> {
    const activeDuration = Math.max(0, this.lastActiveMs - this.activeStartMs)
    const clipStartMs = Math.max(0, this.activeStartMs - this.preRollMs)
    const clipEndMs = Math.max(this.lastActiveMs + this.postRollMs, endMs)
    const rawClip = this.ring.filter(f => f.atMs >= clipStartMs && f.atMs <= clipEndMs)
    const activeStart = this.activeStartMs
    const activeEnd = this.lastActiveMs

    this.phase = 'idle'
    this.hitStreak = 0
    this.missStreak = 0

    // Reject ultra-short flickers without spending an L2 call (still allow short test streams if minActiveDurationMs=0).
    if (!rawClip.length || activeDuration < this.minActiveDurationMs) return undefined

    const sampled = selectClipFrames(rawClip, activeStart, activeEnd, this.maxClipFrames)
    const baseMs = sampled[0]!.atMs
    const clipInput = sampled.map(f => ({
      offsetSec: Math.max(0, (f.atMs - baseMs) / 1000),
      jpeg: f.jpeg,
    }))

    this.analyses++
    let count = reconcileCountResult(await this.provider.countScoops(clipInput, this.abort.signal))

    // Conditional Pass-2 skeptical auditor: triggered only on ambiguity, low/medium confidence, or mismatch.
    if (count.needsAudit && this.provider.verifyScoops && !this.abort.signal.aborted) {
      this.audits++
      count = reconcileCountResult(await this.provider.verifyScoops(clipInput, count, this.abort.signal))
    }

    if (!count.isFormulaMaking || count.scoopCount <= 0) return undefined

    this.cooldownUntilMs = endMs + this.cooldownMs
    const startedMs = sampled[0]!.atMs
    const endedMs = sampled.at(-1)!.atMs
    const formulaGrams = count.scoopCount * this.gramsPerScoop
    const event: FormulaEvent = {
      eventId: deterministicEventId(this.deviceId, startedMs, endedMs),
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      startedAt: new Date(startedMs).toISOString(),
      endedAt: new Date(endedMs).toISOString(),
      localTime: formatLocalTime(startedMs, this.timeZone),
      durationSec: Math.max(1, Math.round((endedMs - startedMs) / 1000)),
      scoopCount: count.scoopCount,
      gramsPerScoop: this.gramsPerScoop,
      formulaGrams,
      scoops: count.scoops,
      confidence: count.confidence,
      audited: count.audited === true,
      ...(count.brandHint ? { brandHint: count.brandHint } : {}),
      ...(count.uncertaintyNote ? { uncertaintyNote: count.uncertaintyNote } : {}),
      frameCount: sampled.length,
    }
    this.eventsEmitted++
    this.lastEvent = event
    await this.onEvent?.(event)
    return event
  }
}
