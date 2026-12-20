/**
 * Monthly org usage quotas.
 *
 * `org_quotas` (see db.ts) holds one optional monthly token budget per org:
 *
 *   org_quotas(org_id TEXT PRIMARY KEY, monthly_token_limit BIGINT NULL, updated_at TEXT NOT NULL)
 *
 * A missing row or a NULL `monthly_token_limit` means "unlimited". Usage is not
 * stored in the quota row: it is summed on demand from `usage_events` for the
 * current *UTC calendar month*, so the counter resets by itself on the 1st and
 * never drifts from the usage records.
 *
 * The quota is org-scoped like every other tenant table: callers pass the
 * session org id, usage is summed with an `org_id` predicate, and one org can
 * never see or spend another org's budget.
 *
 * `enforceQuota` is what `POST /api/conversations/:id/prompt` calls before
 * starting a run; `GET/PUT /api/usage/quota` (routes/quota.ts) expose the
 * derived shape and let owners/admins set or clear the limit.
 *
 * A prompt also reserves an in-process org run slot through `reserveQuotaRun`.
 * Finite-budget orgs allow only one active run, ensuring the previous run's
 * usage rows are durable before the next prompt starts. This is deliberately
 * not a hard per-token stop: a single provider run that reports usage only at
 * completion can still finish above its org's cap. Unlimited orgs can keep
 * multiple active runs. The reservation coordinates one Node.js process; it is
 * not represented as a cross-process database lock.
 */
import type { Usage } from '@overseeker/shared'
import type { Db } from './db.js'
import { newId, nowIso } from './db.js'
import { HttpError } from './tenancy.js'

/**
 * Quota state returned by `GET /api/usage/quota` and after a `PUT`.
 *
 * `monthlyTokenLimit`/`remainingTokens` are `null` when the org is unlimited;
 * `usedTokens` is always the current period's total, and `periodStart` is the
 * first instant of the current UTC month (ISO-8601).
 */
export interface UsageQuota {
  monthlyTokenLimit: number | null
  usedTokens: number
  remainingTokens: number | null
  periodStart: string
}

/** Raw `org_quotas` row; `bigint` is returned as string/number depending on driver. */
export interface OrgQuotaRow {
  org_id: string
  monthly_token_limit: number | string | bigint | null
  updated_at: string
}

/**
 * First instant of the current UTC calendar month, ISO-8601
 * (e.g. `2026-12-01T00:00:00.000Z`).
 *
 * All timestamps in this app are ISO-8601 UTC strings (see `nowIso`), so this
 * value is also the lexicographic boundary used to filter `usage_events`.
 */
export function currentPeriodStart(now: Date = new Date()): string {
  const instant = now instanceof Date ? now : new Date(now)
  const valid = Number.isFinite(instant.getTime()) ? instant : new Date()
  return new Date(Date.UTC(valid.getUTCFullYear(), valid.getUTCMonth(), 1)).toISOString()
}

/**
 * Tokens spent by `orgId` since `periodStart` (inclusive):
 * `SUM(input_tokens + output_tokens)` over `usage_events`.
 *
 * `created_at` is an ISO-8601 UTC string, so the `>=` comparison is both a
 * correct instant comparison and a lexicographic one for this format.
 */
export async function sumUsedTokens(
  db: Db,
  orgId: string,
  periodStart: string = currentPeriodStart(),
): Promise<number> {
  const row = await db.get<{ used: number | string | bigint | null }>(
    `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS used
       FROM usage_events
      WHERE org_id = $1 AND created_at >= $2`,
    [orgId, periodStart],
  )
  return toTokenCount(row?.used)
}

/**
 * Current quota state for an org. A missing row or a NULL limit is unlimited
 * (`remainingTokens: null`); the used/period fields are always filled in.
 */
export async function getOrgQuota(db: Db, orgId: string, now: Date = new Date()): Promise<UsageQuota> {
  const periodStart = currentPeriodStart(now)
  const [row, usedTokens] = await Promise.all([
    db.get<Pick<OrgQuotaRow, 'monthly_token_limit'>>(
      'SELECT monthly_token_limit FROM org_quotas WHERE org_id = $1',
      [orgId],
    ),
    sumUsedTokens(db, orgId, periodStart),
  ])
  const monthlyTokenLimit = toOptionalLimit(row?.monthly_token_limit)
  return {
    monthlyTokenLimit,
    usedTokens,
    remainingTokens: monthlyTokenLimit === null ? null : Math.max(0, monthlyTokenLimit - usedTokens),
    periodStart,
  }
}

/**
 * Upsert an org's monthly token limit. `null` clears it (unlimited); a number
 * must be a non-negative safe integer. Returns the new quota shape.
 */
export async function setOrgQuota(
  db: Db,
  orgId: string,
  monthlyTokenLimit: number | null,
  now: Date = new Date(),
): Promise<UsageQuota> {
  const limit = toOptionalLimit(monthlyTokenLimit)
  await db.run(
    `INSERT INTO org_quotas (org_id, monthly_token_limit, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE
        SET monthly_token_limit = EXCLUDED.monthly_token_limit,
            updated_at          = EXCLUDED.updated_at`,
    [orgId, limit, nowIso()],
  )
  return getOrgQuota(db, orgId, now)
}

