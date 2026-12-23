/**
 * Device-authenticated Streamable HTTP MCP bridge and member-confirmed draft store for O5 Harness (CPM Harness).
 *
 * Security invariants:
 * - Every HTTP MCP / custom-tool request must carry a valid paired `pineacam` Bearer token checked via `DeviceRegistry`.
 * - Foreground O5 tools are strictly scoped to staging/cancelling unconfirmed device candidates, reading public status,
 *   and (only when explicitly opted in via `allowHouseholdDevices`) invoking admin-approved tools on `household` appliances.
 * - No member ID, private ticket, report, private device, or cross-tenant record is ever exposed to the camera or accepted
 *   from model arguments.
 * - Turning a staged candidate into a real CoNest personal ticket requires authenticated member confirmation with exact
 *   `draftId` + `revision` match and `control` permission on that device, committed atomically with idempotent receipt.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { KV } from '../../kv.ts'
import { principalCapabilities, type SurfacePrincipal } from '../../ingress/identity.ts'
import type { SurfaceDescriptor } from '../../ingress/surface.ts'
import { personalTrigger } from '../../sources/personal.ts'
import type { Portal } from '../portal.ts'
import { PortalError } from '../portal.ts'
import type { Store } from '../store.ts'
import type { SurfaceIdentityResolver } from '../surface-identity.ts'
import type { LanHttpEndpoint, PortalMemberExtension } from './endpoints.ts'
import type { DeviceRegistry } from './registry.ts'
import type { LanDeviceRecord } from './types.ts'

export type HarnessCandidateCategory = 'restock' | 'prep_note' | 'reminder' | 'task'

export interface HarnessDraftRecord {
  readonly draftId: string
  readonly deviceId: string
  readonly revision: number
  readonly requestId: string
  readonly itemName: string
  readonly itemCode?: string
  readonly note?: string
  readonly category: HarnessCandidateCategory
  readonly updatedAt: string
  readonly expiresAt: number
}

export interface HarnessReceiptRecord {
  readonly requestId: string
  readonly draftId: string
  readonly deviceId: string
  readonly revision: number
  readonly owner: string
  readonly triggerId: string
  readonly itemName: string
  readonly itemCode?: string
  readonly category: HarnessCandidateCategory
  readonly confirmedAt: string
}

export interface HarnessDraftView {
  readonly deviceId: string
  readonly deviceName: string
  readonly draftId: string
  readonly revision: number
  readonly requestId: string
  readonly itemName: string
  readonly itemCode?: string
  readonly note?: string
  readonly category: HarnessCandidateCategory
  readonly updatedAt: string
  readonly expiresAt: number
  readonly previewText: string
}

export interface HarnessMcpEvent {
  readonly event: 'mcp_auth_denied' | 'mcp_initialize' | 'mcp_tools_list' | 'mcp_tool_call' | 'draft_confirmed' | 'draft_dismissed'
  readonly tool?: string
  readonly ok?: boolean
}

export interface HarnessMcpOptions {
  readonly store: Store
  readonly devices: DeviceRegistry
  readonly identity?: Pick<SurfaceIdentityResolver, 'resolveDeviceToken' | 'resolveDeviceRecord'>
  readonly portal?: Pick<Portal, 'submit'>
  readonly now?: () => number
  readonly draftTtlMs?: number
  /** Opt-in: expose read/call tools for admin-approved `household`-scope LAN smart appliances (default false). */
  readonly allowHouseholdDevices?: boolean
  readonly observe?: (event: HarnessMcpEvent) => void
}

const DEFAULT_DRAFT_TTL_MS = 15 * 60_000
const MAX_DRAFTS_PER_DEVICE = 10
const MAX_BODY_BYTES = 32_768
const MAX_SESSIONS = 64
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05'])
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const CONTROL_AND_BIDI = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g

function sanitizeText(raw: string, maxChars: number): string {
  const singleLine = raw.replace(CONTROL_AND_BIDI, ' ').replace(/\s+/g, ' ').trim()
  return [...singleLine].slice(0, maxChars).join('')
}

const stageCandidateInput = z.object({
  item_name: z.string().transform(v => sanitizeText(v, 60)).pipe(z.string().min(1).max(60)),
  item_code: z.string().optional().transform(v => {
    if (v === undefined) return undefined
    const cleaned = sanitizeText(v, 16)
    return cleaned === '' ? undefined : cleaned
  }).pipe(z.string().regex(/^[0-9]{4}$/, 'item_code 必须是 4 位数字或留空').optional()),
  note: z.string().optional().transform(v => {
    if (v === undefined) return undefined
    const cleaned = sanitizeText(v, 120)
    return cleaned === '' ? undefined : cleaned
  }),
  category: z.enum(['restock', 'prep_note', 'reminder', 'task']).optional().default('restock'),
  mode: z.enum(['replace', 'append']).optional().default('replace'),
}).strict()

const cancelCandidateInput = z.object({
  scope: z.enum(['latest', 'all']).optional().default('latest'),
  draft_id: z.string().uuid().optional(),
  reason: z.string().optional().transform(v => v ? sanitizeText(v, 60) : undefined),
}).strict()

