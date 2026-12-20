/**
 * Mission Control per-user isolation tests.
 *
 * Devices and conversations are scoped to their owners, and
 * `GET /api/activity` must enforce the same per-user boundary rather
 * than filtering by org membership alone, so one org member cannot see
 * another member's live runs, finished runs, scheduled-task runs, or
 * pending-approval counts — titles, device names, who ran what, and
 * when. The activity feed is per-user too, for ALL roles (visibility is
 * use, not management — admins get no bypass). These tests pin that:
 *
 *   - member B's feed contains NONE of member A's live runs, finished
 *     runs, scheduled-task runs, or pending approvals (asserted on
 *     titles / ids / task names, not just counts);
 *   - A's own feed still shows A's items completely;
 *   - an org ADMIN's feed likewise contains only the admin's own
 *     activity — and the admin cannot see A's either.
 *
 * Scaffolding follows notifications.test.ts (shared run registry, mock
 * harness) and isolation.test.ts (joinOrg membership moves).
 *
 * Run from `apps/server`: npx vitest run test/activity-isolation.test.ts
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ActivityFeed, AppNotification, Conversation, Device } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { nowIso } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { createRunRegistry, recordFinishedRun } from '../src/runs.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerActivityRoutes } from '../src/routes/activity.js'
import { registerNotificationRoutes } from '../src/routes/notifications.js'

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
  const runs = createRunRegistry()
  registerChatRoutes(app, db, { runs })
  registerActivityRoutes(app, db, runs)
  registerNotificationRoutes(app, db, runs)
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

async function login(app: FastifyInstance, email: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  return sessionCookie(res)
}

/** Move an already-registered user into `orgId` with `role` (single membership). */
async function joinOrg(db: Db, user: TestUser, orgId: string, role: string): Promise<void> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
}

async function addDevice(app: FastifyInstance, user: TestUser, name: string): Promise<Device> {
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
    payload: { deviceId, harness: 'mock' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

/** Give a conversation a recognizable title (the feed surfaces titles). */
async function setTitle(db: Db, conversationId: string, title: string): Promise<void> {
  await db.run('UPDATE conversations SET title = $1 WHERE id = $2', [title, conversationId])
}

async function postPrompt(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text: 'hello' },
  })
  return res.statusCode
}

async function getActivity(app: FastifyInstance, user: TestUser): Promise<ActivityFeed> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/activity',
    headers: { cookie: user.cookie },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as ActivityFeed
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** Start a mock run for `user` and wait until it sits in waiting_approval. */
async function startWaitingRun(
  app: FastifyInstance,
  db: Db,
  user: TestUser,
  deviceName: string,
  title: string,
): Promise<{ conversation: Conversation; device: Device }> {
  const device = await addDevice(app, user, deviceName)
  const conversation = await createConversation(app, user, device.id)
  await setTitle(db, conversation.id, title)
  expect(await postPrompt(app, user, conversation.id)).toBe(202)
  await waitFor(async () => {
    const feed = await getActivity(app, user)
    return feed.live.some(
      (run) => run.conversationId === conversation.id && run.status === 'waiting_approval',
    )
  })
  return { conversation, device }
}

/** Approve the user's pending approval notification, finishing their run. */
async function approveRun(app: FastifyInstance, user: TestUser): Promise<void> {
  let notification: AppNotification | undefined
  await waitFor(async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/notifications',
      headers: { cookie: user.cookie },
    })
    const list = res.json() as { notifications: AppNotification[] }
    notification = list.notifications.find((entry) => entry.type === 'approval_needed')
    return Boolean(notification)
  })
  const res = await app.inject({
    method: 'POST',
    url: `/api/notifications/${notification?.id}/act`,
    headers: { cookie: user.cookie },
    payload: { decision: 'approve' },
  })
  expect(res.statusCode).toBe(200)
}

