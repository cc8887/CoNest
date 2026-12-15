/**
 * Outbound Streamable HTTP / JSON-RPC 2.0 MCP client for LAN appliances and smart-home hubs (such as Home Assistant `mcp_server`).
 * Supports both `application/json` and `text/event-stream` JSON-RPC responses with strict payload and timeout limits.
 */
import { sanitizeDeviceTools, type DeviceMcpTool } from './types.ts'

export interface HttpMcpEndpoint {
  readonly url: string
  readonly bearerToken?: string
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

interface JsonRpcResponse {
  readonly jsonrpc?: string
  readonly id?: number | string | null
  readonly result?: unknown
  readonly error?: { code?: number; message?: string }
}

const MAX_RESPONSE_BYTES = 131_072

async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) return await response.text()
  const chunks: Buffer[] = []
  let total = 0
  const reader = response.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) throw new Error('Device MCP response exceeded size limit')
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseRpcPayload(rawText: string, contentType: string, expectedId: number): JsonRpcResponse {
  if (contentType.includes('text/event-stream')) {
    for (const line of rawText.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data) continue
      try {
        const parsed = JSON.parse(data) as JsonRpcResponse
        if (parsed.id === expectedId || parsed.error) return parsed
      } catch { /* Ignore non-JSON SSE comments or intermediate events. */ }
    }
    throw new Error('Device MCP SSE stream returned no matching JSON-RPC response')
  }
  return JSON.parse(rawText) as JsonRpcResponse
}

/** Lists and invokes device tools over Streamable HTTP MCP. */
export class HttpMcpDriver {
  private nextId = 1

  constructor(
    private readonly fetchImpl: FetchLike = globalThis.fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  private async rpc(endpoint: HttpMcpEndpoint, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const parsedUrl = new URL(endpoint.url)
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('Device MCP endpoint must use http:// or https://')
    }
    const id = this.nextId++
    const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs)
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (endpoint.bearerToken) headers.authorization = `Bearer ${endpoint.bearerToken}`
    const response = await this.fetchImpl(parsedUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: combined,
    })
    if (!response.ok) throw new Error(`Device MCP HTTP ${response.status}`)
    const text = await readBoundedText(response)
    const payload = parseRpcPayload(text, response.headers.get('content-type') ?? '', id)
    if (payload.error) throw new Error(payload.error.message || `Device MCP error (${payload.error.code ?? 'unknown'})`)
    return payload.result
  }

  async listTools(endpoint: HttpMcpEndpoint, signal?: AbortSignal): Promise<DeviceMcpTool[]> {
    // Attempt optional MCP initialize gracefully; stateless HTTP MCP endpoints may ignore or answer it directly.
    await this.rpc(endpoint, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'CoNest', version: '0.2.0' },
    }, signal).catch(() => undefined)
    const result = await this.rpc(endpoint, 'tools/list', {}, signal)
    const list = (result && typeof result === 'object' && Array.isArray((result as { tools?: unknown }).tools))
      ? (result as { tools: unknown[] }).tools
      : []
    return sanitizeDeviceTools(list)
  }

  async callTool(endpoint: HttpMcpEndpoint, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return await this.rpc(endpoint, 'tools/call', { name, arguments: args }, signal)
  }
}
