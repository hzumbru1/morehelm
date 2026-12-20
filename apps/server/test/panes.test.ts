/**
 * Browser/desktop pane proxy tests (Scope A).
 *
 * Covers the two pane proxies against the real route modules and an
 * in-process fake Open Terminal HTTP server (the same style as
 * `test/remote.test.ts`, but always hermetic — no real device is probed):
 *
 *   - `POST /api/devices/:id/browser/sessions` creates a tab upstream,
 *     returns `{id, viewUrl, title?}` and never a separate token; `viewUrl` is
 *     `<device baseUrl>/browser/view/<id>/<token>/` built without a double
 *     slash (trailing-slash baseUrl).
 *   - `DELETE /api/devices/:id/browser/sessions/:id` closes the tab with the
 *     same Open Terminal `x-session-id` scope, and is an idempotent `{ok:true}`
 *     for an unknown id.
 *   - `GET /api/devices/:id/desktop/status` passes the device JSON through,
 *     `…/desktop/screenshot` and `POST …/desktop/actions` return the raw PNG,
 *     with the action body forwarded unchanged.
 *   - Auth/isolation for all routes: 401 anonymous, 404 unknown/foreign device,
 *     400 local or unconfigured open-terminal device, 502 unreachable/rejected
 *     token/upstream failure — and never the device token in a response.
 *
 * Run from `apps/server`: npx vitest run test/panes.test.ts
 */
import { randomBytes } from 'node:crypto'
import cookie from '@fastify/cookie'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Device, SessionUser } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerBrowserRoutes } from '../src/routes/browser.js'
import { registerDesktopRoutes } from '../src/routes/desktop.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { resetRateLimits } from '../src/rate-limit.js'

/* ------------------------------------------------------------------------- */
/* Fake Open Terminal upstream                                               */
/* ------------------------------------------------------------------------- */

const FAKE_TOKEN = 'fake-pane-token'

/** Bytes the fake returns as a "screenshot"; the proxy must not alter them. */
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-payload', 'utf8'),
])

/** `GET /desktop` payload, passed through unchanged by the status route. */
const DESKTOP_STATUS = {
  width: 1280,
  height: 800,
  transport: 'vnc',
  platform: 'linux',
  mode: 'virtual',
  audio: false,
  cursor: false,
  clipboard: true,
}

interface FakeBrowserSession {
  id: string
  token: string
  /** Open Terminal `x-session-id` ("chat") scope the tab belongs to. */
  sessionKey: string
  url: string
  title: string
}

interface FakeOpenTerminal {
  baseUrl: string
  token: string
  browserSessions: Map<string, FakeBrowserSession>
  /** `METHOD /path` of every request the fake received, in order. */
  requests: string[]
  /** Bodies forwarded to `POST /desktop/action`. */
  desktopActionBodies: unknown[]
  /** `x-session-id` of every DELETE /browser/sessions/<id> call. */
  browserDeletes: { id: string; sessionKey: string }[]
  setBrowserCreateBroken(broken: boolean): void
  setDesktopAvailable(available: boolean): void
  setScreenshotBroken(broken: boolean): void
  /** When non-null, the desktop endpoints answer 403 (with this detail, or a detail-less body for ''). */
  setDesktopForbiddenDetail(detail: string | null): void
  close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function sendPng(res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG_BYTES.length) })
  res.end(PNG_BYTES)
}

