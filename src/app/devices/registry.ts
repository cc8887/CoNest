/**
 * Decoupled LAN Device Registry: device pairing, outbound mDNS appliance discovery, OpenClaw-style MCP capability pinning,
 * and host-enforced multi-tenant authorization (`private`, `household`, `shared`).
 *
 * Neither model prompts nor untrusted device frames can bypass member ownership or invoke unapproved tools.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { KV } from '../../kv.ts'
import type { LanDiscoveredPeer, LanDiscovery } from '../../infra/lan-discovery.ts'
import type { Members } from '../members.ts'
import { PortalError } from '../portal.ts'
import type { Store } from '../store.ts'
import { HttpMcpDriver } from './http-mcp-driver.ts'
import {
  sameToolCatalog,
  sanitizeDeviceTools,
  validateDeviceToolArgs,
  type DeviceAccessPolicy,
  type DeviceMcpTool,
  type DeviceSurface,
  type DiscoveredApplianceView,
  type LanDeviceRecord,
  type LanDeviceView,
} from './types.ts'

export interface InboundDeviceConnection {
  readonly deviceId: string
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  close(reason?: string): void
}

interface PendingPairing {
  readonly code: string
  readonly requestedName: string
  readonly surfaces: readonly DeviceSurface[]
  readonly tools: readonly DeviceMcpTool[]
  readonly expiresAt: number
  readonly complete: (paired: { deviceId: string; displayName: string; token: string; serverId: string }) => void
  readonly cancel: () => void
}

const PAIRING_TTL_MS = 5 * 60_000
const MAX_PENDING_PAIRINGS = 32
const DEFAULT_WATCH_TYPES = ['mcp', 'home-assistant', 'conest-device'] as const

const digest = (token: string): string => createHash('sha256').update(token).digest('hex')
const randomToken = (): string => randomBytes(32).toString('base64url')

function cleanDisplayName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return ([...cleaned].slice(0, 80).join('')) || fallback
}

function summarizeToolOutput(raw: unknown): unknown {
  const serialized = JSON.stringify(raw ?? { ok: true })
  if (Buffer.byteLength(serialized, 'utf8') <= 16_384) return raw ?? { ok: true }
  return { truncated: true, preview: serialized.slice(0, 8000) }
}

/** Owns paired device identities, discovered peers and member-scoped MCP access. */
export class DeviceRegistry {
  readonly serverId: string
  private readonly pairings = new Map<string, PendingPairing>()
  private readonly inboundConnections = new Map<string, InboundDeviceConnection>()
  private readonly discovered = new Map<string, LanDiscoveredPeer>()
  private readonly watchDisposers: (() => void)[] = []
  private claimFailures: number[] = []
  private readonly now: () => number

  constructor(
    private readonly store: Store,
    private readonly members: Pick<Members, 'isActiveMember'>,
    private readonly options: {
      discovery?: LanDiscovery
      httpMcp?: HttpMcpDriver
      watchTypes?: readonly string[]
      now?: () => number
    } = {},
  ) {
    this.now = options.now ?? Date.now
    const existing = store.get(KV.devices.serverId)
    if (existing) {
      this.serverId = existing
    } else {
      this.serverId = 'srv-' + randomBytes(8).toString('hex')
      store.set(KV.devices.serverId, this.serverId)
    }
  }

  watchDiscovery(): void {
    const { discovery, watchTypes = DEFAULT_WATCH_TYPES } = this.options
    if (!discovery || this.watchDisposers.length) return
    for (const type of watchTypes) this.watchDisposers.push(discovery.watch({ type }, event => {
      if (event.kind === 'down') { this.discovered.delete(event.peer.key); return }
      this.discovered.set(event.peer.key, event.peer)
      this.syncOutboundPeerAddress(event.peer)
    }))
  }

  stopDiscovery(): void {
    for (const dispose of this.watchDisposers.splice(0)) dispose()
    this.discovered.clear()
  }