/**
 * True when the org has a limit and has already spent it (`usedTokens >=
 * limit`). Unlimited orgs never exceed.
 */
export function isQuotaExceeded(quota: UsageQuota): boolean {
  return quota.monthlyTokenLimit !== null && quota.usedTokens >= quota.monthlyTokenLimit
}

/**
 * Load the org quota and throw a `429` when the monthly budget is exhausted.
 * Unlimited orgs always pass. Callers must run this *before* storing a prompt
 * or starting a run so a blocked prompt leaves no message/run behind.
 */
export async function enforceQuota(db: Db, orgId: string, now: Date = new Date()): Promise<UsageQuota> {
  const quota = await getOrgQuota(db, orgId, now)
  if (isQuotaExceeded(quota)) throw new QuotaExceededError()
  return quota
}

/**
 * Enforce the monthly budget and reserve this org's next in-process chat run.
 *
 * `activeRuns` counts runs of both limited and unlimited orgs. After the async
 * quota read, the count check and increment are deliberately synchronous: no
 * other prompt in this process can interleave before the reservation. A finite
 * limit rejects any existing active run; an unlimited org always reserves.
 *
 * The returned idempotent release must be called on every setup failure and,
 * for a started run, only after its queued usage writes have finished. Callers
 * must invoke this before inserting the prompt's user message or audit event.
 */
export async function reserveQuotaRun(
  db: Db,
  orgId: string,
  activeRuns: Map<string, number>,
  now: Date = new Date(),
): Promise<() => void> {
  const quota = await enforceQuota(db, orgId, now)
  const active = activeRuns.get(orgId) ?? 0
  if (quota.monthlyTokenLimit !== null && active > 0) throw new ConcurrentQuotaRunError()

  activeRuns.set(orgId, active + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const current = activeRuns.get(orgId) ?? 0
    if (current <= 1) activeRuns.delete(orgId)
    else activeRuns.set(orgId, current - 1)
  }
}

/**
 * `409 Conflict` when a finite monthly budget already has an active org run.
 * Waiting for that run makes its final usage visible to the next quota check.
 */
export class ConcurrentQuotaRunError extends HttpError {
  constructor(
    message = 'monthly token quota permits only one active run per organization; wait for the current run to finish',
  ) {
    super(409, message)
    this.name = 'ConcurrentQuotaRunError'
  }
}

/**
 * `429 Too Many Requests` for an org that spent its monthly token budget.
 * Extends the shared `HttpError`, so `sendError()` renders it as
 * `{ error: 'monthly token quota exceeded' }`.
 */
export class QuotaExceededError extends HttpError {
  constructor(message = 'monthly token quota exceeded') {
    super(429, message)
    this.name = 'QuotaExceededError'
  }
}

/** Input for persisting one `usage_events` row (standard or ephemeral run). */
export interface RecordUsageEventInput {
  orgId: string
  /** Nullable for ephemeral conversations (no `conversations` row exists). */
  conversationId: string | null
  userId: string
  deviceId: string
  model: string | null
  usage: Usage
  createdAt?: string
}

/**
 * Persist one `usage_events` row. Shared by standard chat runs (`routes/chat.ts`)
 * and ephemeral conversations (`routes/ephemeral.ts`) so ephemeral turns count
 * toward org and per-user monthly token quotas without storing transcript text.
 */
export async function recordUsageEvent(db: Db, input: RecordUsageEventInput): Promise<void> {
  const { usage } = input
  await db.run(
    `INSERT INTO usage_events (
       id, org_id, conversation_id, user_id, device_id, model, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, context_used, context_size, duration_ms, ttft_ms, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      newId(),
      input.orgId,
      input.conversationId,
      input.userId,
      input.deviceId,
      input.model,
      Math.max(0, Math.trunc(usage.inputTokens) || 0),
      Math.max(0, Math.trunc(usage.outputTokens) || 0),
      Math.max(0, Math.trunc(usage.cacheReadTokens) || 0),
      Math.max(0, Math.trunc(usage.cacheWriteTokens) || 0),
      Math.max(0, Math.trunc(usage.contextUsed) || 0),
      // NULL when the agent didn't report a window: unknown stays
      // unknown in the database too, not a zero somebody might divide by.
      usage.contextSize && usage.contextSize > 0 ? Math.trunc(usage.contextSize) : null,
      Math.max(0, Math.trunc(usage.durationMs) || 0),
      Math.max(0, Math.trunc(usage.ttftMs) || 0),
      input.createdAt ?? nowIso(),
    ],
  )
}

/** Normalise a stored BIGINT (string, number or bigint) to a token count. */
function toTokenCount(value: number | string | bigint | null | undefined): number {
  if (value === null || value === undefined) return 0
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.trunc(n)
}

/**
 * Normalise a stored limit to `number | null`. A corrupt/non-numeric stored
 * value is treated as unlimited rather than guessing a budget.
 */
function toOptionalLimit(value: number | string | bigint | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.trunc(n)
}
