/**
 * Wave 9A tests: Google Gemini CLI (`gemini --acp`) as a first-class owner-only
 * agent alongside Claude and Codex, plus rich subscription status discovery
 * (`GET /api/devices/:deviceId/agents?includeAll=1`).
 */
import { spawn, type ChildProcess } from 'node:child_process'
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
import {
  OWNER_AGENTS,
  isOwnerAgent,
  type ChatMessage,
  type Conversation,
  type Device,
  type DeviceAgentStatus,
  type StreamEvent,
} from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { clearAgentHealthCache } from '../src/device/agent-health.js'
import type { AcpSession } from '../src/acp/acp.js'
import { createAcpSessionPool } from '../src/acp/session-pool.js'
import { createHarness } from '../src/harness.js'
import { clearPlanUsageCache } from '../src/plan-usage.js'
import { createRunRegistry } from '../src/runs.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes, CONVERSATION_HARNESSES } from '../src/routes/conversations.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerProviderRoutes } from '../src/routes/providers.js'
import { registerEphemeralRoutes } from '../src/routes/ephemeral.js'
import { registerScheduledTaskRoutes } from '../src/routes/scheduled-tasks.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const FAKE_TOKEN = 'fake-gemini-ot-token'
const TEST_SECRET = '62'.repeat(32)

interface FakeAgentRecord {
  id: string
  provider: string
  owner: string
  chat: string
  child: ChildProcess
  peer: WebSocket | null
  output: Array<{ sequence: number; data: string }>
  nextInputSeq: number
  nextOutputSeq: number
}

interface FakeGeminiOtServer {
  baseUrl: string
  creates: Array<{ provider: string; chat: string }>
  scenario: string
  configuredProviders: Record<
    string,
    { available: boolean; models: Array<{ id: string; name: string }>; error?: string }
  >
  close(): Promise<void>
}

