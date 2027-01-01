/**
 * Local working directory tests (docs/remote-execution.md,
 * "Per-conversation working directory"; docs/checkpoints.md).
 *
 * A conversation on a `local` device may carry a cwd — an existing
 * directory on the hub's own filesystem, verified and canonicalised at
 * write time — and every part of the run machinery must root there
 * TOGETHER: the ACP session the hub spawns, the checkpoint capture
 * (run-start snapshot + tracker) and the rewind. Moving only some of
 * them fails silently — captured entries degrade to "uncheckpointed"
 * and rewinds report files not-restored with no error — so the
 * integration tests assert on files under the CHOSEN directory (a temp
 * dir outside the hub's own working directory), never merely on a
 * checkpoint existing.
 *
 * Run from `apps/server`:
 *   npx vitest run test/local-cwd.test.ts
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type {
  ChatMessage,
  Conversation,
  ConversationCheckpoint,
  Device,
  RewindResult,
  ScheduledTask,
  ScheduledTaskRun,
  StreamEvent,
} from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { insertMessage, registerConversationRoutes } from '../src/routes/conversations.js'
import { registerAttachmentRoutes } from '../src/routes/attachments.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerCheckpointRoutes } from '../src/routes/checkpoints.js'
import { registerScheduledTaskRoutes } from '../src/routes/scheduled-tasks.js'
import { createRunRegistry, type RunRegistry } from '../src/runs.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'
import {
  CheckpointTracker,
  buildCheckpointAccess,
  buildCheckpointSnapshot,
  createCheckpointRow,
  saveCheckpointEntries,
} from '../src/checkpoints.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const TEST_INSTANCE_SECRET_KEY = '61'.repeat(32)

let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
})

afterEach(() => {
  if (savedInstanceSecretKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedInstanceSecretKey
  if (savedAllowRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = savedAllowRegistration
})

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

interface SseClient {
  events: StreamEvent[]
  done: Promise<void>
  close: () => void
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function buildApp(db: Db): Promise<{ app: FastifyInstance; runs: RunRegistry }> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  const runs = createRunRegistry()
  registerAttachmentRoutes(app, db)
  const chat = registerChatRoutes(app, db, { runs })
  registerCheckpointRoutes(app, db, { runs })
  registerScheduledTaskRoutes(app, db, { startRun: chat.startRun, runs })
  await app.ready()
  return { app, runs }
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

async function addLocalDevice(app: FastifyInstance, user: TestUser): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name: 'this mac', kind: 'local' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createConversationRaw(
  app: FastifyInstance,
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Conversation & { error?: string } }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload,
  })
  return { status: res.statusCode, body: res.json() as Conversation & { error?: string } }
}

async function createConversation(
  app: FastifyInstance,
  user: TestUser,
  deviceId: string,
  payload: Record<string, unknown> = {},
): Promise<Conversation> {
  const { status, body } = await createConversationRaw(app, user, {
    deviceId,
    harness: 'mock',
    ...payload,
  })
  expect(status).toBe(200)
  return body
}

async function patchConversation(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Conversation & { error?: string } }> {
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/conversations/${conversationId}`,
    headers: { cookie: user.cookie },
    payload,
  })
  return { status: res.statusCode, body: res.json() as Conversation & { error?: string } }
}

async function listConversations(app: FastifyInstance, user: TestUser): Promise<Conversation[]> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation[]
}

async function getMessages(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<ChatMessage[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/messages`,
    headers: { cookie: user.cookie },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as ChatMessage[]
}

async function getCheckpoints(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<{ status: number; body: ConversationCheckpoint[] }> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/checkpoints`,
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as ConversationCheckpoint[] }
}

async function postRewind(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  checkpointId: string,
): Promise<{ status: number; body: RewindResult }> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/checkpoints/${checkpointId}/rewind`,
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as RewindResult }
}

/** Open the SSE events stream and parse `data:` frames as they arrive. */
async function openEvents(
  baseUrl: string,
  user: TestUser,
  conversationId: string,
): Promise<SseClient> {
  const controller = new AbortController()
  const response = await fetch(`${baseUrl}/api/conversations/${conversationId}/events`, {
    headers: { cookie: user.cookie, accept: 'text/event-stream' },
    signal: controller.signal,
  })
  expect(response.status).toBe(200)
  const body = response.body
  expect(body).not.toBeNull()
  const reader = body!.getReader()
  const decoder = new TextDecoder()
  const client: SseClient = {
    events: [],
    done: Promise.resolve(),
    close: () => controller.abort(),
  }
  let buffer = ''
  client.done = (async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue
          client.events.push(JSON.parse(line.slice('data:'.length).trim()) as StreamEvent)
        }
      }
    }
  })()
  return client
}

