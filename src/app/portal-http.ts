/** Independent personal-origin HTTP server and authenticated operator enrollment routes. */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { isIP } from 'node:net'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { Machine } from '../deployment.ts'
import { isLoopbackHost, isWildcardHost } from '@deepseek-ai/dsh-host-webserver'
import { Portal, PortalError } from './portal.ts'
import type { GroupIdentity } from './group-identity.ts'
import type { FollowUpAuthorization } from './follow-up-authorization.ts'
import type { PerformanceView, PerformanceWindow } from './performance-types.ts'
import type { DeviceRegistry } from './devices/registry.ts'
import type { HarnessMcpBridge } from './devices/harness-mcp.ts'
import type { FormulaIngress } from './devices/formula-ingress.ts'
import type { DeviceEventIngress } from './devices/event-ingress.ts'
import { DeviceAccessPolicySchema } from './devices/types.ts'
import type { VoiceGuests } from './voice-guests.ts'
import type { OperatorDevicesView } from './portal-types.ts'

export const PORTAL_ADMIN_PATH = '/orchestrator/registration'
const field = z.object({ displayName: z.string().trim().min(1).max(100) }).strict()
const pin = z.object({ attempt: z.string().min(1).max(100), pin: z.string().regex(/^\d{4,16}$/) }).strict()
const safeId = /^[A-Za-z0-9_-]{1,80}$/
const followUpDecision = z.object({ requestId: z.uuid(), decision: z.enum(['grant', 'deny', 'revoke']) }).strict()
const memberPairInput = z.object({ code: z.string().trim().min(6).max(12), displayName: z.string().trim().max(80).optional() }).strict()
const operatorPairInput = z.object({ code: z.string().trim().min(6).max(12), displayName: z.string().trim().max(80).optional(),
  access: DeviceAccessPolicySchema }).strict()
const outboundDeviceInput = z.object({ displayName: z.string().trim().min(1).max(80), url: z.string().trim().max(500).optional(),
  mdnsKey: z.string().trim().max(255).optional(), bearerToken: z.string().trim().max(500).optional(),
  access: DeviceAccessPolicySchema }).strict()
const deviceSwitch = z.object({ enabled: z.boolean() }).strict()
const voiceSwitches = z.object({ enabled: z.boolean().optional(), guests: z.boolean().optional(), groupWork: z.boolean().optional() }).strict()
export interface DeviceAdministration {
  registry: DeviceRegistry
  status(): Pick<OperatorDevicesView, 'lanUrl' | 'lanEnabled' | 'voice'>
  setLan(enabled: boolean): Promise<void>
  setVoice(value: z.infer<typeof voiceSwitches>, device?: { id: string; enabled: boolean }): Promise<void>
}
const script = () => readFileSync(new URL('./lib/portal.js', import.meta.resolve('dsh-superagent/package.json')), 'utf8')
function html(mode: 'admin' | 'tenant' | 'guest', id?: string, title = mode === 'admin' ? '成员与微信绑定' : '个人空间'): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>CoNest · ${title}</title></head><body><div id="root"></div><script id="portal-boot" type="application/json">${JSON.stringify({ mode, id })}</script><script src="${mode === 'admin' ? PORTAL_ADMIN_PATH : ''}/assets/portal.js" defer></script></body></html>`
}
function respond(res: ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8', headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", ...headers })
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : String(body))
}
async function body(req: IncomingMessage, maxBytes = 4096): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0
  for await (const chunk of req) { size += Buffer.byteLength(chunk); if (size > maxBytes) throw new PortalError(400, '请求过大'); chunks.push(Buffer.from(chunk)) }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new PortalError(400, '请求格式错误') }
}
function failure(res: ServerResponse, error: unknown): void {
  const status = error instanceof PortalError ? error.status : error instanceof z.ZodError ? 400 : 500
  respond(res, status, { error: error instanceof PortalError ? error.message : status === 400 ? '请检查填写内容' : '操作未完成，请稍后重试' })
}
const idFrom = (value: string | undefined) => { if (!value || !safeId.test(value)) throw new PortalError(404, '页面不存在'); return value }
/** Render the operator shell after the caller has authenticated the DSH browser session. */
export function registrationPage(res: ServerResponse, head = false, page?: 'performance' | 'devices'): void {
  const title = page === 'performance' ? '性能' : page === 'devices' ? '局域网设备' : undefined
  respond(res, 200, head ? '' : html('admin', undefined, title), 'text/html; charset=utf-8')
}
const cookieName = (id: string, scope: 't' | 'g') => `conest_${scope === 'g' ? 'pickup_' : ''}${id}`
function cookie(req: IncomingMessage, id: string, scope: 't' | 'g' = 't'): string | undefined {
  const name = cookieName(id, scope)
  const matches = (req.headers.cookie ?? '').split(';').map(item => item.trim()).filter(item => item.startsWith(name + '='))
  return matches.length === 1 ? matches[0]!.slice(name.length + 1) : undefined
}
function cookieHeader(id: string, token: string, maxAge: number, secure: boolean, scope: 't' | 'g' = 't'): string {
  return `${cookieName(id, scope)}=${token}; Path=/${scope}/${id}/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

