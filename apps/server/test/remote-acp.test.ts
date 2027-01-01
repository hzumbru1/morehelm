/**
 * Remote ACP execution tests: a conversation bound to an `open-terminal`
 * device runs its OpenCode ACP session on that device, through Open
 * Terminal's native agent API (`POST /agents/opencode/sessions` + the
 * `/agents/sessions/{sid}/connect` WebSocket), while the hub keeps serving
 * the same SSE stream, permission round-trip, cancel and usage recording.
 *
 * The upstream is a small in-process fake Open Terminal agent server whose
 * agent process is the real fake ACP agent fixture (`fake-acp-agent.mjs`),
 * so the whole ACP lifecycle is exercised over the remote transport
 * (spawn → initialize → session/new → prompt → permission → usage → close)
 * without a network, credentials or a real agent installation.
 *
 * Run from `apps/server`:
 *   npx vitest run test/remote-acp.test.ts
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import WebSocket, { WebSocketServer } from 'ws'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Conversation, Device, SessionUser, StreamEvent } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { RICH_ARTIFACT_PROMPT_GUIDANCE } from '../src/routes/chat.js'
import { MEMORY_AUTO_EXTRACT_GUIDANCE } from '../src/memories.js'
import { resetRateLimits } from '../src/rate-limit.js'
import type { Db } from '../src/db.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { RECENCY_LINE, TIME_LINE, hideTime } from './helpers/prompt.js'
import { CHAT_TITLE_GUIDANCE, NEXT_PROMPTS_GUIDANCE } from '../src/routes/conversations.js'
import { createHarness } from '../src/harness.js'
import { clearAgentHealthCache } from '../src/device/agent-health.js'
import { createTestDb } from './helpers/db.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const FAKE_TOKEN = 'fake-agent-token'
const TEST_INSTANCE_SECRET_KEY = '51'.repeat(32)

let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined
let savedAcpCommand: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  savedAcpCommand = process.env.ACP_COMMAND
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
})

afterEach(() => {
  if (savedInstanceSecretKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedInstanceSecretKey
  if (savedAllowRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = savedAllowRegistration
  if (savedAcpCommand === undefined) delete process.env.ACP_COMMAND
  else process.env.ACP_COMMAND = savedAcpCommand
})

/* ------------------------------------------------------------------------- */
/* Fake Open Terminal agent server                                           */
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
  /** Extra agents this computer is configured with, as `OPEN_TERMINAL_ACP_AGENTS` adds them. */
  extraAgents: string[]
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
    extraAgents: ['acp-claude', 'acp-codex'],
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
      const wanted = url.searchParams.get('provider')
      if (wanted && wanted !== 'opencode') {
        if (!fake.extraAgents.includes(wanted)) {
          sendJson(res, 400, { detail: 'Unknown agent provider' })
          return
        }
        const name = wanted === 'acp-claude' ? 'Claude' : 'Codex'
        if (fake.scenario === 'slow-discovery') {
          sendJson(res, 200, { agents: [{ id: wanted, name, available: false, error: 'Agent discovery failed', models: [] }] })
          return
        }
        sendJson(res, 200, {
          protocol_version: 1,
          agents: [{ id: wanted, name, available: true, models: [{ id: 'default', name: 'Default (recommended)' }, { id: 'sonnet', name: 'Sonnet' }] }],
        })
        return
      }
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
      if (provider !== 'opencode' && !fake.extraAgents.includes(provider)) {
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
      const extra = provider === 'opencode' ? [] : [`--agent=${provider.slice('acp-'.length)}`]
      const child = spawn(process.execPath, [FIXTURE, `--scenario=${fake.scenario}`, ...extra], {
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
/* MoreHelm test helpers (same shape as test/remote.test.ts + chat.test.ts) */
/* ------------------------------------------------------------------------- */

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

interface TestContext {
  db: Db
  app: FastifyInstance
  port: number
}

async function buildMoreHelm(): Promise<TestContext> {
  const db = await createTestDb()
  const app = await buildApp(db)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('expected a TCP address')
  return { db, app, port: (address as AddressInfo).port }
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
    payload: { email, password: 'password1234', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUser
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
  harness: string,
  model?: string,
  cwd?: string,
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness, ...(model ? { model } : {}), ...(cwd ? { cwd } : {}) },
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

async function postPrompt(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  text: string,
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text },
  })
  return res.statusCode
}

async function postPermission(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  requestId: string,
  optionId: string,
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/permissions/${requestId}`,
    headers: { cookie: user.cookie },
    payload: { optionId },
  })
  return res.statusCode
}

async function postCancel(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/cancel`,
    headers: { cookie: user.cookie },
  })
  return res.statusCode
}

interface SseClient {
  events: StreamEvent[]
  done: Promise<void>
  close(): void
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
    try {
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
    } catch (err) {
      // Closing the client aborts the pending read; that is not a failure.
      if (!(err instanceof Error && err.name === 'AbortError')) throw err
    }
  })()
  return client
}