/** Poll until `get` returns a value (async delivery is not synchronous). */
async function waitFor<T>(
  get: () => T | undefined | null | Promise<T | undefined | null>,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await get()
    if (value !== undefined && value !== null) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function quoteArg(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

describe('local conversation working directory (routes)', () => {
  let db: Db
  let tempDirs: string[]

  beforeEach(async () => {
    db = await createTestDb()
    tempDirs = []
  })

  afterEach(async () => {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
    await db.close()
  })

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'morehelm-local-cwd-'))
    tempDirs.push(dir)
    return dir
  }

  it('accepts a cwd on create and stores the canonical path', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const dir = await makeTempDir()

      const created = await createConversation(app, user, device.id, { cwd: dir })
      // The stored value is the hub-resolved real path (on macOS the
      // temp dir lives behind the /var -> /private/var symlink).
      expect(created.cwd).toBe(await realpath(dir))

      // A path through a symlink to the same directory canonicalises
      // to the directory itself: the stored value is the real
      // directory, not the spelling the client sent.
      const linkParent = await makeTempDir()
      const link = join(linkParent, 'link-to-workspace')
      await symlink(dir, link, 'dir')
      const viaLink = await createConversation(app, user, device.id, { cwd: link })
      expect(viaLink.cwd).toBe(await realpath(dir))
    } finally {
      await app.close()
    }
  })

  it('sets, changes and clears a cwd on update', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const dirA = await makeTempDir()
      const dirB = await makeTempDir()

      const created = await createConversation(app, user, device.id)
      // The API omits cwd from the JSON when it is null.
      expect(created.cwd ?? null).toBeNull()

      const set = await patchConversation(app, user, created.id, { cwd: dirA })
      expect(set.status).toBe(200)
      expect(set.body.cwd).toBe(await realpath(dirA))

      const changed = await patchConversation(app, user, created.id, { cwd: dirB })
      expect(changed.status).toBe(200)
      expect(changed.body.cwd).toBe(await realpath(dirB))

      const cleared = await patchConversation(app, user, created.id, { cwd: null })
      expect(cleared.status).toBe(200)
      expect(cleared.body.cwd ?? null).toBeNull()

      const listed = await listConversations(app, user)
      expect(listed.find((c) => c.id === created.id)?.cwd ?? null).toBeNull()
    } finally {
      await app.close()
    }
  })

  it('rejects a cwd that does not exist, on create and on update', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const missing = join(tmpdir(), 'morehelm-local-cwd-definitely-missing')

      const created = await createConversationRaw(app, user, {
        deviceId: device.id,
        harness: 'mock',
        cwd: missing,
      })
      expect(created.status).toBe(400)
      expect(created.body.error).toContain('does not exist')
      // The rejected create stored nothing.
      expect(await listConversations(app, user)).toHaveLength(0)

      const conversation = await createConversation(app, user, device.id)
      const patched = await patchConversation(app, user, conversation.id, { cwd: missing })
      expect(patched.status).toBe(400)
      expect(patched.body.error).toContain('does not exist')
      const listed = await listConversations(app, user)
      expect(listed.find((c) => c.id === conversation.id)?.cwd ?? null).toBeNull()
    } finally {
      await app.close()
    }
  })

  it('rejects a cwd that is a file, not a directory', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const dir = await makeTempDir()
      const file = join(dir, 'a-file.txt')
      await writeFile(file, 'not a directory')

      const created = await createConversationRaw(app, user, {
        deviceId: device.id,
        harness: 'mock',
        cwd: file,
      })
      expect(created.status).toBe(400)
      expect(created.body.error).toContain('not a directory')

      const conversation = await createConversation(app, user, device.id)
      const patched = await patchConversation(app, user, conversation.id, { cwd: file })
      expect(patched.status).toBe(400)
      expect(patched.body.error).toContain('not a directory')
    } finally {
      await app.close()
    }
  })

  it('rejects a relative cwd (shape parity with open-terminal devices)', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)

      const created = await createConversationRaw(app, user, {
        deviceId: device.id,
        harness: 'mock',
        cwd: 'relative/dir',
      })
      expect(created.status).toBe(400)
      expect(created.body.error).toContain('absolute path')
    } finally {
      await app.close()
    }
  })

  it('names the hub (not "the device") in the local cwd verification errors', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const missing = join(tmpdir(), 'morehelm-local-cwd-definitely-missing')

      const created = await createConversationRaw(app, user, {
        deviceId: device.id,
        harness: 'mock',
        cwd: missing,
      })
      expect(created.status).toBe(400)
      // A local device's directory lives on the hub's own filesystem;
      // the error must say so (the open-terminal wording does not apply).
      expect(created.body.error).toContain('does not exist on the hub')
    } finally {
      await app.close()
    }
  })
})

