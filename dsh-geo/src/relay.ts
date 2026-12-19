/**
 * Geo Relay client: JSON-RPC 2.0 `tools/call` over Streamable HTTP MCP.
 *
 * In-process `fetch` only — the bearer token is set on a header object that
 * never reaches argv, logs, or error text (Geo's credential-hygiene rule).
 * Responses may be plain JSON or an SSE stream; both are parsed.
 *
 * @module dsh-geo/relay
 */

export interface RelayOptions {
  readonly url: string
  readonly timeoutMs: number
  /** Resolves the bearer token NOW (per call); never cached. */
  readonly token: () => Promise<string>
}

export class GeoRelayError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string | number) {
    super(message)
    this.name = 'GeoRelayError'
  }
}

export const internals = {
  fetch: (input: string, init: RequestInit): Promise<Response> => globalThis.fetch(input, init),
}

let rpcId = 0

/** Parse a JSON-RPC reply from a JSON or `text/event-stream` body. */
export function parseRpcBody(body: string, contentType: string): unknown {
  if (!contentType.includes('text/event-stream')) return JSON.parse(body)
  let last: unknown
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (data === '' || data === '[DONE]') continue
    try { last = JSON.parse(data) } catch { /* skip non-JSON frames */ }
  }
  if (last === undefined) throw new GeoRelayError('relay stream carried no JSON-RPC message')
  return last
}

/** Unwrap an MCP tool result: structuredContent, else JSON/text content. */
export function unwrapToolResult(result: any): unknown {
  if (result?.structuredContent !== undefined) return result.structuredContent
  const text = Array.isArray(result?.content)
    ? result.content.filter((c: any) => c?.type === 'text').map((c: any) => String(c.text)).join('\n')
    : ''
  if (text === '') return result ?? null
  try { return JSON.parse(text) } catch { return text }
}

/** Call one Relay tool. Throws {@link GeoRelayError} on transport, RPC, or tool errors. */
export async function callRelayTool(
  opts: RelayOptions,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const token = await opts.token()
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs)
  try {
    const res = await internals.fetch(opts.url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: tool, arguments: args } }),
      signal: ctl.signal,
    })
    const body = await res.text()
    if (res.status === 401) {
      throw new GeoRelayError('Geo key rejected (401): revoked or expired — mint a new key at https://geobrowser.io/settings/agents', 401)
    }
    if (!res.ok) throw new GeoRelayError(`Geo relay HTTP ${res.status} for ${tool}: ${body.slice(0, 300)}`, res.status)
    const msg = parseRpcBody(body, res.headers.get('content-type') ?? '') as any
    if (msg?.error) throw new GeoRelayError(`Geo ${tool}: ${msg.error.message ?? 'RPC error'}`, res.status, msg.error.code)
    if (msg?.result?.isError) {
      throw new GeoRelayError(`Geo ${tool} failed: ${JSON.stringify(unwrapToolResult(msg.result)).slice(0, 500)}`, res.status)
    }
    return unwrapToolResult(msg?.result)
  } catch (err) {
    if (err instanceof GeoRelayError) throw err
    if ((err as Error)?.name === 'AbortError') throw new GeoRelayError(`Geo ${tool} timed out after ${opts.timeoutMs}ms`)
    throw new GeoRelayError(`Geo ${tool} transport error: ${(err as Error)?.message ?? String(err)}`)
  } finally {
    clearTimeout(timer)
  }
}