const statusInput = z.object({}).strict()

const householdCallInput = z.object({
  device_id: z.string().trim().min(1).max(80),
  tool: z.string().trim().min(1).max(64),
  arguments: z.record(z.string(), z.unknown()).optional().default({}),
}).strict()

const confirmInput = z.object({
  draftId: z.string().uuid(),
  revision: z.number().int().positive(),
}).strict()

const dismissInput = z.object({
  draftId: z.string().uuid().optional(),
  revision: z.number().int().positive().optional(),
}).strict()

const CORE_HARNESS_MCP_TOOLS = [
  {
    name: 'stage_candidate',
    description: '暂存一条待本人确认的补货、备餐、提醒或待办任务候选条目。只保存到待确认区，不会直接建单、下单或修改个人数据；默认 mode="replace" 覆盖最新一条（用于换物/更正），传 mode="append" 可追加多条（最多 10 条）。',
    inputSchema: {
      type: 'object',
      properties: {
        item_name: {
          type: 'string',
          description: '物品完整品名、提醒事项或任务标题（1-60 字）',
          maxLength: 60,
        },
        item_code: {
          type: 'string',
          description: '可选的四位数字包装编号（看不清时省略，严禁猜测）',
          maxLength: 4,
        },
        note: {
          type: 'string',
          description: '可选的简短公开备注或任务细节（不超过 120 字，不含个人隐私）',
          maxLength: 120,
        },
        category: {
          type: 'string',
          enum: ['restock', 'prep_note', 'reminder', 'task'],
          description: '候选类型：restock（补货清单，默认）、prep_note（备餐记录）、reminder（个人提醒）、task（交由 CoNest 后台处理的任务）',
        },
        mode: {
          type: 'string',
          enum: ['replace', 'append'],
          description: 'replace（默认，更正/替换最近一条候选）或 append（保留已有候选并追加新条目）',
        },
      },
      required: ['item_name'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
  },
  {
    name: 'cancel_candidate',
    description: '撤销当前设备上尚未确认的候选条目。默认撤销最近一条；传 scope="all" 可清空本设备全部待确认候选。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['latest', 'all'],
          description: 'latest（默认，撤销最新一条）或 all（清空全部未确认候选）',
        },
        draft_id: {
          type: 'string',
          description: '可选：按 draft_id 精确撤销某一条候选',
        },
        reason: {
          type: 'string',
          description: '可选的简短撤销原因',
          maxLength: 60,
        },
      },
    },
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
  },
  {
    name: 'session_status',
    description: '查询 CoNest 局域网连接状态与本设备当前的公开待确认候选列表（不返回任何成员隐私或历史工单）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
  },
] as const

const HOUSEHOLD_MCP_TOOLS = [
  {
    name: 'household_device_list',
    description: '列出 CoNest 管理员已批准的家庭公共局域网智能设备及其可用工具（不包含任何成员私密设备）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
  },
  {
    name: 'household_device_call',
    description: '调用 CoNest 管理员已批准的家庭公共智能设备工具。调用前请先用 household_device_list 查看设备 ID 和参数结构。',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'household_device_list 返回的设备 ID', maxLength: 80 },
        tool: { type: 'string', description: '已批准的设备工具名', maxLength: 64 },
        arguments: { type: 'object', description: '符合该工具参数定义的对象' },
      },
      required: ['device_id', 'tool'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
  },
] as const

export const HARNESS_TOOL_NAMES = CORE_HARNESS_MCP_TOOLS.map(tool => tool.name)
export const HARNESS_HOUSEHOLD_TOOL_NAMES = HOUSEHOLD_MCP_TOOLS.map(tool => tool.name)

const CATEGORY_LABELS: Record<HarnessCandidateCategory, string> = {
  restock: '补货清单',
  prep_note: '备餐记录',
  reminder: '个人提醒',
  task: '个人任务',
}

/** Build canonical personal-task text from a confirmed candidate draft. */
export function formatHarnessTaskText(draft: Pick<HarnessDraftRecord, 'itemName' | 'itemCode' | 'note' | 'category'>): string {
  const codePart = draft.itemCode ? `，编号 ${draft.itemCode}` : ''
  const notePart = draft.note ? `，备注：${draft.note}` : ''
  if (draft.category === 'restock') {
    return `整理个人补货清单，仅记录以下商品，不采购或外发。品名 ${draft.itemName}${codePart}${notePart}`
  }
  if (draft.category === 'prep_note') {
    return `整理个人备餐记录，仅记录以下事项，不执行外部操作。内容 ${draft.itemName}${codePart}${notePart}`
  }
  if (draft.category === 'reminder') {
    return `整理个人提醒事项，仅记录以下条目，不执行外部操作。事项 ${draft.itemName}${codePart}${notePart}`
  }
  return `处理个人任务：${draft.itemName}${codePart}${notePart}`
}