describe('local run working directory (ACP session wiring)', () => {
  let db: Db
  let tempDirs: string[]
  let savedAcpCommand: string | undefined

  beforeAll(() => {
    savedAcpCommand = process.env.ACP_COMMAND
    process.env.ACP_COMMAND = `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)}`
  })

  afterAll(() => {
    if (savedAcpCommand === undefined) delete process.env.ACP_COMMAND
    else process.env.ACP_COMMAND = savedAcpCommand
  })

  beforeEach(async () => {
    db = await createTestDb()
    tempDirs = []
  })

  afterEach(async () => {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
    await db.close()
  })

  /**
   * Drive one full fixture run over the real HTTP/SSE surface and
   * return the assistant's reply. The fake ACP agent echoes the cwd
   * its session was created with (`[cwd …]`), which is exactly the
   * value `startRun` handed the session spawn.
   */
  async function runFixturePrompt(
    app: FastifyInstance,
    baseUrl: string,
    user: TestUser,
    conversationId: string,
  ): Promise<string> {
    const events = await openEvents(baseUrl, user, conversationId)
    try {
      const posted = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'please read the file' },
      })
      expect(posted.statusCode).toBe(202)
      const request = await waitFor(() =>
        events.events.find(
          (event): event is Extract<StreamEvent, { type: 'permission.request' }> =>
            event.type === 'permission.request',
        ),
      )
      const answered = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/permissions/${request.id}`,
        headers: { cookie: user.cookie },
        payload: { optionId: 'allow_once' },
      })
      expect(answered.statusCode).toBe(200)
      await waitFor(() => events.events.find((event) => event.type === 'done'))
    } finally {
      events.close()
      await events.done.catch(() => undefined)
    }
    const messages = await getMessages(app, user, conversationId)
    const assistant = messages.find((message) => message.role === 'assistant')
    expect(assistant).toBeDefined()
    return assistant?.content ?? ''
  }

  it('fails a run honestly when the stored cwd was deleted after the conversation was written', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const dir = await mkdtemp(join(tmpdir(), 'morehelm-local-cwd-gone-'))
      tempDirs.push(dir)
      const conversation = await createConversation(app, user, device.id, {
        harness: 'opencode',
        cwd: dir,
      })
      const stored = conversation.cwd!
      await rm(dir, { recursive: true, force: true })

      const res = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'hello' },
      })
      // Not the raw spawn ENOENT (which names the node binary and reads
      // as a broken install): a 400 naming the missing working directory,
      // raised before anything is reserved or stored.
      expect(res.statusCode).toBe(400)
      const body = res.json() as { error?: string }
      expect(body.error).toContain('working directory no longer exists')
      expect(body.error).toContain(stored)
      expect(await getMessages(app, user, conversation.id)).toHaveLength(0)
    } finally {
      await app.close()
    }
  })

  it('starts the ACP session in the conversation working directory', async () => {
    const { app } = await buildApp(db)
    try {
      await app.listen({ port: 0, host: '127.0.0.1' })
      const address = app.server.address()
      if (address === null || typeof address === 'string') throw new Error('no address')
      const baseUrl = `http://127.0.0.1:${address.port}`

      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const dir = await mkdtemp(join(tmpdir(), 'morehelm-local-cwd-run-'))
      tempDirs.push(dir)

      const conversation = await createConversation(app, user, device.id, {
        harness: 'opencode',
        cwd: dir,
      })
      const reply = await runFixturePrompt(app, baseUrl, user, conversation.id)
      expect(reply).toContain(`[cwd ${await realpath(dir)}]`)
    } finally {
      await app.close()
    }
  }, 20_000)

  it('saves an attached file the hub cannot read in the chat folder and tells the agent where', async () => {
    const savedCommand = process.env.ACP_COMMAND
    process.env.ACP_COMMAND = `${savedCommand} --scenario=echo`
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const dir = await mkdtemp(join(tmpdir(), 'morehelm-local-cwd-file-'))
      tempDirs.push(dir)
      const conversation = await createConversation(app, user, device.id, { harness: 'opencode', cwd: dir })
      const post = (path: string, payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: `/api/conversations/${conversation.id}/${path}`,
          headers: { cookie: user.cookie },
          payload,
        })
      const model = Buffer.from([0, 1, 2, 255])
      const uploaded = await post('attachments', {
        filename: 'bracket.stl',
        mimeType: '',
        dataBase64: model.toString('base64'),
      })
      expect(uploaded.statusCode).toBe(200)
      const id = (uploaded.json() as { attachment: { id: string } }).attachment.id
      expect((await post('prompt', { text: 'check this part', attachmentIds: [id] })).statusCode).toBe(202)

      const saved = join(await realpath(dir), '.morehelm-files', id, 'bracket.stl')
      const reply = await waitFor(async () =>
        (await getMessages(app, user, conversation.id)).find((message) => message.role === 'assistant' && message.content),
      )
      expect(reply.content).toContain(saved)
      expect(await readFile(saved)).toEqual(model)
    } finally {
      process.env.ACP_COMMAND = savedCommand
      await app.close()
    }
  }, 20_000)

  it('runs a local conversation with no cwd in the default workspace folder', async () => {
    // K-f (docs/remote-execution.md): a conversation created without a
    // cwd stores the default workspace folder — MOREHELM_WORKSPACE_DIR
    // points it at a temp dir here — and the run roots there, exactly
    // like an explicit cwd. Before K-f this test pinned the hub's own
    // working directory; that is now only the legacy meaning of a NULL
    // cwd on conversations created before the default existed.
    const workspace = await mkdtemp(join(tmpdir(), 'morehelm-default-workspace-'))
    tempDirs.push(workspace)
    const savedOverride = process.env.MOREHELM_WORKSPACE_DIR
    process.env.MOREHELM_WORKSPACE_DIR = workspace
    const { app } = await buildApp(db)
    try {
      await app.listen({ port: 0, host: '127.0.0.1' })
      const address = app.server.address()
      if (address === null || typeof address === 'string') throw new Error('no address')
      const baseUrl = `http://127.0.0.1:${address.port}`

      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const conversation = await createConversation(app, user, device.id, {
        harness: 'opencode',
      })
      expect(conversation.cwd).toBe(await realpath(workspace))
      const reply = await runFixturePrompt(app, baseUrl, user, conversation.id)
      expect(reply).toContain(`[cwd ${await realpath(workspace)}]`)
    } finally {
      await app.close()
      if (savedOverride === undefined) delete process.env.MOREHELM_WORKSPACE_DIR
      else process.env.MOREHELM_WORKSPACE_DIR = savedOverride
    }
  }, 20_000)
})

