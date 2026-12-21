/**
 * Usage quota routes.
 *
 *   GET /api/usage/quota — any authenticated member of the org: current budget
 *                          state `{ monthlyTokenLimit, usedTokens,
 *                          remainingTokens, periodStart }`.
 *   PUT /api/usage/quota — owners/admins only: body `{ monthlyTokenLimit }`
 *                          (non-negative integer, or `null` to make the org
 *                          unlimited), upserted and audited as `quota.set`.
 *   GET /api/usage/summary — aggregated usage for the Usage view (see
 *                          docs/usage.md): `?days=7|30|90` (default 30) or
 *                          explicit `?from=<ISO>&to=<ISO>`. Owners/admins
 *                          get the whole org plus a per-user breakdown;
 *                          members get only their own rows and no per-user
 *                          breakdown. No parameter can widen that scope.
 *
 * All are org-scoped: the org always comes from the session, never from the
 * request, so one org can never read or set another org's quota.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Role } from '@overseeker/shared'
import type { Db } from '../db.js'
import { nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { getOrgQuota, setOrgQuota } from '../usage-quota.js'
import { getUsageSummary } from '../usage-summary.js'
import { getOrgGovernancePolicy } from '../org-governance.js'
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'

/** Largest accepted limit: keeps `monthly_token_limit BIGINT` within JS numbers. */
export const MAX_MONTHLY_TOKEN_LIMIT = Number.MAX_SAFE_INTEGER