describe('mission control per-user isolation', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser // org owner
  let bob: TestUser // plain member of alice's org
  let carol: TestUser // admin of alice's org

  beforeEach(async () => {
    process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
    db = await createTestDb()
    app = await buildApp(db)

    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
    await joinOrg(db, bob, alice.orgId, 'member')
    bob = { ...bob, orgId: alice.orgId, cookie: await login(app, 'bob@example.com') }
    carol = await registerUser(app, 'carol@example.com', 'Carol')
    await joinOrg(db, carol, alice.orgId, 'admin')
    carol = { ...carol, orgId: alice.orgId, cookie: await login(app, 'carol@example.com') }
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    delete process.env[ALLOW_MOCK_HARNESS_ENV]
  })

  it("hides a member's live run, pending approvals and finished runs from the other member and from an admin", async () => {
    const { conversation, device } = await startWaitingRun(
      app,
      db,
      alice,
      'alice-laptop',
      'Alice secret project',
    )

    // Alice's own feed shows the run completely, approval count included.
    const aliceFeed = await getActivity(app, alice)
    expect(aliceFeed.live).toHaveLength(1)
    expect(aliceFeed.live[0]).toMatchObject({
      conversationId: conversation.id,
      conversationTitle: 'Alice secret project',
      deviceId: device.id,
      deviceName: 'alice-laptop',
      userId: alice.id,
      pendingApprovals: 1,
    })

    // Bob (member) and Carol (admin) see none of it — by id, title, or
    // device name, not just by count.
    for (const other of [bob, carol]) {
      const feed = await getActivity(app, other)
      expect(feed.live).toEqual([])
      expect(feed.recent).toEqual([])
      const serialized = JSON.stringify(feed)
      expect(serialized).not.toContain(conversation.id)
      expect(serialized).not.toContain('Alice secret project')
      expect(serialized).not.toContain('alice-laptop')
    }

    // Finish the run; the finished row is Alice's alone too.
    await approveRun(app, alice)
    await waitFor(async () => {
      const feed = await getActivity(app, alice)
      return feed.recent.some((run) => run.conversationId === conversation.id)
    })
    const aliceAfter = await getActivity(app, alice)
    expect(aliceAfter.live).toEqual([])
    expect(aliceAfter.recent).toHaveLength(1)
    expect(aliceAfter.recent[0]).toMatchObject({
      conversationId: conversation.id,
      conversationTitle: 'Alice secret project',
      deviceName: 'alice-laptop',
      outcome: 'completed',
    })
    for (const other of [bob, carol]) {
      const feed = await getActivity(app, other)
      expect(feed.recent).toEqual([])
      expect(JSON.stringify(feed)).not.toContain('Alice secret project')
    }
  })

  it("scopes scheduled-task runs in the feed to the task's creator", async () => {
    const aliceDevice = await addDevice(app, alice, 'alice-box')
    const aliceConversation = await createConversation(app, alice, aliceDevice.id)
    await setTitle(db, aliceConversation.id, 'Alice nightly work')
    const bobDevice = await addDevice(app, bob, 'bob-box')
    const bobConversation = await createConversation(app, bob, bobDevice.id)
    await setTitle(db, bobConversation.id, 'Bob weekly work')

    const startedAt = new Date(Date.now() - 60_000).toISOString()
    await recordFinishedRun(db, {
      orgId: alice.orgId,
      conversationId: aliceConversation.id,
      deviceId: aliceDevice.id,
      userId: alice.id,
      model: null,
      harness: 'mock',
      startedAt,
      finishedAt: nowIso(),
      outcome: 'completed',
      scheduledTaskName: 'Alice nightly task',
    })
    await recordFinishedRun(db, {
      orgId: alice.orgId,
      conversationId: bobConversation.id,
      deviceId: bobDevice.id,
      userId: bob.id,
      model: null,
      harness: 'mock',
      startedAt,
      finishedAt: nowIso(),
      outcome: 'completed',
      scheduledTaskName: 'Bob weekly task',
    })

    const aliceFeed = await getActivity(app, alice)
    expect(aliceFeed.recent).toHaveLength(1)
    expect(aliceFeed.recent[0]).toMatchObject({
      conversationId: aliceConversation.id,
      scheduledTaskName: 'Alice nightly task',
    })
    expect(JSON.stringify(aliceFeed)).not.toContain('Bob weekly task')
    expect(JSON.stringify(aliceFeed)).not.toContain(bobConversation.id)

    const bobFeed = await getActivity(app, bob)
    expect(bobFeed.recent).toHaveLength(1)
    expect(bobFeed.recent[0]).toMatchObject({
      conversationId: bobConversation.id,
      scheduledTaskName: 'Bob weekly task',
    })
    expect(JSON.stringify(bobFeed)).not.toContain('Alice nightly task')
    expect(JSON.stringify(bobFeed)).not.toContain(aliceConversation.id)

    // The admin sees neither member's scheduled runs.
    const carolFeed = await getActivity(app, carol)
    expect(carolFeed.recent).toEqual([])
  })

  it("shows an admin only the admin's own live activity", async () => {
    const { conversation } = await startWaitingRun(
      app,
      db,
      carol,
      'carol-laptop',
      'Carol own work',
    )

    const carolFeed = await getActivity(app, carol)
    expect(carolFeed.live).toHaveLength(1)
    expect(carolFeed.live[0]).toMatchObject({
      conversationId: conversation.id,
      conversationTitle: 'Carol own work',
      userId: carol.id,
      pendingApprovals: 1,
    })

    // Not the org owner, not a plain member: the admin's run is hers alone.
    for (const other of [alice, bob]) {
      const feed = await getActivity(app, other)
      expect(feed.live).toEqual([])
      expect(JSON.stringify(feed)).not.toContain('Carol own work')
      expect(JSON.stringify(feed)).not.toContain(conversation.id)
    }
  })
})
