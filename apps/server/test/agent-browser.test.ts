import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  AGENT_BROWSER_EPHEMERAL_PLACEHOLDER,
  AGENT_BROWSER_MCP_PATH,
  AGENT_BROWSER_TOOLS,
  AGENT_BROWSER_UNTRUSTED_NOTE,
  agentBrowserToolName,
  createAgentBrowserEventScrubber,
  createAgentBrowserMcpRegistry,
  createAgentBrowserService,
  detectChromiumBinary,
  detectHumanBlocker,
  formatPageSnapshot,
  hasAgentBrowserPromptIntent,
  validateAgentBrowserUrl,
  type AgentBrowserDriver,
  type AgentBrowserDriverCallbacks,
  type BrowserConsoleEntry,
  type BrowserViewport,
  type HumanBrowserInput,
} from '../src/agent-browser/index.js'

const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'
// Minimal valid JPEG header bytes for ephemeral frame/screenshot tests.
const TINY_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString('base64')

class FakeAgentBrowserDriver implements AgentBrowserDriver {
  readonly viewport: BrowserViewport
  readonly callbacks: AgentBrowserDriverCallbacks
  readonly humanInputs: HumanBrowserInput[] = []
  readonly typedTexts: string[] = []
  url = 'about:blank'
  title = 'Blank'
  history: string[] = ['about:blank']
  historyIdx = 0
  closed = false
  blockerMode: 'none' | 'captcha' = 'none'
  consoleEntries: BrowserConsoleEntry[] = [
    { level: 'warn', text: 'Sample console warning', timestamp: 1_700_000_000_000 },
  ]

  constructor(viewport: BrowserViewport, callbacks: AgentBrowserDriverCallbacks) {
    this.viewport = viewport
    this.callbacks = callbacks
  }

  private navState() {
    return {
      url: this.url,
      title: this.title,
      canGoBack: this.historyIdx > 0,
      canGoForward: this.historyIdx < this.history.length - 1,
    }
  }

  async navigate(url: string) {
    this.url = url
    this.title = `Page for ${new URL(url).hostname}`
    this.history = this.history.slice(0, this.historyIdx + 1)
    this.history.push(url)
    this.historyIdx = this.history.length - 1
    this.callbacks.onFrame({
      dataBase64: TINY_JPEG_BASE64,
      width: this.viewport.width,
      height: this.viewport.height,
      timestamp: Date.now(),
    })
    return this.navState()
  }

  async goBack() {
    if (this.historyIdx > 0) {
      this.historyIdx -= 1
      this.url = this.history[this.historyIdx]!
    }
    return this.navState()
  }

  async goForward() {
    if (this.historyIdx < this.history.length - 1) {
      this.historyIdx += 1
      this.url = this.history[this.historyIdx]!
    }
    return this.navState()
  }

  async reload() {
    return this.navState()
  }

  async readPage() {
    const isCaptcha = this.blockerMode === 'captcha'
    const base = {
      url: this.url,
      title: isCaptcha ? 'Just a moment...' : this.title,
      text: isCaptcha ? 'Verify you are human before continuing.' : 'Welcome to Example Docs',
      elements: [
        { id: 'e1', role: 'button', tag: 'button', label: 'Sign in', x: 120, y: 80 },
        { id: 'e2', role: 'input', tag: 'input', type: 'email', label: 'Work email', x: 200, y: 150 },
        { id: 'e3', role: 'input', tag: 'input', type: 'password', label: 'Password', value: '[redacted]', x: 200, y: 210 },
        { id: 'e4', role: 'select', tag: 'select', label: 'Region', options: ['US', 'EU'], x: 200, y: 260 },
      ],
      blocker: detectHumanBlocker({
        url: this.url,
        title: isCaptcha ? 'Just a moment...' : this.title,
        text: isCaptcha ? 'Verify you are human before continuing.' : 'Welcome to Example Docs',
        hasCaptchaFrame: isCaptcha,
      }),
    }
    return { ...base, formatted: formatPageSnapshot(base) }
  }

