/**
 * Default working directory tests (K-f; docs/remote-execution.md,
 * "Per-conversation working directory").
 *
 * The consensus among local agent apps that are not project-centric
 * editors is a dedicated app-managed workspace folder (OpenClaw's
 * `~/.openclaw/workspace` is the documented archetype), so a
 * conversation created without an explicit cwd STORES the device's
 * workspace folder — `~/.morehelm/workspace` on the hub for a local
 * device (MOREHELM_WORKSPACE_DIR overrides), `<device
 * home>/.morehelm/workspace` on an open-terminal device, created on
 * demand — and runs, the checkpoint jail and the UI all root there
 * exactly as they do for an explicit cwd. Explicit cwds are untouched,
 * mock conversations get no folder, and pre-existing NULL-cwd rows
 * keep their legacy meaning (nothing is re-rooted retroactively).
 *
 * Run from `apps/server`:
 *   npx vitest run test/default-workspace.test.ts
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, Device, ScheduledTask, ScheduledTaskRun } from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerScheduledTaskRoutes } from '../src/routes/scheduled-tasks.js'
import { createRunRegistry } from '../src/runs.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  WORKSPACE_DIR_ENV,
  defaultLocalWorkspaceDir,
  deviceWorkspaceDir,
  ensureDeviceWorkspaceDir,
  ensureLocalWorkspaceDir,
  normalizeDevicePath,
} from '../src/default-workspace.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const TEST_INSTANCE_SECRET_KEY = '64'.repeat(32)
const MOCK_ENV = 'MOREHELM_ALLOW_MOCK_HARNESS'
const FAKE_TOKEN = 'fake-ot-token'
const FAKE_HOME = '/fake-home'

let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined
let savedMock: string | undefined
let savedAcpCommand: string | undefined
let savedWorkspaceDir: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  savedMock = process.env[MOCK_ENV]
  savedAcpCommand = process.env.ACP_COMMAND
  savedWorkspaceDir = process.env[WORKSPACE_DIR_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  process.env[MOCK_ENV] = '1'
  resetRateLimits()
})

afterEach(() => {
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  restore(INSTANCE_SECRET_KEY_ENV, savedInstanceSecretKey)
  restore(ALLOW_REGISTRATION_ENV, savedAllowRegistration)
  restore(MOCK_ENV, savedMock)
  restore('ACP_COMMAND', savedAcpCommand)
  restore(WORKSPACE_DIR_ENV, savedWorkspaceDir)
})

function quoteArg(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

describe('default workspace resolution', () => {
  it('defaults to ~/.morehelm/workspace and honours the env override', () => {
    expect(defaultLocalWorkspaceDir({})).toBe(join(homedir(), '.morehelm', 'workspace'))
    expect(defaultLocalWorkspaceDir({ [WORKSPACE_DIR_ENV]: '/tmp/somewhere' })).toBe('/tmp/somewhere')
    expect(defaultLocalWorkspaceDir({ [WORKSPACE_DIR_ENV]: '  ' })).toBe(
      join(homedir(), '.morehelm', 'workspace'),
    )
  })

  it('creates the local folder on demand and returns its realpath', async () => {
    const base = await mkdtemp(join(tmpdir(), 'morehelm-ws-unit-'))
    try {
      const target = join(base, 'nested', 'workspace')
      const resolved = await ensureLocalWorkspaceDir({ [WORKSPACE_DIR_ENV]: target })
      expect(resolved).toBe(await realpath(target))
      expect((await stat(resolved)).isDirectory()).toBe(true)
      // Idempotent.
      expect(await ensureLocalWorkspaceDir({ [WORKSPACE_DIR_ENV]: target })).toBe(resolved)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('joins the device workspace under the device home', () => {
    expect(deviceWorkspaceDir('/home/alice')).toBe('/home/alice/.morehelm/workspace')
    expect(deviceWorkspaceDir('/home/alice/')).toBe('/home/alice/.morehelm/workspace')
    expect(deviceWorkspaceDir('/')).toBe('/.morehelm/workspace')
  })

  it('uses backslashes for Windows drive and UNC device homes and normalizes mixed slashes', () => {
    expect(deviceWorkspaceDir('C:\\Users\\alice')).toBe('C:\\Users\\alice\\.morehelm\\workspace')
    expect(deviceWorkspaceDir('C:\\Users\\alice\\')).toBe('C:\\Users\\alice\\.morehelm\\workspace')
    expect(deviceWorkspaceDir('C:/Users/alice/')).toBe('C:\\Users\\alice\\.morehelm\\workspace')
    expect(deviceWorkspaceDir('C:\\')).toBe('C:\\.morehelm\\workspace')
    expect(deviceWorkspaceDir('\\\\fileserver\\users\\alice\\')).toBe(
      '\\\\fileserver\\users\\alice\\.morehelm\\workspace',
    )

    expect(normalizeDevicePath('C:\\Users\\alice/.morehelm/workspace')).toBe(
      'C:\\Users\\alice\\.morehelm\\workspace',
    )
    expect(normalizeDevicePath('C:/Users/alice//.morehelm/workspace/')).toBe(
      'C:\\Users\\alice\\.morehelm\\workspace',
    )
    expect(normalizeDevicePath('C:\\')).toBe('C:\\')
    expect(normalizeDevicePath('C:/')).toBe('C:\\')
    expect(normalizeDevicePath('\\\\fileserver\\share/alice/.morehelm/workspace/')).toBe(
      '\\\\fileserver\\share\\alice\\.morehelm\\workspace',
    )
    expect(normalizeDevicePath('/home/alice/.morehelm/workspace')).toBe(
      '/home/alice/.morehelm/workspace',
    )
  })
})

/* ------------------------------------------------------------------ */
/* App helpers                                                         */
/* ------------------------------------------------------------------ */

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

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  const runs = createRunRegistry()
  const chat = registerChatRoutes(app, db, { runs })
  registerScheduledTaskRoutes(app, db, { startRun: chat.startRun, runs })
  await app.ready()
  return app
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
  payload: Record<string, unknown>,
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

