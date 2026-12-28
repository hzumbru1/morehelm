/**
 * How much of a Claude or ChatGPT plan is used, as the adapter on the computer
 * reports it (ACP `quota/status_update`). MoreHelm reads no sign-in and asks no
 * provider. Kept in memory, per computer owner, until the hub restarts.
 */
import type { PlanMeter, PlanUsage } from '@morehelm/shared'

const latest = new Map<string, PlanUsage>()
const key = (userId: string, deviceId: string, harness: string) => `${userId}\n${deviceId}\n${harness}`

const text = (value: unknown) => (typeof value === 'string' && value ? value.slice(0, 80) : undefined)

/** The percentage windows of a report. The agent's words are untrusted, so only these fields are kept. */
function meters(report: unknown): PlanMeter[] {
  const pools = (report as { pools?: unknown } | null)?.pools
  const found: PlanMeter[] = []
  for (const pool of Array.isArray(pools) ? pools.slice(0, 10) : []) {
    for (const meter of Array.isArray(pool?.meters) ? pool.meters.slice(0, 10) : []) {
      const used = meter?.usedPercent
      if (typeof used !== 'number' || !Number.isFinite(used)) continue
      const resetsAt = text(meter.resetsAt)
      // Codex names a window by its length alone, and a model's own limit by the pool.
      const own = pool.poolId === 'plan' || pool.poolId === 'codex' ? undefined : text(pool.label)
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

export function notePlanUsage(userId: string, deviceId: string, harness: string, report: unknown): void {
  const found = meters(report)
  if (found.length > 0) latest.set(key(userId, deviceId, harness), { meters: found, at: new Date().toISOString() })
  else latest.delete(key(userId, deviceId, harness))
}

export function readPlanUsage(userId: string, deviceId: string, harness: string): PlanUsage | null {
  return latest.get(key(userId, deviceId, harness)) ?? null
}
