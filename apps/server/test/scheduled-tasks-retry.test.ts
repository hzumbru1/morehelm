/**
 * Bounded automatic retries for transient scheduled-task fire failures (#233):
 * - `isTransientScheduledTaskError` classifier (transient vs permanent errors)
 * - bounded retry scheduling, backoff, and max-retry cap
 * - duplicate / overlapping retry suppression
 * - clean timer teardown on `stop()`, `clearAll()`, `cancelForUser()`, and
 *   `startScheduledTaskScheduler()` stop
 * - deleted / disabled task and `run_once` retry behaviour
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { createRunRegistry, type RunRegistry } from '../src/runs.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  UnauthorizedError,
} from '../src/tenancy.js'
import { OpenTerminalRequestError } from '../src/device/open-terminal.js'
import {
  createScheduledTaskRetryManager,
  DEFAULT_SCHEDULED_TASK_MAX_RETRIES,
  fireDueScheduledTasks,
  isTransientScheduledTaskError,
  startScheduledTaskScheduler,
  type ScheduledTaskDeps,
  type ScheduledTaskRetryOutcome,
  type ScheduledTaskRow,
} from '../src/scheduled-tasks.js'

interface SeedFixture {
  orgId: string
  userId: string
  deviceId: string
  conversationId: string
}

async function seedFixture(db: Db, suffix = '1'): Promise<SeedFixture> {
  const now = nowIso()
  const orgId = newId()
  const userId = newId()
  const deviceId = newId()
  const conversationId = newId()

  await db.run(
    'INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)',
    [orgId, `Org ${suffix}`, `org-${suffix}-${orgId.slice(0, 6)}`, now],
  )
  await db.run(
    'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
    [userId, `user-${suffix}-${userId.slice(0, 6)}@example.com`, `User ${suffix}`, 'hash', now],
  )
  await db.run(
    'INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)',
    [orgId, userId, 'owner'],
  )
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
     VALUES ($1, $2, $3, $4, 'local', 'online', '{}', $5)`,
    [deviceId, orgId, userId, `laptop-${suffix}`, now],
  )
  await db.run(
    `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'mock', $5, $6, $6)`,
    [conversationId, orgId, userId, deviceId, `Bound chat ${suffix}`, now],
  )

  return { orgId, userId, deviceId, conversationId }
}

async function insertDueTask(
  db: Db,
  fixture: SeedFixture,
  overrides: Partial<{
    id: string
    name: string
    nextRunAt: string
    enabled: number
    runOnce: number
    conversationId: string | null
  }> = {},
): Promise<ScheduledTaskRow> {
  const now = nowIso()
  const id = overrides.id ?? newId()
  const nextRunAt = overrides.nextRunAt ?? new Date(Date.now() - 10_000).toISOString()
  const enabled = overrides.enabled ?? 1
  const runOnce = overrides.runOnce ?? 0
  const conversationId =
    overrides.conversationId === undefined ? fixture.conversationId : overrides.conversationId

  await db.run(
    `INSERT INTO scheduled_tasks (
       id, org_id, user_id, name, prompt, harness, device_id, model, cwd, plan_mode,
       project_id, conversation_id, cron, timezone, enabled, run_once, next_run_at,
       last_run_at, last_outcome, last_error, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, 'mock', $6, NULL, NULL, 0,
       NULL, $7, '0 9 * * *', 'UTC', $8, $9, $10,
       NULL, NULL, NULL, $11, $11
     )`,
    [
      id,
      fixture.orgId,
      fixture.userId,
      overrides.name ?? 'Nightly report',
      'Summarise overnight status',
      fixture.deviceId,
      conversationId,
      enabled,
      runOnce,
      nextRunAt,
      now,
    ],
  )

  const row = await db.get<ScheduledTaskRow>('SELECT * FROM scheduled_tasks WHERE id = $1', [id])
  return row!
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('isTransientScheduledTaskError', () => {
  it('classifies offline/unreachable device and tunnel errors as transient', () => {
    expect(
      isTransientScheduledTaskError(
        new OpenTerminalRequestError(
          'upstream',
          'open-terminal is unreachable: device tunnel is offline',
          undefined,
          true,
        ),
      ),
    ).toBe(true)
    expect(
      isTransientScheduledTaskError(
        new OpenTerminalRequestError(
          'upstream',
          'open-terminal is unreachable: tunnel disconnected',
          undefined,
          true,
        ),
      ),
    ).toBe(true)
    expect(
      isTransientScheduledTaskError(
        new OpenTerminalRequestError(
          'upstream',
          'open-terminal is unreachable: tunnel request timed out after 30000 ms',
          undefined,
          true,
          'ETIMEDOUT',
        ),
      ),
    ).toBe(true)
    expect(isTransientScheduledTaskError(new Error('device is offline'))).toBe(true)
    expect(isTransientScheduledTaskError(new Error('tunnel disconnected while starting run'))).toBe(true)
    expect(isTransientScheduledTaskError(new Error('agent endpoint is unhealthy'))).toBe(true)
  })

  it('classifies HTTP 408/429/502/503/504 and network timeouts as transient', () => {
    for (const status of [408, 429, 502, 503, 504]) {
      expect(isTransientScheduledTaskError(new HttpError(status, `HTTP ${status}`))).toBe(true)
      expect(
        isTransientScheduledTaskError(
          new OpenTerminalRequestError('upstream', `upstream ${status}`, status, false),
        ),
      ).toBe(true)
    }

    for (const code of [
      'ETIMEDOUT',
      'ECONNRESET',
      'ECONNREFUSED',
      'EPIPE',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'EAI_AGAIN',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_SOCKET',
    ]) {
      const direct = Object.assign(new Error('transport failed'), { code })
      expect(isTransientScheduledTaskError(direct)).toBe(true)
      const wrapped = new Error('outer failure', { cause: direct })
      expect(isTransientScheduledTaskError(wrapped)).toBe(true)
    }

    const timeoutErr = new Error('The operation was aborted due to timeout')
    timeoutErr.name = 'TimeoutError'
    expect(isTransientScheduledTaskError(timeoutErr)).toBe(true)

    expect(isTransientScheduledTaskError(new Error('upstream returned 429 Too Many Requests'))).toBe(true)
    expect(isTransientScheduledTaskError(new Error('502 Bad Gateway'))).toBe(true)
    expect(isTransientScheduledTaskError(new Error('503 Service Unavailable'))).toBe(true)
    expect(isTransientScheduledTaskError(new Error('504 Gateway Timeout'))).toBe(true)
    expect(isTransientScheduledTaskError(new Error('request timed out'))).toBe(true)
    expect(isTransientScheduledTaskError(new Error('socket hang up'))).toBe(true)
    expect(isTransientScheduledTaskError(new Error('fetch failed'))).toBe(true)
  })

  it('classifies 400/401/403/404, deleted targets, revoked auth, validation, and unknown errors as permanent', () => {
    expect(isTransientScheduledTaskError(new BadRequestError('invalid prompt'))).toBe(false)
    expect(isTransientScheduledTaskError(new UnauthorizedError('token expired'))).toBe(false)
    expect(isTransientScheduledTaskError(new ForbiddenError('forbidden'))).toBe(false)
    expect(isTransientScheduledTaskError(new NotFoundError('device not found'))).toBe(false)
    expect(isTransientScheduledTaskError(new ConflictError('conflict'))).toBe(false)
    expect(isTransientScheduledTaskError(new HttpError(422, 'unprocessable entity'))).toBe(false)
    // Permanent HTTP status takes precedence even if message mentions offline/timeout.
    expect(isTransientScheduledTaskError(new HttpError(401, 'unauthorized: device is offline'))).toBe(false)
    expect(isTransientScheduledTaskError(new HttpError(403, 'forbidden: tunnel disconnected'))).toBe(false)
    expect(isTransientScheduledTaskError(new HttpError(404, 'not found: device unreachable'))).toBe(false)

    expect(
      isTransientScheduledTaskError(new OpenTerminalRequestError('not_found', 'missing', 404, false)),
    ).toBe(false)
    expect(
      isTransientScheduledTaskError(new OpenTerminalRequestError('bad_request', 'bad', 400, false)),
    ).toBe(false)
    expect(
      isTransientScheduledTaskError(
        new OpenTerminalRequestError('upstream', 'rejected the device token (HTTP 401)', 401, false),
      ),
    ).toBe(false)

    expect(isTransientScheduledTaskError(new Error('the bound conversation no longer exists'))).toBe(false)
    expect(isTransientScheduledTaskError(new Error('device was deleted'))).toBe(false)
    expect(isTransientScheduledTaskError(new Error('the task owner is no longer a member of this org'))).toBe(false)
    expect(isTransientScheduledTaskError(new Error('auth token revoked'))).toBe(false)
    expect(isTransientScheduledTaskError(new Error('validation error: bad cron'))).toBe(false)
    expect(isTransientScheduledTaskError(new Error('unexpected internal state'))).toBe(false)
    expect(isTransientScheduledTaskError(null)).toBe(false)
    expect(isTransientScheduledTaskError(undefined)).toBe(false)
    expect(isTransientScheduledTaskError({})).toBe(false)
  })
})

describe('ScheduledTaskRetryManager & bounded retry integration', () => {
  let db: Db
  let runs: RunRegistry

  beforeEach(async () => {
    db = await createTestDb()
    runs = createRunRegistry()
  })

  afterEach(async () => {
    vi.useRealTimers()
    await db.close()
  })

  it('retries a transient failure and succeeds on retry attempt 1', async () => {
    const fixture = await seedFixture(db)
    const task = await insertDueTask(db, fixture)

    let attempts = 0
    const startRun = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) {
        throw new OpenTerminalRequestError(
          'upstream',
          'open-terminal is unreachable: device tunnel is offline',
          undefined,
          true,
        )
      }
      return { ok: true }
    })
    const deps: ScheduledTaskDeps = { startRun, runs }
    const outcomes: ScheduledTaskRetryOutcome[] = []
    const retries = createScheduledTaskRetryManager(db, deps, {
      maxRetries: 2,
      delaysMs: [25, 50],
      onRetry: (outcome) => outcomes.push(outcome),
    })

    const sweepResults = await fireDueScheduledTasks(db, deps, new Date(), { retries })
    expect(sweepResults).toHaveLength(1)
    expect(sweepResults[0]).toMatchObject({
      taskId: task.id,
      status: 'failed',
      retryScheduled: true,
    })
    expect(retries.pendingCount()).toBe(1)
    expect(retries.hasPending(task.id)).toBe(true)

    await waitFor(() => outcomes.length === 1)
    expect(outcomes[0]).toMatchObject({
      taskId: task.id,
      attempt: 1,
      status: 'running',
      transientError: false,
    })
    expect(startRun).toHaveBeenCalledTimes(2)
    expect(retries.pendingCount()).toBe(0)

    const history = await db.all<{ status: string; error: string | null }>(
      'SELECT status, error FROM scheduled_task_runs WHERE task_id = $1 ORDER BY fired_at ASC',
      [task.id],
    )
    expect(history).toHaveLength(2)
    expect(history[0]?.status).toBe('failed')
    expect(history[1]?.status).toBe('running')

    retries.stop()
  })

  it('does not schedule a retry for permanent errors', async () => {
    const fixture = await seedFixture(db)
    const task = await insertDueTask(db, fixture)

    const startRun = vi.fn(async () => {
      throw new ForbiddenError('provider key revoked')
    })
    const deps: ScheduledTaskDeps = { startRun, runs }
    const retries = createScheduledTaskRetryManager(db, deps, {
      maxRetries: 2,
      delaysMs: [15, 30],
    })

    const sweepResults = await fireDueScheduledTasks(db, deps, new Date(), { retries })
    expect(sweepResults).toHaveLength(1)
    expect(sweepResults[0]?.status).toBe('failed')
    expect(sweepResults[0]?.retryScheduled).toBeUndefined()
    expect(retries.pendingCount()).toBe(0)
    expect(startRun).toHaveBeenCalledTimes(1)

    retries.stop()
  })

  it('enforces the max retry cap on persistent transient failures', async () => {
    const fixture = await seedFixture(db)
    const task = await insertDueTask(db, fixture)

    const startRun = vi.fn(async () => {
      throw new HttpError(503, 'upstream service unavailable')
    })
    const deps: ScheduledTaskDeps = { startRun, runs }
    const outcomes: ScheduledTaskRetryOutcome[] = []
    const retries = createScheduledTaskRetryManager(db, deps, {
      maxRetries: DEFAULT_SCHEDULED_TASK_MAX_RETRIES,
      delaysMs: [20, 20],
      onRetry: (outcome) => outcomes.push(outcome),
    })

    await fireDueScheduledTasks(db, deps, new Date(), { retries })
    await waitFor(() => outcomes.length === DEFAULT_SCHEDULED_TASK_MAX_RETRIES)
    // Give any stray timer a chance to fire — none should exist.
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(outcomes.map((o) => o.attempt)).toEqual([1, 2])
    expect(startRun).toHaveBeenCalledTimes(1 + DEFAULT_SCHEDULED_TASK_MAX_RETRIES)
    expect(retries.pendingCount()).toBe(0)

    retries.stop()
  })

  it('prevents overlapping duplicate retries for the same task', async () => {
    const fixture = await seedFixture(db)
    const task = await insertDueTask(db, fixture)

    const startRun = vi.fn(async () => {
      throw new HttpError(429, 'rate limit exceeded')
    })
    const deps: ScheduledTaskDeps = { startRun, runs }
    const retries = createScheduledTaskRetryManager(db, deps, {
      maxRetries: 2,
      delaysMs: [5_000, 10_000],
    })

    expect(retries.scheduleRetry(task, 'scheduled', 1)).toBe(true)
    expect(retries.scheduleRetry(task, 'scheduled', 1)).toBe(false)
    expect(retries.scheduleRetry(task, 'catch_up', 1)).toBe(false)
    expect(retries.pendingCount()).toBe(1)

    retries.stop()
    expect(retries.pendingCount()).toBe(0)
  })

  it('tears down pending retry timers cleanly on stop() and scheduler stop()', async () => {
    const fixture = await seedFixture(db)
    const task = await insertDueTask(db, fixture)

    const startRun = vi.fn(async () => {
      throw new HttpError(504, 'gateway timeout')
    })
    const deps: ScheduledTaskDeps = { startRun, runs }
    const retries = createScheduledTaskRetryManager(db, deps, {
      maxRetries: 2,
      delaysMs: [50, 50],
    })

    const stopScheduler = startScheduledTaskScheduler(db, deps, {
      intervalMs: 60_000,
      retries,
    })

    await fireDueScheduledTasks(db, deps, new Date(), { retries })
    expect(retries.pendingCount()).toBe(1)

    stopScheduler()
    expect(retries.pendingCount()).toBe(0)
    // Scheduling after stop() is refused.
    expect(retries.scheduleRetry(task, 'scheduled', 1)).toBe(false)

    // Wait past the retry delay to prove no timer fires after teardown.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(startRun).toHaveBeenCalledTimes(1)
  })

  it('cancels only the targeted user retries on cancelForUser() and all on clearAll()', async () => {
    const fixtureA = await seedFixture(db, 'A')
    const fixtureB = await seedFixture(db, 'B')
    const taskA = await insertDueTask(db, fixtureA, { name: 'Task A' })
    const taskB = await insertDueTask(db, fixtureB, { name: 'Task B' })

    const deps: ScheduledTaskDeps = {
      startRun: vi.fn(async () => {
        throw new HttpError(502, 'bad gateway')
      }),
      runs,
    }
    const retries = createScheduledTaskRetryManager(db, deps, {
      maxRetries: 2,
      delaysMs: [5_000, 10_000],
    })

    expect(retries.scheduleRetry(taskA, 'scheduled', 1)).toBe(true)
    expect(retries.scheduleRetry(taskB, 'scheduled', 1)).toBe(true)
    expect(retries.pendingCount()).toBe(2)

    expect(retries.cancelForUser(fixtureA.orgId, fixtureA.userId)).toBe(1)
    expect(retries.hasPending(taskA.id)).toBe(false)
    expect(retries.hasPending(taskB.id)).toBe(true)

    expect(retries.clearAll()).toBe(1)
    expect(retries.pendingCount()).toBe(0)

    // clearAll() (used by beforeRestore) still allows future retries after restore.
    expect(retries.scheduleRetry(taskB, 'scheduled', 1)).toBe(true)
    retries.stop()
  })

  it('does not retry a recurring task if it was disabled before the retry timer fired', async () => {
    const fixture = await seedFixture(db)
    const task = await insertDueTask(db, fixture)

    const startRun = vi.fn(async () => {
      throw new HttpError(503, 'service unavailable')
    })
    const deps: ScheduledTaskDeps = { startRun, runs }
    const retries = createScheduledTaskRetryManager(db, deps, {
      maxRetries: 2,
      delaysMs: [30, 60],
    })

    await fireDueScheduledTasks(db, deps, new Date(), { retries })
    expect(retries.pendingCount()).toBe(1)

    await db.run('UPDATE scheduled_tasks SET enabled = 0 WHERE id = $1', [task.id])
    await waitFor(() => retries.pendingCount() === 0)
    expect(startRun).toHaveBeenCalledTimes(1)

    retries.stop()
  })

  it('still retries a run_once task after a transient failure even though due sweep set enabled = 0', async () => {
    const fixture = await seedFixture(db)
    const task = await insertDueTask(db, fixture, { runOnce: 1 })

    let attempts = 0
    const startRun = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) {
        throw new HttpError(503, 'temporarily unavailable')
      }
      return { ok: true }
    })
    const deps: ScheduledTaskDeps = { startRun, runs }
    const outcomes: ScheduledTaskRetryOutcome[] = []
    const retries = createScheduledTaskRetryManager(db, deps, {
      maxRetries: 2,
      delaysMs: [20, 40],
      onRetry: (outcome) => outcomes.push(outcome),
    })

    await fireDueScheduledTasks(db, deps, new Date(), { retries })
    await waitFor(() => outcomes.length === 1)
    expect(outcomes[0]?.status).toBe('running')
    expect(startRun).toHaveBeenCalledTimes(2)

    const notices = await db.all<{ id: string }>(
      "SELECT id FROM notifications WHERE org_id = $1 AND type = 'run_failed'",
      [fixture.orgId],
    )
    expect(notices).toHaveLength(0)

    retries.stop()
  })

  it('sends only a single run_failed notification when retries are exhausted', async () => {
    const fixture = await seedFixture(db)
    await insertDueTask(db, fixture)

    const startRun = vi.fn(async () => {
      throw new HttpError(503, 'device offline')
    })
    const deps: ScheduledTaskDeps = { startRun, runs }
    const outcomes: ScheduledTaskRetryOutcome[] = []
    const retries = createScheduledTaskRetryManager(db, deps, {
      maxRetries: 2,
      delaysMs: [15, 15],
      onRetry: (outcome) => outcomes.push(outcome),
    })

    await fireDueScheduledTasks(db, deps, new Date(), { retries })
    await waitFor(() => outcomes.length === 2)
    expect(startRun).toHaveBeenCalledTimes(3)

    const notices = await db.all<{ id: string }>(
      "SELECT id FROM notifications WHERE org_id = $1 AND type = 'run_failed'",
      [fixture.orgId],
    )
    expect(notices).toHaveLength(1)

    retries.stop()
  })
})
