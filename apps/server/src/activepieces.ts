/**
 * Native self-hosted Activepieces connector-hub helpers.
 *
 * - Reuses `normalizeLocalProviderBaseUrl` for http(s), no-credentials URL
 *   validation (loopback, LAN, and tailnet remain allowed for admin-pinned
 *   self-hosted `baseUrl` under `policy: 'device'`, while unpinned member URLs
 *   require `policy: 'public'`).
 * - Probes the user's Activepieces MCP endpoint using JSON-RPC `tools/list`
 *   with a bounded timeout and fail-closed read-vs-write classification.
 */
import {
  classifyActivepiecesTool,
  type ActivepiecesDiscoveredTool,
  type ActivepiecesOrgConfig,
  type ActivepiecesUserConnection,
} from '@overseeker/shared'
import type { Db } from './db.js'
import { nowIso } from './db.js'
import { normalizeLocalProviderBaseUrl } from './local-providers.js'
import {
  SsrfBlockedError,
  SsrfRedirectError,
  SsrfResponseTooLargeError,
  ssrfSafeFetch,
  validateOutboundUrl,
  type DnsLookupFn,
  type OutboundAddressPolicy,
} from './ssrf.js'
import {
  InstanceSecretKeyMissingError,
  SECRET_CIPHERTEXT_VERSION_AAD,
  decryptInstanceSecret,
  resolveInstanceSecretKey,
  sealedSecretVersion,
} from './settings.js'
import { BadRequestError, ConflictError } from './tenancy.js'

export const ACTIVEPIECES_PROBE_TIMEOUT_MS = 8_000
export const ACTIVEPIECES_MAX_TOOLS = 500
export const ACTIVEPIECES_MAX_TOKEN_LENGTH = 2_048
export const ACTIVEPIECES_MAX_RESPONSE_BYTES = 1024 * 1024

export interface ActivepiecesOrgConfigRow {
  org_id: string
  enabled: number
  base_url: string | null
  updated_at: string
}

export interface ActivepiecesUserConnectionRow {
  org_id: string
  user_id: string
  mcp_url: string
  token_ciphertext: string | null
  last_probed_at: string | null
  last_probe_error: string | null
  tools_json: string
  created_at: string
  updated_at: string
}

export function validateActivepiecesUrl(
  raw: unknown,
  fieldName: string,
  options: { allowQuery?: boolean } = {},
): string {
  const allowQuery = options.allowQuery === true
  const normalized = normalizeLocalProviderBaseUrl(raw, { allowQuery })
  if (!normalized) {
    throw new BadRequestError(
      `${fieldName} must be a valid http:// or https:// URL without embedded credentials${
        allowQuery ? ' or fragments' : ', query parameters, or fragments'
      }`,
    )
  }
  return normalized
}

export function rowToOrgConfig(row: ActivepiecesOrgConfigRow | undefined): ActivepiecesOrgConfig {
  if (!row) {
    return { enabled: false, baseUrl: null, updatedAt: null }
  }
  return {
    enabled: row.enabled === 1,
    baseUrl: row.base_url,
    updatedAt: row.updated_at,
  }
}

export function rowToUserConnection(
  row: ActivepiecesUserConnectionRow | undefined,
): ActivepiecesUserConnection {
  if (!row) {
    return {
      configured: false,
      mcpUrl: null,
      hasToken: false,
      lastProbedAt: null,
      lastProbeError: null,
      tools: [],
      updatedAt: null,
    }
  }
  let tools: ActivepiecesDiscoveredTool[] = []
  try {
    const parsed = JSON.parse(row.tools_json)
    if (Array.isArray(parsed)) tools = parsed as ActivepiecesDiscoveredTool[]
  } catch {
    tools = []
  }
  return {
    configured: true,
    mcpUrl: row.mcp_url,
    hasToken: row.token_ciphertext !== null,
    lastProbedAt: row.last_probed_at,
    lastProbeError: row.last_probe_error,
    tools,
    updatedAt: row.updated_at,
  }
}

export async function loadActivepiecesOrgConfig(
  db: Db,
  orgId: string,
): Promise<ActivepiecesOrgConfig> {
  const row = await db.get<ActivepiecesOrgConfigRow>(
    `SELECT org_id, enabled, base_url, updated_at
       FROM activepieces_org_config
      WHERE org_id = $1`,
    [orgId],
  )
  return rowToOrgConfig(row)
}

export function activepiecesTokenAad(orgId: string, userId: string): string {
  return `activepieces:${orgId}:${userId}`
}

/** Decrypt a caller's sealed Activepieces bearer token in memory (AAD-verified, legacy v1 fallback). */
export function openScopedActivepiecesToken(
  ciphertext: string | null,
  orgId: string,
  userId: string,
): string | null {
  if (!ciphertext) return null
  const key = resolveInstanceSecretKey(process.env)
  if (!key) {
    throw new InstanceSecretKeyMissingError(
      'INSTANCE_SECRET_KEY is required to decrypt the stored Activepieces bearer token',
    )
  }
  try {
    if (sealedSecretVersion(ciphertext) === SECRET_CIPHERTEXT_VERSION_AAD) {
      return decryptInstanceSecret(ciphertext, key, activepiecesTokenAad(orgId, userId))
    }
    return decryptInstanceSecret(ciphertext, key)
  } catch {
    throw new ConflictError(
      'stored Activepieces bearer token could not be decrypted; please re-save your connection token',
    )
  }
}

