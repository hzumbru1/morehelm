/**
 * In-memory fixed-window rate limiting for the auth endpoints.
 *
 * The MVP runs one server process per deployment, so a small in-process
 * counter is enough to slow down credential stuffing and OIDC-start floods
 * without adding Redis: per key (`<ip>|<route>`) a window of
 * `AUTH_RATE_LIMIT_WINDOW_MS` (default 5 minutes) allows at most
 * `AUTH_RATE_LIMIT_MAX` (default 20) requests. A rejected request gets `429`
 * `{ "error": "too many attempts; try again later" }` plus a `Retry-After`
 * header in whole seconds.
 *
 * `resetRateLimits()` drops every window (and re-reads the environment on the
 * next request), which is what tests use to keep their traffic under the limit.
 *
 * Notes / non-goals: state is per process (a restart clears it, and multiple
 * replicas would each count separately), memory is bounded by the number of
 * distinct IP/route pairs seen in the current window, and there is no
 * allow-list or sliding-window smoothing.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'

/** Environment variable for the per-window request budget. */
export const AUTH_RATE_LIMIT_MAX_ENV = 'AUTH_RATE_LIMIT_MAX'

/** Environment variable for the window length, in milliseconds. */
export const AUTH_RATE_LIMIT_WINDOW_MS_ENV = 'AUTH_RATE_LIMIT_WINDOW_MS'

/** Default requests allowed per IP and route per window. */
export const DEFAULT_AUTH_RATE_LIMIT_MAX = 20

/** Default fixed window: five minutes. */
export const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 300_000

/** Error body returned by a throttled request (shared API error shape). */
export const RATE_LIMITED_ERROR = 'too many attempts; try again later'

/** Route keys the limiter is applied to (also used to build the counter key). */
export const AUTH_RATE_LIMIT_ROUTES = {
  register: 'auth.register',
  login: 'auth.login',
  oidcStart: 'auth.oidc.start',
  oidcTotp: 'auth.oidc.totp',
  recovery: 'auth.recovery',
  totpSetup: 'account.totp.setup',
  totpEnable: 'account.totp.enable',
  totpDisable: 'account.totp.disable',
  accountPassword: 'account.password',
} as const

export type AuthRateLimitRoute = (typeof AUTH_RATE_LIMIT_ROUTES)[keyof typeof AUTH_RATE_LIMIT_ROUTES]

/** Resolved limiter settings. */
export interface RateLimitConfig {
  /** Requests allowed per key per window. */
  max: number
  /** Window length in milliseconds. */
  windowMs: number
}

/** Outcome of counting one request against a key. */
export interface RateLimitDecision {
  /** False when the request is over budget and must be rejected. */
  allowed: boolean
  /** Configured request budget. */
  limit: number
  /** Requests left in the current window (0 when throttled). */
  remaining: number
  /** Epoch milliseconds at which the current window resets. */
  resetAt: number
  /** Whole seconds the client should wait; at least 1 when throttled. */
  retryAfterSeconds: number
}

/**
 * Resolve the auth limiter settings from the environment.
 *
 * Missing, non-numeric or non-positive values fall back to the defaults, so a
 * misconfigured deployment still gets a working limiter rather than none.
 */
export function resolveRateLimitConfig(env: NodeJS.ProcessEnv = process.env): RateLimitConfig {
  return {
    max: positiveInteger(env[AUTH_RATE_LIMIT_MAX_ENV], DEFAULT_AUTH_RATE_LIMIT_MAX),
    windowMs: positiveInteger(env[AUTH_RATE_LIMIT_WINDOW_MS_ENV], DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS),
  }
}

/** One counted request window. */
interface Window {
  count: number
  resetAt: number
}

/**
 * Fixed-window counter keyed by an arbitrary string.
 *
 * The first request in a window creates the counter; each later request
 * increments it. Requests over `max` are rejected until the window expires.
 * `check(key, now)` accepts an explicit clock so the window boundary can be
 * tested without sleeping.
 */
export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, Window>()
  private lastSweepAt = 0

  constructor(private readonly config: RateLimitConfig) {}

  /** Count one request against `key` and decide whether it is allowed. */
  check(key: string, now: number = Date.now()): RateLimitDecision {
    const { max, windowMs } = this.config
    // Expired one-off clients must not accumulate forever. Sweep at most once
    // per window, and hard-cap distinct keys as a final memory-safety guard.
    if (now - this.lastSweepAt >= windowMs) {
      for (const [storedKey, stored] of this.windows) {
        if (now >= stored.resetAt) this.windows.delete(storedKey)
      }
      this.lastSweepAt = now
    }
    if (this.windows.size >= 10_000 && !this.windows.has(key)) {
      const oldest = this.windows.keys().next().value
      if (oldest !== undefined) this.windows.delete(oldest)
    }
    let window = this.windows.get(key)
    if (!window || now >= window.resetAt) {
      window = { count: 0, resetAt: now + windowMs }
      this.windows.set(key, window)
    }
    window.count += 1

    const allowed = window.count <= max
    const retryAfterMs = allowed ? 0 : Math.max(0, window.resetAt - now)
    return {
      allowed,
      limit: max,
      remaining: Math.max(0, max - window.count),
      resetAt: window.resetAt,
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(retryAfterMs / 1000)),
    }
  }

  /** Clear every counter (used by {@link resetRateLimits} and tests). */
  reset(): void {
    this.windows.clear()
  }

  /** Number of live counter keys; exposed for diagnostics/tests. */
  get size(): number {
    return this.windows.size
  }
}