/** Handle enrollment on a management route already admitted for the DSH owner. */
export async function registrationHttp(req: IncomingMessage, res: ServerResponse, portal: Portal, origin: string | undefined,
  expectedOrigin: string, performance: (window: PerformanceWindow) => PerformanceView,
  devices?: DeviceAdministration): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost'), path = url.pathname.slice(PORTAL_ADMIN_PATH.length)
    if (req.headers.origin && req.headers.origin !== expectedOrigin)
      throw new PortalError(403, '不允许跨站管理操作')
    if (path === '' || path === '/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return }
      registrationPage(res, req.method === 'HEAD')
      return
    }
    if (req.method === 'GET' && (path === '/performance' || path === '/performance/')) { registrationPage(res, false, 'performance'); return }
    if (req.method === 'GET' && (path === '/devices' || path === '/devices/')) { registrationPage(res, false, 'devices'); return }
    if (req.method === 'GET' && path === '/assets/portal.js') { respond(res, 200, script(), 'application/javascript; charset=utf-8'); return }
    if (req.headers['x-orchestrator-request'] !== '1') throw new PortalError(403, '请从管理页面发起操作')
    if (req.method === 'GET' && path === '/api/performance') {
      const window = z.enum(['24h', '7d']).parse(url.searchParams.get('window') ?? '24h')
      respond(res, 200, performance(window)); return
    }
    const pieces = path.split('/').filter(Boolean), method = req.method
    if (pieces[0] === 'api' && pieces[1] === 'devices') {
      if (!devices) throw new PortalError(503, '局域网设备模块未启用')
      const { registry } = devices
      if (pieces.length === 2 && method === 'GET') {
        respond(res, 200, { ...registry.operatorOverview(), ...devices.status() }); return
      }
      if (pieces.length === 3 && pieces[2] === 'gateway' && method === 'POST') {
        const { enabled } = deviceSwitch.parse(await body(req))
        await devices.setLan(enabled); respond(res, 200, devices.status()); return
      }
      if (pieces.length === 3 && pieces[2] === 'voice' && method === 'POST') {
        await devices.setVoice(voiceSwitches.parse(await body(req))); respond(res, 200, devices.status()); return
      }
      if (pieces.length === 3 && pieces[2] === 'pair' && method === 'POST') {
        const value = operatorPairInput.parse(await body(req))
        respond(res, 201, { device: registry.claimAsOperator(value.code, { displayName: value.displayName, access: value.access }) }); return
      }
      if (pieces.length === 3 && pieces[2] === 'outbound' && method === 'POST') {
        const value = outboundDeviceInput.parse(await body(req, 8192))
        respond(res, 201, { device: await registry.registerOutboundMcp(value) }); return
      }
      const deviceId = idFrom(pieces[2])
      if (pieces.length === 3 && method === 'DELETE') {
        registry.removeDevice({ kind: 'operator' }, deviceId); respond(res, 200, { ok: true }); return
      }
      if (pieces.length === 4 && method === 'POST') {
        if (pieces[3] === 'room-voice') {
          const { enabled } = deviceSwitch.parse(await body(req))
          await devices.setVoice({}, { id: deviceId, enabled }); respond(res, 200, devices.status()); return
        }
        if (pieces[3] === 'approve-tools') {
          respond(res, 200, { device: registry.approvePendingTools({ kind: 'operator' }, deviceId) }); return
        }
        if (pieces[3] === 'status') {
          const value = z.object({ status: z.enum(['active', 'disabled']) }).strict().parse(await body(req))
          respond(res, 200, { device: registry.setDeviceStatus(deviceId, value.status) }); return
        }
      }
      throw new PortalError(404, '页面不存在')
    }
    if (pieces[0] !== 'api' || pieces[1] !== 'members') throw new PortalError(404, '页面不存在')
    if (pieces.length === 2) {
      if (method === 'GET') { respond(res, 200, { members: portal.list(), portalOrigin: origin }); return }
      if (method === 'POST') {
        const value = field.parse(await body(req)), created = portal.create(value.displayName)
        respond(res, 201, { member: created.member, inviteUrl: origin && `${origin}/t/${created.member.id}/#invite=${created.invite}` }); return
      }
    }
    const id = idFrom(pieces[2])
    if (pieces.length === 3 && method === 'GET') { respond(res, 200, portal.view(id)); return }
    if (pieces.length === 4 && method === 'POST') {
      if (pieces[3] === 'invite') { const token = portal.invite(id); respond(res, 200, { inviteUrl: origin && `${origin}/t/${id}/#invite=${token}` }); return }
      if (pieces[3] === 'binding') { respond(res, 200, portal.bind(id, true)); return }
      if (pieces[3] === 'pin') { const value = pin.parse(await body(req)); portal.pin(id, value.attempt, value.pin); respond(res, 200, { ok: true }); return }
      if (pieces[3] === 'status') {
        const value = z.object({ status: z.enum(['active', 'disabled']) }).strict().parse(await body(req))
        respond(res, 200, portal.status(id, value.status)); return
      }
    }
    throw new PortalError(404, '页面不存在')
  } catch (error) { failure(res, error) }
}