describe('checkpoint capture and rewind root at the chosen cwd', () => {
  let db: Db
  let tempDirs: string[]

  beforeEach(async () => {
    db = await createTestDb()
    tempDirs = []
  })

  afterEach(async () => {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
    await db.close()
  })

  it('captures pre-images under the chosen directory and rewind restores them there', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)

      // The chosen workspace: a temp directory OUTSIDE the hub's own
      // working directory. If any of the four moving parts (create,
      // run cwd, capture access, rewind access) still roots at the
      // hub's cwd, the assertions below fail: the root is wrong, the
      // captures degrade to uncheckpointed, or the rewind reports the
      // files not-restored.
      const chosen = await mkdtemp(join(tmpdir(), 'morehelm-local-cwd-checkpoint-'))
      tempDirs.push(chosen)
      const root = await realpath(chosen)
      expect(root).not.toBe(process.cwd())
      await writeFile(join(chosen, 'hello.txt'), 'alpha version one')
      await writeFile(join(chosen, 'gone.txt'), 'keep me')

      const conversation = await createConversation(app, user, device.id, { cwd: chosen })
      expect(conversation.cwd).toBe(root)

      // The access both capture and rewind build for this
      // conversation — rooted at the conversation's cwd, not the hub's.
      const access = await buildCheckpointAccess(db, user.orgId, device.id, user.id, conversation.cwd)
      expect(access).not.toBeNull()
      expect(access?.root).toBe(root)

      // The jail demonstrably moved: the hub's own working directory
      // is now OUTSIDE it. (package.json exists in the server package
      // the tests run from; it must be unreadable through the access,
      // and a write there must be refused.)
      const outsideRead = await access?.read(join(process.cwd(), 'package.json'))
      expect(outsideRead?.status).toBe('unreadable')
      await expect(access?.write(join(process.cwd(), 'escape.txt'), 'x')).rejects.toThrow(
        'outside the conversation working directory',
      )

      // Mirror the chat wiring: run-start snapshot first, then the
      // tracker observes the run's tool calls against the workspace
      // (the tracker root expression prefers the conversation's cwd,
      // exactly as routes/chat.ts computes it).
      const trackerCwd = conversation.cwd ?? access?.root ?? null
      expect(trackerCwd).toBe(root)
      const snapshot = access ? await buildCheckpointSnapshot(access, root) : null
      const tracker = new CheckpointTracker(access, trackerCwd, undefined, Promise.resolve(snapshot))
      await tracker.observe('edit', {
        // The canonical spelling: a session rooted at the stored cwd
        // reports paths under it, not under a symlink that led there.
        path: join(root, 'hello.txt'),
        oldString: 'alpha version one',
        newString: 'alpha version two',
      })
      await tracker.observe('write', { path: 'created.txt', content: 'made by the run' })
      await tracker.observe('patch', { patchText: '*** Delete File: gone.txt' })

      // The run applies its changes — in the chosen directory.
      await writeFile(join(chosen, 'hello.txt'), 'alpha version two')
      await writeFile(join(chosen, 'created.txt'), 'made by the run')
      await rm(join(chosen, 'gone.txt'))

      const prompt = await insertMessage(db, {
        conversationId: conversation.id,
        role: 'user',
        content: 'run one',
      })
      const checkpointId = await createCheckpointRow(db, {
        orgId: user.orgId,
        conversationId: conversation.id,
        deviceId: device.id,
        userMessageId: prompt.id,
        cwd: root,
        createdAt: new Date().toISOString(),
      })
      await saveCheckpointEntries(db, checkpointId, tracker.finalEntries())
      await insertMessage(db, {
        conversationId: conversation.id,
        role: 'assistant',
        content: 'done',
      })

      const { status, body } = await getCheckpoints(app, user, conversation.id)
      expect(status).toBe(200)
      expect(body).toHaveLength(1)
      // Nothing degraded to uncheckpointed: every entry captured a
      // real pre-image from under the chosen directory.
      expect(body[0]?.summary).toEqual({ modified: 1, created: 1, deleted: 1, uncheckpointed: 0 })
      expect(body[0]?.files.map((f) => [f.path, f.kind, f.captured])).toEqual([
        [join(root, 'hello.txt'), 'modified', true],
        [join(root, 'created.txt'), 'created', true],
        [join(root, 'gone.txt'), 'deleted', true],
      ])

      const rewind = await postRewind(app, user, conversation.id, checkpointId)
      expect(rewind.status).toBe(200)
      expect(rewind.body.notRestored).toEqual([])
      expect(rewind.body.restored.sort()).toEqual(
        [join(root, 'gone.txt'), join(root, 'hello.txt')].sort(),
      )
      expect(rewind.body.deleted).toEqual([join(root, 'created.txt')])
      expect(rewind.body.messagesRewound).toBe(1)

      // The files on disk in the chosen directory are back to their
      // pre-run state.
      expect(await readFile(join(chosen, 'hello.txt'), 'utf8')).toBe('alpha version one')
      expect(await readFile(join(chosen, 'gone.txt'), 'utf8')).toBe('keep me')
      await expect(readFile(join(chosen, 'created.txt'), 'utf8')).rejects.toThrow()
    } finally {
      await app.close()
    }
  })
})

