/**
 * Streamable HTTP client the connector proxy uses to reach an upstream MCP
 * server: session handshake and reuse per run grant, one retry when a session
 * has expired, refused redirects, and bounded responses.
 */
import { createHash } from 'node:crypto'
import { ACTIVEPIECES_MAX_RESPONSE_BYTES } from './activepieces.js'
import {
  SsrfRedirectError,
  SsrfResponseTooLargeError,
  ssrfSafeFetch,
  validateOutboundUrl,
  type DnsLookupFn,
  type OutboundAddressPolicy,
} from './ssrf.js'

export const MCP_PROTOCOL_VERSION = '2025-03-26'
const UPSTREAM_MCP_TIMEOUT_MS = 20_000
const UPSTREAM_DELETE_TIMEOUT_MS = 4_000
const UPSTREAM_SESSION_TTL_MS = 30 * 60_000
const MAX_UPSTREAM_MCP_SESSIONS = 512
const SAFE_MCP_SESSION_ID_RE = /^[\x21-\x7E]{1,512}$/

function parseUpstreamJsonRpcBody(
  rawText: string,
): { result?: unknown; error?: { code?: number; message?: string } } {
  const trimmed = rawText.trim()
  if (!trimmed) throw new Error('upstream connector MCP returned an empty response')
  try {
    return JSON.parse(trimmed) as { result?: unknown; error?: { code?: number; message?: string } }
  } catch {
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const chunk = line.slice(5).trim()
      if (!chunk || chunk === '[DONE]') continue
      try {
        const candidate = JSON.parse(chunk) as {
          result?: unknown
          error?: { code?: number; message?: string }
        }
        if (candidate && typeof candidate === 'object' && ('result' in candidate || 'error' in candidate)) {
          return candidate
        }
      } catch {
        /* continue */
      }
    }
    throw new Error('upstream connector MCP returned an unreadable response')
  }
}

