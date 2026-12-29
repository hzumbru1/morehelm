/**
 * Persisted plan usage for owner-only agents (Claude / Codex), as reported by
 * the computer's ACP adapter (`quota/status_update`) or an explicit owner
 * refresh probe. MoreHelm reads no sign-in credentials and calls no vendor
 * billing API directly.
 *
 * Snapshots are persisted in `plan_usage_snapshots` per
 * `(org_id, user_id, device_id, harness)` so they survive hub restarts while
 * preserving `probed_at` across streamed ticks and never letting a stale probe
 * clobber newer streamed usage.
 */
import type { PlanMeter, PlanUsage, PlanUsageSource } from '@morehelm/shared'
import { nowIso, type Db } from './db.js'

interface PlanUsageSnapshotRow {
  meters_json: string
  reported_at: string
  probed_at: string | null
  source: string
}

export interface RecordPlanUsageInput {
  orgId: string
  userId: string
  deviceId: string
  harness: string
  report: unknown
  source?: PlanUsageSource
  at?: string
  probedAt?: string
}

const cache = new Map<string, PlanUsage>()
const pendingWrites = new Map<string, Promise<unknown>>()

const cacheKey = (orgId: string, userId: string, deviceId: string, harness: string) =>
  `${orgId}\n${userId}\n${deviceId}\n${harness}`
const legacyKey = (userId: string, deviceId: string, harness: string) =>
  `\n${userId}\n${deviceId}\n${harness}`

const text = (value: unknown) =>
  typeof value === 'string' && value ? value.slice(0, 80) : undefined

function parseIsoMs(value: string | undefined | null): number {
  if (!value) return Number.NaN
  return Date.parse(value)
}

function maxIso(a?: string | null, b?: string | null): string | undefined {
  const aMs = parseIsoMs(a)
  const bMs = parseIsoMs(b)
  const aValid = !Number.isNaN(aMs)
  const bValid = !Number.isNaN(bMs)
  if (aValid && bValid) return aMs >= bMs ? a! : b!
  if (aValid) return a!
  if (bValid) return b!
  return undefined
}

function normalizeSource(value: unknown): PlanUsageSource {
  return value === 'probe' ? 'probe' : 'stream'
}

/** Extract only bounded, finite percentage windows from an untrusted adapter payload. */
export function sanitizePlanMeters(report: unknown): PlanMeter[] {
  const pools = (report as { pools?: unknown } | null)?.pools
  const found: PlanMeter[] = []
  for (const pool of Array.isArray(pools) ? pools.slice(0, 10) : []) {
    for (const meter of Array.isArray(pool?.meters) ? pool.meters.slice(0, 10) : []) {
      const used = meter?.usedPercent
      if (typeof used !== 'number' || !Number.isFinite(used)) continue
      const resetsAt = text(meter.resetsAt)
      // Codex/Gemini name a window by its length alone, and a model's own limit by the pool.
      const own =
        pool.poolId === 'plan' || pool.poolId === 'codex' || pool.poolId === 'gemini'
          ? undefined
          : text(pool.label)
      const window = text(meter.label) ?? (meter.meterId === 'secondary' ? 'Longer limit' : 'Limit')
      found.push({
        label: own ? `${own}: ${window}` : window,
        usedPercent: Math.min(100, Math.max(0, used)),
        ...(resetsAt && !Number.isNaN(Date.parse(resetsAt)) ? { resetsAt } : {}),
      })
    }
  }
  return found
}

function parseStoredMeters(raw: string): PlanMeter[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const meters: PlanMeter[] = []
    for (const item of parsed.slice(0, 100)) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const label = text(rec.label)
      const usedPercent = rec.usedPercent
      if (!label || typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) continue
      const resetsAt = text(rec.resetsAt)
      meters.push({
        label,
        usedPercent: Math.min(100, Math.max(0, usedPercent)),
        ...(resetsAt && !Number.isNaN(Date.parse(resetsAt)) ? { resetsAt } : {}),
      })
    }
    return meters
  } catch {
    return []
  }
}

function rowToPlanUsage(row: PlanUsageSnapshotRow): PlanUsage | null {
  const meters = parseStoredMeters(row.meters_json)
  if (meters.length === 0) return null
  const usage: PlanUsage = {
    meters,
    at: row.reported_at,
    source: normalizeSource(row.source),
  }
  if (row.probed_at) usage.probedAt = row.probed_at
  return usage
}

async function readSnapshotFromDb(
  db: Db,
  orgId: string,
  userId: string,
  deviceId: string,
  harness: string,
): Promise<PlanUsage | null> {
  const row = await db.get<PlanUsageSnapshotRow>(
    `SELECT meters_json, reported_at, probed_at, source
       FROM plan_usage_snapshots
      WHERE org_id = $1 AND user_id = $2 AND device_id = $3 AND harness = $4`,
    [orgId, userId, deviceId, harness],
  )
  return row ? rowToPlanUsage(row) : null
}

function enqueueSerialized<T>(k: string, fn: () => Promise<T>): Promise<T> {
  const prev = pendingWrites.get(k) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(fn)
  const tracked = next.finally(() => {
    if (pendingWrites.get(k) === tracked) pendingWrites.delete(k)
  })
  pendingWrites.set(k, tracked)
  return next
}

/**
 * Persist one sanitized plan-usage report for `(orgId, userId, deviceId, harness)`.
 *
 * Ordering guarantees:
 * - A newer streamed tick updates `meters` and `at` while preserving an earlier `probedAt`.
 * - A stale probe (older `at` than the stored snapshot) never clobbers newer streamed meters;
 *   it only advances `probedAt`.
 * - An empty probe (`report == null` or 0 meters with `source: 'probe'`) leaves existing meters
 *   intact and records `probedAt`.
 */