function headerValue(req: IncomingMessage, name: string): string {
  const value = req.headers[name]
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Minimal stand-in for `open-terminal run` implementing the browser-session
 * REST API, the `/desktop` routes and Bearer auth (0.18.x protocol).
 */
async function startFakeOpenTerminal(): Promise<FakeOpenTerminal> {
  const servers = new Set<Server>()
  const browserSessions = new Map<string, FakeBrowserSession>()
  const requests: string[] = []
  const desktopActionBodies: unknown[] = []
  const browserDeletes: { id: string; sessionKey: string }[] = []
  let browserCreateBroken = false
  let desktopAvailable = true
  let screenshotBroken = false
  let desktopForbiddenDetail: string | null = null
  let nextTab = 0

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { detail: 'fake upstream failure' })
    })
  })
  servers.add(server)

  function authorized(req: IncomingMessage): boolean {
    return headerValue(req, 'authorization') === `Bearer ${FAKE_TOKEN}`
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    requests.push(`${req.method ?? 'GET'} ${url.pathname}`)

    if (!authorized(req)) {
      sendJson(res, 401, { detail: 'Invalid API key' })
      return
    }

    if (req.method === 'POST' && url.pathname === '/browser/sessions') {
      const raw = await readBody(req)
      let body: Record<string, unknown> = {}
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : {}
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>
        }
      } catch {
        sendJson(res, 400, { detail: 'Invalid JSON body' })
        return
      }
      const requestedUrl = typeof body.url === 'string' ? body.url : ''
      let title = ''
      if (requestedUrl) {
        let target: URL
        try {
          target = new URL(requestedUrl)
        } catch {
          sendJson(res, 400, { detail: 'Only HTTP(S) URLs can be opened in Browser' })
          return
        }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') {
          sendJson(res, 400, { detail: 'Only HTTP(S) URLs can be opened in Browser' })
          return
        }
        title = target.hostname
      }
      if (browserCreateBroken) {
        // Simulates an Open Terminal build that omits the capability token.
        sendJson(res, 200, { id: 'tab-broken', url: requestedUrl, title, mode: 'proxy' })
        return
      }
      nextTab += 1
      const session: FakeBrowserSession = {
        id: `tab-${nextTab}`,
        token: `tab-token-${nextTab}-${randomBytes(4).toString('hex')}`,
        sessionKey: headerValue(req, 'x-session-id'),
        url: requestedUrl,
        title,
      }
      browserSessions.set(session.id, session)
      sendJson(res, 200, {
        id: session.id,
        token: session.token,
        url: session.url,
        title: session.title,
        mode: 'proxy',
        chrome_available: false,
      })
      return
    }

    const deleteMatch = /^\/browser\/sessions\/([^/]+)$/.exec(url.pathname)
    if (req.method === 'DELETE' && deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1])
      const sessionKey = headerValue(req, 'x-session-id')
      browserDeletes.push({ id, sessionKey })
      const session = browserSessions.get(id)
      if (!session || session.sessionKey !== sessionKey) {
        // Open Terminal answers 404 for a tab in another chat scope.
        sendJson(res, 404, { detail: 'Browser session not found' })
        return
      }
      browserSessions.delete(id)
      sendJson(res, 200, { status: 'closed' })
      return
    }

    if (url.pathname === '/desktop' && req.method === 'GET') {
      if (desktopForbiddenDetail !== null) {
        // The macOS host-mode permission gate: 403 with an explanatory detail
        // (or, for '', a bare 403 with no body at all).
        if (desktopForbiddenDetail) {
          sendJson(res, 403, { detail: desktopForbiddenDetail })
        } else {
          res.writeHead(403)
          res.end()
        }
        return
      }
      if (!desktopAvailable) {
        sendJson(res, 404, { detail: 'Not Found' })
        return
      }
      sendJson(res, 200, DESKTOP_STATUS)
      return
    }

    if (url.pathname === '/desktop/screenshot' && req.method === 'GET') {
      if (desktopForbiddenDetail !== null) {
        if (desktopForbiddenDetail) {
          sendJson(res, 403, { detail: desktopForbiddenDetail })
        } else {
          res.writeHead(403)
          res.end()
        }
        return
      }
      if (!desktopAvailable) {
        sendJson(res, 404, { detail: 'Not Found' })
        return
      }
      if (screenshotBroken) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ detail: 'not an image' }))
        return
      }
      sendPng(res)
      return
    }

    if (url.pathname === '/desktop/action' && req.method === 'POST') {
      if (!desktopAvailable) {
        sendJson(res, 404, { detail: 'Not Found' })
        return
      }
      const raw = await readBody(req)
      let body: unknown = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        sendJson(res, 400, { detail: 'Invalid JSON body' })
        return
      }
      desktopActionBodies.push(body)
      const actions = (body as { actions?: unknown[] } | null)?.actions
      if (Array.isArray(actions) && actions.some((item) => (item as { action?: unknown })?.action === 'bogus')) {
        sendJson(res, 400, { detail: 'Unknown desktop action' })
        return
      }
      sendPng(res)
      return
    }

    sendJson(res, 404, { detail: 'Not Found' })
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: FAKE_TOKEN,
    browserSessions,
    requests,
    desktopActionBodies,
    browserDeletes,
    setBrowserCreateBroken(broken: boolean) {
      browserCreateBroken = broken
    },
    setDesktopAvailable(available: boolean) {
      desktopAvailable = available
    },
    setScreenshotBroken(broken: boolean) {
      screenshotBroken = broken
    },
    setDesktopForbiddenDetail(detail: string | null) {
      desktopForbiddenDetail = detail
    },
    close: async () => {
      await Promise.all(
        [...servers].map(
          (openServer) => new Promise<void>((resolve) => openServer.close(() => resolve())),
        ),
      )
    },
  }
}