async function startFakeGeminiOtServer(cwd: string): Promise<FakeGeminiOtServer> {
  const sessions = new Map<string, FakeAgentRecord>()
  const children = new Set<ChildProcess>()
  const creates: Array<{ provider: string; chat: string }> = []
  const state: FakeGeminiOtServer = {
    baseUrl: '',
    creates,
    scenario: 'echo',
    configuredProviders: {
      opencode: {
        available: true,
        models: [{ id: 'anthropic/claude-test', name: 'Claude Test' }],
      },
      'acp-claude': {
        available: true,
        models: [
          { id: 'default', name: 'Default' },
          { id: 'sonnet', name: 'Sonnet' },
        ],
      },
      'acp-gemini': {
        available: true,
        models: [
          { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
          { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
        ],
      },
    },
    close: async () => {
      for (const ws of wss.clients) ws.terminate()
      wss.close()
      for (const child of children) child.kill('SIGKILL')
      children.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c as Buffer))
    return Buffer.concat(chunks).toString('utf8')
  }
  const hdr = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (hdr(req.headers.authorization) !== `Bearer ${FAKE_TOKEN}`) {
        return sendJson(res, 401, { detail: 'Unauthorized' })
      }
      if (req.method === 'GET' && url.pathname === '/agents') {
        const wanted = url.searchParams.get('provider') ?? 'opencode'
        const cfg = state.configuredProviders[wanted]
        if (!cfg) return sendJson(res, 400, { detail: 'Unknown agent provider' })
        const name =
          wanted === 'acp-claude'
            ? 'Claude'
            : wanted === 'acp-codex'
              ? 'Codex'
              : wanted === 'acp-gemini'
                ? 'Gemini'
                : 'OpenCode'
        return sendJson(res, 200, {
          protocol_version: 1,
          agents: [
            {
              id: wanted,
              name,
              available: cfg.available,
              models: cfg.models,
              ...(cfg.error ? { error: cfg.error } : {}),
            },
          ],
        })
      }
      if (req.method === 'GET' && url.pathname === '/files/list') {
        return sendJson(res, 200, { dir: cwd, writable: true, entries: [] })
      }
      const createMatch = /^\/agents\/([^/]+)\/sessions$/.exec(url.pathname)
      if (req.method === 'POST' && createMatch) {
        const provider = decodeURIComponent(createMatch[1]!)
        if (!state.configuredProviders[provider]) {
          return sendJson(res, 404, { detail: 'Unknown agent provider' })
        }
        const owner = hdr(req.headers['x-user-id']) ?? ''
        const chat = hdr(req.headers['x-session-id']) ?? ''
        const body = JSON.parse((await readBody(req)) || '{}') as { request_id?: string }
        const id = randomBytes(6).toString('hex')
        const extra = provider === 'opencode' ? [] : [`--agent=${provider.slice('acp-'.length)}`]
        const child = spawn(process.execPath, [FIXTURE, `--scenario=${state.scenario}`, ...extra], {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        children.add(child)
        const rec: FakeAgentRecord = {
          id,
          provider,
          owner,
          chat,
          child,
          peer: null,
          output: [],
          nextInputSeq: 0,
          nextOutputSeq: 0,
        }
        sessions.set(id, rec)
        creates.push({ provider, chat })
        let buf = ''
        child.stdout?.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8')
          for (;;) {
            const nl = buf.indexOf('\n')
            if (nl === -1) break
            // Forward each stdout line verbatim including its trailing newline.
            const line = buf.slice(0, nl + 1)
            buf = buf.slice(nl + 1)
            if (!line.trim()) continue
            rec.nextOutputSeq += 1
            rec.output.push({ sequence: rec.nextOutputSeq, data: line })
            if (rec.peer && rec.peer.readyState === WebSocket.OPEN) {
              rec.peer.send(JSON.stringify({ type: 'output', sequence: rec.nextOutputSeq, data: line }))
            }
          }
        })
        child.stderr?.on('data', () => undefined)
        child.on('exit', (code) => {
          children.delete(child)
          if (rec.peer && rec.peer.readyState === WebSocket.OPEN) {
            rec.peer.send(JSON.stringify({ type: 'exit', code: code ?? 0 }))
          }
        })
        return sendJson(res, 200, {
          id,
          provider,
          cwd,
          request_id: body.request_id ?? '',
          protocol_version: 1,
        })
      }
      const delMatch = /^\/agents\/sessions\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'DELETE' && delMatch) {
        const sid = decodeURIComponent(delMatch[1]!)
        const rec = sessions.get(sid)
        if (rec) {
          rec.child.kill('SIGKILL')
          sessions.delete(sid)
        }
        return sendJson(res, 200, { ok: true })
      }
      return sendJson(res, 404, { detail: 'not found' })
    })()
  })

  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const match = /^\/agents\/sessions\/([^/]+)\/connect$/.exec(url.pathname)
    if (!match) return socket.destroy()
    const rec = sessions.get(decodeURIComponent(match[1]!))
    if (!rec) return socket.destroy()
    wss.handleUpgrade(req, socket, head, (ws) => {
      rec.peer = ws
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString()) as Record<string, unknown>
        if (frame.type === 'auth') {
          const cursor =
            typeof frame.cursor === 'number' && Number.isFinite(frame.cursor)
              ? Math.trunc(frame.cursor)
              : 0
          for (const item of rec.output) {
            if (item.sequence > cursor && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'output', sequence: item.sequence, data: item.data }))
            }
          }
          return
        }
        if (frame.type === 'input' && typeof frame.data === 'string') {
          const seq = Number(frame.sequence)
          if (seq > rec.nextInputSeq) {
            rec.nextInputSeq = seq
            rec.child.stdin?.write(`${frame.data.replace(/\n$/, '')}\n`)
          }
          ws.send(JSON.stringify({ type: 'ack', sequence: seq }))
        }
      })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  state.baseUrl = `http://127.0.0.1:${port}`
  return state
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

async function openSseUntilDone(
  baseUrl: string,
  cookieHeader: string,
  conversationId: string,
): Promise<StreamEvent[]> {
  const res = await fetch(`${baseUrl}/api/conversations/${conversationId}/events`, {
    headers: { cookie: cookieHeader },
  })
  expect(res.status).toBe(200)
  const events: StreamEvent[] = []
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    for (;;) {
      const idx = buf.indexOf('\n\n')
      if (idx === -1) break
      const chunk = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const dataLine = chunk
        .split('\n')
        .find((line) => line.startsWith('data:'))
        ?.slice(5)
        .trim()
      if (!dataLine) continue
      const ev = JSON.parse(dataLine) as StreamEvent
      events.push(ev)
      if (ev.type === 'done' || ev.type === 'error') {
        await reader.cancel().catch(() => undefined)
        return events
      }
    }
  }
  return events
}

