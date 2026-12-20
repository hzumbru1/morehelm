/**
 * Browser/desktop pane end-to-end tests through the *real* application factory
 * (`src/app.ts`), listening on an ephemeral port with an in-memory database —
 * the same shape as test/e2e.test.ts, but for the two device panes:
 *
 *   - `POST   /api/devices/:id/browser/sessions` returns `{id, viewUrl, title?}`;
 *     the per-tab capability token only ever appears inside `viewUrl`, never as
 *     a field of its own and never as `"token"` in the raw JSON.
 *   - `DELETE /api/devices/:id/browser/sessions/:id` closes it with the same
 *     Open Terminal `x-session-id` scope and is idempotent for a stale id.
 *   - `GET  /api/devices/:id/desktop/status`
 *   - `GET  /api/devices/:id/desktop/screenshot`
 *   - `POST /api/devices/:id/desktop/actions`
 *     pass the device payload/PNG through and forward the action body as-is.
 *   - Tenant/device isolation: another user gets 404 on every one of those
 *     routes (and the device is never contacted), anonymous requests get 401,
 *     local and unconfigured `open-terminal` devices get 400.
 *
 * The upstream is an in-process fake Open Terminal (`POST /browser/sessions`,
 * `DELETE /browser/sessions/:id`, `GET /desktop`, `/desktop/screenshot`,
 * `POST /desktop/action`, Bearer auth) so this suite is hermetic. When a real
 * Open Terminal answers on `OPEN_TERMINAL_URL` (default
 * `http://127.0.0.1:18080`, key `OPEN_TERMINAL_API_KEY`, default `test-key`) the
 * last test also smokes browser create and desktop status/screenshot against
 * that real device; set `OPEN_TERMINAL_TEST_MODE=fake` to force the fake only.
 *
 * Spec: docs/mvp-spec.md "Devices". Run from `apps/server`:
 *   npx vitest run test/panes.e2e.test.ts
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Device, SessionUser } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'

/* ------------------------------------------------------------------------- */
/* Fake Open Terminal upstream                                               */
/* ------------------------------------------------------------------------- */

const FAKE_TOKEN = 'e2e-pane-fake-token'

/** Bytes the fake returns as a "screenshot"; the proxy must not alter them. */
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('panes-e2e-png', 'utf8'),
])

/** `GET /desktop` payload, passed through unchanged by the status route. */
const DESKTOP_STATUS = {
  width: 1440,
  height: 900,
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
 * Minimal stand-in for `open-terminal run` (0.18.x protocol): Bearer auth, the
 * browser-session REST API and the `/desktop` routes.
 */
async function startFakeOpenTerminal(): Promise<FakeOpenTerminal> {
  const servers = new Set<Server>()
  const browserSessions = new Map<string, FakeBrowserSession>()
  const requests: string[] = []
  const desktopActionBodies: unknown[] = []
  let nextTab = 0

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { detail: 'fake upstream failure' })
    })
  })
  servers.add(server)

  const authorized = (req: IncomingMessage): boolean =>
    headerValue(req, 'authorization') === `Bearer ${FAKE_TOKEN}`

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    requests.push(`${req.method ?? 'GET'} ${url.pathname}`)
    if (!authorized(req)) {
      sendJson(res, 401, { detail: 'Invalid API key' })
      return
    }

    if (req.method === 'POST' && url.pathname === '/browser/sessions') {
      const raw = await readBody(req)
      let requestedUrl = ''
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : {}
        requestedUrl =
          parsed !== null && typeof parsed === 'object' && typeof (parsed as { url?: unknown }).url === 'string'
            ? ((parsed as { url: string }).url ?? '')
            : ''
      } catch {
        sendJson(res, 400, { detail: 'Invalid JSON body' })
        return
      }
      let title = ''
      if (requestedUrl) {
        try {
          title = new URL(requestedUrl).hostname
        } catch {
          sendJson(res, 400, { detail: 'Only HTTP(S) URLs can be opened in Browser' })
          return
        }
      }
      nextTab += 1
      const session: FakeBrowserSession = {
        id: `pane-tab-${nextTab}`,
        token: `pane-tab-token-${nextTab}-${randomBytes(4).toString('hex')}`,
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
      })
      return
    }

    const deleteMatch = /^\/browser\/sessions\/([^/]+)$/.exec(url.pathname)
    if (req.method === 'DELETE' && deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1])
      const sessionKey = headerValue(req, 'x-session-id')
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

    if (req.method === 'GET' && url.pathname === '/desktop') {
      sendJson(res, 200, DESKTOP_STATUS)
      return
    }

    if (req.method === 'GET' && url.pathname === '/desktop/screenshot') {
      sendPng(res)
      return
    }

    if (req.method === 'POST' && url.pathname === '/desktop/action') {
      const raw = await readBody(req)
      let body: unknown = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        sendJson(res, 400, { detail: 'Invalid JSON body' })
        return
      }
      desktopActionBodies.push(body)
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
/* Real Open Terminal detection (optional smoke)                             */
/* ------------------------------------------------------------------------- */

