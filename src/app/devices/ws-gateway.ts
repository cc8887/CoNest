/**
 * Standalone LAN HTTP/HTTPS + WebSocket gateway (`/lan/ws` & `/lan/info`).
 * Keeps DSH management (`:3088`) strictly loopback-isolated while multiplexing:
 *   1. mDNS advertisement (`_conest._tcp.local.`) via `LanDiscovery`
 *   2. 6-digit device pairing & bearer-token authentication via `DeviceRegistry`
 *   3. Device-side MCP JSON-RPC 2.0 (`type: "mcp"`, `tools/list` & `tools/call`) over WebSocket
 *   4. Decoupled binary audio / control stream forwarding to optional surface subscribers (such as `VoiceSurface`)
 */
import { X509Certificate, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { isIP } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import type { LanDiscovery } from '../../infra/lan-discovery.ts'
import type { HealthEntry } from '../../infra/health.ts'
import type { DeviceRegistry, InboundDeviceConnection } from './registry.ts'
import type { DeviceSurface } from './types.ts'
import type { CamSession, PineacamGateway } from './pineacam.ts'
import type { HarnessMcpBridge } from './harness-mcp.ts'
import type { FormulaIngress } from './formula-ingress.ts'
import type { DeviceEventIngress } from './event-ingress.ts'
import { isValidEventTypeSlug } from '../../ingress/device-events.ts'

export interface LanGatewayConfig {
  readonly host: string
  readonly port: number
  readonly serviceName?: string
  readonly advertise?: boolean
  readonly certFile?: string
  readonly keyFile?: string
}

export type VoiceOrbState = 'connecting' | 'listening' | 'thinking' | 'turn_complete' | 'error'

export interface LanVoiceSession {
  readonly deviceId: string
  sendVoiceState(state: VoiceOrbState): void
  sendSubtitle(text: string): void
  sendToolProgress(text: string): void
  sendSpeakerLabel(label: string): void
  sendVoicePickup(url: string, qr?: string): void
  sendPcmFrame(pcm16kMonoLe: Buffer): boolean
}

export interface VoiceSessionCallbacks {
  onFormat?(format: { encoding: string; rate: number; channels: number }): void
  onPcmFrame?(pcm16kMonoLe: Buffer): void
  onInterrupt?(): void
  onClose?(): void
}

export type VoiceSessionSubscriber = (session: LanVoiceSession) => VoiceSessionCallbacks | undefined

interface PendingRpc {
  readonly kind: 'tools/list' | 'tools/call'
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

const MAX_CONTROL_CHARS = 32_768
const MAX_PCM_FRAME_BYTES = 64_000
const RPC_TIMEOUT_MS = 10_000

function extractBearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header === 'string' && /^Bearer\s+\S+$/i.test(header.trim())) {
    return header.trim().replace(/^Bearer\s+/i, '').trim()
  }
  return undefined
}

function certFingerprintHex(certPem: Buffer): string | undefined {
  try {
    const x509 = new X509Certificate(certPem)
    return createHash('sha256').update(x509.raw).digest('hex').slice(0, 32)
  } catch {
    return undefined
  }
}

/** Runs the paired LAN WebSocket transport and binds its audio surface independently of MCP. */
export class LanGatewayServer {
  private server?: Server
  private wss?: WebSocketServer
  private unpublishMdns?: () => Promise<void>
  private listenPort?: number
  private fingerprint?: string
  private voiceSubscriber?: VoiceSessionSubscriber
  private readonly sockets = new Set<WebSocket>()
  private readonly voiceBindings = new Map<WebSocket, () => void>()

  constructor(
    private readonly registry: DeviceRegistry,
    private readonly config: LanGatewayConfig,
    private readonly options: {
      discovery?: LanDiscovery
      health?: HealthEntry
      rpcTimeoutMs?: number
      pineacam?: PineacamGateway
      harnessMcp?: HarnessMcpBridge
      formulaIngress?: FormulaIngress
      deviceEvents?: DeviceEventIngress
      /** Dedicated USB listener for an existing camera. No pairing or other device profiles. */
      pairedPineacamOnly?: boolean
    } = {},
  ) {}

