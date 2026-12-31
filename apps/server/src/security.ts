/**
 * Browser-facing request and response hardening.
 *
 * Two layers protect state-changing browser requests:
 *
 * 1. CSRF tokens (primary defence) — double-submit cookie. `GET
 *    /api/auth/csrf` (registered in routes/auth.ts) issues a random token and
 *    sets it as the readable `morehelm_csrf` cookie; the web SPA and the
 *    desktop-shell webview send it back as the `x-csrf-token` header on
 *    unsafe requests (and as the `csrfToken` query parameter on WebSocket
 *    handshakes, which cannot carry headers). The server accepts the request
 *    only when the submitted token equals the cookie, compared in constant
 *    time. A token is bound to the cookie, not to the session, so it also
 *    protects login/registration (login CSRF) before any session exists.
 * 2. Same-origin guard (defence in depth) — Origin/Referer/Sec-Fetch-Site
 *    checks, kept exactly as before. A cross-origin request is rejected even
 *    with a valid token.
 *
 * Both layers apply only to requests with browser provenance (an Origin,
 * Referer or Sec-Fetch-Site header). Browsers always attach Origin to unsafe
 * requests and Sec-Fetch-Site to all requests, and an attacker cannot suppress
 * them from a victim's browser; a request with none of these headers is a
 * non-browser API client (curl, the desktop shell's Rust login, scripts,
 * tests) that manages its own credentials and cannot be a CSRF victim, so it
 * is left alone — the session cookie is SameSite=Lax on top.
 *
 * PUBLIC_URL is an allowed origin so a reverse proxy can rewrite the internal
 * Host. When Fastify trustProxy is enabled, request.host/request.protocol also
 * honor its forwarded headers. The only cross-origin exception is the default
 * loopback Vite development origin outside production: Vite's /api proxy
 * rewrites Host but browsers still send the dev server's Origin.
 *
 * The CSP intentionally contains only frame-ancestors. It controls which pages
 * may frame MoreHelm without restricting React/xterm assets or the external
 * device pages that MoreHelm itself embeds in iframe panes.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { SESSION_TTL_SECONDS } from './auth.js'
import { getEffectivePublicUrl } from './public-url.js'
import { isSessionCookieSecure } from './tenancy.js'

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "frame-ancestors 'self'",
  'permissions-policy': 'camera=(), microphone=(self), geolocation=(), payment=(), usb=()',
}

/** Non-HttpOnly cookie carrying the CSRF token (the SPA reads it via the token endpoint). */
export const CSRF_COOKIE = 'morehelm_csrf'
/** Header the SPA/desktop webview sends the token back in on unsafe requests. */
export const CSRF_HEADER = 'x-csrf-token'
/** Query parameter carrying the token on WebSocket handshakes (no headers there). */
export const CSRF_QUERY_PARAM = 'csrfToken'
/** Error body for a missing/invalid token (the web client matches on it for its one retry). */
export const CSRF_ERROR = 'csrf token missing or invalid'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const LOCAL_VITE_ORIGINS = new Set([
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://[::1]:5173',
])
const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/
const BROWSER_BRIDGE_EXTENSION_PATHS = new Set([
  '/api/browser-bridge/extension/heartbeat',
  '/api/browser-bridge/extension/poll',
  '/api/browser-bridge/extension/result',
])

/** 32 random bytes, base64url without padding — always 43 characters. */
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

/**
 * Tokens already issued for a request, so the token endpoint and any later
 * `Set-Cookie` in the same request lifecycle agree on one value instead of
 * issuing (and setting) two different ones.
 */
const issuedTokens = new WeakMap<FastifyRequest, string>()

/** Install the same-origin guard, the CSRF check and security headers on every app route. */
export function registerSecurity(app: FastifyInstance): void {
  // preValidation still precedes every route's auth/handler, but runs after
  // @fastify/websocket's onRequest marker so rejected upgrades get its normal
  // socket cleanup instead of leaving a raw connection open.
  app.addHook('preValidation', async (request, reply) => {
    if (isAllowedBrowserRequest(request)) return
    return reply.code(403).send({ error: 'cross-origin request denied' })
  })

  app.addHook('preValidation', async (request, reply) => {
    if (hasValidCsrfToken(request)) return
    return reply.code(403).send({ error: CSRF_ERROR })
  })

  app.addHook('onSend', async (_request, reply, payload) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (!reply.hasHeader(name)) reply.header(name, value)
    }
    return payload
  })
}

/**
 * True for requests the browser guard does not need to reject.
 *
 * Unsafe HTTP methods are checked even before login (to prevent login CSRF).
 * WebSocket upgrades are checked despite using GET because browsers attach the
 * session cookie to their handshakes. Safe HTTP methods, including the OIDC
 * callback, are not subjected to Origin enforcement.
 */
