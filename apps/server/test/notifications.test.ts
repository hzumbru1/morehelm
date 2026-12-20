/**
 * Mission Control + notifications tests: the org-scoped activity feed, the
 * per-user notification center (CRUD / mark-read / tenancy), the
 * approval-from-notification path through the run registry, preferences,
 * and Web Push subscription plumbing — all on the mock harness and an
 * in-memory database, following chat.test.ts's app/inject patterns.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { generateVAPIDKeys } from 'web-push'
import type {
  ActivityFeed,
  AppNotification,
  Conversation,
  Device,
  NotificationList,
  NotificationPreferences,
  PushPublicKey,
} from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'
import { createRunRegistry } from '../src/runs.js'
import {
  PUSH_SEND_MAX_ATTEMPTS,
  __resetVapidCacheForTests,
  createNotification,
  resolveVapidSubject,
  savePushSubscription,
  updateNotificationPreferences,
} from '../src/notifications.js'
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
    payload: { deviceId, harness: 'mock' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

async function postPrompt(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  text = 'hello',
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text },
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

async function getNotifications(
  app: FastifyInstance,
  user: TestUser,
): Promise<NotificationList> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/notifications',
    headers: { cookie: user.cookie },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as NotificationList
}

/** Poll an async getter until it returns a value (server work is async). */
async function waitFor<T>(
  get: () => Promise<T | undefined | null>,
  timeoutMs = 6000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await get()
    if (value !== undefined && value !== null) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

/** Start a mock run and wait until Mission Control shows it waiting. */
async function startWaitingRun(
  app: FastifyInstance,
  user: TestUser,
): Promise<{ conversation: Conversation; device: Device }> {
  const device = await addDevice(app, user)
  const conversation = await createConversation(app, user, device.id)
  expect(await postPrompt(app, user, conversation.id)).toBe(202)
  await waitFor(async () => {
    const feed = await getActivity(app, user)
    return feed.live.find((run) => run.status === 'waiting_approval')
  })
  return { conversation, device }
}

async function waitForNotification(
  app: FastifyInstance,
  user: TestUser,
  type: AppNotification['type'],
): Promise<AppNotification> {
  return waitFor(async () => {
    const list = await getNotifications(app, user)
    return list.notifications.find((entry) => entry.type === type)
  })
}

async function actOnNotification(
  app: FastifyInstance,
  user: TestUser,
  notificationId: string,
  decision: 'approve' | 'deny',
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/notifications/${notificationId}/act`,
    headers: { cookie: user.cookie },
    payload: { decision },
  })
  return res.statusCode
}

describe('mission control + notifications', () => {
  let db: Db
  let app: FastifyInstance

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('returns an empty feed for a user with nothing running', async () => {
    const user = await registerUser(app, 'empty@example.com', 'Empty Erin')
    expect(await getActivity(app, user)).toEqual({ live: [], recent: [] })
    const list = await getNotifications(app, user)
    expect(list.notifications).toEqual([])
    expect(list.unreadCount).toBe(0)
  })

  it('shows a waiting run in Mission Control and hides it from other orgs', async () => {
    const owner = await registerUser(app, 'owner@example.com', 'Olive Owner')
    const { conversation, device } = await startWaitingRun(app, owner)

    const feed = await getActivity(app, owner)
    expect(feed.live).toHaveLength(1)
    const live = feed.live[0]
    expect(live).toMatchObject({
      conversationId: conversation.id,
      deviceId: device.id,
      deviceName: 'laptop',
      status: 'waiting_approval',
      userId: owner.id,
      userName: 'Olive Owner',
      pendingApprovals: 1,
    })
    expect(live?.elapsedMs).toBeGreaterThanOrEqual(0)

    // Tenancy: a user in another org sees none of it.
    const stranger = await registerUser(app, 'stranger@example.com', 'Stan Stranger')
    expect(await getActivity(app, stranger)).toEqual({ live: [], recent: [] })
    expect((await getNotifications(app, stranger)).notifications).toEqual([])
  })

  it('creates an approval notification whose approve action finishes the run', async () => {
    const owner = await registerUser(app, 'approve@example.com', 'Amy Approve')
    const { conversation } = await startWaitingRun(app, owner)

    const approval = await waitForNotification(app, owner, 'approval_needed')
    expect(approval.conversationId).toBe(conversation.id)
    expect(approval.read).toBe(false)
    expect(approval.approval).toMatchObject({
      requestId: MOCK_PERMISSION_ID,
      approveOptionId: 'allow',
      denyOptionId: 'deny',
      resolved: false,
    })
    expect((await getNotifications(app, owner)).unreadCount).toBe(1)

    expect(await actOnNotification(app, owner, approval.id, 'approve')).toBe(200)

    // The run completes: a run_finished notification arrives, the approval
    // notification is resolved, and Mission Control moves the run to recent.
    await waitForNotification(app, owner, 'run_finished')
    const after = await getNotifications(app, owner)
    const resolved = after.notifications.find((entry) => entry.id === approval.id)
    expect(resolved?.approval?.resolved).toBe(true)

    const feed = await waitFor(async () => {
      const current = await getActivity(app, owner)
      return current.recent.length === 1 ? current : undefined
    })
    expect(feed.live).toEqual([])
    expect(feed.recent[0]).toMatchObject({
      conversationId: conversation.id,
      outcome: 'completed',
    })
  })

  it('denying from the notification completes the run without a failure', async () => {
    const owner = await registerUser(app, 'deny@example.com', 'Dan Deny')
    await startWaitingRun(app, owner)
    const approval = await waitForNotification(app, owner, 'approval_needed')
    expect(await actOnNotification(app, owner, approval.id, 'deny')).toBe(200)
    await waitForNotification(app, owner, 'run_finished')
    const feed = await getActivity(app, owner)
    expect(feed.recent[0]?.outcome).toBe('completed')
  })

  it('answers 409 for a stale approval action after the chat route answered', async () => {
    const owner = await registerUser(app, 'stale@example.com', 'Sue Stale')
    const { conversation } = await startWaitingRun(app, owner)
    const approval = await waitForNotification(app, owner, 'approval_needed')

    const chatAnswer = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/permissions/${MOCK_PERMISSION_ID}`,
      headers: { cookie: owner.cookie },
      payload: { optionId: 'allow' },
    })
    expect(chatAnswer.statusCode).toBe(200)

    expect(await actOnNotification(app, owner, approval.id, 'approve')).toBe(409)
    const after = await getNotifications(app, owner)
    expect(
      after.notifications.find((entry) => entry.id === approval.id)?.approval?.resolved,
    ).toBe(true)
  })

  it('marks notifications read one-by-one and all at once; foreign ids 404', async () => {
    const owner = await registerUser(app, 'reader@example.com', 'Rae Reader')
    await startWaitingRun(app, owner)
    const approval = await waitForNotification(app, owner, 'approval_needed')
    expect(await actOnNotification(app, owner, approval.id, 'approve')).toBe(200)
    await waitForNotification(app, owner, 'run_finished')

    const stranger = await registerUser(app, 'peek@example.com', 'Pete Peek')
    const foreignRead = await app.inject({
      method: 'POST',
      url: `/api/notifications/${approval.id}/read`,
      headers: { cookie: stranger.cookie },
    })
    expect(foreignRead.statusCode).toBe(404)
    expect(await actOnNotification(app, stranger, approval.id, 'approve')).toBe(404)

    const list = await getNotifications(app, owner)
    expect(list.unreadCount).toBeGreaterThan(0)
    const first = list.notifications[0]
    const readOne = await app.inject({
      method: 'POST',
      url: `/api/notifications/${first?.id}/read`,
      headers: { cookie: owner.cookie },
    })
    expect(readOne.statusCode).toBe(200)

    const readAll = await app.inject({
      method: 'POST',
      url: '/api/notifications/read-all',
      headers: { cookie: owner.cookie },
    })
    expect(readAll.statusCode).toBe(200)
    expect((await getNotifications(app, owner)).unreadCount).toBe(0)
  })

  it('honours per-event preferences: muting run_finished suppresses only it', async () => {
    const owner = await registerUser(app, 'prefs@example.com', 'Pam Prefs')
    const defaults = await app.inject({
      method: 'GET',
      url: '/api/notifications/preferences',
      headers: { cookie: owner.cookie },
    })
    expect(defaults.json() as NotificationPreferences).toEqual({
      runFinished: true,
      runFailed: true,
      approvalNeeded: true,
      pushEnabled: false,
    })

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/notifications/preferences',
      headers: { cookie: owner.cookie },
      payload: { runFinished: false },
    })
    expect(updated.statusCode).toBe(200)
    expect((updated.json() as NotificationPreferences).runFinished).toBe(false)

    await startWaitingRun(app, owner)
    const approval = await waitForNotification(app, owner, 'approval_needed')
    expect(await actOnNotification(app, owner, approval.id, 'approve')).toBe(200)

    // The run finishes (recent feed proves it) but no run_finished
    // notification is created.
    await waitFor(async () => {
      const feed = await getActivity(app, owner)
      return feed.recent.length === 1 ? feed : undefined
    })
    const list = await getNotifications(app, owner)
    expect(list.notifications.some((entry) => entry.type === 'run_finished')).toBe(false)
    expect(list.notifications.some((entry) => entry.type === 'approval_needed')).toBe(true)
  })

  it('serves the env-configured VAPID public key and stores subscriptions', async () => {
    const owner = await registerUser(app, 'push@example.com', 'Pia Push')
    const keys = generateVAPIDKeys()
    process.env.VAPID_PUBLIC_KEY = keys.publicKey
    process.env.VAPID_PRIVATE_KEY = keys.privateKey
    __resetVapidCacheForTests()
    try {
      const keyRes = await app.inject({
        method: 'GET',
        url: '/api/notifications/push/public-key',
        headers: { cookie: owner.cookie },
      })
      expect(keyRes.statusCode).toBe(200)
      expect(keyRes.json() as PushPublicKey).toEqual({
        enabled: true,
        publicKey: keys.publicKey,
      })

      const subscription = {
        endpoint: 'https://93.184.216.34/sub/abc',
        keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
      }
      const saved = await app.inject({
        method: 'POST',
        url: '/api/notifications/push/subscriptions',
        headers: { cookie: owner.cookie },
        payload: { subscription },
      })
      expect(saved.statusCode).toBe(200)

      const bad = await app.inject({
        method: 'POST',
        url: '/api/notifications/push/subscriptions',
        headers: { cookie: owner.cookie },
        payload: { subscription: { endpoint: 'not a url' } },
      })
      expect(bad.statusCode).toBe(400)

      const removed = await app.inject({
        method: 'DELETE',
        url: '/api/notifications/push/subscriptions',
        headers: { cookie: owner.cookie },
        payload: { endpoint: subscription.endpoint },
      })
      expect(removed.statusCode).toBe(200)
      const removedAgain = await app.inject({
        method: 'DELETE',
        url: '/api/notifications/push/subscriptions',
        headers: { cookie: owner.cookie },
        payload: { endpoint: subscription.endpoint },
      })
      expect(removedAgain.statusCode).toBe(404)
    } finally {
      delete process.env.VAPID_PUBLIC_KEY
      delete process.env.VAPID_PRIVATE_KEY
      __resetVapidCacheForTests()
    }
  })

  it('fans out to push with the deep-link payload and drops dead subscriptions', async () => {
    const owner = await registerUser(app, 'fanout@example.com', 'Fay Fanout')
    await updateNotificationPreferences(db, owner.id, { pushEnabled: true })
    const endpoint = 'https://93.184.216.34/sub/dead'
    await savePushSubscription(db, owner.id, {
      endpoint,
      keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
    })

    // A resolvable VAPID config (env pair) is what lets the fan-out run at
    // all; the injected sender stands in for the actual push service.
    const keys = generateVAPIDKeys()
    process.env.VAPID_PUBLIC_KEY = keys.publicKey
    process.env.VAPID_PRIVATE_KEY = keys.privateKey
    __resetVapidCacheForTests()
    try {
      const sent: { endpoint: string; payload: string }[] = []
      await createNotification(
        db,
        {
          userId: owner.id,
          orgId: owner.orgId,
          type: 'run_finished',
          title: 'Run finished — Chat',
          body: 'laptop: the run completed.',
          conversationId: 'conversation-1',
        },
        {
          sender: async (config, subscription, payload) => {
            expect(config.publicKey).toBe(keys.publicKey)
            sent.push({ endpoint: subscription.endpoint, payload })
          },
        },
      )
      expect(sent).toHaveLength(1)
      expect(sent[0]?.endpoint).toBe(endpoint)
      const payload = JSON.parse(sent[0]?.payload ?? '{}') as {
        title: string
        url: string
        type: string
      }
      expect(payload.title).toBe('Run finished — Chat')
      expect(payload.url).toBe('/?c=conversation-1')
      expect(payload.type).toBe('run_finished')

      // A 410 from the push service removes the subscription for good.
      await createNotification(
        db,
        {
          userId: owner.id,
          orgId: owner.orgId,
          type: 'run_finished',
          title: 'Run finished — Chat',
          body: 'laptop: the run completed.',
          conversationId: 'conversation-1',
        },
        {
          sender: async () => {
            throw Object.assign(new Error('gone'), { statusCode: 410 })
          },
        },
      )
      const rows = await db.query<{ endpoint: string }>(
        'SELECT endpoint FROM push_subscriptions WHERE user_id = $1',
        [owner.id],
      )
      expect(rows).toEqual([])
    } finally {
      delete process.env.VAPID_PUBLIC_KEY
      delete process.env.VAPID_PRIVATE_KEY
      __resetVapidCacheForTests()
    }
  })

  it('retries transient push failures with backoff and keeps the subscription', async () => {
    const owner = await registerUser(app, 'retry@example.com', 'Rey Retry')
    await updateNotificationPreferences(db, owner.id, { pushEnabled: true })
    const endpoint = 'https://93.184.216.34/sub/flaky'
    await savePushSubscription(db, owner.id, {
      endpoint,
      keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
    })
    const keys = generateVAPIDKeys()
    process.env.VAPID_PUBLIC_KEY = keys.publicKey
    process.env.VAPID_PRIVATE_KEY = keys.privateKey
    __resetVapidCacheForTests()
    try {
      // Two transient 500s, then success: 3 attempts, doubling delays,
      // and the subscription survives.
      let attempts = 0
      const delays: number[] = []
      await createNotification(
        db,
        {
          userId: owner.id,
          orgId: owner.orgId,
          type: 'run_finished',
          title: 'Run finished — Chat',
          body: 'laptop: the run completed.',
          conversationId: 'conversation-1',
        },
        {
          sender: async () => {
            attempts += 1
            if (attempts < 3) {
              throw Object.assign(new Error('push service busy'), { statusCode: 500 })
            }
          },
          pushRetrySleep: async (ms) => {
            delays.push(ms)
          },
        },
      )
      expect(attempts).toBe(3)
      expect(delays).toEqual([250, 500])

      // A permanently failing (but not gone) subscription is retried the
      // full bounded count and KEPT — only 404/410 prune.
      let failedAttempts = 0
      await createNotification(
        db,
        {
          userId: owner.id,
          orgId: owner.orgId,
          type: 'run_finished',
          title: 'Run finished — Chat',
          body: 'laptop: the run completed.',
          conversationId: 'conversation-1',
        },
        {
          sender: async () => {
            failedAttempts += 1
            throw Object.assign(new Error('push service down'), { statusCode: 503 })
          },
          pushRetrySleep: async () => {},
        },
      )
      expect(failedAttempts).toBe(PUSH_SEND_MAX_ATTEMPTS)
      const rows = await db.query<{ endpoint: string }>(
        'SELECT endpoint FROM push_subscriptions WHERE user_id = $1',
        [owner.id],
      )
      expect(rows.map((row) => row.endpoint)).toEqual([endpoint])
    } finally {
      delete process.env.VAPID_PUBLIC_KEY
      delete process.env.VAPID_PRIVATE_KEY
      __resetVapidCacheForTests()
    }
  })

  it('derives the VAPID subject from PUBLIC_URL when VAPID_SUBJECT is unset', () => {
    expect(resolveVapidSubject({ VAPID_SUBJECT: 'mailto:admin@example.com' })).toBe(
      'mailto:admin@example.com',
    )
    expect(
      resolveVapidSubject({ VAPID_SUBJECT: 'mailto:admin@example.com', PUBLIC_URL: 'https://hub.example.com' }),
    ).toBe('mailto:admin@example.com')
    expect(resolveVapidSubject({ PUBLIC_URL: 'https://hub.example.ts.net' })).toBe(
      'https://hub.example.ts.net',
    )
    // web-push rejects an http: subject, so an http PUBLIC_URL becomes a
    // mailto naming the deployment's host rather than the placeholder.
    expect(resolveVapidSubject({ PUBLIC_URL: 'http://192.168.1.20:8787' })).toBe(
      'mailto:overseeker@192.168.1.20',
    )
    expect(resolveVapidSubject({})).toBe('mailto:overseeker@localhost')
  })
})
