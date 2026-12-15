/**
 * Decoupled LAN service discovery (mDNS / DNS-SD) for advertising CoNest endpoints and browsing peer LAN devices/appliances.
 * Pure network layer: knows nothing about members, tickets, audio streams, or tool permissions.
 */
import { Bonjour, type Browser, type Service } from 'bonjour-service'

export type LanProtocol = 'tcp' | 'udp'

export interface LanServiceSpec {
  readonly name: string
  /** RFC 6763 service name (`conest`, `mcp`, `home-assistant`) or full DNS-SD type (`_conest._tcp.local.`). */
  readonly type: string
  readonly protocol?: LanProtocol
  readonly port: number
  readonly host?: string
  readonly addresses?: readonly string[]
  readonly subtypes?: readonly string[]
  readonly txt?: Readonly<Record<string, string>>
  readonly disableIPv6?: boolean
}

export interface LanWatchQuery {
  readonly type: string
  readonly protocol?: LanProtocol
  readonly subtypes?: readonly string[]
}

export interface LanDiscoveredPeer {
  /** Canonical lowercase identity (`<fqdn>` or `<name>.<type>.<protocol>`). */
  readonly key: string
  readonly name: string
  readonly type: string
  readonly protocol: LanProtocol
  readonly fqdn: string
  readonly host: string
  readonly port: number
  readonly addresses: readonly string[]
  readonly txt: Readonly<Record<string, string>>
  readonly seenAt: number
}

export interface LanPeerEvent {
  readonly kind: 'up' | 'updated' | 'down'
  readonly peer: LanDiscoveredPeer
}

export interface LanDiscovery {
  /** Advertise a local endpoint on the LAN; returns an idempotent unpublish callback that sends Goodbye records. */
  publish(spec: LanServiceSpec): Promise<() => Promise<void>>
  /** Subscribe to LAN services of `query.type`; emits current matching peers immediately and returns an unsubscribe disposer. */
  watch(query: LanWatchQuery, listener: (event: LanPeerEvent) => void): () => void
  /** Snapshot currently known peers (optionally filtered by normalized service type). */
  peers(type?: string): LanDiscoveredPeer[]
  /** Unpublish all local advertisements, stop active watchers, and release network sockets. */
  close(): Promise<void>
}

const SERVICE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?$/
const TXT_KEY = /^[A-Za-z0-9_-]{1,32}$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g

/** Parse `conest`, `_conest._tcp`, or `_conest._tcp.local.` into `{ type: 'conest', protocol: 'tcp' }`. */
export function normalizeLanType(raw: string, fallbackProtocol: LanProtocol = 'tcp'): { type: string; protocol: LanProtocol } {
  const trimmed = raw.trim().toLowerCase().replace(/\.local\.?$/, '').replace(/\.$/, '')
  const match = /^_?([a-z0-9-]+)(?:\._(tcp|udp))?$/.exec(trimmed)
  if (!match) throw new Error(`Invalid mDNS service type: ${raw}`)
  const type = match[1]!
  const protocol = (match[2] as LanProtocol | undefined) ?? fallbackProtocol
  if (!SERVICE_NAME.test(type)) throw new Error(`mDNS service name must be 1-15 ASCII letters, digits, or hyphens: ${raw}`)
  return { type, protocol }
}

/** Format a normalized service type as `_type._tcp.local.`. */
export function formatDnsSdType(raw: string, fallbackProtocol: LanProtocol = 'tcp'): string {
  const { type, protocol } = normalizeLanType(raw, fallbackProtocol)
  return `_${type}._${protocol}.local.`
}

/** Validate and sanitize DNS-SD TXT key-value metadata so entries stay within RFC 6763 limits and free of control bytes. */
export function sanitizeLanTxt(txt: Readonly<Record<string, string>> | undefined): Record<string, string> {
  if (!txt) return {}
  const out: Record<string, string> = {}
  let totalBytes = 0
  for (const [rawKey, rawValue] of Object.entries(txt)) {
    const key = rawKey.trim()
    if (!TXT_KEY.test(key)) throw new Error(`Invalid mDNS TXT key: ${rawKey}`)
    const value = String(rawValue ?? '').replace(CONTROL_CHARS, '').trim()
    const entryBytes = Buffer.byteLength(`${key}=${value}`, 'utf8')
    if (entryBytes > 255) throw new Error(`mDNS TXT entry exceeds 255 bytes: ${key}`)
    totalBytes += entryBytes + 1
    if (totalBytes > 1024) throw new Error('mDNS TXT record exceeds 1024 bytes')
    out[key] = value
  }
  return out
}

