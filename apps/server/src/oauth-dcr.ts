/**
 * MCP OAuth 2.1 Dynamic Client Registration (RFC 9728 / RFC 8414 / RFC 7591 / RFC 8707).
 *
 * Discovers OAuth metadata for a validated Remote MCP `https://` endpoint and
 * registers a public (or confidential, if required by the server) PKCE S256
 * client with redirect URI pinned strictly to this hub's callback endpoint.
 *
 * Security invariants:
 * - Every outbound request enforces strict `https://`, public-only SSRF policy
 *   (no private/loopback/link-local/IMDS), no embedded credentials, no 3xx
 *   redirects, 10s timeout, and a 64 KiB response cap via `ssrfSafeFetch`.
 * - Upstream metadata URLs (`resource_metadata`, `authorization_servers`,
 *   `authorization_endpoint`, `token_endpoint`, `registration_endpoint`) are
 *   each independently validated against the same strict HTTPS + public SSRF
 *   rules before any request or persistence.
 * - Client secrets issued by confidential DCR servers are returned only to the
 *   caller for immediate AEAD sealing and are never logged.
 */
import { trimEndChars, type OAuthConnectorProvider } from '@morehelm/shared'
import {
  SsrfRedirectError,
  SsrfResponseTooLargeError,
  ssrfSafeFetch,
  validateOutboundUrl,
  type DnsLookupFn,
  type ValidatedOutboundUrl,
} from './ssrf.js'
import { BadRequestError, HttpError } from './tenancy.js'

export const DCR_TIMEOUT_MS = 10_000
export const DCR_MAX_RESPONSE_BYTES = 64 * 1024
export const DCR_UNSUPPORTED_MESSAGE =
  "This server doesn't support automatic registration yet — enter a Client ID manually below."

const MAX_HEADER_SCAN_CHARS = 4096
const MAX_SCOPES = 40
const MAX_SCOPE_LEN = 128
const MAX_CLIENT_ID_LEN = 512
const MAX_CLIENT_SECRET_LEN = 4096
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9._-]{1,64}$/
const SAFE_SCOPE_TOKEN_RE = /^[\x21\x23-\x5B\x5D-\x7E]{1,128}$/

export class DcrUnsupportedError extends HttpError {
  readonly code = 'dcr_unsupported' as const

  constructor(message: string = DCR_UNSUPPORTED_MESSAGE) {
    super(422, message)
    this.name = 'DcrUnsupportedError'
  }
}

export interface DiscoverAndRegisterMcpOAuthInput {
  mcpUrl: string
  /** Server-computed exact hub callback URL (`${hubOrigin}/api/oauth-connectors/callback`). */
  redirectUri: string
  /** Optional explicit scope override from the admin request. */
  scopes?: string[]
  /** Optional custom DNS resolver (deterministic tests). */
  lookup?: DnsLookupFn
  /** Optional custom fetch override (deterministic tests; strict URL/SSRF validation still runs). */
  fetchFn?: typeof fetch
}

export type DcrTokenEndpointAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic'

export interface DiscoveredMcpOAuthRegistration {
  clientId: string
  clientSecret?: string
  authorizeUrl: string
  tokenUrl: string
  scopes: string[]
  mcpUrl: string
  resourceUrl: string
  tokenEndpointAuthMethod?: DcrTokenEndpointAuthMethod
}

interface KnownMcpHostMeta {
  provider: OAuthConnectorProvider
  name: string
  slug: string
}

const KNOWN_MCP_HOSTS: Record<string, KnownMcpHostMeta> = {
  'mcp.notion.com': { provider: 'notion', name: 'Notion', slug: 'notion-mcp' },
  'mcp.linear.app': { provider: 'linear', name: 'Linear', slug: 'linear-mcp' },
  'mcp.atlassian.com': { provider: 'generic', name: 'Atlassian', slug: 'atlassian-mcp' },
  'mcp.figma.com': { provider: 'generic', name: 'Figma', slug: 'figma-mcp' },
  'mcp.sentry.dev': { provider: 'generic', name: 'Sentry', slug: 'sentry-mcp' },
  'mcp.stripe.com': { provider: 'generic', name: 'Stripe', slug: 'stripe-mcp' },
  'api.githubcopilot.com': { provider: 'github', name: 'GitHub Copilot MCP', slug: 'github-mcp' },
}

