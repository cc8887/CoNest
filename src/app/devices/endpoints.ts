/**
 * Pluggable endpoint extension contracts that decouple `LanGatewayServer` and `PortalServer`
 * from concrete device/hardware modules (`HarnessMcpBridge`, `DeviceEventIngress`, `FormulaIngress`,
 * or future Home Assistant / mobile / sensor bridges).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

/** HTTP endpoint mounted onto `LanGatewayServer` without coupling transport to business modules. */
export interface LanHttpEndpoint {
  readonly name: string
  /** Optional public non-sensitive path descriptors advertised under `GET /lan/info`. */
  info?(): Readonly<Record<string, string | boolean | undefined>>
  /** Attempt to handle an inbound LAN HTTP request; return `true` when claimed. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean | Promise<boolean>
}

export interface PortalMemberExtensionContext {
  readonly memberId: string
  readonly method: string
  readonly action: string
  readonly parts: readonly string[]
  readonly url: URL
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readJson(maxBytes?: number): Promise<unknown>
  sendJson(status: number, body: unknown): void
}

/** Authenticated member-space API extension mounted onto `PortalServer` under `/t/<memberId>/api/<action>`. */
export interface PortalMemberExtension {
  readonly name: string
  /** Reserved `requestId` prefixes refused on manual browser `POST /tasks` submissions (e.g., `'harness:'`, `'event:'`). */
  readonly reservedTaskPrefixes?: readonly string[]
  /** Attempt to handle an already-authenticated `/t/<memberId>/api/...` request; return `true` if handled. */
  handle(ctx: PortalMemberExtensionContext): boolean | Promise<boolean>
}
