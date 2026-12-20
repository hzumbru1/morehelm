/**
 * Browser CSRF/origin, WebSocket-upgrade, and response-header hardening tests.
 * Uses real HTTP upgrades for the WS cases and the production app factory for
 * the wiring/auth mutation case; no browser-only behavior is mocked away.
 */
import cookie from '@fastify/cookie'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyInstance } from 'fastify'
import WebSocket from 'ws'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp as buildProductionApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import {
  CSRF_COOKIE,
  CSRF_ERROR,
  CSRF_HEADER,
  SECURITY_HEADERS,
  ensureCsrfToken,
  registerSecurity,
} from '../src/security.js'
import { createTestDb } from './helpers/db.js'

const MANAGED_ENV = ['PUBLIC_URL', 'ALLOW_REGISTRATION'] as const
const OPEN_SOCKETS = new Set<WebSocket>()

interface TestApp {
  app: FastifyInstance
  mutationCount(): number
  upgradeAuthCount(): number
}

async function buildSecurityApp(options: { trustProxy?: boolean } = {}): Promise<TestApp> {
  const app = Fastify({
    trustProxy: options.trustProxy ?? false,
    forceCloseConnections: true,
  })
  let mutations = 0
  let upgradeAuthChecks = 0
  registerSecurity(app)
  await app.register(cookie)
  await app.register(websocket)

  app.post('/api/state', async () => {
    mutations += 1
    return { ok: true }
  })
  app.get('/api/auth/oidc/callback', async () => ({ ok: true }))
  app.get('/api/custom-csp', async (_request, reply) => {
    return reply
      .header('content-security-policy', "sandbox; default-src 'none'")
      .send({ ok: true })
  })
  // Same token endpoint as the production auth routes (routes/auth.ts), so
  // the guard tests can fetch a token the way the SPA does.
  app.get('/api/auth/csrf', async (request, reply) => {
    return reply.send({ csrfToken: ensureCsrfToken(request, reply) })
  })
  app.get(
    '/api/socket',
    {
      websocket: true,
      preValidation: async (request, reply) => {
        upgradeAuthChecks += 1
        // The browser cases send `wb_session=test` alongside the CSRF cookie.
        if (!request.headers.cookie?.includes('wb_session=test')) {
          return reply.code(401).send({ error: 'unauthorized' })
        }
      },
    },
    async (socket) => {
      socket.send('ready')
      socket.close()
    },
  )
  await app.ready()
  return {
    app,
    mutationCount: () => mutations,
    upgradeAuthCount: () => upgradeAuthChecks,
  }
}

function sameOriginHeaders(host = 'app.example.test'): Record<string, string> {
  return {
    host,
    origin: `http://${host}`,
    'sec-fetch-site': 'same-origin',
  }
}

/** `overseer_csrf=…` from a response's Set-Cookie header(s). */
function csrfCookieValue(setCookie: string | string[] | undefined): string {
  const values = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []
  const found = values.find((value) => value.startsWith(`${CSRF_COOKIE}=`))
  return found?.split(';')[0] ?? ''
}

/** Fetch a token + cookie from the test app, the way the SPA does. */
async function fetchToken(app: FastifyInstance): Promise<{ token: string; cookie: string }> {
  const response = await app.inject({ method: 'GET', url: '/api/auth/csrf' })
  expect(response.statusCode).toBe(200)
  const token = (response.json() as { csrfToken: string }).csrfToken
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  return { token, cookie: csrfCookieValue(response.headers['set-cookie']) }
}

/** Same-origin browser headers carrying a valid CSRF token + cookie. */
function browserHeadersWithToken(
  token: string,
  cookie: string,
  host = 'app.example.test',
): Record<string, string> {
  return { ...sameOriginHeaders(host), cookie, [CSRF_HEADER]: token }
}

async function socketHandshake(
  port: number,
  headers: Record<string, string>,
  path = '/api/socket',
): Promise<{ opened: boolean; error: string }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers })
  OPEN_SOCKETS.add(ws)
  ws.on('close', () => OPEN_SOCKETS.delete(ws))
  ws.on('error', () => {})
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('WebSocket handshake timed out'))
    }, 5000)
    ws.once('open', () => {
      // Do not let app.close() race a still-closing client.
      ws.once('close', () => {
        clearTimeout(timer)
        resolve({ opened: true, error: '' })
      })
      ws.close()
    })
    ws.once('error', (error: Error) => {
      clearTimeout(timer)
      OPEN_SOCKETS.delete(ws)
      resolve({ opened: false, error: error.message })
    })
  })
}