interface RealOpenTerminal {
  baseUrl: string
  token: string
  /** The device accepted `POST /browser/sessions` during the probe. */
  browser: boolean
  /** The device answered `GET /desktop` during the probe. */
  desktop: boolean
}

const REAL_OPEN_TERMINAL_URL = (process.env.OPEN_TERMINAL_URL ?? 'http://127.0.0.1:18080').replace(
  /\/+$/,
  '',
)
const REAL_OPEN_TERMINAL_KEY = process.env.OPEN_TERMINAL_API_KEY ?? 'test-key'
const REAL_PROBE_SESSION_KEY = 'overseeker-panes-e2e-probe'

/**
 * Probe the real Open Terminal advertised by the environment. Returns null when
 * none answers (the normal case: the fake upstream covers the proxies), and
 * records which optional panes the device actually supports so the smoke test
 * can skip the unsupported ones instead of failing.
 */
async function detectRealOpenTerminal(): Promise<RealOpenTerminal | null> {
  if (process.env.OPEN_TERMINAL_TEST_MODE === 'fake') return null
  const headers: Record<string, string> = {}
  if (REAL_OPEN_TERMINAL_KEY) headers.authorization = `Bearer ${REAL_OPEN_TERMINAL_KEY}`
  try {
    const response = await fetch(`${REAL_OPEN_TERMINAL_URL}/files/cwd`, {
      headers,
      signal: AbortSignal.timeout(1000),
    })
    await response.arrayBuffer().catch(() => undefined)
    if (!response.ok) return null
  } catch {
    return null
  }

  let browser = false
  try {
    const response = await fetch(`${REAL_OPEN_TERMINAL_URL}/browser/sessions`, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        'x-session-id': REAL_PROBE_SESSION_KEY,
      },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    })
    const body = (await response.json().catch(() => null)) as { id?: unknown; token?: unknown } | null
    if (response.ok && typeof body?.id === 'string' && typeof body.token === 'string') {
      browser = true
      await fetch(`${REAL_OPEN_TERMINAL_URL}/browser/sessions/${encodeURIComponent(body.id)}`, {
        method: 'DELETE',
        headers: { ...headers, 'x-session-id': REAL_PROBE_SESSION_KEY },
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined)
    }
  } catch {
    // No browser support (or the probe failed): the smoke test skips it.
  }

  let desktop = false
  try {
    const response = await fetch(`${REAL_OPEN_TERMINAL_URL}/desktop`, {
      headers,
      signal: AbortSignal.timeout(5000),
    })
    await response.arrayBuffer().catch(() => undefined)
    desktop = response.ok
  } catch {
    // No desktop support: the smoke test skips it.
  }

  return { baseUrl: REAL_OPEN_TERMINAL_URL, token: REAL_OPEN_TERMINAL_KEY, browser, desktop }
}

/* ------------------------------------------------------------------------- */
/* Overseeker HTTP helpers                                                   */
/* ------------------------------------------------------------------------- */

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

interface HttpResult {
  status: number
  headers: Headers
  body: unknown
  raw: string
  bytes: Buffer
}

function sessionCookie(res: { headers: Headers }): string {
  const raw = res.headers.get('set-cookie')
  return raw ? (raw.split(';')[0] ?? '') : ''
}

async function request(
  baseUrl: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options: { cookie?: string; payload?: unknown } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {}
  if (options.cookie) headers.cookie = options.cookie
  if (options.payload !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(options.payload === undefined ? {} : { body: JSON.stringify(options.payload) }),
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  const raw = bytes.toString('utf8')
  let body: unknown = null
  try {
    body = raw.length > 0 ? JSON.parse(raw) : null
  } catch {
    body = null
  }
  return { status: response.status, headers: response.headers, body, raw, bytes }
}

async function registerUser(
  baseUrl: string,
  email: string,
  name: string,
): Promise<TestUser> {
  const response = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'password12345', name }),
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as SessionUser
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(response) }
}