/* ------------------------------------------------------------------------- */
/* Overseeker test helpers                                                    */
/* ------------------------------------------------------------------------- */

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

interface TestContext {
  db: Db
  app: FastifyInstance
}

async function buildOverseeker(): Promise<TestContext> {
  const db = await createTestDb()
  const app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerBrowserRoutes(app, db)
  registerDesktopRoutes(app, db)
  await app.ready()
  return { db, app }
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUser
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function addDevice(
  app: FastifyInstance,
  cookieHeader: string,
  payload: Record<string, unknown>,
): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: cookieHeader },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

interface PaneResponse {
  status: number
  headers: Record<string, unknown>
  body: unknown
  raw: string
  payload: Buffer
}

async function call(
  app: FastifyInstance,
  options: {
    method: 'GET' | 'POST' | 'DELETE'
    url: string
    cookie?: string
    payload?: unknown
  },
): Promise<PaneResponse> {
  const res = await app.inject({
    method: options.method,
    url: options.url,
    headers: options.cookie ? { cookie: options.cookie } : {},
    ...(options.payload === undefined ? {} : { payload: options.payload as Record<string, unknown> }),
  })
  let body: unknown = null
  try {
    body = res.json()
  } catch {
    body = null
  }
  return {
    status: res.statusCode,
    headers: res.headers,
    body,
    raw: res.body,
    payload: res.rawPayload,
  }
}

/** Reserve then release a TCP port, so connecting to it is refused fast. */
async function unusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

