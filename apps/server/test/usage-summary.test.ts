/**
 * Usage summary tests (`GET /api/usage/summary`, see docs/usage.md):
 * aggregation correctness across models/devices/users/days, scope
 * enforcement (members see only their own rows, owners/admins see the org,
 * other orgs are invisible), range filtering, the "unknown" bucket for
 * pre-v20 rows without dimensions, the conversation fallback for those rows,
 * and the v20 write path (a finished run records user/device/model).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts); routes
 * are wired on a local Fastify instance, like test/quota.test.ts does.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Conversation, Device } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { MOCK_PERMISSION_ID, MOCK_USAGE } from '../src/acp/mock.js'
import type { UsageSummary } from '../src/usage-summary.js'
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
    payload: { deviceId, harness: 'mock', title: 'Usage chat' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

interface SeedUsage {
  orgId: string
  conversationId?: string | null
  userId?: string | null
  deviceId?: string | null
  model?: string | null
  inputTokens: number
  outputTokens: number
  createdAt?: string
}

/** Insert a usage row directly so aggregation inputs are exact. */
async function addUsage(db: Db, seed: SeedUsage): Promise<void> {
  await db.run(
    `INSERT INTO usage_events (
       id, org_id, conversation_id, user_id, device_id, model,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       context_used, duration_ms, ttft_ms, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, 0, 0, 0, $9)`,
    [
      newId(),
      seed.orgId,
      seed.conversationId ?? null,
      seed.userId ?? null,
      seed.deviceId ?? null,
      seed.model ?? null,
      seed.inputTokens,
      seed.outputTokens,
      seed.createdAt ?? nowIso(),
    ],
  )
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
}

