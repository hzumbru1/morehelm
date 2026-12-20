/**
 * Bounded retry for the durable finished-run record (`recordFinishedRun`).
 *
 * The `finished_runs` row is the only durable trace that a run completed:
 * losing it to a transient database error makes the scheduled-task
 * reconciler stamp a completed run as a hub-restart orphan, permanently.
 * These tests pin the retry contract with a stub Db whose `run` fails a
 * scripted number of times: transient failures are retried with doubling
 * backoff, success stops the retries, and a persistent failure gives up
 * after exactly the bounded attempt count with the count in the error.
 */
import { describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import {
  FINISHED_RUN_RECORD_MAX_ATTEMPTS,
  recordFinishedRun,
  type FinishedRunRecord,
} from '../src/runs.js'

const RECORD: FinishedRunRecord = {
  orgId: 'org-1',
  conversationId: 'conversation-1',
  deviceId: 'device-1',
  userId: 'user-1',
  model: null,
  harness: 'opencode',
  startedAt: '2026-12-14T00:00:00.000Z',
  finishedAt: '2026-12-14T00:01:00.000Z',
  outcome: 'completed',
  scheduledTaskName: null,
}

/** A Db stub whose INSERT fails `failures` times before succeeding. */
function stubDb(failures: number): { db: Db; calls: () => number } {
  let calls = 0
  const db = {
    run: async () => {
      calls += 1
      if (calls <= failures) throw new Error('transient database error')
      return 1
    },
  } as unknown as Db
  return { db, calls: () => calls }
}

const noSleep = async (): Promise<void> => {}

describe('recordFinishedRun bounded retry', () => {
  it('writes on the first attempt when the database is healthy', async () => {
    const { db, calls } = stubDb(0)
    await recordFinishedRun(db, RECORD, { sleep: noSleep })
    expect(calls()).toBe(1)
  })

  it('retries transient failures with doubling backoff until the write lands', async () => {
    const { db, calls } = stubDb(2)
    const delays: number[] = []
    await recordFinishedRun(db, RECORD, {
      sleep: async (ms) => {
        delays.push(ms)
      },
    })
    expect(calls()).toBe(3)
    expect(delays).toEqual([100, 200])
  })

  it('gives up after the bounded attempt count, naming it in the error', async () => {
    const { db, calls } = stubDb(Number.POSITIVE_INFINITY)
    await expect(recordFinishedRun(db, RECORD, { sleep: noSleep })).rejects.toThrow(
      `after ${FINISHED_RUN_RECORD_MAX_ATTEMPTS} attempts`,
    )
    expect(calls()).toBe(FINISHED_RUN_RECORD_MAX_ATTEMPTS)
  })

  it('honours an explicit attempt bound of 1 (no retries)', async () => {
    const { db, calls } = stubDb(Number.POSITIVE_INFINITY)
    await expect(
      recordFinishedRun(db, RECORD, { attempts: 1, sleep: noSleep }),
    ).rejects.toThrow(/after 1 attempt:/)
    expect(calls()).toBe(1)
  })
})