export function hashGrantSessionKey(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function sanitizeMcpSessionId(raw: string | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  return SAFE_MCP_SESSION_ID_RE.test(trimmed) ? trimmed : null
}

interface UpstreamMcpSessionState {
  url: string
  sessionId: string | null
  protocolVersion: string
  expiresAt: number
  policy: OutboundAddressPolicy
  allowPrivate?: boolean
  label: string
}

export interface UpstreamMcpSessionStore {
  get(key: string, url: string): UpstreamMcpSessionState | null
  peek(key: string): UpstreamMcpSessionState | null
  set(key: string, state: UpstreamMcpSessionState): void
  take(key: string): UpstreamMcpSessionState | null
  delete(key: string): void
  inFlightInits: Map<string, Promise<UpstreamMcpSessionState>>
}

export function createUpstreamMcpSessionStore(): UpstreamMcpSessionStore {
  const entries = new Map<string, UpstreamMcpSessionState>()
  const inFlightInits = new Map<string, Promise<UpstreamMcpSessionState>>()

  function pruneExpired(nowMs: number): void {
    for (const [k, entry] of entries) {
      if (entry.expiresAt <= nowMs) entries.delete(k)
    }
  }

  return {
    inFlightInits,
    get(key, url) {
      const nowMs = Date.now()
      pruneExpired(nowMs)
      const entry = entries.get(key)
      if (!entry) return null
      if (entry.url !== url) {
        entries.delete(key)
        return null
      }
      return entry
    },
    peek(key) {
      pruneExpired(Date.now())
      return entries.get(key) ?? null
    },
    set(key, state) {
      pruneExpired(Date.now())
      entries.delete(key)
      while (entries.size >= MAX_UPSTREAM_MCP_SESSIONS) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      entries.set(key, state)
    },
    take(key) {
      pruneExpired(Date.now())
      const entry = entries.get(key) ?? null
      entries.delete(key)
      return entry
    },
    delete(key) {
      entries.delete(key)
    },
  }
}

async function sendUpstreamMcpHttp(input: {
  url: string
  method: 'POST' | 'DELETE'
  authorization: string | null
  policy: OutboundAddressPolicy
  allowPrivate?: boolean
  protocolVersion: string
  sessionId?: string | null
  body?: string
  timeoutMs?: number
  label: string
  fetchFn?: typeof fetch
  lookup?: DnsLookupFn
}): Promise<{ status: number; ok: boolean; headers: Headers; text: string }> {
  const timeoutMs = input.timeoutMs ?? UPSTREAM_MCP_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const validated = await validateOutboundUrl(input.url, {
      ...(input.allowPrivate !== undefined ? { allowPrivate: input.allowPrivate } : { policy: input.policy }),
      resolveDns: true,
      failOnDnsError: true,
      label: input.label,
      ...(input.lookup ? { lookup: input.lookup } : {}),
    })
    const headers: Record<string, string> = {
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': input.protocolVersion,
    }
    if (input.method === 'POST') {
      headers['content-type'] = 'application/json'
    }
    if (input.sessionId) {
      headers['Mcp-Session-Id'] = input.sessionId
    }
    if (input.authorization) {
      headers.authorization = input.authorization
    }
    const res = input.fetchFn
      ? await input.fetchFn(validated.normalizedUrl, {
          method: input.method,
          headers,
          ...(input.body !== undefined ? { body: input.body } : {}),
          redirect: 'manual',
          signal: controller.signal,
        })
      : await ssrfSafeFetch(validated.normalizedUrl, {
          method: input.method,
          headers,
          ...(input.body !== undefined ? { body: input.body } : {}),
          signal: controller.signal,
          timeoutMs,
          ...(input.allowPrivate !== undefined ? { allowPrivate: input.allowPrivate } : { policy: input.policy }),
          validated,
          label: input.label,
          maxResponseBytes: input.method === 'DELETE' ? () => 'discard' : ACTIVEPIECES_MAX_RESPONSE_BYTES,
          ...(input.lookup ? { lookup: input.lookup } : {}),
        })
    if (res.status >= 300 && res.status < 400) {
      throw new SsrfRedirectError(res.status, res.headers.get('location'))
    }
    if (input.method === 'DELETE' || res.status === 204) {
      return { status: res.status, ok: res.ok, headers: res.headers, text: '' }
    }
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > ACTIVEPIECES_MAX_RESPONSE_BYTES) {
      throw new SsrfResponseTooLargeError(res.status, ACTIVEPIECES_MAX_RESPONSE_BYTES)
    }
    return { status: res.status, ok: res.ok, headers: res.headers, text }
  } finally {
    clearTimeout(timer)
  }
}

async function ensureUpstreamMcpSession(input: {
  sessionStore: UpstreamMcpSessionStore
  sessionKey: string
  grantExpiresAt: number
  url: string
  authorization: string | null
  policy: OutboundAddressPolicy
  allowPrivate?: boolean
  label: string
  fetchFn?: typeof fetch
  lookup?: DnsLookupFn
}): Promise<UpstreamMcpSessionState> {
  const cached = input.sessionStore.get(input.sessionKey, input.url)
  if (cached) return cached

  const flightKey = `${input.sessionKey}:${input.url}`
  const existingFlight = input.sessionStore.inFlightInits.get(flightKey)
  if (existingFlight) return existingFlight

  const initPromise = (async (): Promise<UpstreamMcpSessionState> => {
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'morehelm-hub', version: '0.15.1' },
      },
    })
    const initRes = await sendUpstreamMcpHttp({
      url: input.url,
      method: 'POST',
      authorization: input.authorization,
      policy: input.policy,
      allowPrivate: input.allowPrivate,
      protocolVersion: MCP_PROTOCOL_VERSION,
      body: initBody,
      label: input.label,
      fetchFn: input.fetchFn,
      lookup: input.lookup,
    })
    if (!initRes.ok) {
      throw new Error(`${input.label} initialize answered HTTP ${initRes.status}`)
    }
    let methodUnsupported = false
    if (initRes.text.trim().length > 0) {
      const initRpc = parseUpstreamJsonRpcBody(initRes.text)
      if (initRpc.error) {
        if (initRpc.error.code === -32601) {
          methodUnsupported = true
        } else {
          throw new Error(initRpc.error.message || `${input.label} initialize returned an RPC error`)
        }
      }
    }
    const sessionId = methodUnsupported
      ? null
      : sanitizeMcpSessionId(initRes.headers.get('mcp-session-id'))

    if (!methodUnsupported) {
      const notifRes = await sendUpstreamMcpHttp({
        url: input.url,
        method: 'POST',
        authorization: input.authorization,
        policy: input.policy,
        allowPrivate: input.allowPrivate,
        protocolVersion: MCP_PROTOCOL_VERSION,
        sessionId,
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
        label: input.label,
        fetchFn: input.fetchFn,
        lookup: input.lookup,
      })
      if (!notifRes.ok && sessionId) {
        throw new Error(`${input.label} notifications/initialized answered HTTP ${notifRes.status}`)
      }
    }

    const state: UpstreamMcpSessionState = {
      url: input.url,
      sessionId,
      protocolVersion: MCP_PROTOCOL_VERSION,
      expiresAt: Math.min(input.grantExpiresAt, Date.now() + UPSTREAM_SESSION_TTL_MS),
      policy: input.policy,
      ...(input.allowPrivate !== undefined ? { allowPrivate: input.allowPrivate } : {}),
      label: input.label,
    }
    input.sessionStore.set(input.sessionKey, state)
    return state
  })().finally(() => {
    if (input.sessionStore.inFlightInits.get(flightKey) === initPromise) {
      input.sessionStore.inFlightInits.delete(flightKey)
    }
  })

  input.sessionStore.inFlightInits.set(flightKey, initPromise)
  return initPromise
}

