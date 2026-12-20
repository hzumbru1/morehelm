/**
 * Scheduled audit-retention tests (slice 5).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts). No HTTP:
 * the scheduler is exercised directly against the database.
 *
 * Covered:
 *  - `startAuditRetentionScheduler` prunes on its interval (not just at boot),
 *    reports the pruned count through `onPrune`, and resolves the retention
 *    window fresh on every tick;
 *  - runs never overlap: while a prune is in flight the next tick is skipped;
 *  - `stop()` is idempotent and ends the schedule;
 *  - an interval of `<= 0` disables the scheduler entirely.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import {
  pruneAudit,
  resolveRetentionIntervalMs,
  startAuditRetentionScheduler,
} from '../src/audit.js'
import { createTestDb } from './helpers/db.js'

let db: Db
const stops: Array<() => void> = []

async function insertAuditEvent(createdAt: string): Promise<void> {
  await db.run(
    'INSERT INTO audit_events (id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [newId(), 'org-1', null, 'test.event', null, null, null, null, createdAt],
  )
}

async function countAuditEvents(): Promise<number> {
  const rows = await db.all<{ n: string }>('SELECT COUNT(*) AS n FROM audit_events')
  return Number(rows[0].n)
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

beforeEach(async () => {
  db = await createTestDb()
})

afterEach(async () => {
  for (const stop of stops.splice(0)) stop()
})

describe('startAuditRetentionScheduler', () => {
  it('prunes on its interval and reports the pruned count', async () => {
    await insertAuditEvent(daysAgo(10))
    await insertAuditEvent(daysAgo(10))
    await insertAuditEvent(nowIso())
    expect(await countAuditEvents()).toBe(3)

    const pruned: Array<{ deleted: number; days: number }> = []
    const stop = startAuditRetentionScheduler(db, {
      intervalMs: 20,
      resolveRetentionDays: async () => 7,
      onPrune: (deleted, days) => {
        pruned.push({ deleted, days })
      },
    })
    stops.push(stop)

    await sleep(120)
    expect(await countAuditEvents()).toBe(1)
    expect(pruned.length).toBeGreaterThanOrEqual(1)
    expect(pruned[0]).toEqual({ deleted: 2, days: 7 })

    // Stopping ends the schedule: no further prunes after a new old row lands.
    stop()
    const seen = pruned.length
    await insertAuditEvent(daysAgo(10))
    await sleep(80)
    expect(pruned.length).toBe(seen)
    expect(await countAuditEvents()).toBe(2)
  })

  it('never runs two prunes concurrently', async () => {
    // A slow resolver (80 ms) with a fast interval (10 ms): ticks pile up
    // while the first run is in flight, but the resolve must never overlap.
    let concurrent = 0
    let maxConcurrent = 0
    const stop = startAuditRetentionScheduler(db, {
      intervalMs: 10,
      resolveRetentionDays: async () => {
        concurrent += 1
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        await sleep(80)
        concurrent -= 1
        return 7
      },
      onPrune: () => undefined,
    })
    stops.push(stop)

    await sleep(200)
    expect(maxConcurrent).toBe(1)
  })

  it('an interval of 0 disables the scheduler', async () => {
    await insertAuditEvent(daysAgo(10))
    let called = 0
    const stop = startAuditRetentionScheduler(db, {
      intervalMs: 0,
      resolveRetentionDays: async () => 7,
      onPrune: () => {
        called += 1
      },
    })
    stops.push(stop)
    await sleep(60)
    expect(called).toBe(0)
    expect(await countAuditEvents()).toBe(1)
    // Direct pruneAudit still works (the boot prune path).
    expect(await pruneAudit(db, 7)).toBe(1)
  })

  it('resolveRetentionIntervalMs: explicit option, then env, then 24 h', () => {
    expect(resolveRetentionIntervalMs({ intervalMs: 5000 })).toBe(5000)
    expect(
      resolveRetentionIntervalMs({ env: { AUDIT_RETENTION_INTERVAL_MS: '60000' } }),
    ).toBe(60000)
    expect(resolveRetentionIntervalMs({ env: {} })).toBe(24 * 60 * 60 * 1000)
  })
})