describe('default workspace on conversation creation', () => {
  let db: Db
  let tempDirs: string[] = []
  beforeEach(async () => {
    db = await createTestDb()
    tempDirs = []
  })
  afterEach(async () => {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
    await db.close()
  })

  async function tempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  it('stores the default workspace for a local opencode conversation and creates the folder', async () => {
    const workspace = await tempDir('morehelm-ws-create-')
    process.env[WORKSPACE_DIR_ENV] = workspace
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'ws@example.com', 'Ws')
      const device = await addDevice(app, user, { name: 'this mac', kind: 'local' })
      const conversation = await createConversation(app, user, {
        deviceId: device.id,
        harness: 'opencode',
      })
      expect(conversation.cwd).toBe(await realpath(workspace))
      expect((await stat(conversation.cwd!)).isDirectory()).toBe(true)
    } finally {
      await app.close()
    }
  })

  it('leaves an explicit cwd untouched and gives mock conversations no folder', async () => {
    const workspace = await tempDir('morehelm-ws-explicit-')
    process.env[WORKSPACE_DIR_ENV] = workspace
    const explicit = await tempDir('morehelm-ws-chosen-')
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'ws2@example.com', 'Ws2')
      const device = await addDevice(app, user, { name: 'this mac', kind: 'local' })
      const withCwd = await createConversation(app, user, {
        deviceId: device.id,
        harness: 'opencode',
        cwd: explicit,
      })
      expect(withCwd.cwd).toBe(await realpath(explicit))
      const mock = await createConversation(app, user, { deviceId: device.id, harness: 'mock' })
      expect(mock.cwd).toBeUndefined()
    } finally {
      await app.close()
    }
  })

  it('clearing a cwd on update returns the conversation to the default workspace', async () => {
    const workspace = await tempDir('morehelm-ws-clear-')
    process.env[WORKSPACE_DIR_ENV] = workspace
    const explicit = await tempDir('morehelm-ws-chosen2-')
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'ws3@example.com', 'Ws3')
      const device = await addDevice(app, user, { name: 'this mac', kind: 'local' })
      const conversation = await createConversation(app, user, {
        deviceId: device.id,
        harness: 'opencode',
        cwd: explicit,
      })
      const cleared = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: user.cookie },
        payload: { cwd: null },
      })
      expect(cleared.statusCode).toBe(200)
      expect((cleared.json() as Conversation).cwd).toBe(await realpath(workspace))
    } finally {
      await app.close()
    }
  })

  it('applies the default to conversations a scheduled task creates when it fires', async () => {
    const workspace = await tempDir('morehelm-ws-task-')
    process.env[WORKSPACE_DIR_ENV] = workspace
    process.env.ACP_COMMAND = `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)}`
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'ws4@example.com', 'Ws4')
      const device = await addDevice(app, user, { name: 'this mac', kind: 'local' })
      const created = await app.inject({
        method: 'POST',
        url: '/api/scheduled-tasks',
        headers: { cookie: user.cookie },
        payload: {
          name: 'default cwd task',
          prompt: 'do the thing',
          deviceId: device.id,
          harness: 'opencode',
          cron: '0 9 * * *',
          timezone: 'UTC',
        },
      })
      expect(created.statusCode).toBe(200)
      const task = created.json() as ScheduledTask
      expect(task.cwd ?? null).toBeNull()

      const fired = await app.inject({
        method: 'POST',
        url: `/api/scheduled-tasks/${task.id}/run-now`,
        headers: { cookie: user.cookie },
      })
      expect(fired.statusCode).toBe(200)
      const run = fired.json() as ScheduledTaskRun
      expect(run.conversationId).toBeTruthy()
      const row = await db.get<{ cwd: string | null }>(
        'SELECT cwd FROM conversations WHERE id = $1',
        [run.conversationId],
      )
      expect(row!.cwd).toBe(await realpath(workspace))
    } finally {
      await app.close()
    }
  })

  it('keeps a pre-existing NULL-cwd conversation working (legacy rows are not re-rooted)', async () => {
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'ws5@example.com', 'Ws5')
      const device = await addDevice(app, user, { name: 'this mac', kind: 'local' })
      // A row exactly as a pre-K-f hub wrote it: cwd NULL.
      const id = newId()
      const now = nowIso()
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, model, cwd, plan_mode, project_id, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'mock', NULL, NULL, 0, NULL, 'legacy', $5, $5)`,
        [id, user.orgId, user.id, device.id, now],
      )
      const res = await app.inject({
        method: 'GET',
        url: `/api/conversations/${id}`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      expect((res.json() as Conversation).cwd).toBeUndefined()
      // And it still accepts prompts through the mock harness (202 =
      // the prompt route's accepted answer).
      const prompt = await app.inject({
        method: 'POST',
        url: `/api/conversations/${id}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'still here?' },
      })
      expect(prompt.statusCode).toBe(202)
    } finally {
      await app.close()
    }
  })
})