export async function loadUserActivepiecesConnectionRow(
  db: Db,
  orgId: string,
  userId: string,
): Promise<ActivepiecesUserConnectionRow | undefined> {
  return db.get<ActivepiecesUserConnectionRow>(
    `SELECT org_id, user_id, mcp_url, token_ciphertext, last_probed_at,
            last_probe_error, tools_json, created_at, updated_at
       FROM user_activepieces_connections
      WHERE org_id = $1 AND user_id = $2`,
    [orgId, userId],
  )
}

/**
 * Parse a JSON-RPC `tools/list` response (plain JSON or SSE `data:` line).
 * Never logs raw payloads or headers.
 */
function parseToolsListBody(rawText: string): ActivepiecesDiscoveredTool[] {
  const trimmed = rawText.trim()
  if (!trimmed) return []

  let payload: unknown = null
  try {
    payload = JSON.parse(trimmed)
  } catch {
    // Activepieces MCP Streamable HTTP may return SSE lines (`data: {...}`).
    const lines = trimmed.split(/\r?\n/)
    for (const line of lines) {
      if (line.startsWith('data:')) {
        const chunk = line.slice(5).trim()
        if (!chunk || chunk === '[DONE]') continue
        try {
          const candidate = JSON.parse(chunk) as { result?: { tools?: unknown } }
          if (candidate?.result?.tools) {
            payload = candidate
            break
          }
        } catch {
          /* continue scanning */
        }
      }
    }
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error('Activepieces MCP endpoint returned an unreadable response')
  }
  const rpc = payload as { error?: { message?: string }; result?: { tools?: unknown } }
  if (rpc.error) {
    throw new Error(rpc.error.message || 'Activepieces MCP endpoint returned an RPC error')
  }
  const rawTools = rpc.result?.tools
  if (!Array.isArray(rawTools)) return []

  const tools: ActivepiecesDiscoveredTool[] = []
  for (const item of rawTools.slice(0, ACTIVEPIECES_MAX_TOOLS)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { name?: unknown; description?: unknown }
    if (typeof rec.name !== 'string' || rec.name.trim().length === 0) continue
    const name = rec.name.trim().slice(0, 128)
    const fullDescription =
      typeof rec.description === 'string' && rec.description.trim().length > 0
        ? rec.description.trim()
        : undefined
    const description = fullDescription ? fullDescription.slice(0, 280) : undefined
    tools.push({
      name,
      ...(description ? { description } : {}),
      // Classify against the full description before truncating for display (#91).
      access: classifyActivepiecesTool(name, fullDescription),
    })
  }
  return tools
}

/**
 * Call JSON-RPC `tools/list` on the owner's configured Activepieces MCP URL.
 * Does not follow redirects (`redirect: 'manual'`) so bearer tokens never leak
 * to an unentered origin.
 */
export async function probeActivepiecesMcp(
  mcpUrl: string,
  token: string | null,
  fetchFn?: typeof fetch,
  timeoutMs = ACTIVEPIECES_PROBE_TIMEOUT_MS,
  options: { policy?: OutboundAddressPolicy; lookup?: DnsLookupFn } = {},
): Promise<{
  ok: boolean
  probedAt: string
  tools: ActivepiecesDiscoveredTool[]
  readCount: number
  writeCount: number
  error?: string
}> {
  const policy: OutboundAddressPolicy = options.policy ?? 'public'
  const probedAt = nowIso()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const validated = await validateOutboundUrl(mcpUrl, {
      policy,
      resolveDns: true,
      failOnDnsError: true,
      label: 'Activepieces MCP URL',
      ...(options.lookup ? { lookup: options.lookup } : {}),
    })
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (token) headers.authorization = `Bearer ${token}`
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })
    const res = fetchFn
      ? await fetchFn(validated.normalizedUrl, {
          method: 'POST',
          headers,
          redirect: 'manual',
          signal: controller.signal,
          body,
        })
      : await ssrfSafeFetch(validated.normalizedUrl, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
          timeoutMs,
          policy,
          validated,
          label: 'Activepieces MCP URL',
          maxResponseBytes: ACTIVEPIECES_MAX_RESPONSE_BYTES,
          ...(options.lookup ? { lookup: options.lookup } : {}),
        })
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        probedAt,
        tools: [],
        readCount: 0,
        writeCount: 0,
        error: `Activepieces MCP endpoint redirected (HTTP ${res.status}); enter the final URL directly`,
      }
    }
    if (!res.ok) {
      return {
        ok: false,
        probedAt,
        tools: [],
        readCount: 0,
        writeCount: 0,
        error: `Activepieces MCP endpoint answered HTTP ${res.status}`,
      }
    }
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > ACTIVEPIECES_MAX_RESPONSE_BYTES) {
      return {
        ok: false,
        probedAt,
        tools: [],
        readCount: 0,
        writeCount: 0,
        error: 'Activepieces MCP endpoint response exceeded size limit',
      }
    }
    const tools = parseToolsListBody(text)
    const readCount = tools.filter((t) => t.access === 'read').length
    return {
      ok: true,
      probedAt,
      tools,
      readCount,
      writeCount: tools.length - readCount,
    }
  } catch (err) {
    let error = 'Activepieces MCP probe failed'
    if (err instanceof SsrfRedirectError) {
      error = `Activepieces MCP endpoint redirected (HTTP ${err.status}); enter the final URL directly`
    } else if (err instanceof SsrfResponseTooLargeError) {
      error = 'Activepieces MCP endpoint response exceeded size limit'
    } else if (err instanceof SsrfBlockedError) {
      error = err.message
    } else if (err instanceof Error && err.message.startsWith('Activepieces MCP endpoint ')) {
      error = err.message
    }
    return {
      ok: false,
      probedAt,
      tools: [],
      readCount: 0,
      writeCount: 0,
      error,
    }
  } finally {
    clearTimeout(timer)
  }
}