function parseIncomingTxt(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!TXT_KEY.test(key)) continue
    if (typeof value === 'string') out[key] = value.replace(CONTROL_CHARS, '').slice(0, 240)
    else if (Buffer.isBuffer(value)) out[key] = value.toString('utf8').replace(CONTROL_CHARS, '').slice(0, 240)
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = String(value)
  }
  return out
}

function peerSignature(peer: LanDiscoveredPeer): string {
  return JSON.stringify([peer.host, peer.port, peer.addresses, peer.txt])
}

/** Production mDNS / DNS-SD implementation backed by `bonjour-service` (lazy socket creation: idle until used). */
export class BonjourLanDiscovery implements LanDiscovery {
  private bonjour?: Bonjour
  private closed = false
  private readonly published = new Map<string, Service>()
  private readonly selfFqdns = new Set<string>()
  private readonly watchers = new Map<string, {
    browser: Browser
    peers: Map<string, LanDiscoveredPeer>
    listeners: Set<(event: LanPeerEvent) => void>
  }>()

  constructor(private readonly options: {
    now?: () => number
    onError?: (error: unknown) => void
    includeSelf?: boolean
  } = {}) {}

  private readonly now = () => (this.options.now ?? Date.now)()

  private client(): Bonjour {
    if (this.closed) throw new Error('LAN discovery is closed')
    return this.bonjour ??= new Bonjour({}, (error: unknown) => { this.options.onError?.(error) })
  }

  async publish(spec: LanServiceSpec): Promise<() => Promise<void>> {
    if (this.closed) throw new Error('LAN discovery is closed')
    const name = spec.name.trim()
    if (!name || Buffer.byteLength(name, 'utf8') > 63) throw new Error('mDNS service instance name must be 1-63 UTF-8 bytes')
    if (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535) throw new Error(`Invalid mDNS service port: ${spec.port}`)
    const { type, protocol } = normalizeLanType(spec.type, spec.protocol)
    const txt = sanitizeLanTxt(spec.txt)
    const service = this.client().publish({
      name,
      type,
      protocol,
      port: spec.port,
      ...(spec.host ? { host: spec.host } : {}),
      ...(spec.subtypes?.length ? { subtypes: [...spec.subtypes] } : {}),
      ...(Object.keys(txt).length ? { txt } : {}),
      disableIPv6: spec.disableIPv6 ?? false,
      probe: false,
    })
    const fqdn = (service.fqdn || `${name}._${type}._${protocol}.local.`).toLowerCase()
    this.published.set(fqdn, service)
    this.selfFqdns.add(fqdn)
    let stopped = false
    return async () => {
      if (stopped) return
      stopped = true
      this.published.delete(fqdn)
      this.selfFqdns.delete(fqdn)
      await new Promise<void>(resolve => {
        if (service.destroyed || !service.published && !service.activated) { resolve(); return }
        service.stop(() => resolve())
      })
    }
  }

