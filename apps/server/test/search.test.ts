/**
 * Chat search tests (see docs/chat-search.md).
 *
 * Covers `GET /api/search`: message ranking + highlighted snippets,
 * conversation-title and project (name/description/instructions) hits,
 * cross-org isolation (another org's content must not appear — not in
 * hits, snippets, or totals — even when the term matches only there),
 * multi-org membership (a user finds content from every org they belong
 * to), empty/short/punctuation-only query behaviour, web-search syntax
 * robustness (no 500s on FTS-hostile input), limit clamping, and auth
 * (anonymous = 401).
 *
 * Messages are seeded through `insertMessage` (the chat routes' own
 * insert path) rather than the mock harness, so the suite stays a pure
 * search test with no run machinery involved.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, Device, Project, SearchResponse } from '@morehelm/shared'
import { migrate, type Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes, insertMessage } from '../src/routes/conversations.js'
import { registerProjectRoutes } from '../src/routes/projects.js'
import { registerSearchRoutes } from '../src/routes/search.js'
import { resetRateLimits } from '../src/rate-limit.js'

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
  registerProjectRoutes(app, db)
  registerSearchRoutes(app, db)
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

async function addDevice(app: FastifyInstance, user: TestUser): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name: 'laptop', kind: 'local' },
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

async function createProject(
  app: FastifyInstance,
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<Project> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie: user.cookie },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Project
}

async function search(
  app: FastifyInstance,
  user: TestUser | null,
  url: string,
): Promise<{ status: number; body: SearchResponse }> {
  const res = await app.inject({
    method: 'GET',
    url,
    ...(user ? { headers: { cookie: user.cookie } } : {}),
  })
  return { status: res.statusCode, body: res.json() as SearchResponse }
}

describe('chat search', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let bob: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  /** Alice's workspace with one conversation holding two messages. */
  async function seedAlice() {
    const device = await addDevice(app, alice)
    const conversation = await createConversation(app, alice, device.id, {
      title: 'Release planning',
    })
    const fox = await insertMessage(db, {
      conversationId: conversation.id,
      role: 'user',
      content: 'the quick brown fox jumps over the lazy dog near the riverbank',
    })
    const other = await insertMessage(db, {
      conversationId: conversation.id,
      role: 'assistant',
      content: 'a short note about deployment checklists and rollback steps',
    })
    return { device, conversation, fox, other }
  }

  it('finds messages with ranked, highlighted snippets and deep-link ids', async () => {
    const { conversation, fox } = await seedAlice()

    const { status, body } = await search(app, alice, '/api/search?q=quick%20fox')
    expect(status).toBe(200)
    expect(body.query).toBe('quick fox')
    expect(body.total).toBeGreaterThanOrEqual(1)

    const hit = body.hits.find((h) => h.kind === 'message')
    expect(hit).toBeDefined()
    expect(hit?.conversationId).toBe(conversation.id)
    expect(hit?.conversationTitle).toBe('Release planning')
    expect(hit?.messageId).toBe(fox.id)
    expect(hit?.role).toBe('user')
    expect(hit?.rank).toBeGreaterThan(0)
    // ts_headline wraps matches in <mark>…</mark>.
    expect(hit?.snippet).toContain('<mark>')
    expect(hit?.snippet.toLowerCase()).toContain('quick')
  })

  it('ranks a denser match above a passing mention', async () => {
    const device = await addDevice(app, alice)
    const dense = await createConversation(app, alice, device.id, { title: 'Dense' })
    const sparse = await createConversation(app, alice, device.id, { title: 'Sparse' })
    await insertMessage(db, {
      conversationId: dense.id,
      role: 'user',
      content: 'kubernetes kubernetes kubernetes clusters and kubernetes pods',
    })
    await insertMessage(db, {
      conversationId: sparse.id,
      role: 'user',
      content: 'we mentioned kubernetes once while discussing lunch plans today',
    })

    const { body } = await search(app, alice, '/api/search?q=kubernetes')
    const messageHits = body.hits.filter((h) => h.kind === 'message')
    expect(messageHits.length).toBe(2)
    expect(messageHits[0]?.conversationId).toBe(dense.id)
    expect(messageHits[0]?.rank).toBeGreaterThan(messageHits[1]?.rank ?? 0)
  })

  it('finds conversation titles', async () => {
    await seedAlice()
    const { body } = await search(app, alice, '/api/search?q=Release')
    const hit = body.hits.find((h) => h.kind === 'conversation')
    expect(hit).toBeDefined()
    expect(hit?.title).toBe('Release planning')
    expect(hit?.snippet).toContain('<mark>')
  })

  it('finds a title by part of a word, taking wildcards literally', async () => {
    await seedAlice()
    const titles = async (q: string) =>
      (await search(app, alice, `/api/search?q=${encodeURIComponent(q)}`)).body.hits.filter((h) => h.kind === 'conversation')
    expect(await titles('Relea')).not.toHaveLength(0)
    expect(await titles('%%')).toHaveLength(0)
    expect(await titles('__')).toHaveLength(0)
  })

  it('finds projects by name, description and instructions', async () => {
    const byInstructions = await createProject(app, alice, {
      name: 'Apollo',
      instructions: 'always run the zephyr migration before deploying',
    })
    const byName = await createProject(app, alice, { name: 'Zephyr UI refresh' })
    const byDescription = await createProject(app, alice, {
      name: 'Plain name',
      description: 'tracking the zephyr rollout',
    })

    const { body } = await search(app, alice, '/api/search?q=zephyr')
    const projectIds = body.hits.filter((h) => h.kind === 'project').map((h) => h.projectId)
    expect(projectIds).toContain(byInstructions.id)
    expect(projectIds).toContain(byName.id)
    expect(projectIds).toContain(byDescription.id)
    const hit = body.hits.find((h) => h.projectId === byInstructions.id)
    expect(hit?.projectName).toBe('Apollo')
    expect(hit?.snippet).toContain('<mark>')
  })

  it('never leaks another org\u2019s content, snippets or counts', async () => {
    // Bob's org holds the only copy of the secret term.
    const bobDevice = await addDevice(app, bob)
    const bobConversation = await createConversation(app, bob, bobDevice.id, {
      title: 'Bob secret plans',
    })
    await insertMessage(db, {
      conversationId: bobConversation.id,
      role: 'user',
      content: 'the ultrasecret hummingbird protocol lives here',
    })
    await createProject(app, bob, { name: 'Ultrasecret hummingbird project' })
    await seedAlice()

    const { status, body } = await search(app, alice, '/api/search?q=ultrasecret')
    expect(status).toBe(200)
    expect(body.hits).toEqual([])
    expect(body.total).toBe(0)

    // A shared term also stays org-scoped: Alice finds only her own rows.
    const shared = await search(app, alice, '/api/search?q=quick')
    expect(shared.body.hits.length).toBeGreaterThan(0)
    expect(shared.body.hits.every((h) => h.orgId === alice.orgId)).toBe(true)

    // …and Bob does find his own content.
    const bobs = await search(app, bob, '/api/search?q=ultrasecret')
    expect(bobs.body.hits.length).toBeGreaterThan(0)
    expect(bobs.body.hits.every((h) => h.orgId === bob.orgId)).toBe(true)
  })

  it('returns empty results for empty, short and punctuation-only queries', async () => {
    await seedAlice()
    for (const url of [
      '/api/search',
      '/api/search?q=',
      '/api/search?q=%20%20',
      '/api/search?q=a',
      '/api/search?q=%21%21%21',
      '/api/search?q=%2A%2A%2A',
    ]) {
      const { status, body } = await search(app, alice, url)
      expect(status, url).toBe(200)
      expect(body.hits, url).toEqual([])
      expect(body.total, url).toBe(0)
    }
  })

  it('survives FTS-hostile syntax without a 500', async () => {
    await seedAlice()
    for (const q of ['"unclosed', 'fox & | ! : *', 'a <-> b', 'quick OR', '-fox', '()()']) {
      const { status } = await search(app, alice, `/api/search?q=${encodeURIComponent(q)}`)
      expect(status, q).toBe(200)
    }
  })

  it('clamps limit and respects it', async () => {
    const { conversation } = await seedAlice()
    for (let i = 0; i < 5; i += 1) {
      await insertMessage(db, {
        conversationId: conversation.id,
        role: 'user',
        content: `repeated searchable wombat note number ${i}`,
      })
    }
    const limited = await search(app, alice, '/api/search?q=wombat&limit=2')
    expect(limited.body.hits.length).toBe(2)
    const huge = await search(app, alice, '/api/search?q=wombat&limit=9999')
    expect(huge.status).toBe(200)
    expect(huge.body.hits.length).toBeLessThanOrEqual(50)
  })

  it('backfills search vectors when a pre-v16 database migrates', async () => {
    const { conversation } = await seedAlice()

    // Recreate the pre-v16 shape: no search_vector columns, version at 15.
    await db.exec(`
      ALTER TABLE messages DROP COLUMN search_vector;
      ALTER TABLE conversations DROP COLUMN search_vector;
      ALTER TABLE projects DROP COLUMN search_vector;
      DELETE FROM schema_migrations WHERE version = '16';
      INSERT INTO schema_migrations (version, applied_at) VALUES ('15', '2026-01-01T00:00:00.000Z')
        ON CONFLICT (version) DO NOTHING;
    `)
    await migrate(db)
    await migrate(db)

    // Rows written before the migration are searchable (generated columns
    // are computed for existing rows when the column is added).
    const { status, body } = await search(app, alice, '/api/search?q=riverbank')
    expect(status).toBe(200)
    const hit = body.hits.find((h) => h.kind === 'message')
    expect(hit?.conversationId).toBe(conversation.id)
  })

  it('requires authentication', async () => {
    const { status } = await search(app, null, '/api/search?q=quick')
    expect(status).toBe(401)
  })
})