/** Derive sensible default provider, display name, and URL-safe slug from a validated MCP URL. */
export function inferMcpConnectorMetadata(mcpUrl: string): KnownMcpHostMeta {
  const parsed = new URL(mcpUrl)
  const host = parsed.hostname.toLowerCase()
  const known = KNOWN_MCP_HOSTS[host]
  if (known) return known

  // Derive a clean label and slug from the hostname (no backtracking regexes).
  const labels = host.split('.').filter(Boolean)
  const primary =
    labels.length >= 2 && (labels[0] === 'mcp' || labels[0] === 'api' || labels[0] === 'www')
      ? labels[1]!
      : labels[0] ?? 'mcp'
  const displayName = primary.charAt(0).toUpperCase() + primary.slice(1)
  const rawSlug = `${primary}-mcp`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 63)
  let start = 0
  while (start < rawSlug.length && rawSlug[start] === '-') start += 1
  const slug = trimEndChars(rawSlug.slice(start), '-') || 'remote-mcp'
  return { provider: 'generic', name: displayName, slug }
}

/**
 * Linear-time parser for `WWW-Authenticate: Bearer resource_metadata="..."`.
 * Avoids polynomial backtracking on untrusted response headers.
 */
export function parseWwwAuthenticateResourceMetadata(header: string | null): string | null {
  if (!header) return null
  const input = header.slice(0, MAX_HEADER_SCAN_CHARS)
  const lower = input.toLowerCase()
  const key = 'resource_metadata='
  let offset = 0
  while (offset < lower.length) {
    const idx = lower.indexOf(key, offset)
    if (idx === -1) return null
    const prev = idx > 0 ? lower[idx - 1]! : ' '
    if (prev !== ' ' && prev !== '\t' && prev !== ',' && prev !== ';') {
      offset = idx + key.length
      continue
    }
    let pos = idx + key.length
    while (pos < input.length && (input[pos] === ' ' || input[pos] === '\t')) pos += 1
    if (pos >= input.length) return null
    if (input[pos] === '"') {
      const start = pos + 1
      const end = input.indexOf('"', start)
      if (end === -1) return null
      const val = input.slice(start, end).trim()
      return val.length > 0 && val.length <= 2048 ? val : null
    }
    let end = pos
    while (
      end < input.length &&
      input[end] !== ' ' &&
      input[end] !== '\t' &&
      input[end] !== ',' &&
      input[end] !== ';'
    ) {
      end += 1
    }
    const val = input.slice(pos, end).trim()
    return val.length > 0 && val.length <= 2048 ? val : null
  }
  return null
}

function normalizeUrlWithoutTrailingRootSlash(parsed: URL): string {
  const full = parsed.toString()
  const trimmed = trimEndChars(full, '/')
  return trimmed === full || parsed.pathname === '/' ? trimmed : `${trimmed}/`
}

async function validateStrictHttpsPublicUrl(
  raw: string,
  label: string,
  lookup?: DnsLookupFn,
): Promise<{ url: string; parsed: URL; validated: ValidatedOutboundUrl }> {
  const trimmedRaw = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmedRaw) {
    throw new BadRequestError(`${label} is required`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmedRaw)
  } catch {
    throw new BadRequestError(`${label} must be a valid absolute URL`)
  }
  if (parsed.protocol !== 'https:') {
    throw new BadRequestError(`${label} must use https://`)
  }
  if (parsed.username || parsed.password) {
    throw new BadRequestError(`${label} must not contain embedded credentials`)
  }
  if (parsed.search || parsed.hash) {
    throw new BadRequestError(`${label} must not contain query parameters or fragments`)
  }
  const normalized = normalizeUrlWithoutTrailingRootSlash(parsed)
  const validated = await validateOutboundUrl(normalized, {
    policy: 'public',
    requireHttps: true,
    resolveDns: true,
    failOnDnsError: true,
    label,
    ...(lookup ? { lookup } : {}),
  })
  return { url: normalized, parsed: validated.url, validated }
}

function validateHubRedirectUri(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new BadRequestError('hub callback redirectUri is invalid')
  }
  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new BadRequestError('hub callback redirectUri must use https:// (or loopback http://)')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new BadRequestError('hub callback redirectUri must not contain credentials, query, or fragment')
  }
  return parsed.toString()
}