/** Per-route fixed-window budgets that override the default auth limiter (e.g., tunnel reconnect bursts). */
const ROUTE_RATE_LIMIT_OVERRIDES: Readonly<Record<string, RateLimitConfig>> = {
  'node.tunnel': { max: 30, windowMs: 60_000 },
  'device.tunnel.migrate': { max: 5, windowMs: 300_000 },
  'device.tunnel.rotate': { max: 5, windowMs: 300_000 },
  'device.enrollment_key': { max: 10, windowMs: 300_000 },
  'ops.ready': { max: 120, windowMs: 60_000 },
  'ops.metrics': { max: 60, windowMs: 60_000 },
}

/** The process-wide limiter, created lazily from the environment. */
let defaultLimiter: FixedWindowRateLimiter | null = null
const routeLimiters = new Map<string, FixedWindowRateLimiter>()

function defaultRateLimiter(): FixedWindowRateLimiter {
  if (defaultLimiter === null) {
    defaultLimiter = new FixedWindowRateLimiter(resolveRateLimitConfig())
  }
  return defaultLimiter
}

function limiterForRoute(routeKey: string): FixedWindowRateLimiter {
  const override = ROUTE_RATE_LIMIT_OVERRIDES[routeKey]
  if (!override) return defaultRateLimiter()
  let limiter = routeLimiters.get(routeKey)
  if (!limiter) {
    limiter = new FixedWindowRateLimiter(override)
    routeLimiters.set(routeKey, limiter)
  }
  return limiter
}

/**
 * Drop every counter and re-read `AUTH_RATE_LIMIT_*` on the next request.
 * Exported for tests (and any admin action that wants a clean slate).
 */
export function resetRateLimits(): void {
  defaultLimiter = null
  routeLimiters.clear()
}

/** Count one request for `routeKey` against the caller's IP. */
export function checkRateLimit(
  routeKey: string,
  request: FastifyRequest,
  now: number = Date.now(),
): RateLimitDecision {
  const ip = typeof request.ip === 'string' && request.ip.trim().length > 0 ? request.ip.trim() : 'unknown'
  return limiterForRoute(routeKey).check(`${ip}|${routeKey}`, now)
}

/**
 * Enforce the rate limit for one auth route.
 *
 * Returns `false` when the request may continue. When the budget is exhausted
 * the `429` response (with `Retry-After`) is sent and `true` is returned, so a
 * route can simply `if (enforceRateLimit(...)) return reply`.
 */
export function enforceRateLimit(
  request: FastifyRequest,
  reply: FastifyReply,
  routeKey: string,
  now: number = Date.now(),
): boolean {
  const decision = checkRateLimit(routeKey, request, now)
  if (decision.allowed) return false
  void reply
    .code(429)
    .header('retry-after', String(decision.retryAfterSeconds))
    .send({ error: RATE_LIMITED_ERROR })
  return true
}

/**
 * Enforce the rate limit for an authenticated route against BOTH the caller's
 * IP (`<ip>|<routeKey>`) and user id (`user:<userId>|<routeKey>`).
 *
 * Checking both keys prevents an authenticated session holder from bypassing
 * throttling by rotating source IPs while still bounding single-IP floods.
 */
export function enforceUserRateLimit(
  request: FastifyRequest,
  reply: FastifyReply,
  routeKey: string,
  userId: string,
  now: number = Date.now(),
): boolean {
  const ipDecision = checkRateLimit(routeKey, request, now)
  const userDecision = limiterForRoute(routeKey).check(`user:${userId}|${routeKey}`, now)
  if (ipDecision.allowed && userDecision.allowed) return false
  const retryAfterSeconds = Math.max(
    ipDecision.allowed ? 0 : ipDecision.retryAfterSeconds,
    userDecision.allowed ? 0 : userDecision.retryAfterSeconds,
    1,
  )
  void reply
    .code(429)
    .header('retry-after', String(retryAfterSeconds))
    .send({ error: RATE_LIMITED_ERROR })
  return true
}

/** Parse a positive integer env value, falling back to `fallback`. */
function positiveInteger(raw: string | undefined, fallback: number): number {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) return fallback
  const parsed = Number(text)
  if (!Number.isInteger(parsed) || parsed < 1) return fallback
  return parsed
}