  async click(input: { elementId?: string; x?: number; y?: number }) {
    if (input.elementId === 'e1') return { x: 120, y: 80, label: 'Sign in' }
    if (input.x !== undefined && input.y !== undefined) return { x: input.x, y: input.y }
    throw new Error('Element not found')
  }

  async type(input: { text: string; elementId?: string }, options?: { fromAgent?: boolean }) {
    if (options?.fromAgent && input.elementId === 'e3') {
      throw new Error(
        'Password fields cannot be typed by the agent — call browser_request_takeover so the user can enter credentials directly.',
      )
    }
    this.typedTexts.push(input.text)
    return { x: 200, y: 150 }
  }

  async scroll() {
    return { x: 640, y: 400 }
  }

  async select(_elementId: string, value: string) {
    return { selected: value }
  }

  getConsoleLogs() {
    return this.consoleEntries.slice()
  }

  async captureScreenshot() {
    return {
      dataBase64: TINY_JPEG_BASE64,
      mimeType: 'image/jpeg' as const,
      width: this.viewport.width,
      height: this.viewport.height,
    }
  }

  async dispatchHumanInput(input: HumanBrowserInput) {
    this.humanInputs.push(input)
  }

  async close() {
    this.closed = true
  }
}

const publicLookup = async (host: string) => {
  if (host === 'example.com') return [{ address: '93.184.216.34', family: 4 as const }]
  if (host === 'docs.example.com') return [{ address: '93.184.216.34', family: 4 as const }]
  if (host === 'rebind.example') return [{ address: '127.0.0.1', family: 4 as const }]
  if (host === 'imds.example') return [{ address: '169.254.169.254', family: 4 as const }]
  return [{ address: '93.184.216.34', family: 4 as const }]
}

describe('agent-browser chromium detection', () => {
  it('detects Chrome/Brave/Edge on macOS, Windows x64/ARM64, and Linux without downloads', () => {
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    expect(
      detectChromiumBinary({
        platform: 'darwin',
        env: {},
        exists: (p) => p === macChrome,
      }),
    ).toEqual({ executablePath: macChrome, name: 'Chrome' })

    const winArmEdge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    expect(
      detectChromiumBinary({
        platform: 'win32',
        env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
        exists: (p) => p === winArmEdge,
      }),
    ).toEqual({ executablePath: winArmEdge, name: 'Edge' })

    const linuxChromium = '/usr/bin/chromium'
    expect(
      detectChromiumBinary({
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        exists: (p) => p === linuxChromium,
      }),
    ).toEqual({ executablePath: linuxChromium, name: 'Chromium' })

    expect(
      detectChromiumBinary({
        platform: 'linux',
        env: { MOREHELM_BROWSER_PATH: '/opt/custom/chrome' },
        exists: (p) => p === '/opt/custom/chrome',
      }),
    ).toEqual({ executablePath: '/opt/custom/chrome', name: 'Custom' })

    expect(
      detectChromiumBinary({
        platform: 'linux',
        env: {},
        exists: () => false,
      }),
    ).toBeNull()
  })
})