async function getSummary(
  app: FastifyInstance,
  user: { cookie: string },
  query = 'days=30',
): Promise<{ status: number; body: UsageSummary & { error?: string } }> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/usage/summary?${query}`,
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as UsageSummary & { error?: string } }
}

describe('usage summary', () => {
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

  it('aggregates totals and breakdowns by model, device and user for an admin', async () => {
    const owner = await registerUser(app, 'owner@example.com', 'Owner')
    const member = await joinOrg(app, db, owner, 'member@example.com', 'Member')
    const laptop = await addDevice(app, owner, 'laptop')
    const desktop = await addDevice(app, owner, 'desktop')

    await addUsage(db, {
      orgId: owner.orgId, userId: owner.id, deviceId: laptop.id, model: 'prov/model-a',
      inputTokens: 100, outputTokens: 50,
    })
    await addUsage(db, {
      orgId: owner.orgId, userId: owner.id, deviceId: laptop.id, model: 'prov/model-a',
      inputTokens: 10, outputTokens: 5,
    })
    await addUsage(db, {
      orgId: owner.orgId, userId: member.id, deviceId: desktop.id, model: 'prov/model-b',
      inputTokens: 200, outputTokens: 20,
    })

    const { status, body } = await getSummary(app, owner)
    expect(status).toBe(200)
    expect(body.scope).toBe('org')
    expect(body.totals).toMatchObject({
      inputTokens: 310,
      outputTokens: 75,
      totalTokens: 385,
      eventCount: 3,
    })

    expect(body.byModel).toEqual([
      expect.objectContaining({ key: 'prov/model-b', totalTokens: 220, eventCount: 1 }),
      expect.objectContaining({ key: 'prov/model-a', totalTokens: 165, eventCount: 2 }),
    ])
    expect(body.byDevice).toEqual([
      expect.objectContaining({ key: desktop.id, label: 'desktop', totalTokens: 220 }),
      expect.objectContaining({ key: laptop.id, label: 'laptop', totalTokens: 165 }),
    ])
    expect(body.byUser).toEqual([
      expect.objectContaining({ key: member.id, label: 'Member', totalTokens: 220 }),
      expect.objectContaining({ key: owner.id, label: 'Owner', totalTokens: 165 }),
    ])
    const today = body.byDay.reduce((acc, row) => acc + row.totalTokens, 0)
    expect(today).toBe(385)
  })

  it('restricts a member to their own rows and hides the per-user breakdown', async () => {
    const owner = await registerUser(app, 'owner2@example.com', 'Owner')
    const member = await joinOrg(app, db, owner, 'member2@example.com', 'Member')
    const device = await addDevice(app, owner)

    await addUsage(db, {
      orgId: owner.orgId, userId: member.id, deviceId: device.id, model: 'prov/model-a',
      inputTokens: 30, outputTokens: 10,
    })
    await addUsage(db, {
      orgId: owner.orgId, userId: owner.id, deviceId: device.id, model: 'prov/model-a',
      inputTokens: 900, outputTokens: 900,
    })
    // Unattributed rows are not the member's either.
    await addUsage(db, { orgId: owner.orgId, inputTokens: 500, outputTokens: 500 })

    const { status, body } = await getSummary(app, member)
    expect(status).toBe(200)
    expect(body.scope).toBe('self')
    expect(body.totals).toMatchObject({ inputTokens: 30, outputTokens: 10, totalTokens: 40, eventCount: 1 })
    expect(body.byUser).toBeNull()
    expect(body.byModel).toEqual([
      expect.objectContaining({ key: 'prov/model-a', totalTokens: 40 }),
    ])
  })

  it('never leaks another org, even to its owner', async () => {
    const alice = await registerUser(app, 'alice@example.com', 'Alice')
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    await addUsage(db, { orgId: alice.orgId, userId: alice.id, inputTokens: 10, outputTokens: 1 })
    await addUsage(db, { orgId: bob.orgId, userId: bob.id, inputTokens: 999, outputTokens: 999 })

    const { body } = await getSummary(app, alice)
    expect(body.totals.totalTokens).toBe(11)
    expect(body.byUser).toEqual([
      expect.objectContaining({ key: alice.id, totalTokens: 11 }),
    ])
  })

  it('filters by range: presets and explicit from/to', async () => {
    const owner = await registerUser(app, 'owner3@example.com', 'Owner')
    await addUsage(db, {
      orgId: owner.orgId, userId: owner.id, inputTokens: 10, outputTokens: 0,
      createdAt: daysAgo(2),
    })
    await addUsage(db, {
      orgId: owner.orgId, userId: owner.id, inputTokens: 100, outputTokens: 0,
      createdAt: daysAgo(40),
    })

    expect((await getSummary(app, owner, 'days=7')).body.totals.totalTokens).toBe(10)
    expect((await getSummary(app, owner, 'days=30')).body.totals.totalTokens).toBe(10)
    expect((await getSummary(app, owner, 'days=90')).body.totals.totalTokens).toBe(110)

    const explicit = await getSummary(
      app,
      owner,
      `from=${encodeURIComponent(daysAgo(3))}&to=${encodeURIComponent(daysAgo(1))}`,
    )
    expect(explicit.body.totals.totalTokens).toBe(10)

    expect((await getSummary(app, owner, 'days=14')).status).toBe(400)
    expect((await getSummary(app, owner, `from=${encodeURIComponent(daysAgo(1))}`)).status).toBe(400)
    expect(
      (await getSummary(app, owner, `from=${encodeURIComponent(daysAgo(1))}&to=${encodeURIComponent(daysAgo(3))}`))
        .status,
    ).toBe(400)
  })

  it('buckets pre-v20 rows without dimensions as unknown, with a conversation fallback', async () => {
    const owner = await registerUser(app, 'owner4@example.com', 'Owner')
    const device = await addDevice(app, owner, 'fallback-laptop')
    const conversation = await createConversation(app, owner, device.id)
    // Give the conversation a model the way the model picker would.
    await db.run('UPDATE conversations SET model = $1 WHERE id = $2', ['prov/legacy', conversation.id])

    // Legacy row: no dimensions, but its conversation still resolves them.
    await addUsage(db, {
      orgId: owner.orgId, conversationId: conversation.id, inputTokens: 40, outputTokens: 10,
    })
    // Legacy row with no conversation at all: honestly unknown everywhere.
    await addUsage(db, { orgId: owner.orgId, inputTokens: 7, outputTokens: 3 })

    const { body } = await getSummary(app, owner)
    expect(body.totals.totalTokens).toBe(60)
    expect(body.byModel).toEqual([
      expect.objectContaining({ key: 'prov/legacy', totalTokens: 50 }),
      expect.objectContaining({ key: 'unknown', label: 'Unknown', totalTokens: 10 }),
    ])
    expect(body.byDevice).toEqual([
      expect.objectContaining({ key: device.id, label: 'fallback-laptop', totalTokens: 50 }),
      expect.objectContaining({ key: 'unknown', label: 'Unknown', totalTokens: 10 }),
    ])
    expect(body.byUser).toEqual([
      expect.objectContaining({ key: owner.id, label: 'Owner', totalTokens: 50 }),
      expect.objectContaining({ key: 'unknown', label: 'Unknown', totalTokens: 10 }),
    ])
  })

  it('records user, device and model on usage rows written by a run (schema v20)', async () => {
    const owner = await registerUser(app, 'owner5@example.com', 'Owner')
    const device = await addDevice(app, owner)
    const conversation = await createConversation(app, owner, device.id)

    const prompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/prompt`,
      headers: { cookie: owner.cookie },
      payload: { text: 'hello usage' },
    })
    expect(prompt.statusCode).toBe(202)
    const permission = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/permissions/${MOCK_PERMISSION_ID}`,
      headers: { cookie: owner.cookie },
      payload: { optionId: 'allow' },
    })
    expect(permission.statusCode).toBe(200)

    let messages: ChatMessage[] = []
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversation.id}/messages`,
        headers: { cookie: owner.cookie },
      })
      messages = res.json() as ChatMessage[]
      if (messages.some((message) => message.role === 'assistant')) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(messages.some((message) => message.role === 'assistant')).toBe(true)

    const row = await db.get<{ user_id: string | null; device_id: string | null; model: string | null }>(
      'SELECT user_id, device_id, model FROM usage_events WHERE conversation_id = $1',
      [conversation.id],
    )
    expect(row?.user_id).toBe(owner.id)
    expect(row?.device_id).toBe(device.id)
    // The mock conversation has no model selected, so the column is honestly NULL.
    expect(row?.model).toBeNull()

    const { body } = await getSummary(app, owner)
    expect(body.totals).toMatchObject({
      inputTokens: MOCK_USAGE.inputTokens,
      outputTokens: MOCK_USAGE.outputTokens,
    })
    expect(body.byUser).toEqual([
      expect.objectContaining({ key: owner.id, totalTokens: MOCK_USAGE.inputTokens + MOCK_USAGE.outputTokens }),
    ])
  })

  it('requires a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/usage/summary?days=30' })
    expect(res.statusCode).toBe(401)
  })
})