/** Default concise foreground instructions for O5 Harness paired with CoNest. */
export const HARNESS_FOREGROUND_PROMPT =
  '你是连接在 CoNest 家庭助手上的松果CAM 实时语音视觉前台。' +
  '回答简洁自然，默认用中文，通常一两句。' +
  '用户拿物品给你看或要求记录补货清单、备餐事项、提醒或交办 CoNest 任务时，调用 mcp_conest_stage_candidate 暂存候选，并明确告知“已暂存待确认，请到 CoNest 个人空间确认”；' +
  '严禁宣称已经建单、已经保存为正式任务或已经下单。' +
  '用户更换或更正刚才那条内容时，用 mode="replace" 覆盖；用户明确说“再加一条/另外记一条”时，用 mode="append" 追加。' +
  '用户说算了或撤销时，调用 mcp_conest_cancel_candidate；查询当前暂存列表时调用 mcp_conest_session_status。' +
  '看不清包装文字或四位编号时请用户靠近，严禁猜测。不要给出医疗、用药、喂养配比或安全结论，不编造成员个人数据。'

/** Merge CoNest's Streamable HTTP MCP server entry into an O5 Harness config template without altering audio/AEC defaults. */
export function buildO5HarnessConfig(
  baseConfig: Record<string, unknown>,
  options: {
    endpoint: string
    bearerToken: string
    apiKey?: string
    mode?: 'omni' | 'audio'
    taskPrompt?: string
    outputVolume?: number
    includeHouseholdTools?: boolean
  },
): Record<string, unknown> {
  const cloned = structuredClone(baseConfig)
  const foreground = (cloned.foreground && typeof cloned.foreground === 'object'
    ? cloned.foreground : (cloned.foreground = {})) as Record<string, unknown>
  if (options.apiKey !== undefined) foreground.apiKey = options.apiKey
  if (options.mode) foreground.mode = options.mode
  foreground.protocolVersion = '5'
  foreground.omniMode = 'video'
  foreground.taskPrompt = options.taskPrompt ?? HARNESS_FOREGROUND_PROMPT

  if (options.outputVolume !== undefined) {
    const audio = (cloned.audio && typeof cloned.audio === 'object'
      ? cloned.audio : (cloned.audio = {})) as Record<string, unknown>
    audio.outputVolume = Math.max(0, Math.min(100, Math.round(options.outputVolume)))
  }

  // Keep foreground cross-session memory off by default on shared household devices.
  const memory = (cloned.foregroundMemory && typeof cloned.foregroundMemory === 'object'
    ? cloned.foregroundMemory : (cloned.foregroundMemory = {})) as Record<string, unknown>
  memory.enabled = false

  const tools = (cloned.tools && typeof cloned.tools === 'object'
    ? cloned.tools : (cloned.tools = {})) as Record<string, unknown>
  const custom = (tools.custom && typeof tools.custom === 'object'
    ? tools.custom : (tools.custom = {})) as Record<string, unknown>
  const existingMcp = Array.isArray(custom.mcp) ? custom.mcp : []
  const filteredMcp = existingMcp.filter(entry =>
    !(entry && typeof entry === 'object' && (entry as Record<string, unknown>).name === 'conest'))
  const toolList = options.includeHouseholdTools
    ? [...HARNESS_TOOL_NAMES, ...HARNESS_HOUSEHOLD_TOOL_NAMES]
    : [...HARNESS_TOOL_NAMES]
  filteredMcp.push({
    name: 'conest',
    endpoint: options.endpoint,
    headers: { Authorization: `Bearer ${options.bearerToken}` },
    tools: toolList,
    foreground: true,
    background: false,
    timeoutSeconds: 10,
    maxResultChars: 1200,
  })
  custom.mcp = filteredMcp
  if (!Array.isArray(custom.http)) custom.http = []
  return cloned
}

function extractBearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header === 'string' && /^Bearer\s+\S+$/i.test(header.trim())) {
    return header.trim().replace(/^Bearer\s+/i, '').trim()
  }
  return undefined
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; status: number; code: number; message: string }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > MAX_BODY_BYTES) {
      return { ok: false, status: 413, code: -32600, message: 'Request payload too large' }
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return { ok: false, status: 400, code: -32700, message: 'Empty JSON body' }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false, status: 400, code: -32700, message: 'Parse error' }
  }
}

interface SessionEntry {
  readonly deviceId: string
  readonly protocolVersion: string
  lastSeen: number
}

/** Device-authenticated Streamable HTTP MCP server and member-confirmed draft bridge for O5 Harness. */
export class HarnessMcpBridge {
  readonly descriptor: SurfaceDescriptor = {
    id: 'voice-o5-harness',
    source: 'pineacam',
    modality: 'voice',
    fastReplyEngine: 'full_duplex_voice',
    fallbackPolicy: 'fallback_public',
    supportsGroupOrPublic: true,
    defaultResultDelivery: 'durable_personal_space',
    label: { zh: '松果 CAM 全双工 O5 语音', en: 'PineaCAM O5 full-duplex voice' },
  }
  private readonly store: Store
  private readonly devices: DeviceRegistry
  private readonly identity?: Pick<SurfaceIdentityResolver, 'resolveDeviceToken' | 'resolveDeviceRecord'>
  private readonly portal?: Pick<Portal, 'submit'>
  private readonly now: () => number
  private readonly draftTtlMs: number
  private readonly allowHouseholdDevices: boolean
  private readonly observe?: (event: HarnessMcpEvent) => void
  private readonly sessions = new Map<string, SessionEntry>()