describe('Wave 9A: Gemini CLI owner agent and rich subscription discovery', () => {
  let agentCwd: string
  let fake: FakeGeminiOtServer
  let db: Db
  let app: FastifyInstance
  let runs: ReturnType<typeof createRunRegistry>
  let port: number

  beforeAll(async () => {
    agentCwd = await mkdtemp(join(tmpdir(), 'morehelm-gemini-owner-'))
    fake = await startFakeGeminiOtServer(agentCwd)
  })

  afterAll(async () => {
    await fake.close()
    await rm(agentCwd, { recursive: true, force: true })
  })

  beforeEach(async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    resetRateLimits()
    clearAgentHealthCache()
    clearPlanUsageCache()
    fake.creates.length = 0
    fake.scenario = 'echo'
    fake.configuredProviders = {
      opencode: {
        available: true,
        models: [{ id: 'anthropic/claude-test', name: 'Claude Test' }],
      },
      'acp-claude': {
        available: true,
        models: [
          { id: 'default', name: 'Default' },
          { id: 'sonnet', name: 'Sonnet' },
        ],
      },
      'acp-gemini': {
        available: true,
        models: [
          { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
          { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
        ],
      },
    }

    db = await createTestDb()
    app = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    runs = createRunRegistry()
    const pool = createAcpSessionPool<AcpSession>({ sweepIntervalMs: 0 })
    registerAuthRoutes(app, db)
    registerDeviceRoutes(app, db)
    registerConversationRoutes(app, db, { runs, acpSessionPool: pool })
    const chat = registerChatRoutes(app, db, { runs, acpSessionPool: pool })
    registerProviderRoutes(app, db, {
      acpSessionPool: pool,
      probePlanUsage: async ({ harness }) => ({
        pools: [
          {
            poolId: harness,
            label: 'Daily limit',
            meters: [
              {
                meterId: 'primary',
                label: 'Daily quota',
                usedPercent: 25,
                resetsAt: '2030-01-02T00:00:00.000Z',
              },
            ],
          },
        ],
      }),
    })
    registerEphemeralRoutes(app, db)
    registerScheduledTaskRoutes(app, db, { startRun: chat.startRun, runs })
    await app.listen({ host: '127.0.0.1', port: 0 })
    port = (app.server.address() as AddressInfo).port
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  async function registerUser(email: string, name: string): Promise<TestUser> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!' },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { user: { id: string }; org: { id: string } }
    return {
      id: body.user.id,
      orgId: body.org.id,
      cookie: `${res.cookies[0]!.name}=${res.cookies[0]!.value}`,
    }
  }

  async function seedDevice(owner: TestUser): Promise<Device> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: owner.cookie },
      payload: {
        name: 'Alice Workstation',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      },
    })
    expect(res.statusCode).toBe(200)
    return res.json() as Device
  }

  it('registers gemini in OWNER_AGENTS, isOwnerAgent, and CONVERSATION_HARNESSES, and requires a paired computer', () => {
    expect(isOwnerAgent('gemini')).toBe(true)
    expect(CONVERSATION_HARNESSES).toContain('gemini')
    expect(OWNER_AGENTS.gemini).toEqual({
      name: 'Gemini',
      provider: 'acp-gemini',
      signIn: 'gemini',
      installHint: 'npm install -g @google/gemini-cli',
    })
    expect(() => createHarness('gemini')).toThrow(/paired computer/)
  })

  it('supports GET /api/devices/:deviceId/agents default and ?includeAll=1 rich subscription status', async () => {
    const owner = await registerUser('alice-gem@example.com', 'Alice')
    const device = await seedDevice(owner)

    // Default call stays backward-compatible (returns only configured agents).
    const defaultRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/agents`,
      headers: { cookie: owner.cookie },
    })
    expect(defaultRes.statusCode).toBe(200)
    expect(defaultRes.json()).toEqual({
      agents: [
        { harness: 'claude', available: true },
        { harness: 'gemini', available: true },
      ],
    })

    // Configure codex as installed but not signed in (0 models + auth error), keep claude & gemini ready.
    fake.configuredProviders['acp-codex'] = {
      available: false,
      models: [],
      error: 'Not signed in',
    }
    // Remove acp-claude to verify unconfigured state as well.
    delete fake.configuredProviders['acp-claude']

    const allRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/agents?includeAll=1`,
      headers: { cookie: owner.cookie },
    })
    expect(allRes.statusCode).toBe(200)
    const agents = (allRes.json() as { agents: DeviceAgentStatus[] }).agents
    expect(agents.map((a) => a.id)).toEqual(['claude', 'codex', 'gemini'])

    expect(agents[0]).toMatchObject({
      id: 'claude',
      harness: 'claude',
      name: 'Claude',
      provider: 'acp-claude',
      configured: false,
      available: false,
      signedIn: false,
      modelsCount: 0,
      signInCommand: 'claude',
      installHint: 'npm install -g @anthropic-ai/claude-code',
    })
    expect(agents[1]).toMatchObject({
      id: 'codex',
      harness: 'codex',
      name: 'Codex',
      provider: 'acp-codex',
      configured: true,
      available: false,
      signedIn: false,
      modelsCount: 0,
      signInCommand: 'codex login',
      installHint: 'npm install -g @openai/codex',
      error: 'Not signed in',
    })
    expect(agents[2]).toMatchObject({
      id: 'gemini',
      harness: 'gemini',
      name: 'Gemini',
      provider: 'acp-gemini',
      configured: true,
      available: true,
      signedIn: true,
      modelsCount: 2,
      signInCommand: 'gemini',
      installHint: 'npm install -g @google/gemini-cli',
    })
    expect(agents[2]?.models).toEqual([
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
    ])
  })

  it('enforces strict owner-only isolation for gemini across chats, discovery, agents, plan usage, ephemeral, and scheduled tasks', async () => {
    const owner = await registerUser('owner-gem@example.com', 'Owner')
    const device = await seedDevice(owner)
    const guest = await registerUser('guest-gem@example.com', 'Guest')
    await db.run('UPDATE memberships SET org_id = $1 WHERE user_id = $2', [owner.orgId, guest.id])
    const now = new Date().toISOString()
    await db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ('grant-gem', $1, $2, $3, $4, 'full', 'shared test', $5, $6, $6)`,
      [owner.orgId, device.id, guest.id, owner.id, new Date(Date.now() + 3_600_000).toISOString(), now],
    )

    // Guest cannot discover, start, schedule, or inspect gemini on owner's device.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/conversations',
          headers: { cookie: guest.cookie },
          payload: { deviceId: device.id, harness: 'gemini' },
        })
      ).statusCode,
    ).toBe(403)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/devices/${device.id}/providers?harness=gemini`,
          headers: { cookie: guest.cookie },
        })
      ).statusCode,
    ).toBe(403)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/devices/${device.id}/agents?includeAll=1`,
          headers: { cookie: guest.cookie },
        })
      ).json(),
    ).toEqual({ agents: [] })
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/devices/${device.id}/plan-usage?harness=gemini`,
          headers: { cookie: guest.cookie },
        })
      ).statusCode,
    ).toBe(403)
    for (const url of ['/api/ephemeral/conversations', '/api/scheduled-tasks']) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { cookie: guest.cookie },
        payload: {
          deviceId: device.id,
          harness: 'gemini',
          name: 'task',
          prompt: 'hi',
          cron: '0 3 * * *',
          timezone: 'UTC',
        },
      })
      expect(res.statusCode, url).toBe(403)
    }

    // Owner CAN discover gemini models and refresh/read gemini plan usage.
    const providersRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/providers?harness=gemini`,
      headers: { cookie: owner.cookie },
    })
    expect(providersRes.statusCode).toBe(200)
    expect(providersRes.json().providers).toEqual([
      {
        id: 'gemini',
        name: 'Gemini',
        available: true,
        models: [
          { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
          { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
        ],
      },
    ])

    const refreshRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${device.id}/plan-usage/refresh`,
      headers: { cookie: owner.cookie },
      payload: { harness: 'gemini' },
    })
    expect(refreshRes.statusCode).toBe(200)
    expect(refreshRes.json().usage.meters).toEqual([
      { label: 'Daily quota', usedPercent: 25, resetsAt: '2030-01-02T00:00:00.000Z' },
    ])

    const invalidHarness = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/plan-usage?harness=opencode`,
      headers: { cookie: owner.cookie },
    })
    expect(invalidHarness.statusCode).toBe(400)
    expect(invalidHarness.json().error).toContain('gemini')
  })

  it('runs a gemini turn and supports mid-chat switching opencode -> gemini -> opencode with delta handover', async () => {
    const owner = await registerUser('switch-gem@example.com', 'Switch')
    const device = await seedDevice(owner)

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: owner.cookie },
      payload: { deviceId: device.id, harness: 'opencode' },
    })
    expect(createRes.statusCode).toBe(200)
    const conv = createRes.json() as Conversation

    const runTurn = async (text: string): Promise<string> => {
      const prompt = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/prompt`,
        headers: { cookie: owner.cookie },
        payload: { text },
      })
      expect(prompt.statusCode).toBe(202)
      await openSseUntilDone(`http://127.0.0.1:${port}`, owner.cookie, conv.id)
      const deadline = Date.now() + 5000
      while ((runs.get(conv.id) || runs.isStartReserved(conv.id)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      const msgs = (
        await app.inject({
          method: 'GET',
          url: `/api/conversations/${conv.id}/messages`,
          headers: { cookie: owner.cookie },
        })
      ).json() as ChatMessage[]
      return msgs.at(-1)!.content
    }

    // Turn 1 on OpenCode.
    const t1 = await runTurn('opencode-step-1')
    expect(t1).not.toContain('[Earlier messages of this chat')

    // Switch to Gemini: note mentions Gemini and Gemini receives Turn 1.
    const sw1 = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie: owner.cookie },
      payload: { harness: 'gemini' },
    })
    expect(sw1.statusCode).toBe(200)
    expect((sw1.json() as Conversation).harness).toBe('gemini')

    const msgsAfterSwitch = (
      await app.inject({
        method: 'GET',
        url: `/api/conversations/${conv.id}/messages`,
        headers: { cookie: owner.cookie },
      })
    ).json() as ChatMessage[]
    expect(msgsAfterSwitch.at(-1)?.content).toContain('Switched from OpenCode to Gemini')

    const t2 = await runTurn('gemini-step-2')
    expect(fake.creates.at(-1)?.provider).toBe('acp-gemini')
    expect(t2).toContain('[Earlier messages of this chat')
    expect(t2).toContain('opencode-step-1')

    // Switch back to OpenCode: receives compact delta carrying gemini-step-2!
    const sw2 = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie: owner.cookie },
      payload: { harness: 'opencode' },
    })
    expect(sw2.statusCode).toBe(200)

    const t3 = await runTurn('opencode-step-3')
    expect(fake.creates.at(-1)?.provider).toBe('opencode')
    expect(t3).toContain('[Delta updates since this agent')
    expect(t3).toContain('gemini-step-2')
  })

  it('sets gemini mode to default/plan when advertised and falls back safely without Codex collaboration_mode', async () => {
    const owner = await registerUser('mode-gem@example.com', 'Mode')
    const device = await seedDevice(owner)

    const sayOnce = async (planMode: boolean): Promise<string> => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: owner.cookie },
        payload: { deviceId: device.id, harness: 'gemini', planMode },
      })
      expect(created.statusCode).toBe(200)
      const conv = created.json() as Conversation
      const prompt = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/prompt`,
        headers: { cookie: owner.cookie },
        payload: { text: 'check mode' },
      })
      expect(prompt.statusCode).toBe(202)
      await openSseUntilDone(`http://127.0.0.1:${port}`, owner.cookie, conv.id)
      const deadline = Date.now() + 5000
      while ((runs.get(conv.id) || runs.isStartReserved(conv.id)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      const msgs = (
        await app.inject({
          method: 'GET',
          url: `/api/conversations/${conv.id}/messages`,
          headers: { cookie: owner.cookie },
        })
      ).json() as ChatMessage[]
      return msgs.at(-1)!.content
    }

    fake.scenario = 'report-mode'
    expect(JSON.parse(await sayOnce(false))).toEqual({ mode: 'default' })
    expect(JSON.parse(await sayOnce(true))).toEqual({ mode: 'plan' })
  })
})