export function recordPlanUsage(
  db: Db,
  input: RecordPlanUsageInput,
): Promise<PlanUsage | null> {
  const k = cacheKey(input.orgId, input.userId, input.deviceId, input.harness)
  return enqueueSerialized(k, async () => {
    const source: PlanUsageSource = input.source ?? 'stream'
    const now = nowIso()
    const incomingAt = input.at && !Number.isNaN(Date.parse(input.at)) ? input.at : now
    const incomingProbedAt =
      input.probedAt && !Number.isNaN(Date.parse(input.probedAt))
        ? input.probedAt
        : source === 'probe'
          ? incomingAt
          : undefined
    const found = sanitizePlanMeters(input.report)
    const existing =
      cache.get(k) ??
      (await readSnapshotFromDb(db, input.orgId, input.userId, input.deviceId, input.harness))

    if (found.length === 0) {
      if (source === 'probe') {
        if (!existing) return null
        const mergedProbedAt = maxIso(existing.probedAt, incomingProbedAt)
        const preserved: PlanUsage = {
          meters: existing.meters,
          at: existing.at,
          source: existing.source ?? 'stream',
          ...(mergedProbedAt ? { probedAt: mergedProbedAt } : {}),
        }
        await db.run(
          `UPDATE plan_usage_snapshots
              SET probed_at = $1, updated_at = $2
            WHERE org_id = $3 AND user_id = $4 AND device_id = $5 AND harness = $6`,
          [mergedProbedAt ?? null, now, input.orgId, input.userId, input.deviceId, input.harness],
        )
        cache.set(k, preserved)
        return preserved
      }
      await db.run(
        `DELETE FROM plan_usage_snapshots
          WHERE org_id = $1 AND user_id = $2 AND device_id = $3 AND harness = $4`,
        [input.orgId, input.userId, input.deviceId, input.harness],
      )
      cache.delete(k)
      return null
    }

    const existingMs = parseIsoMs(existing?.at)
    const incomingMs = parseIsoMs(incomingAt)
    const keepExistingMeters =
      existing !== null && !Number.isNaN(existingMs) && !Number.isNaN(incomingMs) && existingMs > incomingMs

    const mergedProbedAt = maxIso(existing?.probedAt, incomingProbedAt)
    const next: PlanUsage = keepExistingMeters
      ? {
          meters: existing!.meters,
          at: existing!.at,
          source: existing!.source ?? 'stream',
          ...(mergedProbedAt ? { probedAt: mergedProbedAt } : {}),
        }
      : {
          meters: found,
          at: incomingAt,
          source,
          ...(mergedProbedAt ? { probedAt: mergedProbedAt } : {}),
        }

    await db.run(
      `INSERT INTO plan_usage_snapshots (
         org_id, user_id, device_id, harness, meters_json, reported_at, probed_at, source, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (org_id, user_id, device_id, harness) DO UPDATE
         SET meters_json = EXCLUDED.meters_json,
             reported_at = EXCLUDED.reported_at,
             probed_at   = EXCLUDED.probed_at,
             source      = EXCLUDED.source,
             updated_at  = EXCLUDED.updated_at`,
      [
        input.orgId,
        input.userId,
        input.deviceId,
        input.harness,
        JSON.stringify(next.meters),
        next.at,
        next.probedAt ?? null,
        next.source ?? 'stream',
        now,
      ],
    )
    cache.set(k, next)
    return next
  })
}

/** Fire-and-forget serialized persistence for synchronous ACP stream callbacks. */
export function queuePlanUsageWrite(
  db: Db,
  input: RecordPlanUsageInput,
  onError?: (err: unknown) => void,
): void {
  void recordPlanUsage(db, input).catch((err) => {
    if (onError) onError(err)
  })
}

/** Load the latest persisted plan usage snapshot, awaiting any in-flight write for this key. */
export async function loadPlanUsage(
  db: Db,
  orgId: string,
  userId: string,
  deviceId: string,
  harness: string,
): Promise<PlanUsage | null> {
  const k = cacheKey(orgId, userId, deviceId, harness)
  const inflight = pendingWrites.get(k)
  if (inflight) await inflight.catch(() => undefined)
  const cached = cache.get(k)
  if (cached) return cached
  const stored = await readSnapshotFromDb(db, orgId, userId, deviceId, harness)
  if (stored) cache.set(k, stored)
  return stored
}

/** Drop all in-memory cached entries (used by restart simulation tests). */
export function clearPlanUsageCache(): void {
  cache.clear()
}

/** Drop in-memory cached snapshots for a member removed from an org. */
export function clearPlanUsageForUser(orgId: string, userId: string): void {
  const prefix = `${orgId}\n${userId}\n`
  for (const k of cache.keys()) {
    if (k.startsWith(prefix)) cache.delete(k)
  }
}

/** Legacy in-memory helper retained for unit callers without a DB handle. */
export function notePlanUsage(userId: string, deviceId: string, harness: string, report: unknown): void {
  const found = sanitizePlanMeters(report)
  const k = legacyKey(userId, deviceId, harness)
  if (found.length > 0) cache.set(k, { meters: found, at: nowIso(), source: 'stream' })
  else cache.delete(k)
}

/** Legacy in-memory reader retained for unit callers without a DB handle. */
export function readPlanUsage(userId: string, deviceId: string, harness: string): PlanUsage | null {
  return cache.get(legacyKey(userId, deviceId, harness)) ?? null
}