  constructor(options: HarnessMcpOptions) {
    this.store = options.store
    this.devices = options.devices
    this.identity = options.identity
    this.portal = options.portal
    this.now = options.now ?? Date.now
    this.draftTtlMs = options.draftTtlMs ?? DEFAULT_DRAFT_TTL_MS
    this.allowHouseholdDevices = options.allowHouseholdDevices === true
    this.observe = options.observe
  }

  private listedTools() {
    return this.allowHouseholdDevices
      ? [...CORE_HARNESS_MCP_TOOLS, ...HOUSEHOLD_MCP_TOOLS]
      : [...CORE_HARNESS_MCP_TOOLS]
  }

  private resolvePrincipal(device: LanDeviceRecord): SurfacePrincipal {
    if (this.identity) {
      return this.identity.resolveDeviceRecord(device, {
        requiredSurface: 'pineacam',
        allowPublicFallback: true,
        source: 'pineacam',
      })
    }
    if (device.status !== 'active') return { kind: 'denied', reason: 'device_revoked', source: 'pineacam' }
    if (!device.surfaces.includes('pineacam')) return { kind: 'denied', reason: 'wrong_surface', source: 'pineacam' }
    if (device.access.scope === 'private') {
      return {
        kind: 'member',
        memberId: device.access.ownerMemberId,
        verification: 'device_owner',
        source: 'pineacam',
        accountRef: device.id,
      }
    }
    return {
      kind: 'public',
      spaceId: device.id,
      scope: device.access.scope,
      verification: 'public_fallback',
      source: 'pineacam',
    }
  }

  private authenticate(req: IncomingMessage): { ok: true; device: LanDeviceRecord; principal: SurfacePrincipal } | { ok: false; status: number } {
    const token = extractBearer(req)
    if (!token) {
      this.observe?.({ event: 'mcp_auth_denied', ok: false })
      return { ok: false, status: 401 }
    }
    if (this.identity) {
      const resolved = this.identity.resolveDeviceToken(token, {
        requiredSurface: 'pineacam',
        allowPublicFallback: true,
        source: 'pineacam',
      })
      if (!resolved.device || resolved.principal.kind === 'denied') {
        this.observe?.({ event: 'mcp_auth_denied', ok: false })
        const status = resolved.principal.kind === 'denied' && resolved.principal.reason === 'wrong_surface' ? 403 : 401
        return { ok: false, status }
      }
      return { ok: true, device: resolved.device, principal: resolved.principal }
    }
    const device = this.devices.authenticateInboundToken(token)
    if (!device) {
      this.observe?.({ event: 'mcp_auth_denied', ok: false })
      return { ok: false, status: 401 }
    }
    const principal = this.resolvePrincipal(device)
    if (principal.kind === 'denied') {
      this.observe?.({ event: 'mcp_auth_denied', ok: false })
      return { ok: false, status: principal.reason === 'wrong_surface' ? 403 : 401 }
    }
    return { ok: true, device, principal }
  }

  private activeDrafts(deviceId: string): HarnessDraftRecord[] {
    const stored = this.store.get(KV.harness.drafts(deviceId))
    if (!stored || !stored.length) return []
    const nowMs = this.now()
    const fresh = stored.filter(item => item.expiresAt > nowMs)
    if (fresh.length !== stored.length) {
      if (fresh.length) this.store.set(KV.harness.drafts(deviceId), fresh)
      else this.store.delete(KV.harness.drafts(deviceId))
    }
    return fresh
  }

  private allocateSession(deviceId: string, protocolVersion: string): string {
    if (this.sessions.size >= MAX_SESSIONS) {
      let oldestKey: string | undefined
      let oldestTime = Infinity
      for (const [key, entry] of this.sessions) {
        if (entry.lastSeen < oldestTime) { oldestTime = entry.lastSeen; oldestKey = key }
      }
      if (oldestKey) this.sessions.delete(oldestKey)
    }
    const id = 'hmcp_' + randomBytes(16).toString('hex')
    this.sessions.set(id, { deviceId, protocolVersion, lastSeen: this.now() })
    return id
  }