describe('rewind roots at the checkpoint capture-time cwd', () => {
  let db: Db
  let tempDirs: string[]

  beforeEach(async () => {
    db = await createTestDb()
    tempDirs = []
  })

  afterEach(async () => {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
    await db.close()
  })

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'morehelm-rewind-root-'))
    tempDirs.push(dir)
    return dir
  }

  /**
   * Capture one checkpoint under `dir`, exactly as the chat wiring
   * does (snapshot, tracker observations, the run's edits applied,
   * the row stored with the capture-time cwd), and return the ids a
   * rewind needs.
   */
  async function captureRun(
    app: FastifyInstance,
    user: TestUser,
    device: Device,
    dir: string,
  ): Promise<{ conversation: Conversation; checkpointId: string; root: string }> {
    const root = await realpath(dir)
    await writeFile(join(dir, 'hello.txt'), 'alpha version one')
    await writeFile(join(dir, 'gone.txt'), 'keep me')

    const conversation = await createConversation(app, user, device.id, { cwd: dir })
    expect(conversation.cwd).toBe(root)

    const access = await buildCheckpointAccess(db, user.orgId, device.id, user.id, conversation.cwd)
    expect(access?.root).toBe(root)
    const snapshot = access ? await buildCheckpointSnapshot(access, root) : null
    const tracker = new CheckpointTracker(access, root, undefined, Promise.resolve(snapshot))
    await tracker.observe('edit', {
      path: join(root, 'hello.txt'),
      oldString: 'alpha version one',
      newString: 'alpha version two',
    })
    await tracker.observe('write', { path: 'created.txt', content: 'made by the run' })
    await tracker.observe('patch', { patchText: '*** Delete File: gone.txt' })

    await writeFile(join(dir, 'hello.txt'), 'alpha version two')
    await writeFile(join(dir, 'created.txt'), 'made by the run')
    await rm(join(dir, 'gone.txt'))

    const prompt = await insertMessage(db, {
      conversationId: conversation.id,
      role: 'user',
      content: 'run one',
    })
    const checkpointId = await createCheckpointRow(db, {
      orgId: user.orgId,
      conversationId: conversation.id,
      deviceId: device.id,
      userMessageId: prompt.id,
      cwd: root,
      createdAt: new Date().toISOString(),
    })
    await saveCheckpointEntries(db, checkpointId, tracker.finalEntries())
    await insertMessage(db, { conversationId: conversation.id, role: 'assistant', content: 'done' })
    return { conversation, checkpointId, root }
  }

  function expectRestored(rewind: { status: number; body: RewindResult }, root: string): void {
    expect(rewind.status).toBe(200)
    expect(rewind.body.notRestored).toEqual([])
    expect(rewind.body.restored.sort()).toEqual(
      [join(root, 'gone.txt'), join(root, 'hello.txt')].sort(),
    )
    expect(rewind.body.deleted).toEqual([join(root, 'created.txt')])
    expect(rewind.body.messagesRewound).toBe(1)
  }

  async function expectTreeRestored(dir: string): Promise<void> {
    expect(await readFile(join(dir, 'hello.txt'), 'utf8')).toBe('alpha version one')
    expect(await readFile(join(dir, 'gone.txt'), 'utf8')).toBe('keep me')
    await expect(readFile(join(dir, 'created.txt'), 'utf8')).rejects.toThrow()
  }

  it('restores the capture-time tree after the conversation cwd is changed', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const dirA = await makeTempDir()
      const dirB = await makeTempDir()
      const { conversation, checkpointId, root } = await captureRun(app, user, device, dirA)

      // The conversation's working directory moves AFTER the run.
      const patched = await patchConversation(app, user, conversation.id, { cwd: dirB })
      expect(patched.status).toBe(200)
      expect(patched.body.cwd).toBe(await realpath(dirB))

      // On the pre-fix code the rewind jailed itself to dir B: every
      // file reported notRestored (the jail refused the stored
      // absolute paths under A), the tree under A kept its post-run
      // state — and messagesRewound still claimed 1.
      const rewind = await postRewind(app, user, conversation.id, checkpointId)
      expectRestored(rewind, root)
      await expectTreeRestored(dirA)
      // Nothing leaked into the new working directory either.
      expect(await readdir(dirB)).toEqual([])
    } finally {
      await app.close()
    }
  })

  it('restores the capture-time tree after the conversation cwd is cleared', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const dirA = await makeTempDir()
      const { conversation, checkpointId, root } = await captureRun(app, user, device, dirA)

      const cleared = await patchConversation(app, user, conversation.id, { cwd: null })
      expect(cleared.status).toBe(200)
      expect(cleared.body.cwd ?? null).toBeNull()

      // On the pre-fix code the jail fell back to the hub's cwd and
      // the temp tree — outside it — restored nothing.
      const rewind = await postRewind(app, user, conversation.id, checkpointId)
      expectRestored(rewind, root)
      await expectTreeRestored(dirA)
    } finally {
      await app.close()
    }
  })
})

