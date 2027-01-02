/**
 * Offline queue tests (docs/offline-queue.md): a prompt sent to an
 * existing conversation whose open-terminal device is unhealthy is
 * queued instead of failing; the drain loop starts queued prompts in
 * FIFO order through the real chat machinery when the device recovers.
 *
 * The device is the fake Open Terminal agent server copied from
 * test/remote-acp.test.ts (its `GET /agents` availability flag flips the
 * device between healthy and down; its agent sessions run the real fake
 * ACP agent fixture), so the full cycle — creation gate, queue, drain,
 * remote run, persisted reply — is exercised without a network.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import WebSocket, { WebSocketServer } from 'ws'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Conversation, Device, QueuedPrompt } from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { clearAgentHealthCache } from '../src/device/agent-health.js'
import { createRunRegistry, type ActiveRun, type RunRegistry } from '../src/runs.js'
import { QuotaExceededError } from '../src/usage-quota.js'
import { BadRequestError } from '../src/tenancy.js'
import {
  drainQueuedPrompts,
  enqueuePrompt,
  expireQueuedPrompts,
  setConversationQueueHold,
  type OfflineQueueDeps,
} from '../src/offline-queue.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerChatRoutes, type ChatRoutesHandle } from '../src/routes/chat.js'
import { registerOfflineQueueRoutes } from '../src/routes/offline-queue.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const FAKE_TOKEN = 'fake-open-terminal-token'
const TEST_INSTANCE_SECRET_KEY = '51'.repeat(32)

let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
  clearAgentHealthCache()
})

afterEach(() => {
  if (savedInstanceSecretKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedInstanceSecretKey
  if (savedAllowRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = savedAllowRegistration
  clearAgentHealthCache()
})

/* ------------------------------------------------------------------------- */
/* Fake Open Terminal agent server (copied from test/remote-acp.test.ts)     */
/* ------------------------------------------------------------------------- */

interface AgentCreate {
  provider: string
  owner: string
  chat: string
  requestId: string
  sessionId: string
  /** Working directory the hub asked the device to run in (or null). */
  cwd: string | null
}

interface FakeAgentServer {
  baseUrl: string
  token: string
  /** Agent-session creates, in order, for assertions about routing/scope. */
  creates: AgentCreate[]
  /** Session ids the hub asked to delete, in order. */
  deletes: string[]
  /** Raw request lines received (method + path), for failure-path assertions. */
  requests: string[]
  /** Fake ACP scenario the next spawned agent runs (`happy` by default). */
  scenario: string
  /** Whether `GET /agents` reports opencode as available (default true). */
  agentAvailable: boolean
  /** When true, every attached agent socket is terminated shortly after auth. */
  dropEverySocket: boolean
  /**
   * When set, a session DELETE waits for this promise before the session
   * is removed — a device whose delete lands slowly, so a follow-up
   * run's session create can be raced against it deterministically.
   */
  deleteGate: Promise<void> | null
  /** WebSocket attaches (auth successes), in order, for reconnect assertions. */
  attaches: string[]
  /** Terminate every attached agent socket (a network drop; the agent keeps running). */
  dropAgentSockets(): void
  close(): Promise<void>
}

interface AgentSessionRecord {
  id: string
  owner: string
  chat: string
  child: ChildProcess
  /** Buffered output frames, in sequence order, for cursor replay. */
  output: { sequence: number; data: string }[]
  nextOutputSequence: number
  nextInputSequence: number
  /** Currently attached peer socket, if any. */
  peer: WebSocket | null
  stdoutBuffer: string
}

