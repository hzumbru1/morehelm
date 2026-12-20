/**
 * Usage aggregation for the Usage view (`GET /api/usage/summary`, see
 * docs/usage.md).
 *
 * Ground truth — what `usage_events` actually records (db.ts):
 *
 *   id, org_id, conversation_id (nullable), input_tokens, output_tokens,
 *   cache_read_tokens, cache_write_tokens, context_used, duration_ms,
 *   ttft_ms, created_at (ISO-8601 UTC)
 *
 * plus, since schema v20, the dimensions captured from the run state at
 * accounting time:
 *
 *   user_id, device_id, model   (all nullable)
 *
 * Pre-v20 rows have NULL dimensions. Aggregations resolve each dimension as
 * `COALESCE(event value, conversation value)` — the conversation row still
 * knows its user/device/model — and whatever is still NULL lands in an
 * explicit `unknown` bucket. Rows are never silently dropped for lacking a
 * dimension.
 *
 * There is no per-run id on usage_events: one row is written per `usage`
 * event a harness emits, and a run may emit several. The honest count is
 * therefore `eventCount` (usage records), not a run count.
 *
 * Tenancy / scope:
 * - Everything is filtered to the caller's session org.
 * - Owners/admins (`isOrgAdmin`) see the whole org, including the per-user
 *   breakdown.
 * - Everyone else sees ONLY their own rows: the SQL adds
 *   `COALESCE(ue.user_id, c.user_id) = viewer` — rows that cannot be
 *   attributed to the caller (including unknown-bucket rows) are excluded,
 *   and no query parameter can widen this. The per-user breakdown is `null`
 *   for non-admins so its absence is explicit, not an empty list.
 */
import type { Db } from './db.js'

export const UNKNOWN_KEY = 'unknown'
export const UNKNOWN_LABEL = 'Unknown'

export interface UsageTotals {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  eventCount: number
}

export interface UsageBreakdownRow extends UsageTotals {
  /** Dimension value (model string, device id, user id, or `unknown`). */
  key: string
  /** Display label (device/user name when resolvable, else the key). */
  label: string
}

export interface UsageDayRow {
  /** UTC calendar day, `YYYY-MM-DD`. */
  day: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  eventCount: number
}

export interface UsageSummary {
  from: string
  to: string
  /** `org` for owners/admins (whole workspace), `self` for everyone else. */
  scope: 'org' | 'self'
  totals: UsageTotals
  byModel: UsageBreakdownRow[]
  byDevice: UsageBreakdownRow[]
  /** Per-user breakdown; `null` unless the caller is an org owner/admin. */
  byUser: UsageBreakdownRow[] | null
  byDay: UsageDayRow[]
}

export interface UsageSummaryScope {
  orgId: string
  viewerUserId: string
  isOrgAdmin: boolean
  from: string
  to: string
}

interface AggRow {
  key: string | null
  label: string | null
  input_tokens: number | string | bigint
  output_tokens: number | string | bigint
  cache_read_tokens: number | string | bigint
  cache_write_tokens: number | string | bigint
  event_count: number | string | bigint
}

const AGG_COLUMNS = `
  COALESCE(SUM(ue.input_tokens), 0)       AS input_tokens,
  COALESCE(SUM(ue.output_tokens), 0)      AS output_tokens,
  COALESCE(SUM(ue.cache_read_tokens), 0)  AS cache_read_tokens,
  COALESCE(SUM(ue.cache_write_tokens), 0) AS cache_write_tokens,
  COUNT(*)::int                           AS event_count`

function toCount(value: number | string | bigint | null | undefined): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

function toTotals(row: AggRow | undefined): UsageTotals {
  const inputTokens = toCount(row?.input_tokens)
  const outputTokens = toCount(row?.output_tokens)
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cacheReadTokens: toCount(row?.cache_read_tokens),
    cacheWriteTokens: toCount(row?.cache_write_tokens),
    eventCount: toCount(row?.event_count),
  }
}