describe('agent-browser URL SSRF guard and human-blocker detection', () => {
  it('allows public http(s) URLs and rejects unsafe schemes, IMDS, private IPs, and DNS rebinding', async () => {
    const ok = await validateAgentBrowserUrl('https://example.com/docs', { lookup: publicLookup })
    expect(ok.url).toBe('https://example.com/docs')
    expect(ok.host).toBe('example.com')

    for (const bad of [
      'file:///etc/passwd',
      'chrome://settings',
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'ftp://example.com/file',
      'https://alice:secret@example.com/',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://10.0.0.5:8080/',
      'http://192.168.1.10/',
      'http://127.0.0.1:8787/',
      'http://localhost:5173/',
      'https://rebind.example/',
      'https://imds.example/',
    ]) {
      await expect(
        validateAgentBrowserUrl(bad, { allowLocalhostPreview: false, lookup: publicLookup }),
      ).rejects.toThrow()
    }
  })

  it('allows explicit localhost dev preview only when allowLocalhostPreview is true, still blocking IMDS/LAN/rebinding', async () => {
    const ok = await validateAgentBrowserUrl('http://localhost:5173/app', {
      allowLocalhostPreview: true,
      lookup: publicLookup,
    })
    expect(ok.url).toBe('http://localhost:5173/app')

    const ok127 = await validateAgentBrowserUrl('http://127.0.0.1:3000/', {
      allowLocalhostPreview: true,
      lookup: publicLookup,
    })
    expect(ok127.host).toBe('127.0.0.1')

    for (const stillBlocked of [
      'http://169.254.169.254/latest/meta-data/',
      'http://[fd00:ec2::254]/',
      'http://10.0.0.1:8080/',
      'http://0.0.0.0:3000/',
      'https://rebind.example/',
      'file:///etc/hosts',
    ]) {
      await expect(
        validateAgentBrowserUrl(stillBlocked, { allowLocalhostPreview: true, lookup: publicLookup }),
      ).rejects.toThrow()
    }
  })

  it('detects CAPTCHA and 2FA blockers cleanly so the agent requests human takeover instead of bypassing', () => {
    const captcha = detectHumanBlocker({
      url: 'https://example.com/challenge',
      title: 'Just a moment...',
      text: 'Verify you are human before continuing.',
      hasCaptchaFrame: true,
    })
    expect(captcha.blockerDetected).toBe(true)
    expect(captcha.kind).toBe('captcha')

    const otp = detectHumanBlocker({
      url: 'https://example.com/mfa',
      title: 'Two-factor authentication',
      text: 'Enter the 6-digit verification code from your authenticator app.',
      hasOtpInput: true,
    })
    expect(otp.blockerDetected).toBe(true)
    expect(otp.kind).toBe('two_factor')

    const normal = detectHumanBlocker({
      url: 'https://example.com/docs',
      title: 'API Documentation',
      text: 'Welcome to the developer docs.',
    })
    expect(normal.blockerDetected).toBe(false)
  })

  it('escapes backslashes and quotes cleanly when formatting page snapshot element labels and values', () => {
    const formatted = formatPageSnapshot({
      url: 'https://example.com/form',
      title: 'Form',
      text: 'Enter path',
      elements: [
        {
          id: 'e1',
          role: 'input',
          tag: 'input',
          type: 'text',
          label: 'Path\\to\\"file"',
          value: 'C:\\temp\\"quoted"\\',
          x: 10,
          y: 20,
        },
      ],
      blocker: { blockerDetected: false, kind: null, reason: null },
    })
    expect(formatted).toContain('[e1] input[text] "Path\\\\to\\\\\\"file\\"" value="C:\\\\temp\\\\\\"quoted\\"\\\\"')
  })
})