async function startFakeAgentServer(agentCwd: string): Promise<FakeAgentServer> {
  const servers = new Set<Server>()
  const children = new Set<ChildProcess>()
  const sessions = new Map<string, AgentSessionRecord>()
  const creates: AgentCreate[] = []
  const deletes: string[] = []
  const requests: string[] = []
  const fake: FakeAgentServer = {
    baseUrl: '',
    token: FAKE_TOKEN,
    creates,
    deletes,
    requests,
    scenario: 'happy',
    agentAvailable: true,
    dropEverySocket: false,
    deleteGate: null,
    attaches: [],
    dropAgentSockets: () => {
      for (const session of sessions.values()) {
        if (session.peer) session.peer.terminate()
      }
    },
    close: async () => {
      for (const ws of wss.clients) ws.terminate()
      wss.close()
      for (const child of children) child.kill('SIGKILL')
      children.clear()
      await Promise.all(
        [...servers].map(
          (openServer) => new Promise<void>((resolve) => openServer.close(() => resolve())),
        ),
      )
    },
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { detail: 'fake upstream failure' })
    })
  })
  servers.add(server)

  const wss = new WebSocketServer({ noServer: true })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const match = /^\/agents\/sessions\/([^/]+)\/connect$/.exec(url.pathname)
    // Unlike the terminal socket (Bearer header on upgrade), the agent
    // socket authenticates with the first `{"type":"auth",…}` frame, so no
    // Authorization header is required here — exactly like the real router.
    if (!match) {
      socket.destroy()
      return
    }
    const sessionId = decodeURIComponent(match[1])
    const session = sessions.get(sessionId)
    // Ownership is checked on the upgrade headers, exactly like the real
    // router's `owned()`: a connect without the create scope is a 404.
    const owner = headerValue(req.headers['x-user-id']) ?? 'single'
    const chat = headerValue(req.headers['x-session-id']) ?? ''
    if (!session || session.owner !== owner || session.chat !== chat) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachAgentSession(ws, session))
  })

  function attachAgentSession(ws: WebSocket, session: AgentSessionRecord): void {
    let authenticated = false
    const authTimer = setTimeout(() => ws.close(4401, 'Auth timeout'), 5000)

    ws.on('message', (data) => {
      let frame: unknown
      try {
        frame = JSON.parse(data.toString())
      } catch {
        ws.close(4400, 'Invalid agent transport frame')
        return
      }
      if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
        ws.close(4400, 'Invalid agent transport frame')
        return
      }
      const record = frame as Record<string, unknown>
      if (!authenticated) {
        if (record.type === 'auth' && record.token === FAKE_TOKEN) {
          authenticated = true
          clearTimeout(authTimer)
          fake.attaches.push(session.id)
          session.peer = ws
          // Replay buffered output after the auth cursor, mirroring the real
          // router: a re-attach must not lose (or duplicate) agent output.
          const cursor =
            typeof record.cursor === 'number' && Number.isFinite(record.cursor)
              ? Math.trunc(record.cursor)
              : 0
          for (const frame of session.output) {
            if (frame.sequence > cursor && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'output', sequence: frame.sequence, data: frame.data }))
            }
          }
          if (fake.dropEverySocket) {
            setTimeout(() => {
              try {
                ws.terminate()
              } catch {
                /* already gone */
              }
            }, 25)
          }
          return
        }
        ws.close(4401, 'Invalid API key')
        return
      }
      if (record.type === 'ack') return
      if (record.type === 'eof') {
        session.child.stdin?.end()
        return
      }
      if (record.type === 'input') {
        // Sequences must increase by exactly one and every line must be one
        // valid JSON value, mirroring the real router's validation — except
        // a replayed frame (sequence at or below the last written one) is
        // acked, never re-written, exactly like the real relay's dedup.
        const sequence = record.sequence
        if (
          typeof sequence !== 'number' ||
          sequence < 1 ||
          sequence > session.nextInputSequence + 1 ||
          typeof record.data !== 'string'
        ) {
          ws.close(4400, 'Invalid agent input sequence')
          return
        }
        if (sequence <= session.nextInputSequence) {
          ws.send(JSON.stringify({ type: 'ack', sequence }))
          return
        }
        try {
          JSON.parse(record.data)
        } catch {
          ws.close(4400, 'Invalid agent input')
          return
        }
        session.nextInputSequence = sequence
        session.child.stdin?.write(`${(record.data as string).replace(/\n$/, '')}\n`)
        ws.send(JSON.stringify({ type: 'ack', sequence }))
        return
      }
      ws.close(4400, 'Unknown agent transport frame')
    })

    ws.on('close', () => {
      clearTimeout(authTimer)
      if (session.peer === ws) session.peer = null
      // The session outlives its peer on the real device (re-attachable);
      // the agent process is only stopped by DELETE.
    })
    ws.on('error', () => {
      clearTimeout(authTimer)
    })
  }

  function headerValue(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value
  }

  function authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    const value = Array.isArray(header) ? header[0] : header
    return value === `Bearer ${FAKE_TOKEN}`
  }

  async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer))
    return Buffer.concat(chunks).toString('utf8')
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(payload)
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    requests.push(`${req.method ?? 'GET'} ${url.pathname}`)

    if (!authorized(req)) {
      sendJson(res, 401, { detail: 'Invalid API key' })
      return
    }

    // Agent discovery (`GET /agents?provider=…`): the health probe and the
    // providers route both read this. `agentAvailable` flips the opencode
    // entry to unavailable for the health-gate tests.
    if (req.method === 'GET' && url.pathname === '/agents') {
      if (fake.agentAvailable) {
        sendJson(res, 200, {
          protocol_version: 1,
          agents: [
            {
              id: 'opencode',
              name: 'OpenCode',
              available: true,
              models: [
                { id: 'anthropic/claude-test', name: 'Anthropic / Claude Test' },
                { id: 'openai/gpt-test', name: 'OpenAI / GPT Test' },
              ],
            },
          ],
        })
      } else {
        sendJson(res, 200, {
          protocol_version: 1,
          agents: [
            {
              id: 'opencode',
              name: 'OpenCode',
              available: false,
              error: 'opencode is not installed in this environment',
              models: [],
            },
          ],
        })
      }
      return
    }

    // Directory check (`GET /files/list?directory=…`): the cwd validator
    // reads this. Only the agent's working directory exists on the fake.
    if (req.method === 'GET' && url.pathname === '/files/list') {
      const directory = url.searchParams.get('directory') ?? '.'
      const resolved = directory === '.' || directory === agentCwd ? agentCwd : null
      if (!resolved) {
        sendJson(res, 404, { detail: 'Directory not found' })
        return
      }
      sendJson(res, 200, { dir: resolved, writable: true, entries: [] })
      return
    }

    const createMatch = /^\/agents\/([^/]+)\/sessions$/.exec(url.pathname)
    if (req.method === 'POST' && createMatch) {
      const provider = decodeURIComponent(createMatch[1] as string)
      if (provider !== 'opencode') {
        sendJson(res, 404, { detail: 'Unknown agent provider' })
        return
      }
      const owner = headerValue(req.headers['x-user-id'])
      const chat = headerValue(req.headers['x-session-id'])
      if (!owner || !chat) {
        sendJson(res, 400, { detail: 'X-Session-Id is required' })
        return
      }
      // One turn per conversation: a live session for the same scope is 409.
      for (const existing of sessions.values()) {
        if (existing.owner === owner && existing.chat === chat) {
          sendJson(res, 409, { detail: 'Another agent turn is running in this conversation' })
          return
        }
      }
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(await readBody(req)) as Record<string, unknown>
      } catch {
        sendJson(res, 400, { detail: 'Invalid JSON body' })
        return
      }
      const requestId = typeof body.request_id === 'string' ? body.request_id : ''
      if (!requestId) {
        sendJson(res, 400, { detail: 'request_id is required' })
        return
      }
      const id = randomBytes(8).toString('hex')
      const child = spawn(process.execPath, [FIXTURE, `--scenario=${fake.scenario}`], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      })
      children.add(child)
      child.on('exit', () => children.delete(child))
      const record: AgentSessionRecord = {
        id,
        owner,
        chat,
        child,
        output: [],
        nextOutputSequence: 0,
        nextInputSequence: 0,
        peer: null,
        stdoutBuffer: '',
      }
      // The relay buffers every stdout line on the session (not the socket),
      // so a re-attached peer can replay from its cursor. The listeners are
      // attached once per session, never per attach.
      child.stdout?.on('data', (chunk: Buffer) => {
        record.stdoutBuffer += chunk.toString('utf8')
        let newline = record.stdoutBuffer.indexOf('\n')
        while (newline !== -1) {
          // The real relay forwards each stdout line verbatim, newline included.
          const line = record.stdoutBuffer.slice(0, newline + 1)
          record.stdoutBuffer = record.stdoutBuffer.slice(newline + 1)
          record.nextOutputSequence += 1
          record.output.push({ sequence: record.nextOutputSequence, data: line })
          if (record.peer && record.peer.readyState === WebSocket.OPEN) {
            record.peer.send(
              JSON.stringify({ type: 'output', sequence: record.nextOutputSequence, data: line }),
            )
          }
          newline = record.stdoutBuffer.indexOf('\n')
        }
      })
      // Drain stderr so a chatty agent cannot wedge the relay on backpressure.
      child.stderr?.on('data', () => undefined)
      child.on('exit', (code) => {
        if (record.peer && record.peer.readyState === WebSocket.OPEN) {
          record.peer.send(JSON.stringify({ type: 'exit', code: code ?? null, error: null }))
          record.peer.close(1000, 'agent exited')
        }
      })
      sessions.set(id, record)
      creates.push({
        provider,
        owner,
        chat,
        requestId,
        sessionId: id,
        cwd: typeof body.cwd === 'string' ? body.cwd : null,
      })
      sendJson(res, 200, {
        id,
        agent: provider,
        cwd: agentCwd,
        running: true,
        resume_at: null,
        fork: false,
        protocol_version: 1,
      })
      return
    }

    const sessionMatch = /^\/agents\/sessions\/([^/]+)$/.exec(url.pathname)
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1] as string)
      const session = sessions.get(sessionId)
      const owner = headerValue(req.headers['x-user-id']) ?? 'single'
      const chat = headerValue(req.headers['x-session-id']) ?? ''
      if (!session || session.owner !== owner || session.chat !== chat) {
        sendJson(res, 404, { detail: 'Agent session not found' })
        return
      }
      if (req.method === 'GET') {
        sendJson(res, 200, {
          id: session.id,
          agent: 'opencode',
          cwd: agentCwd,
          running: session.child.exitCode === null,
          resume_at: null,
          fork: false,
          protocol_version: 1,
        })
        return
      }
      if (req.method === 'DELETE') {
        if (fake.deleteGate) await fake.deleteGate
        sessions.delete(sessionId)
        deletes.push(sessionId)
        session.child.kill('SIGKILL')
        sendJson(res, 200, { status: true })
        return
      }
    }

    sendJson(res, 404, { detail: 'not found' })
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  fake.baseUrl = `http://127.0.0.1:${address.port}`
  return fake
}