function isAllowedBrowserRequest(request: FastifyRequest): boolean {
  const websocketUpgrade = header(request, 'upgrade')?.toLowerCase() === 'websocket'
  if (SAFE_METHODS.has(request.method.toUpperCase()) && !websocketUpgrade) return true
  if (isAuthorizedChromeExtensionRelayRequest(request)) return true

  const fetchSite = header(request, 'sec-fetch-site')
  if (fetchSite?.split(',').some((value) => value.trim().toLowerCase() === 'cross-site')) {
    return false
  }

  const allowed = allowedOrigins(request)
  const origin = header(request, 'origin')
  if (origin !== undefined && !matchesOrigin(origin, allowed, false)) return false

  const referer = header(request, 'referer')
  if (referer !== undefined && !matchesOrigin(referer, allowed, true)) return false

  // No Origin/Referer is normal for non-browser API and ws clients. Browsers
  // send Origin on unsafe requests/WebSockets, and Sec-Fetch-Site above still
  // fails closed for cross-site requests that omit it through a policy.
  return true
}

/**
 * True when no CSRF token is required, or the submitted token matches the
 * `morehelm_csrf` cookie.
 *
 * A token is required only for browser-provenance requests (see the module
 * docblock) that use an unsafe method or upgrade to WebSocket. HTTP requests
 * submit the token in the `x-csrf-token` header; WebSocket handshakes submit
 * it as the `csrfToken` query parameter because browsers cannot set handshake
 * headers. Non-browser clients (no Origin/Referer/Sec-Fetch-Site) are exempt:
 * they present their own credentials explicitly and cannot be tricked into
 * ambiently attaching the victim's cookies.
 */
function hasValidCsrfToken(request: FastifyRequest): boolean {
  const websocketUpgrade = header(request, 'upgrade')?.toLowerCase() === 'websocket'
  if (SAFE_METHODS.has(request.method.toUpperCase()) && !websocketUpgrade) return true
  if (isAuthorizedChromeExtensionRelayRequest(request)) return true
  if (!hasBrowserProvenance(request)) return true

  const cookie = readCookieValue(request, CSRF_COOKIE)
  if (cookie === undefined || !CSRF_TOKEN_PATTERN.test(cookie)) return false
  const submitted = websocketUpgrade ? csrfQueryParam(request) : header(request, CSRF_HEADER)
  if (submitted === undefined || !CSRF_TOKEN_PATTERN.test(submitted)) return false
  return tokensEqual(submitted, cookie)
}

/** True when the request carries a header only a browser sends. */
function hasBrowserProvenance(request: FastifyRequest): boolean {
  return (
    header(request, 'origin') !== undefined ||
    header(request, 'referer') !== undefined ||
    header(request, 'sec-fetch-site') !== undefined
  )
}

/**
 * True ONLY for Chrome MV3 extension relay calls (`/api/browser-bridge/extension/*`)
 * authenticating explicitly via `Authorization: Bearer ...` from a `chrome-extension://`
 * origin (and never carrying ambient cookies). Those endpoints ignore session cookies
 * completely, so cookie CSRF is impossible, while web origins are still refused.
 */
function isAuthorizedChromeExtensionRelayRequest(request: FastifyRequest): boolean {
  const rawPath = (request.raw.url ?? '').split('?')[0] ?? ''
  let decodedPath = rawPath
  try {
    decodedPath = decodeURIComponent(rawPath)
  } catch {
    /* keep raw */
  }
  const pathname = request.routeOptions?.url ?? decodedPath
  if (!BROWSER_BRIDGE_EXTENSION_PATHS.has(pathname)) return false
  const auth = header(request, 'authorization')
  if (!auth || auth.length <= 7 || auth.slice(0, 6).toLowerCase() !== 'bearer') return false
  const origin = header(request, 'origin')
  if (origin !== undefined && !CHROME_EXTENSION_ORIGIN_RE.test(origin)) return false
  const referer = header(request, 'referer')
  if (referer !== undefined && !referer.startsWith('chrome-extension://')) return false
  return true
}

/** `csrfToken` query parameter of a WebSocket handshake URL, if any. */
function csrfQueryParam(request: FastifyRequest): string | undefined {
  const query = request.query as Record<string, unknown> | undefined
  const value = query?.[CSRF_QUERY_PARAM]
  return typeof value === 'string' ? value.trim() : undefined
}

/** Constant-time equality for two token strings (false on length mismatch). */
function tokensEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8')
  const bBuf = Buffer.from(b, 'utf8')
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf)
}