describe('AgentBrowserService session lifecycle and human takeover / hand-back loop', () => {
  const drivers: FakeAgentBrowserDriver[] = []
  let service: ReturnType<typeof createAgentBrowserService> | null = null

  afterEach(async () => {
    if (service) {
      await service.disposeAll()
      service = null
    }
    drivers.length = 0
  })

  it('enforces max sessions per user, ownership isolation, human takeover gating, CAPTCHA pause, and idle reap', async () => {
    service = createAgentBrowserService({
      lookup: publicLookup,
      maxSessionsPerUser: 2,
      idleTimeoutMs: 5_000,
      takeoverTimeoutMs: 5_000,
      driverFactory: async (viewport, callbacks) => {
        const d = new FakeAgentBrowserDriver(viewport, callbacks)
        drivers.push(d)
        return d
      },
    })

    const s1 = await service.createSession({
      orgId: 'org-1',
      userId: 'user-a',
      conversationId: 'conv-1',
      url: 'https://example.com/',
    })
    const s2 = await service.createSession({
      orgId: 'org-1',
      userId: 'user-a',
      url: 'https://docs.example.com/',
    })
    expect(s1.url).toBe('https://example.com/')
    expect(s2.url).toBe('https://docs.example.com/')

    // Third concurrent session for same user must fail 409.
    await expect(
      service.createSession({ orgId: 'org-1', userId: 'user-a', url: 'https://example.com/' }),
    ).rejects.toThrow(/Maximum of 2/)

    // Cross-user access must return NotFound (404).
    expect(() => service!.getSession('org-1', 'user-b', s1.sessionId)).toThrow(/not found/i)

    // Human input rejected before Take over.
    await expect(
      service.dispatchHumanInput('org-1', 'user-a', s1.sessionId, {
        kind: 'mouse',
        action: 'click',
        x: 50,
        y: 50,
      }),
    ).rejects.toThrow(/Take over/)

    // Agent takeover request pauses in needs_human until human takes over + hands back.
    const waiter = service.requestTakeover('org-1', 'user-a', s1.sessionId, 'Complete 2FA sign-in')
    expect(service.getSession('org-1', 'user-a', s1.sessionId).controlState).toBe('needs_human')

    const taken = service.takeOver('org-1', 'user-a', s1.sessionId)
    expect(taken.controlState).toBe('human')

    // While human holds control, agent click is blocked.
    await expect(
      service.agentClick('org-1', 'user-a', s1.sessionId, { elementId: 'e1' }),
    ).rejects.toThrow(/manual control/)

    // Human input is forwarded cleanly.
    await service.dispatchHumanInput('org-1', 'user-a', s1.sessionId, {
      kind: 'mouse',
      action: 'click',
      x: 120,
      y: 80,
    })
    expect(drivers[0]!.humanInputs).toHaveLength(1)

    // Handing back resolves the agent's pending takeover promise!
    const handed = service.handBack('org-1', 'user-a', s1.sessionId)
    expect(handed.controlState).toBe('agent')
    const takeoverResult = await waiter
    expect(takeoverResult.status).toBe('handed_back')
    expect(takeoverResult.url).toBe('https://example.com/')

    // Agent typing into a password field is refused.
    await expect(
      service.agentType('org-1', 'user-a', s1.sessionId, { elementId: 'e3', text: 'hunter2' }),
    ).rejects.toThrow(/Password fields/)

    // CAPTCHA detection transitions controlState to needs_human automatically.
    drivers[0]!.blockerMode = 'captcha'
    const snap = await service.agentReadPage('org-1', 'user-a', s1.sessionId)
    expect(snap.blocker.blockerDetected).toBe(true)
    expect(service.getSession('org-1', 'user-a', s1.sessionId).controlState).toBe('needs_human')

    // Idle auto-reap closes stale sessions cleanly.
    const reaped = await service.reapIdleSessions(Date.now() + 10_000)
    expect(reaped).toBe(2)
    expect(drivers[0]!.closed).toBe(true)
    expect(drivers[1]!.closed).toBe(true)
  })
})

