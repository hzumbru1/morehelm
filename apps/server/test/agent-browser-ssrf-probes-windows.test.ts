/**
 * Regression tests for:
 *   1. [P0] Agent Browser CDP Fetch.requestPaused & child-target SSRF interception
 *   2. [P1] Agent Browser SSE post-connect re-auth & live conversation plan_mode/archived_at checks
 *   3. [P1] Device probe status on HTTP 4xx/5xx, deviceId negative-cache alignment, and AbortSignal cache safety
 *   4. [P2] Windows mixed-slash path normalization in RemoteAcpProcess and listOpenTerminalFiles
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Device } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { registerAgentBrowserRoutes } from '../src/routes/agent-browser.js'
import type { ConversationRow } from '../src/routes/conversations.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  AGENT_BROWSER_MCP_PATH,
  CdpBrowserDriver,
  createAgentBrowserMcpRegistry,
  createAgentBrowserService,
  type AgentBrowserDriver,
  type AgentBrowserDriverCallbacks,
  type BrowserViewport,
} from '../src/agent-browser/index.js'
import {
  checkOpenTerminalAgentHealth,
  clearAgentHealthCache,
  clearDeviceUnreachableCache,
  getCachedDeviceUnreachable,
  markDeviceUnreachable,
  probeOpenTerminalAgents,
} from '../src/device/agent-health.js'
import { listOpenTerminalFiles } from '../src/device/open-terminal.js'
import { checkConversationDeviceHealth } from '../src/offline-queue.js'
import { RemoteAcpProcess } from '../src/acp/remote.js'

const ORIGIN = 'http://localhost'
const TEST_SECRET = '92'.repeat(32)
const FAKE_TOKEN = 'bugfix-probe-token'

const publicLookup = async (host: string) => {
  if (host === 'example.com' || host === 'cdn.example.com') {
    return [{ address: '93.184.216.34', family: 4 as const }]
  }
  if (host === 'rebind.example') return [{ address: '127.0.0.1', family: 4 as const }]
  if (host === 'imds.example') return [{ address: '169.254.169.254', family: 4 as const }]
  return [{ address: '93.184.216.34', family: 4 as const }]
}

interface MockCdpCommand {
  id: number
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

async function startMockCdpServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
  const port = (wss.address() as AddressInfo).port
  const commands: MockCdpCommand[] = []
  let activeSocket: WebSocket | null = null
  const waiters: Array<() => void> = []

  const notify = () => {
    for (const fn of waiters.splice(0)) fn()
  }

  wss.on('connection', (socket) => {
    activeSocket = socket
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as MockCdpCommand
      commands.push(msg)
      notify()
      let result: Record<string, unknown> = {}
      if (msg.method === 'Target.createTarget') result = { targetId: 'target-main' }
      else if (msg.method === 'Target.attachToTarget') result = { sessionId: 'sess-main' }
      else if (msg.method === 'Page.getNavigationHistory') {
        result = { currentIndex: 0, entries: [{ id: 1, url: 'https://example.com/', title: 'Example' }] }
      }
      socket.send(JSON.stringify({ id: msg.id, result }))
    })
  })

  const waitForCommand = async (
    predicate: (cmd: MockCdpCommand) => boolean,
    timeoutMs = 2_000,
  ): Promise<MockCdpCommand> => {
    const existing = commands.find(predicate)
    if (existing) return existing
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 40)
        waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
      const found = commands.find(predicate)
      if (found) return found
    }
    throw new Error(`Timed out waiting for CDP command; saw: ${commands.map((c) => `${c.sessionId ?? ''}:${c.method}`).join(', ')}`)
  }

  const sendEvent = (method: string, params: Record<string, unknown>, sessionId?: string) => {
    if (!activeSocket) throw new Error('No active mock CDP socket')
    activeSocket.send(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }))
  }

  const close = async () => {
    activeSocket?.terminate()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
    commands,
    waitForCommand,
    sendEvent,
    close,
  }
}

class MinimalFakeDriver implements AgentBrowserDriver {
  readonly viewport: BrowserViewport
  readonly callbacks: AgentBrowserDriverCallbacks
  closed = false

  constructor(viewport: BrowserViewport, callbacks: AgentBrowserDriverCallbacks) {
    this.viewport = viewport
    this.callbacks = callbacks
  }

  async navigate(url: string) {
    return { url, title: 'Test', canGoBack: false, canGoForward: false }
  }
  async goBack() {
    return { url: 'about:blank', title: '', canGoBack: false, canGoForward: false }
  }
  async goForward() {
    return { url: 'about:blank', title: '', canGoBack: false, canGoForward: false }
  }
  async reload() {
    return { url: 'about:blank', title: '', canGoBack: false, canGoForward: false }
  }
  async readPage() {
    return {
      url: 'https://example.com/',
      title: 'Example',
      text: 'Hello',
      elements: [],
      formatted: 'URL: https://example.com/\nTitle: Example',
      blocker: { blockerDetected: false, kind: null, reason: null },
    }
  }
  async click() {
    return { x: 10, y: 10 }
  }
  async type() {
    return { x: 10, y: 10 }
  }
  async scroll() {
    return { x: 10, y: 10 }
  }
  async select(_el: string, value: string) {
    return { selected: value }
  }
  getConsoleLogs() {
    return []
  }
  async captureScreenshot() {
    return { dataBase64: '', mimeType: 'image/jpeg' as const, width: 1280, height: 800 }
  }
  async dispatchHumanInput() {}
  async close() {
    this.closed = true
  }
}

describe('[P0] Agent Browser CDP Fetch.requestPaused SSRF interception', () => {
  it('enables Fetch.enable + Target.setAutoAttach, blocks redirects/iframes/IMDS/loopback/rebind/file, and enforces on child targets', async () => {
    const cdp = await startMockCdpServer()
    const blockedUrls: string[] = []
    let driver: CdpBrowserDriver | null = null
    try {
      driver = await CdpBrowserDriver.connect(
        cdp.wsUrl,
        { width: 1280, height: 800 },
        {
          onFrame: () => {},
          onNavigation: () => {},
          onClosed: () => {},
          onBlockedNavigation: (url) => blockedUrls.push(url),
        },
        {
          allowLocalhostPreview: false,
          lookup: publicLookup,
        },
      )

      // 1. Verify initializeTarget armed Fetch.enable and Target.setAutoAttach.
      expect(
        cdp.commands.some(
          (c) =>
            c.method === 'Fetch.enable' &&
            c.sessionId === 'sess-main' &&
            Array.isArray(c.params.patterns),
        ),
      ).toBe(true)
      expect(
        cdp.commands.some(
          (c) =>
            c.method === 'Target.setAutoAttach' &&
            c.params.autoAttach === true &&
            c.params.flatten === true,
        ),
      ).toBe(true)

      // 2. Allowed public URL -> Fetch.continueRequest.
      cdp.sendEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-public',
          request: { url: 'https://example.com/docs' },
          resourceType: 'Document',
        },
        'sess-main',
      )
      const contPublic = await cdp.waitForCommand(
        (c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-public',
      )
      expect(contPublic.sessionId).toBe('sess-main')

      // 3. Blocked SSRF targets (redirect to IMDS, iframe to hub loopback, DNS rebind, file://, top-level data: Document).
      const blockedCases: Array<{ id: string; url: string; resourceType: string }> = [
        { id: 'req-imds', url: 'http://169.254.169.254/latest/meta-data/', resourceType: 'Document' },
        { id: 'req-loopback', url: 'http://127.0.0.1:8787/api/health', resourceType: 'Document' },
        { id: 'req-lan-xhr', url: 'http://192.168.1.1/admin', resourceType: 'Fetch' },
        { id: 'req-rebind', url: 'https://rebind.example/secret', resourceType: 'XHR' },
        { id: 'req-file', url: 'file:///etc/passwd', resourceType: 'Document' },
        { id: 'req-data-doc', url: 'data:text/html,<h1>phish</h1>', resourceType: 'Document' },
      ]
      for (const tc of blockedCases) {
        cdp.sendEvent(
          'Fetch.requestPaused',
          {
            requestId: tc.id,
            request: { url: tc.url },
            resourceType: tc.resourceType,
          },
          'sess-main',
        )
        const failCmd = await cdp.waitForCommand(
          (c) => c.method === 'Fetch.failRequest' && c.params.requestId === tc.id,
        )
        expect(failCmd.params.errorReason).toBe('BlockedByClient')
        expect(failCmd.sessionId).toBe('sess-main')
      }
      expect(blockedUrls).toContain('http://169.254.169.254/latest/meta-data/')

      // 4. Safe inline subresource data:image/png + about:blank are allowed cleanly.
      cdp.sendEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-data-img',
          request: { url: 'data:image/png;base64,iVBORw0KGgo=' },
          resourceType: 'Image',
        },
        'sess-main',
      )
      await cdp.waitForCommand(
        (c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-data-img',
      )

      // 5. Child OOPIF target auto-attaches Fetch.enable + enforces SSRF on child sessionId.
      cdp.sendEvent('Target.attachedToTarget', {
        sessionId: 'sess-iframe-1',
        targetInfo: { targetId: 't-iframe-1', type: 'iframe', url: 'https://cdn.example.com/embed' },
        waitingForDebugger: true,
      })
      await cdp.waitForCommand(
        (c) => c.method === 'Fetch.enable' && c.sessionId === 'sess-iframe-1',
      )
      await cdp.waitForCommand(
        (c) => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 'sess-iframe-1',
      )

      cdp.sendEvent(
        'Fetch.requestPaused',
        {
          requestId: 'req-child-imds',
          request: { url: 'http://169.254.169.254/latest/meta-data/iam' },
          resourceType: 'Fetch',
        },
        'sess-iframe-1',
      )
      const childFail = await cdp.waitForCommand(
        (c) => c.method === 'Fetch.failRequest' && c.params.requestId === 'req-child-imds',
      )
      expect(childFail.sessionId).toBe('sess-iframe-1')
      expect(childFail.params.errorReason).toBe('BlockedByClient')

      // 6. Child frame navigation to a restricted URL fires onBlockedNavigation.
      cdp.sendEvent(
        'Page.frameNavigated',
        {
          frame: { id: 'child-frame', parentId: 'main-frame', url: 'http://10.0.0.8/secret' },
        },
        'sess-main',
      )
      await new Promise((r) => setTimeout(r, 40))
      expect(blockedUrls).toContain('http://10.0.0.8/secret')
    } finally {
      await driver?.close()
      await cdp.close()
    }
  })

  it('allows explicit localhost preview in Fetch.requestPaused ONLY when allowLocalhostPreview is true, still blocking IMDS', async () => {
    const cdp = await startMockCdpServer()
    let driver: CdpBrowserDriver | null = null
    try {
      driver = await CdpBrowserDriver.connect(
        cdp.wsUrl,
        { width: 1280, height: 800 },
        { onFrame: () => {}, onNavigation: () => {}, onClosed: () => {} },
        { allowLocalhostPreview: true, lookup: publicLookup },
      )

      cdp.sendEvent(
        'Fetch.requestPaused',
        { requestId: 'req-local', request: { url: 'http://localhost:5173/app' }, resourceType: 'Document' },
        'sess-main',
      )
      await cdp.waitForCommand(
        (c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-local',
      )

      cdp.sendEvent(
        'Fetch.requestPaused',
        { requestId: 'req-imds-2', request: { url: 'http://169.254.169.254/' }, resourceType: 'Document' },
        'sess-main',
      )
      const failCmd = await cdp.waitForCommand(
        (c) => c.method === 'Fetch.failRequest' && c.params.requestId === 'req-imds-2',
      )
      expect(failCmd.params.errorReason).toBe('BlockedByClient')

      // External hostname DNS-rebinding to 127.0.0.1 MUST STILL BE BLOCKED even with allowLocalhostPreview: true.
      cdp.sendEvent(
        'Fetch.requestPaused',
        { requestId: 'req-rebind-2', request: { url: 'http://rebind.example:8787/' }, resourceType: 'Document' },
        'sess-main',
      )
      const rebindFail = await cdp.waitForCommand(
        (c) => c.method === 'Fetch.failRequest' && c.params.requestId === 'req-rebind-2',
      )
      expect(rebindFail.params.errorReason).toBe('BlockedByClient')
    } finally {
      await driver?.close()
      await cdp.close()
    }
  })
})

describe('[P1] Agent Browser SSE post-connect re-auth and live conversation plan_mode/archived_at enforcement', () => {
  let db: Db | undefined
  let app: FastifyInstance | undefined

  afterEach(async () => {
    resetRateLimits()
    const a = app
    const d = db
    app = undefined
    db = undefined
    if (a) await a.close()
    if (d) await d.close()
  })

  it('closes an open Agent Browser SSE stream immediately when the user session is deleted or expires', async () => {
    db = await createDb(':memory:')
    const orgId = `org_${newId()}`
    const userId = `u_${newId()}`
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
      orgId,
      'Acme',
      `acme-${orgId.slice(-6)}`,
      nowIso(),
    ])
    await db.run(
      `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [userId, 'alice@example.com', 'Alice', hashPassword('Password123!'), nowIso()],
    )
    await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, [
      orgId,
      userId,
      'owner',
    ])
    const token = await createSession(db, userId, 'password')
    const csrf = randomBytes(32).toString('base64url')
    const cookieHeader = `wb_session=${token}; morehelm_csrf=${csrf}`

    const agentBrowser = createAgentBrowserService({
      lookup: publicLookup,
      driverFactory: async (viewport, callbacks) => new MinimalFakeDriver(viewport, callbacks),
    })
    const agentBrowserMcp = createAgentBrowserMcpRegistry()
    app = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    registerAgentBrowserRoutes(app, db, agentBrowser, agentBrowserMcp, {
      reauthIntervalMs: 40,
      enforceLegalAcceptance: false,
    })
    const address = await app.listen({ host: '127.0.0.1', port: 0 })

    const created = await app.inject({
      method: 'POST',
      url: '/api/agent-browser/sessions',
      headers: { cookie: cookieHeader, origin: ORIGIN, 'x-csrf-token': csrf },
      payload: { url: 'https://example.com/' },
    })
    expect(created.statusCode).toBe(201)
    const sessionId = created.json().sessionId as string

    const res = await fetch(`${address}/api/agent-browser/sessions/${sessionId}/stream`, {
      headers: { cookie: cookieHeader },
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()

    // Read initial status event.
    const first = await reader.read()
    expect(first.done).toBe(false)
    let accumulated = decoder.decode(first.value, { stream: true })
    expect(accumulated).toContain('event: status')

    // Simulate logout: delete session row from DB.
    await db.run('DELETE FROM sessions WHERE user_id = $1', [userId])

    // Stream must terminate cleanly within ~500ms with a closed event.
    const deadline = Date.now() + 1_500
    let done = false
    while (!done && Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), 400),
        ),
      ])
      if (next.value) accumulated += decoder.decode(next.value, { stream: true })
      if (next.done) done = true
    }
    expect(accumulated).toContain('event: closed')
    expect(done).toBe(true)

    // Also verify session expiry (expires_at moved into the past) terminates a live stream.
    const token2 = await createSession(db, userId, 'password')
    const cookie2 = `wb_session=${token2}; morehelm_csrf=${csrf}`
    const res2 = await fetch(`${address}/api/agent-browser/sessions/${sessionId}/stream`, {
      headers: { cookie: cookie2 },
    })
    expect(res2.status).toBe(200)
    const reader2 = res2.body!.getReader()
    const first2 = await reader2.read()
    expect(first2.done).toBe(false)
    let acc2 = decoder.decode(first2.value, { stream: true })
    expect(acc2).toContain('event: status')

    await db.run('UPDATE sessions SET expires_at = $1 WHERE user_id = $2', [
      new Date(Date.now() - 10_000).toISOString(),
      userId,
    ])
    const deadline2 = Date.now() + 1_500
    let done2 = false
    while (!done2 && Date.now() < deadline2) {
      const next = await Promise.race([
        reader2.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), 400),
        ),
      ])
      if (next.value) acc2 += decoder.decode(next.value, { stream: true })
      if (next.done) done2 = true
    }
    expect(acc2).toContain('event: closed')
    expect(done2).toBe(true)
  })

  it('enforces live conversations.plan_mode and conversations.archived_at on /api/agent-browser/mcp', async () => {
    db = await createDb(':memory:')
    const orgId = `org_${newId()}`
    const userId = `u_${newId()}`
    const deviceId = `dev_${newId()}`
    const convId = `conv_${newId()}`
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
      orgId,
      'Acme',
      `acme-${orgId.slice(-6)}`,
      nowIso(),
    ])
    await db.run(
      `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [userId, 'alice2@example.com', 'Alice', hashPassword('Password123!'), nowIso()],
    )
    await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, [
      orgId,
      userId,
      'owner',
    ])
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
       VALUES ($1, $2, $3, $4, 'local', 'online', '{}', $5)`,
      [deviceId, orgId, userId, 'Hub', nowIso()],
    )
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, plan_mode, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'mock', 0, 'Live Plan Check', $5, $5)`,
      [convId, orgId, userId, deviceId, nowIso()],
    )

    const agentBrowser = createAgentBrowserService({
      lookup: publicLookup,
      driverFactory: async (viewport, callbacks) => new MinimalFakeDriver(viewport, callbacks),
    })
    const agentBrowserMcp = createAgentBrowserMcpRegistry()
    app = buildApp(db, {
      agentBrowser,
      agentBrowserMcp,
      enforceLegalAcceptance: false,
    })
    await app.ready()

    const session = await agentBrowser.createSession({
      orgId,
      userId,
      conversationId: convId,
      url: 'https://example.com/',
    })

    const grant = agentBrowserMcp.issueGrant({
      orgId,
      userId,
      conversationId: convId,
      runId: 'run-live',
      planMode: false,
    })
    const callMcp = (name: string, args: Record<string, unknown>) =>
      app!.inject({
        method: 'POST',
        url: AGENT_BROWSER_MCP_PATH,
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      })

    // Act mode: click succeeds.
    const okClick = await callMcp('browser_click', { sessionId: session.sessionId, x: 10, y: 10 })
    expect(okClick.json().result.isError).toBeUndefined()

    // Mid-run toggle to Plan mode: write tool blocked immediately, read still allowed.
    await db.run('UPDATE conversations SET plan_mode = 1 WHERE id = $1', [convId])
    const blockedClick = await callMcp('browser_click', { sessionId: session.sessionId, x: 10, y: 10 })
    expect(blockedClick.json().result.isError).toBe(true)
    expect(blockedClick.json().result.content[0].text).toMatch(/Plan/i)

    const okRead = await callMcp('browser_read_page', { sessionId: session.sessionId })
    expect(okRead.json().result.isError).toBeUndefined()

    // Mid-run archive: blocks and revokes grant immediately.
    await db.run('UPDATE conversations SET archived_at = $1 WHERE id = $2', [nowIso(), convId])
    const archivedRes = await callMcp('browser_read_page', { sessionId: session.sessionId })
    expect(archivedRes.json().result.isError).toBe(true)
    const afterRevoke = await callMcp('browser_read_page', { sessionId: session.sessionId })
    expect(afterRevoke.statusCode).toBe(401)
  })
})

describe('[P1] Device probe status, negative-cache key consistency, and AbortSignal safety', () => {
  let savedKey: string | undefined
  let savedReg: string | undefined
  const servers: Server[] = []

  beforeEach(() => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    savedReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    resetRateLimits()
    clearAgentHealthCache()
    clearDeviceUnreachableCache()
  })

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
    if (savedReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = savedReg
  })

  it('keeps devices.status = online when GET /agents returns HTTP 400 (live host without OpenCode)', async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url?.startsWith('/agents')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ detail: 'Unknown agent provider' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const db = await createDb(':memory:')
    const app = buildApp(db, { enforceLegalAcceptance: false })
    await app.ready()
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-status@example.com', name: 'Alice', password: 'Password123!' },
      })
      const rawCookie = reg.headers['set-cookie']
      const cookieHeader = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0] ?? ''

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: cookieHeader },
        payload: { name: 'Claude-Only Box', kind: 'open-terminal', baseUrl, token: FAKE_TOKEN },
      })
      const device = devRes.json() as Device

      const provRes = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: cookieHeader },
      })
      expect(provRes.statusCode).toBe(200)

      const row = await db.get<{ status: string }>('SELECT status FROM devices WHERE id = $1', [
        device.id,
      ])
      expect(row?.status).toBe('online')
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('shares the deviceId-keyed unreachable negative cache with conversations and offline-queue, and clears both keyed/unkeyed entries on force', async () => {
    let hits = 0
    const server = createServer((_req, _res) => {
      hits += 1
      // Blackhole intentionally.
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const db = await createDb(':memory:')
    const app = buildApp(db, { enforceLegalAcceptance: false })
    await app.ready()
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-cache@example.com', name: 'Alice', password: 'Password123!' },
      })
      const user = reg.json() as { org: { id: string }; user: { id: string } }
      const rawCookie = reg.headers['set-cookie']
      const cookieHeader = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0] ?? ''

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: cookieHeader },
        payload: { name: 'Dead PC', kind: 'open-terminal', baseUrl, token: FAKE_TOKEN },
      })
      const device = devRes.json() as Device

      // Populate negative cache keyed with deviceId (just like /health or /providers).
      markDeviceUnreachable(
        { orgId: user.org.id, deviceId: device.id, baseUrl, token: FAKE_TOKEN },
        'open-terminal is unreachable: timed out',
      )

      // POST /api/conversations with harness='claude' must immediately hit negative cache (0 network hits!).
      const convoRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: cookieHeader },
        payload: { deviceId: device.id, harness: 'claude' },
      })
      expect(convoRes.statusCode).toBe(400)
      expect(hits).toBe(0)

      // offline-queue checkConversationDeviceHealth must ALSO hit negative cache (0 network hits!).
      const offlineConvId = `conv_${newId()}`
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'claude', 'Offline Queue Probe', $5, $5)`,
        [offlineConvId, user.org.id, user.user.id, device.id, nowIso()],
      )
      const offlineConvRow = await db.get<ConversationRow>(
        'SELECT * FROM conversations WHERE id = $1',
        [offlineConvId],
      )
      const offlineHealth = await checkConversationDeviceHealth(db, user.org.id, offlineConvRow!)
      expect(offlineHealth.available).toBe(false)
      expect(hits).toBe(0)

      // force: true with deviceId must also clear an unkeyed negative-cache entry.
      clearDeviceUnreachableCache()
      markDeviceUnreachable(
        { orgId: user.org.id, baseUrl, token: FAKE_TOKEN },
        'stale unkeyed error',
      )
      const ac = new AbortController()
      ac.abort()
      await checkOpenTerminalAgentHealth(
        { baseUrl, token: FAKE_TOKEN },
        { owner: user.org.id, deviceId: device.id, force: true, signal: ac.signal },
      )
      expect(
        getCachedDeviceUnreachable({ orgId: user.org.id, baseUrl, token: FAKE_TOKEN }),
      ).toBeNull()
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('does not poison unreachableCache or the 60s health cache when a caller aborts via AbortSignal', async () => {
    let respondOnline = false
    const server = createServer((req, res) => {
      if (!respondOnline) {
        // Delay slightly so AbortController fires first.
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ agents: [{ id: 'opencode', name: 'OpenCode', available: true, models: [] }] }))
          }
        }, 120)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ agents: [{ id: 'opencode', name: 'OpenCode', available: true, models: [] }] }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const target = { orgId: 'org-abort', deviceId: 'dev-abort', baseUrl, token: FAKE_TOKEN }

    // 1. Aborting probeOpenTerminalAgents must NOT populate unreachableCache.
    const ac1 = new AbortController()
    setTimeout(() => ac1.abort(), 20)
    await expect(
      probeOpenTerminalAgents(
        { baseUrl, token: FAKE_TOKEN },
        { owner: target.orgId, deviceId: target.deviceId, signal: ac1.signal },
      ),
    ).rejects.toThrow()
    expect(getCachedDeviceUnreachable(target)).toBeNull()

    // 2. Aborting checkOpenTerminalAgentHealth must NOT poison the 60s health cache.
    const ac2 = new AbortController()
    setTimeout(() => ac2.abort(), 20)
    const abortedHealth = await checkOpenTerminalAgentHealth(
      { baseUrl, token: FAKE_TOKEN },
      { owner: target.orgId, deviceId: target.deviceId, signal: ac2.signal },
    )
    expect(abortedHealth.reachable).toBe(false)
    expect(getCachedDeviceUnreachable(target)).toBeNull()

    // Next normal call immediately succeeds without hitting a poisoned 60s cache!
    respondOnline = true
    const freshHealth = await checkOpenTerminalAgentHealth(
      { baseUrl, token: FAKE_TOKEN },
      { owner: target.orgId, deviceId: target.deviceId },
    )
    expect(freshHealth).toEqual({ available: true, reachable: true })
  })
})

describe('[P2] Windows mixed-slash path normalization in RemoteAcpProcess and listOpenTerminalFiles', () => {
  const servers: Server[] = []

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
  })

  it('normalizes mixed-slash Windows cwd before POST /agents/{provider}/sessions in RemoteAcpProcess', async () => {
    let seenCwd: unknown = null
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url?.startsWith('/agents/')) {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { cwd?: unknown }
          seenCwd = parsed.cwd
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ detail: 'stop after capture' }))
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    await expect(
      RemoteAcpProcess.connect({
        config: { baseUrl, token: FAKE_TOKEN },
        provider: 'acp-claude',
        owner: 'org-win',
        chat: 'chat-win',
        requestId: 'req-win-1',
        cwd: 'C:\\Users\\alice/.morehelm/workspace/',
      }),
    ).rejects.toThrow()

    expect(seenCwd).toBe('C:\\Users\\alice\\.morehelm\\workspace')
  })

  it('joins Windows directory listings with pure backslashes in listOpenTerminalFiles', async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const dir = url.searchParams.get('directory') ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          dir,
          entries: [
            { name: 'README.md', type: 'file', size: 128 },
            { name: 'src', type: 'directory' },
          ],
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const homeList = await listOpenTerminalFiles(
      { baseUrl, token: FAKE_TOKEN },
      'C:\\Users\\alice',
    )
    expect(homeList.entries.map((e) => e.path)).toEqual([
      'C:\\Users\\alice\\README.md',
      'C:\\Users\\alice\\src',
    ])

    const rootList = await listOpenTerminalFiles({ baseUrl, token: FAKE_TOKEN }, 'C:\\')
    expect(rootList.entries.map((e) => e.path)).toEqual(['C:\\README.md', 'C:\\src'])

    const posixList = await listOpenTerminalFiles({ baseUrl, token: FAKE_TOKEN }, '/home/alice')
    expect(posixList.entries.map((e) => e.path)).toEqual(['/home/alice/README.md', '/home/alice/src'])
  })
})
