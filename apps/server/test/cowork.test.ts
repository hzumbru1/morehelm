/**
 * Cowork UX tests (slice 4): plan-mode persistence on conversations, plan
 * mode through the ACP harness (mode config option + mutating-tool guard),
 * permission requests carrying the tool-call arguments the diff UI needs,
 * and the git-status device proxy.
 *
 * Focused coverage only — the review/testing phase owns the wider suite
 * (diff rendering, file tree, git bar in the browser).
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, Device, GitStatus, StreamEvent } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { AcpHarness, type AcpHarnessOptions } from '../src/acp/acp.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))

function quoteArg(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function fixtureCommand(scenario?: string): string {
  const base = `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)}`
  return scenario ? `${base} --scenario=${scenario}` : base
}

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  await app.ready()
  return app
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
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function addDevice(
  app: FastifyInstance,
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createConversation(
  app: FastifyInstance,
  user: TestUser,
  deviceId: string,
  payload: Record<string, unknown> = {},
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness: 'mock', ...payload },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

/* ------------------------------------------------------------------ */
/* Plan mode on conversations                                          */
/* ------------------------------------------------------------------ */

describe('conversation planMode', () => {
  let db: Db
  let app: FastifyInstance
  let user: TestUser
  let device: Device

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
    user = await registerUser(app, 'alice@example.com', 'Alice')
    device = await addDevice(app, user, { name: 'laptop', kind: 'local' })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('creates a conversation in plan mode and returns it on GET', async () => {
    const created = await createConversation(app, user, device.id, { planMode: true })
    expect(created.planMode).toBe(true)

    const res = await app.inject({
      method: 'GET',
      url: `/api/conversations/${created.id}`,
      headers: { cookie: user.cookie },
    })
    expect(res.statusCode).toBe(200)
    expect((res.json() as Conversation).planMode).toBe(true)
  })

  it('defaults to normal mode and toggles plan mode with PATCH', async () => {
    const created = await createConversation(app, user, device.id)
    expect(created.planMode).toBeUndefined()

    const off = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${created.id}`,
      headers: { cookie: user.cookie },
      payload: { planMode: true },
    })
    expect(off.statusCode).toBe(200)
    expect((off.json() as Conversation).planMode).toBe(true)

    const on = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${created.id}`,
      headers: { cookie: user.cookie },
      payload: { planMode: false },
    })
    expect(on.statusCode).toBe(200)
    expect((on.json() as Conversation).planMode).toBeUndefined()
  })

  it('rejects a non-boolean planMode', async () => {
    const created = await createConversation(app, user, device.id)

    const badCreate = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: user.cookie },
      payload: { deviceId: device.id, harness: 'mock', planMode: 'true' },
    })
    expect(badCreate.statusCode).toBe(400)

    const badPatch = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${created.id}`,
      headers: { cookie: user.cookie },
      payload: { planMode: 'yes' },
    })
    expect(badPatch.statusCode).toBe(400)
  })

  it('does not leak a foreign conversation through PATCH', async () => {
    const created = await createConversation(app, user, device.id)
    const other = await registerUser(app, 'bob@example.com', 'Bob')
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${created.id}`,
      headers: { cookie: other.cookie },
      payload: { planMode: true },
    })
    expect(res.statusCode).toBe(404)
  })
})

/* ------------------------------------------------------------------ */
/* Plan mode through the ACP harness                                   */
/* ------------------------------------------------------------------ */

interface RunOptions extends AcpHarnessOptions {
  answer?: 'allow_once' | 'reject_once' | 'cancel'
  model?: string
  planMode?: boolean
}

async function runHarness(
  options: RunOptions,
  text = 'hello acp',
): Promise<{ events: StreamEvent[]; harness: AcpHarness }> {
  const { answer, model, planMode, ...harnessOptions } = options
  const events: StreamEvent[] = []
  const harness = new AcpHarness(harnessOptions)
  await harness.start({ conversationId: 'conv-1', text, model, planMode }, (event) => {
    events.push(event)
    if (event.type !== 'permission.request') return
    if (answer === 'cancel') harness.cancel()
    else harness.respondPermission(event.id, answer ?? 'allow_once')
  })
  return { events, harness }
}

function textOf(events: StreamEvent[]): string {
  return events
    .filter((event): event is Extract<StreamEvent, { type: 'message.delta' }> => event.type === 'message.delta')
    .map((event) => event.text)
    .join('')
}

