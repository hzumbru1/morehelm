/**
 * Usage quota tests: the org_quotas migration, the derived quota shape
 * (`GET /api/usage/quota`), owner/admin-only updates (`PUT`), current-UTC-month
 * usage aggregation, prompt enforcement in `POST /api/conversations/:id/prompt`,
 * the `quota.set` audit event and org isolation.
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts); routes are
 * wired on a local Fastify instance, like test/audit.test.ts does.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Conversation, Device } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { migrate, newId, nowIso } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { currentPeriodStart, getOrgQuota, type UsageQuota } from '../src/usage-quota.js'
import { MOCK_PERMISSION_ID, MOCK_USAGE } from '../src/acp/mock.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerQuotaRoutes } from '../src/routes/quota.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  email: string
  orgId: string
  cookie: string
}

type QuotaResponseBody = UsageQuota

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  registerChatRoutes(app, db)
  registerQuotaRoutes(app, db)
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
  return { id: body.user.id, email, orgId: body.org.id, cookie: sessionCookie(res) }
}

/**
 * Register a user and move them into `owner`'s org with the given role (a user
 * normally owns a personal org; deleting that membership makes `primarySessionUser`
 * resolve the target org on every request).
 */
async function joinOrg(
  app: FastifyInstance,
  db: Db,
  owner: TestUser,
  email: string,
  name: string,
  role: 'member' | 'admin' = 'member',
): Promise<TestUser> {
  const user = await registerUser(app, email, name)
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    owner.orgId,
    user.id,
    role,
  ])
  return user
}

async function addDevice(app: FastifyInstance, user: TestUser, name = 'laptop'): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name, kind: 'local' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createConversation(
  app: FastifyInstance,
  user: TestUser,
  deviceId: string,
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness: 'mock', title: 'Quota chat' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

async function getQuota(
  app: FastifyInstance,
  user: { cookie: string },
): Promise<{ status: number; body: QuotaResponseBody & { error?: string } }> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/usage/quota',
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as QuotaResponseBody & { error?: string } }
}

async function putQuota(
  app: FastifyInstance,
  user: { cookie: string },
  payload: unknown,
): Promise<{ status: number; body: QuotaResponseBody & { error?: string } }> {
  const res = await app.inject({
    method: 'PUT',
    url: '/api/usage/quota',
    headers: { cookie: user.cookie },
    payload: payload as Record<string, unknown>,
  })
  return { status: res.statusCode, body: res.json() as QuotaResponseBody & { error?: string } }
}

async function postPrompt(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  text = 'hello quota',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text },
  })
  return { status: res.statusCode, body: res.json() as Record<string, unknown> }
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

/** Insert a usage row directly, so period/aggregation can be controlled exactly. */
async function addUsage(
  db: Db,
  orgId: string,
  inputTokens: number,
  outputTokens: number,
  createdAt: string = nowIso(),
): Promise<void> {
  await db.run(
    `INSERT INTO usage_events (
       id, org_id, conversation_id, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, context_used, duration_ms, ttft_ms, created_at
     ) VALUES ($1, $2, NULL, $3, $4, 0, 0, 0, 0, 0, $5)`,
    [newId(), orgId, inputTokens, outputTokens, createdAt],
  )
}

async function usageRowCount(db: Db, orgId: string): Promise<number> {
  const row = await db.get<{ n: number }>(
    'SELECT COUNT(*)::int AS n FROM usage_events WHERE org_id = $1',
    [orgId],
  )
  return Number(row?.n ?? 0)
}

/** Force two prompts to complete their conversation lookups at the same time. */
function barrierTwoConversationLookups(db: Db): () => void {
  const originalGet = db.get.bind(db)
  let arrivals = 0
  let release!: () => void
  const bothArrived = new Promise<void>((resolve) => {
    release = resolve
  })

  db.get = async <T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> => {
    const row = await originalGet<T>(sql, params)
    if (sql.includes('FROM conversations') && sql.includes('WHERE id = $1 AND org_id = $2') && arrivals < 2) {
      arrivals += 1
      if (arrivals === 2) release()
      await bothArrived
    }
    return row
  }
  return () => {
    db.get = originalGet
  }
}

