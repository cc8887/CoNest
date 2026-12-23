/**
 * Shared contracts and host-side sanitization for LAN devices, access policies, and MCP tool snapshots.
 * Completely independent of voice transport: devices may act as UI/voice surfaces, AI-callable MCP tools, or both.
 */
import { z } from 'zod'

export type DeviceSurface = 'voice' | 'vision' | 'pineacam'

export interface DeviceMcpTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: {
    readonly type: 'object'
    readonly properties?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
    readonly required?: readonly string[]
  }
  /** When true, members with read-only permission on a shared/household device may invoke this tool. */
  readonly readOnly?: boolean
}

export type DeviceAccessPolicy =
  | { readonly scope: 'private'; readonly ownerMemberId: string }
  | {
    readonly scope: 'household'
    /** Defaults to true (all active household members may control). When false, only `controllers` may invoke write tools. */
    readonly allowControlForAll?: boolean
    readonly controllers?: readonly string[]
    readonly readers?: readonly string[]
  }
  | {
    readonly scope: 'shared'
    readonly readers: readonly string[]
    readonly controllers: readonly string[]
  }

export interface LanDeviceRecord {
  readonly id: string
  readonly displayName: string
  readonly kind: 'inbound-ws' | 'outbound-http-mcp'
  readonly status: 'active' | 'disabled'
  readonly surfaces: readonly DeviceSurface[]
  readonly access: DeviceAccessPolicy
  /** SHA-256 hex digest of the inbound bearer token; raw tokens are never stored. */
  readonly tokenDigest?: string
  /** Member credential epoch captured at pairing time for `private` devices; epoch bumps revoke device tokens immediately. */
  readonly ownerEpoch?: number
  readonly outbound?: {
    readonly url: string
    /** Optional mDNS peer key (`fqdn`) used to track DHCP IP/port updates automatically. */
    readonly mdnsKey?: string
    /** Optional bearer credential for an outbound LAN MCP server (never returned to browser views or model prompts). */
    readonly bearerToken?: string
  }
  /** Host-pinned MCP tool schemas approved for exposure to authorized member sessions. */
  readonly approvedTools: readonly DeviceMcpTool[]
  /** Unapproved tool changes reported by a reconnecting device, held until confirmed by the owner or administrator. */
  readonly pendingTools?: readonly DeviceMcpTool[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastSeenAt?: string
}

/** Safe credential-free device view returned to personal-space and management web UIs. */
export interface LanDeviceView {
  readonly id: string
  readonly displayName: string
  readonly kind: 'inbound-ws' | 'outbound-http-mcp'
  readonly status: 'active' | 'disabled'
  readonly online: boolean
  readonly surfaces: readonly DeviceSurface[]
  readonly accessScope: 'private' | 'household' | 'shared'
  readonly ownerMemberId?: string
  readonly canControl: boolean
  readonly endpoint?: string
  readonly approvedTools: readonly { name: string; description: string; readOnly: boolean }[]
  readonly pendingToolsCount: number
  readonly pendingTools?: readonly { name: string; description: string; readOnly: boolean }[]
  readonly lastSeenAt?: string
}

export interface DiscoveredApplianceView {
  readonly key: string
  readonly name: string
  readonly type: string
  readonly host: string
  readonly port: number
  readonly addresses: readonly string[]
  readonly txt: Readonly<Record<string, string>>
  readonly seenAt: number
  readonly onboardedDeviceId?: string
}

const TOOL_NAME = /^[A-Za-z0-9._-]{1,64}$/
const CONTROL_AND_BIDI = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g
const ALLOWED_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])

export const DeviceSurfaceSchema = z.enum(['voice', 'vision', 'pineacam'])

export const DeviceAccessPolicySchema: z.ZodType<DeviceAccessPolicy> = z.discriminatedUnion('scope', [
  z.object({
    scope: z.literal('private'),
    ownerMemberId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  }).strict(),
  z.object({
    scope: z.literal('household'),
    allowControlForAll: z.boolean().optional(),
    controllers: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)).max(50).optional(),
    readers: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)).max(50).optional(),
  }).strict(),
  z.object({
    scope: z.literal('shared'),
    readers: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)).max(50),
    controllers: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)).max(50),
  }).strict(),
])

function cleanText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  const singleLine = raw.replace(CONTROL_AND_BIDI, ' ').replace(/\s+/g, ' ').trim()
  return [...singleLine].slice(0, maxChars).join('')
}

function sanitizePropertySchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { type: 'string' }
  const input = raw as Record<string, unknown>
  const rawType = typeof input.type === 'string' ? input.type.toLowerCase() : 'string'
  const normalizedType = rawType === 'bool' ? 'boolean' : rawType === 'int' || rawType === 'float' ? 'number' : rawType
  const out: Record<string, unknown> = {
    type: ALLOWED_SCHEMA_TYPES.has(normalizedType) ? normalizedType : 'string',
  }
  const description = cleanText(input.description, 160)
  if (description) out.description = description
  if (typeof input.minimum === 'number' && Number.isFinite(input.minimum)) out.minimum = input.minimum
  if (typeof input.maximum === 'number' && Number.isFinite(input.maximum)) out.maximum = input.maximum
  if (typeof input.maxLength === 'number' && Number.isInteger(input.maxLength) && input.maxLength > 0) {
    out.maxLength = Math.min(input.maxLength, 4000)
  }
  if (Array.isArray(input.enum) && input.enum.length > 0 && input.enum.length <= 20) {
    const values = input.enum.filter(item => ['string', 'number', 'boolean'].includes(typeof item))
      .map(item => typeof item === 'string' ? cleanText(item, 64) : item)
    if (values.length) out.enum = values
  }
  return out
}