  watch(query: LanWatchQuery, listener: (event: LanPeerEvent) => void): () => void {
    if (this.closed) return () => {}
    const { type, protocol } = normalizeLanType(query.type, query.protocol)
    const subtypes = query.subtypes?.length ? [...query.subtypes].sort() : undefined
    const watchKey = `${type}:${protocol}:${subtypes?.join(',') ?? ''}`
    let group = this.watchers.get(watchKey)
    if (!group) {
      const peers = new Map<string, LanDiscoveredPeer>()
      const listeners = new Set<(event: LanPeerEvent) => void>()
      const toPeer = (service: Service): LanDiscoveredPeer | undefined => {
        const fqdn = (service.fqdn || `${service.name}._${type}._${protocol}.local.`).toLowerCase()
        if (!this.options.includeSelf && this.selfFqdns.has(fqdn)) return undefined
        const addresses = [...new Set([
          ...(Array.isArray(service.addresses) ? service.addresses : []),
          ...(service.referer?.address ? [service.referer.address] : []),
        ].filter(Boolean))].sort()
        return {
          key: fqdn,
          name: service.name,
          type,
          protocol,
          fqdn,
          host: service.host || addresses[0] || 'localhost',
          port: service.port,
          addresses,
          txt: parseIncomingTxt(service.txt),
          seenAt: this.now(),
        }
      }
      const upsert = (service: Service) => {
        const peer = toPeer(service)
        if (!peer || !peer.port) return
        const previous = peers.get(peer.key)
        if (previous && peerSignature(previous) === peerSignature(peer)) return
        peers.set(peer.key, peer)
        const event: LanPeerEvent = { kind: previous ? 'updated' : 'up', peer }
        for (const notify of [...listeners]) notify(event)
      }
      const browser = this.client().find({ type, protocol, ...(subtypes ? { subtypes } : {}) })
      browser.on('up', upsert)
      browser.on('txt-update', next => upsert(next))
      browser.on('srv-update', next => upsert(next))
      browser.on('down', service => {
        const fqdn = (service.fqdn || `${service.name}._${type}._${protocol}.local.`).toLowerCase()
        const existing = peers.get(fqdn)
        if (!existing) return
        peers.delete(fqdn)
        const event: LanPeerEvent = { kind: 'down', peer: { ...existing, seenAt: this.now() } }
        for (const notify of [...listeners]) notify(event)
      })
      group = { browser, peers, listeners }
      this.watchers.set(watchKey, group)
    }
    group.listeners.add(listener)
    for (const peer of group.peers.values()) listener({ kind: 'up', peer })
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.watchers.get(watchKey)
      if (!current) return
      current.listeners.delete(listener)
      if (current.listeners.size === 0) {
        current.browser.stop()
        this.watchers.delete(watchKey)
      }
    }
  }

  peers(type?: string): LanDiscoveredPeer[] {
    const filter = type ? normalizeLanType(type).type : undefined
    const merged = new Map<string, LanDiscoveredPeer>()
    for (const group of this.watchers.values()) {
      for (const peer of group.peers.values()) {
        if (!filter || peer.type === filter) merged.set(peer.key, peer)
      }
    }
    return [...merged.values()]
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const group of this.watchers.values()) group.browser.stop()
    this.watchers.clear()
    this.published.clear()
    this.selfFqdns.clear()
    const bonjour = this.bonjour
    this.bonjour = undefined
    if (!bonjour) return
    await new Promise<void>(resolve => {
      bonjour.unpublishAll(() => { bonjour.destroy(() => resolve()) })
    })
  }
}

interface MemoryAdvertisement {
  readonly owner: MemoryLanDiscovery
  readonly peer: LanDiscoveredPeer
  readonly subtypes: ReadonlySet<string>
}

/**
 * Deterministic in-memory virtual LAN multicast bus for `pnpm test:offline` and unit tests.
 * Multiple nodes (CoNest server, voice terminal, smart home hubs) can publish, change IP/port, and watch each other without UDP sockets.
 */
export class MemoryLanNetwork {
  private readonly records = new Map<string, MemoryAdvertisement>()
  private readonly nodes = new Set<MemoryLanDiscovery>()

  constructor(private readonly now: () => number = Date.now) {}

  createNode(options: { defaultAddresses?: readonly string[]; defaultHost?: string; includeSelf?: boolean } = {}): MemoryLanDiscovery {
    const node = new MemoryLanDiscovery(this, this.now, options)
    this.nodes.add(node)
    return node
  }

  /** @internal */
  upsert(owner: MemoryLanDiscovery, spec: LanServiceSpec, defaultHost: string, defaultAddresses: readonly string[]): string {
    const name = spec.name.trim()
    if (!name || Buffer.byteLength(name, 'utf8') > 63) throw new Error('mDNS service instance name must be 1-63 UTF-8 bytes')
    if (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535) throw new Error(`Invalid mDNS service port: ${spec.port}`)
    const { type, protocol } = normalizeLanType(spec.type, spec.protocol)
    const txt = sanitizeLanTxt(spec.txt)
    const fqdn = `${name}._${type}._${protocol}.local.`.toLowerCase()
    const addresses = [...(spec.addresses?.length ? spec.addresses : defaultAddresses)]
    const peer: LanDiscoveredPeer = {
      key: fqdn,
      name,
      type,
      protocol,
      fqdn,
      host: spec.host || defaultHost,
      port: spec.port,
      addresses,
      txt,
      seenAt: this.now(),
    }
    const previous = this.records.get(fqdn)
    const entry: MemoryAdvertisement = { owner, peer, subtypes: new Set(spec.subtypes ?? []) }
    this.records.set(fqdn, entry)
    for (const node of this.nodes) node._notify(entry, previous ? 'updated' : 'up')
    return fqdn
  }

  /** @internal */
  remove(owner: MemoryLanDiscovery, fqdn: string): void {
    const current = this.records.get(fqdn)
    if (!current || current.owner !== owner) return
    this.records.delete(fqdn)
    const down: MemoryAdvertisement = { ...current, peer: { ...current.peer, seenAt: this.now() } }
    for (const node of this.nodes) node._notify(down, 'down')
  }