/** Shared setup: fresh app/user per test against the one fake device server. */
function paneSuite(): void {
  let fake: FakeOpenTerminal
  let ctx: TestContext
  let alice: TestUser

  beforeAll(async () => {
    fake = await startFakeOpenTerminal()
  })

  afterAll(async () => {
    await fake.close()
  })

  beforeEach(async () => {
    // The auth rate limiter is module-level state shared across the file's
    // apps; reset it so per-test registrations never trip the window.
    resetRateLimits()
    fake.setBrowserCreateBroken(false)
    fake.setDesktopAvailable(true)
    fake.setScreenshotBroken(false)
    ctx = await buildOverseeker()
    alice = await registerUser(ctx.app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await ctx.app.close()
    await ctx.db.close()
  })

  async function addRemoteDevice(
    options: { baseUrl?: string; token?: string } = {},
  ): Promise<Device> {
    return addDevice(ctx.app, alice.cookie, {
      name: 'pane box',
      kind: 'open-terminal',
      baseUrl: options.baseUrl ?? fake.baseUrl,
      token: options.token ?? fake.token,
    })
  }

  async function addLocalDevice(): Promise<Device> {
    return addDevice(ctx.app, alice.cookie, { name: 'macbook', kind: 'local' })
  }

  async function addUnconfiguredDevice(): Promise<Device> {
    return addDevice(ctx.app, alice.cookie, { name: 'later box', kind: 'open-terminal' })
  }

  function browserSessionsUrl(deviceId: string): string {
    return `/api/devices/${encodeURIComponent(deviceId)}/browser/sessions`
  }

  function browserSessionUrl(deviceId: string, sessionId: string): string {
    return `${browserSessionsUrl(deviceId)}/${encodeURIComponent(sessionId)}`
  }

  function desktopUrl(deviceId: string, suffix: '' | '/status' | '/screenshot' | '/actions'): string {
    return `/api/devices/${encodeURIComponent(deviceId)}/desktop${suffix}`
  }

  describe('browser pane proxy', () => {
    it('creates a tab and returns only the capability view URL', async () => {
      const device = await addRemoteDevice()

      const created = await call(ctx.app, {
        method: 'POST',
        url: browserSessionsUrl(device.id),
        cookie: alice.cookie,
        payload: {},
      })

      expect(created.status).toBe(200)
      const body = created.body as { id: string; viewUrl: string; title?: string }
      expect(Object.keys(body).sort()).toEqual(['id', 'viewUrl'])
      expect(body).not.toHaveProperty('token')
      expect(created.raw).not.toContain('"token"')

      const session = fake.browserSessions.get(body.id)
      expect(session).toBeDefined()
      expect(session?.sessionKey).toBe(`overseeker-browser-${device.id}-${alice.id}`)
      expect(session?.url).toBe('')

      expect(body.viewUrl).toBe(
        `${fake.baseUrl}/browser/view/${session?.id}/${session?.token}/`,
      )
      expect(new URL(body.viewUrl).origin).toBe(fake.baseUrl)
      expect(fake.requests).toContain('POST /browser/sessions')
    })

    it('opens the requested url and echoes the page title', async () => {
      const device = await addRemoteDevice()

      const created = await call(ctx.app, {
        method: 'POST',
        url: browserSessionsUrl(device.id),
        cookie: alice.cookie,
        payload: { url: 'https://example.com/' },
      })

      expect(created.status).toBe(200)
      const body = created.body as { id: string; viewUrl: string; title?: string }
      expect(body.title).toBe('example.com')
      expect(fake.browserSessions.get(body.id)?.url).toBe('https://example.com/')
      expect(body.viewUrl).toContain(`/browser/view/${body.id}/`)
    })

    it('builds the view URL with exactly one slash after a trailing-slash baseUrl', async () => {
      const device = await addRemoteDevice({ baseUrl: `${fake.baseUrl}/` })
      expect(device.config?.baseUrl).toBe(fake.baseUrl)

      const created = await call(ctx.app, {
        method: 'POST',
        url: browserSessionsUrl(device.id),
        cookie: alice.cookie,
        payload: {},
      })

      expect(created.status).toBe(200)
      const viewUrl = (created.body as { viewUrl: string }).viewUrl
      expect(viewUrl.startsWith(`${fake.baseUrl}/browser/view/`)).toBe(true)
      expect(viewUrl).not.toContain('//browser')
      expect(viewUrl.endsWith('/')).toBe(true)
    })

    it('closes a tab with the same device scope and is idempotent', async () => {
      const device = await addRemoteDevice()
      const created = await call(ctx.app, {
        method: 'POST',
        url: browserSessionsUrl(device.id),
        cookie: alice.cookie,
        payload: {},
      })
      const sessionId = (created.body as { id: string }).id
      const sessionKey = fake.browserSessions.get(sessionId)?.sessionKey
      expect(sessionKey).toBeTruthy()

      const closed = await call(ctx.app, {
        method: 'DELETE',
        url: browserSessionUrl(device.id, sessionId),
        cookie: alice.cookie,
      })
      expect(closed.status).toBe(200)
      expect(closed.body).toEqual({ ok: true })
      expect(fake.browserSessions.has(sessionId)).toBe(false)
      expect(fake.browserDeletes.at(-1)).toEqual({ id: sessionId, sessionKey })

      // A stale id (already closed upstream -> 404) is still a successful no-op.
      const again = await call(ctx.app, {
        method: 'DELETE',
        url: browserSessionUrl(device.id, sessionId),
        cookie: alice.cookie,
      })
      expect(again.status).toBe(200)
      expect(again.body).toEqual({ ok: true })

      const unknown = await call(ctx.app, {
        method: 'DELETE',
        url: browserSessionUrl(device.id, 'tab-does-not-exist'),
        cookie: alice.cookie,
      })
      expect(unknown.status).toBe(200)
      expect(unknown.body).toEqual({ ok: true })
    })

    it('rejects malformed create bodies and upstream-invalid urls with 400', async () => {
      const device = await addRemoteDevice()
      const url = browserSessionsUrl(device.id)

      const badType = await call(ctx.app, {
        method: 'POST',
        url,
        cookie: alice.cookie,
        payload: { url: 42 },
      })
      expect(badType.status).toBe(400)

      const tooLong = await call(ctx.app, {
        method: 'POST',
        url,
        cookie: alice.cookie,
        payload: { url: `https://example.com/${'a'.repeat(16_384)}` },
      })
      expect(tooLong.status).toBe(400)

      const badScheme = await call(ctx.app, {
        method: 'POST',
        url,
        cookie: alice.cookie,
        payload: { url: 'ftp://example.com' },
      })
      expect(badScheme.status).toBe(400)
      expect((badScheme.body as { error: string }).error).toMatch(/http/i)
    })

    it('rejects anonymous, foreign and missing devices', async () => {
      const device = await addRemoteDevice()
      const bob = await registerUser(ctx.app, 'bob@example.com', 'Bob')
      expect(bob.orgId).not.toBe(alice.orgId)

      const createUrl = browserSessionsUrl(device.id)
      const deleteUrl = browserSessionUrl(device.id, 'tab-1')

      expect((await call(ctx.app, { method: 'POST', url: createUrl, payload: {} })).status).toBe(401)
      expect((await call(ctx.app, { method: 'DELETE', url: deleteUrl })).status).toBe(401)

      expect((await call(ctx.app, { method: 'POST', url: createUrl, cookie: bob.cookie, payload: {} })).status).toBe(404)
      expect((await call(ctx.app, { method: 'DELETE', url: deleteUrl, cookie: bob.cookie })).status).toBe(404)

      const missing = browserSessionsUrl('no-such-device')
      expect((await call(ctx.app, { method: 'POST', url: missing, cookie: alice.cookie, payload: {} })).status).toBe(404)
    })

    it('answers 400 for local and unconfigured devices', async () => {
      const local = await addLocalDevice()
      const unconfigured = await addUnconfiguredDevice()

      const localCreated = await call(ctx.app, {
        method: 'POST',
        url: browserSessionsUrl(local.id),
        cookie: alice.cookie,
        payload: {},
      })
      expect(localCreated.status).toBe(400)
      expect((localCreated.body as { error: string }).error).toMatch(/browser/i)

      const unconfiguredCreated = await call(ctx.app, {
        method: 'POST',
        url: browserSessionsUrl(unconfigured.id),
        cookie: alice.cookie,
        payload: {},
      })
      expect(unconfiguredCreated.status).toBe(400)
      expect((unconfiguredCreated.body as { error: string }).error).toMatch(/baseUrl/i)

      for (const device of [local, unconfigured]) {
        const deleted = await call(ctx.app, {
          method: 'DELETE',
          url: browserSessionUrl(device.id, 'tab-1'),
          cookie: alice.cookie,
        })
        expect(deleted.status).toBe(400)
      }
    })

    it('maps an unreachable device and a rejected token to 502 without leaking it', async () => {
      const port = await unusedPort()
      const offline = await addRemoteDevice({ baseUrl: `http://127.0.0.1:${port}`, token: 'irrelevant' })

      const unreachable = await call(ctx.app, {
        method: 'POST',
        url: browserSessionsUrl(offline.id),
        cookie: alice.cookie,
        payload: {},
      })
      expect(unreachable.status).toBe(502)
      expect((unreachable.body as { error: string }).error).toMatch(/open-terminal/i)

      const wrongToken = 'definitely-not-the-api-key'
      const rejected = await addRemoteDevice({ token: wrongToken })
      const denied = await call(ctx.app, {
        method: 'POST',
        url: browserSessionsUrl(rejected.id),
        cookie: alice.cookie,
        payload: {},
      })
      expect(denied.status).toBe(502)
      expect(denied.raw).not.toContain(wrongToken)
      expect(denied.raw).not.toContain(fake.token)
    })

    it('maps an upstream session without a capability token to 502', async () => {
      const device = await addRemoteDevice()

      fake.setBrowserCreateBroken(true)
      try {
        const broken = await call(ctx.app, {
          method: 'POST',
          url: browserSessionsUrl(device.id),
          cookie: alice.cookie,
          payload: {},
        })
        expect(broken.status).toBe(502)
        expect((broken.body as { error: string }).error).toMatch(/session/i)
        expect(broken.raw).not.toContain(fake.token)
      } finally {
        fake.setBrowserCreateBroken(false)
      }
    })
  })

  describe('desktop pane proxy', () => {
    it('passes the desktop status JSON through', async () => {
      const device = await addRemoteDevice()

      const status = await call(ctx.app, {
        method: 'GET',
        url: desktopUrl(device.id, '/status'),
        cookie: alice.cookie,
      })

      expect(status.status).toBe(200)
      expect(status.body).toEqual(DESKTOP_STATUS)
      expect(fake.requests).toContain('GET /desktop')
    })

    it('returns the screenshot bytes as image/png', async () => {
      const device = await addRemoteDevice()

      const shot = await call(ctx.app, {
        method: 'GET',
        url: desktopUrl(device.id, '/screenshot'),
        cookie: alice.cookie,
      })

      expect(shot.status).toBe(200)
      expect(shot.headers['content-type']).toBe('image/png')
      expect(shot.headers['cache-control']).toBe('no-store')
      expect(shot.payload.equals(PNG_BYTES)).toBe(true)
    })

    it('forwards desktop actions untouched and returns the resulting image', async () => {
      const device = await addRemoteDevice()
      const actions = {
        actions: [
          { action: 'click', x: 10, y: 20 },
          { action: 'type', text: 'hello' },
        ],
      }

      const result = await call(ctx.app, {
        method: 'POST',
        url: desktopUrl(device.id, '/actions'),
        cookie: alice.cookie,
        payload: actions,
      })

      expect(result.status).toBe(200)
      expect(result.headers['content-type']).toBe('image/png')
      expect(result.payload.equals(PNG_BYTES)).toBe(true)
      expect(fake.desktopActionBodies.at(-1)).toEqual(actions)
      expect(fake.requests).toContain('POST /desktop/action')
    })

    it('rejects malformed action bodies with 400 before calling upstream', async () => {
      const device = await addRemoteDevice()
      const url = desktopUrl(device.id, '/actions')

      for (const payload of [[], { actions: [] }, { actions: 'nope' }, { foo: 1 }]) {
        const result = await call(ctx.app, {
          method: 'POST',
          url,
          cookie: alice.cookie,
          payload,
        })
        expect(result.status).toBe(400)
        expect((result.body as { error: string }).error).toMatch(/actions/i)
      }
    })

    it('forwards an upstream action rejection as 400', async () => {
      const device = await addRemoteDevice()

      const result = await call(ctx.app, {
        method: 'POST',
        url: desktopUrl(device.id, '/actions'),
        cookie: alice.cookie,
        payload: { actions: [{ action: 'bogus' }] },
      })

      expect(result.status).toBe(400)
      expect((result.body as { error: string }).error).toMatch(/Unknown desktop action/)
    })

    it('maps a device without desktop support and a non-image upstream body to 502', async () => {
      const device = await addRemoteDevice()

      fake.setDesktopAvailable(false)
      try {
        for (const [method, suffix] of [
          ['GET', '/status'],
          ['GET', '/screenshot'],
          ['POST', '/actions'],
        ] as const) {
          const result = await call(ctx.app, {
            method,
            url: desktopUrl(device.id, suffix),
            cookie: alice.cookie,
            ...(method === 'POST' ? { payload: { actions: [{ action: 'move', x: 1, y: 1 }] } } : {}),
          })
          expect(result.status).toBe(502)
          expect((result.body as { error: string }).error).toMatch(/desktop/i)
        }
      } finally {
        fake.setDesktopAvailable(true)
      }

      fake.setScreenshotBroken(true)
      try {
        const broken = await call(ctx.app, {
          method: 'GET',
          url: desktopUrl(device.id, '/screenshot'),
          cookie: alice.cookie,
        })
        expect(broken.status).toBe(502)
        expect((broken.body as { error: string }).error).toMatch(/image/i)
      } finally {
        fake.setScreenshotBroken(false)
      }
    })

    it('rejects anonymous, foreign, missing, local and unconfigured devices', async () => {
      const device = await addRemoteDevice()
      const bob = await registerUser(ctx.app, 'bob2@example.com', 'Bob Two')

      const routes = [
        { method: 'GET', suffix: '/status' },
        { method: 'GET', suffix: '/screenshot' },
        { method: 'POST', suffix: '/actions' },
      ] as const
      const payload = { actions: [{ action: 'move', x: 1, y: 1 }] }

      for (const route of routes) {
        const url = desktopUrl(device.id, route.suffix)
        const withPayload = route.method === 'POST' ? { payload } : {}
        expect((await call(ctx.app, { method: route.method, url, ...withPayload })).status).toBe(401)
        expect(
          (await call(ctx.app, { method: route.method, url, cookie: bob.cookie, ...withPayload })).status,
        ).toBe(404)
      }

      const local = await addLocalDevice()
      const unconfigured = await addUnconfiguredDevice()
      for (const deviceRow of [local, unconfigured]) {
        expect(
          (await call(ctx.app, {
            method: 'GET',
            url: desktopUrl(deviceRow.id, '/status'),
            cookie: alice.cookie,
          })).status,
        ).toBe(400)
      }

      expect(
        (await call(ctx.app, {
          method: 'GET',
          url: desktopUrl('no-such-device', '/status'),
          cookie: alice.cookie,
        })).status,
      ).toBe(404)
    })

    it('surfaces an upstream 403 explanation instead of blaming the token', async () => {
      const device = await addRemoteDevice()
      const detail =
        'Allow Screen Recording and Accessibility for the app running Open Terminal in System Settings, then restart Open Terminal.'
      fake.setDesktopForbiddenDetail(detail)
      try {
        const status = await call(ctx.app, {
          method: 'GET',
          url: desktopUrl(device.id, '/status'),
          cookie: alice.cookie
        })
        expect(status.status).toBe(502)
        const error = (status.body as { error: string }).error
        expect(error).toContain('Screen Recording')
        expect(error).toContain('Accessibility')
        expect(error).not.toContain('rejected the device token')
        expect(status.raw).not.toContain(fake.token)

        const shot = await call(ctx.app, {
          method: 'GET',
          url: desktopUrl(device.id, '/screenshot'),
          cookie: alice.cookie
        })
        expect(shot.status).toBe(502)
        expect((shot.body as { error: string }).error).toContain('Screen Recording')
        expect((shot.body as { error: string }).error).not.toContain('rejected the device token')
      } finally {
        fake.setDesktopForbiddenDetail(null)
      }
    })

    it('keeps the token wording for a detail-less 403', async () => {
      const device = await addRemoteDevice()
      fake.setDesktopForbiddenDetail('')
      try {
        const status = await call(ctx.app, {
          method: 'GET',
          url: desktopUrl(device.id, '/status'),
          cookie: alice.cookie
        })
        expect(status.status).toBe(502)
        expect((status.body as { error: string }).error).toContain(
          'rejected the device token (HTTP 403)',
        )
      } finally {
        fake.setDesktopForbiddenDetail(null)
      }
    })

    it('maps an unreachable device and a rejected token to 502 without leaking it', async () => {
      const port = await unusedPort()
      const offline = await addRemoteDevice({ baseUrl: `http://127.0.0.1:${port}`, token: 'irrelevant' })

      const unreachable = await call(ctx.app, {
        method: 'GET',
        url: desktopUrl(offline.id, '/status'),
        cookie: alice.cookie,
      })
      expect(unreachable.status).toBe(502)

      const wrongToken = 'definitely-not-the-api-key'
      const rejected = await addRemoteDevice({ token: wrongToken })
      const denied = await call(ctx.app, {
        method: 'GET',
        url: desktopUrl(rejected.id, '/screenshot'),
        cookie: alice.cookie,
      })
      expect(denied.status).toBe(502)
      expect(denied.raw).not.toContain(wrongToken)
      expect(denied.raw).not.toContain(fake.token)
    })
  })
}

paneSuite()