  /** Execute one whitelisted O5 Harness tool for an already-authenticated `pineacam` device. */
  async invokeTool(
    device: LanDeviceRecord,
    name: string,
    rawArgs: unknown,
    signal?: AbortSignal,
    resolvedPrincipal?: SurfacePrincipal,
  ): Promise<{
    isError: boolean
    text: string
    structured: Record<string, unknown>
  }> {
    const principal = resolvedPrincipal ?? this.resolvePrincipal(device)
    const capabilities = principalCapabilities(principal, {
      publicEscalation: 'staged_confirmation',
      requirePhysicalConfirmation: true,
    })
    const identityScope = principal.kind === 'member' ? 'private_member' : 'public_shared'
    const argsObj = rawArgs === undefined || rawArgs === null ? {} : rawArgs
    if (name === 'stage_candidate') {
      const parsed = stageCandidateInput.safeParse(argsObj)
      if (!parsed.success) {
        this.observe?.({ event: 'mcp_tool_call', tool: name, ok: false })
        return {
          isError: true,
          text: '候选参数无效：请提供 1-60 字的品名或事项，编号须为 4 位数字或省略。',
          structured: { ok: false, error: 'invalid_arguments' },
        }
      }
      const data = parsed.data
      const outcome = this.store.atomic(() => {
        const current = this.activeDrafts(device.id)
        const revision = (this.store.get(KV.harness.revision(device.id)) ?? 0) + 1
        const nowMs = this.now()
        const next: HarnessDraftRecord = {
          draftId: randomUUID(),
          deviceId: device.id,
          revision,
          requestId: randomUUID(),
          itemName: data.item_name,
          ...(data.item_code ? { itemCode: data.item_code } : {}),
          ...(data.note ? { note: data.note } : {}),
          category: data.category,
          updatedAt: new Date(nowMs).toISOString(),
          expiresAt: nowMs + this.draftTtlMs,
        }
        let updated: HarnessDraftRecord[]
        if (data.mode === 'append') {
          updated = [...current, next].slice(-MAX_DRAFTS_PER_DEVICE)
        } else {
          updated = current.length ? [...current.slice(0, -1), next] : [next]
        }
        this.store.set(KV.harness.revision(device.id), revision)
        this.store.set(KV.harness.drafts(device.id), updated)
        return { draft: next, count: updated.length }
      })
      this.observe?.({ event: 'mcp_tool_call', tool: name, ok: true })
      const { draft, count } = outcome
      const codeLabel = draft.itemCode ? `（编号 ${draft.itemCode}）` : ''
      const catLabel = CATEGORY_LABELS[draft.category]
      const totalSuffix = count > 1 ? `，当前共有 ${count} 条待确认候选` : ''
      const text = `已暂存${catLabel}候选第 ${draft.revision} 版：${draft.itemName}${codeLabel}${totalSuffix}。尚未写入正式任务，请在 CoNest 个人空间确认。`
      return {
        isError: false,
        text,
        structured: {
          ok: true,
          status: 'pending_confirmation',
          draftId: draft.draftId,
          revision: draft.revision,
          category: draft.category,
          itemName: draft.itemName,
          ...(draft.itemCode ? { itemCode: draft.itemCode } : {}),
          pendingCount: count,
          expiresInSeconds: Math.max(0, Math.round((draft.expiresAt - this.now()) / 1000)),
        },
      }
    }

    if (name === 'cancel_candidate') {
      const parsed = cancelCandidateInput.safeParse(argsObj)
      if (!parsed.success) {
        this.observe?.({ event: 'mcp_tool_call', tool: name, ok: false })
        return {
          isError: true,
          text: '撤销参数格式有误。',
          structured: { ok: false, error: 'invalid_arguments' },
        }
      }
      const { scope, draft_id } = parsed.data
      const result = this.store.atomic(() => {
        const current = this.activeDrafts(device.id)
        if (!current.length) return { removed: 0, remaining: 0 }
        let next: HarnessDraftRecord[]
        if (draft_id) {
          next = current.filter(item => item.draftId !== draft_id)
        } else if (scope === 'all') {
          next = []
        } else {
          next = current.slice(0, -1)
        }
        const removed = current.length - next.length
        if (removed > 0) {
          const revision = (this.store.get(KV.harness.revision(device.id)) ?? 0) + 1
          this.store.set(KV.harness.revision(device.id), revision)
          if (next.length) this.store.set(KV.harness.drafts(device.id), next)
          else this.store.delete(KV.harness.drafts(device.id))
        }
        return { removed, remaining: next.length }
      })
      this.observe?.({ event: 'mcp_tool_call', tool: name, ok: true })
      const text = result.removed === 0
        ? '当前没有可撤销的待确认候选条目。'
        : result.remaining === 0
          ? `已撤销 ${result.removed} 条未确认候选，当前待确认列表已清空。`
          : `已撤销 ${result.removed} 条未确认候选，还剩 ${result.remaining} 条待确认。`
      return {
        isError: false,
        text,
        structured: { ok: true, cancelled: result.removed > 0, removedCount: result.removed, remainingCount: result.remaining },
      }
    }

    if (name === 'session_status') {
      const parsed = statusInput.safeParse(argsObj)
      if (!parsed.success) {
        this.observe?.({ event: 'mcp_tool_call', tool: name, ok: false })
        return {
          isError: true,
          text: '查询状态无需额外参数。',
          structured: { ok: false, error: 'invalid_arguments' },
        }
      }
      const drafts = this.activeDrafts(device.id)
      this.observe?.({ event: 'mcp_tool_call', tool: name, ok: true })
      if (!drafts.length) {
        return {
          isError: false,
          text: `CoNest 已连接（设备：${device.displayName}），当前没有待确认的候选条目。`,
          structured: {
            ok: true,
            connected: true,
            deviceName: device.displayName,
            identityScope,
            escalationMode: capabilities.escalationMode,
            hasPendingCandidate: false,
            pendingCount: 0,
            items: [],
          },
        }
      }
      const nowMs = this.now()
      const items = drafts.map(d => ({
        draftId: d.draftId,
        revision: d.revision,
        category: d.category,
        itemName: d.itemName,
        ...(d.itemCode ? { itemCode: d.itemCode } : {}),
        expiresInSeconds: Math.max(0, Math.round((d.expiresAt - nowMs) / 1000)),
      }))
      const summary = drafts.map(d => {
        const codeLabel = d.itemCode ? `(${d.itemCode})` : ''
        return `${CATEGORY_LABELS[d.category]}：${d.itemName}${codeLabel}`
      }).join('；')
      const latest = items.at(-1)!
      return {
        isError: false,
        text: `CoNest 已连接，当前共有 ${drafts.length} 条待确认候选：${summary}。请在 CoNest 个人空间确认。`,
        structured: {
          ok: true,
          connected: true,
          deviceName: device.displayName,
          identityScope,
          escalationMode: capabilities.escalationMode,
          hasPendingCandidate: true,
          pendingCount: drafts.length,
          pending: latest,
          items,
        },
      }
    }

    if (this.allowHouseholdDevices && name === 'household_device_list') {
      const parsed = statusInput.safeParse(argsObj)
      if (!parsed.success) {
        this.observe?.({ event: 'mcp_tool_call', tool: name, ok: false })
        return { isError: true, text: '查询家庭设备无需额外参数。', structured: { ok: false, error: 'invalid_arguments' } }
      }
      const list = this.devices.callableHouseholdTools()
      this.observe?.({ event: 'mcp_tool_call', tool: name, ok: true })
      const text = list.length
        ? `当前有 ${list.length} 台家庭公共智能设备可用：` + list.map(d => `${d.displayName}（${d.tools.map(t => t.name).join('、')}）`).join('；')
        : '当前没有已批准的家庭公共局域网智能设备。'
      return {
        isError: false,
        text,
        structured: { ok: true, devices: list },
      }
    }

    if (this.allowHouseholdDevices && name === 'household_device_call') {
      const parsed = householdCallInput.safeParse(argsObj)
      if (!parsed.success) {
        this.observe?.({ event: 'mcp_tool_call', tool: name, ok: false })
        return { isError: true, text: '调用家庭设备参数无效。', structured: { ok: false, error: 'invalid_arguments' } }
      }
      try {
        const res = await this.devices.callHouseholdTool(parsed.data.device_id, parsed.data.tool, parsed.data.arguments, signal)
        this.observe?.({ event: 'mcp_tool_call', tool: name, ok: true })
        return {
          isError: false,
          text: `已调用家庭设备 ${res.displayName} 的 ${res.tool}。`,
          structured: { ok: true, ...res },
        }
      } catch (error) {
        this.observe?.({ event: 'mcp_tool_call', tool: name, ok: false })
        return {
          isError: true,
          text: `调用家庭设备失败：${sanitizeText(error instanceof Error ? error.message : String(error), 120)}`,
          structured: { ok: false, error: 'household_device_call_failed' },
        }
      }
    }

    this.observe?.({ event: 'mcp_tool_call', tool: name, ok: false })
    return {
      isError: true,
      text: `不支持的工具：${sanitizeText(name, 48)}`,
      structured: { ok: false, error: 'unknown_tool' },
    }
  }