describe('HTTP and WebSocket security', () => {
  let savedEnv: Map<string, string | undefined>
  const apps: FastifyInstance[] = []

  beforeEach(() => {
    savedEnv = new Map(MANAGED_ENV.map((name) => [name, process.env[name]]))
    for (const name of MANAGED_ENV) delete process.env[name]
  })

  afterEach(async () => {
    for (const socket of OPEN_SOCKETS) {
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate()
    }
    OPEN_SOCKETS.clear()
    for (const app of apps.splice(0)) await app.close()
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('adds conservative security headers to success and error responses', async () => {
    const context = await buildSecurityApp()
    apps.push(context.app)

    const ok = await context.app.inject({ method: 'GET', url: '/api/auth/oidc/callback' })
    expect(ok.statusCode).toBe(200)
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(ok.headers[name]).toBe(value)
    expect(ok.headers['x-content-type-options']).toBe('nosniff')
    expect(ok.headers['referrer-policy']).toBe('no-referrer')
    expect(ok.headers['content-security-policy']).toBe("frame-ancestors 'self'")
    expect(ok.headers['content-security-policy']).not.toContain('frame-src')
    expect(ok.headers['permissions-policy']).toContain('camera=()')
    expect(ok.headers['permissions-policy']).toContain('microphone=(self)')

    const customCsp = await context.app.inject({ method: 'GET', url: '/api/custom-csp' })
    expect(customCsp.statusCode).toBe(200)
    expect(customCsp.headers['content-security-policy']).toBe("sandbox; default-src 'none'")
    expect(customCsp.headers['x-content-type-options']).toBe('nosniff')
    expect(customCsp.headers['referrer-policy']).toBe('no-referrer')

    const missing = await context.app.inject({ method: 'GET', url: '/missing' })
    expect(missing.statusCode).toBe(404)
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(missing.headers[name]).toBe(value)
    }
  })

  it('rejects cross-site unsafe browser requests but allows same-origin and API clients', async () => {
    const context = await buildSecurityApp()
    apps.push(context.app)
    const payload = { value: 'changed' }
    const { token, cookie } = await fetchToken(context.app)

    const crossOrigin = await context.app.inject({
      method: 'POST',
      url: '/api/state',
      headers: {
        ...sameOriginHeaders(),
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        cookie: 'wb_session=victim',
      },
      payload,
    })
    expect(crossOrigin.statusCode).toBe(403)
    expect(context.mutationCount()).toBe(0)

    // The origin guard stays as defence in depth: even a valid token does not
    // rescue a cross-origin request.
    const crossWithToken = await context.app.inject({
      method: 'POST',
      url: '/api/state',
      headers: {
        ...browserHeadersWithToken(token, cookie),
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      payload,
    })
    expect(crossWithToken.statusCode).toBe(403)
    expect(context.mutationCount()).toBe(0)

    const crossFetch = await context.app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { host: 'app.example.test', 'sec-fetch-site': 'cross-site' },
      payload,
    })
    expect(crossFetch.statusCode).toBe(403)

    const badReferer = await context.app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { host: 'app.example.test', referer: 'https://evil.example/form' },
      payload,
    })
    expect(badReferer.statusCode).toBe(403)
    expect(context.mutationCount()).toBe(0)

    // Same-origin without a token is now a CSRF rejection, not a mutation.
    const sameWithoutToken = await context.app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { ...sameOriginHeaders(), cookie },
      payload,
    })
    expect(sameWithoutToken.statusCode).toBe(403)
    expect(sameWithoutToken.json()).toEqual({ error: CSRF_ERROR })
    expect(context.mutationCount()).toBe(0)

    const sameOrigin = await context.app.inject({
      method: 'POST',
      url: '/api/state',
      headers: browserHeadersWithToken(token, cookie),
      payload,
    })
    expect(sameOrigin.statusCode).toBe(200)
    const sameReferer = await context.app.inject({
      method: 'PUT',
      url: '/api/state',
      headers: {
        host: 'app.example.test',
        referer: 'http://app.example.test/settings',
        cookie,
        [CSRF_HEADER]: token,
      },
      payload,
    })
    // Fastify has no PUT route, but the guard accepts it and routing reaches 404.
    expect(sameReferer.statusCode).toBe(404)
    expect(context.mutationCount()).toBe(1)

    const api = await context.app.inject({ method: 'POST', url: '/api/state', payload })
    expect(api.statusCode).toBe(200)
    expect(context.mutationCount()).toBe(2)
  })

  it('accepts PUBLIC_URL and trusted forwarded origins, including local Vite development', async () => {
    process.env.PUBLIC_URL = 'https://overseeker.example.com'
    const proxied = await buildSecurityApp()
    apps.push(proxied.app)
    const proxiedToken = await fetchToken(proxied.app)
    const publicOrigin = await proxied.app.inject({
      method: 'POST',
      url: '/api/state',
      headers: {
        host: 'internal:8787',
        origin: 'https://overseeker.example.com',
        cookie: proxiedToken.cookie,
        [CSRF_HEADER]: proxiedToken.token,
      },
      payload: {},
    })
    expect(publicOrigin.statusCode).toBe(200)

    const trusted = await buildSecurityApp({ trustProxy: true })
    apps.push(trusted.app)
    const trustedToken = await fetchToken(trusted.app)
    const forwarded = await trusted.app.inject({
      method: 'POST',
      url: '/api/state',
      headers: {
        host: 'internal:8787',
        'x-forwarded-host': 'app.example.com',
        'x-forwarded-proto': 'https',
        origin: 'https://app.example.com',
        cookie: trustedToken.cookie,
        [CSRF_HEADER]: trustedToken.token,
      },
      payload: {},
    })
    expect(forwarded.statusCode).toBe(200)

    const dev = await trusted.app.inject({
      method: 'POST',
      url: '/api/state',
      headers: {
        host: '127.0.0.1:8787',
        origin: 'http://localhost:5173',
        'sec-fetch-site': 'same-origin',
        cookie: trustedToken.cookie,
        [CSRF_HEADER]: trustedToken.token,
      },
      payload: {},
    })
    expect(dev.statusCode).toBe(200)
  })

  it('does not apply unsafe-method origin rejection to the OIDC GET callback', async () => {
    const context = await buildSecurityApp()
    apps.push(context.app)
    const response = await context.app.inject({
      method: 'GET',
      url: '/api/auth/oidc/callback?code=test&state=test',
      headers: { origin: 'https://idp.example', 'sec-fetch-site': 'cross-site' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ok: true })
  })

  it('refuses a cross-site cookie-authenticated WebSocket and accepts same-origin/API upgrades', async () => {
    const context = await buildSecurityApp()
    apps.push(context.app)
    await context.app.listen({ port: 0, host: '127.0.0.1' })
    const address = context.app.server.address()
    if (!address || typeof address === 'string') throw new Error('expected a TCP address')
    const origin = `http://127.0.0.1:${address.port}`
    const { token, cookie } = await fetchToken(context.app)
    const browserCookie = `wb_session=test; ${cookie}`

    const cross = await socketHandshake(address.port, {
      cookie: 'wb_session=test',
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    })
    expect(cross.opened).toBe(false)
    expect(cross.error).toContain('403')
    expect(context.upgradeAuthCount()).toBe(0)

    // Same-origin without the token query parameter is a CSRF rejection.
    const sameWithoutToken = await socketHandshake(address.port, {
      cookie: browserCookie,
      origin,
      'sec-fetch-site': 'same-origin',
    })
    expect(sameWithoutToken.opened).toBe(false)
    expect(sameWithoutToken.error).toContain('403')
    expect(context.upgradeAuthCount()).toBe(0)

    const same = await socketHandshake(
      address.port,
      {
        cookie: browserCookie,
        origin,
        'sec-fetch-site': 'same-origin',
      },
      `/api/socket?csrfToken=${encodeURIComponent(token)}`,
    )
    expect(same).toEqual({ opened: true, error: '' })

    const api = await socketHandshake(address.port, { cookie: 'wb_session=test' })
    expect(api).toEqual({ opened: true, error: '' })
    expect(context.upgradeAuthCount()).toBe(2)
  })

  it('protects the production auth/mutation routes without blocking the same-origin UI', async () => {
    const db: Db = await createTestDb()
    const app = buildProductionApp(db)
    apps.push(app)
    try {
      const host = 'app.example.test'
      const browserHeaders = {
        ...sameOriginHeaders(host),
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        cookie: 'wb_session=victim',
      }
      for (const path of ['/api/auth/register', '/api/auth/login', '/api/auth/logout', '/api/devices']) {
        const rejected = await app.inject({ method: 'POST', url: path, headers: browserHeaders, payload: {} })
        expect(rejected.statusCode).toBe(403)
        expect(rejected.headers['x-content-type-options']).toBe('nosniff')
      }
      expect(await db.get('SELECT 1 AS x FROM users')).toBeUndefined()

      // The same-origin UI fetches its CSRF token first (GET /api/auth/csrf)
      // and sends it on every state-changing request from then on.
      const csrf = await fetchToken(app)
      const uiHeaders = (cookie: string): Record<string, string> => ({
        ...sameOriginHeaders(host),
        cookie,
        [CSRF_HEADER]: csrf.token,
      })

      const registered = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        headers: uiHeaders(csrf.cookie),
        payload: { email: 'owner@example.com', password: 'password1234', name: 'Owner' },
      })
      expect(registered.statusCode).toBe(200)
      const rawCookie = registered.headers['set-cookie']
      const session = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0] ?? ''

      const mutation = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: uiHeaders(`${session}; ${csrf.cookie}`),
        payload: { name: 'local', kind: 'local' },
      })
      expect(mutation.statusCode).toBe(200)

      const crossLogout = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { ...sameOriginHeaders(host), origin: 'https://evil.example', cookie: session },
      })
      expect(crossLogout.statusCode).toBe(403)
      const stillSignedIn = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: session } })
      expect(stillSignedIn.statusCode).toBe(200)

      const logout = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: uiHeaders(`${session}; ${csrf.cookie}`),
      })
      expect(logout.statusCode).toBe(200)
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: uiHeaders(csrf.cookie),
        payload: { email: 'owner@example.com', password: 'password1234' },
      })
      expect(login.statusCode).toBe(200)
    } finally {
      // app.close() is owned by the outer afterEach.
      await db.close()
    }
  })
})