describe('rewind spans a working-directory change', () => {
  let db: Db
  let tempDirs: string[]

  beforeEach(async () => {
    db = await createTestDb()
    tempDirs = []
  })

  afterEach(async () => {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
    await db.close()
  })

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  /**
   * Capture one run's checkpoint on an EXISTING conversation,
   * mirroring the chat wiring: the access is built with the cwd the
   * conversation carries at run time, the tracker observes the run's
   * edits (hello.txt modified, created.txt created, gone.txt
   * deleted — the caller seeds hello.txt with `${label} version one`
   * and gone.txt with `keep me ${label}`), the edits are applied, and
   * the row is stored with that same cwd. `storedCwd` is what the
   * checkpoint row records: the run's root for a chosen-cwd run, null
   * for a hub-cwd run (whose `dir` is a scratch directory under the
   * hub's own working directory). No snapshot is passed: observations
   * precede the edits here, so the tracker's live reads are the true
   * pre-images.
   */
  async function captureRunOn(
    user: TestUser,
    device: Device,
    conversation: Conversation,
    dir: string,
    storedCwd: string | null,
    label: string,
  ): Promise<string> {
    const access = await buildCheckpointAccess(db, user.orgId, device.id, user.id, storedCwd)
    const trackerCwd = storedCwd ?? access?.root ?? null
    const tracker = new CheckpointTracker(access, trackerCwd, undefined, Promise.resolve(null))
    await tracker.observe('edit', {
      path: join(dir, 'hello.txt'),
      oldString: `${label} version one`,
      newString: `${label} version two`,
    })
    await tracker.observe('write', {
      path: join(dir, 'created.txt'),
      content: `made by the ${label} run`,
    })
    await tracker.observe('patch', { patchText: `*** Delete File: ${join(dir, 'gone.txt')}` })

    await writeFile(join(dir, 'hello.txt'), `${label} version two`)
    await writeFile(join(dir, 'created.txt'), `made by the ${label} run`)
    await rm(join(dir, 'gone.txt'))

    const prompt = await insertMessage(db, {
      conversationId: conversation.id,
      role: 'user',
      content: `${label} run`,
    })
    const checkpointId = await createCheckpointRow(db, {
      orgId: user.orgId,
      conversationId: conversation.id,
      deviceId: device.id,
      userMessageId: prompt.id,
      cwd: storedCwd,
      createdAt: new Date().toISOString(),
    })
    await saveCheckpointEntries(db, checkpointId, tracker.finalEntries())
    await insertMessage(db, { conversationId: conversation.id, role: 'assistant', content: 'done' })
    return checkpointId
  }

  async function expectTreeRestored(dir: string, label: string): Promise<void> {
    expect(await readFile(join(dir, 'hello.txt'), 'utf8')).toBe(`${label} version one`)
    expect(await readFile(join(dir, 'gone.txt'), 'utf8')).toBe(`keep me ${label}`)
    await expect(readFile(join(dir, 'created.txt'), 'utf8')).rejects.toThrow()
  }

  it('restores every run under its own root when the range spans a cwd change', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const rootA = await realpath(await makeTempDir('morehelm-rewind-span-a-'))
      const rootB = await realpath(await makeTempDir('morehelm-rewind-span-b-'))
      for (const [root, label] of [
        [rootA, 'A'],
        [rootB, 'B'],
      ] as const) {
        await writeFile(join(root, 'hello.txt'), `${label} version one`)
        await writeFile(join(root, 'gone.txt'), `keep me ${label}`)
      }

      const conversation = await createConversation(app, user, device.id, { cwd: rootA })
      expect(conversation.cwd).toBe(rootA)
      const first = await captureRunOn(user, device, conversation, rootA, rootA, 'A')

      // The conversation's working directory moves between the runs.
      const patched = await patchConversation(app, user, conversation.id, { cwd: rootB })
      expect(patched.status).toBe(200)
      expect(patched.body.cwd).toBe(rootB)
      await captureRunOn(user, device, conversation, rootB, rootB, 'B')

      // On f601916 the rewind built ONE access rooted at the target
      // checkpoint's stored cwd (A): run 2's files fell outside that
      // jail, landed in notRestored with the generic device reason,
      // and kept their post-run contents — while messagesRewound
      // still flagged both runs rewound.
      const rewind = await postRewind(app, user, conversation.id, first)
      expect(rewind.status).toBe(200)
      expect(rewind.body.notRestored).toEqual([])
      expect(rewind.body.restored.sort()).toEqual(
        [
          join(rootA, 'gone.txt'),
          join(rootA, 'hello.txt'),
          join(rootB, 'gone.txt'),
          join(rootB, 'hello.txt'),
        ].sort(),
      )
      expect(rewind.body.deleted.sort()).toEqual(
        [join(rootA, 'created.txt'), join(rootB, 'created.txt')].sort(),
      )
      // Both runs' messages flag rewound — and now the flag is honest.
      expect(rewind.body.messagesRewound).toBe(3)

      await expectTreeRestored(rootA, 'A')
      await expectTreeRestored(rootB, 'B')
    } finally {
      await app.close()
    }
  })

  it('restores a hub-cwd checkpoint and a chosen-cwd checkpoint in one range', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)

      // A hub-cwd run's jail root is the hub's own working directory,
      // so its files live in a scratch subdirectory of it (cleaned up
      // with the other temp dirs).
      const hubDir = await mkdtemp(join(process.cwd(), 'morehelm-hub-cwd-span-'))
      tempDirs.push(hubDir)
      const hubRoot = await realpath(hubDir)
      await writeFile(join(hubDir, 'hello.txt'), 'hub version one')
      await writeFile(join(hubDir, 'gone.txt'), 'keep me hub')

      const rootA = await realpath(await makeTempDir('morehelm-rewind-span-a-'))
      await writeFile(join(rootA, 'hello.txt'), 'A version one')
      await writeFile(join(rootA, 'gone.txt'), 'keep me A')

      const conversation = await createConversation(app, user, device.id, {})
      expect(conversation.cwd ?? null).toBeNull()
      const first = await captureRunOn(user, device, conversation, hubRoot, null, 'hub')

      const patched = await patchConversation(app, user, conversation.id, { cwd: rootA })
      expect(patched.status).toBe(200)
      await captureRunOn(user, device, conversation, rootA, rootA, 'A')

      // On f601916 the single access rooted at the hub's cwd (the
      // target checkpoint's null stored cwd): run 2's files under A
      // fell outside it and stayed unrestored.
      const rewind = await postRewind(app, user, conversation.id, first)
      expect(rewind.status).toBe(200)
      expect(rewind.body.notRestored).toEqual([])
      expect(rewind.body.restored.sort()).toEqual(
        [
          join(hubRoot, 'gone.txt'),
          join(hubRoot, 'hello.txt'),
          join(rootA, 'gone.txt'),
          join(rootA, 'hello.txt'),
        ].sort(),
      )
      expect(rewind.body.deleted.sort()).toEqual(
        [join(hubRoot, 'created.txt'), join(rootA, 'created.txt')].sort(),
      )
      expect(rewind.body.messagesRewound).toBe(3)

      await expectTreeRestored(hubRoot, 'hub')
      await expectTreeRestored(rootA, 'A')
    } finally {
      await app.close()
    }
  })
})