function sanitizeScopes(raw: unknown): string[] {
  const tokens: string[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        for (const part of item.trim().split(/\s+/)) {
          if (part) tokens.push(part)
        }
      }
    }
  } else if (typeof raw === 'string') {
    for (const part of raw.trim().split(/\s+/)) {
      if (part) tokens.push(part)
    }
  }
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token.length > MAX_SCOPE_LEN || !SAFE_SCOPE_TOKEN_RE.test(token)) continue
    if (seen.has(token)) continue
    seen.add(token)
    deduped.push(token)
    if (deduped.length >= MAX_SCOPES) break
  }
  return deduped
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new SsrfResponseTooLargeError(res.status, maxBytes)
  }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new SsrfResponseTooLargeError(res.status, maxBytes)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function dcrFetch(
  targetUrl: string,
  options: {
    method?: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: string
    label: string
    discardBody?: boolean
    lookup?: DnsLookupFn
    fetchFn?: typeof fetch
  },
): Promise<{ status: number; ok: boolean; headers: Headers; text: string }> {
  const { url, validated } = await validateStrictHttpsPublicUrl(
    targetUrl,
    options.label,
    options.lookup,
  )
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...options.headers,
  }

  let response: Response
  if (options.fetchFn) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DCR_TIMEOUT_MS)
    timer.unref?.()
    try {
      response = await options.fetchFn(url, {
        method,
        headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        redirect: 'manual',
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
    if (response.status >= 300 && response.status < 400) {
      throw new SsrfRedirectError(response.status, response.headers.get('location'))
    }
    const text = options.discardBody
      ? ''
      : await readResponseTextBounded(response, DCR_MAX_RESPONSE_BYTES)
    return { status: response.status, ok: response.ok, headers: response.headers, text }
  }

  response = await ssrfSafeFetch(url, {
    method,
    headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
    requireHttps: true,
    policy: 'public',
    timeoutMs: DCR_TIMEOUT_MS,
    maxResponseBytes: options.discardBody ? () => 'discard' : DCR_MAX_RESPONSE_BYTES,
    label: options.label,
    validated,
    ...(options.lookup ? { lookup: options.lookup } : {}),
  })
  const text = options.discardBody ? '' : await response.text()
  return { status: response.status, ok: response.ok, headers: response.headers, text }
}

function asJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function buildProtectedResourceMetadataCandidates(
  mcpParsed: URL,
  fromHeader: string | null,
): string[] {
  const out: string[] = []
  const add = (candidate: string | null) => {
    if (!candidate) return
    if (!out.includes(candidate)) out.push(candidate)
  }
  add(fromHeader)
  const path = trimEndChars(mcpParsed.pathname, '/')
  if (path.length > 0) {
    add(`${mcpParsed.origin}/.well-known/oauth-protected-resource${path}`)
  }
  add(`${mcpParsed.origin}/.well-known/oauth-protected-resource`)
  return out
}

function buildAuthServerMetadataCandidates(issuerParsed: URL): string[] {
  const path = trimEndChars(issuerParsed.pathname, '/')
  if (path.length > 0) {
    return [
      `${issuerParsed.origin}/.well-known/oauth-authorization-server${path}`,
      `${issuerParsed.origin}/.well-known/openid-configuration${path}`,
      `${issuerParsed.origin}${path}/.well-known/openid-configuration`,
    ]
  }
  return [
    `${issuerParsed.origin}/.well-known/oauth-authorization-server`,
    `${issuerParsed.origin}/.well-known/openid-configuration`,
  ]
}

/**
 * Run RFC 9728 -> RFC 8414 (+ OIDC fallback) -> RFC 7591 Dynamic Client Registration
 * for a Remote MCP `https://` URL.
 */
export async function discoverAndRegisterMcpOAuth(
  input: DiscoverAndRegisterMcpOAuthInput,
): Promise<DiscoveredMcpOAuthRegistration> {
  const { url: mcpUrl, parsed: mcpParsed } = await validateStrictHttpsPublicUrl(
    input.mcpUrl,
    'mcpUrl',
    input.lookup,
  )
  const redirectUri = validateHubRedirectUri(input.redirectUri)

  // Step 1: Lightweight header-only probe of mcpUrl for 401 WWW-Authenticate resource_metadata.
  let headerResourceMetadataUrl: string | null = null
  try {
    const probe = await dcrFetch(mcpUrl, {
      method: 'GET',
      headers: { accept: 'application/json, text/event-stream' },
      label: 'mcpUrl',
      discardBody: true,
      lookup: input.lookup,
      fetchFn: input.fetchFn,
    })
    if (probe.status === 401) {
      const candidate = parseWwwAuthenticateResourceMetadata(probe.headers.get('www-authenticate'))
      if (candidate) {
        // Validate immediately so a hostile WWW-Authenticate URL fails closed rather than silently bypassing.
        const checked = await validateStrictHttpsPublicUrl(
          candidate,
          'resource_metadata',
          input.lookup,
        )
        headerResourceMetadataUrl = checked.url
      }
    }
  } catch (err) {
    // Re-throw SSRF / redirect / validation blocks immediately; ignore benign probe errors (e.g. 405).
    if (
      err instanceof BadRequestError ||
      err instanceof SsrfRedirectError ||
      err instanceof SsrfResponseTooLargeError
    ) {
      throw err
    }
  }

  // Step 2: RFC 9728 Protected Resource Metadata discovery.
  // A 3xx redirect on a path-scoped candidate is NEVER followed, but we continue
  // trying standard fallback candidates (e.g. root `/.well-known/oauth-protected-resource`).
  const prmCandidates = buildProtectedResourceMetadataCandidates(mcpParsed, headerResourceMetadataUrl)
  let authorizationServers: string[] = []
  let prmScopes: string[] = []
  let resourceUrl = mcpUrl
  let sawRedirectError: SsrfRedirectError | null = null

  for (const prmUrl of prmCandidates) {
    let res: { status: number; ok: boolean; headers: Headers; text: string }
    try {
      res = await dcrFetch(prmUrl, {
        method: 'GET',
        label: 'resource_metadata',
        lookup: input.lookup,
        fetchFn: input.fetchFn,
      })
    } catch (err) {
      if (err instanceof SsrfRedirectError) {
        sawRedirectError ??= err
        continue
      }
      throw err
    }
    if (!res.ok) continue
    const doc = asJsonObject(res.text)
    if (!doc) continue

    if (typeof doc.resource === 'string' && doc.resource.trim().length > 0) {
      const checkedResource = await validateStrictHttpsPublicUrl(
        doc.resource,
        'resource',
        input.lookup,
      )
      if (checkedResource.parsed.origin !== mcpParsed.origin) {
        throw new BadRequestError('protected resource metadata resource origin does not match mcpUrl')
      }
      resourceUrl = checkedResource.url
    }
    if (Array.isArray(doc.authorization_servers)) {
      const validServers: string[] = []
      for (const rawServer of doc.authorization_servers.slice(0, 5)) {
        if (typeof rawServer !== 'string' || !rawServer.trim()) continue
        const checked = await validateStrictHttpsPublicUrl(
          rawServer,
          'authorization_server',
          input.lookup,
        )
        validServers.push(checked.url)
      }
      authorizationServers = validServers
    }
    prmScopes = sanitizeScopes(doc.scopes_supported)
    sawRedirectError = null
    break
  }

  // Fallback for MCP servers that expose RFC 8414 metadata directly on the MCP origin.
  if (authorizationServers.length === 0) {
    authorizationServers = [mcpParsed.origin]
  }

  // Step 3: RFC 8414 Authorization Server Metadata (+ OIDC discovery fallback).
  let asMeta: Record<string, unknown> | null = null
  for (const issuer of authorizationServers) {
    const issuerParsed = new URL(issuer)
    for (const metaUrl of buildAuthServerMetadataCandidates(issuerParsed)) {
      let res: { status: number; ok: boolean; headers: Headers; text: string }
      try {
        res = await dcrFetch(metaUrl, {
          method: 'GET',
          label: 'authorization_server_metadata',
          lookup: input.lookup,
          fetchFn: input.fetchFn,
        })
      } catch (err) {
        if (err instanceof SsrfRedirectError) {
          sawRedirectError ??= err
          continue
        }
        throw err
      }
      if (!res.ok) continue
      const parsedDoc = asJsonObject(res.text)
      if (parsedDoc && typeof parsedDoc.authorization_endpoint === 'string') {
        asMeta = parsedDoc
        break
      }
    }
    if (asMeta) break
  }

  if (!asMeta) {
    if (sawRedirectError) {
      throw sawRedirectError
    }
    throw new HttpError(
      502,
      'Could not discover OAuth 2.1 authorization server metadata for this MCP server',
    )
  }

  const { url: authorizeUrl } = await validateStrictHttpsPublicUrl(
    typeof asMeta.authorization_endpoint === 'string' ? asMeta.authorization_endpoint : '',
    'authorization_endpoint',
    input.lookup,
  )
  const { url: tokenUrl } = await validateStrictHttpsPublicUrl(
    typeof asMeta.token_endpoint === 'string' ? asMeta.token_endpoint : '',
    'token_endpoint',
    input.lookup,
  )

  // Verify PKCE S256 support when advertised (we always enforce S256 on connect).
  if (Array.isArray(asMeta.code_challenge_methods_supported)) {
    const methods = asMeta.code_challenge_methods_supported.filter(
      (m): m is string => typeof m === 'string',
    )
    if (methods.length > 0 && !methods.includes('S256')) {
      throw new HttpError(422, 'Authorization server does not support PKCE S256')
    }
  }

  const rawRegEndpoint =
    typeof asMeta.registration_endpoint === 'string' ? asMeta.registration_endpoint.trim() : ''
  if (!rawRegEndpoint) {
    throw new DcrUnsupportedError()
  }
  const { url: registrationEndpoint } = await validateStrictHttpsPublicUrl(
    rawRegEndpoint,
    'registration_endpoint',
    input.lookup,
  )

  // Choose public PKCE client (`none`) unless the server explicitly requires confidential auth
  // (`client_secret_post` or `client_secret_basic`).
  const supportedAuthMethods = Array.isArray(asMeta.token_endpoint_auth_methods_supported)
    ? asMeta.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === 'string')
    : []
  const tokenEndpointAuthMethod: DcrTokenEndpointAuthMethod =
    supportedAuthMethods.length === 0 || supportedAuthMethods.includes('none')
      ? 'none'
      : supportedAuthMethods.includes('client_secret_post')
        ? 'client_secret_post'
        : supportedAuthMethods.includes('client_secret_basic')
          ? 'client_secret_basic'
          : 'none'

  const requestedScopes =
    input.scopes && input.scopes.length > 0 ? sanitizeScopes(input.scopes) : prmScopes

  // Step 4: RFC 7591 Dynamic Client Registration.
  const registrationPayload: Record<string, unknown> = {
    client_name: 'MoreHelm',
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: tokenEndpointAuthMethod,
    ...(requestedScopes.length > 0 ? { scope: requestedScopes.join(' ') } : {}),
  }

  const regRes = await dcrFetch(registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(registrationPayload),
    label: 'registration_endpoint',
    lookup: input.lookup,
    fetchFn: input.fetchFn,
  })

  if (
    regRes.status === 403 ||
    regRes.status === 404 ||
    regRes.status === 405 ||
    regRes.status === 501
  ) {
    throw new DcrUnsupportedError()
  }

  const regDoc = asJsonObject(regRes.text)
  if (!regRes.ok || !regDoc) {
    const rawErr = typeof regDoc?.error === 'string' ? regDoc.error.trim() : ''
    const safeErr = SAFE_ERROR_CODE_RE.test(rawErr) ? rawErr : `HTTP ${regRes.status}`
    throw new HttpError(502, `Dynamic client registration failed (${safeErr})`)
  }

  const clientId = typeof regDoc.client_id === 'string' ? regDoc.client_id.trim() : ''
  if (!clientId || clientId.length > MAX_CLIENT_ID_LEN) {
    throw new HttpError(502, 'Dynamic client registration returned an invalid client_id')
  }

  if (Array.isArray(regDoc.redirect_uris)) {
    const returnedUris = regDoc.redirect_uris.filter((u): u is string => typeof u === 'string')
    if (!returnedUris.includes(redirectUri)) {
      throw new HttpError(
        502,
        'Dynamic client registration returned redirect_uris that do not match this hub callback URL',
      )
    }
  }

  const rawClientSecret =
    typeof regDoc.client_secret === 'string' ? regDoc.client_secret.trim() : ''
  if (rawClientSecret.length > MAX_CLIENT_SECRET_LEN) {
    throw new HttpError(502, 'Dynamic client registration returned an oversized client_secret')
  }

  const returnedScopes = sanitizeScopes(regDoc.scope)
  const finalScopes =
    input.scopes && input.scopes.length > 0
      ? requestedScopes
      : returnedScopes.length > 0
        ? returnedScopes
        : prmScopes

  const returnedAuthMethod: DcrTokenEndpointAuthMethod =
    regDoc.token_endpoint_auth_method === 'client_secret_basic' ||
    regDoc.token_endpoint_auth_method === 'client_secret_post' ||
    regDoc.token_endpoint_auth_method === 'none'
      ? regDoc.token_endpoint_auth_method
      : tokenEndpointAuthMethod

  return {
    clientId,
    ...(rawClientSecret.length > 0 ? { clientSecret: rawClientSecret } : {}),
    authorizeUrl,
    tokenUrl,
    scopes: finalScopes,
    mcpUrl,
    resourceUrl,
    ...(returnedAuthMethod !== 'none' ? { tokenEndpointAuthMethod: returnedAuthMethod } : {}),
  }
}