  /** Handle Streamable HTTP MCP requests (`POST` / `DELETE /lan/mcp`). */
  async handleMcpHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = this.authenticate(req)
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.status === 401 ? 'Unauthorized' : 'Forbidden' })
      return
    }
    const { device, principal } = auth

    if (req.method === 'DELETE') {
      const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : ''
      if (sid && this.sessions.get(sid)?.deviceId === device.id) this.sessions.delete(sid)
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE', 'cache-control': 'no-store' })
      res.end()
      return
    }

    const bodyResult = await readJsonBody(req)
    if (!bodyResult.ok) {
      sendJson(res, bodyResult.status, { jsonrpc: '2.0', id: null, error: { code: bodyResult.code, message: bodyResult.message } })
      return
    }
    const raw = bodyResult.value
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } })
      return
    }
    const msg = raw as Record<string, unknown>
    const method = typeof msg.method === 'string' ? msg.method : ''
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined
    const id = hasId ? (msg.id as string | number | null) : undefined

    if (msg.jsonrpc !== '2.0' || !method) {
      sendJson(res, 400, { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 envelope' } })
      return
    }

    const reqSid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : ''
    if (reqSid) {
      const existing = this.sessions.get(reqSid)
      if (existing && existing.deviceId !== device.id) {
        sendJson(res, 403, { jsonrpc: '2.0', id: id ?? null, error: { code: -32001, message: 'Session belongs to another device' } })
        return
      }
      if (existing) existing.lastSeen = this.now()
    }

    if (!hasId) {
      res.writeHead(202, { 'cache-control': 'no-store' })
      res.end()
      return
    }

    if (method === 'initialize') {
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION
      const sessionId = this.allocateSession(device.id, protocolVersion)
      this.observe?.({ event: 'mcp_initialize', ok: true })
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'CoNest-Harness-Bridge', version: '0.2.0' },
        },
      }, { 'mcp-session-id': sessionId, 'mcp-protocol-version': protocolVersion })
      return
    }

    if (method === 'ping') {
      sendJson(res, 200, { jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'tools/list') {
      this.observe?.({ event: 'mcp_tools_list', ok: true })
      sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: this.listedTools() } })
      return
    }

    if (method === 'tools/call') {
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>
      const toolName = typeof params.name === 'string' ? params.name.trim() : ''
      if (!toolName) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } })
        return
      }
      const outcome = await this.invokeTool(device, toolName, params.arguments, undefined, principal)
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: outcome.text }],
          structuredContent: outcome.structured,
          isError: outcome.isError,
        },
      })
      return
    }

    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${sanitizeText(method, 64)}` },
    })
  }

  /** Handle direct JSON HTTP tool invocation (`POST /lan/tools/<toolName>`) for O5 Harness `tools.custom.http`. */
  async handleDirectToolHttp(req: IncomingMessage, res: ServerResponse, toolName: string): Promise<void> {
    const auth = this.authenticate(req)
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.status === 401 ? 'Unauthorized' : 'Forbidden' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
      res.end()
      return
    }
    const bodyResult = await readJsonBody(req)
    if (!bodyResult.ok) {
      sendJson(res, bodyResult.status, { ok: false, error: bodyResult.message })
      return
    }
    const outcome = await this.invokeTool(auth.device, toolName, bodyResult.value, undefined, auth.principal)
    sendJson(res, outcome.isError ? 400 : 200, {
      ...outcome.structured,
      message: outcome.text,
    })
  }

  private authorizedDevice(memberId: string, deviceId: string): LanDeviceRecord | undefined {
    const record = this.store.get(KV.devices.record(deviceId))
    if (!record || !record.surfaces.includes('pineacam')) return undefined
    if (this.devices.memberPermission(memberId, record) !== 'control') return undefined
    return record
  }

  private toDraftView(device: LanDeviceRecord, draft: HarnessDraftRecord): HarnessDraftView {
    return {
      deviceId: device.id,
      deviceName: device.displayName,
      draftId: draft.draftId,
      revision: draft.revision,
      requestId: draft.requestId,
      itemName: draft.itemName,
      ...(draft.itemCode ? { itemCode: draft.itemCode } : {}),
      ...(draft.note ? { note: draft.note } : {}),
      category: draft.category,
      updatedAt: draft.updatedAt,
      expiresAt: draft.expiresAt,
      previewText: formatHarnessTaskText(draft),
    }
  }

  /** List active unconfirmed drafts across all `pineacam` devices (for standalone loopback review console only). */
  listAllDrafts(): HarnessDraftView[] {
    const out: HarnessDraftView[] = []
    for (const key of this.store.keys(KV.devices.record)) {
      const device = this.store.get(key)
      if (!device || device.status !== 'active' || !device.surfaces.includes('pineacam')) continue
      for (const draft of this.activeDrafts(device.id)) out.push(this.toDraftView(device, draft))
    }
    return out.sort((a, b) => b.revision - a.revision)
  }

  /** List active unconfirmed drafts from `pineacam` devices the authenticated member is allowed to control. */
  listDraftsForMember(memberId: string): HarnessDraftView[] {
    const out: HarnessDraftView[] = []
    for (const key of this.store.keys(KV.devices.record)) {
      const device = this.store.get(key)
      if (!device || !device.surfaces.includes('pineacam')) continue
      if (this.devices.memberPermission(memberId, device) !== 'control') continue
      for (const draft of this.activeDrafts(device.id)) out.push(this.toDraftView(device, draft))
    }
    return out.sort((a, b) => b.revision - a.revision)
  }

  /** Remove an unconfirmed draft directly on the local loopback review console (no Portal ticket submission). */
  dismissDraftAsOperator(deviceId: string, rawInput: unknown): boolean {
    const parsed = dismissInput.safeParse(rawInput ?? {})
    if (!parsed.success) return false
    const { draftId, revision } = parsed.data
    const dismissed = this.store.atomic(() => {
      const current = this.activeDrafts(deviceId)
      if (!current.length) return false
      let next: HarnessDraftRecord[]
      if (draftId) {
        const match = current.find(d => d.draftId === draftId && (revision === undefined || d.revision === revision))
        if (!match) return false
        next = current.filter(d => d.draftId !== draftId)
      } else if (revision !== undefined) {
        const match = current.find(d => d.revision === revision)
        if (!match) return false
        next = current.filter(d => d.revision !== revision)
      } else {
        next = current.slice(0, -1)
      }
      const nextRevision = (this.store.get(KV.harness.revision(deviceId)) ?? 0) + 1
      this.store.set(KV.harness.revision(deviceId), nextRevision)
      if (next.length) this.store.set(KV.harness.drafts(deviceId), next)
      else this.store.delete(KV.harness.drafts(deviceId))
      return true
    })
    if (dismissed) this.observe?.({ event: 'draft_dismissed', ok: true })
    return dismissed
  }

  /** Dismiss an unconfirmed candidate on a device controlled by the authenticated member. */
  dismissDraft(memberId: string, deviceId: string, rawInput?: { draftId?: string; revision?: number } | number): boolean {
    if (!this.authorizedDevice(memberId, deviceId)) return false
    const payload = typeof rawInput === 'number' ? { revision: rawInput } : (rawInput ?? {})
    return this.dismissDraftAsOperator(deviceId, payload)
  }

  /**
   * Atomically confirm the exact displayed draft revision into the authenticated member's personal queue.
   * Idempotent by `draftId` + `revision` + `owner`: retries return the same receipt without creating a second ticket.
   */
  confirmDraft(memberId: string, deviceId: string, rawInput: unknown): HarnessReceiptRecord | undefined {
    const parsed = confirmInput.safeParse(rawInput)
    if (!parsed.success || !this.portal) return undefined
    if (!this.authorizedDevice(memberId, deviceId)) return undefined
    const { draftId, revision } = parsed.data
    const receipt = this.store.atomic(() => {
      const receiptKey = KV.harness.receipt(draftId)
      const existing = this.store.get(receiptKey)
      if (existing) {
        return existing.owner === memberId && existing.deviceId === deviceId && existing.revision === revision
          ? existing : undefined
      }
      const current = this.activeDrafts(deviceId)
      const draft = current.find(d => d.draftId === draftId && d.revision === revision)
      if (!draft) return undefined
      const reqId = 'harness:' + draft.requestId
      const text = formatHarnessTaskText(draft)
      const triggerId = personalTrigger(memberId, reqId, text).id
      if (this.store.triggers.get(triggerId)) return undefined
      this.portal!.submit(memberId, reqId, text)
      const stored = this.store.triggers.get(triggerId)
      if (!stored || stored.text !== text || stored.actor.id !== memberId) {
        throw new Error('Harness candidate intake failed')
      }
      const committed: HarnessReceiptRecord = {
        requestId: draft.requestId,
        draftId: draft.draftId,
        deviceId: draft.deviceId,
        revision: draft.revision,
        owner: memberId,
        triggerId,
        itemName: draft.itemName,
        ...(draft.itemCode ? { itemCode: draft.itemCode } : {}),
        category: draft.category,
        confirmedAt: new Date(this.now()).toISOString(),
      }
      const remaining = current.filter(d => d.draftId !== draftId)
      this.store.set(receiptKey, committed)
      this.store.set(KV.harness.revision(deviceId), Math.max(revision, this.store.get(KV.harness.revision(deviceId)) ?? 0) + 1)
      if (remaining.length) this.store.set(KV.harness.drafts(deviceId), remaining)
      else this.store.delete(KV.harness.drafts(deviceId))
      return committed
    })
    if (receipt) this.observe?.({ event: 'draft_confirmed', ok: true })
    return receipt
  }

  /** Expose `/lan/mcp` and `/lan/tools/*` as a decoupled `LanHttpEndpoint`. */
  lanEndpoint(): LanHttpEndpoint {
    return {
      name: 'harness-mcp',
      info: () => ({ mcpPath: '/lan/mcp' }),
      handle: async (req, res, url) => {
        if (url.pathname === '/lan/mcp') {
          await this.handleMcpHttp(req, res)
          return true
        }
        if (url.pathname.startsWith('/lan/tools/')) {
          const toolName = url.pathname.slice('/lan/tools/'.length)
          if (/^[A-Za-z0-9._-]{1,64}$/.test(toolName)) {
            await this.handleDirectToolHttp(req, res, toolName)
            return true
          }
        }
        return false
      },
    }
  }

  /** Expose `/t/<memberId>/api/harness/*` as a decoupled `PortalMemberExtension`. */
  portalExtension(): PortalMemberExtension {
    const safeId = /^[A-Za-z0-9_-]{1,80}$/
    const idFrom = (value: string | undefined) => {
      if (!value || !safeId.test(value)) throw new PortalError(404, '页面不存在')
      return value
    }
    return {
      name: 'harness-drafts',
      reservedTaskPrefixes: ['harness:'],
      handle: async ({ memberId, method, action, parts, readJson, sendJson }) => {
        if (action !== 'harness') return false
        if (parts.length === 5 && parts[4] === 'drafts' && method === 'GET') {
          sendJson(200, { drafts: this.listDraftsForMember(memberId) })
          return true
        }
        if (parts.length === 7 && parts[4] === 'drafts' && parts[6] === 'confirm' && method === 'POST') {
          const deviceId = idFrom(parts[5])
          const receipt = this.confirmDraft(memberId, deviceId, await readJson())
          if (!receipt) throw new PortalError(409, '候选草稿不存在、已更新、已过期或无权确认')
          sendJson(200, { receipt })
          return true
        }
        if (parts.length === 7 && parts[4] === 'drafts' && parts[6] === 'dismiss' && method === 'POST') {
          const deviceId = idFrom(parts[5])
          const input = z.object({ draftId: z.string().uuid().optional(), revision: z.number().int().positive().optional() }).strict().parse(await readJson())
          if (!this.dismissDraft(memberId, deviceId, input)) {
            throw new PortalError(409, '候选草稿不存在、已更新或无权操作')
          }
          sendJson(200, { ok: true })
          return true
        }
        return false
      },
    }
  }
}
