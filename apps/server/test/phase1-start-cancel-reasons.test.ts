/**
 * The seam between the two Phase 1 hardening branches: a run setup can
 * be cancelled for three different reasons, and the starter owes each
 * caller a different answer.
 *
 * Auth hardening made a recovery hold (#35) cancel live work through
 * the offboarding hook, and made the starter refuse a start attempted
 * during a hold with a retryable 409 so a queued prompt waits for
 * recovery. Services hardening gave start reservations an identity and
 * a reason, so a research cancel (#73) can name its own run. Merged
 * mechanically, the hold would have marked setups 'offboarded' — a
 * queued prompt that happened to be setting up when the admin acted
 * would be failed for good and its owner told they had been removed,
 * when the same hold a second earlier would have left it queued.
 *
 * These tests land each cancellation at the same moment — after the
 * starter's pending-recovery check, while setup is still awaiting the
 * database, before its first cancel gate — through the real chat
 * starter, and check what the offline queue does with the answer.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { offboardLiveMemberWork } from '../src/member-cleanup.js'
import { drainQueuedPrompts } from '../src/offline-queue.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerChatRoutes, type ChatRoutesHandle } from '../src/routes/chat.js'
import { findConversationRow } from '../src/routes/conversations.js'
import { createRunRegistry, type RunRegistry } from '../src/runs.js'
import { HttpError } from '../src/tenancy.js'
import { createTestDb } from './helpers/db.js'

let real: Db
let db: Db
let app: FastifyInstance
let runs: RunRegistry
let chat: ChatRoutesHandle
let orgId: string
let userId: string
/** Run once, at the first governance read of the next run setup. */
let duringSetup: (() => Promise<void>) | null = null

beforeEach(async () => {
  process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
  resetRateLimits()
  real = await createTestDb()
  runs = createRunRegistry()
  duringSetup = null
  // The wrapped database fires the cancellation at an exact moment in
  // setup: the mandatory-instructions read sits after the membership
  // and pending-recovery checks and before the first cancel gate, so
  // whatever lands here can only reach the run through its reservation.
  db = {
    ...real,
    get: (async (sql: string, params?: readonly unknown[]) => {
      if (duringSetup && sql.includes('FROM org_governance_policies')) {
        const fire = duringSetup
        duringSetup = null
        await fire()
      }
      return real.get(sql, params)
    }) as Db['get'],
  }
  app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  chat = registerChatRoutes(app, db, { runs })
  await app.ready()
  // Seeded, not registered: the wrapped facade isn't a handle
  // withTransaction knows, and nothing here needs a session — a
  // scheduler and a queue drain don't have one either.
  orgId = `org-${newId()}`
  userId = `user-${newId()}`
  await real.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1,$2,$1,$3)', [orgId, 'Org', nowIso()])
  await real.run(
    'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1,$2,$3,$4,$5)',
    [userId, `${userId}@example.com`, 'Member', 'unused', nowIso()],
  )
  await real.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3)', [orgId, userId, 'member'])
})

afterEach(async () => {
  delete process.env[ALLOW_MOCK_HARNESS_ENV]
  await app.close()
  await real.close()
})

async function seedConversation(id: string) {
  await real.run(
    `INSERT INTO conversations (id, org_id, user_id, device_id, harness, computer_use, plan_mode, title, created_at, updated_at)
     VALUES ($1,$2,$3,'dev-seam','mock',0,0,$1,$4,$4)`,
    [id, orgId, userId, nowIso()],
  )
  const row = await findConversationRow(real, orgId, id)
  if (!row) throw new Error('seeded conversation missing')
  return row
}

async function queuePrompt(id: string, conversationId: string) {
  await real.run(
    `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, status, created_at, expires_at)
     VALUES ($1,$2,$3,$4,'dev-seam','wait for me','queued',$5,$6)`,
    [
      id,
      orgId,
      conversationId,
      userId,
      nowIso(),
      new Date(Date.now() + 3_600_000).toISOString(),
    ],
  )
}

const queueRow = (id: string) =>
  real.get<{ status: string; error: string | null }>(
    'SELECT status, error FROM queued_prompts WHERE id = $1',
    [id],
  )

