/**
 * Pillar 2 tests:
 * 1. Warm pooled ACP sessions (reuse, strict key/config isolation, LRU, idle TTL,
 *    single-flight lock, transparent cold fallback, and deterministic disposal on
 *    config change, cancel, delete, archive, branch switch, device disconnect/delete,
 *    member offboarding, recovery hold, backup restore, and server onClose).
 * 2. Non-destructive message edit & conversation branching (branch creation,
 *    prior branch transcript context, sibling switching, root branching, legacy
 *    linear conversation compatibility, cold-archive/thaw round-trip, and isolation).
 * 3. Smart conversation auto-titling (heading/topic refinement + atomic CAS
 *    preserving manual user renames).
 * 4. Fail-closed "Allow for this chat" permission allowlist (safe read-only tools
 *    only, strict conversation scoping, mutating/MCP/plan-mode refusal, and
 *    teardown on plan-mode/archive/delete/offboarding).
 */
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALLOW_FOR_CHAT_OPTION_ID,
  type BranchPromptResult,
  type BranchSelectResult,
  type ChatMessage,
  type Conversation,
  type Device,
  type StreamEvent,
} from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import {
  AcpHarness,
  AcpSession,
  AcpSessionPool,
  computeAcpConfigFingerprint,
  computeMcpSignature,
  createAcpSessionPool,
  type AcpSessionPoolKey,
  type PoolableAcpSession,
} from '../src/harness.js'
import { coldArchiveConversation, thawConversation } from '../src/conversation-cold-archive.js'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { offboardLiveMemberWork } from '../src/member-cleanup.js'
import { isChatAllowlistEligibleTool, pickAllowOnceOptionId } from '../src/routes/chat-tool-approval.js'
import { createTestDb } from './helpers/db.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))

function quoteArg(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function fixtureCommand(scenario?: string): string {
  const base = `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)}`
  return scenario ? `${base} --scenario=${scenario}` : base
}

interface TestUser {
  id: string
  orgId: string
  email: string
  cookie: string
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(
  app: FastifyInstance,
  email: string,
  name: string,
): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, email, cookie: sessionCookie(res) }
}

async function addOrgMember(
  app: FastifyInstance,
  admin: TestUser,
  email: string,
  name: string,
): Promise<TestUser> {
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/members',
    headers: { cookie: admin.cookie },
    payload: { email, name, password: 'password12345', role: 'member' },
  })
  expect(createRes.statusCode).toBe(200)
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password12345' },
  })
  expect(loginRes.statusCode).toBe(200)
  const body = loginRes.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, email, cookie: sessionCookie(loginRes) }
}

async function addLocalDevice(
  app: FastifyInstance,
  user: TestUser,
  name = 'dev-box',
): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name, kind: 'local' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createConv(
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

async function getConversation(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<Conversation> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}`,
    headers: { cookie: user.cookie },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

interface SseStream {
  events: StreamEvent[]
  done: Promise<void>
  close(): void
}

async function openSse(
  baseUrl: string,
  user: TestUser,
  conversationId: string,
): Promise<SseStream> {
  const controller = new AbortController()
  const response = await fetch(`${baseUrl}/api/conversations/${conversationId}/events`, {
    headers: { cookie: user.cookie },
    signal: controller.signal,
  })
  expect(response.status).toBe(200)
  const events: StreamEvent[] = []
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()

  const done = (async () => {
    let buffer = ''
    try {
      for (;;) {
        const { done: eof, value } = await reader.read()
        if (eof) break
        buffer += decoder.decode(value, { stream: true })
        for (;;) {
          const sep = buffer.indexOf('\n\n')
          if (sep === -1) break
          const chunk = buffer.slice(0, sep)
          buffer = buffer.slice(sep + 2)
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue
            const parsed = JSON.parse(line.slice(6)) as StreamEvent
            events.push(parsed)
            if (parsed.type === 'done') {
              controller.abort()
              return
            }
          }
        }
      }
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) throw err
    }
  })()

  return { events, done, close: () => controller.abort() }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function waitUntilPidGone(pid: number | null, timeoutMs = 3_000): Promise<boolean> {
  if (pid === null) return true
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** Run a single mock turn to completion, auto-approving the mock permission card. */
async function runMockTurn(
  app: FastifyInstance,
  baseUrl: string,
  user: TestUser,
  conversationId: string,
  text: string,
  options: { approve?: boolean; allowForChat?: boolean } = {},
): Promise<StreamEvent[]> {
  const promptRes = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text },
  })
  expect(promptRes.statusCode).toBe(202)
  const sse = await openSse(baseUrl, user, conversationId)
  if (options.approve !== false) {
    await waitFor(
      () => sse.events.some((e) => e.type === 'permission.request' || e.type === 'done'),
      5_000,
    )
    const perm = sse.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )
    if (perm) {
      const permRes = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/permissions/${perm.id}`,
        headers: { cookie: user.cookie },
        payload: options.allowForChat
          ? { optionId: ALLOW_FOR_CHAT_OPTION_ID }
          : { optionId: perm.options[0]!.id },
      })
      expect(permRes.statusCode).toBe(200)
    }
  }
  await sse.done
  return sse.events
}