async function addDevice(
  baseUrl: string,
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<Device> {
  const result = await request(baseUrl, 'POST', '/api/devices', {
    cookie: user.cookie,
    payload,
  })
  expect(result.status).toBe(200)
  return result.body as Device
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

/* ------------------------------------------------------------------------- */
/* Suite                                                                     */
/* ------------------------------------------------------------------------- */

describe('overseeker panes e2e (real app on :memory:)', () => {
  let fake: FakeOpenTerminal
  let db: Db
  let app: FastifyInstance
  let baseUrl: string
  let alice: TestUser

  beforeAll(async () => {
    fake = await startFakeOpenTerminal()
  })

  afterAll(async () => {
    await fake.close()
  })

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
    await app.listen({ port: 0, host: '127.0.0.1' })
    const address = app.server.address()
    if (!address || typeof address === 'string') throw new Error('expected a TCP address')
    baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`
    alice = await registerUser(baseUrl, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  async function addRemoteDevice(
    options: { baseUrl?: string; token?: string } = {},
  ): Promise<Device> {
    return addDevice(baseUrl, alice, {
      name: 'pane box',
      kind: 'open-terminal',
      baseUrl: options.baseUrl ?? fake.baseUrl,
      token: options.token ?? fake.token,
    })
  }

  it('browser sessions: create returns only a capability viewUrl, no token field', async () => {
    const device = await addRemoteDevice()

    const created = await request(baseUrl, 'POST', browserSessionsUrl(device.id), {
      cookie: alice.cookie,
      payload: {},
    })
    expect(created.status).toBe(200)

    const body = created.body as { id: string; viewUrl: string; title?: string }
    expect(Object.keys(body).sort()).toEqual(['id', 'viewUrl'])
    expect(body).not.toHaveProperty('token')
    // No field named token/sessionToken/etc. in the raw JSON.
    expect(created.raw).not.toMatch(/"(token|sessionToken|session_token|apiKey|api_key)"\s*:/)

    const session = fake.browserSessions.get(body.id)
    expect(session).toBeDefined()
    expect(session?.sessionKey).toBe(`overseeker-browser-${device.id}-${alice.id}`)
    expect(session?.url).toBe('')

    // The capability token lives in the view URL only (exactly once).
    expect(body.viewUrl).toBe(`${fake.baseUrl}/browser/view/${session?.id}/${session?.token}/`)
    expect(created.raw.split(session!.token)).toHaveLength(2) // one occurrence
    expect(fake.requests).toContain('POST /browser/sessions')

    // Opening a page also returns the device's page title.
    const withUrl = await request(baseUrl, 'POST', browserSessionsUrl(device.id), {
      cookie: alice.cookie,
      payload: { url: 'https://example.com/' },
    })
    expect(withUrl.status).toBe(200)
    const withUrlBody = withUrl.body as { id: string; viewUrl: string; title?: string }
    expect(withUrlBody.title).toBe('example.com')
    expect(fake.browserSessions.get(withUrlBody.id)?.url).toBe('https://example.com/')
    expect(withUrlBody.viewUrl).toContain(`/browser/view/${withUrlBody.id}/`)

    // Close the tab; a stale/unknown id is an idempotent success, not an error.
    const closed = await request(baseUrl, 'DELETE', browserSessionUrl(device.id, withUrlBody.id), {
      cookie: alice.cookie,
    })
    expect(closed.status).toBe(200)
    expect(closed.body).toEqual({ ok: true })
    expect(fake.browserSessions.has(withUrlBody.id)).toBe(false)

    const stale = await request(baseUrl, 'DELETE', browserSessionUrl(device.id, withUrlBody.id), {
      cookie: alice.cookie,
    })
    expect(stale.status).toBe(200)
    expect(stale.body).toEqual({ ok: true })
  })

  it('desktop: status, screenshot and actions are proxied to the device', async () => {
    const device = await addRemoteDevice()

    const status = await request(baseUrl, 'GET', desktopUrl(device.id, '/status'), {
      cookie: alice.cookie,
    })
    expect(status.status).toBe(200)
    expect(status.body).toEqual(DESKTOP_STATUS)
    expect(fake.requests).toContain('GET /desktop')

    const screenshot = await request(baseUrl, 'GET', desktopUrl(device.id, '/screenshot'), {
      cookie: alice.cookie,
    })
    expect(screenshot.status).toBe(200)
    expect(screenshot.headers.get('content-type')).toBe('image/png')
    expect(screenshot.headers.get('cache-control')).toBe('no-store')
    expect(screenshot.bytes.equals(PNG_BYTES)).toBe(true)

    const actions = {
      actions: [
        { action: 'click', x: 12, y: 34 },
        { action: 'key', key: 'Return' },
      ],
    }
    const action = await request(baseUrl, 'POST', desktopUrl(device.id, '/actions'), {
      cookie: alice.cookie,
      payload: actions,
    })
    expect(action.status).toBe(200)
    expect(action.headers.get('content-type')).toBe('image/png')
    expect(action.bytes.equals(PNG_BYTES)).toBe(true)
    expect(fake.desktopActionBodies.at(-1)).toEqual(actions)
    expect(fake.requests).toContain('POST /desktop/action')
  })

  it('another user gets 404 on every pane route and never reaches the device', async () => {
    const device = await addRemoteDevice()
    const created = await request(baseUrl, 'POST', browserSessionsUrl(device.id), {
      cookie: alice.cookie,
      payload: {},
    })
    const sessionId = (created.body as { id: string }).id
    expect(fake.browserSessions.has(sessionId)).toBe(true)

    const bob = await registerUser(baseUrl, 'bob@example.com', 'Bob')
    expect(bob.orgId).not.toBe(alice.orgId)

    const payload = { actions: [{ action: 'click', x: 1, y: 1 }] }
    const routes = [
      { method: 'POST' as const, url: browserSessionsUrl(device.id), payload: {} },
      { method: 'DELETE' as const, url: browserSessionUrl(device.id, sessionId) },
      { method: 'GET' as const, url: desktopUrl(device.id, '/status') },
      { method: 'GET' as const, url: desktopUrl(device.id, '/screenshot') },
      { method: 'POST' as const, url: desktopUrl(device.id, '/actions'), payload },
    ]

    const upstreamCalls = fake.requests.length
    for (const route of routes) {
      const anonymous = await request(baseUrl, route.method, route.url, {
        ...(route.payload === undefined ? {} : { payload: route.payload }),
      })
      expect(anonymous.status, `${route.method} ${route.url} anonymous`).toBe(401)

      const foreign = await request(baseUrl, route.method, route.url, {
        cookie: bob.cookie,
        ...(route.payload === undefined ? {} : { payload: route.payload }),
      })
      expect(foreign.status, `${route.method} ${route.url} as Bob`).toBe(404)
      expect(foreign.raw).not.toContain(FAKE_TOKEN)
    }
    // Isolation happens before any device call: no new upstream requests.
    expect(fake.requests.length).toBe(upstreamCalls)
    // A's tab is still open — Bob's DELETE did not close it.
    expect(fake.browserSessions.has(sessionId)).toBe(true)
  })

  it('local devices are refused with 400 on the pane routes', async () => {
    const local = await addDevice(baseUrl, alice, { name: 'macbook', kind: 'local' })
    const payload = { actions: [{ action: 'click', x: 1, y: 1 }] }
    const upstreamCalls = fake.requests.length

    const cases: { method: 'GET' | 'POST' | 'DELETE'; url: string; payload?: unknown; match: RegExp }[] = [
      { method: 'POST', url: browserSessionsUrl(local.id), payload: {}, match: /browser/i },
      { method: 'DELETE', url: browserSessionUrl(local.id, 'tab-1'), match: /browser/i },
      { method: 'GET', url: desktopUrl(local.id, '/status'), match: /desktop/i },
      { method: 'GET', url: desktopUrl(local.id, '/screenshot'), match: /desktop/i },
      { method: 'POST', url: desktopUrl(local.id, '/actions'), payload, match: /desktop/i },
    ]
    for (const testCase of cases) {
      const result = await request(baseUrl, testCase.method, testCase.url, {
        cookie: alice.cookie,
        ...(testCase.payload === undefined ? {} : { payload: testCase.payload }),
      })
      expect(result.status, `${testCase.method} ${testCase.url}`).toBe(400)
      expect((result.body as { error: string }).error).toMatch(testCase.match)
    }
    expect(fake.requests.length).toBe(upstreamCalls)
  })

  it('unconfigured open-terminal devices are refused with 400 on the pane routes', async () => {
    const unconfigured = await addDevice(baseUrl, alice, {
      name: 'later box',
      kind: 'open-terminal',
    })
    const payload = { actions: [{ action: 'click', x: 1, y: 1 }] }
    const upstreamCalls = fake.requests.length

    const cases: { method: 'GET' | 'POST' | 'DELETE'; url: string; payload?: unknown }[] = [
      { method: 'POST', url: browserSessionsUrl(unconfigured.id), payload: {} },
      { method: 'DELETE', url: browserSessionUrl(unconfigured.id, 'tab-1') },
      { method: 'GET', url: desktopUrl(unconfigured.id, '/status') },
      { method: 'GET', url: desktopUrl(unconfigured.id, '/screenshot') },
      { method: 'POST', url: desktopUrl(unconfigured.id, '/actions'), payload },
    ]
    for (const testCase of cases) {
      const result = await request(baseUrl, testCase.method, testCase.url, {
        cookie: alice.cookie,
        ...(testCase.payload === undefined ? {} : { payload: testCase.payload }),
      })
      expect(result.status, `${testCase.method} ${testCase.url}`).toBe(400)
      expect((result.body as { error: string }).error).toMatch(/baseUrl/i)
    }
    expect(fake.requests.length).toBe(upstreamCalls)
  })

  it('unknown devices are 404 for the owner', async () => {
    const cases = [
      { method: 'POST' as const, url: browserSessionsUrl('no-such-device'), payload: {} },
      { method: 'DELETE' as const, url: browserSessionUrl('no-such-device', 'tab-1') },
      { method: 'GET' as const, url: desktopUrl('no-such-device', '/status') },
      { method: 'GET' as const, url: desktopUrl('no-such-device', '/screenshot') },
      { method: 'POST' as const, url: desktopUrl('no-such-device', '/actions'), payload: { actions: [] } },
    ]
    for (const testCase of cases) {
      const result = await request(baseUrl, testCase.method, testCase.url, {
        cookie: alice.cookie,
        payload: testCase.payload,
      })
      expect(result.status, `${testCase.method} ${testCase.url}`).toBe(404)
    }
  })

  /*
   * Optional smoke against a real Open Terminal (see the header comment): it
   * runs only when one answers, and skips a pane the device does not support.
   * Set OPEN_TERMINAL_TEST_MODE=fake to force this test to skip.
   */
  describe('real Open Terminal smoke', () => {
    let real: RealOpenTerminal | null = null

    beforeAll(async () => {
      real = await detectRealOpenTerminal()
    })

    it('creates a browser tab and fetches desktop status/screenshot on the real device', async (ctx) => {
      if (!real) {
        if (process.env.OPEN_TERMINAL_TEST_MODE === 'real') {
          throw new Error(
            `OPEN_TERMINAL_TEST_MODE=real but no Open Terminal answered on ${REAL_OPEN_TERMINAL_URL}`,
          )
        }
        ctx.skip(`no Open Terminal answering on ${REAL_OPEN_TERMINAL_URL}`)
        return
      }
      if (!real.browser && !real.desktop) {
        ctx.skip('the real Open Terminal supports neither browser sessions nor a desktop')
        return
      }

      const smokeDb = await createTestDb()
      const smokeApp = await buildApp(smokeDb)
      try {
        await smokeApp.listen({ port: 0, host: '127.0.0.1' })
        const address = smokeApp.server.address()
        if (!address || typeof address === 'string') throw new Error('expected a TCP address')
        const smokeBase = `http://127.0.0.1:${(address as AddressInfo).port}`
        const user = await registerUser(smokeBase, 'smoke@example.com', 'Smoke')
        const device = await addDevice(smokeBase, user, {
          name: 'real open terminal',
          kind: 'open-terminal',
          baseUrl: real.baseUrl,
          token: real.token,
        })
        expect(device.config?.baseUrl).toBe(real.baseUrl)
        expect(device.hasToken).toBe(true)

        if (real.browser) {
          const created = await request(smokeBase, 'POST', browserSessionsUrl(device.id), {
            cookie: user.cookie,
            payload: { url: 'https://example.com/' },
          })
          expect(created.status).toBe(200)
          const body = created.body as { id: string; viewUrl: string; title?: string }
          expect(Object.keys(body).sort()).toEqual(['id', 'viewUrl'])
          expect(body.viewUrl.startsWith(`${real.baseUrl}/browser/view/`)).toBe(true)
          expect(body.viewUrl.endsWith('/')).toBe(true)
          expect(created.raw).not.toMatch(/"(token|sessionToken|session_token)"\s*:/)

          const closed = await request(smokeBase, 'DELETE', browserSessionUrl(device.id, body.id), {
            cookie: user.cookie,
          })
          expect(closed.status).toBe(200)
          expect(closed.body).toEqual({ ok: true })
        }

        if (real.desktop) {
          const status = await request(smokeBase, 'GET', desktopUrl(device.id, '/status'), {
            cookie: user.cookie,
          })
          expect(status.status).toBe(200)
          expect(status.body).toBeTypeOf('object')

          const screenshot = await request(
            smokeBase,
            'GET',
            desktopUrl(device.id, '/screenshot'),
            { cookie: user.cookie },
          )
          expect(screenshot.status).toBe(200)
          expect(screenshot.headers.get('content-type')).toContain('image/')
          expect(screenshot.bytes.length).toBeGreaterThan(0)
        }
      } finally {
        await smokeApp.close()
        await smokeDb.close()
      }
    })
  })
})