/** Poll until `get` returns a value (SSE delivery is asynchronous). */
async function waitFor<T>(get: () => T | undefined | null, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = get()
    if (value !== undefined && value !== null) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * Wait until a late subscriber has received the previous turn's replay.
 * Every finished turn ends with `done`, so the first `done` in the client's
 * events means the replay landed; `driveHappyTurn` (and any "no new error"
 * assertion) must count from after it, not from the empty array the client
 * starts with.
 */
async function waitForReplay(client: SseClient): Promise<void> {
  await waitFor(() => client.events.find((event) => event.type === 'done'))
}

async function usageRows(db: Db, conversationId: string): Promise<Record<string, unknown>[]> {
  return db.query<Record<string, unknown>>(
    'SELECT * FROM usage_events WHERE conversation_id = $1 ORDER BY created_at ASC',
    [conversationId],
  )
}

/** Drive one happy turn: answer the permission request, then wait for done. */
async function driveHappyTurn(
  client: SseClient,
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<void> {
  // A late SSE subscriber replays the previous turn's events, and every run
  // numbers its permission requests from `perm-1`, so only count requests
  // and `done` events that arrive after this call starts.
  const seenPermissions = client.events.filter(
    (event) => event.type === 'permission.request',
  ).length
  const permission = await waitFor(
    () =>
      client.events.filter((event) => event.type === 'permission.request')[
        seenPermissions
      ],
  )
  expect(permission).toBeDefined()
  if (!permission || permission.type !== 'permission.request') throw new Error('no permission request')
  expect(await postPermission(app, user, conversationId, permission.id, 'allow_once')).toBe(200)
  const seenDone = client.events.filter((event) => event.type === 'done').length
  await waitFor(
    () => client.events.filter((event) => event.type === 'done')[seenDone],
  )
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                     */
/* ------------------------------------------------------------------------- */

describe('remote ACP execution', () => {
  let agentCwd: string
  let fake: FakeAgentServer

  beforeAll(async () => {
    agentCwd = await mkdtemp(join(tmpdir(), 'morehelm-remote-acp-'))
    fake = await startFakeAgentServer(agentCwd)
  })

  afterAll(async () => {
    await fake.close()
    await rm(agentCwd, { recursive: true, force: true })
  })

  it('runs an opencode turn on the device and streams events, usage and the reply', async () => {
    const createsBefore = fake.creates.length
    const { db, app, port } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'remote@example.com', 'Remote')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const conversation = await createConversation(app, user, device.id, 'opencode')

      const client = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
      try {
        expect(await postPrompt(app, user, conversation.id, 'hello remote')).toBe(202)
        await driveHappyTurn(client, app, user, conversation.id)

        // The prompt reached the device agent, scoped to this org + conversation.
        expect(fake.creates.length).toBe(createsBefore + 1)
        expect(fake.creates[createsBefore]?.provider).toBe('opencode')
        expect(fake.creates[createsBefore]?.owner).toBe(user.orgId)
        expect(fake.creates[createsBefore]?.chat).toBe(conversation.id)
        expect(fake.creates[createsBefore]?.requestId.length).toBeGreaterThan(0)

        const types = client.events.map((event) => event.type)
        expect(types).toContain('thinking.delta')
        expect(types).toContain('tool.call')
        expect(types).toContain('permission.request')
        expect(types).toContain('tool.result')
        expect(types).toContain('message.delta')
        expect(types).toContain('usage')
        expect(types).toContain('done')
        expect(types).not.toContain('error')
        const text = client.events
          .filter((event) => event.type === 'message.delta')
          .map((event) => (event.type === 'message.delta' ? event.text : ''))
          .join('')
        expect(hideTime(text)).toContain(
          'You said: \"' + RICH_ARTIFACT_PROMPT_GUIDANCE + '\n\n' + MEMORY_AUTO_EXTRACT_GUIDANCE + '\n\n' + CHAT_TITLE_GUIDANCE + '\n\n' + NEXT_PROMPTS_GUIDANCE + `\n\n${RECENCY_LINE}\n\n${TIME_LINE}` + '\n\nhello remote"',
        )
        expect(text).toContain('(fake acp agent)')
        const usage = client.events.find((event) => event.type === 'usage')
        expect(usage?.type).toBe('usage')
        if (usage?.type === 'usage') {
          expect(usage.usage.inputTokens).toBe(11)
          expect(usage.usage.outputTokens).toBe(22)
          expect(usage.usage.contextUsed).toBe(1234)
        }

        // The run is durable: usage row + persisted assistant message.
        const rows = await usageRows(db, conversation.id)
        expect(rows).toHaveLength(1)
        expect(rows[0]?.org_id).toBe(user.orgId)
        expect(rows[0]?.input_tokens).toBe(11)
        const messages = await getMessages(app, user, conversation.id)
        expect(messages.some((message) => message.role === 'assistant')).toBe(true)
        expect(messages.some((message) => message.content.includes('hello remote'))).toBe(true)

        // With warm ACP session pooling, a same-config follow-up turn reuses
        // the live remote session without recreating it on the device.
        const firstSessionId = fake.creates[createsBefore]?.sessionId ?? ''
        const second = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
        try {
          // A late subscriber replays the previous turn; wait for that
          // replay (its `done`) before driving, or `driveHappyTurn` counts
          // the replayed permission request as the new turn's and answers
          // a request that is not pending yet.
          await waitForReplay(second)
          expect(await postPrompt(app, user, conversation.id, 'second turn')).toBe(202)
          await driveHappyTurn(second, app, user, conversation.id)
        } finally {
          second.close()
        }
        expect(fake.creates.length).toBe(createsBefore + 1)

        // Changing runtime config disposes and deletes the warm remote session,
        // so the next turn starts a fresh remote session (new request id).
        const patchRes = await app.inject({
          method: 'PATCH',
          url: `/api/conversations/${conversation.id}`,
          headers: { cookie: user.cookie },
          payload: { model: 'openai/gpt-test' },
        })
        expect(patchRes.statusCode).toBe(200)
        await waitFor(() => (fake.deletes.includes(firstSessionId) ? true : null))
        expect(fake.deletes).toContain(firstSessionId)

        const third = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
        try {
          await waitForReplay(third)
          expect(await postPrompt(app, user, conversation.id, 'third turn')).toBe(202)
          await driveHappyTurn(third, app, user, conversation.id)
        } finally {
          third.close()
        }
        expect(fake.creates.length).toBe(createsBefore + 2)
        expect(fake.creates[createsBefore]?.requestId).not.toBe(
          fake.creates[createsBefore + 1]?.requestId,
        )
        expect(fake.creates[createsBefore + 1]?.owner).toBe(user.orgId)
        expect(fake.creates[createsBefore + 1]?.chat).toBe(conversation.id)
      } finally {
        client.close()
      }
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('starts a remote turn on the conversation model, not the device default', async () => {
    const { db, app, port } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'model@example.com', 'Model')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const conversation = await createConversation(
        app,
        user,
        device.id,
        'opencode',
        'openai/gpt-test',
      )
      expect(conversation.model).toBe('openai/gpt-test')

      const client = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
      try {
        expect(await postPrompt(app, user, conversation.id, 'hello remote model')).toBe(202)
        await driveHappyTurn(client, app, user, conversation.id)
        const text = client.events
          .filter((event) => event.type === 'message.delta')
          .map((event) => (event.type === 'message.delta' ? event.text : ''))
          .join('')
        // The fake agent echoes the model it is running on in its reply.
        expect(text).toContain('[model openai/gpt-test]')
        expect(client.events.some((event) => event.type === 'error')).toBe(false)
      } finally {
        client.close()
      }
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('cancels a remote turn and ends the stream without an error', async () => {
    fake.scenario = 'cancel'
    const createsBefore = fake.creates.length
    try {
      const { db, app, port } = await buildMoreHelm()
      try {
        const user = await registerUser(app, 'cancel@example.com', 'Cancel')
        const device = await addDevice(app, user, {
          name: 'mini',
          kind: 'open-terminal',
          baseUrl: fake.baseUrl,
          token: FAKE_TOKEN,
        })
        const conversation = await createConversation(app, user, device.id, 'opencode')

        const client = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
        try {
          expect(await postPrompt(app, user, conversation.id, 'please wait')).toBe(202)
          await waitFor(() => client.events.find((event) => event.type === 'message.delta'))
          expect(await postCancel(app, user, conversation.id)).toBe(200)
          await waitFor(() => client.events.find((event) => event.type === 'done'))
          expect(client.events.some((event) => event.type === 'error')).toBe(false)
          expect(fake.creates.length).toBe(createsBefore + 1)
          const sessionId = fake.creates[createsBefore]?.sessionId ?? ''
          await waitFor(() => (fake.deletes.includes(sessionId) ? true : null))
        } finally {
          client.close()
        }
      } finally {
        await app.close()
        await db.close()
      }
    } finally {
      fake.scenario = 'happy'
    }
  })

  it('cancels a live remote run when the app closes and releases the device session', async () => {
    fake.scenario = 'cancel'
    const createsBefore = fake.creates.length
    try {
      const { db, app, port } = await buildMoreHelm()
      try {
        const user = await registerUser(app, 'shutdown@example.com', 'Shutdown')
        const device = await addDevice(app, user, {
          name: 'mini',
          kind: 'open-terminal',
          baseUrl: fake.baseUrl,
          token: FAKE_TOKEN,
        })
        const conversation = await createConversation(app, user, device.id, 'opencode')

        const client = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
        try {
          expect(await postPrompt(app, user, conversation.id, 'please wait')).toBe(202)
          // The turn is genuinely in flight on the device: the agent
          // streamed a chunk and is parked awaiting session/cancel.
          await waitFor(() => client.events.find((event) => event.type === 'message.delta'))
          expect(fake.creates.length).toBe(createsBefore + 1)
          const sessionId = fake.creates[createsBefore]?.sessionId ?? ''

          // Detach the SSE client first: app.close() force-closes
          // connections, which would abort this client's pending read
          // with an unhandled 'terminated' rejection.
          client.close()
          await client.done.catch(() => undefined)

          // Closing the app — the path the entry point's signal
          // shutdown takes — must cancel the live run through the
          // same code path as the cancel route, so the harness
          // teardown deletes the device session instead of leaking
          // it on the device for Open Terminal to reap eventually.
          await app.close()
          await waitFor(() => (fake.deletes.includes(sessionId) ? true : null))
          let outcome: string | undefined
          for (let attempt = 0; attempt < 50 && outcome === undefined; attempt++) {
            const row = await db.get<{ outcome: string }>(
              'SELECT outcome FROM finished_runs WHERE conversation_id = $1',
              [conversation.id],
            )
            outcome = row?.outcome
            if (outcome === undefined) {
              await new Promise((resolve) => setTimeout(resolve, 100))
            }
          }
          expect(outcome).toBe('cancelled')
        } finally {
          client.close()
        }
      } finally {
        await app.close()
        await db.close()
      }
    } finally {
      fake.scenario = 'happy'
    }
  })

  it('keeps a local-device run on the hub and never contacts the device', async () => {
    // Force the hub spawn to fail fast so the routing decision is observable
    // without depending on whether opencode is installed in the test env.
    process.env.ACP_COMMAND = 'morehelm-definitely-missing-binary'
    const createsBefore = fake.creates.length
    const { db, app, port } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'local@example.com', 'Local')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const conversation = await createConversation(app, user, device.id, 'opencode')

      const client = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
      try {
        expect(await postPrompt(app, user, conversation.id, 'hello hub')).toBe(202)
        const error = await waitFor(() =>
          client.events.find((event) => event.type === 'error'),
        )
        expect(error?.type).toBe('error')
        if (error?.type === 'error') {
          expect(error.message).toMatch(/morehelm-definitely-missing-binary|ENOENT/)
        }
        await waitFor(() => client.events.find((event) => event.type === 'done'))
      } finally {
        client.close()
      }
      expect(fake.creates.length).toBe(createsBefore)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('fails conversation creation when the device token is rejected', async () => {
    const createsBefore = fake.creates.length
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'badtoken@example.com', 'Bad Token')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: 'wrong-token',
      })
      // The agent health probe at creation fails fast on the rejected token,
      // so no conversation is created and no agent session is ever started.
      const res = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: user.cookie },
        payload: { deviceId: device.id, harness: 'opencode' },
      })
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toMatch(/device token/)
      expect(fake.creates.length).toBe(createsBefore)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('answers 404 when the conversation device was deleted', async () => {
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'gone@example.com', 'Gone')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const conversation = await createConversation(app, user, device.id, 'opencode')
      const deleted = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}`,
        headers: { cookie: user.cookie },
      })
      expect(deleted.statusCode).toBe(200)
      expect(await postPrompt(app, user, conversation.id, 'hello remote')).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('re-attaches to the same device session after a dropped socket and completes the turn', async () => {
    const createsBefore = fake.creates.length
    const attachesBefore = fake.attaches.length
    const { db, app, port } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'reconnect@example.com', 'Reconnect')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const conversation = await createConversation(app, user, device.id, 'opencode')

      const client = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
      try {
        expect(await postPrompt(app, user, conversation.id, 'hello remote')).toBe(202)
        // Answer the permission request, then drop the socket mid-turn: the
        // hub must re-attach to the same session and finish the turn.
        const seenPermissions = client.events.filter(
          (event) => event.type === 'permission.request',
        ).length
        const permission = await waitFor(
          () =>
            client.events.filter((event) => event.type === 'permission.request')[
              seenPermissions
            ],
        )
        expect(permission).toBeDefined()
        if (!permission || permission.type !== 'permission.request') {
          throw new Error('no permission request')
        }
        expect(await postPermission(app, user, conversation.id, permission.id, 'allow_once')).toBe(200)
        fake.dropAgentSockets()
        await waitFor(() => client.events.find((event) => event.type === 'done'))

        // Exactly one device session was created: the turn resumed on it.
        expect(fake.creates.length).toBe(createsBefore + 1)
        // ...but the hub attached to it twice (initial + re-attach).
        expect(fake.attaches.length).toBeGreaterThanOrEqual(attachesBefore + 2)
        expect(client.events.some((event) => event.type === 'error')).toBe(false)
        const text = client.events
          .filter((event) => event.type === 'message.delta')
          .map((event) => (event.type === 'message.delta' ? event.text : ''))
          .join('')
        expect(hideTime(text)).toContain(
          'You said: \"' + RICH_ARTIFACT_PROMPT_GUIDANCE + '\n\n' + MEMORY_AUTO_EXTRACT_GUIDANCE + '\n\n' + CHAT_TITLE_GUIDANCE + '\n\n' + NEXT_PROMPTS_GUIDANCE + `\n\n${RECENCY_LINE}\n\n${TIME_LINE}` + '\n\nhello remote"',
        )
        expect(text).toContain('(fake acp agent)')
        const messages = await getMessages(app, user, conversation.id)
        expect(messages.some((message) => message.role === 'assistant')).toBe(true)
      } finally {
        client.close()
      }
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('fails a turn cleanly after repeated drops, and a fresh prompt still works', async () => {
    const createsBefore = fake.creates.length
    const { db, app, port } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'dropstorm@example.com', 'Drop Storm')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const conversation = await createConversation(app, user, device.id, 'opencode')

      fake.dropEverySocket = true
      const client = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
      try {
        expect(await postPrompt(app, user, conversation.id, 'hello remote')).toBe(202)
        const error = await waitFor(
          () => client.events.find((event) => event.type === 'error'),
          20_000,
        )
        expect(error?.type).toBe('error')
        if (error?.type === 'error') {
          expect(error.message).toMatch(/could not be re-established/)
        }
        await waitFor(() => client.events.find((event) => event.type === 'done'), 20_000)
        // The failed run cleaned up its device session…
        const sessionId = fake.creates[createsBefore]?.sessionId ?? ''
        await waitFor(() => (fake.deletes.includes(sessionId) ? true : null))
      } finally {
        client.close()
      }
      fake.dropEverySocket = false

      // …so a fresh prompt starts a new session and completes normally.
      const second = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
      try {
        // Wait for the failed turn's replay before counting: it carries the
        // failed turn's `error`, which must not count against the fresh turn.
        await waitForReplay(second)
        const seenErrors = second.events.filter((event) => event.type === 'error').length
        expect(await postPrompt(app, user, conversation.id, 'second turn')).toBe(202)
        await driveHappyTurn(second, app, user, conversation.id)
        expect(second.events.filter((event) => event.type === 'error').length).toBe(seenErrors)
      } finally {
        second.close()
      }
      expect(fake.creates.length).toBe(createsBefore + 2)
    } finally {
      fake.dropEverySocket = false
      await app.close()
      await db.close()
    }
  })

  it('creates a conversation with a working directory and runs the turn there', async () => {
    const createsBefore = fake.creates.length
    const { db, app, port } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'cwd@example.com', 'Cwd')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const conversation = await createConversation(app, user, device.id, 'opencode', undefined, agentCwd)
      expect(conversation.cwd).toBe(agentCwd)

      const client = await openEvents(`http://127.0.0.1:${port}`, user, conversation.id)
      try {
        expect(await postPrompt(app, user, conversation.id, 'hello remote')).toBe(202)
        await driveHappyTurn(client, app, user, conversation.id)
        expect(client.events.some((event) => event.type === 'error')).toBe(false)
      } finally {
        client.close()
      }
      // The device session was created in the conversation's directory.
      expect(fake.creates[createsBefore]?.cwd).toBe(agentCwd)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('rejects a bad working directory at creation', async () => {
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'badcwd@example.com', 'Bad Cwd')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const local = await addDevice(app, user, { name: 'hub', kind: 'local' })

      const cases: [string, Record<string, unknown>, RegExp][] = [
        ['missing directory', { deviceId: device.id, harness: 'opencode', cwd: '/definitely/not/here' }, /does not exist/],
        ['relative path', { deviceId: device.id, harness: 'opencode', cwd: 'relative/path' }, /absolute path/],
        ['traversal', { deviceId: device.id, harness: 'opencode', cwd: '/tmp/../etc' }, /must not contain "\.\."/],
        ['local device, missing directory', { deviceId: local.id, harness: 'opencode', cwd: '/definitely/not/here' }, /does not exist/],
        ['local device, not a directory', { deviceId: local.id, harness: 'opencode', cwd: FIXTURE }, /not a directory/],
      ]
      for (const [label, payload, pattern] of cases) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/conversations',
          headers: { cookie: user.cookie },
          payload,
        })
        expect(res.statusCode, label).toBe(400)
        expect(res.json().error, label).toMatch(pattern)
      }
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('patches a conversation working directory, and clears it', async () => {
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'patchcwd@example.com', 'Patch Cwd')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const conversation = await createConversation(app, user, device.id, 'opencode')
      expect(conversation.cwd).toBeUndefined()

      const set = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: user.cookie },
        payload: { cwd: agentCwd },
      })
      expect(set.statusCode).toBe(200)
      expect((set.json() as Conversation).cwd).toBe(agentCwd)

      const bad = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: user.cookie },
        payload: { cwd: '/definitely/not/here' },
      })
      expect(bad.statusCode).toBe(400)
      expect(bad.json().error).toMatch(/does not exist/)

      const cleared = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: user.cookie },
        payload: { cwd: null },
      })
      expect(cleared.statusCode).toBe(200)
      expect((cleared.json() as Conversation).cwd).toBeUndefined()

      const empty = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: user.cookie },
        payload: {},
      })
      expect(empty.statusCode).toBe(400)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('fails conversation creation when the device has no agent', async () => {
    const createsBefore = fake.creates.length
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'noagent@example.com', 'No Agent')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      fake.agentAvailable = false
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/conversations',
          headers: { cookie: user.cookie },
          payload: { deviceId: device.id, harness: 'opencode' },
        })
        expect(res.statusCode).toBe(400)
        expect(res.json().error).toMatch(/not available on device/)
        expect(res.json().error).toMatch(/not installed/)
        expect(fake.creates.length).toBe(createsBefore)
      } finally {
        fake.agentAvailable = true
      }
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('reports agent health per device', async () => {
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'health@example.com', 'Health')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const local = await addDevice(app, user, { name: 'hub', kind: 'local' })

      const ok = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/health`,
        headers: { cookie: user.cookie },
      })
      expect(ok.statusCode).toBe(200)
      expect(ok.json()).toMatchObject({ deviceId: device.id, agentAvailable: true })

      fake.agentAvailable = false
      try {
        // A different org sees a fresh probe (the health cache is per org),
        // so register a second user for the unavailable reading.
        const user2 = await registerUser(app, 'health2@example.com', 'Health 2')
        const device2 = await addDevice(app, user2, {
          name: 'mini',
          kind: 'open-terminal',
          baseUrl: fake.baseUrl,
          token: FAKE_TOKEN,
        })
        const down = await app.inject({
          method: 'GET',
          url: `/api/devices/${device2.id}/health`,
          headers: { cookie: user2.cookie },
        })
        expect(down.statusCode).toBe(200)
        expect(down.json()).toMatchObject({ deviceId: device2.id, agentAvailable: false })
        expect(typeof down.json().error).toBe('string')
        // The computer answered, so it is online even though its agent cannot run.
        const listed = await app.inject({ method: 'GET', url: '/api/devices', headers: { cookie: user2.cookie } })
        expect(JSON.stringify(listed.json())).toContain('"status":"online"')
      } finally {
        fake.agentAvailable = true
      }

      const localHealth = await app.inject({
        method: 'GET',
        url: `/api/devices/${local.id}/health`,
        headers: { cookie: user.cookie },
      })
      expect(localHealth.statusCode).toBe(400)

      const missing = await app.inject({
        method: 'GET',
        url: '/api/devices/does-not-exist/health',
        headers: { cookie: user.cookie },
      })
      expect(missing.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('Claude and Codex', () => {
  let agentCwd: string
  let fake: FakeAgentServer
  let ctx: TestContext

  beforeAll(async () => {
    agentCwd = await mkdtemp(join(tmpdir(), 'morehelm-owner-agents-'))
    fake = await startFakeAgentServer(agentCwd)
  })
  afterAll(async () => {
    await fake.close()
    await rm(agentCwd, { recursive: true, force: true })
  })
  afterEach(async () => {
    await ctx?.app.close()
    fake.scenario = 'happy'
    fake.extraAgents = ['acp-claude', 'acp-codex']
  })

  async function setup() {
    ctx = await buildMoreHelm()
    const owner = await registerUser(ctx.app, 'owner@example.com', 'Owner')
    const device = await addDevice(ctx.app, owner, {
      name: 'Shared computer',
      kind: 'open-terminal',
      baseUrl: fake.baseUrl,
      token: fake.token,
    })
    return { owner, device }
  }

  const create = (user: TestUser, payload: Record<string, unknown>) =>
    ctx.app.inject({ method: 'POST', url: '/api/conversations', headers: { cookie: user.cookie }, payload })

  const get = (user: TestUser, url: string) =>
    ctx.app.inject({ method: 'GET', url, headers: { cookie: user.cookie } })

  async function turn(user: TestUser, conversationId: string): Promise<StreamEvent[]> {
    const client = await openEvents(`http://127.0.0.1:${ctx.port}`, user, conversationId)
    expect(await postPrompt(ctx.app, user, conversationId, 'hello')).toBe(202)
    await waitFor(() => client.events.find((event) => event.type === 'done'))
    client.close()
    await client.done
    return client.events
  }

  const reply = (events: StreamEvent[]) =>
    events.flatMap((event) => (event.type === 'message.delta' ? [event.text] : [])).join('')

  it.each([
    ['claude', {}, { mode: 'default' }],
    ['claude', { planMode: true }, { mode: 'plan' }],
    ['codex', {}, { mode: 'read-only', collaboration_mode: 'default' }],
    ['codex', { planMode: true }, { mode: 'read-only', collaboration_mode: 'plan' }],
  ])('sets %s %o so it asks before acting', async (harness, extra, expected) => {
    const { owner, device } = await setup()
    fake.scenario = 'report-mode'
    const res = await create(owner, { deviceId: device.id, harness, ...extra })
    expect(res.statusCode).toBe(200)
    const events = await turn(owner, (res.json() as Conversation).id)
    expect(fake.creates.at(-1)?.provider).toBe(`acp-${harness}`)
    expect(JSON.parse(reply(events))).toEqual(expected)
  })

  it('does not send the prompt when the agent cannot be made to ask', async () => {
    const { owner, device } = await setup()
    fake.scenario = 'no-mode'
    const res = await create(owner, { deviceId: device.id, harness: 'claude' })
    const events = await turn(owner, (res.json() as Conversation).id)
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      message: expect.stringContaining('ask before acting'),
    })
    expect(reply(events)).toBe('')
  })

  it('takes the agents’ own model ids, which name no provider', async () => {
    const { owner, device } = await setup()
    fake.scenario = 'report-mode'
    const res = await create(owner, { deviceId: device.id, harness: 'claude', model: 'sonnet' })
    expect(res.json()).toMatchObject({ model: 'sonnet' })
    const patched = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/conversations/${(res.json() as Conversation).id}`,
      headers: { cookie: owner.cookie },
      payload: { model: 'claude-opus-5[1m]' },
    })
    expect(patched.json()).toMatchObject({ model: 'claude-opus-5[1m]' })
    // Still not anything at all, and OpenCode still names its provider.
    expect((await create(owner, { deviceId: device.id, harness: 'claude', model: 'a b' })).statusCode).toBe(400)
    expect((await create(owner, { deviceId: device.id, harness: 'opencode', model: 'sonnet' })).statusCode).toBe(400)
  })

  it('leaves plan mode to the agent and refuses what it asks to run', async () => {
    const { owner, device } = await setup()
    fake.scenario = 'owner-bash'
    const res = await create(owner, { deviceId: device.id, harness: 'claude', planMode: true })
    const events = await turn(owner, (res.json() as Conversation).id)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    expect(events.filter((event) => event.type === 'permission.request')).toEqual([])
    expect(reply(events)).toBe('permission cancelled')
  })

  it('shows the plan Claude made, and does not let it start on it', async () => {
    const { owner, device } = await setup()
    fake.scenario = 'owner-plan'
    const res = await create(owner, { deviceId: device.id, harness: 'claude', planMode: true })
    expect(reply(await turn(owner, (res.json() as Conversation).id))).toBe('1. Add x. permission cancelled')
  })

  it('shows what a Codex file change would do before it is approved', async () => {
    const { owner, device } = await setup()
    fake.scenario = 'owner-codex-edit'
    const res = await create(owner, { deviceId: device.id, harness: 'codex' })
    const id = (res.json() as Conversation).id
    const client = await openEvents(`http://127.0.0.1:${ctx.port}`, owner, id)
    expect(await postPrompt(ctx.app, owner, id, 'hello')).toBe(202)
    const ask = await waitFor(() => client.events.find((event) => event.type === 'permission.request'))
    const args = { filePath: '/work/a.txt', oldString: 'a', newString: 'b' }
    expect(ask).toMatchObject({ args })
    if (ask.type === 'permission.request') await postPermission(ctx.app, owner, id, ask.id, 'allow_once')
    await waitFor(() => client.events.find((event) => event.type === 'done'))
    expect(client.events.find((event) => event.type === 'tool.call')).toMatchObject({ name: 'edit', args })
    client.close()
    await client.done
  })

  it('lets a chat start when listing models failed, but not where the agent is not set up', async () => {
    const { owner, device } = await setup()
    clearAgentHealthCache()
    fake.scenario = 'slow-discovery'
    expect((await create(owner, { deviceId: device.id, harness: 'claude' })).statusCode).toBe(200)
    clearAgentHealthCache()
    fake.extraAgents = []
    expect((await create(owner, { deviceId: device.id, harness: 'claude' })).statusCode).toBe(400)
    clearAgentHealthCache()
  })

  it('lists the agents and their models for the owner', async () => {
    const { owner, device } = await setup()
    fake.extraAgents = ['acp-claude']
    expect((await get(owner, `/api/devices/${device.id}/agents`)).json()).toEqual({
      agents: [{ harness: 'claude', available: true }],
    })
    const listed = (await get(owner, `/api/devices/${device.id}/providers?harness=claude`)).json()
    expect(listed.providers).toEqual([
      { id: 'claude', name: 'Claude', available: true, models: [{ id: 'sonnet', name: 'Sonnet' }] },
    ])
  })

  it('keeps them for the owner of a computer other people use', async () => {
    const { owner, device } = await setup()
    const mine = (await create(owner, { deviceId: device.id, harness: 'claude' })).json() as Conversation
    const guest = await registerUser(ctx.app, 'guest@example.com', 'Guest')
    const now = new Date().toISOString()
    // Same workspace, with the widest grant there is.
    await ctx.db.run('UPDATE memberships SET org_id = $1 WHERE user_id = $2', [owner.orgId, guest.id])
    await ctx.db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ('grant-1', $1, $2, $3, $4, 'full', 'test', $5, $6, $6)`,
      [owner.orgId, device.id, guest.id, owner.id, new Date(Date.now() + 3_600_000).toISOString(), now],
    )
    expect((await create(guest, { deviceId: device.id, harness: 'opencode' })).statusCode).toBe(200)
    for (const harness of ['claude', 'codex']) {
      expect((await create(guest, { deviceId: device.id, harness })).statusCode).toBe(403)
      expect((await get(guest, `/api/devices/${device.id}/providers?harness=${harness}`)).statusCode).toBe(403)
    }
    expect((await get(guest, `/api/devices/${device.id}/agents`)).json()).toEqual({ agents: [] })
    for (const url of ['/api/ephemeral/conversations', '/api/scheduled-tasks']) {
      const res = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { cookie: guest.cookie },
        payload: { deviceId: device.id, harness: 'claude', name: 'x', prompt: 'x', cron: '0 3 * * *', timezone: 'UTC' },
      })
      expect([url, res.statusCode]).toEqual([url, 403])
    }
    // The run itself checks too, whatever got a chat bound to the agent.
    await ctx.db.run('UPDATE conversations SET user_id = $1 WHERE id = $2', [guest.id, mine.id])
    const creates = fake.creates.length
    expect(await postPrompt(ctx.app, guest, mine.id, 'hello')).toBe(403)
    expect(fake.creates.length).toBe(creates)
    // Nor may somebody else send into the owner's chat.
    await ctx.db.run('UPDATE conversations SET user_id = $1 WHERE id = $2', [owner.id, mine.id])
    expect(await postPrompt(ctx.app, guest, mine.id, 'hello')).toBe(404)
  })

  const patch = (user: TestUser, id: string, payload: Record<string, unknown>) =>
    ctx.app.inject({ method: 'PATCH', url: `/api/conversations/${id}`, headers: { cookie: user.cookie }, payload })

  async function say(user: TestUser, id: string, text: string): Promise<string> {
    expect(await postPrompt(ctx.app, user, id, text)).toBe(202)
    // Opened after sending, so what is replayed is this run and not the last one.
    const client = await openEvents(`http://127.0.0.1:${ctx.port}`, user, id)
    await waitFor(() => client.events.find((event) => event.type === 'done'))
    client.close()
    await client.done
    const messages = (await get(user, `/api/conversations/${id}/messages`)).json() as ChatMessage[]
    return messages.at(-1)!.content
  }

  it('switches the agent mid-chat and hands it the earlier messages', async () => {
    const { owner, device } = await setup()
    fake.scenario = 'echo'
    const id = ((await create(owner, { deviceId: device.id, harness: 'opencode' })).json() as Conversation).id
    expect(await say(owner, id, 'please add a login page')).not.toContain('[Earlier messages of this chat')

    const switched = await patch(owner, id, { harness: 'claude' })
    expect(switched.json()).toMatchObject({ harness: 'claude' })
    expect(switched.json().model ?? null).toBeNull()
    const note = ((await get(owner, `/api/conversations/${id}/messages`)).json() as ChatMessage[]).at(-1)!
    expect(note).toMatchObject({ role: 'system', toolName: 'switch_agent' })
    expect(note.content).toContain('Switched from OpenCode to Claude')

    const first = await say(owner, id, 'now add a logout button')
    expect(fake.creates.at(-1)?.provider).toBe('acp-claude')
    expect(first).toContain('[Earlier messages of this chat')
    expect(first).toContain('please add a login page')
    expect(first).not.toContain('Switched from')
    // A warm session has them already.
    expect(await say(owner, id, 'and a test')).not.toContain('[Earlier messages of this chat')
    // A cold one does not, so it is handed them again.
    expect((await patch(owner, id, { approvalMode: 'auto_edits' })).statusCode).toBe(200)
    expect(await say(owner, id, 'again')).toContain('now add a logout button')

    // And back: OpenCode gets what Claude did too.
    expect((await patch(owner, id, { harness: 'opencode' })).statusCode).toBe(200)
    expect(await say(owner, id, 'thanks')).toContain('now add a logout button')
    expect(fake.creates.at(-1)?.provider).toBe('opencode')
  })

  it('hands earlier messages to an unswitched OpenCode chat on cold session start', async () => {
    const { owner, device } = await setup()
    fake.scenario = 'echo'
    const id = ((await create(owner, { deviceId: device.id, harness: 'opencode' })).json() as Conversation).id

    // Turn 1: no earlier messages yet.
    expect(await say(owner, id, 'remember keyword cobalt-42')).not.toContain('[Earlier messages of this chat')
    const createsAfterFirst = fake.creates.length

    // Turn 2: warm session already holds history, so no handover is prepended.
    expect(await say(owner, id, 'warm follow-up')).not.toContain('[Earlier messages of this chat')
    expect(fake.creates.length).toBe(createsAfterFirst)

    // Cold session start (e.g. after idle expiry or session pool miss) without ever switching agents.
    expect((await patch(owner, id, { approvalMode: 'auto_edits' })).statusCode).toBe(200)
    const afterCold = await say(owner, id, 'what was the keyword?')
    expect(fake.creates.length).toBe(createsAfterFirst + 1)
    expect(afterCold).toContain('[Earlier messages of this chat')
    expect(afterCold).toContain('remember keyword cobalt-42')
    expect(afterCold).toContain('warm follow-up')

    // Subsequent warm turn on the recovered OpenCode session skips handover again.
    expect(await say(owner, id, 'one more warm turn')).not.toContain('[Earlier messages of this chat')
  })

  it('sends compact delta_since_target_last_seen handoffs on warm A->B->A switches without repeating earlier turns', async () => {
    const { owner, device } = await setup()
    fake.scenario = 'echo'
    const id = ((await create(owner, { deviceId: device.id, harness: 'opencode' })).json() as Conversation).id

    // Turn 1 on A (opencode).
    expect(await say(owner, id, 'alpha-turn-1')).not.toContain('[Earlier messages of this chat')
    const createsAfterA1 = fake.creates.length

    // Switch A -> B (claude): cold start on B receives Turn 1.
    expect((await patch(owner, id, { harness: 'claude' })).statusCode).toBe(200)
    const b1 = await say(owner, id, 'beta-turn-2')
    expect(b1).toContain('[Earlier messages of this chat')
    expect(b1).toContain('alpha-turn-1')
    const createsAfterB1 = fake.creates.length
    expect(createsAfterB1).toBe(createsAfterA1 + 1)

    // Switch back B -> A (opencode): receives compact delta_since_target_last_seen
    // carrying B's turns without repeating A's earlier User/Assistant turns!
    expect((await patch(owner, id, { harness: 'opencode' })).statusCode).toBe(200)
    const a2 = await say(owner, id, 'alpha-turn-3')
    expect(fake.creates.at(-1)?.provider).toBe('opencode')
    expect(a2).toContain('[Delta updates since this agent')
    const deltaStart = a2.indexOf('[Delta updates since this agent')
    const deltaEnd = a2.indexOf('[End of earlier messages]', deltaStart)
    const deltaBlock = a2.slice(deltaStart, deltaEnd)
    const deltaParts = deltaBlock.split('\n\n')
    expect(deltaParts[1]).toBe('User: beta-turn-2')

    // Subsequent warm turn on A has no new external messages, so zero handover is sent.
    const a3 = await say(owner, id, 'alpha-turn-4')
    expect(a3).not.toContain('[Delta updates since this agent')
    expect(a3).not.toContain('[Earlier messages of this chat')

    // Same-harness cold restart (config change, no switch since A's watermark) falls back to full handover.
    expect((await patch(owner, id, { approvalMode: 'auto_edits' })).statusCode).toBe(200)
    const a4 = await say(owner, id, 'alpha-turn-5')
    expect(a4).toContain('[Earlier messages of this chat')
    expect(a4).toContain('alpha-turn-1')
    expect(a4).toContain('alpha-turn-4')
  })

  it('refuses a switch during a run, and to anybody but the owner of the computer', async () => {
    const { owner, device } = await setup()
    const id = ((await create(owner, { deviceId: device.id, harness: 'opencode' })).json() as Conversation).id
    fake.scenario = 'cancel'
    expect(await postPrompt(ctx.app, owner, id, 'hello')).toBe(202)
    expect((await patch(owner, id, { harness: 'claude' })).statusCode).toBe(409)
    expect(await postCancel(ctx.app, owner, id)).toBe(200)

    const guest = await registerUser(ctx.app, 'guest@example.com', 'Guest')
    await ctx.db.run('UPDATE memberships SET org_id = $1 WHERE user_id = $2', [owner.orgId, guest.id])
    // Somebody else's chat.
    expect((await patch(guest, id, { harness: 'claude' })).statusCode).toBe(404)
    // Their own chat, on a computer they only have a grant for.
    const now = new Date().toISOString()
    await ctx.db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ('grant-2', $1, $2, $3, $4, 'full', 'test', $5, $6, $6)`,
      [owner.orgId, device.id, guest.id, owner.id, new Date(Date.now() + 3_600_000).toISOString(), now],
    )
    const theirs = ((await create(guest, { deviceId: device.id, harness: 'opencode' })).json() as Conversation).id
    for (const harness of ['claude', 'codex']) {
      expect((await patch(guest, theirs, { harness })).statusCode).toBe(403)
    }
    expect((await patch(owner, id, { harness: 'mock' })).statusCode).toBe(400)
    expect((await patch(owner, id, { harness: ['claude'] })).statusCode).toBe(400)
  })

  it('shows the plan the agent reports to the owner of the computer only', async () => {
    const { owner, device } = await setup()
    const url = `/api/devices/${device.id}/plan-usage?harness=claude`
    expect((await get(owner, url)).json()).toEqual({ usage: null })
    fake.scenario = 'echo'
    const id = ((await create(owner, { deviceId: device.id, harness: 'claude' })).json() as Conversation).id
    const events = await turn(owner, id)
    expect(JSON.stringify(events.filter((event) => event.type !== 'message.delta'))).not.toContain('five_hour')
    expect((await get(owner, url)).json().usage.meters).toEqual([
      { label: '5-hour limit', usedPercent: 40, resetsAt: '2030-01-01T00:00:00.000Z' },
    ])
    const guest = await registerUser(ctx.app, 'guest@example.com', 'Guest')
    await ctx.db.run('UPDATE memberships SET org_id = $1 WHERE user_id = $2', [owner.orgId, guest.id])
    expect((await get(guest, url)).statusCode).toBe(404)
  })

  it('runs them only on a paired computer', async () => {
    await setup()
    expect(() => createHarness('claude')).toThrow(/paired computer/)
  })
})