  private readonly httpMcp = () => this.options.httpMcp ?? new HttpMcpDriver()
  private isoNow = () => new Date(this.now()).toISOString()
  private memberEpoch = (memberId: string): number => this.store.get(KV.portal.epoch(memberId)) ?? 0

  /** Update any onboarded outbound MCP device bound to `peer.key` when DHCP reassigns its LAN IP or port. */
  private syncOutboundPeerAddress(peer: LanDiscoveredPeer): void {
    const host = peer.addresses[0] || peer.host
    if (!host || !peer.port) return
    for (const keyName of this.store.keys(KV.devices.record)) {
      const device = this.store.get(keyName)
      if (!device || device.kind !== 'outbound-http-mcp' || device.outbound?.mdnsKey !== peer.key) continue
      try {
        const url = new URL(device.outbound.url)
        const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
        const nextOrigin = `${url.protocol}//${formattedHost}:${peer.port}`
        const nextUrl = `${nextOrigin}${url.pathname}${url.search}`
        if (nextUrl !== device.outbound.url) {
          this.store.set(KV.devices.record(device.id), {
            ...device,
            outbound: { ...device.outbound, url: nextUrl },
            updatedAt: this.isoNow(),
            lastSeenAt: this.isoNow(),
          })
        }
      } catch { /* Keep stored URL if invalid. */ }
    }
  }

  private prunePairings(): void {
    const current = this.now()
    for (const [code, entry] of [...this.pairings]) {
      if (entry.expiresAt <= current) {
        this.pairings.delete(code)
        entry.cancel()
      }
    }
    this.claimFailures = this.claimFailures.filter(ts => current - ts < 60_000)
  }

