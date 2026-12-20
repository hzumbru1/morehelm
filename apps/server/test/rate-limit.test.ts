/**
 * Auth rate-limiting tests (fixed-window, in-memory).
 *
 * Covers the limiter itself and the three protected routes:
 *   POST /api/auth/register, POST /api/auth/login, GET /api/auth/oidc/start.
 * Logout, `/me` and the OIDC callback are intentionally not limited.
 *
 * Each test sets `AUTH_RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_WINDOW_MS` and calls
 * `resetRateLimits()` so windows never leak between tests.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import {
  AUTH_RATE_LIMIT_MAX_ENV,
  AUTH_RATE_LIMIT_WINDOW_MS_ENV,
  DEFAULT_AUTH_RATE_LIMIT_MAX,
  DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
  FixedWindowRateLimiter,
  RATE_LIMITED_ERROR,
  enforceUserRateLimit,
  resetRateLimits,
  resolveRateLimitConfig,
} from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { createTestDb } from './helpers/db.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

const MANAGED_ENV = [AUTH_RATE_LIMIT_MAX_ENV, AUTH_RATE_LIMIT_WINDOW_MS_ENV] as const

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  await app.ready()
  return app
}

async function register(
  app: FastifyInstance,
  email: string,
  remoteAddress?: string,
): Promise<{ status: number; body: unknown; headers: Record<string, unknown> }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name: 'Rate' },
    ...(remoteAddress ? { remoteAddress } : {}),
  })
  return { status: res.statusCode, body: res.json(), headers: res.headers }
}

function setLimit(max: number, windowMs?: number): void {
  process.env[AUTH_RATE_LIMIT_MAX_ENV] = String(max)
  if (windowMs !== undefined) process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV] = String(windowMs)
  // Drop any window created under the previous settings; the next request
  // re-reads the environment lazily.
  resetRateLimits()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('rate limit configuration', () => {
  let savedEnv: Record<string, string | undefined>

  beforeEach(() => {
    savedEnv = {}
    for (const name of MANAGED_ENV) {
      savedEnv[name] = process.env[name]
      delete process.env[name]
    }
    resetRateLimits()
  })

  afterEach(() => {
    for (const name of MANAGED_ENV) {
      const value = savedEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    resetRateLimits()
  })

  it('defaults to 20 requests per 5 minutes', () => {
    expect(resolveRateLimitConfig({} as NodeJS.ProcessEnv)).toEqual({
      max: DEFAULT_AUTH_RATE_LIMIT_MAX,
      windowMs: DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
    })
    expect(DEFAULT_AUTH_RATE_LIMIT_MAX).toBe(20)
    expect(DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS).toBe(300_000)
  })

  it('reads the environment and falls back on invalid values', () => {
    expect(resolveRateLimitConfig({
      [AUTH_RATE_LIMIT_MAX_ENV]: '3',
      [AUTH_RATE_LIMIT_WINDOW_MS_ENV]: '1000',
    } as NodeJS.ProcessEnv)).toEqual({ max: 3, windowMs: 1000 })

    for (const bad of ['', '0', '-1', 'abc', '1.5']) {
      expect(resolveRateLimitConfig({
        [AUTH_RATE_LIMIT_MAX_ENV]: bad,
        [AUTH_RATE_LIMIT_WINDOW_MS_ENV]: bad,
      } as NodeJS.ProcessEnv)).toEqual({
        max: DEFAULT_AUTH_RATE_LIMIT_MAX,
        windowMs: DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS,
      })
    }
  })
})

describe('FixedWindowRateLimiter', () => {
  it('allows `max` requests per key, then reports Retry-After until the window resets', () => {
    const limiter = new FixedWindowRateLimiter({ max: 2, windowMs: 1000 })

    const first = limiter.check('ip|route', 10_000)
    expect(first).toMatchObject({ allowed: true, limit: 2, remaining: 1, retryAfterSeconds: 0 })
    const second = limiter.check('ip|route', 10_000)
    expect(second).toMatchObject({ allowed: true, limit: 2, remaining: 0 })

    const blocked = limiter.check('ip|route', 10_500)
    expect(blocked.allowed).toBe(false)
    expect(blocked.remaining).toBe(0)
    expect(blocked.retryAfterSeconds).toBe(1) // 500ms left, rounded up

    // A different window key has its own budget.
    expect(limiter.check('other-ip|route', 10_500).allowed).toBe(true)

    // Once the window elapsed, the counter starts again.
    expect(limiter.check('ip|route', 11_000).allowed).toBe(true)
  })

  it('clears every counter on reset()', () => {
    const limiter = new FixedWindowRateLimiter({ max: 1, windowMs: 60_000 })
    expect(limiter.check('a', 0).allowed).toBe(true)
    expect(limiter.check('a', 0).allowed).toBe(false)
    expect(limiter.size).toBe(1)
    limiter.reset()
    expect(limiter.size).toBe(0)
    expect(limiter.check('a', 0).allowed).toBe(true)
  })

  it('enforceUserRateLimit throttles across both distinct IPs (same user) and distinct users (same IP)', async () => {
    const prevMax = process.env[AUTH_RATE_LIMIT_MAX_ENV]
    const prevWin = process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV]
    process.env[AUTH_RATE_LIMIT_MAX_ENV] = '2'
    process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV] = '60000'
    resetRateLimits()

    const localApp = Fastify({ forceCloseConnections: true })
    localApp.post<{ Body: { userId: string } }>('/test-user-rl', async (request, reply) => {
      if (enforceUserRateLimit(request, reply, 'test.user.route', request.body.userId)) {
        return reply
      }
      return reply.send({ ok: true })
    })
    await localApp.ready()

    try {
      // Same user across rotating IPs hits per-user cap on 3rd attempt
      expect(
        (
          await localApp.inject({
            method: 'POST',
            url: '/test-user-rl',
            remoteAddress: '10.0.0.1',
            payload: { userId: 'u-1' },
          })
        ).statusCode,
      ).toBe(200)
      expect(
        (
          await localApp.inject({
            method: 'POST',
            url: '/test-user-rl',
            remoteAddress: '10.0.0.2',
            payload: { userId: 'u-1' },
          })
        ).statusCode,
      ).toBe(200)
      const userBlocked = await localApp.inject({
        method: 'POST',
        url: '/test-user-rl',
        remoteAddress: '10.0.0.3',
        payload: { userId: 'u-1' },
      })
      expect(userBlocked.statusCode).toBe(429)
      expect(userBlocked.json()).toEqual({ error: RATE_LIMITED_ERROR })

      // Different users from same IP hit per-IP cap on 3rd attempt
      expect(
        (
          await localApp.inject({
            method: 'POST',
            url: '/test-user-rl',
            remoteAddress: '10.9.9.9',
            payload: { userId: 'u-2' },
          })
        ).statusCode,
      ).toBe(200)
      expect(
        (
          await localApp.inject({
            method: 'POST',
            url: '/test-user-rl',
            remoteAddress: '10.9.9.9',
            payload: { userId: 'u-3' },
          })
        ).statusCode,
      ).toBe(200)
      const ipBlocked = await localApp.inject({
        method: 'POST',
        url: '/test-user-rl',
        remoteAddress: '10.9.9.9',
        payload: { userId: 'u-4' },
      })
      expect(ipBlocked.statusCode).toBe(429)
    } finally {
      await localApp.close()
      if (prevMax === undefined) delete process.env[AUTH_RATE_LIMIT_MAX_ENV]
      else process.env[AUTH_RATE_LIMIT_MAX_ENV] = prevMax
      if (prevWin === undefined) delete process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV]
      else process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV] = prevWin
      resetRateLimits()
    }
  })
})

describe('auth route rate limiting', () => {
  let app: FastifyInstance
  let db: Db
  let savedEnv: Record<string, string | undefined>

  beforeEach(async () => {
    savedEnv = {}
    for (const name of MANAGED_ENV) {
      savedEnv[name] = process.env[name]
      delete process.env[name]
    }
    db = await createTestDb()
    app = await buildApp(db)
    resetRateLimits()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    for (const name of MANAGED_ENV) {
      const value = savedEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    resetRateLimits()
  })

  it('throttles POST /api/auth/register with 429 + Retry-After, and resetRateLimits() clears it', async () => {
    setLimit(2, 60_000)

    expect((await register(app, 'one@example.com')).status).toBe(200)
    expect((await register(app, 'two@example.com')).status).toBe(200)

    const blocked = await register(app, 'three@example.com')
    expect(blocked.status).toBe(429)
    expect(blocked.body).toEqual({ error: RATE_LIMITED_ERROR })
    expect(RATE_LIMITED_ERROR).toBe('too many attempts; try again later')
    const retryAfter = Number(blocked.headers['retry-after'])
    expect(Number.isInteger(retryAfter)).toBe(true)
    expect(retryAfter).toBeGreaterThanOrEqual(1)
    expect(retryAfter).toBeLessThanOrEqual(60)

    // The throttled request never reached the handler: no third account exists.
    const users = await db.all<{ email: string }>('SELECT email FROM users ORDER BY email')
    expect(users.map((row) => row.email)).toEqual(['one@example.com', 'two@example.com'])

    resetRateLimits()
    expect((await register(app, 'four@example.com')).status).toBe(200)
  })

  it('limits login and oidc/start separately from register', async () => {
    setLimit(1, 60_000)

    // register key: one allowed, the second is throttled
    expect((await register(app, 'reg@example.com')).status).toBe(200)
    expect((await register(app, 'reg2@example.com')).status).toBe(429)

    // login key has its own budget: a failed login is 401, not 429.
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'reg@example.com', password: 'wrong' },
    })
    expect(login.statusCode).toBe(401)

    // ...and a second login is throttled.
    const secondLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'reg@example.com', password: 'wrong' },
    })
    expect(secondLogin.statusCode).toBe(429)
    expect(secondLogin.json()).toEqual({ error: RATE_LIMITED_ERROR })
    expect(Number(secondLogin.headers['retry-after'])).toBeGreaterThanOrEqual(1)

    // OIDC start has its own key too: with no provider configured it redirects.
    const start = await app.inject({ method: 'GET', url: '/api/auth/oidc/start' })
    expect(start.statusCode).toBe(302)
    const secondStart = await app.inject({ method: 'GET', url: '/api/auth/oidc/start' })
    expect(secondStart.statusCode).toBe(429)
    expect(secondStart.json()).toEqual({ error: RATE_LIMITED_ERROR })
  })

  it('does not limit logout, /me or the OIDC callback', async () => {
    setLimit(1, 60_000)

    for (let i = 0; i < 5; i += 1) {
      const me = await app.inject({ method: 'GET', url: '/api/auth/me' })
      expect(me.statusCode).toBe(401)
    }
    for (let i = 0; i < 5; i += 1) {
      const logout = await app.inject({ method: 'POST', url: '/api/auth/logout' })
      expect(logout.statusCode).toBe(200)
    }
    for (let i = 0; i < 5; i += 1) {
      // Unconfigured SSO answers with a redirect, never a 429.
      const callback = await app.inject({ method: 'GET', url: '/api/auth/oidc/callback' })
      expect(callback.statusCode).toBe(302)
    }
  })

  it('keys windows by client IP', async () => {
    setLimit(1, 60_000)

    expect((await register(app, 'first-ip@example.com', '127.0.0.1')).status).toBe(200)
    expect((await register(app, 'first-ip-2@example.com', '127.0.0.1')).status).toBe(429)
    // Another client address gets a fresh budget...
    expect((await register(app, 'other-ip@example.com', '10.9.9.9')).status).toBe(200)
    // ...while the first one stays throttled.
    expect((await register(app, 'first-ip-3@example.com', '127.0.0.1')).status).toBe(429)
  })

  it('allows requests again after the window expires', async () => {
    setLimit(1, 1000)

    expect((await register(app, 'window-1@example.com')).status).toBe(200)
    expect((await register(app, 'window-2@example.com')).status).toBe(429)
    await sleep(1200)
    expect((await register(app, 'window-3@example.com')).status).toBe(200)
  })

  it('returns the shared SessionUser shape for allowed requests', async () => {
    setLimit(5, 60_000)
    const { status, body } = await register(app, 'shape@example.com')
    expect(status).toBe(200)
    const session = body as SessionUserBody
    expect(session.user.email).toBe('shape@example.com')
    expect(session.role).toBe('owner')
  })

  it('sweeps expired client windows instead of growing forever', () => {
    const limiter = new FixedWindowRateLimiter({ max: 5, windowMs: 1000 })
    limiter.check('expired-a', 0)
    limiter.check('expired-b', 0)
    expect(limiter.size).toBe(2)
    limiter.check('fresh', 1001)
    expect(limiter.size).toBe(1)
  })
})