describe('Agent Browser REST + MCP routes and ephemeral privacy invariants', () => {
  let db: Db | undefined
  let app: FastifyInstance | undefined
  let agentBrowser: ReturnType<typeof createAgentBrowserService>
  let agentBrowserMcp: ReturnType<typeof createAgentBrowserMcpRegistry>
  const drivers: FakeAgentBrowserDriver[] = []

  async function seedUser(orgId: string, role: 'owner' | 'member', label: string) {
    const currentDb = db!
    const userId = `u_${newId()}`
    await currentDb.run(
      `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [userId, `${label}-${userId.slice(-4)}@example.test`, label, hashPassword(TEST_PASSWORD), nowIso()],
    )
    await currentDb.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, [
      orgId,
      userId,
      role,
    ])
    const token = await createSession(currentDb, userId, 'password')
    const csrf = randomBytes(32).toString('base64url')
    return { userId, cookie: `wb_session=${token}; morehelm_csrf=${csrf}`, csrf }
  }

  function authedInject(
    auth: { cookie: string; csrf: string },
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    payload?: Record<string, unknown>,
  ) {
    return app!.inject({
      method,
      url,
      headers: {
        cookie: auth.cookie,
        origin: ORIGIN,
        accept: 'application/json',
        ...(method === 'GET' ? {} : { 'x-csrf-token': auth.csrf }),
      },
      ...(payload !== undefined ? { payload } : {}),
    })
  }

  afterEach(async () => {
    resetRateLimits()
    drivers.length = 0
    const closingApp = app
    const closingDb = db
    app = undefined
    db = undefined
    if (closingApp) await closingApp.close()
    if (closingDb) await closingDb.close()
  })

  it('serves authenticated REST + all 9 MCP tools with Plan-mode guard and zero DB/audit persistence of frames or typed inputs', async () => {
    db = await createDb(':memory:')
    const orgId = `org_${newId()}`
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
      orgId,
      'Acme',
      `acme-${orgId.slice(-6)}`,
      nowIso(),
    ])
    const alice = await seedUser(orgId, 'owner', 'alice')
    const bob = await seedUser(orgId, 'member', 'bob')
    const deviceId = `dev_${newId()}`
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
       VALUES ($1, $2, $3, $4, 'local', 'online', '{}', $5)`,
      [deviceId, orgId, alice.userId, 'Hub', nowIso()],
    )
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, plan_mode, title, created_at, updated_at)
       VALUES ('conv-abc', $1, $2, $3, 'mock', 0, 'Agent Browser Test', $4, $4)`,
      [orgId, alice.userId, deviceId, nowIso()],
    )

    agentBrowser = createAgentBrowserService({
      lookup: publicLookup,
      takeoverTimeoutMs: 5_000,
      driverFactory: async (viewport, callbacks) => {
        const d = new FakeAgentBrowserDriver(viewport, callbacks)
        drivers.push(d)
        return d
      },
    })
    agentBrowserMcp = createAgentBrowserMcpRegistry()
    app = buildApp(db, {
      agentBrowser,
      agentBrowserMcp,
      enforceLegalAcceptance: false,
    })
    await app.ready()

    // Unauthenticated rejected.
    const unauth = await app.inject({ method: 'GET', url: '/api/agent-browser/availability' })
    expect(unauth.statusCode).toBe(401)

    // Availability exposes browserName only, never filesystem paths.
    const avail = await authedInject(alice, 'GET', '/api/agent-browser/availability')
    expect(avail.statusCode).toBe(200)
    expect(avail.json()).toEqual({ available: true, browserName: 'Chromium' })

    // Create session over REST.
    const created = await authedInject(alice, 'POST', '/api/agent-browser/sessions', {
      url: 'https://example.com/',
      conversationId: 'conv-abc',
    })
    expect(created.statusCode).toBe(201)
    const sessionId = created.json().sessionId as string
    expect(sessionId).toMatch(/^ab_/)

    // Bob cannot view or control Alice's session.
    const bobGet = await authedInject(bob, 'GET', `/api/agent-browser/sessions/${sessionId}`)
    expect(bobGet.statusCode).toBe(404)

    // Navigate, back, forward, console logs.
    const nav = await authedInject(alice, 'POST', `/api/agent-browser/sessions/${sessionId}/navigate`, {
      url: 'https://docs.example.com/guide',
    })
    expect(nav.statusCode).toBe(200)
    expect(nav.json().canGoBack).toBe(true)

    const back = await authedInject(alice, 'POST', `/api/agent-browser/sessions/${sessionId}/nav-action`, {
      action: 'back',
    })
    expect(back.statusCode).toBe(200)
    expect(back.json().url).toBe('https://example.com/')

    const logs = await authedInject(alice, 'GET', `/api/agent-browser/sessions/${sessionId}/console`)
    expect(logs.statusCode).toBe(200)
    expect(logs.json().entries).toHaveLength(1)

    // Issue run-scoped MCP grant (Act mode) and verify initialize + tools/list + tool calls.
    const grant = agentBrowserMcp.issueGrant({
      orgId,
      userId: alice.userId,
      conversationId: 'conv-abc',
      runId: 'run-1',
      planMode: false,
    })

    const mcpCall = (token: string, body: Record<string, unknown>) =>
      app!.inject({
        method: 'POST',
        url: AGENT_BROWSER_MCP_PATH,
        headers: { authorization: `Bearer ${token}` },
        payload: body,
      })

    const listRes = await mcpCall(grant.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(listRes.statusCode).toBe(200)
    const listedNames = (listRes.json().result.tools as Array<{ name: string }>).map((t) => t.name)
    expect(listedNames).toEqual(AGENT_BROWSER_TOOLS.map((t) => t.name))
    expect(listedNames).toHaveLength(9)

    const readRes = await mcpCall(grant.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'browser_read_page', arguments: { sessionId } },
    })
    const readText = readRes.json().result.content[0].text as string
    expect(readText).toContain(AGENT_BROWSER_UNTRUSTED_NOTE)
    expect(readText).toContain('[e1] button "Sign in"')

    const secretInput = 'ephemeral-typed-secret-value-never-logged'
    const typeRes = await mcpCall(grant.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'browser_type', arguments: { sessionId, elementId: 'e2', text: secretInput } },
    })
    expect(typeRes.json().result.isError).toBeUndefined()

    const shotRes = await mcpCall(grant.token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'browser_screenshot', arguments: { sessionId } },
    })
    expect(shotRes.json().result.content[1].type).toBe('image')
    expect(shotRes.json().result.content[1].data).toBe(TINY_JPEG_BASE64)

    // Plan mode blocks write tools while keeping reads working.
    const planGrant = agentBrowserMcp.issueGrant({
      orgId,
      userId: alice.userId,
      conversationId: 'conv-abc',
      runId: 'run-plan',
      planMode: true,
    })
    const blockedWrite = await mcpCall(planGrant.token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'browser_click', arguments: { sessionId, elementId: 'e1' } },
    })
    expect(blockedWrite.json().result.isError).toBe(true)
    expect(blockedWrite.json().result.content[0].text).toMatch(/Plan/)

    // Revoked token rejected 401.
    const takeoverPromise = mcpCall(grant.token, {
      jsonrpc: '2.0',
      id: 55,
      method: 'tools/call',
      params: { name: 'browser_request_takeover', arguments: { sessionId, reason: 'Complete login' } },
    })
    // Wait a tick for the MCP tool to transition session to needs_human.
    await new Promise((r) => setTimeout(r, 30))
    const duringWait = await authedInject(alice, 'GET', `/api/agent-browser/sessions/${sessionId}`)
    expect(duringWait.json().controlState).toBe('needs_human')
    expect(duringWait.json().takeoverReason).toBe('Complete login')

    // User clicks Take over -> sends mouse click -> clicks Hand back to agent.
    const taken = await authedInject(alice, 'POST', `/api/agent-browser/sessions/${sessionId}/takeover`, {})
    expect(taken.statusCode).toBe(200)
    expect(taken.json().controlState).toBe('human')

    const humanInputRes = await authedInject(alice, 'POST', `/api/agent-browser/sessions/${sessionId}/input`, {
      kind: 'mouse',
      action: 'click',
      x: 120,
      y: 80,
    })
    expect(humanInputRes.statusCode).toBe(204)

    const handed = await authedInject(alice, 'POST', `/api/agent-browser/sessions/${sessionId}/handback`, {})
    expect(handed.statusCode).toBe(200)
    const takeoverRes = await takeoverPromise
    expect(takeoverRes.statusCode).toBe(200)
    expect(takeoverRes.json().result.content[0].text).toContain('"handed_back"')

    grant.revoke()
    const afterRevoke = await mcpCall(grant.token, { jsonrpc: '2.0', id: 6, method: 'tools/list' })
    expect(afterRevoke.statusCode).toBe(401)

    // Close session cleanly.
    const closed = await authedInject(alice, 'DELETE', `/api/agent-browser/sessions/${sessionId}`)
    expect(closed.statusCode).toBe(204)

    // Ephemeral privacy invariant: ZERO screenshots, frames, DOM snapshots, or typed inputs in DB.
    const auditRows = await db.all<Record<string, unknown>>('SELECT * FROM audit_events')
    const serializedAudit = JSON.stringify(auditRows)
    expect(serializedAudit).not.toContain(secretInput)
    expect(serializedAudit).not.toContain(TINY_JPEG_BASE64)
    const msgRows = await db.all<{ content: string }>('SELECT content FROM messages')
    expect(msgRows).toHaveLength(0)

    // Prompt intent helper detects browser requests cleanly.
    expect(hasAgentBrowserPromptIntent('Open https://example.com in the browser')).toBe(true)
    expect(hasAgentBrowserPromptIntent('Refactor the SQLite query helper')).toBe(false)
  })

  it('blocks allowLocalhostPreview for non-admin multi-user callers when hub local execution is disabled (403)', async () => {
    const prevLocal = process.env.MOREHELM_ALLOW_LOCAL_TERMINAL
    const prevPreview = process.env.MOREHELM_AGENT_BROWSER_ALLOW_LOCALHOST
    process.env.MOREHELM_ALLOW_LOCAL_TERMINAL = '0'
    delete process.env.MOREHELM_AGENT_BROWSER_ALLOW_LOCALHOST
    try {
      db = await createDb(':memory:')
      const orgId = `org_${newId()}`
      await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
        orgId,
        'MultiUser',
        `mu-${orgId.slice(-6)}`,
        nowIso(),
      ])
      const member = await seedUser(orgId, 'member', 'bob')

      agentBrowser = createAgentBrowserService({
        lookup: publicLookup,
        driverFactory: async (viewport, callbacks) => {
          const d = new FakeAgentBrowserDriver(viewport, callbacks)
          drivers.push(d)
          return d
        },
      })
      agentBrowserMcp = createAgentBrowserMcpRegistry()
      app = buildApp(db, {
        agentBrowser,
        agentBrowserMcp,
        enforceLegalAcceptance: false,
      })
      await app.ready()

      // Non-admin member cannot smuggle allowLocalhostPreview: true to reach 127.0.0.1:8787.
      const forbidden = await authedInject(member, 'POST', '/api/agent-browser/sessions', {
        url: 'http://127.0.0.1:8787/health',
        allowLocalhostPreview: true,
      })
      expect(forbidden.statusCode).toBe(403)
      expect(drivers).toHaveLength(0)

      // When operator explicitly enables MOREHELM_AGENT_BROWSER_ALLOW_LOCALHOST=1, localhost preview works.
      process.env.MOREHELM_AGENT_BROWSER_ALLOW_LOCALHOST = '1'
      const allowed = await authedInject(member, 'POST', '/api/agent-browser/sessions', {
        url: 'http://127.0.0.1:5173/app',
        allowLocalhostPreview: true,
      })
      expect(allowed.statusCode).toBe(201)
      expect(allowed.json().allowLocalhostPreview).toBe(true)
    } finally {
      if (prevLocal === undefined) delete process.env.MOREHELM_ALLOW_LOCAL_TERMINAL
      else process.env.MOREHELM_ALLOW_LOCAL_TERMINAL = prevLocal
      if (prevPreview === undefined) delete process.env.MOREHELM_AGENT_BROWSER_ALLOW_LOCALHOST
      else process.env.MOREHELM_AGENT_BROWSER_ALLOW_LOCALHOST = prevPreview
    }
  })

  it('scrubs Agent Browser frames, DOM snapshots, console logs, and typed text for persisted timeline and sharees', () => {
    expect(agentBrowserToolName('browser_screenshot')).toBe('browser_screenshot')
    expect(agentBrowserToolName('mcp__morehelm-browser__browser_type')).toBe('browser_type')
    expect(agentBrowserToolName('morehelm-browser:browser_read_page')).toBe('browser_read_page')
    expect(agentBrowserToolName('read_file')).toBeNull()

    const timelineScrub = createAgentBrowserEventScrubber('timeline')
    const shareeScrub = createAgentBrowserEventScrubber('sharee')

    const typeCall = {
      type: 'tool.call' as const,
      id: 'call-1',
      name: 'mcp__morehelm-browser__browser_type',
      args: { elementId: 'e2', text: 'super-secret-typed-input' },
    }
    const typeResult = {
      type: 'tool.result' as const,
      id: 'call-1',
      ok: true,
      result: { text: 'typed super-secret-typed-input' },
    }
    const shotCall = {
      type: 'tool.call' as const,
      id: 'call-2',
      name: 'morehelm-browser_browser_screenshot',
      args: {},
    }
    const shotResult = {
      type: 'tool.result' as const,
      id: 'call-2',
      ok: true,
      result: { image: TINY_JPEG_BASE64 },
    }
    const openCall = {
      type: 'tool.call' as const,
      id: 'call-3',
      name: 'browser_open_url',
      args: { url: 'https://example.com/reset?token=secret123' },
    }
    const normalCall = {
      type: 'tool.call' as const,
      id: 'call-4',
      name: 'bash',
      args: { command: 'ls' },
    }

    // Timeline scrubbing strips typed text, query tokens, and screenshot/DOM results while keeping normal tools untouched.
    const tTypeCall = timelineScrub(typeCall)
    const tTypeRes = timelineScrub(typeResult)
    const tShotCall = timelineScrub(shotCall)
    const tShotRes = timelineScrub(shotResult)
    const tOpenCall = timelineScrub(openCall)
    const tNormalCall = timelineScrub(normalCall)

    expect(JSON.stringify(tTypeCall)).not.toContain('super-secret-typed-input')
    expect(tTypeRes).toEqual({
      type: 'tool.result',
      id: 'call-1',
      ok: true,
      result: AGENT_BROWSER_EPHEMERAL_PLACEHOLDER,
    })
    expect(tShotCall.type === 'tool.call' && tShotCall.name).toBe('browser_screenshot')
    expect(JSON.stringify(tShotRes)).not.toContain(TINY_JPEG_BASE64)
    expect(JSON.stringify(tOpenCall)).not.toContain('secret123')
    expect(JSON.stringify(tOpenCall)).toContain('https://example.com/reset')
    expect(tNormalCall).toEqual(normalCall)

    // Sharee scrubbing redacts both args and results for all Agent Browser tools.
    const sTypeCall = shareeScrub(typeCall)
    const sTypeRes = shareeScrub(typeResult)
    const sShotCall = shareeScrub(shotCall)
    const sShotRes = shareeScrub(shotResult)
    expect(sTypeCall).toEqual({
      type: 'tool.call',
      id: 'call-1',
      name: 'browser_type',
      args: AGENT_BROWSER_EPHEMERAL_PLACEHOLDER,
    })
    expect(sTypeRes).toEqual({
      type: 'tool.result',
      id: 'call-1',
      ok: true,
      result: AGENT_BROWSER_EPHEMERAL_PLACEHOLDER,
    })
    expect(sShotCall).toEqual({
      type: 'tool.call',
      id: 'call-2',
      name: 'browser_screenshot',
      args: AGENT_BROWSER_EPHEMERAL_PLACEHOLDER,
    })
    expect(JSON.stringify(sShotRes)).not.toContain(TINY_JPEG_BASE64)
  })
})