/* ------------------------------------------------------------------------- */

/* ------------------------------------------------------------------------- */
/* Harness helpers                                                           */
/* ------------------------------------------------------------------------- */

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

interface Harness {
  app: FastifyInstance
  runs: RunRegistry
  chat: ChatRoutesHandle
}

async function buildHarness(db: Db): Promise<Harness> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  const runs = createRunRegistry()
  const chat = registerChatRoutes(app, db, { runs })
  registerConversationRoutes(app, db, {
    runs,
    onQueueReleased: (conversationId) => {
      void drainQueuedPrompts(db, { startRun: chat.startRun, runs }, new Date(), conversationId)
    },
  })
  registerOfflineQueueRoutes(app, db, { startRun: chat.startRun, runs })
  await app.ready()
  return { app, runs, chat }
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

/** Register a user, then move them into `orgId` with the given role. */
async function registerMember(
  app: FastifyInstance,
  db: Db,
  email: string,
  name: string,
  orgId: string,
  role: 'admin' | 'member',
): Promise<TestUser> {
  const user = await registerUser(app, email, name)
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
  // Deleting the user's own-org membership makes the target org their
  // only membership, so the existing cookie's session resolves to it
  // (`getSessionUser` derives the session org from memberships). This
  // mirrors test/scheduled-tasks.test.ts.
  return { ...user, orgId }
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
  harness = 'opencode',
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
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

async function listQueued(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<{ status: number; items: QueuedPrompt[] }> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/queued-prompts`,
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, items: res.json() as QueuedPrompt[] }
}

async function waitFor<T>(get: () => Promise<T | null | undefined> | T | null | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await get()
    if (value !== undefined && value !== null) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

/** Answer the live run's pending permission (allow_once) and wait for the run to leave the registry. */
async function driveRunToCompletion(harness: Harness, conversationId: string): Promise<void> {
  const approval = await waitFor(() => {
    const run = harness.runs.get(conversationId)
    if (!run) return null
    const pending = run.pendingApprovals()
    return pending.length > 0 ? pending[0] : null
  })
  expect(
    harness.runs.answerPermission(conversationId, approval!.requestId, 'allow_once'),
  ).toBe(true)
  await waitFor(() => (harness.runs.get(conversationId) ? null : true))
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                     */
/* ------------------------------------------------------------------------- */

describe('offline queue', () => {
  let agentCwd: string
  let fake: FakeAgentServer

  beforeAll(async () => {
    agentCwd = await mkdtemp(join(tmpdir(), 'morehelm-offline-queue-'))
    fake = await startFakeAgentServer(agentCwd)
  })

  afterAll(async () => {
    await fake.close()
    await rm(agentCwd, { recursive: true, force: true })
  })

  /** A conversation on the fake device, created while it is healthy. */
  async function healthyConversation(harness: Harness, user: TestUser): Promise<Conversation> {
    fake.agentAvailable = true
    clearAgentHealthCache()
    const device = await addDevice(harness.app, user, {
      name: 'mini',
      kind: 'open-terminal',
      baseUrl: fake.baseUrl,
      token: FAKE_TOKEN,
    })
    return createConversation(harness.app, user, device.id)
  }

  function goOffline(): void {
    fake.agentAvailable = false
    clearAgentHealthCache()
  }

  function comeBack(): void {
    fake.agentAvailable = true
    clearAgentHealthCache()
  }

  /** Send one prompt, optionally asking to queue behind a live reply. */
  function send(harness: Harness, user: TestUser, conversationId: string, text: string, queue = true) {
    return harness.app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/prompt`,
      headers: { cookie: user.cookie },
      payload: { text, ...(queue ? { whileBusy: 'queue' } : {}) },
    })
  }

  /** Approve the live run's permission card, which lets the `happy` agent finish. */
  async function approve(harness: Harness, conversationId: string): Promise<void> {
    const [run, approval] = await waitFor(() => {
      const live = harness.runs.get(conversationId)
      const pending = live?.pendingApprovals()[0]
      return live && pending ? ([live, pending] as const) : null
    })
    harness.runs.answerPermission(conversationId, approval.requestId, 'allow_once')
    await waitFor(() => (harness.runs.get(conversationId) === run ? null : true))
  }

  const userTexts = async (harness: Harness, user: TestUser, conversationId: string) =>
    (await getMessages(harness.app, user, conversationId)).filter((m) => m.role === 'user').map((m) => m.content)

  it('queues behind a live reply and sends it as the next turn when that reply ends', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'busy@example.com', 'Busy')
      const conversation = await healthyConversation(harness, user)
      fake.scenario = 'happy'
      expect((await send(harness, user, conversation.id, 'first', false)).statusCode).toBe(202)
      // Without the flag the old busy refusal stands.
      expect((await send(harness, user, conversation.id, 'nope', false)).statusCode).toBe(409)
      const res = await send(harness, user, conversation.id, 'second')
      expect(res.statusCode).toBe(202)
      expect(res.json()).toMatchObject({ queued: true, queuedPrompt: { text: 'second', status: 'queued' } })

      await approve(harness, conversation.id) // no scheduler runs here
      await approve(harness, conversation.id)
      expect(await userTexts(harness, user, conversation.id)).toEqual(['first', 'second'])
      expect((await listQueued(harness.app, user, conversation.id)).items).toEqual([])
    } finally {
      await harness.app.close()
    }
  })

  it('Stop pauses the queue; Send now resumes it with the chosen prompt first', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'stop@example.com', 'Stop')
      const conversation = await healthyConversation(harness, user)
      fake.scenario = 'cancel'
      await send(harness, user, conversation.id, 'first', false)
      await send(harness, user, conversation.id, 'second')
      await send(harness, user, conversation.id, 'third')
      const stop = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/cancel`,
        headers: { cookie: user.cookie },
      })
      expect(stop.statusCode).toBe(200)
      const paused = (await listQueued(harness.app, user, conversation.id)).items
      expect(paused.map((i) => [i.text, i.status])).toEqual([['second', 'paused'], ['third', 'paused']])
      await waitFor(() => (harness.runs.get(conversation.id) ? null : true))
      await drainQueuedPrompts(db, { startRun: harness.chat.startRun, runs: harness.runs })
      expect(await userTexts(harness, user, conversation.id)).toEqual(['first'])

      fake.scenario = 'happy'
      const now = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/queued-prompts/${paused[1]!.id}/send`,
        headers: { cookie: user.cookie },
      })
      expect(now.statusCode).toBe(200)
      await approve(harness, conversation.id)
      await approve(harness, conversation.id)
      expect(await userTexts(harness, user, conversation.id)).toEqual(['first', 'third', 'second'])
    } finally {
      fake.scenario = 'happy'
      await harness.app.close()
    }
  })

  it('Send now during a reply stops it and sends that prompt; only the creator may', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'steer@example.com', 'Steer')
      const other = await registerMember(harness.app, db, 'peek@example.com', 'Peek', user.orgId, 'admin')
      const conversation = await healthyConversation(harness, user)
      fake.scenario = 'cancel'
      await send(harness, user, conversation.id, 'first', false)
      const queued = (await send(harness, user, conversation.id, 'change course')).json() as { queuedPrompt: QueuedPrompt }
      const url = `/api/conversations/${conversation.id}/queued-prompts/${queued.queuedPrompt.id}/send`
      expect((await harness.app.inject({ method: 'POST', url, headers: { cookie: other.cookie } })).statusCode).toBe(404)
      fake.scenario = 'happy'
      expect((await harness.app.inject({ method: 'POST', url, headers: { cookie: user.cookie } })).statusCode).toBe(200)
      await approve(harness, conversation.id)
      expect(await userTexts(harness, user, conversation.id)).toEqual(['first', 'change course'])
    } finally {
      fake.scenario = 'happy'
      await harness.app.close()
    }
  })

  it('queues a prompt sent while the device is down instead of failing', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'down@example.com', 'Down')
      const conversation = await healthyConversation(harness, user)
      goOffline()

      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'queued while down' },
      })
      expect(res.statusCode).toBe(202)
      const body = res.json() as { ok: boolean; queued: boolean; queuedPrompt: QueuedPrompt }
      expect(body.ok).toBe(true)
      expect(body.queued).toBe(true)
      expect(body.queuedPrompt.status).toBe('queued')
      expect(body.queuedPrompt.text).toBe('queued while down')
      // Expiry is 24 h after enqueue.
      expect(Date.parse(body.queuedPrompt.expiresAt) - Date.parse(body.queuedPrompt.createdAt)).toBe(
        24 * 60 * 60 * 1000,
      )

      // Visible in the queue list; no user message was stored yet.
      const { status, items } = await listQueued(harness.app, user, conversation.id)
      expect(status).toBe(200)
      expect(items.map((item) => item.id)).toEqual([body.queuedPrompt.id])
      const messages = await getMessages(harness.app, user, conversation.id)
      expect(messages).toHaveLength(0)

      // A second prompt queues behind the first (per-conversation FIFO).
      const second = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'second in line' },
      })
      expect(second.statusCode).toBe(202)
      expect((second.json() as { queued: boolean }).queued).toBe(true)
      const after = await listQueued(harness.app, user, conversation.id)
      expect(after.items.map((item) => item.text)).toEqual(['queued while down', 'second in line'])

      // A malformed flag is a 400, and an empty prompt is a 400 — neither queues.
      const badFlag = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'x', queueIfOffline: 'yes' },
      })
      expect(badFlag.statusCode).toBe(400)
      const empty = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: '   ' },
      })
      expect(empty.statusCode).toBe(400)
      expect((await listQueued(harness.app, user, conversation.id)).items).toHaveLength(2)
    } finally {
      await harness.app.close()
      await db.close()
    }
  })

  it('queues for an unreachable device and honours queueIfOffline: false', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'gone@example.com', 'Gone')
      // A device that can never answer, with a conversation inserted
      // directly (creation would fail-fast on it — that gate is unchanged).
      const device = await addDevice(harness.app, user, {
        name: 'gone',
        kind: 'open-terminal',
        baseUrl: 'http://127.0.0.1:1',
        token: FAKE_TOKEN,
      })
      const conversationId = newId()
      const now = nowIso()
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, model, cwd, plan_mode, project_id, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'opencode', NULL, NULL, 0, NULL, 'Gone device chat', $5, $6)`,
        [conversationId, user.orgId, user.id, device.id, now, now],
      )
      clearAgentHealthCache()
      const queued = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'anyone there?' },
      })
      expect(queued.statusCode).toBe(202)
      expect((queued.json() as { queued: boolean }).queued).toBe(true)

      const optedOut = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'do not queue me', queueIfOffline: false },
      })
      expect(optedOut.statusCode).toBe(202)
      expect((optedOut.json() as { queued: boolean }).queued).toBe(false)
      expect((await listQueued(harness.app, user, conversationId)).items).toHaveLength(1)
    } finally {
      await harness.app.close()
      await db.close()
    }
  })

  it('sends normally when the device is healthy (no queue hop)', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'up@example.com', 'Up')
      const conversation = await healthyConversation(harness, user)
      const createsBefore = fake.creates.length

      const res = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'hello healthy' },
      })
      expect(res.statusCode).toBe(202)
      expect((res.json() as { queued: boolean }).queued).toBe(false)
      expect((await listQueued(harness.app, user, conversation.id)).items).toHaveLength(0)

      await driveRunToCompletion(harness, conversation.id)
      expect(fake.creates.length).toBe(createsBefore + 1)
      const messages = await getMessages(harness.app, user, conversation.id)
      expect(messages.some((m) => m.role === 'assistant' && m.content.includes('hello healthy'))).toBe(true)
    } finally {
      await harness.app.close()
      await db.close()
    }
  })

  it('drains queued prompts in FIFO order through the real run machinery when the device recovers', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'fifo@example.com', 'Fifo')
      const conversation = await healthyConversation(harness, user)
      goOffline()
      for (const text of ['first queued', 'second queued']) {
        const res = await harness.app.inject({
          method: 'POST',
          url: `/api/conversations/${conversation.id}/prompt`,
          headers: { cookie: user.cookie },
          payload: { text },
        })
        expect((res.json() as { queued: boolean }).queued).toBe(true)
      }

      // Still down: a drain sweep starts nothing.
      const downDrain = await drainQueuedPrompts(db, { startRun: harness.chat.startRun, runs: harness.runs })
      expect(downDrain.started).toHaveLength(0)
      expect((await listQueued(harness.app, user, conversation.id)).items).toHaveLength(2)

      comeBack()
      const first = await drainQueuedPrompts(db, { startRun: harness.chat.startRun, runs: harness.runs })
      // One run at a time per conversation: only the oldest starts.
      expect(first.started).toHaveLength(1)
      // The second follows the finished turn without waiting for a sweep.
      await approve(harness, conversation.id)
      await approve(harness, conversation.id)

      expect((await listQueued(harness.app, user, conversation.id)).items).toHaveLength(0)
      const messages = await getMessages(harness.app, user, conversation.id)
      const userTexts = messages.filter((m) => m.role === 'user').map((m) => m.content)
      expect(userTexts).toEqual(['first queued', 'second queued'])
      const assistantTexts = messages.filter((m) => m.role === 'assistant').map((m) => m.content)
      expect(assistantTexts[0]).toContain('first queued')
      expect(assistantTexts[1]).toContain('second queued')
      const rows = await db.all<{ status: string }>(
        'SELECT status FROM queued_prompts ORDER BY created_at ASC',
      )
      expect(rows.map((row) => row.status)).toEqual(['started', 'started'])
    } finally {
      await harness.app.close()
      await db.close()
    }
  })

  it('starts a back-to-back run while the previous session delete is still in flight', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    let releaseDelete: () => void = () => undefined
    try {
      const user = await registerUser(harness.app, 'backtoback@example.com', 'BackToBack')
      const conversation = await healthyConversation(harness, user)
      // The fake server is shared by the whole file; count this test's
      // own creates/deletes relative to what came before.
      const createsBefore = fake.creates.length
      const deletesBefore = fake.deletes.length

      // Hold the device-side session delete: run 1's teardown delete is
      // fire-and-forget, so it stays in flight while run 2 starts. The
      // device allows one turn per conversation, so run 2's session
      // create must wait the delete out (remote.ts tracks it) instead of
      // racing it and dying on the device's 409.
      fake.deleteGate = new Promise<void>((resolve) => {
        releaseDelete = resolve
      })

      const first = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'first turn' },
      })
      expect((first.json() as { queued: boolean }).queued).toBe(false)
      await driveRunToCompletion(harness, conversation.id)
      expect(fake.creates).toHaveLength(createsBefore + 1)
      expect(fake.deletes).toHaveLength(deletesBefore)

      const second = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: user.cookie },
        payload: { text: 'second turn' },
      })
      expect((second.json() as { queued: boolean }).queued).toBe(false)
      // Give an unserialized create its chance to hit the still-present
      // first session (it would be answered 409 and the run would die at
      // setup); the pass condition below is waited on, not timed.
      await new Promise((resolve) => setTimeout(resolve, 100))
      releaseDelete()

      await driveRunToCompletion(harness, conversation.id)
      expect(fake.creates).toHaveLength(createsBefore + 2)
      const messages = await getMessages(harness.app, user, conversation.id)
      const assistantTexts = messages.filter((m) => m.role === 'assistant').map((m) => m.content)
      expect(assistantTexts).toHaveLength(2)
      expect(assistantTexts[1]).toContain('second turn')
    } finally {
      releaseDelete()
      fake.deleteGate = null
      await harness.app.close()
      await db.close()
    }
  })

  it('cancels a queued prompt: owner and org admin can, a plain member and another org cannot', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const owner = await registerUser(harness.app, 'owner@example.com', 'Owner')
      const member = await registerMember(harness.app, db, 'member@example.com', 'Member', owner.orgId, 'member')
      const member2 = await registerMember(harness.app, db, 'member2@example.com', 'Member2', owner.orgId, 'member')
      const admin = await registerMember(harness.app, db, 'admin2@example.com', 'Admin', owner.orgId, 'admin')
      const outsider = await registerUser(harness.app, 'outsider@example.com', 'Outsider')

      // Per-user isolation: prompts queue on the queuer's OWN conversation
      // (a member can no longer prompt the org owner's conversation).
      const conversation = await healthyConversation(harness, member)
      goOffline()
      const queuedRes = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: member.cookie },
        payload: { text: 'member prompt' },
      })
      expect(queuedRes.statusCode).toBe(202)
      const item = (queuedRes.json() as { queuedPrompt: QueuedPrompt }).queuedPrompt
      expect(item.userId).toBe(member.id)

      const secondRes = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: member.cookie },
        payload: { text: 'member prompt two' },
      })
      expect(secondRes.statusCode).toBe(202)
      const secondItem = (secondRes.json() as { queuedPrompt: QueuedPrompt }).queuedPrompt

      // Another org cannot even see the queue.
      expect((await listQueued(harness.app, outsider, conversation.id)).status).toBe(404)
      const outsiderCancel = await harness.app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}/queued-prompts/${item.id}`,
        headers: { cookie: outsider.cookie },
      })
      expect(outsiderCancel.statusCode).toBe(404)

      // A plain member who did not queue the item gets a 404 (not advertising existence).
      const memberCancel = await harness.app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}/queued-prompts/${item.id}`,
        headers: { cookie: member2.cookie },
      })
      expect(memberCancel.statusCode).toBe(404)

      // The queuer cancels their own item.
      const ownCancel = await harness.app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}/queued-prompts/${item.id}`,
        headers: { cookie: member.cookie },
      })
      expect(ownCancel.statusCode).toBe(200)
      expect((ownCancel.json() as { queuedPrompt: QueuedPrompt }).queuedPrompt.status).toBe('cancelled')

      // An org admin cancels the member's other item.
      const adminCancel = await harness.app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}/queued-prompts/${secondItem.id}`,
        headers: { cookie: admin.cookie },
      })
      expect(adminCancel.statusCode).toBe(200)

      expect((await listQueued(harness.app, member, conversation.id)).items).toHaveLength(0)
      const rows = await db.all('SELECT id FROM queued_prompts')
      expect(rows).toHaveLength(0)
    } finally {
      await harness.app.close()
      await db.close()
    }
  })

  it('expires items after 24 h with a visible record, and the list endpoint applies expiry too', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'expiry@example.com', 'Expiry')
      const conversation = await healthyConversation(harness, user)
      const row = await db.get<{ id: string; org_id: string; user_id: string; device_id: string; harness: string; model: string | null; cwd: string | null; plan_mode: number; project_id: string | null; title: string; created_at: string; updated_at: string }>(
        'SELECT * FROM conversations WHERE id = $1',
        [conversation.id],
      )
      const conversationRow = {
        id: row!.id, org_id: row!.org_id, user_id: row!.user_id, device_id: row!.device_id,
        harness: row!.harness as 'opencode', model: row!.model, cwd: row!.cwd,
        plan_mode: row!.plan_mode, project_id: row!.project_id, title: row!.title,
        created_at: row!.created_at, updated_at: row!.updated_at, archived_at: null,
      }
      const past = new Date(Date.now() - 25 * 60 * 60 * 1000)
      const item = await enqueuePrompt(db, {
        orgId: user.orgId,
        userId: user.id,
        conversation: conversationRow,
        text: 'too late',
        now: past,
      })
      expect(Date.parse(item.expiresAt)).toBeLessThan(Date.now())

      const expiredCount = await expireQueuedPrompts(db, new Date())
      expect(expiredCount).toBe(1)

      const { items } = await listQueued(harness.app, user, conversation.id)
      expect(items).toHaveLength(1)
      expect(items[0]?.status).toBe('expired')
      // Visible in the transcript as a system note, and the owner was notified.
      const messages = await getMessages(harness.app, user, conversation.id)
      expect(messages.some((m) => m.role === 'system' && m.content.includes('expired'))).toBe(true)
      const notifications = await db.all<{ type: string }>(
        'SELECT type FROM notifications WHERE user_id = $1',
        [user.id],
      )
      expect(notifications.some((n) => n.type === 'run_failed')).toBe(true)
      // Cancelling an expired item is a conflict, not a silent delete.
      const cancel = await harness.app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}/queued-prompts/${item.id}`,
        headers: { cookie: user.cookie },
      })
      expect(cancel.statusCode).toBe(409)
    } finally {
      await harness.app.close()
      await db.close()
    }
  })

  it('drain: quota exhaustion leaves the item queued, a busy conversation waits, permanent errors fail visibly', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'drain@example.com', 'Drain')
      const device = await addDevice(harness.app, user, { name: 'laptop', kind: 'local' })
      const conversation = await createConversation(harness.app, user, device.id, 'mock')
      const row = await db.get<{ id: string; org_id: string; user_id: string; device_id: string; harness: string; model: string | null; cwd: string | null; plan_mode: number; project_id: string | null; title: string; created_at: string; updated_at: string }>(
        'SELECT * FROM conversations WHERE id = $1',
        [conversation.id],
      )
      const conversationRow = {
        id: row!.id, org_id: row!.org_id, user_id: row!.user_id, device_id: row!.device_id,
        harness: row!.harness as 'mock', model: row!.model, cwd: row!.cwd,
        plan_mode: row!.plan_mode, project_id: row!.project_id, title: row!.title,
        created_at: row!.created_at, updated_at: row!.updated_at, archived_at: null,
      }
      const healthy: OfflineQueueDeps['checkHealth'] = async () => ({ applicable: true, available: true })

      const first = await enqueuePrompt(db, { orgId: user.orgId, userId: user.id, conversation: conversationRow, text: 'one' })
      const second = await enqueuePrompt(db, { orgId: user.orgId, userId: user.id, conversation: conversationRow, text: 'two' })
      const third = await enqueuePrompt(db, { orgId: user.orgId, userId: user.id, conversation: conversationRow, text: 'three' })

      // Busy conversation: a live run in the registry blocks the drain.
      const liveRun: ActiveRun = {
        conversationId: conversation.id,
        orgId: user.orgId,
        userId: user.id,
        userName: 'Drain',
        deviceId: device.id,
        deviceName: 'laptop',
        conversationTitle: conversation.title,
        model: null,
        harness: 'mock',
        scheduledTaskName: null,
        startedAt: nowIso(),
        pendingApprovals: () => [],
        isFinished: () => false,
        outcome: () => null,
        answerPermission: () => false,
        cancel: () => {},
        hasSettled: () => true,
        hasRecorded: () => false,
      }
      harness.runs.register(liveRun)
      const busyDrain = await drainQueuedPrompts(db, {
        runs: harness.runs,
        checkHealth: healthy,
        startRun: async () => { throw new Error('must not be called while busy') },
      })
      expect(busyDrain.started).toHaveLength(0)
      harness.runs.unregisterIf(conversation.id, liveRun)

      // Quota exhausted at drain time: the item stays queued (deferred).
      const quotaDrain = await drainQueuedPrompts(db, {
        runs: harness.runs,
        checkHealth: healthy,
        startRun: async () => { throw new QuotaExceededError() },
      })
      expect(quotaDrain.deferred).toEqual([first.id])
      expect(quotaDrain.started).toHaveLength(0)
      let items = (await listQueued(harness.app, user, conversation.id)).items
      expect(items.map((i) => i.text)).toEqual(['one', 'two', 'three'])

      // A permanent start error fails the oldest item visibly; the rest stay queued.
      const failDrain = await drainQueuedPrompts(db, {
        runs: harness.runs,
        checkHealth: healthy,
        startRun: async () => { throw new BadRequestError('device config is broken') },
      })
      expect(failDrain.failed).toEqual([first.id])
      items = (await listQueued(harness.app, user, conversation.id)).items
      expect(items.find((i) => i.id === first.id)?.status).toBe('failed')
      expect(items.find((i) => i.id === first.id)?.error).toContain('device config is broken')

      // FIFO with a working starter: one per sweep, in enqueue order.
      const startedTexts: string[] = []
      const starter: OfflineQueueDeps['startRun'] = async (input) => { startedTexts.push(input.text) }
      await drainQueuedPrompts(db, { runs: harness.runs, checkHealth: healthy, startRun: starter })
      expect(startedTexts).toEqual(['two'])
      await drainQueuedPrompts(db, { runs: harness.runs, checkHealth: healthy, startRun: starter })
      expect(startedTexts).toEqual(['two', 'three'])
      expect(second.id).not.toBe(third.id)
      items = (await listQueued(harness.app, user, conversation.id)).items
      expect(items.map((i) => i.status)).toEqual(['failed'])
    } finally {
      await harness.app.close()
      await db.close()
    }
  })

  it('edits and reorders queued prompts with strict creator authz and drains in the new order', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const alice = await registerUser(harness.app, 'edit-reorder-alice@example.com', 'Alice')
      const bob = await registerMember(
        harness.app,
        db,
        'edit-reorder-bob@example.com',
        'Bob',
        alice.orgId,
        'admin',
      )
      const conversation = await healthyConversation(harness, alice)
      goOffline()

      const q1 = ((await send(harness, alice, conversation.id, 'first draft', false)).json() as {
        queuedPrompt: QueuedPrompt
      }).queuedPrompt
      const q2 = ((await send(harness, alice, conversation.id, 'second draft', false)).json() as {
        queuedPrompt: QueuedPrompt
      }).queuedPrompt
      const q3 = ((await send(harness, alice, conversation.id, 'third draft', false)).json() as {
        queuedPrompt: QueuedPrompt
      }).queuedPrompt

      // Non-creator (even org admin) gets 404.
      expect(
        (
          await harness.app.inject({
            method: 'PATCH',
            url: `/api/conversations/${conversation.id}/queue/${q1.id}`,
            headers: { cookie: bob.cookie },
            payload: { text: 'hijack' },
          })
        ).statusCode,
      ).toBe(404)
      expect(
        (
          await harness.app.inject({
            method: 'POST',
            url: `/api/conversations/${conversation.id}/queue/reorder`,
            headers: { cookie: bob.cookie },
            payload: { itemIds: [q3.id, q2.id, q1.id] },
          })
        ).statusCode,
      ).toBe(404)

      // Blank edit rejected.
      expect(
        (
          await harness.app.inject({
            method: 'PATCH',
            url: `/api/conversations/${conversation.id}/queue/${q2.id}`,
            headers: { cookie: alice.cookie },
            payload: { text: '   ' },
          })
        ).statusCode,
      ).toBe(400)

      // Creator edits q2.
      const edited = await harness.app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}/queue/${q2.id}`,
        headers: { cookie: alice.cookie },
        payload: { text: 'second edited' },
      })
      expect(edited.statusCode).toBe(200)
      expect(edited.json().queuedPrompt.text).toBe('second edited')

      // Missing or duplicate reorder lists rejected.
      expect(
        (
          await harness.app.inject({
            method: 'POST',
            url: `/api/conversations/${conversation.id}/queue/reorder`,
            headers: { cookie: alice.cookie },
            payload: { itemIds: [q3.id, q1.id] },
          })
        ).statusCode,
      ).toBe(400)
      expect(
        (
          await harness.app.inject({
            method: 'POST',
            url: `/api/conversations/${conversation.id}/queue/reorder`,
            headers: { cookie: alice.cookie },
            payload: { itemIds: [q3.id, q3.id, q1.id] },
          })
        ).statusCode,
      ).toBe(400)

      // Creator reorders to [q3, q2, q1].
      const reordered = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/queue/reorder`,
        headers: { cookie: alice.cookie },
        payload: { itemIds: [q3.id, q2.id, q1.id] },
      })
      expect(reordered.statusCode).toBe(200)
      expect(reordered.json().queuedPrompts.map((i: QueuedPrompt) => i.text)).toEqual([
        'third draft',
        'second edited',
        'first draft',
      ])

      const queueView = await harness.app.inject({
        method: 'GET',
        url: `/api/conversations/${conversation.id}/queue`,
        headers: { cookie: alice.cookie },
      })
      expect(queueView.statusCode).toBe(200)
      expect(queueView.json().queueHeld).toBe(false)
      expect(queueView.json().items.map((i: QueuedPrompt) => i.id)).toEqual([q3.id, q2.id, q1.id])

      // Bring device back online and verify drain runs strictly in the reordered sequence.
      comeBack()
      await drainQueuedPrompts(db, { startRun: harness.chat.startRun, runs: harness.runs })
      await approve(harness, conversation.id)
      await approve(harness, conversation.id)
      await approve(harness, conversation.id)

      expect(await userTexts(harness, alice, conversation.id)).toEqual([
        'third draft',
        'second edited',
        'first draft',
      ])

      const auditRows = await db.all<{ action: string }>(
        'SELECT action FROM audit_events WHERE org_id = $1',
        [alice.orgId],
      )
      expect(auditRows.map((r) => r.action)).toContain(AUDIT_ACTIONS.chatPromptQueueEdit)
      expect(auditRows.map((r) => r.action)).toContain(AUDIT_ACTIONS.chatPromptQueueReorder)
    } finally {
      await harness.app.close()
      await db.close()
    }
  })

  it('promotes a queued item to steer an active run via POST /api/conversations/:id/queue/:itemId/steer', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const alice = await registerUser(harness.app, 'steer-v4a@example.com', 'Alice')
      const bob = await registerMember(
        harness.app,
        db,
        'steer-v4a-bob@example.com',
        'Bob',
        alice.orgId,
        'admin',
      )
      const conversation = await healthyConversation(harness, alice)
      fake.scenario = 'cancel'
      await send(harness, alice, conversation.id, 'initial task', false)
      await send(harness, alice, conversation.id, 'later cleanup')
      const urgent = ((await send(harness, alice, conversation.id, 'urgent redirect')).json() as {
        queuedPrompt: QueuedPrompt
      }).queuedPrompt

      // Non-creator refused.
      expect(
        (
          await harness.app.inject({
            method: 'POST',
            url: `/api/conversations/${conversation.id}/queue/${urgent.id}/steer`,
            headers: { cookie: bob.cookie },
          })
        ).statusCode,
      ).toBe(404)

      fake.scenario = 'happy'
      const steer = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/queue/${urgent.id}/steer`,
        headers: { cookie: alice.cookie },
      })
      expect(steer.statusCode).toBe(200)
      expect(steer.json()).toMatchObject({
        ok: true,
        steered: true,
        activeRunCancelled: true,
      })

      await approve(harness, conversation.id)
      await approve(harness, conversation.id)
      expect(await userTexts(harness, alice, conversation.id)).toEqual([
        'initial task',
        'urgent redirect',
        'later cleanup',
      ])
    } finally {
      fake.scenario = 'happy'
      await harness.app.close()
      await db.close()
    }
  })

  it('holds queued prompts while worktree setup is pending/failing and drains once worktree succeeds or hold is released', async () => {
    const execFileAsync = promisify(execFile)
    const db = await createTestDb()
    const harness = await buildHarness(db)
    const nonGitDir = await mkdtemp(join(tmpdir(), 'morehelm-nogit-'))
    const gitRepoDir = await mkdtemp(join(tmpdir(), 'morehelm-git-'))
    try {
      await execFileAsync('git', ['init'], { cwd: gitRepoDir })
      await execFileAsync('git', ['config', 'user.email', 'alice@example.com'], { cwd: gitRepoDir })
      await execFileAsync('git', ['config', 'user.name', 'Alice'], { cwd: gitRepoDir })
      await execFileAsync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: gitRepoDir })

      const alice = await registerUser(harness.app, 'wt-hold-alice@example.com', 'Alice')
      const device = await addDevice(harness.app, alice, { name: 'local-dev', kind: 'local' })
      const convRes = await harness.app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
        payload: { deviceId: device.id, harness: 'mock', cwd: nonGitDir },
      })
      expect(convRes.statusCode).toBe(200)
      const conversation = convRes.json() as Conversation

      // Worktree creation on a non-git dir fails AND places conversation in queueHeld state.
      const wtFail = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/worktree`,
        headers: { cookie: alice.cookie },
      })
      expect(wtFail.statusCode).toBeGreaterThanOrEqual(400)

      const convAfterFail = (
        await harness.app.inject({
          method: 'GET',
          url: `/api/conversations/${conversation.id}`,
          headers: { cookie: alice.cookie },
        })
      ).json() as Conversation
      expect(convAfterFail.queueHeld).toBe(true)
      expect(convAfterFail.queueHeldReason).toContain('worktree setup failed')

      // Sending a prompt while held queues it instead of running in the wrong folder.
      const queuedRes = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: alice.cookie },
        payload: { text: 'run after worktree ready' },
      })
      expect(queuedRes.statusCode).toBe(202)
      expect(queuedRes.json().queued).toBe(true)
      const heldItem = queuedRes.json().queuedPrompt as QueuedPrompt

      // Drain must defer while held; steer fails closed with 409.
      const drained = await drainQueuedPrompts(db, {
        startRun: harness.chat.startRun,
        runs: harness.runs,
      })
      expect(drained.started).toEqual([])
      expect(drained.deferred).toContain(heldItem.id)

      const steerWhileHeld = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/queue/${heldItem.id}/steer`,
        headers: { cookie: alice.cookie },
      })
      expect(steerWhileHeld.statusCode).toBe(409)

      // Move to valid git repo and succeed worktree setup -> clears hold & drains automatically!
      const moved = await harness.app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: alice.cookie },
        payload: { cwd: gitRepoDir },
      })
      expect(moved.statusCode).toBe(200)

      const wtOk = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/worktree`,
        headers: { cookie: alice.cookie },
      })
      expect(wtOk.statusCode).toBe(200)
      expect((wtOk.json() as Conversation).queueHeld).toBeUndefined()

      await waitFor(async () => {
        const texts = await userTexts(harness, alice, conversation.id)
        return texts.includes('run after worktree ready') ? true : null
      })

      // Explicit hold + release endpoint.
      await setConversationQueueHold(db, alice.orgId, alice.id, conversation.id, true, 'manual hold')
      const released = await harness.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/queue/hold`,
        headers: { cookie: alice.cookie },
        payload: { held: false },
      })
      expect(released.statusCode).toBe(200)
      expect(released.json().queueHeld).toBe(false)
    } finally {
      await harness.app.close()
      await db.close()
      await rm(nonGitDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      await rm(gitRepoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
})

describe('drain vs cancel race (C2)', () => {
  it('a cancel that lands while startRun is in flight cancels the run and is not reported started', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const user = await registerUser(harness.app, 'cancelrace@example.com', 'Cancel Race')
      const device = await addDevice(harness.app, user, { name: 'laptop', kind: 'local' })
      const conversation = await createConversation(harness.app, user, device.id, 'mock')
      const row = await db.get<{
        id: string
        org_id: string
        user_id: string
        device_id: string
        harness: string
        model: string | null
        cwd: string | null
        plan_mode: number
        project_id: string | null
        title: string
        created_at: string
        updated_at: string
      }>('SELECT * FROM conversations WHERE id = $1', [conversation.id])
      const conversationRow = {
        id: row!.id,
        org_id: row!.org_id,
        user_id: row!.user_id,
        device_id: row!.device_id,
        harness: row!.harness as 'mock',
        model: row!.model,
        cwd: row!.cwd,
        plan_mode: row!.plan_mode,
        project_id: row!.project_id,
        title: row!.title,
        created_at: row!.created_at,
        updated_at: row!.updated_at,
        archived_at: null,
      }
      const item = await enqueuePrompt(db, {
        orgId: user.orgId,
        userId: user.id,
        conversation: conversationRow,
        text: 'run me not',
      })
      const healthy: OfflineQueueDeps['checkHealth'] = async () => ({
        applicable: true,
        available: true,
      })

      // A starter that registers its run and then parks, so the
      // cancel lands exactly in the window the race needs: after the
      // drain committed to starting, before it records the start.
      let cancelCalls = 0
      let releaseStart!: () => void
      const startGate = new Promise<void>((resolve) => {
        releaseStart = resolve
      })
      let markEntered!: () => void
      const startEntered = new Promise<void>((resolve) => {
        markEntered = resolve
      })
      const fakeRun: ActiveRun = {
        conversationId: conversation.id,
        orgId: user.orgId,
        userId: user.id,
        userName: 'Cancel Race',
        deviceId: device.id,
        deviceName: 'laptop',
        conversationTitle: conversation.title,
        model: null,
        harness: 'mock',
        scheduledTaskName: null,
        startedAt: nowIso(),
        pendingApprovals: () => [],
        isFinished: () => false,
        outcome: () => null,
        answerPermission: () => false,
        cancel: () => {
          cancelCalls += 1
        },
        hasSettled: () => true,
        hasRecorded: () => false,
      }
      const startRun: OfflineQueueDeps['startRun'] = async () => {
        harness.runs.register(fakeRun)
        markEntered()
        await startGate
      }

      const drainPromise = drainQueuedPrompts(db, {
        runs: harness.runs,
        checkHealth: healthy,
        startRun,
      })
      await startEntered

      // The owner cancels through the real route while the start is
      // in flight; the route reports the cancel as done.
      const cancel = await harness.app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}/queued-prompts/${item.id}`,
        headers: { cookie: user.cookie },
      })
      expect(cancel.statusCode).toBe(200)
      expect((cancel.json() as { queuedPrompt: { status: string } }).queuedPrompt.status).toBe('cancelled')

      releaseStart()
      const result = await drainPromise
      // The drain must not claim the item started, and the run it did
      // start must be cancelled — the prompt must not execute after
      // its owner was told it was cancelled.
      expect(result.started).not.toContain(item.id)
      expect(cancelCalls).toBe(1)
    } finally {
      await harness.app.close()
      await db.close()
    }
  })

  it('refuses to drain queued prompts whose owner was removed from the org (NEW-14)', async () => {
    const db = await createTestDb()
    const harness = await buildHarness(db)
    try {
      const owner = await registerUser(harness.app, 'oq-owner@example.com', 'Owner')
      const member = await registerMember(
        harness.app,
        db,
        'oq-departed@example.com',
        'Departed',
        owner.orgId,
        'member',
      )
      const device = await addDevice(harness.app, member, { name: 'laptop', kind: 'local' })
      const conversation = await createConversation(harness.app, member, device.id, 'mock')
      const row = await db.get<{
        id: string
        org_id: string
        user_id: string
        device_id: string
        harness: string
        model: string | null
        cwd: string | null
        plan_mode: number
        project_id: string | null
        title: string
        created_at: string
        updated_at: string
      }>('SELECT * FROM conversations WHERE id = $1', [conversation.id])
      const item = await enqueuePrompt(db, {
        orgId: member.orgId,
        userId: member.id,
        conversation: {
          id: row!.id,
          org_id: row!.org_id,
          user_id: row!.user_id,
          device_id: row!.device_id,
          harness: row!.harness as 'mock',
          model: row!.model,
          cwd: row!.cwd,
          plan_mode: row!.plan_mode,
          project_id: row!.project_id,
          title: row!.title,
          created_at: row!.created_at,
          updated_at: row!.updated_at,
          archived_at: null,
        },
        text: 'do not run after removal',
      })

      // Remove member from org before drain fires
      await db.run('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [
        owner.orgId,
        member.id,
      ])

      let startCalls = 0
      const drain = await drainQueuedPrompts(db, {
        runs: harness.runs,
        checkHealth: async () => ({ applicable: true, available: true }),
        startRun: async () => {
          startCalls += 1
        },
      })
      expect(startCalls).toBe(0)
      expect(drain.started).toEqual([])
      expect(drain.failed).toEqual([item.id])

      const persisted = await db.get<{ status: string; error: string | null }>(
        'SELECT status, error FROM queued_prompts WHERE id = $1',
        [item.id],
      )
      expect(persisted?.status).toBe('failed')
      expect(persisted?.error).toContain('no longer a member')
    } finally {
      await harness.app.close()
      await db.close()
    }
  })
})