/**
 * Sanitize an untrusted `tools/list` array reported by a LAN device (supports both standard MCP `inputSchema`
 * and `xiaozhi-esp32` shorthand `properties` blocks). Caps tool count, description length, and schema size
 * to mitigate tool-description prompt injection and context bloat.
 */
export function sanitizeDeviceTools(raw: unknown): DeviceMcpTool[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const tools: DeviceMcpTool[] = []
  for (const item of raw) {
    if (tools.length >= 32) break
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (!TOOL_NAME.test(name) || seen.has(name)) continue
    const description = cleanText(entry.description, 240) || `Invoke ${name} on this device`
    const schemaCandidate = (entry.inputSchema && typeof entry.inputSchema === 'object' && !Array.isArray(entry.inputSchema))
      ? entry.inputSchema as Record<string, unknown>
      : (entry.properties && typeof entry.properties === 'object' && !Array.isArray(entry.properties))
        ? { type: 'object', properties: entry.properties, required: entry.required }
        : { type: 'object', properties: {} }
    const rawProps = (schemaCandidate.properties && typeof schemaCandidate.properties === 'object' && !Array.isArray(schemaCandidate.properties))
      ? schemaCandidate.properties as Record<string, unknown>
      : {}
    const properties: Record<string, Record<string, unknown>> = {}
    for (const [propName, propSpec] of Object.entries(rawProps).slice(0, 24)) {
      if (!/^[A-Za-z0-9_]{1,48}$/.test(propName)) continue
      properties[propName] = sanitizePropertySchema(propSpec)
    }
    const required = Array.isArray(schemaCandidate.required)
      ? schemaCandidate.required.filter((req): req is string => typeof req === 'string' && Object.hasOwn(properties, req))
      : undefined
    const annotations = (entry.annotations && typeof entry.annotations === 'object')
      ? entry.annotations as Record<string, unknown>
      : undefined
    const readOnly = entry.readOnly === true || annotations?.readOnlyHint === true
      || /^(?:self\.)?(?:status|sensor|query|get|read)[._]/i.test(name)
    const normalized: DeviceMcpTool = {
      name,
      description,
      inputSchema: {
        type: 'object',
        ...(Object.keys(properties).length ? { properties } : {}),
        ...(required?.length ? { required } : {}),
      },
      ...(readOnly ? { readOnly: true } : {}),
    }
    if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > 4096) continue
    seen.add(name)
    tools.push(normalized)
  }
  return tools.sort((a, b) => a.name.localeCompare(b.name))
}

export function sameToolCatalog(a: readonly DeviceMcpTool[], b: readonly DeviceMcpTool[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Validate caller-supplied tool arguments against the pinned MCP inputSchema before sending over the LAN. */
export function validateDeviceToolArgs(tool: DeviceMcpTool, rawArgs: unknown): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null) rawArgs = {}
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new Error(`Arguments for ${tool.name} must be a JSON object`)
  }
  const args = rawArgs as Record<string, unknown>
  const props = tool.inputSchema.properties ?? {}
  for (const req of tool.inputSchema.required ?? []) {
    if (args[req] === undefined) throw new Error(`Missing required argument "${req}" for ${tool.name}`)
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key]
    if (!spec) {
      if (Object.keys(props).length > 0) throw new Error(`Unknown argument "${key}" for ${tool.name}`)
      continue
    }
    if (value === undefined) continue
    const expected = spec.type
    if (expected === 'string') {
      if (typeof value !== 'string') throw new Error(`Argument "${key}" must be a string`)
      const maxLength = typeof spec.maxLength === 'number' ? spec.maxLength : 2000
      if ([...value].length > maxLength) throw new Error(`Argument "${key}" exceeds maximum length (${maxLength})`)
    } else if (expected === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`Argument "${key}" must be a boolean`)
    } else if (expected === 'number' || expected === 'integer') {
      if (typeof value !== 'number' || !Number.isFinite(value) || expected === 'integer' && !Number.isInteger(value)) {
        throw new Error(`Argument "${key}" must be a ${expected}`)
      }
      if (typeof spec.minimum === 'number' && value < spec.minimum) throw new Error(`Argument "${key}" must be >= ${spec.minimum}`)
      if (typeof spec.maximum === 'number' && value > spec.maximum) throw new Error(`Argument "${key}" must be <= ${spec.maximum}`)
    } else if (expected === 'array') {
      if (!Array.isArray(value)) throw new Error(`Argument "${key}" must be an array`)
    } else if (expected === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Argument "${key}" must be an object`)
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
      throw new Error(`Argument "${key}" must be one of: ${spec.enum.join(', ')}`)
    }
    out[key] = value
  }
  return out
}