  /** @internal */
  matching(reader: MemoryLanDiscovery, includeSelf: boolean, type: string, protocol: LanProtocol, subtypes?: readonly string[]): LanDiscoveredPeer[] {
    const result: LanDiscoveredPeer[] = []
    for (const entry of this.records.values()) {
      if (!includeSelf && entry.owner === reader) continue
      if (entry.peer.type !== type || entry.peer.protocol !== protocol) continue
      if (subtypes?.length && !subtypes.every(sub => entry.subtypes.has(sub))) continue
      result.push(entry.peer)
    }
    return result
  }

  /** @internal */
  detach(node: MemoryLanDiscovery): void {
    this.nodes.delete(node)
    for (const [fqdn, entry] of [...this.records]) {
      if (entry.owner === node) this.remove(node, fqdn)
    }
  }
}

/** In-process discovery node used to test LAN peers without network broadcasts. */
export class MemoryLanDiscovery implements LanDiscovery {
  private closed = false
  private readonly owned = new Set<string>()
  private readonly watchers = new Set<{
    type: string
    protocol: LanProtocol
    subtypes?: readonly string[]
    known: Map<string, LanDiscoveredPeer>
    listener: (event: LanPeerEvent) => void
  }>()

  constructor(
    private readonly network: MemoryLanNetwork = new MemoryLanNetwork(),
    _now: () => number = Date.now,
    private readonly options: { defaultAddresses?: readonly string[]; defaultHost?: string; includeSelf?: boolean } = {},
  ) {}

  async publish(spec: LanServiceSpec): Promise<() => Promise<void>> {
    if (this.closed) throw new Error('LAN discovery is closed')
    const fqdn = this.network.upsert(
      this,
      spec,
      this.options.defaultHost ?? '127.0.0.1',
      this.options.defaultAddresses ?? ['127.0.0.1'],
    )
    this.owned.add(fqdn)
    let stopped = false
    return async () => {
      if (stopped) return
      stopped = true
      this.owned.delete(fqdn)
      this.network.remove(this, fqdn)
    }
  }

  /** Simulate DHCP IP/port or TXT change on an already-published service in tests. */
  async updatePublished(spec: LanServiceSpec): Promise<void> {
    if (this.closed) throw new Error('LAN discovery is closed')
    const fqdn = this.network.upsert(
      this,
      spec,
      this.options.defaultHost ?? '127.0.0.1',
      this.options.defaultAddresses ?? ['127.0.0.1'],
    )
    this.owned.add(fqdn)
  }

  watch(query: LanWatchQuery, listener: (event: LanPeerEvent) => void): () => void {
    if (this.closed) return () => {}
    const { type, protocol } = normalizeLanType(query.type, query.protocol)
    const subtypes = query.subtypes?.length ? [...query.subtypes] : undefined
    const known = new Map<string, LanDiscoveredPeer>()
    for (const peer of this.network.matching(this, !!this.options.includeSelf, type, protocol, subtypes)) {
      known.set(peer.key, peer)
      listener({ kind: 'up', peer })
    }
    const watcher = { type, protocol, ...(subtypes ? { subtypes } : {}), known, listener }
    this.watchers.add(watcher)
    return () => { this.watchers.delete(watcher) }
  }

  peers(type?: string): LanDiscoveredPeer[] {
    const filter = type ? normalizeLanType(type).type : undefined
    const merged = new Map<string, LanDiscoveredPeer>()
    for (const watcher of this.watchers) {
      for (const peer of watcher.known.values()) {
        if (!filter || peer.type === filter) merged.set(peer.key, peer)
      }
    }
    return [...merged.values()]
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.watchers.clear()
    this.owned.clear()
    this.network.detach(this)
  }

  /** @internal */
  _notify(entry: MemoryAdvertisement, kind: 'up' | 'updated' | 'down'): void {
    if (this.closed || (!this.options.includeSelf && entry.owner === this)) return
    for (const watcher of [...this.watchers]) {
      if (entry.peer.type !== watcher.type || entry.peer.protocol !== watcher.protocol) continue
      if (watcher.subtypes?.length && !watcher.subtypes.every(sub => entry.subtypes.has(sub))) continue
      if (kind === 'down') {
        if (!watcher.known.has(entry.peer.key)) continue
        watcher.known.delete(entry.peer.key)
        watcher.listener({ kind: 'down', peer: entry.peer })
      } else {
        const prev = watcher.known.get(entry.peer.key)
        if (prev && peerSignature(prev) === peerSignature(entry.peer)) continue
        watcher.known.set(entry.peer.key, entry.peer)
        watcher.listener({ kind: prev ? 'updated' : 'up', peer: entry.peer })
      }
    }
  }
}