  get port(): number | undefined { return this.listenPort }
  get certFingerprint(): string | undefined { return this.fingerprint }
  get url(): string | undefined {
    if (this.listenPort === undefined) return undefined
    const scheme = this.config.certFile ? 'wss' : 'ws'
    const rawHost = this.config.host === '0.0.0.0' ? '127.0.0.1' : this.config.host === '::' ? '::1' : this.config.host
    const host = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost
    return `${scheme}://${host}:${this.listenPort}/lan/ws`
  }

  /** Register the decoupled voice surface subscriber; returns an unregister callback. */
  subscribeVoice(subscriber: VoiceSessionSubscriber): () => void {
    this.voiceSubscriber = subscriber
    this.refreshVoice()
    return () => {
      if (this.voiceSubscriber !== subscriber) return
      this.voiceSubscriber = undefined
      this.refreshVoice()
    }
  }

  refreshVoice(): void { for (const bind of this.voiceBindings.values()) bind() }

  async start(): Promise<void> {
    const { host, port, certFile, keyFile } = this.config
    if (!host || (!isIP(host) && host !== 'localhost')) {
      throw new Error(`LAN gateway requires a valid listen IP (got "${host}")`)
    }
    if (!!certFile !== !!keyFile) {
      throw new Error('LAN gateway requires both TLS certificate and key files when TLS is configured')
    }
    const cert = certFile ? readFileSync(certFile) : undefined
    const key = keyFile ? readFileSync(keyFile) : undefined
    this.fingerprint = cert ? certFingerprintHex(cert) : undefined

    const onHttp = (req: IncomingMessage, res: ServerResponse) => { this.handleHttp(req, res) }
    const server = this.server = cert && key ? createHttpsServer({ cert, key }, onHttp) : createServer(onHttp)
    server.requestTimeout = 50_000
    server.headersTimeout = 10_000

    const wss = this.wss = new WebSocketServer({ noServer: true, maxPayload: 131_072 })
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== '/lan/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, ws => {
        wss.emit('connection', ws, req)
      })
    })
    wss.on('connection', (ws, req) => { this.handleSocket(ws, req) })

    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error)
      server.once('error', failed)
      server.listen(port, host, () => {
        server.off('error', failed)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('LAN gateway failed to acquire listen port')
    this.listenPort = address.port

    if (this.options.discovery && this.config.advertise !== false) {
      const serviceName = (this.config.serviceName?.trim() || `CoNest-${this.registry.serverId.slice(-6)}`).slice(0, 60)
      this.unpublishMdns = await this.options.discovery.publish({
        name: serviceName,
        type: 'conest',
        protocol: 'tcp',
        port: address.port,
        ...(isIP(host) && host !== '0.0.0.0' && host !== '::' ? { addresses: [host] } : {}),
        txt: {
          v: '1',
          sid: this.registry.serverId,
          path: '/lan/ws',
          tls: cert ? '1' : '0',
          ...(this.fingerprint ? { fp: this.fingerprint } : {}),
        },
      })
    }
    this.options.health?.set({
      state: 'ready',
      detail: `Listening on ${host}:${address.port}${this.unpublishMdns ? ' (mDNS _conest._tcp active)' : ''}`,
    })
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (this.options.harnessMcp && url.pathname === '/lan/mcp') {
      void this.options.harnessMcp.handleMcpHttp(req, res)
      return
    }
    if (this.options.harnessMcp && url.pathname.startsWith('/lan/tools/')) {
      const toolName = url.pathname.slice('/lan/tools/'.length)
      if (/^[A-Za-z0-9._-]{1,64}$/.test(toolName)) {
        void this.options.harnessMcp.handleDirectToolHttp(req, res, toolName)
        return
      }
    }
    if (this.options.formulaIngress && url.pathname === '/lan/stream/formula') {
      void this.options.formulaIngress.handleFrameHttp(req, res)
      return
    }
    if (this.options.formulaIngress && url.pathname === '/lan/stream/formula/flush') {
      void this.options.formulaIngress.handleFlushHttp(req, res)
      return
    }
    if (this.options.formulaIngress && url.pathname === '/lan/events/formula') {
      void this.options.formulaIngress.handleEventHttp(req, res)
      return
    }
    if (this.options.deviceEvents && url.pathname === '/lan/events') {
      void this.options.deviceEvents.handleEventHttp(req, res)
      return
    }
    if (this.options.deviceEvents && url.pathname.startsWith('/lan/events/')) {
      const eventType = url.pathname.slice('/lan/events/'.length)
      if (isValidEventTypeSlug(eventType)) {
        void this.options.deviceEvents.handleEventHttp(req, res, eventType)
        return
      }
    }
    if (this.options.pineacam && this.config.certFile && req.method === 'POST' && req.url === '/lan/frames') {
      void this.options.pineacam.upload(req, res, () => {
        const record = this.registry.authenticateInboundToken(extractBearer(req))
        return record?.surfaces.includes('pineacam') ? record.id : undefined
      })
      return
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/lan/info') {
      const body = JSON.stringify({
        service: 'conest-lan',
        version: 1,
        serverId: this.registry.serverId,
        wsPath: '/lan/ws',
        ...(this.options.harnessMcp ? { mcpPath: '/lan/mcp' } : {}),
        ...(this.options.deviceEvents ? { eventPath: '/lan/events' } : {}),
        ...(this.options.formulaIngress?.enabled ? { formulaStreamPath: '/lan/stream/formula' } : {}),
        ...(this.options.formulaIngress ? { formulaEventPath: '/lan/events/formula' } : {}),
        tls: !!this.config.certFile,
        ...(this.fingerprint ? { certFingerprint: this.fingerprint } : {}),
      })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(req.method === 'HEAD' ? '' : body)
      return
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: 'Not Found' }))
  }

  private handleSocket(ws: WebSocket, req: IncomingMessage): void {
    const cam = req.headers['x-conest-profile'] === 'pineacam-v1'
    if (this.options.pairedPineacamOnly && (!cam || !extractBearer(req))) {
      ws.close(4401, 'Paired camera required')
      return
    }
    if (cam && (!this.config.certFile || !this.options.pineacam)) {
      ws.send(JSON.stringify({ type: 'av.error', code: 'unavailable' }))
      ws.close(4403, 'CAM disabled')
      return
    }
    this.sockets.add(ws)
    let camera: CamSession | undefined
    let authenticatedId: string | undefined
    let detachRegistry: (() => void) | undefined
    let cancelPairing: (() => void) | undefined
    let voiceCallbacks: VoiceSessionCallbacks | undefined
    let voiceGeneration = 0
    let voiceFormat: Parameters<NonNullable<VoiceSessionCallbacks['onFormat']>>[0] | undefined
    let nextRpcId = 1
    const pendingRpcs = new Map<number, PendingRpc>()

    const sendJson = (payload: Record<string, unknown>): boolean => {
      if (ws.readyState !== WebSocket.OPEN) return false
      ws.send(JSON.stringify(payload))
      return true
    }

    const bindVoice = () => {
      const generation = ++voiceGeneration
      voiceCallbacks?.onClose?.()
      voiceCallbacks = undefined
      if (!authenticatedId || !this.registry.hasVoiceSurface(authenticatedId)) return
      const subscriber = this.voiceSubscriber
      if (subscriber) {
        const sendVoice = (payload: Record<string, unknown>) => generation === voiceGeneration && sendJson(payload)
        voiceCallbacks = subscriber({
          deviceId: authenticatedId,
          sendVoiceState: state => { sendVoice({ type: 'voice_state', state }) },
          sendSubtitle: text => { sendVoice({ type: 'subtitle', text: text.slice(0, 256) }) },
          sendToolProgress: text => { sendVoice({ type: 'tool_progress', text: text.slice(0, 256) }) },
          sendSpeakerLabel: label => { sendVoice({ type: 'voice_speaker', label }) },
          sendVoicePickup: (url, qr) => { sendVoice({ type: 'voice_pickup', url, qr }) },
          sendPcmFrame: pcm => {
            if (generation !== voiceGeneration || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 512_000) return false
            ws.send(pcm, { binary: true })
            return true
          },
        })
      }
      sendJson({ type: 'voice_availability', enabled: !!voiceCallbacks, generation })
      if (voiceFormat) voiceCallbacks?.onFormat?.(voiceFormat)
    }

    const failPendingRpcs = (reason: string) => {
      for (const [, rpc] of pendingRpcs) {
        clearTimeout(rpc.timer)
        rpc.reject(new Error(reason))
      }
      pendingRpcs.clear()
    }

    const sendMcpRequest = (kind: 'tools/list' | 'tools/call', method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
      if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Device WebSocket is closed'))
      const id = nextRpcId++
      const timeoutMs = this.options.rpcTimeoutMs ?? RPC_TIMEOUT_MS
      return new Promise<unknown>((resolve, reject) => {
        const onAbort = () => {
          const existing = pendingRpcs.get(id)
          if (!existing) return
          pendingRpcs.delete(id)
          clearTimeout(existing.timer)
          reject(new Error('Tool invocation aborted'))
        }
        const timer = setTimeout(() => {
          pendingRpcs.delete(id)
          signal?.removeEventListener('abort', onAbort)
          reject(new Error(`Device MCP ${method} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        pendingRpcs.set(id, {
          kind,
          resolve: value => { signal?.removeEventListener('abort', onAbort); resolve(value) },
          reject: err => { signal?.removeEventListener('abort', onAbort); reject(err) },
          timer,
        })
        if (signal) {
          if (signal.aborted) { onAbort(); return }
          signal.addEventListener('abort', onAbort, { once: true })
        }
        sendJson({
          type: 'mcp',
          payload: { jsonrpc: '2.0', id, method, params },
        })
      })
    }

    const activateDevice = (deviceId: string, displayName: string, surfaces?: readonly DeviceSurface[]) => {
      if (!!surfaces?.includes('pineacam') !== cam) {
        ws.close(4403, 'Wrong device profile')
        return
      }
      cancelPairing?.()
      cancelPairing = undefined
      detachRegistry?.()
      authenticatedId = deviceId

      const inboundConn: InboundDeviceConnection = {
        deviceId,
        callTool: async (name, args, signal) => {
          return await sendMcpRequest('tools/call', 'tools/call', { name, arguments: args }, signal)
        },
        close: (reason = 'session closed') => {
          camera?.stop()
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(4401, reason.slice(0, 100))
          }
        },
      }
      detachRegistry = this.registry.attachInboundConnection(deviceId, inboundConn)
      sendJson({ type: 'auth_ok', deviceId, displayName, serverId: this.registry.serverId })
      if (cam) {
        camera = this.options.pineacam!.attach(deviceId, ws, () => {
          this.registry.enforceActiveOwners()
          return authenticatedId === deviceId && ws.readyState === WebSocket.OPEN
        })
        return
      }

      // Query device-side MCP tools catalog (`tools/list`), matching xiaozhi-esp32 / standard MCP over WebSocket.
      void sendMcpRequest('tools/list', 'tools/list', {}).then(result => {
        if (authenticatedId !== deviceId) return
        const tools = (result && typeof result === 'object' && Array.isArray((result as { tools?: unknown }).tools))
          ? (result as { tools: unknown[] }).tools
          : undefined
        if (tools) this.registry.reportDeviceTools(deviceId, tools, surfaces)
      }).catch(() => { /* Pure voice or display devices without an MCP responder simply ignore `type: "mcp"`. */ })

      this.voiceBindings.set(ws, bindVoice)
      bindVoice()
    }

    const headerToken = extractBearer(req)
    if (headerToken) {
      const record = this.registry.authenticateInboundToken(headerToken)
      if (!record) {
        sendJson({ type: 'auth_error', reason: 'invalid_or_revoked_token', serverId: this.registry.serverId })
        ws.close(4401, 'Unauthorized device token')
        return
      }
      activateDevice(record.id, record.displayName, record.surfaces)
    } else {
      sendJson({ type: 'hello', serverId: this.registry.serverId, authRequired: true })
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (camera) {
          camera.pcm(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
          return
        }
        if (!authenticatedId || !voiceCallbacks?.onPcmFrame) return
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        if (buf.byteLength === 0 || buf.byteLength > MAX_PCM_FRAME_BYTES || buf.byteLength % 2 !== 0) return
        voiceCallbacks.onPcmFrame(buf)
        return
      }
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
      if (text.length > MAX_CONTROL_CHARS) return
      let message: Record<string, unknown>
      try {
        const parsed = JSON.parse(text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
        message = parsed as Record<string, unknown>
      } catch { return }

      const type = message.type
      if (camera) { camera.control(message); return }
      if (type === 'auth') {
        if (cam || authenticatedId) return
        const token = typeof message.token === 'string' ? message.token.trim() : undefined
        const record = this.registry.authenticateInboundToken(token)
        if (!record || record.surfaces.includes('pineacam')) {
          sendJson({ type: 'auth_error', reason: 'invalid_or_revoked_token', serverId: this.registry.serverId })
          ws.close(4401, 'Unauthorized device token')
          return
        }
        const surfaces = Array.isArray(message.surfaces)
          ? message.surfaces.filter((s): s is DeviceSurface => s === 'voice' || s === 'vision')
          : undefined
        activateDevice(record.id, record.displayName, surfaces)
        return
      }

      if (type === 'pair_request') {
        if (authenticatedId) return
        cancelPairing?.()
        const surfaces: DeviceSurface[] = cam ? ['pineacam'] : Array.isArray(message.surfaces)
          ? message.surfaces.filter((s): s is DeviceSurface => s === 'voice' || s === 'vision')
          : ['voice' as const]
        try {
          const pairing = this.registry.requestPairing({
            name: typeof message.name === 'string' ? message.name : undefined,
            surfaces,
            tools: cam ? [] : message.tools,
            onPaired: paired => {
              sendJson({
                type: 'paired',
                deviceId: paired.deviceId,
                displayName: paired.displayName,
                token: paired.token,
                serverId: paired.serverId,
              })
              activateDevice(paired.deviceId, paired.displayName, surfaces)
            },
            onCancelled: () => {
              sendJson({ type: 'pair_expired', serverId: this.registry.serverId })
            },
          })
          cancelPairing = pairing.cancel
          sendJson({
            type: 'pair_code',
            code: pairing.code,
            expiresAt: pairing.expiresAt,
            serverId: pairing.serverId,
          })
        } catch (error) {
          sendJson({ type: 'pair_error', message: error instanceof Error ? error.message : 'Pairing unavailable' })
        }
        return
      }

      if (!authenticatedId) return

      // Re-verify active member ownership on every inbound control frame in case the member was suspended mid-session.
      this.registry.enforceActiveOwners()
      if (!authenticatedId || ws.readyState !== WebSocket.OPEN) return

      if (type === 'mcp') {
        const payload = (message.payload && typeof message.payload === 'object')
          ? message.payload as Record<string, unknown>
          : undefined
        if (!payload) return
        const id = typeof payload.id === 'number' ? payload.id : undefined
        if (id !== undefined && pendingRpcs.has(id)) {
          const pending = pendingRpcs.get(id)!
          pendingRpcs.delete(id)
          clearTimeout(pending.timer)
          if (payload.error && typeof payload.error === 'object') {
            const errMsg = typeof (payload.error as { message?: unknown }).message === 'string'
              ? (payload.error as { message: string }).message
              : 'Device MCP execution error'
            pending.reject(new Error(errMsg))
          } else {
            pending.resolve(payload.result)
          }
        }
        return
      }

      if (type === 'format') {
        voiceFormat = {
          encoding: typeof message.encoding === 'string' ? message.encoding : 'pcm_s16le',
          rate: typeof message.rate === 'number' ? message.rate : 16000,
          channels: typeof message.channels === 'number' ? message.channels : 1,
        }
        voiceCallbacks?.onFormat?.(voiceFormat)
        return
      }

      if (type === 'interrupt') {
        voiceCallbacks?.onInterrupt?.()
      }
    })

    const cleanup = () => {
      camera?.stop()
      this.sockets.delete(ws)
      this.voiceBindings.delete(ws)
      voiceGeneration++
      cancelPairing?.()
      cancelPairing = undefined
      detachRegistry?.()
      detachRegistry = undefined
      voiceCallbacks?.onClose?.()
      voiceCallbacks = undefined
      authenticatedId = undefined
      failPendingRpcs('Device disconnected')
    }
    ws.on('close', cleanup)
    ws.on('error', cleanup)
  }

  async stop(): Promise<void> {
    this.listenPort = undefined
    const unpublish = this.unpublishMdns
    this.unpublishMdns = undefined
    for (const ws of this.sockets) ws.terminate()
    this.sockets.clear()
    const wss = this.wss
    this.wss = undefined
    const server = this.server
    this.server = undefined
    server?.closeAllConnections()
    await Promise.allSettled([unpublish?.(), wss && new Promise<void>(resolve => wss.close(() => resolve())),
      server && new Promise<void>(resolve => server.close(() => resolve()))])
  }
}