function toBreakdown(rows: AggRow[]): UsageBreakdownRow[] {
  return rows
    .map((row) => {
      const key = row.key ?? UNKNOWN_KEY
      return {
        key,
        label: row.label ?? (key === UNKNOWN_KEY ? UNKNOWN_LABEL : key),
        ...toTotals(row),
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || a.label.localeCompare(b.label))
}

/**
 * Aggregate `usage_events` for one org over `[from, to)`.
 *
 * `from`/`to` are ISO-8601 strings; `created_at` is stored in the same
 * format, so the range predicate is an exact instant comparison.
 */
export async function getUsageSummary(db: Db, scope: UsageSummaryScope): Promise<UsageSummary> {
  const params: unknown[] = [scope.orgId, scope.from, scope.to]
  // Non-admin scope: only rows attributable to the viewer. The predicate is
  // built here from the session — never from request parameters.
  let selfFilter = ''
  if (!scope.isOrgAdmin) {
    params.push(scope.viewerUserId)
    selfFilter = ` AND COALESCE(ue.user_id, c.user_id) = $${params.length}`
  }
  const fromClause = (extraJoin = '') => `
    FROM usage_events ue
    LEFT JOIN conversations c
      ON c.id = ue.conversation_id AND c.org_id = ue.org_id
    ${extraJoin}`
  const whereClause = `
    WHERE ue.org_id = $1 AND ue.created_at >= $2 AND ue.created_at < $3${selfFilter}`
  const base = `${fromClause()} ${whereClause}`

  const totalsRow = await db.get<AggRow>(`SELECT NULL AS key, NULL AS label, ${AGG_COLUMNS} ${base}`, params)

  const byModel = toBreakdown(
    await db.all<AggRow>(
      `SELECT COALESCE(ue.model, c.model) AS key, COALESCE(ue.model, c.model) AS label,
              ${AGG_COLUMNS} ${base}
        GROUP BY COALESCE(ue.model, c.model)`,
      params,
    ),
  )

  const byDevice = toBreakdown(
    await db.all<AggRow>(
      `SELECT COALESCE(ue.device_id, c.device_id) AS key, d.name AS label,
              ${AGG_COLUMNS}
        ${fromClause(
          `LEFT JOIN devices d
             ON d.id = COALESCE(ue.device_id, c.device_id) AND d.org_id = ue.org_id`,
        )}
        ${whereClause}
        GROUP BY COALESCE(ue.device_id, c.device_id), d.name`,
      params,
    ),
  )

  const byUser = scope.isOrgAdmin
    ? toBreakdown(
        await db.all<AggRow>(
          `SELECT COALESCE(ue.user_id, c.user_id) AS key, u.name AS label,
                  ${AGG_COLUMNS}
            ${fromClause('LEFT JOIN users u ON u.id = COALESCE(ue.user_id, c.user_id)')}
            ${whereClause}
            GROUP BY COALESCE(ue.user_id, c.user_id), u.name`,
          params,
        ),
      )
    : null

  const dayRows = await db.all<{
    day: string
    input_tokens: number | string | bigint
    output_tokens: number | string | bigint
    event_count: number | string | bigint
  }>(
    `SELECT SUBSTRING(ue.created_at, 1, 10) AS day,
            COALESCE(SUM(ue.input_tokens), 0)  AS input_tokens,
            COALESCE(SUM(ue.output_tokens), 0) AS output_tokens,
            COUNT(*)::int                      AS event_count
       ${base}
      GROUP BY SUBSTRING(ue.created_at, 1, 10)
      ORDER BY day ASC`,
    params,
  )

  return {
    from: scope.from,
    to: scope.to,
    scope: scope.isOrgAdmin ? 'org' : 'self',
    totals: toTotals(totalsRow),
    byModel,
    byDevice,
    byUser,
    byDay: dayRows.map((row) => {
      const inputTokens = toCount(row.input_tokens)
      const outputTokens = toCount(row.output_tokens)
      return {
        day: row.day,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        eventCount: toCount(row.event_count),
      }
    }),
  }
}
