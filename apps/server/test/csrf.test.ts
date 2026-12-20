/**
 * Double-submit CSRF token tests.
 *
 * Uses the same lightweight Fastify app as security.test.ts (the guard plus a
 * token endpoint and one mutation route), so the token contract is exercised
 * without a database; the production wiring (the real `GET /api/auth/csrf`
 * route) is covered by the production test in security.test.ts.
 */
import cookie from '@fastify/cookie'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyInstance } from 'fastify'
import WebSocket from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CSRF_COOKIE,
  CSRF_ERROR,
  CSRF_HEADER,
  ensureCsrfToken,
  registerSecurity,
} from '../src/security.js'

const OPEN_SOCKETS = new Set<WebSocket>()

async function buildCsrfApp(): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  registerSecurity(app)
  await app.register(cookie)
  await app.register(websocket)

  app.get('/api/auth/csrf', async (request, reply) => {
    return reply.send({ csrfToken: ensureCsrfToken(request, reply) })
  })
  app.post('/api/state', async () => ({ ok: true }))
  app.get(
    '/api/socket',
    {
      websocket: true,
      preValidation: async (request, reply) => {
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
  return app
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

async function fetchToken(app: FastifyInstance, cookie = ''): Promise<{ token: string; cookie: string }> {
  const response = await app.inject({
    method: 'GET',
    url: '/api/auth/csrf',
    headers: cookie ? { cookie } : {},
  })
  expect(response.statusCode).toBe(200)
  const token = (response.json() as { csrfToken: unknown }).csrfToken
  expect(typeof token).toBe('string')
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  // A request that already carries a valid cookie gets no new Set-Cookie —
  // the cookie it sent is still the valid one.
  const issued = csrfCookieValue(response.headers['set-cookie']) || cookie
  expect(issued.startsWith(`${CSRF_COOKIE}=`)).toBe(true)
  return { token: token as string, cookie: issued }
}

async function socketHandshake(
  port: number,
  path: string,
  headers: Record<string, string>,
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

describe('CSRF tokens (double-submit cookie)', () => {
  const apps: FastifyInstance[] = []

  afterEach(async () => {
    for (const socket of OPEN_SOCKETS) {
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate()
    }
    OPEN_SOCKETS.clear()
    for (const app of apps.splice(0)) await app.close()
  })

  it('issues a token bound to its cookie and reuses it while the cookie lives', async () => {
    const app = await buildCsrfApp()
    apps.push(app)

    const first = await fetchToken(app)
    const again = await fetchToken(app, first.cookie)
    expect(again.token).toBe(first.token)
    expect(again.cookie).toBe(first.cookie)

    // A caller with no cookie gets a fresh token, not someone else's.
    const other = await fetchToken(app)
    expect(other.token).not.toBe(first.token)
  })

  it('rejects browser unsafe requests without a token and accepts them with one', async () => {
    const app = await buildCsrfApp()
    apps.push(app)
    const { token, cookie } = await fetchToken(app)

    const missing = await app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { ...sameOriginHeaders(), cookie },
      payload: {},
    })
    expect(missing.statusCode).toBe(403)
    expect(missing.json()).toEqual({ error: CSRF_ERROR })

    const wrong = await app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { ...sameOriginHeaders(), cookie, [CSRF_HEADER]: 'A'.repeat(43) },
      payload: {},
    })
    expect(wrong.statusCode).toBe(403)

    const ok = await app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { ...sameOriginHeaders(), cookie, [CSRF_HEADER]: token },
      payload: {},
    })
    expect(ok.statusCode).toBe(200)
  })

  it('binds the token to its own cookie: a token from another cookie is rejected', async () => {
    const app = await buildCsrfApp()
    apps.push(app)
    const first = await fetchToken(app)
    const second = await fetchToken(app)

    const mixed = await app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { ...sameOriginHeaders(), cookie: second.cookie, [CSRF_HEADER]: first.token },
      payload: {},
    })
    expect(mixed.statusCode).toBe(403)
    expect(mixed.json()).toEqual({ error: CSRF_ERROR })
  })

  it('protects login-shaped requests before any session exists', async () => {
    const app = await buildCsrfApp()
    apps.push(app)
    // Only the CSRF cookie is present — no wb_session yet, as on the login page.
    const { token, cookie } = await fetchToken(app)

    const missing = await app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { ...sameOriginHeaders(), cookie },
      payload: {},
    })
    expect(missing.statusCode).toBe(403)

    const ok = await app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { ...sameOriginHeaders(), cookie, [CSRF_HEADER]: token },
      payload: {},
    })
    expect(ok.statusCode).toBe(200)
  })

  it('does not require a token from non-browser API clients, even with a session cookie', async () => {
    const app = await buildCsrfApp()
    apps.push(app)

    const api = await app.inject({
      method: 'POST',
      url: '/api/state',
      headers: { cookie: 'wb_session=test' },
      payload: {},
    })
    expect(api.statusCode).toBe(200)

    const bare = await app.inject({ method: 'POST', url: '/api/state', payload: {} })
    expect(bare.statusCode).toBe(200)
  })

  it('never requires a token for safe methods', async () => {
    const app = await buildCsrfApp()
    apps.push(app)

    const crossGet = await app.inject({
      method: 'GET',
      url: '/api/auth/csrf',
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    })
    expect(crossGet.statusCode).toBe(200)
  })

  it('requires the token as a query parameter on browser WebSocket handshakes', async () => {
    const app = await buildCsrfApp()
    apps.push(app)
    await app.listen({ port: 0, host: '127.0.0.1' })
    const address = app.server.address()
    if (!address || typeof address === 'string') throw new Error('expected a TCP address')
    const { token, cookie } = await fetchToken(app)
    const origin = `http://127.0.0.1:${address.port}`
    const session = 'wb_session=test'
    const browser = { cookie: `${session}; ${cookie}`, origin, 'sec-fetch-site': 'same-origin' }

    const without = await socketHandshake(address.port, '/api/socket', browser)
    expect(without.opened).toBe(false)
    expect(without.error).toContain('403')

    const wrong = await socketHandshake(
      address.port,
      `/api/socket?csrfToken=${'B'.repeat(43)}`,
      browser,
    )
    expect(wrong.opened).toBe(false)
    expect(wrong.error).toContain('403')

    const withToken = await socketHandshake(
      address.port,
      `/api/socket?csrfToken=${encodeURIComponent(token)}`,
      browser,
    )
    expect(withToken).toEqual({ opened: true, error: '' })

    // A non-browser client (no provenance headers) still upgrades without one.
    const api = await socketHandshake(address.port, '/api/socket', { cookie: session })
    expect(api).toEqual({ opened: true, error: '' })
  })
})