/** The tenant surface exposes only its own authenticated operations, on a separate origin from DSH. */
export class PortalServer {
  private server?: Server
  private publicOrigin?: string
  constructor(private readonly portal: Portal, private readonly config: NonNullable<Machine['portal']>, private readonly groupIdentity?: GroupIdentity,
    private readonly followUpAuthorization?: FollowUpAuthorization, private readonly devices?: DeviceRegistry, private readonly guests?: VoiceGuests,
    private readonly harness?: HarnessMcpBridge, private readonly formula?: FormulaIngress, private readonly deviceEvents?: DeviceEventIngress) {}
  get origin(): string | undefined { return this.publicOrigin }
  async start(): Promise<void> {
    const { host, port, origin, certFile, keyFile } = this.config
    if (!isIP(host) || isWildcardHost(host)) throw new Error('Personal portal requires a concrete listen IP')
    const loopback = isLoopbackHost(host)
    if (!!certFile !== !!keyFile || !loopback && !certFile) throw new Error('A network-facing personal portal requires TLS certificate and key')
    if (origin) {
      const url = new URL(origin)
      if (url.origin !== origin || url.username || url.password || url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
        throw new Error('Personal portal origin must be a canonical HTTPS origin (HTTP is allowed only for local development)')
    }
    const listener = (req: IncomingMessage, res: ServerResponse) => { void this.handle(req, res).catch(error => failure(res, error)) }
    const server = this.server = certFile ? createHttpsServer({ cert: readFileSync(certFile), key: readFileSync(keyFile!) }, listener) : createServer(listener)
    server.requestTimeout = 15_000; server.headersTimeout = 10_000
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Personal portal did not acquire a port')
    this.publicOrigin = origin || `${certFile ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${address.port}`
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = this.publicOrigin!
    if (req.headers.host !== new URL(origin).host) throw new PortalError(403, '访问地址不匹配')
    const url = new URL(req.url ?? '/', origin), parts = url.pathname.split('/').filter(Boolean)
    if (req.method === 'GET' && url.pathname === '/assets/portal.js') { respond(res, 200, script(), 'application/javascript; charset=utf-8'); return }
    if (parts[0] === 'g' && this.guests) { await this.handleGuest(this.guests, req, res, parts, origin); return }
    if (parts[0] !== 't') throw new PortalError(404, '页面不存在')
    const id = idFrom(parts[1])
    if (req.method === 'GET' && parts.length === 2) { respond(res, 200, html('tenant', id), 'text/html; charset=utf-8'); return }
    if (req.headers['x-conest-request'] !== '1' || req.headers.origin && req.headers.origin !== origin) throw new PortalError(403, '请从个人页面发起操作')
    if (parts[2] !== 'api') throw new PortalError(404, '页面不存在')
    const method = req.method, action = parts[3], token = cookie(req, id)
    if (method === 'POST' && action === 'exchange' && parts.length === 4) {
      const value = z.object({ invite: z.string().min(20).max(100) }).strict().parse(await body(req)), access = this.portal.exchange(id, value.invite)
      respond(res, 200, { ok: true }, undefined, { 'set-cookie': cookieHeader(id, access.token, access.maxAge, origin.startsWith('https:')) }); return
    }
    this.portal.authenticate(id, token)
    if (action === 'devices' && this.devices) {
      if (parts.length === 4 && method === 'GET') {
        respond(res, 200, { devices: this.devices.listForMember(id) }); return
      }
      if (parts.length === 5 && parts[4] === 'pair' && method === 'POST') {
        const value = memberPairInput.parse(await body(req))
        respond(res, 201, { device: this.devices.claimForMember(id, value.code, value.displayName) }); return
      }
      if (parts.length === 5 && method === 'DELETE') {
        this.devices.removeDevice({ kind: 'member', memberId: id }, idFrom(parts[4]))
        respond(res, 200, { ok: true }); return
      }
      if (parts.length === 6 && parts[5] === 'approve-tools' && method === 'POST') {
        const device = this.devices.approvePendingTools({ kind: 'member', memberId: id }, idFrom(parts[4]))
        respond(res, 200, { device }); return
      }
    }
    if (action === 'feishu-binding' && this.groupIdentity) {
      if (parts.length === 4) {
        if (method === 'GET') { respond(res, 200, this.groupIdentity.status(id, token!)); return }
        if (method === 'POST') { respond(res, 201, this.groupIdentity.start(id, token!)); return }
        if (method === 'DELETE') { this.groupIdentity.revoke(id); respond(res, 200, { ok: true }); return }
      }
      if (method === 'POST' && parts.length === 5 && parts[4] === 'confirm') {
        respond(res, 200, this.groupIdentity.confirm(id, token!)); return
      }
    }
    if (action === 'harness' && this.harness) {
      if (parts.length === 5 && parts[4] === 'drafts' && method === 'GET') {
        respond(res, 200, { drafts: this.harness.listDraftsForMember(id) }); return
      }
      if (parts.length === 7 && parts[4] === 'drafts' && parts[6] === 'confirm' && method === 'POST') {
        const deviceId = idFrom(parts[5])
        const receipt = this.harness.confirmDraft(id, deviceId, await body(req))
        if (!receipt) throw new PortalError(409, '候选草稿不存在、已更新、已过期或无权确认')
        respond(res, 200, { receipt }); return
      }
      if (parts.length === 7 && parts[4] === 'drafts' && parts[6] === 'dismiss' && method === 'POST') {
        const deviceId = idFrom(parts[5])
        const input = z.object({ draftId: z.string().uuid().optional(), revision: z.number().int().positive().optional() }).strict().parse(await body(req))
        if (!this.harness.dismissDraft(id, deviceId, input)) {
          throw new PortalError(409, '候选草稿不存在、已更新或无权操作')
        }
        respond(res, 200, { ok: true }); return
      }
    }
    if (action === 'events' && this.deviceEvents && method === 'GET' && parts.length === 4) {
      const query = z.object({
        type: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/).optional(),
        category: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      }).parse(Object.fromEntries(url.searchParams))
      respond(res, 200, this.deviceEvents.memberSummary(id, {
        ...(query.type ? { eventType: query.type } : {}),
        ...(query.category ? { category: query.category } : {}),
        ...(query.limit ? { limit: query.limit } : {}),
      }))
      return
    }
    if (action === 'formula' && this.formula) {
      if (parts.length === 5 && parts[4] === 'summary' && method === 'GET') {
        respond(res, 200, this.formula.memberSummary(id)); return
      }
    }
    if (method === 'POST' && action === 'tasks' && parts.length === 4) {
      const value = z.object({ requestId: z.string().min(1).max(100).refine(v => !v.startsWith('cam:') && !v.startsWith('harness:') && !v.startsWith('formula:') && !v.startsWith('event:')), text: z.string().trim().min(1).max(8000), ticketId: z.string().optional() }).strict().parse(await body(req, 32768))
      this.portal.submit(id, value.requestId, value.text, value.ticketId); respond(res, 202, { queued: true }); return
    }
    if (method === 'GET' && action === 'state' && parts.length === 4) {
      const query = z.object({ offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(50).default(20) }).parse(Object.fromEntries(url.searchParams))
      respond(res, 200, this.portal.personal(id, query.offset, query.limit)); return
    }
    if (method === 'POST' && parts.length === 4) {
      if (action === 'logout') { this.portal.logout(token!); respond(res, 200, { ok: true }, undefined, { 'set-cookie': cookieHeader(id, '', 0, origin.startsWith('https:')) }); return }
      if (action === 'binding') { respond(res, 200, this.portal.bind(id)); return }
      if (action === 'pin') { const value = pin.parse(await body(req)); this.portal.pin(id, value.attempt, value.pin); respond(res, 200, { ok: true }); return }
    }
    if (method === 'POST' && parts.length === 6 && action === 'tasks' && ['stop', 'retry'].includes(parts[5]!)) {
      this.portal.action(id, idFrom(parts[4]), parts[5] as 'stop' | 'retry'); respond(res, 200, { ok: true }); return
    }
    if (parts.length === 6 && action === 'tasks' && parts[5] === 'follow-up-authorization' && this.followUpAuthorization) {
      const ticketId = idFrom(parts[4])
      if (method === 'GET') {
        const state = this.followUpAuthorization.read(id, ticketId)
        if (!state) throw new PortalError(404, '工单不存在')
        respond(res, 200, state); return
      }
      if (method === 'POST') {
        const { requestId, decision } = followUpDecision.parse(await body(req))
        this.portal.authenticate(id, token)
        if (!this.followUpAuthorization.read(id, ticketId)) throw new PortalError(404, '工单不存在')
        const state = this.followUpAuthorization.decide(id, ticketId, requestId, decision)
        if (!state) throw new PortalError(409, '授权请求不存在、已失效或状态已改变')
        respond(res, 200, state); return
      }
    }
    if (method === 'POST' && parts.length === 6 && action === 'schedules' && parts[5] === 'cancel') {
      this.portal.cancelSchedule(id, idFrom(parts[4])); respond(res, 200, { ok: true }); return
    }
    throw new PortalError(404, '页面不存在')
  }
  private async handleGuest(guests: VoiceGuests, req: IncomingMessage, res: ServerResponse, parts: string[], origin: string): Promise<void> {
    const id = idFrom(parts[1]), method = req.method
    if (method === 'GET' && parts.length === 2) { respond(res, 200, html('guest', id, '语音工单取件'), 'text/html; charset=utf-8'); return }
    if (req.headers['x-conest-request'] !== '1' || req.headers.origin && req.headers.origin !== origin) throw new PortalError(403, '请从取件页面发起操作')
    if (parts[2] !== 'api' || parts.length !== 4) throw new PortalError(404, '页面不存在')
    if (method === 'POST' && parts[3] === 'exchange') {
      const { code } = z.object({ code: z.string().regex(/^[\w-]{43}$/) }).strict().parse(await body(req))
      const access = guests.exchange(id, code)
      respond(res, 200, { ok: true }, undefined, { 'set-cookie': cookieHeader(id, access.token, access.maxAge, origin.startsWith('https:'), 'g') }); return
    }
    const token = cookie(req, id, 'g')
    if (method === 'GET' && parts[3] === 'state') { respond(res, 200, guests.view(id, token)); return }
    if (method === 'POST' && parts[3] === 'answer') {
      const value = z.object({ requestId: z.string().min(1).max(100), text: z.string().trim().min(1).max(8000) }).strict().parse(await body(req, 32768))
      guests.answer(id, token, value.requestId, value.text); respond(res, 202, { queued: true }); return
    }
    throw new PortalError(404, '页面不存在')
  }
  async stop(): Promise<void> {
    const server = this.server; if (!server) return
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
    this.server = undefined
  }
}