  /** Register a 5-minute 6-digit pairing code for an unauthenticated inbound LAN device. */
  requestPairing(input: {
    name?: string
    surfaces?: readonly DeviceSurface[]
    tools?: unknown
    onPaired: (paired: { deviceId: string; displayName: string; token: string; serverId: string }) => void
    onCancelled?: () => void
  }): { code: string; expiresAt: number; serverId: string; cancel: () => void } {
    this.prunePairings()
    if (this.pairings.size >= MAX_PENDING_PAIRINGS) {
      throw new Error('Too many pending device pairing requests')
    }
    let code = ''
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = String(randomInt(100_000, 1_000_000))
      if (!this.pairings.has(candidate)) { code = candidate; break }
    }
    if (!code) throw new Error('Could not allocate pairing code')
    const expiresAt = this.now() + PAIRING_TTL_MS
    const surfaces: DeviceSurface[] = input.surfaces?.includes('pineacam') ? ['pineacam'] :
      input.surfaces?.includes('voice') ? ['voice'] : []
    const tools = sanitizeDeviceTools(input.tools)
    const entry: PendingPairing = {
      code,
      requestedName: cleanDisplayName(input.name, '局域网终端'),
      surfaces,
      tools,
      expiresAt,
      complete: input.onPaired,
      cancel: () => { input.onCancelled?.() },
    }
    this.pairings.set(code, entry)
    return {
      code,
      expiresAt,
      serverId: this.serverId,
      cancel: () => { this.pairings.delete(code) },
    }
  }

  private consumePairingCode(rawCode: string): PendingPairing {
    this.prunePairings()
    if (this.claimFailures.length >= 10) {
      throw new PortalError(429, '配对尝试过于频繁，请稍后再试')
    }
    const normalized = rawCode.replace(/\s+/g, '')
    if (!/^\d{6}$/.test(normalized)) throw new PortalError(400, '请输入 6 位数字配对码')
    const pending = this.pairings.get(normalized)
    if (!pending || pending.expiresAt <= this.now()) {
      this.claimFailures.push(this.now())
      throw new PortalError(404, '配对码不存在或已过期，请在设备上重新获取')
    }
    this.pairings.delete(normalized)
    return pending
  }

  /** Claim a pending 6-digit pairing code into an active member's private tenant space. */
  claimForMember(memberId: string, rawCode: string, customName?: string): LanDeviceView {
    if (!this.members.isActiveMember(memberId)) throw new PortalError(401, '个人空间不存在或已停用')
    const pending = this.consumePairingCode(rawCode)
    const token = randomToken()
    const tokenDigest = digest(token)
    const id = 'dev-' + randomBytes(8).toString('hex')
    const displayName = cleanDisplayName(customName, pending.requestedName)
    const at = this.isoNow()
    const record: LanDeviceRecord = {
      id,
      displayName,
      kind: 'inbound-ws',
      status: 'active',
      surfaces: pending.surfaces,
      access: { scope: 'private', ownerMemberId: memberId },
      tokenDigest,
      ownerEpoch: this.memberEpoch(memberId),
      approvedTools: pending.tools,
      createdAt: at,
      updatedAt: at,
      lastSeenAt: at,
    }
    this.store.atomic(() => {
      this.store.set(KV.devices.record(id), record)
      this.store.set(KV.devices.token(tokenDigest), id)
    })
    pending.complete({ deviceId: id, displayName, token, serverId: this.serverId })
    return this.toView(record, memberId)
  }

  /** Operator claim of an inbound 6-digit pairing code with any `private`, `household`, or `shared` access policy. */
  claimAsOperator(rawCode: string, options: { displayName?: string; access: DeviceAccessPolicy }): LanDeviceView {
    if (options.access.scope === 'private' && !this.members.isActiveMember(options.access.ownerMemberId)) {
      throw new PortalError(400, '目标成员不存在或已停用')
    }
    const pending = this.consumePairingCode(rawCode)
    const token = randomToken()
    const tokenDigest = digest(token)
    const id = 'dev-' + randomBytes(8).toString('hex')
    const displayName = cleanDisplayName(options.displayName, pending.requestedName)
    const at = this.isoNow()
    const record: LanDeviceRecord = {
      id,
      displayName,
      kind: 'inbound-ws',
      status: 'active',
      surfaces: pending.surfaces,
      access: options.access,
      tokenDigest,
      ...(options.access.scope === 'private' ? { ownerEpoch: this.memberEpoch(options.access.ownerMemberId) } : {}),
      approvedTools: pending.tools,
      createdAt: at,
      updatedAt: at,
      lastSeenAt: at,
    }
    this.store.atomic(() => {
      this.store.set(KV.devices.record(id), record)
      this.store.set(KV.devices.token(tokenDigest), id)
    })
    pending.complete({ deviceId: id, displayName, token, serverId: this.serverId })
    return this.toView(record)
  }

  /** Operator onboarding of a LAN HTTP MCP appliance or smart-home hub (either discovered via mDNS or entered by URL). */
  async registerOutboundMcp(options: {
    displayName: string
    url?: string
    mdnsKey?: string
    bearerToken?: string
    access: DeviceAccessPolicy
    signal?: AbortSignal
  }): Promise<LanDeviceView> {
    if (options.access.scope === 'private' && !this.members.isActiveMember(options.access.ownerMemberId)) {
      throw new PortalError(400, '目标成员不存在或已停用')
    }
    let targetUrl = options.url?.trim()
    if (!targetUrl && options.mdnsKey) {
      const peer = this.discovered.get(options.mdnsKey.toLowerCase())
      if (!peer) throw new PortalError(404, '未找到该局域网发现设备，请刷新或手动填写地址')
      const host = peer.addresses[0] || peer.host
      const scheme = peer.txt.tls === '1' ? 'https' : 'http'
      const path = peer.txt.path?.startsWith('/') ? peer.txt.path : '/mcp'
      const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
      targetUrl = `${scheme}://${formattedHost}:${peer.port}${path}`
    }
    if (!targetUrl) throw new PortalError(400, '请提供设备 MCP 地址或选择已发现设备')
    let parsedUrl: URL
    try { parsedUrl = new URL(targetUrl) } catch { throw new PortalError(400, '请输入合法的 http:// 或 https:// 设备地址') }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new PortalError(400, '设备 MCP 地址仅支持 http:// 或 https://')
    }
    const tools = await this.httpMcp().listTools(
      { url: parsedUrl.toString(), ...(options.bearerToken ? { bearerToken: options.bearerToken } : {}) },
      options.signal,
    ).catch((error: unknown) => {
      throw new PortalError(502, `无法连接局域网设备获取 MCP 工具列表：${error instanceof Error ? error.message : String(error)}`)
    })
    const id = 'dev-' + randomBytes(8).toString('hex')
    const at = this.isoNow()
    const record: LanDeviceRecord = {
      id,
      displayName: cleanDisplayName(options.displayName, '局域网智能设备'),
      kind: 'outbound-http-mcp',
      status: 'active',
      surfaces: [],
      access: options.access,
      ...(options.access.scope === 'private' ? { ownerEpoch: this.memberEpoch(options.access.ownerMemberId) } : {}),
      outbound: {
        url: parsedUrl.toString(),
        ...(options.mdnsKey ? { mdnsKey: options.mdnsKey.toLowerCase() } : {}),
        ...(options.bearerToken ? { bearerToken: options.bearerToken } : {}),
      },
      approvedTools: tools,
      createdAt: at,
      updatedAt: at,
      lastSeenAt: at,
    }
    this.store.set(KV.devices.record(id), record)
    return this.toView(record)
  }

  /** Validate an inbound device bearer token and check active device & owner-epoch validity. */
  authenticateInboundToken(rawToken: string | undefined): LanDeviceRecord | undefined {
    if (!rawToken || rawToken.length < 16 || rawToken.length > 256) return undefined
    const id = this.store.get(KV.devices.token(digest(rawToken)))
    if (!id) return undefined
    const record = this.store.get(KV.devices.record(id))
    if (!record || record.kind !== 'inbound-ws' || record.status !== 'active') return undefined
    if (!this.isRecordOwnerValid(record)) return undefined
    return record
  }

  private isRecordOwnerValid(record: LanDeviceRecord): boolean {
    if (record.status !== 'active') return false
    if (record.access.scope === 'private') {
      const owner = record.access.ownerMemberId
      if (!this.members.isActiveMember(owner)) return false
      if (record.ownerEpoch !== undefined && record.ownerEpoch !== this.memberEpoch(owner)) return false
    }
    return true
  }

  /** Attach a live authenticated inbound WebSocket connection and record its current tool catalog safely. */
  attachInboundConnection(deviceId: string, connection: InboundDeviceConnection): () => void {
    const previous = this.inboundConnections.get(deviceId)
    if (previous && previous !== connection) previous.close('superseded by new connection')
    this.inboundConnections.set(deviceId, connection)
    const current = this.store.get(KV.devices.record(deviceId))
    if (current) {
      this.store.set(KV.devices.record(deviceId), { ...current, lastSeenAt: this.isoNow() })
    }
    return () => {
      if (this.inboundConnections.get(deviceId) === connection) {
        this.inboundConnections.delete(deviceId)
      }
    }
  }

  /**
   * Process a `tools/list` catalog reported by a connected device.
   * OpenClaw-style capability pinning: if tools match `approvedTools`, clear `pendingTools`;
   * if new or changed tools appear, hold them in `pendingTools` until approved by the member or operator!
   */
  reportDeviceTools(deviceId: string, rawTools: unknown, surfaces?: readonly DeviceSurface[]): void {
    const record = this.store.get(KV.devices.record(deviceId))
    if (!record) return
    const incoming = sanitizeDeviceTools(rawTools)
    const nextSurfaces = surfaces?.length
      ? [...new Set([...record.surfaces, ...surfaces.filter((s): s is DeviceSurface => s === 'voice')])]
      : record.surfaces
    if (sameToolCatalog(record.approvedTools, incoming)) {
      if (record.pendingTools || JSON.stringify(nextSurfaces) !== JSON.stringify(record.surfaces)) {
        const { pendingTools: _dropped, ...rest } = record
        this.store.set(KV.devices.record(deviceId), { ...rest, surfaces: nextSurfaces, updatedAt: this.isoNow(), lastSeenAt: this.isoNow() })
      }
      return
    }
    // First-time bootstrap if device paired with empty tools and immediately reported its initial catalog on the same session:
    // still require explicit approval if it already had approvedTools or if we want strict pinning; only pendingTools is updated.
    this.store.set(KV.devices.record(deviceId), {
      ...record,
      surfaces: nextSurfaces,
      pendingTools: incoming,
      updatedAt: this.isoNow(),
      lastSeenAt: this.isoNow(),
    })
  }

  /** Approve pending MCP tool changes on a device (callable by private owner for their private device, or operator for any device). */
  approvePendingTools(actor: { kind: 'member'; memberId: string } | { kind: 'operator' }, deviceId: string): LanDeviceView {
    const record = this.requireMutableDevice(actor, deviceId)
    if (!record.pendingTools) return this.toView(record, actor.kind === 'member' ? actor.memberId : undefined)
    const { pendingTools, ...rest } = record
    const updated: LanDeviceRecord = {
      ...rest,
      approvedTools: pendingTools,
      updatedAt: this.isoNow(),
    }
    this.store.set(KV.devices.record(deviceId), updated)
    return this.toView(updated, actor.kind === 'member' ? actor.memberId : undefined)
  }

  /** Revoke/unbind a device, deleting its bearer token mapping and closing any live socket immediately. */
  removeDevice(actor: { kind: 'member'; memberId: string } | { kind: 'operator' }, deviceId: string): void {
    const record = this.requireMutableDevice(actor, deviceId)
    this.store.atomic(() => {
      if (record.tokenDigest) this.store.delete(KV.devices.token(record.tokenDigest))
      this.store.delete(KV.devices.record(deviceId))
    })
    const live = this.inboundConnections.get(deviceId)
    if (live) {
      this.inboundConnections.delete(deviceId)
      live.close('device unbound')
    }
  }

  setDeviceStatus(deviceId: string, status: 'active' | 'disabled'): LanDeviceView {
    const record = this.store.get(KV.devices.record(deviceId))
    if (!record) throw new PortalError(404, '设备不存在')
    const updated: LanDeviceRecord = { ...record, status, updatedAt: this.isoNow() }
    this.store.set(KV.devices.record(deviceId), updated)
    if (status === 'disabled') {
      const live = this.inboundConnections.get(deviceId)
      if (live) {
        this.inboundConnections.delete(deviceId)
        live.close('device disabled')
      }
    }
    return this.toView(updated)
  }

  /** Disconnect any active sockets whose private owner member has been suspended or whose epoch rotated. */
  enforceActiveOwners(): void {
    for (const [deviceId, conn] of [...this.inboundConnections]) {
      const record = this.store.get(KV.devices.record(deviceId))
      if (!record || !this.isRecordOwnerValid(record)) {
        this.inboundConnections.delete(deviceId)
        conn.close('member access revoked')
      }
    }
  }

  private requireMutableDevice(actor: { kind: 'member'; memberId: string } | { kind: 'operator' }, deviceId: string): LanDeviceRecord {
    const record = this.store.get(KV.devices.record(deviceId))
    if (!record) throw new PortalError(404, '设备不存在')
    if (actor.kind === 'operator') return record
    if (!this.members.isActiveMember(actor.memberId)) throw new PortalError(401, '个人空间已停用')
    if (record.access.scope !== 'private' || record.access.ownerMemberId !== actor.memberId || !this.isRecordOwnerValid(record)) {
      throw new PortalError(404, '设备不存在')
    }
    return record
  }

  /** Check what level of access an active member has on a given device (`none`, `read`, or `control`). */
  memberPermission(memberId: string, record: LanDeviceRecord): 'none' | 'read' | 'control' {
    if (!this.members.isActiveMember(memberId) || !this.isRecordOwnerValid(record)) return 'none'
    const { access } = record
    switch (access.scope) {
      case 'private':
        return access.ownerMemberId === memberId ? 'control' : 'none'
      case 'household': {
        const canControl = access.controllers ? access.controllers.includes(memberId) : access.allowControlForAll !== false
        if (canControl) return 'control'
        const canRead = access.readers ? access.readers.includes(memberId) : true
        return canRead ? 'read' : 'none'
      }
      case 'shared':
        if (access.controllers.includes(memberId)) return 'control'
        if (access.readers.includes(memberId)) return 'read'
        return 'none'
    }
  }

  /** Resolve the single active member who owns a `voice` surface device (voice ingress requires unambiguous private ownership). */
  voiceSurfaceMember(deviceId: string): string | undefined {
    const record = this.store.get(KV.devices.record(deviceId))
    if (!record || !record.surfaces.includes('voice') || record.access.scope !== 'private') return undefined
    if (!this.isRecordOwnerValid(record)) return undefined
    return record.access.ownerMemberId
  }

  hasVoiceSurface(deviceId: string): boolean {
    const record = this.store.get(KV.devices.record(deviceId))
    return !!record && record.kind === 'inbound-ws' && record.surfaces.includes('voice') && this.isRecordOwnerValid(record)
  }

  isOnline(record: LanDeviceRecord): boolean {
    if (!this.isRecordOwnerValid(record)) return false
    if (record.kind === 'inbound-ws') return this.inboundConnections.has(record.id)
    if (record.outbound?.mdnsKey) return this.discovered.has(record.outbound.mdnsKey)
    return true
  }

  private toView(record: LanDeviceRecord, forMemberId?: string): LanDeviceView {
    const permission = forMemberId ? this.memberPermission(forMemberId, record) : 'control'
    const showPending = !forMemberId || (record.access.scope === 'private' && record.access.ownerMemberId === forMemberId)
    const endpoint = record.kind === 'outbound-http-mcp' && !forMemberId ? record.outbound?.url : undefined
    return {
      id: record.id,
      displayName: record.displayName,
      kind: record.kind,
      status: record.status,
      online: this.isOnline(record),
      surfaces: record.surfaces,
      accessScope: record.access.scope,
      ...(record.access.scope === 'private' && !forMemberId ? { ownerMemberId: record.access.ownerMemberId } : {}),
      canControl: permission === 'control',
      ...(endpoint ? { endpoint } : {}),
      approvedTools: record.approvedTools
        .filter(tool => permission === 'control' || tool.readOnly === true)
        .map(tool => ({ name: tool.name, description: tool.description, readOnly: !!tool.readOnly })),
      pendingToolsCount: showPending ? (record.pendingTools?.length ?? 0) : 0,
      ...(showPending && record.pendingTools?.length
        ? { pendingTools: record.pendingTools.map(tool => ({ name: tool.name, description: tool.description, readOnly: !!tool.readOnly })) }
        : {}),
      ...(record.lastSeenAt ? { lastSeenAt: record.lastSeenAt } : {}),
    }
  }

  private allRecords(): LanDeviceRecord[] {
    return this.store.keys(KV.devices.record)
      .map(keyName => this.store.get(keyName))
      .filter((record): record is LanDeviceRecord => record !== undefined)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /** Views for a member's personal space (includes their private devices + household/shared devices accessible to them). */
  listForMember(memberId: string): LanDeviceView[] {
    if (!this.members.isActiveMember(memberId)) return []
    return this.allRecords()
      .filter(record => this.memberPermission(memberId, record) !== 'none')
      .map(record => this.toView(record, memberId))
  }

  /** Full operator view of all registered devices + mDNS-discovered LAN peers. */
  operatorOverview(): { serverId: string; devices: LanDeviceView[]; discovered: DiscoveredApplianceView[] } {
    const records = this.allRecords()
    const byMdns = new Map<string, string>()
    for (const rec of records) {
      if (rec.outbound?.mdnsKey) byMdns.set(rec.outbound.mdnsKey, rec.id)
    }
    const discovered: DiscoveredApplianceView[] = [...this.discovered.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(peer => ({
        key: peer.key,
        name: peer.name,
        type: peer.type,
        host: peer.host,
        port: peer.port,
        addresses: peer.addresses,
        txt: peer.txt,
        seenAt: peer.seenAt,
        ...(byMdns.has(peer.key) ? { onboardedDeviceId: byMdns.get(peer.key)! } : {}),
      }))
    return {
      serverId: this.serverId,
      devices: records.map(rec => this.toView(rec)),
      discovered,
    }
  }

  /** Return authorized devices that expose at least one approved MCP tool to `memberId` (for AI Agent tool injection). */
  callableToolsForMember(memberId: string): {
    deviceId: string
    displayName: string
    accessScope: 'private' | 'household' | 'shared'
    online: boolean
    tools: readonly DeviceMcpTool[]
  }[] {
    if (!this.members.isActiveMember(memberId)) return []
    const out: {
      deviceId: string
      displayName: string
      accessScope: 'private' | 'household' | 'shared'
      online: boolean
      tools: readonly DeviceMcpTool[]
    }[] = []
    for (const record of this.allRecords()) {
      const perm = this.memberPermission(memberId, record)
      if (perm === 'none') continue
      const tools = record.approvedTools.filter(tool => perm === 'control' || tool.readOnly === true)
      if (!tools.length) continue
      out.push({
        deviceId: record.id,
        displayName: record.displayName,
        accessScope: record.access.scope,
        online: this.isOnline(record),
        tools,
      })
    }
    return out
  }

  /** Host-enforced MCP tool invocation on behalf of `memberId`. Rejects unauthorized, unapproved, offline, or invalid calls. */
  async callToolForMember(
    memberId: string,
    deviceId: string,
    toolName: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<{ deviceId: string; displayName: string; tool: string; result: unknown }> {
    if (!this.members.isActiveMember(memberId)) {
      throw new Error('Member account is inactive or unauthorized')
    }
    const record = this.store.get(KV.devices.record(deviceId))
    const perm = record ? this.memberPermission(memberId, record) : 'none'
    // Return identical not-found error for non-existent and unauthorized devices so models cannot probe cross-tenant IDs.
    if (!record || perm === 'none') {
      throw new Error(`Unknown or inaccessible LAN device: ${deviceId}`)
    }
    const tool = record.approvedTools.find(item => item.name === toolName)
    if (!tool) {
      const isPending = record.pendingTools?.some(item => item.name === toolName)
      throw new Error(isPending
        ? `Tool "${toolName}" on ${record.displayName} is pending owner/operator approval`
        : `Tool "${toolName}" is not available on ${record.displayName}`)
    }
    if (perm === 'read' && tool.readOnly !== true) {
      throw new Error(`Member has read-only access to ${record.displayName} and cannot invoke "${toolName}"`)
    }
    const validatedArgs = validateDeviceToolArgs(tool, rawArgs)
    let rawResult: unknown
    if (record.kind === 'inbound-ws') {
      const conn = this.inboundConnections.get(record.id)
      if (!conn) throw new Error(`LAN device "${record.displayName}" (${record.id}) is currently offline`)
      rawResult = await conn.callTool(tool.name, validatedArgs, signal)
    } else {
      if (!record.outbound?.url) throw new Error(`LAN device "${record.displayName}" has no configured MCP endpoint`)
      rawResult = await this.httpMcp().callTool(
        { url: record.outbound.url, ...(record.outbound.bearerToken ? { bearerToken: record.outbound.bearerToken } : {}) },
        tool.name,
        validatedArgs,
        signal,
      )
    }
    return {
      deviceId: record.id,
      displayName: record.displayName,
      tool: tool.name,
      result: summarizeToolOutput(rawResult),
    }
  }

  private householdAmbientPermission(record: LanDeviceRecord): 'none' | 'read' | 'control' {
    if (record.status !== 'active' || record.access.scope !== 'household' || record.surfaces.includes('pineacam')) {
      return 'none'
    }
    if (record.access.readers !== undefined) return 'none'
    const canControl = record.access.controllers === undefined && record.access.allowControlForAll !== false
    return canControl ? 'control' : 'read'
  }

  /** Return active `household`-scope non-camera LAN appliances and their admin-approved MCP tools (never private/shared devices). */
  callableHouseholdTools(): {
    deviceId: string
    displayName: string
    online: boolean
    tools: readonly DeviceMcpTool[]
  }[] {
    const out: { deviceId: string; displayName: string; online: boolean; tools: readonly DeviceMcpTool[] }[] = []
    for (const record of this.allRecords()) {
      const perm = this.householdAmbientPermission(record)
      if (perm === 'none') continue
      const tools = record.approvedTools.filter(tool => perm === 'control' || tool.readOnly === true)
      if (!tools.length) continue
      out.push({
        deviceId: record.id,
        displayName: record.displayName,
        online: this.isOnline(record),
        tools,
      })
    }
    return out
  }

  /** Invoke an admin-approved MCP tool on an active `household`-scope appliance (strictly rejects private/shared/camera devices). */
  async callHouseholdTool(
    deviceId: string,
    toolName: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<{ deviceId: string; displayName: string; tool: string; result: unknown }> {
    const record = this.store.get(KV.devices.record(deviceId))
    const perm = record ? this.householdAmbientPermission(record) : 'none'
    if (!record || perm === 'none') {
      throw new Error(`Unknown or inaccessible household device: ${deviceId}`)
    }
    const tool = record.approvedTools.find(item => item.name === toolName)
    if (!tool) {
      const isPending = record.pendingTools?.some(item => item.name === toolName)
      throw new Error(isPending
        ? `Tool "${toolName}" on ${record.displayName} is pending operator approval`
        : `Tool "${toolName}" is not available on ${record.displayName}`)
    }
    if (perm === 'read' && tool.readOnly !== true) {
      throw new Error(`Ambient household access to ${record.displayName} is read-only and cannot invoke "${toolName}"`)
    }
    const validatedArgs = validateDeviceToolArgs(tool, rawArgs)
    let rawResult: unknown
    if (record.kind === 'inbound-ws') {
      const conn = this.inboundConnections.get(record.id)
      if (!conn) throw new Error(`Household device "${record.displayName}" (${record.id}) is currently offline`)
      rawResult = await conn.callTool(tool.name, validatedArgs, signal)
    } else {
      if (!record.outbound?.url) throw new Error(`Household device "${record.displayName}" has no configured MCP endpoint`)
      rawResult = await this.httpMcp().callTool(
        { url: record.outbound.url, ...(record.outbound.bearerToken ? { bearerToken: record.outbound.bearerToken } : {}) },
        tool.name,
        validatedArgs,
        signal,
      )
    }
    return {
      deviceId: record.id,
      displayName: record.displayName,
      tool: tool.name,
      result: summarizeToolOutput(rawResult),
    }
  }

  close(): void {
    this.stopDiscovery()
    for (const [, pending] of this.pairings) pending.cancel()
    this.pairings.clear()
    for (const [, conn] of this.inboundConnections) conn.close('registry shutting down')
    this.inboundConnections.clear()
  }
}