describe('AcpHarness plan mode', () => {
  it('starts a plan-mode turn on the agent plan mode config option', async () => {
    // `read-tool`, not `happy`: happy's tool is `read_file`, a name
    // OpenCode doesn't ship and plan mode no longer allows, because a
    // guessed name is one a custom tool file can claim.
    const { events, harness } = await runHarness({
      command: fixtureCommand('read-tool'),
      planMode: true,
    })
    expect(harness.info.planMode).toBe(true)
    expect(harness.info.planModeMechanism).toBe('config-option')
    expect(textOf(events)).toContain('[mode plan]')
    expect(events.some((event) => event.type === 'error')).toBe(false)
  })

  it('runs normally when plan mode is off', async () => {
    const { events, harness } = await runHarness({ command: fixtureCommand('happy') })
    expect(harness.info.planMode).toBe(false)
    expect(harness.info.planModeMechanism).toBeNull()
    expect(textOf(events)).toContain('[mode build]')
  })

  it('fails the run when a plan-mode agent tries an edit tool call', async () => {
    const { events, harness } = await runHarness({
      command: fixtureCommand('edit'),
      planMode: true,
    })
    expect(harness.info.planModeBlocked).toBe(1)
    const errors = events.filter(
      (event): event is Extract<StreamEvent, { type: 'error' }> => event.type === 'error',
    )
    expect(errors.length).toBe(1)
    expect(errors[0]?.message).toContain('Plan mode is on')
    expect(errors[0]?.message).toContain('"edit"')
    // No assistant text was produced: the edit never ran.
    expect(textOf(events)).toBe('')
  })

  it('lets the same edit tool call run when plan mode is off', async () => {
    const { events, harness } = await runHarness({
      command: fixtureCommand('edit'),
      answer: 'allow_once',
    })
    expect(harness.info.planModeBlocked).toBe(0)
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(textOf(events)).toContain('[mode build]')
  })

  it('carries the tool-call id and raw input on permission requests', async () => {
    const { events } = await runHarness({ command: fixtureCommand('edit'), answer: 'allow_once' })
    const permission = events.find(
      (event): event is Extract<StreamEvent, { type: 'permission.request' }> =>
        event.type === 'permission.request',
    )
    expect(permission).toBeDefined()
    expect(permission?.tool).toBe('edit')
    expect(permission?.toolCallId).toBe('tool-1')
    expect(permission?.args).toEqual({ path: 'notes.txt', oldString: 'hello', newString: 'hello world' })
  })
})

/* ------------------------------------------------------------------ */
/* Git status device proxy                                             */
/* ------------------------------------------------------------------ */

describe('device git status proxy', () => {
  let db: Db
  let app: FastifyInstance
  let user: TestUser
  let device: Device
  let fake: Server
  let fakeBaseUrl: string
  let gitStatus: Record<string, unknown>
  let lastGitQuery: string

  beforeEach(async () => {
    gitStatus = {
      is_repo: true,
      branch: 'feature/cowork',
      upstream: 'origin/feature/cowork',
      ahead: 2,
      behind: 1,
      root: '/Users/alice/work',
      files: [
        { path: 'src/a.ts', status: 'modified', staged: false, unstaged: true, additions: 10, deletions: 2 },
        { path: 'new.txt', status: 'untracked', staged: false, unstaged: false, additions: 0, deletions: 0 },
      ],
    }
    lastGitQuery = ''
    fake = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      lastGitQuery = url.search
      if (url.pathname === '/git/status' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(gitStatus))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'not found' }))
    })
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', () => resolve()))
    fakeBaseUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`

    db = await createTestDb()
    app = await buildApp(db)
    user = await registerUser(app, 'alice@example.com', 'Alice')
    device = await addDevice(app, user, {
      name: 'remote',
      kind: 'open-terminal',
      baseUrl: fakeBaseUrl,
      token: 'fake-token',
    })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    await new Promise<void>((resolve) => fake.close(() => resolve()))
  })

  it('returns the device git status for the workspace', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/git?path=${encodeURIComponent('/Users/alice/work')}`,
      headers: { cookie: user.cookie },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as GitStatus
    expect(body.isRepo).toBe(true)
    expect(body.branch).toBe('feature/cowork')
    expect(body.ahead).toBe(2)
    expect(body.behind).toBe(1)
    expect(body.root).toBe('/Users/alice/work')
    expect(body.files).toHaveLength(2)
    expect(body.files[0]?.status).toBe('modified')
    expect(lastGitQuery).toContain('root=%2FUsers%2Falice%2Fwork')
  })

  it('reports a non-repo directory instead of erroring', async () => {
    gitStatus = { is_repo: false, branch: '', files: [] }
    const res = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/git`,
      headers: { cookie: user.cookie },
    })
    expect(res.statusCode).toBe(200)
    expect((res.json() as GitStatus).isRepo).toBe(false)
  })

  it('does not leak a foreign device through the git proxy', async () => {
    const other = await registerUser(app, 'bob@example.com', 'Bob')
    const res = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/git`,
      headers: { cookie: other.cookie },
    })
    expect(res.statusCode).toBe(404)
  })

  it('refuses git status for a local device', async () => {
    const local = await addDevice(app, user, { name: 'local', kind: 'local' })
    const res = await app.inject({
      method: 'GET',
      url: `/api/devices/${local.id}/git`,
      headers: { cookie: user.cookie },
    })
    expect(res.statusCode).toBe(400)
  })
})
