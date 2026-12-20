/**
 * Hub shutdown cancels live runs (audit K-c, graceful half).
 *
 * A run's device-side teardown — ACP session close, remote session
 * release, child stop — only runs when the run ends, so a hub process
 * that exits with a run in flight leaks the session on the device.
 * `buildApp` wires the app close hook to `RunRegistry.cancelAll`,
 * which cancels live runs through the same path the cancel route
 * uses; the entry point's signal shutdown (and Settings → Restart)
 * both end in `app.close()`, so closing the app here exercises the
 * production path.
 *
 * The mock-harness test below proves the cancellation lands (history
 * outcome `cancelled`, the run's checkpoint finalized); the
 * device-session half against a fake Open Terminal lives in
 * remote-acp.test.ts ("cancels a live remote run when the app closes").
 */
import { describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { Conversation, Device } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { buildApp } from '../src/app.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string }
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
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

async function finishedRunOutcome(db: Db, conversationId: string): Promise<string | undefined> {
  const row = await db.get<{ outcome: string }>(
    'SELECT outcome FROM finished_runs WHERE conversation_id = $1',
    [conversationId],
  )
  return row?.outcome
}

async function waitFor<T>(get: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await get()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

describe('hub shutdown cancels live runs', () => {
  it('cancels a live mock-harness run when the app closes', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addDevice(app, user)
      const conversation = await createConversation(app, user, device.id)

      // The mock harness parks on its permission request, so this run
      // stays live until something cancels it: a second prompt is
      // refused and no history row exists yet.
      expect(await postPrompt(app, user, conversation.id, 'hello shutdown')).toBe(202)
      expect(await postPrompt(app, user, conversation.id, 'second')).toBe(409)
      expect(await finishedRunOutcome(db, conversation.id)).toBeUndefined()

      // The production shutdown path: the entry point awaits
      // app.close() on SIGINT/SIGTERM, and the close hook cancels
      // live runs before the process exits.
      await app.close()

      // The run ended through the cancel path: its history row records
      // the cancelled outcome (not a completion), and finishRun
      // finalized its checkpoint instead of leaving the row unfinished
      // forever.
      const outcome = await waitFor(() => finishedRunOutcome(db, conversation.id))
      expect(outcome).toBe('cancelled')
      const checkpoint = await db.get<{ finished_at: string | null }>(
        'SELECT finished_at FROM checkpoints WHERE conversation_id = $1',
        [conversation.id],
      )
      expect(checkpoint).toBeDefined()
      expect(checkpoint?.finished_at).not.toBeNull()
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('closes promptly when no run is live', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const started = Date.now()
      await app.close()
      // Nowhere near the 10 s cancel grace: with nothing live, the
      // close hook's cancellation is a no-op, not a wait.
      expect(Date.now() - started).toBeLessThan(5_000)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