export function registerQuotaRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/usage/quota', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      return reply.send(await getOrgQuota(db, session.org.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/usage/summary', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const range = parseUsageRange(request.query)
      const isOrgAdmin = session.role === 'owner' || session.role === 'admin'
      return reply.send(
        await getUsageSummary(db, {
          orgId: session.org.id,
          viewerUserId: session.user.id,
          isOrgAdmin,
          from: range.from,
          to: range.to,
        }),
      )
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/usage/quota', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError('the usage quota is restricted to owners and admins')
      }
      const monthlyTokenLimit = parseMonthlyTokenLimit(request.body)

      const quota = await setOrgQuota(db, session.org.id, monthlyTokenLimit)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.quotaSet,
        targetType: 'org',
        targetId: session.org.id,
        metadata: { monthlyTokenLimit },
        ip: clientIp(request),
      })
      return reply.send(quota)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/usage/member-quotas', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError('per-member usage quotas are restricted to owners and admins')
      }
      const now = new Date()
      const periodStart = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
      ).toISOString()
      const [governance, members, overrides, usageRows] = await Promise.all([
        getOrgGovernancePolicy(db, session.org.id),
        db.all<{ user_id: string; name: string; email: string; role: Role }>(
          `SELECT u.id AS user_id, u.name, u.email, m.role
             FROM memberships m
             JOIN users u ON u.id = m.user_id
            WHERE m.org_id = $1
            ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                     u.name ASC, u.email ASC`,
          [session.org.id],
        ),
        db.all<{ user_id: string; monthly_token_limit: string | number; updated_at: string }>(
          `SELECT user_id, monthly_token_limit, updated_at
             FROM user_monthly_token_quotas
            WHERE org_id = $1`,
          [session.org.id],
        ),
        db.all<{ user_id: string; used_tokens: string | number }>(
          `SELECT user_id, COALESCE(SUM(input_tokens + output_tokens), 0) AS used_tokens
             FROM usage_events
            WHERE org_id = $1 AND created_at >= $2
            GROUP BY user_id`,
          [session.org.id, periodStart],
        ),
      ])
      const overrideMap = new Map(
        overrides.map((r) => [
          r.user_id,
          { limit: Number(r.monthly_token_limit), updatedAt: r.updated_at },
        ]),
      )
      const usageMap = new Map(usageRows.map((r) => [r.user_id, Number(r.used_tokens ?? 0)]))
      const orgDefault = governance.perUserMonthlyTokenLimit
      return reply.send({
        orgDefaultPerUserLimit: orgDefault,
        periodStart,
        members: members.map((m) => {
          const override = overrideMap.get(m.user_id)
          const customMonthlyTokenLimit = override ? override.limit : null
          return {
            userId: m.user_id,
            name: m.name,
            email: m.email,
            role: m.role,
            customMonthlyTokenLimit,
            effectiveMonthlyTokenLimit:
              customMonthlyTokenLimit !== null ? customMonthlyTokenLimit : orgDefault,
            usedTokens: usageMap.get(m.user_id) ?? 0,
            updatedAt: override?.updatedAt ?? null,
          }
        }),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put<{ Params: { userId: string } }>(
    '/api/usage/member-quotas/:userId',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (session.role !== 'owner' && session.role !== 'admin') {
          throw new ForbiddenError('per-member usage quotas are restricted to owners and admins')
        }
        const targetUserId = typeof request.params?.userId === 'string' ? request.params.userId.trim() : ''
        if (!targetUserId) {
          throw new BadRequestError('userId is required')
        }
        const member = await db.get<{ user_id: string; name: string; email: string; role: Role }>(
          `SELECT u.id AS user_id, u.name, u.email, m.role
             FROM memberships m
             JOIN users u ON u.id = m.user_id
            WHERE m.org_id = $1 AND m.user_id = $2`,
          [session.org.id, targetUserId],
        )
        if (!member) {
          throw new NotFoundError('member not found in this workspace')
        }
        const monthlyTokenLimit = parseMonthlyTokenLimit(request.body)
        const now = nowIso()
        if (monthlyTokenLimit === null) {
          await db.run(
            'DELETE FROM user_monthly_token_quotas WHERE org_id = $1 AND user_id = $2',
            [session.org.id, targetUserId],
          )
        } else {
          await db.run(
            `INSERT INTO user_monthly_token_quotas (org_id, user_id, monthly_token_limit, updated_by, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (org_id, user_id) DO UPDATE
               SET monthly_token_limit = EXCLUDED.monthly_token_limit,
                   updated_by = EXCLUDED.updated_by,
                   updated_at = EXCLUDED.updated_at`,
            [session.org.id, targetUserId, monthlyTokenLimit, session.user.id, now],
          )
        }
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.quotaMemberSet,
          targetType: 'user',
          targetId: targetUserId,
          metadata: { monthlyTokenLimit },
          ip: clientIp(request),
        })
        const governance = await getOrgGovernancePolicy(db, session.org.id)
        const periodStart = new Date(
          Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
        ).toISOString()
        const totals = await db.get<{ used_tokens: string | number }>(
          `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS used_tokens
             FROM usage_events
            WHERE org_id = $1 AND user_id = $2 AND created_at >= $3`,
          [session.org.id, targetUserId, periodStart],
        )
        return reply.send({
          userId: member.user_id,
          name: member.name,
          email: member.email,
          role: member.role,
          customMonthlyTokenLimit: monthlyTokenLimit,
          effectiveMonthlyTokenLimit:
            monthlyTokenLimit !== null ? monthlyTokenLimit : governance.perUserMonthlyTokenLimit,
          usedTokens: Number(totals?.used_tokens ?? 0),
          updatedAt: monthlyTokenLimit !== null ? now : null,
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

/** Accepted `days` presets for the summary range. */
export const USAGE_SUMMARY_DAYS = [7, 30, 90] as const
/** Widest explicit from/to window accepted (a leap year of usage). */
const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000

/**
 * Resolve the summary window from the query: an explicit `from`/`to` pair
 * (both required together, `from < to`, at most a year apart) wins; otherwise
 * `days` must be one of 7/30/90 and defaults to 30, ending now. Anything else
 * is a `400` — a malformed range is never silently widened.
 */
function parseUsageRange(query: unknown): { from: string; to: string } {
  const record =
    query !== null && typeof query === 'object' && !Array.isArray(query)
      ? (query as Record<string, unknown>)
      : {}
  const fromRaw = typeof record.from === 'string' && record.from.length > 0 ? record.from : null
  const toRaw = typeof record.to === 'string' && record.to.length > 0 ? record.to : null
  if (fromRaw !== null || toRaw !== null) {
    if (fromRaw === null || toRaw === null) {
      throw new BadRequestError('from and to must be provided together')
    }
    const from = new Date(fromRaw)
    const to = new Date(toRaw)
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new BadRequestError('from and to must be ISO-8601 timestamps')
    }
    if (from.getTime() >= to.getTime()) {
      throw new BadRequestError('from must be before to')
    }
    if (to.getTime() - from.getTime() > MAX_RANGE_MS) {
      throw new BadRequestError('usage range is too wide (maximum 366 days)')
    }
    return { from: from.toISOString(), to: to.toISOString() }
  }
  const daysRaw = typeof record.days === 'string' && record.days.length > 0 ? record.days : null
  const days = daysRaw === null ? 30 : Number(daysRaw)
  if (!(USAGE_SUMMARY_DAYS as readonly number[]).includes(days)) {
    throw new BadRequestError('days must be one of 7, 30 or 90')
  }
  // The window is [from, to): end it a second past "now" so a usage row
  // written in the same millisecond the request is handled is not dropped
  // by the exclusive upper bound.
  const to = new Date(Date.now() + 1000)
  const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000)
  return { from: from.toISOString(), to: to.toISOString() }
}

/**
 * Parse `{ monthlyTokenLimit }` from the PUT body.
 *
 * Accepts a non-negative safe integer or `null` (clear the limit ⇒ unlimited).
 * Anything else — including a missing field, a string, a fraction, a negative
 * number or `Infinity` — is a `400`, never a silently coerced value.
 */
function parseMonthlyTokenLimit(body: unknown): number | null {
  const record =
    body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null
  if (!record || !Object.prototype.hasOwnProperty.call(record, 'monthlyTokenLimit')) {
    throw new BadRequestError('monthlyTokenLimit is required (a non-negative integer or null)')
  }

  const raw = record.monthlyTokenLimit
  if (raw === null) return null
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    throw new BadRequestError('monthlyTokenLimit must be a non-negative integer or null')
  }
  if (raw < 0) {
    throw new BadRequestError('monthlyTokenLimit must be a non-negative integer or null')
  }
  if (raw > MAX_MONTHLY_TOKEN_LIMIT) {
    throw new BadRequestError('monthlyTokenLimit is too large')
  }
  return raw
}