/* ------------------------------------------------------------------ */
/* Open-terminal device default, against a stateful fake               */
/* ------------------------------------------------------------------ */

interface FakeOt {
  baseUrl: string
  files: Map<string, string>
  directories: Set<string>
  close(): Promise<void>
}

async function startFakeOt(homeDir = FAKE_HOME): Promise<FakeOt> {
  const files = new Map<string, string>()
  const directories = new Set<string>([homeDir])
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { detail: 'fake failure' })
    })
  })
  function parentDirs(path: string): string[] {
    const isWin = /^[A-Za-z]:[\\/]/.test(path)
    const sep = isWin ? '\\' : '/'
    const parts = path.split(/[\\/]/).filter((part) => part.length > 0)
    const out: string[] = []
    let current = ''
    for (const part of parts.slice(0, -1)) {
      if (isWin && current === '') {
        current = part
      } else {
        current += `${sep}${part}`
      }
      out.push(current)
    }
    return out
  }
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
      sendJson(res, 401, { detail: 'Invalid API key' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/list') {
      const directory = url.searchParams.get('directory') ?? '.'
      const resolved = directory === '.' ? homeDir : directory
      if (!directories.has(resolved)) {
        sendJson(res, 404, { detail: 'Not Found' })
        return
      }
      sendJson(res, 200, { dir: resolved, writable: true, entries: [] })
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/read') {
      const target = url.searchParams.get('path') ?? ''
      const content = files.get(target)
      if (content === undefined) {
        sendJson(res, 404, { detail: 'Not Found' })
        return
      }
      sendJson(res, 200, { path: target, content })
      return
    }
    if (req.method === 'POST' && url.pathname === '/files/write') {
      const body = await readJsonBody(req)
      const target = typeof body.path === 'string' ? body.path : ''
      const content = typeof body.content === 'string' ? body.content : ''
      // Like the real file API's config writes: parent folders appear.
      for (const dir of parentDirs(target)) directories.add(dir)
      files.set(target, content)
      sendJson(res, 200, { path: target, size: content.length, created: true })
      return
    }
    if (req.method === 'GET' && url.pathname === '/agents') {
      sendJson(res, 200, {
        protocol_version: 1,
        agents: [
          {
            id: 'opencode',
            name: 'OpenCode',
            models: [{ id: 'anthropic/claude-test', name: 'Anthropic / Claude Test' }],
            available: true,
          },
        ],
      })
      return
    }
    sendJson(res, 404, { detail: 'Not Found' })
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    files,
    directories,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

describe('default workspace on an open-terminal device', () => {
  let db: Db
  let fake: FakeOt
  beforeEach(async () => {
    db = await createTestDb()
    fake = await startFakeOt()
  })
  afterEach(async () => {
    await fake.close()
    await db.close()
  })

  it('creates and stores <home>/.morehelm/workspace for a new conversation', async () => {
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'ws6@example.com', 'Ws6')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const conversation = await createConversation(app, user, {
        deviceId: device.id,
        harness: 'opencode',
      })
      expect(conversation.cwd).toBe(`${FAKE_HOME}/.morehelm/workspace`)
      // The folder was seeded through the file API (marker file), and
      // the directory now verifiably exists on the device.
      expect(fake.files.has(`${FAKE_HOME}/.morehelm/workspace/.morehelm-workspace`)).toBe(true)
      expect(fake.directories.has(`${FAKE_HOME}/.morehelm/workspace`)).toBe(true)

      // A second conversation reuses the folder without reseeding.
      const writesBefore = fake.files.size
      const second = await createConversation(app, user, {
        deviceId: device.id,
        harness: 'opencode',
      })
      expect(second.cwd).toBe(`${FAKE_HOME}/.morehelm/workspace`)
      expect(fake.files.size).toBe(writesBefore)
    } finally {
      await app.close()
    }
  })

  it('uses pure Windows backslashes when seeding the workspace on a Windows Open Terminal device', async () => {
    const winFake = await startFakeOt('C:\\Users\\alice')
    try {
      const resolved = await ensureDeviceWorkspaceDir({
        baseUrl: winFake.baseUrl,
        token: FAKE_TOKEN,
      })
      expect(resolved).toBe('C:\\Users\\alice\\.morehelm\\workspace')
      expect(
        winFake.files.has('C:\\Users\\alice\\.morehelm\\workspace\\.morehelm-workspace'),
      ).toBe(true)
    } finally {
      await winFake.close()
    }
  })

  it('ensureDeviceWorkspaceDir returns null when the device cannot create the folder', async () => {
    // Point the config at a dead port: every file call fails, and the
    // helper must report null (caller falls back to the legacy NULL
    // cwd) rather than throwing.
    expect(
      await ensureDeviceWorkspaceDir({ baseUrl: 'http://127.0.0.1:1', token: FAKE_TOKEN }),
    ).toBeNull()
  })

  it('creates the folder tree under a fresh home via mkdir semantics of the local helper', async () => {
    const base = await mkdtemp(join(tmpdir(), 'morehelm-ws-nested-'))
    try {
      await mkdir(join(base, 'a'), { recursive: true })
      const resolved = await ensureLocalWorkspaceDir({
        [WORKSPACE_DIR_ENV]: join(base, 'a', 'b', 'workspace'),
      })
      expect((await stat(resolved)).isDirectory()).toBe(true)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})