const messageCount = async (conversationId: string) =>
  (
    await real.get<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM messages WHERE conversation_id = $1',
      [conversationId],
    )
  )?.n ?? 0

describe('a run setup cancelled mid-flight answers for its own reason', () => {
  it('a recovery hold landing mid-setup leaves the queued prompt queued', async () => {
    await seedConversation('conv-hold')
    await queuePrompt('q-hold', 'conv-hold')
    duringSetup = async () => {
      // Exactly the pass recovery issuance runs, reason included.
      const summary = await offboardLiveMemberWork({ runs, cancelGraceMs: 0 }, orgId, userId, 'recovery')
      expect(summary.runStartsCancelled).toBe(1)
    }

    const result = await drainQueuedPrompts(db, { startRun: chat.startRun, runs })

    // Retryable, not failed: the member is still a member, and their
    // prompt is only supposed to wait until recovery finishes.
    expect(result.deferred).toEqual(['q-hold'])
    expect(result.failed).toEqual([])
    expect(await queueRow('q-hold')).toMatchObject({ status: 'queued', error: null })
    // Nothing was written on the way to the gate, and the reservation
    // is gone, so the next tick can try the same prompt again.
    expect(await messageCount('conv-hold')).toBe(0)
    expect(runs.isStartReserved('conv-hold')).toBe(false)
  })

  it('a removal landing at the same moment still fails the prompt for good', async () => {
    await seedConversation('conv-gone')
    await queuePrompt('q-gone', 'conv-gone')
    duringSetup = async () => {
      const summary = await offboardLiveMemberWork({ runs, cancelGraceMs: 0 }, orgId, userId)
      expect(summary.runStartsCancelled).toBe(1)
    }

    const result = await drainQueuedPrompts(db, { startRun: chat.startRun, runs })

    expect(result.failed).toEqual(['q-gone'])
    expect(result.deferred).toEqual([])
    expect((await queueRow('q-gone'))?.status).toBe('failed')
    expect((await queueRow('q-gone'))?.error).toContain('no longer a member')
  })

  it('a cancel naming this run stops it, and a stale one cannot touch it', async () => {
    const conversation = await seedConversation('conv-named')
    let staleTouched: boolean | undefined
    duringSetup = async () => {
      // A research cancel for some other turn arrives first: identity
      // is the whole point of #73, so it must not mark this setup.
      staleTouched = runs.cancelStart('conv-named', 'run-someone-else')
      expect(runs.startReservationRunId('conv-named')).toBe('run-mine')
      expect(runs.cancelStart('conv-named', 'run-mine')).toBe(true)
    }

    const err = await chat
      .startRun({
        actor: { orgId, userId, userName: 'Member' },
        conversation,
        text: 'cancel me during setup',
        runId: 'run-mine',
      })
      .then(
        () => null,
        (e: unknown) => e,
      )

    expect(staleTouched).toBe(false)
    expect(err).toBeInstanceOf(HttpError)
    expect((err as HttpError).statusCode).toBe(409)
    expect((err as HttpError).message).toContain('cancelled before it started')
    expect(await messageCount('conv-named')).toBe(0)
    expect(runs.isStartReserved('conv-named')).toBe(false)
  })

  it('the first mark wins, so a later removal cannot rewrite a hold', async () => {
    const conversation = await seedConversation('conv-first')
    duringSetup = async () => {
      await offboardLiveMemberWork({ runs, cancelGraceMs: 0 }, orgId, userId, 'recovery')
      // The member is then removed in the same span. The setup is
      // already stopping; the removal's own cleanup fails their queued
      // rows and deletes the membership, so the next start is refused
      // on membership. This one reports what actually stopped it.
      const second = await offboardLiveMemberWork({ runs, cancelGraceMs: 0 }, orgId, userId)
      expect(second.runStartsCancelled).toBe(0)
      expect(runs.startCancelReason('conv-first')).toBe('recovery')
    }

    const err = await chat
      .startRun({
        actor: { orgId, userId, userName: 'Member' },
        conversation,
        text: 'held, then removed',
      })
      .then(
        () => null,
        (e: unknown) => e,
      )

    expect((err as HttpError).statusCode).toBe(409)
    expect((err as HttpError).message).toContain('account recovery is pending')
  })
})