export async function forwardUpstreamMcpRpc(input: {
  sessionStore: UpstreamMcpSessionStore
  sessionKey: string
  grantExpiresAt: number
  url: string
  authorization: string | null
  policy: OutboundAddressPolicy
  allowPrivate?: boolean
  method: 'tools/list' | 'tools/call'
  params: Record<string, unknown>
  label: string
  fetchFn?: typeof fetch
  lookup?: DnsLookupFn
}): Promise<unknown> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: input.method,
    params: input.params,
  })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const session = await ensureUpstreamMcpSession(input)
    const res = await sendUpstreamMcpHttp({
      url: input.url,
      method: 'POST',
      authorization: input.authorization,
      policy: input.policy,
      allowPrivate: input.allowPrivate,
      protocolVersion: session.protocolVersion,
      sessionId: session.sessionId,
      body,
      label: input.label,
      fetchFn: input.fetchFn,
      lookup: input.lookup,
    })

    const isHttpSessionExpired =
      res.status === 404 ||
      (res.status === 400 && (session.sessionId !== null || /session|initializ/i.test(res.text)))
    if (attempt === 0 && isHttpSessionExpired) {
      input.sessionStore.delete(input.sessionKey)
      continue
    }
    if (!res.ok) {
      throw new Error(`${input.label} answered HTTP ${res.status}`)
    }
    const rpc = parseUpstreamJsonRpcBody(res.text)
    if (rpc.error) {
      if (
        attempt === 0 &&
        session.sessionId !== null &&
        /session|not initialized/i.test(rpc.error.message ?? '')
      ) {
        input.sessionStore.delete(input.sessionKey)
        continue
      }
      throw new Error(rpc.error.message || `${input.label} returned an RPC error`)
    }
    session.expiresAt = Math.min(input.grantExpiresAt, Date.now() + UPSTREAM_SESSION_TTL_MS)
    return rpc.result ?? {}
  }

  throw new Error(`${input.label} session could not be re-established`)
}

export async function sendUpstreamSessionDeleteBestEffort(input: {
  existing: UpstreamMcpSessionState
  authorization: string | null
  fetchFn?: typeof fetch
  lookup?: DnsLookupFn
}): Promise<void> {
  if (!input.existing.sessionId) return
  try {
    await sendUpstreamMcpHttp({
      url: input.existing.url,
      method: 'DELETE',
      authorization: input.authorization,
      policy: input.existing.policy,
      allowPrivate: input.existing.allowPrivate,
      protocolVersion: input.existing.protocolVersion,
      sessionId: input.existing.sessionId,
      timeoutMs: UPSTREAM_DELETE_TIMEOUT_MS,
      label: input.existing.label,
      fetchFn: input.fetchFn,
      lookup: input.lookup,
    })
  } catch {
    /* best-effort upstream session teardown */
  }
}