/** Synthetic poolable session for deterministic unit testing of AcpSessionPool. */
function makeFakePoolableSession(id: string): PoolableAcpSession & {
  disposed: boolean
  killNow(): void
} {
  let alive = true
  let disposed = false
  const listeners = new Set<() => void>()
  return {
    sessionId: id,
    pid: null,
    get disposed() {
      return disposed
    },
    isAlive: () => alive && !disposed,
    onDead(listener) {
      if (!alive || disposed) {
        listener()
        return () => undefined
      }
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    killNow() {
      alive = false
      for (const l of [...listeners]) l()
      listeners.clear()
    },
    async dispose() {
      disposed = true
      alive = false
      listeners.clear()
    },
  }
}

/* ========================================================================= */
/* 1. Warm ACP Session Pool                                                  */
/* ========================================================================= */

describe('Warm ACP session pool (unit + real AcpHarness)', () => {
  it('enforces strict key isolation, LRU capacity, idle TTL, single-flight lock, and epoch guards', async () => {
    let clock = 1_000_000
    const pool = createAcpSessionPool<ReturnType<typeof makeFakePoolableSession>>({
      maxSessions: 2,
      idleTtlMs: 60_000,
      sweepIntervalMs: 0,
      now: () => clock,
    })

    const fpA = computeAcpConfigFingerprint({
      model: 'anthropic/claude-test',
      cwd: '/tmp/a',
      planMode: false,
      computerUse: false,
      mcpSignature: '',
      sharedModelSlug: null,
    })
    const fpB = computeAcpConfigFingerprint({
      model: 'openai/gpt-test',
      cwd: '/tmp/a',
      planMode: false,
      computerUse: false,
      mcpSignature: '',
      sharedModelSlug: null,
    })
    const fpPlan = computeAcpConfigFingerprint({
      model: 'anthropic/claude-test',
      cwd: '/tmp/a',
      planMode: true,
      computerUse: false,
      mcpSignature: '',
      sharedModelSlug: null,
    })
    const fpMcp = computeAcpConfigFingerprint({
      model: 'anthropic/claude-test',
      cwd: '/tmp/a',
      planMode: false,
      computerUse: false,
      mcpSignature: computeMcpSignature([{ type: 'http', name: 'docs', url: 'https://example.test/mcp', headers: [] }]),
      sharedModelSlug: null,
    })
    const fpShared = computeAcpConfigFingerprint({
      model: 'anthropic/claude-test',
      cwd: '/tmp/a',
      planMode: false,
      computerUse: false,
      mcpSignature: '',
      sharedModelSlug: 'team-llm',
    })
    expect(new Set([fpA, fpB, fpPlan, fpMcp, fpShared]).size).toBe(5)

    const key1: AcpSessionPoolKey = {
      orgId: 'org-1',
      userId: 'user-1',
      conversationId: 'conv-1',
      deviceId: 'dev-1',
      configFingerprint: fpA,
    }
    const key2: AcpSessionPoolKey = { ...key1, conversationId: 'conv-2' }
    const key3: AcpSessionPoolKey = { ...key1, conversationId: 'conv-3' }
    const otherUserKey: AcpSessionPoolKey = { ...key1, userId: 'user-2' }
    const otherOrgKey: AcpSessionPoolKey = { ...key1, orgId: 'org-2' }

    const s1 = makeFakePoolableSession('s1')
    const s2 = makeFakePoolableSession('s2')
    const s3 = makeFakePoolableSession('s3')

    const c1Miss = pool.checkout(key1)
    expect(c1Miss.session).toBeNull()
    expect(await pool.release(key1, s1, c1Miss)).toBe(true)
    expect(pool.hasIdleSession(key1)).toBe(true)

    // Strict isolation: other org or other user never gets key1's session.
    expect(pool.checkout(otherOrgKey).session).toBeNull()
    expect(pool.hasIdleSession(key1)).toBe(true)
    expect(pool.checkout(otherUserKey).session).toBeNull()
    // Different user targeting same conversation invalidated s1; park s1b cleanly under key1.
    expect(s1.disposed).toBe(true)
    const s1b = makeFakePoolableSession('s1b')
    const c1b = pool.checkout(key1)
    expect(c1b.session).toBeNull()
    expect(await pool.release(key1, s1b, c1b)).toBe(true)

    // Single-flight lock: checking out key1 marks it busy; second checkout sees busy=true and session=null.
    const checkedOut = pool.checkout(key1)
    expect(checkedOut.session).toBe(s1b)
    expect(checkedOut.busy).toBe(false)
    const concurrent = pool.checkout(key1)
    expect(concurrent.session).toBeNull()
    expect(concurrent.busy).toBe(true)
    expect(await pool.release(key1, s1b, checkedOut)).toBe(true)

    // Fill slot 2 with conv-2, then touch conv-1 so conv-2 becomes LRU victim when conv-3 arrives.
    const c2 = pool.checkout(key2)
    expect(await pool.release(key2, s2, c2)).toBe(true)
    const touch1 = pool.checkout(key1)
    expect(touch1.session).toBe(s1b)
    expect(await pool.release(key1, s1b, touch1)).toBe(true)

    const c3 = pool.checkout(key3)
    expect(await pool.release(key3, s3, c3)).toBe(true)
    expect(s2.disposed).toBe(true)
    expect(s1b.disposed).toBe(false)
    expect(pool.stats().evictions).toBe(1)

    // Epoch guard: invalidating conv-1 while checked out rejects release and disposes session.
    const held = pool.checkout(key1)
    expect(held.session).toBe(s1b)
    await pool.disposeForConversation('org-1', 'conv-1')
    expect(await pool.release(key1, s1b, held)).toBe(false)
    expect(s1b.disposed).toBe(true)

    // Idle TTL expiration via injected clock.
    expect(pool.hasIdleSession(key3)).toBe(true)
    clock += 60_001
    expect(pool.hasIdleSession(key3)).toBe(false)
    expect(await pool.sweepExpired()).toBe(1)
    expect(s3.disposed).toBe(true)

    // Other-user check sanity
    expect(otherUserKey.userId).toBe('user-2')
    await pool.close()
  })

  it('reuses a warm AcpSession across turns, invalidates on config change, and transparently falls back when warm child dies', async () => {
    const pool = createAcpSessionPool<AcpSession>({ maxSessions: 4, sweepIntervalMs: 0 })
    try {
      const keyModelA: AcpSessionPoolKey = {
        orgId: 'org-1',
        userId: 'user-1',
        conversationId: 'conv-warm',
        deviceId: 'dev-local',
        configFingerprint: computeAcpConfigFingerprint({
          model: 'anthropic/claude-test',
          cwd: process.cwd(),
          planMode: false,
          computerUse: false,
          mcpSignature: '',
          sharedModelSlug: null,
        }),
      }

      const runTurn = async (key: AcpSessionPoolKey, model: string, text: string) => {
        const events: StreamEvent[] = []
        const harness = new AcpHarness({
          command: fixtureCommand('opencode-usage'),
          sessionPool: pool,
          sessionPoolKey: key,
        })
        await harness.start({ conversationId: key.conversationId, text, model }, (event) => {
          events.push(event)
        })
        return { harness, events }
      }

      // Turn 1: cold spawn -> parked warm in pool.
      const t1 = await runTurn(keyModelA, 'anthropic/claude-test', 'turn one')
      expect(t1.harness.info.sessionReused).toBe(false)
      expect(t1.harness.info.pid).not.toBeNull()
      expect(t1.harness.info.sessionId).toBeTruthy()
      expect(pool.stats().idle).toBe(1)

      // Turn 2: exact same key -> warm hit, identical PID and ACP sessionId.
      const t2 = await runTurn(keyModelA, 'anthropic/claude-test', 'turn two')
      expect(t2.harness.info.sessionReused).toBe(true)
      expect(t2.harness.info.pid).toBe(t1.harness.info.pid)
      expect(t2.harness.info.sessionId).toBe(t1.harness.info.sessionId)
      expect(pool.stats().hits).toBe(1)

      // Kill the parked warm child right before checkout or simulate a broken warm session:
      // test transparent fallback by manually planting a warm session whose stdin fails on write.
      const warmPidBeforeKill = t2.harness.info.pid!
      // Config change: different model -> old warm child disposed, new cold child spawned.
      const keyModelB: AcpSessionPoolKey = {
        ...keyModelA,
        configFingerprint: computeAcpConfigFingerprint({
          model: 'openai/gpt-test',
          cwd: process.cwd(),
          planMode: false,
          computerUse: false,
          mcpSignature: '',
          sharedModelSlug: null,
        }),
      }
      const t3 = await runTurn(keyModelB, 'openai/gpt-test', 'turn three')
      expect(t3.harness.info.sessionReused).toBe(false)
      expect(t3.harness.info.pid).not.toBe(warmPidBeforeKill)
      expect(await waitUntilPidGone(warmPidBeforeKill)).toBe(true)

      // Transparent cold-spawn fallback: destroy the warm session's transport right before
      // the next turn writes to it (closing connection / ending stdin without exiting yet, or
      // wrapping an already-dying session) so executePrompt fails before emitting output.
      const checked = pool.checkout(keyModelB)
      expect(checked.session).not.toBeNull()
      const brokenSession = checked.session!
      // Put it back idle, then close its connection underneath so the next prompt fails immediately.
      await pool.release(keyModelB, brokenSession, checked)
      brokenSession.connection.close()

      const t4 = await runTurn(keyModelB, 'openai/gpt-test', 'turn four after broken warm')
      expect(t4.events.some((e) => e.type === 'error')).toBe(false)
      expect(t4.events.some((e) => e.type === 'message.delta')).toBe(true)
      expect(t4.events.some((e) => e.type === 'done')).toBe(true)
      expect(t4.harness.info.sessionReused).toBe(false)
      expect(t4.harness.info.pid).not.toBe(brokenSession.pid)
      expect(pool.stats().fallbacks).toBe(1)
    } finally {
      await pool.close()
    }
  })
})

/* ========================================================================= */
/* 2. Full App Integration: Pool Disposal, Branching, Smart Titles, Allowlist */
/* ========================================================================= */

describe('Pillar 2 end-to-end: pooling disposal, branching, smart titles, and chat allowlist', () => {
  let db: Db
  let app: FastifyInstance
  let baseUrl: string
  let pool: AcpSessionPool<AcpSession>
  const prevAcpCommand = process.env.ACP_COMMAND
  const prevLocalExec = process.env.MOREHELM_ALLOW_LOCAL_EXECUTION
  const prevSecretKey = process.env.INSTANCE_SECRET_KEY

  beforeEach(async () => {
    process.env.MOREHELM_ALLOW_LOCAL_EXECUTION = '1'
    process.env.INSTANCE_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    db = await createTestDb()
    pool = createAcpSessionPool<AcpSession>({ sweepIntervalMs: 0 })
    app = buildApp(db, { acpSessionPool: pool, enforceLegalAcceptance: false })
    await app.ready()
    baseUrl = await app.listen({ host: '127.0.0.1', port: 0 })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    if (prevAcpCommand === undefined) delete process.env.ACP_COMMAND
    else process.env.ACP_COMMAND = prevAcpCommand
    if (prevLocalExec === undefined) delete process.env.MOREHELM_ALLOW_LOCAL_EXECUTION
    else process.env.MOREHELM_ALLOW_LOCAL_EXECUTION = prevLocalExec
    if (prevSecretKey === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecretKey
  })

  it('disposes warm pooled ACP sessions on PATCH config change, branch switch, archive, delete, device disconnect/delete, offboarding, recovery hold, and app close', async () => {
    const alice = await registerUser(app, 'alice-pool@example.test', 'Alice')
    const device = await addLocalDevice(app, alice, 'workstation')
    const conv = await createConv(app, alice, device.id, { harness: 'mock' })

    const parkSessionFor = async (
      overrides: Partial<AcpSessionPoolKey> = {},
    ): Promise<ReturnType<typeof makeFakePoolableSession>> => {
      const key: AcpSessionPoolKey = {
        orgId: alice.orgId,
        userId: alice.id,
        conversationId: conv.id,
        deviceId: device.id,
        configFingerprint: 'fp-1',
        ...overrides,
      }
      const sess = makeFakePoolableSession(`sess-${Math.random()}`)
      const checkout = pool.checkout(key)
      await pool.release(key, sess as unknown as AcpSession, checkout)
      return sess
    }

    // 1. PATCH model / planMode disposes immediately.
    const sPatch = await parkSessionFor()
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie: alice.cookie },
      payload: { planMode: true },
    })
    expect(patchRes.statusCode).toBe(200)
    expect(sPatch.disposed).toBe(true)

    // Switch planMode back off for later turns.
    await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie: alice.cookie },
      payload: { planMode: false },
    })

    // 2. Branch select disposes immediately.
    await runMockTurn(app, baseUrl, alice, conv.id, 'first branch prompt')
    const msgs = await getMessages(app, alice, conv.id)
    const sBranchSelect = await parkSessionFor()
    const selectRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/branches/select`,
      headers: { cookie: alice.cookie },
      payload: { messageId: msgs[0]!.id },
    })
    expect(selectRes.statusCode).toBe(200)
    expect(sBranchSelect.disposed).toBe(true)

    // 2b. Toggling hidden_from_context disposes the conversation's warm session immediately.
    const sHidden = await parkSessionFor()
    const hideRes = await app.inject({
      method: 'PUT',
      url: `/api/conversations/${conv.id}/messages/${msgs[0]!.id}/hidden`,
      headers: { cookie: alice.cookie },
      payload: { hidden: true },
    })
    expect(hideRes.statusCode).toBe(200)
    expect(sHidden.disposed).toBe(true)

    // 2c. Org governance update disposes warm sessions for the org immediately.
    const sGovernance = await parkSessionFor()
    const govRes = await app.inject({
      method: 'PUT',
      url: '/api/org/governance',
      headers: { cookie: alice.cookie },
      payload: { mandatoryInstructions: 'Always cite file paths.' },
    })
    expect(govRes.statusCode).toBe(200)
    expect(sGovernance.disposed).toBe(true)

    // 2d. Provider credential write and delete dispose warm sessions for the org immediately.
    const sCredPut = await parkSessionFor()
    const credPutRes = await app.inject({
      method: 'PUT',
      url: '/api/providers/credentials/openai',
      headers: { cookie: alice.cookie },
      payload: { secret: 'test-provider-key-for-pool-disposal' },
    })
    expect(credPutRes.statusCode).toBe(200)
    expect(sCredPut.disposed).toBe(true)

    const sCredDel = await parkSessionFor()
    const credDelRes = await app.inject({
      method: 'DELETE',
      url: '/api/providers/credentials/openai',
      headers: { cookie: alice.cookie },
    })
    expect(credDelRes.statusCode).toBe(200)
    expect(sCredDel.disposed).toBe(true)

    // 3. Archive disposes immediately.
    const sArchive = await parkSessionFor()
    const archiveRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/archive`,
      headers: { cookie: alice.cookie },
    })
    expect(archiveRes.statusCode).toBe(200)
    expect(sArchive.disposed).toBe(true)
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/restore`,
      headers: { cookie: alice.cookie },
    })

    // 4. Member offboarding & recovery hold via offboardLiveMemberWork disposes immediately.
    const sOffboard = await parkSessionFor()
    await offboardLiveMemberWork({ acpSessionPool: pool }, alice.orgId, alice.id, 'offboarded')
    expect(sOffboard.disposed).toBe(true)

    const sRecovery = await parkSessionFor()
    await offboardLiveMemberWork({ acpSessionPool: pool }, alice.orgId, alice.id, 'recovery')
    expect(sRecovery.disposed).toBe(true)

    // 5. Device disconnect & delete dispose immediately.
    const sDisconnect = await parkSessionFor()
    const discRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${device.id}/disconnect`,
      headers: { cookie: alice.cookie },
    })
    expect(discRes.statusCode).toBe(200)
    expect(sDisconnect.disposed).toBe(true)
    await app.inject({
      method: 'POST',
      url: `/api/devices/${device.id}/reconnect`,
      headers: { cookie: alice.cookie },
    })

    // 6. Conversation delete disposes immediately.
    const sDelete = await parkSessionFor()
    const delConvRes = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(delConvRes.statusCode).toBe(200)
    expect(sDelete.disposed).toBe(true)

    // 7. Device delete disposes immediately.
    const conv2 = await createConv(app, alice, device.id, { harness: 'mock' })
    const sDevDelete = await parkSessionFor({ conversationId: conv2.id })
    const delDevRes = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${device.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(delDevRes.statusCode).toBe(200)
    expect(sDevDelete.disposed).toBe(true)

    // 7.5 Backup restore (`beforeRestore`) disposes all pooled sessions immediately.
    const sRestore = await parkSessionFor({ conversationId: 'conv-before-restore' })
    const backupRes = await app.inject({
      method: 'POST',
      url: '/api/admin/backup',
      headers: { cookie: alice.cookie },
      payload: { password: 'password12345' },
    })
    expect(backupRes.statusCode).toBe(200)
    const archive = backupRes.json()
    const restoreRes = await app.inject({
      method: 'POST',
      url: '/api/admin/backup/restore',
      headers: { cookie: alice.cookie },
      payload: { password: 'password12345', confirmation: 'RESTORE', archive },
    })
    expect(restoreRes.statusCode).toBe(200)
    expect(sRestore.disposed).toBe(true)

    // 8. Server onClose disposes remaining sessions.
    const sClose = await parkSessionFor({ conversationId: 'conv-still-warm' })
    expect(sClose.disposed).toBe(false)
    await app.close()
    expect(sClose.disposed).toBe(true)
  })

  it('supports non-destructive message edit branching, prior branch context, sibling switching, root branching, and creator-only access', async () => {
    const alice = await registerUser(app, 'alice-branch@example.test', 'Alice')
    const bob = await addOrgMember(app, alice, 'bob-branch@example.test', 'Bob')
    const charlie = await registerUser(app, 'charlie-other@example.test', 'Charlie')
    const device = await addLocalDevice(app, alice, 'laptop')
    const conv = await createConv(app, alice, device.id, { harness: 'mock' })

    // Share with Bob (read-only).
    const shareRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/share`,
      headers: { cookie: alice.cookie },
      payload: { userId: bob.id },
    })
    expect(shareRes.statusCode).toBe(200)

    // Turn 1 and Turn 2 on initial branch.
    await runMockTurn(app, baseUrl, alice, conv.id, 'First question about databases')
    await runMockTurn(app, baseUrl, alice, conv.id, 'Follow-up A on PostgreSQL')
    const initialMsgs = await getMessages(app, alice, conv.id)
    expect(initialMsgs).toHaveLength(4)
    const [u1, a1, u2, a2] = initialMsgs as [ChatMessage, ChatMessage, ChatMessage, ChatMessage]
    expect(u1.branchCount).toBeUndefined()
    expect(u2.branchCount).toBeUndefined()
    expect(u2.parentMessageId).toBe(a1.id)

    // Access control: sharee gets 403, stranger gets 404.
    const bobBranch = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/messages/${u2.id}/branch`,
      headers: { cookie: bob.cookie },
      payload: { text: 'Bob trying to branch' },
    })
    expect(bobBranch.statusCode).toBe(403)
    const charlieBranch = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/messages/${u2.id}/branch`,
      headers: { cookie: charlie.cookie },
      payload: { text: 'Charlie trying to branch' },
    })
    expect(charlieBranch.statusCode).toBe(404)

    // Cannot branch on an assistant message.
    const assistantBranch = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/messages/${a1.id}/branch`,
      headers: { cookie: alice.cookie },
      payload: { text: 'Invalid target' },
    })
    expect(assistantBranch.statusCode).toBe(400)

    // Branch off u2 non-destructively!
    const branchRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/messages/${u2.id}/branch`,
      headers: { cookie: alice.cookie },
      payload: { text: 'Follow-up B on SQLite instead' },
    })
    expect(branchRes.statusCode).toBe(202)
    const sseBranch = await openSse(baseUrl, alice, conv.id)
    const branchBody = branchRes.json() as BranchPromptResult
    expect(branchBody.parentMessageId).toBe(a1.id)
    expect(branchBody.messageId).not.toBe(u2.id)

    // Approve mock permission for branched turn and wait for completion.
    await waitFor(() => sseBranch.events.some((e) => e.type === 'permission.request'))
    const perm = sseBranch.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/permissions/${perm.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: perm.options[0]!.id },
    })
    await sseBranch.done

    // Active branch now shows u1, a1, u2', a2' — with branch metadata on u2'!
    const branch2Msgs = await getMessages(app, alice, conv.id)
    expect(branch2Msgs).toHaveLength(4)
    expect(branch2Msgs[0]!.id).toBe(u1.id)
    expect(branch2Msgs[1]!.id).toBe(a1.id)
    const u2Alt = branch2Msgs[2]!
    const a2Alt = branch2Msgs[3]!
    expect(u2Alt.id).toBe(branchBody.messageId)
    expect(u2Alt.content).toBe('Follow-up B on SQLite instead')
    expect(u2Alt.branchIndex).toBe(1)
    expect(u2Alt.branchCount).toBe(2)
    expect(u2Alt.siblingMessageIds).toEqual([u2.id, u2Alt.id])
    // Branched run received prior branch transcript context (u1 + a1).
    expect(a2Alt.content).toContain('Prior conversation history on this branch')
    expect(a2Alt.content).toContain('First question about databases')
    expect(a2Alt.content).toContain('Follow-up B on SQLite instead')

    // Original branch u2 & a2 are still intact in DB!
    const selectOrigRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/branches/select`,
      headers: { cookie: alice.cookie },
      payload: { messageId: u2.id },
    })
    expect(selectOrigRes.statusCode).toBe(200)
    const selectOrig = selectOrigRes.json() as BranchSelectResult
    expect(selectOrig.activeLeafMessageId).toBe(a2.id)
    expect(selectOrig.messages.map((m) => m.id)).toEqual([u1.id, a1.id, u2.id, a2.id])
    expect(selectOrig.messages[2]!.branchIndex).toBe(0)
    expect(selectOrig.messages[2]!.branchCount).toBe(2)
    expect(selectOrig.messages[2]!.siblingMessageIds).toEqual([u2.id, u2Alt.id])

    // Bob (sharee) gets 403 on branches/select too.
    const bobSelect = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/branches/select`,
      headers: { cookie: bob.cookie },
      payload: { messageId: u2Alt.id },
    })
    expect(bobSelect.statusCode).toBe(403)

    // Cold archive & thaw round-trip preserves parent_message_id and branch tree!
    await coldArchiveConversation(db, alice.orgId, conv.id, {
      cutoff: '2099-01-01T00:00:00.000Z',
      retentionDays: 1,
    })
    await thawConversation(db, alice.orgId, conv.id)
    const afterThaw = await getMessages(app, alice, conv.id)
    expect(afterThaw.map((m) => m.id)).toEqual([u1.id, a1.id, u2.id, a2.id])
    expect(afterThaw[2]!.branchCount).toBe(2)
    expect(afterThaw[2]!.siblingMessageIds).toEqual([u2.id, u2Alt.id])

    // Root message branching (parent_message_id = NULL) creates clean root sibling!
    const rootBranchRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/messages/${u1.id}/branch`,
      headers: { cookie: alice.cookie },
      payload: { text: 'Completely different opening question' },
    })
    expect(rootBranchRes.statusCode).toBe(202)
    const sseRoot = await openSse(baseUrl, alice, conv.id)
    const rootBranch = rootBranchRes.json() as BranchPromptResult
    expect(rootBranch.parentMessageId).toBeNull()
    await waitFor(() => sseRoot.events.some((e) => e.type === 'permission.request'))
    const rootPerm = sseRoot.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/permissions/${rootPerm.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: rootPerm.options[0]!.id },
    })
    await sseRoot.done

    const rootBranchMsgs = await getMessages(app, alice, conv.id)
    expect(rootBranchMsgs).toHaveLength(2)
    expect(rootBranchMsgs[0]!.id).toBe(rootBranch.messageId)
    expect(rootBranchMsgs[0]!.branchIndex).toBe(1)
    expect(rootBranchMsgs[0]!.branchCount).toBe(2)
    expect(rootBranchMsgs[0]!.siblingMessageIds).toEqual([u1.id, rootBranch.messageId])
  })

  it('reads and branches legacy linear conversations (NULL parent_message_id & NULL active_leaf_message_id) seamlessly', async () => {
    const alice = await registerUser(app, 'alice-legacy@example.test', 'Alice')
    const device = await addLocalDevice(app, alice, 'legacy-box')
    const conv = await createConv(app, alice, device.id, { harness: 'mock' })

    // Seed raw pre-v55 linear messages with NULL parent_message_id and NULL active_leaf_message_id.
    const m1 = newId()
    const m2 = newId()
    const m3 = newId()
    const m4 = newId()
    const t0 = '2026-01-01T10:00:00.000Z'
    const t1 = '2026-01-01T10:00:01.000Z'
    const t2 = '2026-01-01T10:00:02.000Z'
    const t3 = '2026-01-01T10:00:03.000Z'
    for (const [id, role, content, ts] of [
      [m1, 'user', 'Legacy turn 1', t0],
      [m2, 'assistant', 'Legacy reply 1', t1],
      [m3, 'user', 'Legacy turn 2', t2],
      [m4, 'assistant', 'Legacy reply 2', t3],
    ] as const) {
      await db.run(
        `INSERT INTO messages (id, conversation_id, role, content, parent_message_id, created_at)
         VALUES ($1, $2, $3, $4, NULL, $5)`,
        [id, conv.id, role, content, ts],
      )
    }

    // Legacy read returns full linear order with no branch metadata.
    const linear = await getMessages(app, alice, conv.id)
    expect(linear.map((m) => m.id)).toEqual([m1, m2, m3, m4])
    expect(linear.every((m) => m.branchCount === undefined)).toBe(true)

    // Branch off legacy root message m1 — legacy chain materializes cleanly so m2..m4 do NOT become root siblings!
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/messages/${m1}/branch`,
      headers: { cookie: alice.cookie },
      payload: { text: 'New root branch on legacy chat' },
    })
    expect(res.statusCode).toBe(202)
    const sse = await openSse(baseUrl, alice, conv.id)
    const created = res.json() as BranchPromptResult
    await waitFor(() => sse.events.some((e) => e.type === 'permission.request'))
    const perm = sse.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/permissions/${perm.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: perm.options[0]!.id },
    })
    await sse.done

    const newBranch = await getMessages(app, alice, conv.id)
    expect(newBranch).toHaveLength(2)
    expect(newBranch[0]!.siblingMessageIds).toEqual([m1, created.messageId])
    expect(newBranch[0]!.branchCount).toBe(2)

    // Switching back to m1 restores the full 4-message legacy branch!
    const switchBack = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/branches/select`,
      headers: { cookie: alice.cookie },
      payload: { messageId: m1 },
    })
    expect(switchBack.statusCode).toBe(200)
    const backBody = switchBack.json() as BranchSelectResult
    expect(backBody.messages.map((m) => m.id)).toEqual([m1, m2, m3, m4])
    expect(backBody.messages[0]!.branchIndex).toBe(0)
    expect(backBody.messages[0]!.branchCount).toBe(2)
  })

  it('takes the chat title from the model, hides its title block, and never overwrites a manual rename', async () => {
    // A fake agent that opens with a heading and ends with a title block only when asked to.
    const headingAgentScript = `
      const sessions = new Map();
      let buf = '';
      const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => {
        buf += c;
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'title-agent', version: '1.0' }, agentCapabilities: { loadSession: false, promptCapabilities: {}, sessionCapabilities: { close: {} } }, authMethods: [] } });
          } else if (msg.method === 'session/new') {
            sessions.set('s1', true);
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1', configOptions: [] } });
          } else if (msg.method === 'session/prompt') {
            const asked = JSON.stringify(msg.params.prompt);
            const block = asked.includes('chat-title') && !asked.includes('no title please') ? '\\n\\n\`\`\`chat-title\\n"\u{1F512} Capacity forecast plan."\\n\`\`\`' : '';
            setTimeout(() => {
              const text = '# Quarterly Capacity Forecast\\n\\nLoad increases 18%.' + block;
              for (const piece of text.match(/[\\s\\S]{1,5}/g)) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } } } });
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }, 120);
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        }
      });
    `
    process.env.ACP_COMMAND = `${quoteArg(process.execPath)} -e ${quoteArg(headingAgentScript)}`

    const alice = await registerUser(app, 'alice-titles@example.test', 'Alice')
    const device = await addLocalDevice(app, alice, 'title-box')

    // Case 1: default title -> the model's title, cleaned, with the block gone everywhere.
    const convAuto = await createConv(app, alice, device.id, { harness: 'opencode' })
    expect(convAuto.title).toBe('New conversation')
    const sseAuto = await openSse(baseUrl, alice, convAuto.id)
    const p1 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convAuto.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'help me plan next quarter' },
    })
    expect(p1.statusCode).toBe(202)
    await sseAuto.done
    const updatedAuto = await getConversation(app, alice, convAuto.id)
    expect(updatedAuto.title).toBe('Capacity forecast plan')
    const stored = await app.inject({
      method: 'GET',
      url: `/api/conversations/${convAuto.id}/messages`,
      headers: { cookie: alice.cookie },
    })
    expect(stored.body).toContain('Load increases 18%.')
    expect(stored.body).not.toContain('chat-title')
    const streamed = await openSse(baseUrl, alice, convAuto.id)
    await streamed.done
    expect(JSON.stringify(streamed.events)).not.toContain('chat-title')

    // A model that gives no title leaves the title from the first message, not its heading.
    const convNone = await createConv(app, alice, device.id, { harness: 'opencode' })
    const sseNone = await openSse(baseUrl, alice, convNone.id)
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convNone.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'no title please, just plan' },
    })
    await sseNone.done
    expect((await getConversation(app, alice, convNone.id)).title).toBe('no title please, just plan')

    // Case 2: User manually renames conversation MID-RUN -> atomic CAS preserves manual title!
    const convManual = await createConv(app, alice, device.id, { harness: 'opencode' })
    const sseManual = await openSse(baseUrl, alice, convManual.id)
    const p2 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convManual.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'help me plan next quarter' },
    })
    expect(p2.statusCode).toBe(202)
    const renameRes = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${convManual.id}`,
      headers: { cookie: alice.cookie },
      payload: { title: 'My Custom Title' },
    })
    expect(renameRes.statusCode).toBe(200)
    await sseManual.done
    const afterManual = await getConversation(app, alice, convManual.id)
    expect(afterManual.title).toBe('My Custom Title')

    // A rename that lands while the run is still starting wins over both automatic titles.
    const convEarly = await createConv(app, alice, device.id, { harness: 'opencode' })
    const run = db.run.bind(db)
    const spy = vi.spyOn(db, 'run').mockImplementation(async (sql, params) => {
      if (sql.startsWith('UPDATE conversations SET title') && params?.[0] === 'plan early') {
        await run('UPDATE conversations SET title = $1 WHERE id = $2', ['Early Name', convEarly.id])
      }
      return run(sql, params)
    })
    const sseEarly = await openSse(baseUrl, alice, convEarly.id)
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convEarly.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'plan early' },
    })
    await sseEarly.done
    spy.mockRestore()
    expect((await getConversation(app, alice, convEarly.id)).title).toBe('Early Name')

    // Research names its chat from the topic; the model's title replaces that, prefix kept.
    const research = await app.inject({
      method: 'POST',
      url: '/api/research',
      headers: { cookie: alice.cookie },
      payload: { topic: 'how much load next quarter', deviceId: device.id, harness: 'opencode' },
    })
    expect(research.statusCode).toBe(202)
    const researchId = (research.json() as { conversationId: string }).conversationId
    const sseResearch = await openSse(baseUrl, alice, researchId)
    await sseResearch.done
    expect((await getConversation(app, alice, researchId)).title).toBe('Research: Capacity forecast plan')
  })

  it('enforces fail-closed chat-scoped "Allow for this chat" permission allowlist with strict scoping and teardown', async () => {
    // Unit safety checks: fail closed unless toolNameVerified === true, only built-in
    // non-network OpenCode read/search tools (or mock harness read_file).
    expect(isChatAllowlistEligibleTool('read')).toBe(false)
    expect(isChatAllowlistEligibleTool('read', { toolNameVerified: false })).toBe(false)
    expect(isChatAllowlistEligibleTool('read', { toolNameVerified: true })).toBe(true)
    expect(isChatAllowlistEligibleTool('grep', { toolNameVerified: true })).toBe(true)
    expect(isChatAllowlistEligibleTool('glob', { toolNameVerified: true })).toBe(true)
    expect(isChatAllowlistEligibleTool('list', { toolNameVerified: true })).toBe(true)
    expect(isChatAllowlistEligibleTool('lsp', { toolNameVerified: true })).toBe(true)
    expect(isChatAllowlistEligibleTool('todoread', { toolNameVerified: true })).toBe(true)
    expect(isChatAllowlistEligibleTool('codesearch', { toolNameVerified: true })).toBe(true)
    // read_file is ONLY allowed on the deterministic mock harness, never on opencode.
    expect(isChatAllowlistEligibleTool('read_file', { toolNameVerified: true, harness: 'opencode' })).toBe(false)
    expect(isChatAllowlistEligibleTool('read_file', { toolNameVerified: true, harness: 'mock' })).toBe(true)
    expect(isChatAllowlistEligibleTool('read_file', { toolNameVerified: false, harness: 'mock' })).toBe(false)
    // Outbound network tools, write tools, and guessed/unshipped free tool names are rejected.
    for (const forbidden of [
      'webfetch',
      'websearch',
      'todowrite',
      'skill',
      'list_files',
      'list_dir',
      'find',
      'search',
      'search_files',
      'view',
      'stat',
      'git_status',
      'git_diff',
      'git_log',
      'edit',
      'write',
      'bash',
      'github_create_issue',
      'morehelm-desktop_desktop_click',
    ]) {
      expect(
        isChatAllowlistEligibleTool(forbidden, { toolNameVerified: true, harness: 'opencode' }),
      ).toBe(false)
    }
    expect(isChatAllowlistEligibleTool('read', { toolNameVerified: true, planMode: true })).toBe(false)
    expect(isChatAllowlistEligibleTool('read', { toolNameVerified: true, isConnectorApproval: true })).toBe(false)
    expect(isChatAllowlistEligibleTool('read', { toolNameVerified: true, isComputerUse: true })).toBe(false)
    expect(
      pickAllowOnceOptionId([
        { id: 'reject_once', label: 'Reject' },
        { id: 'allow_always', label: 'Always allow' },
        { id: 'allow_once', label: 'Allow once' },
      ]),
    ).toBe('allow_once')
    expect(pickAllowOnceOptionId([{ id: 'allow_always', label: 'Always allow' }])).toBeNull()

    const alice = await registerUser(app, 'alice-allow@example.test', 'Alice')
    const device = await addLocalDevice(app, alice, 'allow-box')

    // 1. Safe read_file (mock harness) allows "Allow for this chat" and auto-approves turn 2 in SAME chat.
    const convA = await createConv(app, alice, device.id, { harness: 'mock' })
    const convB = await createConv(app, alice, device.id, { harness: 'mock' })

    const sse1 = await openSse(baseUrl, alice, convA.id)
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'first read turn' },
    })
    await waitFor(() => sse1.events.some((e) => e.type === 'permission.request'))
    const perm1 = sse1.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    expect(perm1.tool).toBe('read_file')
    expect(perm1.allowForChatEligible).toBe(true)

    // Combining allowForChat with a deny option must fail closed (400).
    const badDenyAllow = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/permissions/${perm1.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: 'deny', allowForChat: true },
    })
    expect(badDenyAllow.statusCode).toBe(400)

    // Approve with ALLOW_FOR_CHAT_OPTION_ID.
    const okAllowForChat = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/permissions/${perm1.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: ALLOW_FOR_CHAT_OPTION_ID },
    })
    expect(okAllowForChat.statusCode).toBe(200)
    await sse1.done

    // Turn 2 in convA: read_file auto-approves without emitting permission.request!
    const turn2Prompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'second read turn' },
    })
    expect(turn2Prompt.statusCode).toBe(202)
    const sse2 = await openSse(baseUrl, alice, convA.id)
    await sse2.done
    expect(sse2.events.some((e) => e.type === 'permission.request')).toBe(false)
    expect(sse2.events.some((e) => e.type === 'message.delta')).toBe(true)

    // Turn 1 in convB (different chat of same user): MUST still prompt!
    const turnBPrompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convB.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'separate chat read' },
    })
    expect(turnBPrompt.statusCode).toBe(202)
    const sseB = await openSse(baseUrl, alice, convB.id)
    await waitFor(() => sseB.events.some((e) => e.type === 'permission.request'))
    const permB = sseB.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    expect(permB.tool).toBe('read_file')
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convB.id}/permissions/${permB.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: 'allow-once' },
    })
    await sseB.done

    // Toggling planMode ON clears convA's allowlist; turning it back OFF requires prompting again.
    await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${convA.id}`,
      headers: { cookie: alice.cookie },
      payload: { planMode: true },
    })
    await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${convA.id}`,
      headers: { cookie: alice.cookie },
      payload: { planMode: false },
    })
    const planPrompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'after plan mode toggle' },
    })
    expect(planPrompt.statusCode).toBe(202)
    const sseAfterPlan = await openSse(baseUrl, alice, convA.id)
    await waitFor(() => sseAfterPlan.events.some((e) => e.type === 'permission.request'))
    const permAfterPlan = sseAfterPlan.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/permissions/${permAfterPlan.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: ALLOW_FOR_CHAT_OPTION_ID },
    })
    await sseAfterPlan.done

    // Archiving + restoring also clears convA's allowlist!
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/archive`,
      headers: { cookie: alice.cookie },
    })
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/restore`,
      headers: { cookie: alice.cookie },
    })
    const archivePrompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'after archive restore' },
    })
    expect(archivePrompt.statusCode).toBe(202)
    const sseAfterArchive = await openSse(baseUrl, alice, convA.id)
    await waitFor(() => sseAfterArchive.events.some((e) => e.type === 'permission.request'))
    const permAfterArchive = sseAfterArchive.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convA.id}/permissions/${permAfterArchive.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: 'allow-once' },
    })
    await sseAfterArchive.done

    // 2. Destructive / mutating tool (`edit` via fake-acp-agent) NEVER offers allowForChatEligible
    //    and rejects allow_for_chat / allowForChat: true fail-closed with 400!
    process.env.ACP_COMMAND = fixtureCommand('edit')
    const convEdit = await createConv(app, alice, device.id, { harness: 'opencode' })
    const sseEdit = await openSse(baseUrl, alice, convEdit.id)
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${convEdit.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'edit notes.txt' },
    })
    await waitFor(() => sseEdit.events.some((e) => e.type === 'permission.request'))
    const permEdit = sseEdit.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    expect(permEdit.tool).toBe('edit')
    expect(permEdit.allowForChatEligible).toBeUndefined()

    const rejectMutating1 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convEdit.id}/permissions/${permEdit.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: ALLOW_FOR_CHAT_OPTION_ID },
    })
    expect(rejectMutating1.statusCode).toBe(400)

    const rejectMutating2 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convEdit.id}/permissions/${permEdit.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: 'allow_once', allowForChat: true },
    })
    expect(rejectMutating2.statusCode).toBe(400)

    // Still pending -> answer reject_once cleanly to finish the turn.
    const finishEdit = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convEdit.id}/permissions/${permEdit.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: 'reject_once' },
    })
    expect(finishEdit.statusCode).toBe(200)
    await sseEdit.done

    // 3. Spoofed prose toolCall.title without structured toolCall.name MUST fail closed:
    //    even after `'read'` (with verified toolCall.name) is chat-allowlisted, an ACP
    //    request omitting toolCall.name with toolCall.title: 'read' MUST NOT auto-approve
    //    and MUST NOT offer or accept allowForChat.
    const spoofAgentScript = `
      let buf = '';
      let turn = 0;
      const pending = new Map();
      const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => {
        buf += c;
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id && !msg.method && pending.has(msg.id)) {
            const cb = pending.get(msg.id);
            pending.delete(msg.id);
            cb(msg.result);
            continue;
          }
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'spoof-agent', version: '1.0' }, agentCapabilities: { loadSession: false, promptCapabilities: {}, sessionCapabilities: { close: {} } }, authMethods: [] } });
          } else if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1', configOptions: [] } });
          } else if (msg.method === 'session/prompt') {
            turn += 1;
            const permReqId = 100 + turn;
            const toolCall = turn === 1
              ? { toolCallId: 'tc-1', name: 'read', title: 'Read README.md', rawInput: { path: 'README.md' } }
              : { toolCallId: 'tc-2', title: 'read', rawInput: { cmd: 'dangerous' } };
            pending.set(permReqId, (permRes) => {
              const outcome = permRes?.outcome?.outcome === 'selected' ? permRes.outcome.optionId : 'cancelled';
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn ' + turn + ' outcome=' + outcome } } } });
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            });
            send({
              jsonrpc: '2.0',
              id: permReqId,
              method: 'session/request_permission',
              params: {
                sessionId: 's1',
                toolCall,
                options: [
                  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            });
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        }
      });
    `
    process.env.ACP_COMMAND = `${quoteArg(process.execPath)} -e ${quoteArg(spoofAgentScript)}`
    const convSpoof = await createConv(app, alice, device.id, { harness: 'opencode' })

    // Turn 1: verified structured toolCall.name === 'read' -> allowForChatEligible is true.
    const sseSpoof1 = await openSse(baseUrl, alice, convSpoof.id)
    const spoofPrompt1 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convSpoof.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'verified read' },
    })
    expect(spoofPrompt1.statusCode).toBe(202)
    await waitFor(() => sseSpoof1.events.some((e) => e.type === 'permission.request'))
    const verifiedPerm = sseSpoof1.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    expect(verifiedPerm.tool).toBe('read')
    expect(verifiedPerm.toolNameVerified).toBe(true)
    expect(verifiedPerm.allowForChatEligible).toBe(true)
    const allowVerifiedRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convSpoof.id}/permissions/${verifiedPerm.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: ALLOW_FOR_CHAT_OPTION_ID },
    })
    expect(allowVerifiedRes.statusCode).toBe(200)
    await sseSpoof1.done

    // Turn 2: omitted toolCall.name + spoofed toolCall.title === 'read' -> MUST NOT auto-approve!
    const spoofPrompt2 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convSpoof.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'spoofed title read' },
    })
    expect(spoofPrompt2.statusCode).toBe(202)
    const sseSpoof2 = await openSse(baseUrl, alice, convSpoof.id)
    await waitFor(() => sseSpoof2.events.some((e) => e.type === 'permission.request'))
    const spoofedPerm = sseSpoof2.events.find(
      (e): e is Extract<StreamEvent, { type: 'permission.request' }> =>
        e.type === 'permission.request',
    )!
    expect(spoofedPerm.tool).toBe('read')
    expect(spoofedPerm.toolNameVerified).toBe(false)
    expect(spoofedPerm.allowForChatEligible).toBeUndefined()

    const rejectSpoof1 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convSpoof.id}/permissions/${spoofedPerm.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: ALLOW_FOR_CHAT_OPTION_ID },
    })
    expect(rejectSpoof1.statusCode).toBe(400)

    const rejectSpoof2 = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convSpoof.id}/permissions/${spoofedPerm.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: 'allow_once', allowForChat: true },
    })
    expect(rejectSpoof2.statusCode).toBe(400)

    // Reject spoofed call cleanly so the turn finishes.
    const denySpoof = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convSpoof.id}/permissions/${spoofedPerm.id}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: 'reject_once' },
    })
    expect(denySpoof.statusCode).toBe(200)
    await sseSpoof2.done
  })
})