/**
 * Issue (or return the already-issued) CSRF token for this request and set
 * the `morehelm_csrf` cookie when the request has no valid one.
 *
 * Called by `GET /api/auth/csrf` (routes/auth.ts). The cookie is readable by
 * JavaScript by design — that is what double-submit means — and it is not a
 * credential on its own: without the matching submitted token value the
 * request is rejected, and the token is only ever issued to the hub's own
 * origin. The cookie is `SameSite=Lax` and `Secure` exactly when the session
 * cookie is, so it is never sent over plain HTTP to a TLS hub.
 */
export function ensureCsrfToken(request: FastifyRequest, reply: FastifyReply): string {
  const issued = issuedTokens.get(request)
  if (issued !== undefined) return issued

  const existing = readCookieValue(request, CSRF_COOKIE)
  if (existing !== undefined && CSRF_TOKEN_PATTERN.test(existing)) {
    issuedTokens.set(request, existing)
    return existing
  }

  const token = randomBytes(32).toString('base64url')
  setCsrfCookie(reply, token, request)
  issuedTokens.set(request, token)
  return token
}

/** `Set-Cookie` for the CSRF token (plugin or plain header, like the session cookie). */
function setCsrfCookie(reply: FastifyReply, token: string, request?: FastifyRequest): void {
  const effectiveRequest = request ?? (reply as Partial<FastifyReply>).request
  const secure = isSessionCookieSecure(process.env, effectiveRequest)
  const cookieReply = reply as FastifyReply & {
    setCookie?: (name: string, value: string, options: Record<string, unknown>) => unknown
  }
  if (typeof cookieReply.setCookie === 'function') {
    cookieReply.setCookie(CSRF_COOKIE, token, {
      path: '/',
      httpOnly: false,
      sameSite: 'lax',
      maxAge: SESSION_TTL_SECONDS,
      secure,
    })
    return
  }
  reply.header('set-cookie', serializeCsrfCookie(token, effectiveRequest))
}

/** Cookie `Set-Cookie` value for a CSRF token. */
export function serializeCsrfCookie(token: string, request?: FastifyRequest): string {
  const parts = [
    `${CSRF_COOKIE}=${token}`,
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ]
  if (isSessionCookieSecure(process.env, request)) parts.push('Secure')
  return parts.join('; ')
}

/** Request and explicitly configured public origins, compared canonically. */
function allowedOrigins(request: FastifyRequest): Set<string> {
  const origins = new Set<string>()
  const requestOrigin = requestOriginUrl(request)
  if (requestOrigin) origins.add(requestOrigin.origin)

  const effectivePublicUrl = parseHttpUrl(getEffectivePublicUrl(process.env) ?? '')
  if (effectivePublicUrl) origins.add(effectivePublicUrl.origin)

  const envPublicUrl = parseHttpUrl(process.env.PUBLIC_URL?.trim() ?? '')
  if (envPublicUrl) origins.add(envPublicUrl.origin)

  // Preserve the default npm dev setup: browser :5173 -> Vite proxy -> :8787.
  // Never enable this exception in the production image/process.
  if (
    process.env.NODE_ENV !== 'production' &&
    requestOrigin &&
    isLoopbackHostname(requestOrigin.hostname)
  ) {
    for (const origin of LOCAL_VITE_ORIGINS) origins.add(origin)
  }
  return origins
}

function requestOriginUrl(request: FastifyRequest): URL | null {
  const protocol = request.protocol === 'https' ? 'https:' : request.protocol === 'http' ? 'http:' : null
  if (!protocol) return null
  const host = request.host || request.headers.host || ''
  return parseHttpUrl(`${protocol}//${host}`)
}

/** Origin is an origin only; Referer may additionally contain path/query. */
function matchesOrigin(value: string, allowed: Set<string>, referer: boolean): boolean {
  const url = parseHttpUrl(value.trim())
  if (!url || url.username || url.password) return false
  if (!referer && (url.pathname !== '/' || url.search || url.hash)) return false
  return allowed.has(url.origin)
}

function parseHttpUrl(value: string): URL | null {
  if (!value || value.toLowerCase() === 'null') return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1'
}

/** Read one request header; duplicate values are kept invalid rather than picked. */
function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name]
  if (Array.isArray(value)) return value.length === 1 ? value[0]?.trim() : ''
  return value?.trim()
}

/**
 * One cookie value from the cookie plugin, with a raw-header fallback (the
 * plugin is registered after `registerSecurity`, and some test apps omit it).
 */
function readCookieValue(request: FastifyRequest, name: string): string | undefined {
  const cookies = (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies
  const fromPlugin = cookies?.[name]
  if (typeof fromPlugin === 'string' && fromPlugin.length > 0) return fromPlugin

  const raw = request.headers.cookie
  if (typeof raw !== 'string') return undefined
  for (const part of raw.split(';')) {
    const trimmed = part.trim()
    if (!trimmed.startsWith(`${name}=`)) continue
    const value = trimmed.slice(name.length + 1).trim()
    return value.replace(/^"|"$/g, '')
  }
  return undefined
}