/** Answer the active mock run and wait for its usage and assistant turn to persist. */
async function finishActivePrompt(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<void> {
  const permission = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/permissions/${MOCK_PERMISSION_ID}`,
    headers: { cookie: user.cookie },
    payload: { optionId: 'allow' },
  })
  expect(permission.statusCode).toBe(200)

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const messages = await getMessages(app, user, conversationId)
    if (messages.some((message) => message.role === 'assistant')) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('mock harness never produced the assistant message')
}

/**
 * Send a prompt, answer the mock permission and wait for the assistant turn so
 * the run finishes (and its usage row lands) before the test moves on.
 */
async function promptAndFinish(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<void> {
  expect((await postPrompt(app, user, conversationId)).status).toBe(202)
  await finishActivePrompt(app, user, conversationId)
}

describe('org usage quotas', () => {
  let app: FastifyInstance
  let db: Db

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('creates the org_quotas table and migrates idempotently', async () => {
    const columns = await db.all<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_name = 'org_quotas'
        ORDER BY ordinal_position`,
    )
    expect(columns.map((column) => column.column_name)).toEqual([
      'org_id',
      'monthly_token_limit',
      'updated_at',
    ])
    expect(columns.map((column) => column.data_type)).toEqual(['text', 'bigint', 'text'])
    expect(columns.map((column) => column.is_nullable)).toEqual(['NO', 'YES', 'NO'])

    // A legacy database without the table is upgraded in place; re-running the
    // migration keeps the existing quota row.
    const owner = await registerUser(app, 'migrate@example.com', 'Migrate')
    await db.exec('DROP TABLE org_quotas')
    await migrate(db)
    expect(await db.get<{ n: number }>('SELECT COUNT(*)::int AS n FROM org_quotas')).toEqual({ n: 0 })

    await db.run('INSERT INTO org_quotas (org_id, monthly_token_limit, updated_at) VALUES ($1, $2, $3)', [
      owner.orgId,
      500,
      nowIso(),
    ])
    await migrate(db)
    await migrate(db)
    expect(
      await db.get<{ monthly_token_limit: number }>(
        'SELECT monthly_token_limit FROM org_quotas WHERE org_id = $1',
        [owner.orgId],
      ),
    ).toMatchObject({ monthly_token_limit: 500 })

    // org_id is the primary key: one row per org.
    await expect(
      db.run('INSERT INTO org_quotas (org_id, monthly_token_limit, updated_at) VALUES ($1, $2, $3)', [
        owner.orgId,
        1,
        nowIso(),
      ]),
    ).rejects.toThrow()
  })

  it('defaults to unlimited without writing a row', async () => {
    const owner = await registerUser(app, 'default@example.com', 'Default')

    const { status, body } = await getQuota(app, owner)
    expect(status).toBe(200)
    expect(body).toEqual({
      monthlyTokenLimit: null,
      usedTokens: 0,
      remainingTokens: null,
      periodStart: currentPeriodStart(),
    })
    expect(body.periodStart).toMatch(/^\d{4}-\d{2}-01T00:00:00\.000Z$/)
    expect(body.periodStart).toBe(currentPeriodStart())
    expect(await db.get('SELECT 1 AS x FROM org_quotas')).toBeUndefined()
  })

  it('requires a session for both endpoints', async () => {
    const get = await app.inject({ method: 'GET', url: '/api/usage/quota' })
    expect(get.statusCode).toBe(401)
    expect(get.json()).toEqual({ error: 'unauthorized' })

    const put = await app.inject({
      method: 'PUT',
      url: '/api/usage/quota',
      payload: { monthlyTokenLimit: 10 },
    })
    expect(put.statusCode).toBe(401)
    expect(put.json()).toEqual({ error: 'unauthorized' })
  })

  it('lets any member read but only owners/admins set the quota', async () => {
    const owner = await registerUser(app, 'owner-quota@example.com', 'Owner')
    const member = await joinOrg(app, db, owner, 'member-quota@example.com', 'Member')

    // Any authenticated org member can read the (org-scoped) quota.
    const asMember = await getQuota(app, member)
    expect(asMember.status).toBe(200)
    expect(asMember.body.monthlyTokenLimit).toBeNull()

    // Members cannot change it.
    const forbidden = await putQuota(app, member, { monthlyTokenLimit: 100 })
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error).toContain('owner')
    expect(
      await db.get('SELECT 1 AS x FROM audit_events WHERE action = $1 AND org_id = $2', [
        'quota.set',
        owner.orgId,
      ]),
    ).toBeUndefined()

    // Owners can.
    expect((await putQuota(app, owner, { monthlyTokenLimit: 100 })).status).toBe(200)

    // Admins can too (role is read from memberships on every request).
    await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
      'admin',
      owner.orgId,
      member.id,
    ])
    const asAdmin = await putQuota(app, member, { monthlyTokenLimit: 250 })
    expect(asAdmin.status).toBe(200)
    expect(asAdmin.body.monthlyTokenLimit).toBe(250)
    expect((await getQuota(app, owner)).body.monthlyTokenLimit).toBe(250)
  })

  it('sets, updates and clears the limit', async () => {
    const owner = await registerUser(app, 'set@example.com', 'Setter')

    const set = await putQuota(app, owner, { monthlyTokenLimit: 1000 })
    expect(set.status).toBe(200)
    expect(set.body).toEqual({
      monthlyTokenLimit: 1000,
      usedTokens: 0,
      remainingTokens: 1000,
      periodStart: currentPeriodStart(),
    })
    expect((await getQuota(app, owner)).body).toEqual(set.body)

    const stored = await db.get<{ monthly_token_limit: number; updated_at: string }>(
      'SELECT monthly_token_limit, updated_at FROM org_quotas WHERE org_id = $1',
      [owner.orgId],
    )
    expect(Number(stored?.monthly_token_limit)).toBe(1000)
    expect(Date.parse(stored?.updated_at ?? '')).not.toBeNaN()

    // A second PUT updates the same row (upsert, no duplicates).
    const updated = await putQuota(app, owner, { monthlyTokenLimit: 0 })
    expect(updated.status).toBe(200)
    expect(updated.body).toMatchObject({ monthlyTokenLimit: 0, remainingTokens: 0 })
    const quotaRows = await db.get<{ n: number }>('SELECT COUNT(*)::int AS n FROM org_quotas')
    expect(Number(quotaRows?.n)).toBe(1)

    // null clears it: unlimited again.
    const cleared = await putQuota(app, owner, { monthlyTokenLimit: null })
    expect(cleared.status).toBe(200)
    expect(cleared.body).toEqual({
      monthlyTokenLimit: null,
      usedTokens: 0,
      remainingTokens: null,
      periodStart: currentPeriodStart(),
    })
    expect((await getQuota(app, owner)).body.monthlyTokenLimit).toBeNull()
    expect(
      await db.get<{ monthly_token_limit: number | null }>(
        'SELECT monthly_token_limit FROM org_quotas WHERE org_id = $1',
        [owner.orgId],
      ),
    ).toMatchObject({ monthly_token_limit: null })
  })

  it('rejects invalid limits and leaves the stored value untouched', async () => {
    const owner = await registerUser(app, 'invalid@example.com', 'Invalid')
    expect((await putQuota(app, owner, { monthlyTokenLimit: 250 })).status).toBe(200)

    for (const payload of [
      { monthlyTokenLimit: -1 },
      { monthlyTokenLimit: 1.5 },
      { monthlyTokenLimit: '100' },
      { monthlyTokenLimit: true },
      {},
      [],
    ]) {
      const result = await putQuota(app, owner, payload)
      expect(result.status, JSON.stringify(payload)).toBe(400)
      expect(typeof result.body.error).toBe('string')
    }

    // The rejected writes changed nothing.
    expect((await getQuota(app, owner)).body.monthlyTokenLimit).toBe(250)
  })

  it('sums only the current UTC period and only this org', async () => {
    const owner = await registerUser(app, 'period@example.com', 'Period')
    const other = await registerUser(app, 'period-other@example.com', 'Other')
    expect((await putQuota(app, owner, { monthlyTokenLimit: 1000 })).status).toBe(200)

    const periodStart = currentPeriodStart()
    const beforePeriod = new Date(Date.parse(periodStart) - 1).toISOString() // last ms of last month
    const atStart = periodStart
    const during = new Date(Date.parse(periodStart) + 60_000).toISOString()

    // Ignored: previous month, other org.
    await addUsage(db, owner.orgId, 500, 500, beforePeriod)
    await addUsage(db, other.orgId, 700, 700, during)
    // Counted: exactly at the period boundary and later in this month.
    await addUsage(db, owner.orgId, 10, 5, atStart)
    await addUsage(db, owner.orgId, 30, 20, during)

    const { body } = await getQuota(app, owner)
    expect(body.usedTokens).toBe(65)
    expect(body.monthlyTokenLimit).toBe(1000)
    expect(body.remainingTokens).toBe(935)
    expect(body.periodStart).toBe(periodStart)

    // The other org's usage never counted towards the owner's budget, and its
    // own view is still unlimited.
    expect((await getQuota(app, other)).body).toEqual({
      monthlyTokenLimit: null,
      usedTokens: 1400,
      remainingTokens: null,
      periodStart,
    })
  })

  it('blocks a prompt when usage meets or exceeds the limit, storing nothing', async () => {
    const owner = await registerUser(app, 'blocked@example.com', 'Blocked')
    const device = await addDevice(app, owner)
    const conversation = await createConversation(app, owner, device.id)
    expect((await putQuota(app, owner, { monthlyTokenLimit: 100 })).status).toBe(200)

    // Exactly at the limit: usedTokens >= limit blocks.
    await addUsage(db, owner.orgId, 60, 40)
    expect((await getQuota(app, owner)).body.remainingTokens).toBe(0)

    const blocked = await postPrompt(app, owner, conversation.id)
    expect(blocked.status).toBe(429)
    expect(blocked.body).toEqual({ error: 'monthly token quota exceeded' })

    // Over the limit blocks too.
    await addUsage(db, owner.orgId, 1, 0)
    expect((await postPrompt(app, owner, conversation.id)).status).toBe(429)

    // No message, no extra usage row, and no run was started: a repeated prompt
    // hits the quota (429) instead of reporting an active run (409).
    expect(await getMessages(app, owner, conversation.id)).toEqual([])
    expect(await usageRowCount(db, owner.orgId)).toBe(2)
    expect((await postPrompt(app, owner, conversation.id)).status).toBe(429)

    // Raising the limit unblocks the conversation.
    expect((await putQuota(app, owner, { monthlyTokenLimit: 1000 })).status).toBe(200)
    await promptAndFinish(app, owner, conversation.id)
    expect((await getMessages(app, owner, conversation.id)).map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ])
  })

  it('allows prompts below the limit and blocks once a run reaches it', async () => {
    const owner = await registerUser(app, 'below@example.com', 'Below')
    const device = await addDevice(app, owner)
    const conversation = await createConversation(app, owner, device.id)
    expect((await putQuota(app, owner, { monthlyTokenLimit: 1000 })).status).toBe(200)

    await promptAndFinish(app, owner, conversation.id)

    // The mock run recorded input+output tokens for this org.
    const runTokens = MOCK_USAGE.inputTokens + MOCK_USAGE.outputTokens
    const afterRun = await getQuota(app, owner)
    expect(afterRun.body.usedTokens).toBe(runTokens)
    expect(afterRun.body.remainingTokens).toBe(1000 - runTokens)
    expect(await usageRowCount(db, owner.orgId)).toBe(1)

    // Set the budget to exactly what was spent: the next prompt is refused.
    expect((await putQuota(app, owner, { monthlyTokenLimit: runTokens })).status).toBe(200)
    const blocked = await postPrompt(app, owner, conversation.id)
    expect(blocked.status).toBe(429)
    expect(blocked.body).toEqual({ error: 'monthly token quota exceeded' })
    // Only the first run's user+assistant turns exist.
    expect(await getMessages(app, owner, conversation.id)).toHaveLength(2)
  })

  it('serializes concurrent cross-conversation runs for a finite quota', async () => {
    const owner = await registerUser(app, 'concurrent-quota@example.com', 'Concurrent')
    const device = await addDevice(app, owner)
    const first = await createConversation(app, owner, device.id)
    const second = await createConversation(app, owner, device.id)
    expect((await putQuota(app, owner, { monthlyTokenLimit: 100 })).status).toBe(200)

    // Each mock run reports 42+12=54 tokens only when it completes. Starting
    // both together used to persist 108 tokens against this 100-token budget.
    const restoreGet = barrierTwoConversationLookups(db)
    const results = await Promise.all([
      postPrompt(app, owner, first.id, 'first limited run'),
      postPrompt(app, owner, second.id, 'second limited run'),
    ]).finally(restoreGet)
    expect(results.map((result) => result.status).sort()).toEqual([202, 409])
    const blocked = results.find((result) => result.status === 409)
    expect(blocked?.body.error).toBe(
      'monthly token quota permits only one active run per organization; wait for the current run to finish',
    )

    const acceptedIndex = results.findIndex((result) => result.status === 202)
    const accepted = acceptedIndex === 0 ? first : second
    const rejected = acceptedIndex === 0 ? second : first
    await finishActivePrompt(app, owner, accepted.id)

    // The rejected prompt wrote no user message, audit event, usage, or run.
    expect(await getMessages(app, owner, rejected.id)).toEqual([])
    expect((await getMessages(app, owner, accepted.id)).map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ])
    expect(await usageRowCount(db, owner.orgId)).toBe(1)
    expect((await getQuota(app, owner)).body.usedTokens).toBe(
      MOCK_USAGE.inputTokens + MOCK_USAGE.outputTokens,
    )
    expect(
      await db.get<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM audit_events
          WHERE org_id = $1 AND action = 'chat.prompt'`,
        [owner.orgId],
      ),
    ).toEqual({ n: 1 })
  })

  it('keeps cross-conversation runs concurrent for an unlimited org', async () => {
    const owner = await registerUser(app, 'concurrent-unlimited@example.com', 'Unlimited concurrent')
    const device = await addDevice(app, owner)
    const first = await createConversation(app, owner, device.id)
    const second = await createConversation(app, owner, device.id)
    expect((await putQuota(app, owner, { monthlyTokenLimit: null })).status).toBe(200)

    const restoreGet = barrierTwoConversationLookups(db)
    const results = await Promise.all([
      postPrompt(app, owner, first.id, 'first unlimited run'),
      postPrompt(app, owner, second.id, 'second unlimited run'),
    ]).finally(restoreGet)
    expect(results.map((result) => result.status)).toEqual([202, 202])

    await Promise.all([
      finishActivePrompt(app, owner, first.id),
      finishActivePrompt(app, owner, second.id),
    ])
    expect(await getMessages(app, owner, first.id)).toHaveLength(2)
    expect(await getMessages(app, owner, second.id)).toHaveLength(2)
    expect(await usageRowCount(db, owner.orgId)).toBe(2)
  })

  it('never blocks an unlimited org', async () => {
    const owner = await registerUser(app, 'unlimited@example.com', 'Unlimited')
    const device = await addDevice(app, owner)
    const conversation = await createConversation(app, owner, device.id)

    // No row at all: unlimited by default.
    await addUsage(db, owner.orgId, 5_000_000, 5_000_000)
    await promptAndFinish(app, owner, conversation.id)
    expect((await getQuota(app, owner)).body.monthlyTokenLimit).toBeNull()

    // Explicitly cleared limit: still unlimited.
    expect((await putQuota(app, owner, { monthlyTokenLimit: null })).status).toBe(200)
    await promptAndFinish(app, owner, conversation.id)
    const quota = await getQuota(app, owner)
    expect(quota.body.monthlyTokenLimit).toBeNull()
    expect(quota.body.remainingTokens).toBeNull()
    expect(quota.body.usedTokens).toBeGreaterThan(10_000_000)
    expect(await getMessages(app, owner, conversation.id)).toHaveLength(4)
  })

  it('audits quota.set with the new limit', async () => {
    const owner = await registerUser(app, 'audit-quota@example.com', 'Audit')
    const other = await registerUser(app, 'audit-other@example.com', 'Other')
    expect((await putQuota(app, owner, { monthlyTokenLimit: 500 })).status).toBe(200)
    expect((await putQuota(app, owner, { monthlyTokenLimit: null })).status).toBe(200)

    const rows = await db.all<{
      org_id: string
      actor_user_id: string
      action: string
      target_type: string
      target_id: string
      metadata_json: string
    }>(
      `SELECT org_id, actor_user_id, action, target_type, target_id, metadata_json
         FROM audit_events
        WHERE action = $1 AND org_id = $2
        ORDER BY created_at ASC`,
      ['quota.set', owner.orgId],
    )
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      org_id: owner.orgId,
      actor_user_id: owner.id,
      action: 'quota.set',
      target_type: 'org',
      target_id: owner.orgId,
    })
    expect(JSON.parse(rows[0].metadata_json)).toEqual({ monthlyTokenLimit: 500 })
    expect(JSON.parse(rows[1].metadata_json)).toEqual({ monthlyTokenLimit: null })

    // The audit log is org-scoped: no quota.set row for the other org.
    expect(
      await db.get('SELECT 1 AS x FROM audit_events WHERE action = $1 AND org_id = $2', [
        'quota.set',
        other.orgId,
      ]),
    ).toBeUndefined()
  })

  it('isolates quotas between orgs', async () => {
    const ownerA = await registerUser(app, 'iso-a@example.com', 'Alpha')
    const ownerB = await registerUser(app, 'iso-b@example.com', 'Beta')
    const deviceA = await addDevice(app, ownerA, 'a-device')
    const deviceB = await addDevice(app, ownerB, 'b-device')
    const conversationA = await createConversation(app, ownerA, deviceA.id)
    const conversationB = await createConversation(app, ownerB, deviceB.id)

    expect((await putQuota(app, ownerA, { monthlyTokenLimit: 1 })).status).toBe(200)
    await addUsage(db, ownerA.orgId, 5, 0)

    // A is blocked; B is untouched (unlimited, zero usage) and can still run.
    expect((await postPrompt(app, ownerA, conversationA.id)).status).toBe(429)
    const quotaB = await getQuota(app, ownerB)
    expect(quotaB.body).toMatchObject({
      monthlyTokenLimit: null,
      usedTokens: 0,
      remainingTokens: null,
    })
    await promptAndFinish(app, ownerB, conversationB.id)

    // B's prompt cannot affect A's quota and only A has a quota row.
    const quotaA = await getQuota(app, ownerA)
    expect(quotaA.body.usedTokens).toBe(5)
    expect(quotaA.body.monthlyTokenLimit).toBe(1)
    const rows = await db.all<{ org_id: string }>('SELECT org_id FROM org_quotas')
    expect(rows.map((row) => row.org_id)).toEqual([ownerA.orgId])

    // B setting a limit changes only B.
    expect((await putQuota(app, ownerB, { monthlyTokenLimit: 250 })).status).toBe(200)
    expect((await getQuota(app, ownerA)).body.monthlyTokenLimit).toBe(1)
    expect((await getQuota(app, ownerB)).body.monthlyTokenLimit).toBe(250)

    // Direct helper call with another org's id stays scoped to that id.
    expect((await getOrgQuota(db, ownerB.orgId)).usedTokens).toBe(
      MOCK_USAGE.inputTokens + MOCK_USAGE.outputTokens,
    )
  })
})