describe('scheduled task working directory on a local device', () => {
  let db: Db
  let tempDirs: string[]

  beforeEach(async () => {
    db = await createTestDb()
    tempDirs = []
  })

  afterEach(async () => {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
    await db.close()
  })

  it('fires into a fresh conversation carrying the task cwd', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const chosen = await mkdtemp(join(tmpdir(), 'morehelm-local-cwd-task-'))
      tempDirs.push(chosen)

      const created = await app.inject({
        method: 'POST',
        url: '/api/scheduled-tasks',
        headers: { cookie: user.cookie },
        payload: {
          name: 'local cwd task',
          prompt: 'do the thing',
          deviceId: device.id,
          harness: 'mock',
          cron: '0 9 * * *',
          timezone: 'UTC',
          cwd: chosen,
        },
      })
      expect(created.statusCode).toBe(200)
      const task = created.json() as ScheduledTask
      expect(task.cwd).toBe(chosen)

      const fired = await app.inject({
        method: 'POST',
        url: `/api/scheduled-tasks/${task.id}/run-now`,
        headers: { cookie: user.cookie },
      })
      expect(fired.statusCode).toBe(200)
      // The fire's history row (from the run-now response) names the
      // fresh conversation. Deliberately NOT read back through
      // GET /runs here: that route reconciles first, and a reconcile
      // landing in the window between the fire recording its row and
      // the run registering itself would misread the in-flight run
      // as orphaned (a pre-existing race in the reconcile, exposed by
      // tight polling — see the run history assertions at the end,
      // which poll only once the run has finished).
      const run = fired.json() as ScheduledTaskRun
      expect(run.conversationId).toBeTruthy()

      // The fresh conversation the fire created carries the task's
      // cwd, canonicalised by the normal conversation path.
      const conversations = await listConversations(app, user)
      const firedConversation = conversations.find((c) => c.id === run?.conversationId)
      expect(firedConversation?.cwd).toBe(await realpath(chosen))

      // The mock run waits on its permission request; answer it so
      // the fire completes cleanly (retried: the run parks on the
      // request asynchronously after run-now returns).
      await waitFor(async () => {
        const res = await app.inject({
          method: 'POST',
          url: `/api/conversations/${run?.conversationId}/permissions/${MOCK_PERMISSION_ID}`,
          headers: { cookie: user.cookie },
          payload: { optionId: 'allow' },
        })
        return res.statusCode === 200 ? true : undefined
      })
      // Wait for the run's durable finished row BEFORE reading the
      // history back: the history route reconciles first, and a
      // reconcile landing between the run leaving the registry and
      // its finished row being written misreads the just-finished
      // run as orphaned (the same pre-existing race as above, at the
      // run's end). Once the finished row exists the reconcile
      // completes the history row from it, as designed.
      await waitFor(async () => {
        const rows = await db.query<{ n: number }>(
          'SELECT COUNT(*) AS n FROM finished_runs WHERE conversation_id = $1',
          [run.conversationId],
        )
        return Number(rows[0]?.n ?? 0) > 0 ? true : undefined
      })
      await waitFor(async () => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/scheduled-tasks/${task.id}/runs`,
          headers: { cookie: user.cookie },
        })
        const history = res.json() as ScheduledTaskRun[]
        return history[0]?.status === 'completed' ? history : undefined
      })
    } finally {
      await app.close()
    }
  })
})
