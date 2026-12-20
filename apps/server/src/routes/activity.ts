/**
 * Mission Control: `GET /api/activity`.
 *
 * One feed for the signed-in user across **every org they belong to** (not
 * just the session's active org), scoped to **that user's own runs** —
 * per-user isolation applies to Mission Control exactly as it does to
 * devices and conversations: another member's runs
 * are not listed, for any role, owners and admins included. Visibility is
 * use, not management, so there is no role bypass.
 *
 * - `live` comes from the in-memory run registry (src/runs.ts), whose
 *   entries close over the chat routes' real run state, filtered to runs
 *   whose starter is the caller (post-isolation a run is always started
 *   by its conversation's creator, so starter == creator). Org/device/
 *   user/conversation names for live rows ride on the registry descriptor
 *   (captured at run start), except the org name, which is joined here.
 *   Pending-approval counts ride on the same rows, so they are the
 *   caller's own approvals only.
 * - `recent` comes from the durable `finished_runs` table (written by the
 *   chat routes as runs finish), last 24 h, filtered to the caller's own
 *   rows (`fr.user_id`), names joined at read time so renames show
 *   through and deleted rows degrade to placeholders. Scheduled-task runs
 *   appear here (and live) carrying their task's name — a task's runs are
 *   its creator's, so the same predicate scopes them.
 *
 * Rows for orgs the user does not belong to are never returned, and
 * neither are other members' rows inside those orgs: the feed is the
 * user's own slice of the hub.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ActivityFeed, ActivityRun, HarnessId, RecentRun } from '@overseeker/shared'
import type { Db } from '../db.js'
import { nowIso } from '../db.js'
import { requireSession, sendError } from '../tenancy.js'
import { runStatus, type RunRegistry } from '../runs.js'

/** How far back the recent list reaches. */
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000
/** Finished rows kept at most this long (pruned opportunistically on read). */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000
/** Cap on the recent list (the live list is bounded by concurrency itself). */
const RECENT_LIMIT = 50

interface RecentRunRow {
  conversation_id: string
  org_id: string
  org_name: string | null
  conversation_title: string | null
  device_id: string
  device_name: string | null
  user_id: string
  user_name: string | null
  model: string | null
  harness: string
  started_at: string
  finished_at: string
  outcome: RecentRun['outcome']
  scheduled_task_name: string | null
}

export function registerActivityRoutes(app: FastifyInstance, db: Db, runs: RunRegistry): void {
  app.get('/api/activity', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const orgIds = await userOrgIds(db, session.user.id)
      if (orgIds.length === 0) return reply.send({ live: [], recent: [] } satisfies ActivityFeed)
      const orgSet = new Set(orgIds)

      const orgNames = new Map<string, string>()
      for (const row of await db.all<{ id: string; name: string }>(
        'SELECT id, name FROM orgs WHERE id = ANY($1)',
        [orgIds],
      )) {
        orgNames.set(row.id, row.name)
      }

      const now = Date.now()
      const live: ActivityRun[] = runs
        .listActive()
        .filter((run) => orgSet.has(run.orgId) && run.userId === session.user.id)
        .map((run) => ({
          conversationId: run.conversationId,
          orgId: run.orgId,
          orgName: orgNames.get(run.orgId) ?? 'Unknown workspace',
          conversationTitle: run.conversationTitle,
          deviceId: run.deviceId,
          deviceName: run.deviceName,
          ...(run.model ? { model: run.model } : {}),
          harness: run.harness as HarnessId,
          status: runStatus(run),
          startedAt: run.startedAt,
          ...(run.scheduledTaskName ? { scheduledTaskName: run.scheduledTaskName } : {}),
          elapsedMs: Math.max(0, now - Date.parse(run.startedAt)),
          userId: run.userId,
          userName: run.userName,
          pendingApprovals: run.pendingApprovals().length,
        }))

      // Opportunistic prune: history beyond the retention window is deleted
      // on read so no background job is needed for this small table.
      await db.run('DELETE FROM finished_runs WHERE finished_at < $1', [
        new Date(now - PRUNE_AFTER_MS).toISOString(),
      ])

      const since = new Date(now - RECENT_WINDOW_MS).toISOString()
      const rows = await db.all<RecentRunRow>(
        `SELECT fr.conversation_id, fr.org_id, o.name AS org_name,
                c.title AS conversation_title, fr.device_id, d.name AS device_name,
                fr.user_id, u.name AS user_name, fr.model, fr.harness,
                fr.started_at, fr.finished_at, fr.outcome, fr.scheduled_task_name
           FROM finished_runs fr
           LEFT JOIN orgs o ON o.id = fr.org_id
           LEFT JOIN conversations c ON c.id = fr.conversation_id
           LEFT JOIN devices d ON d.id = fr.device_id
           LEFT JOIN users u ON u.id = fr.user_id
          WHERE fr.org_id = ANY($1) AND fr.user_id = $3 AND fr.finished_at >= $2
          ORDER BY fr.finished_at DESC
          LIMIT $4`,
        [orgIds, since, session.user.id, RECENT_LIMIT],
      )
      const recent: RecentRun[] = rows.map((row) => ({
        conversationId: row.conversation_id,
        orgId: row.org_id,
        orgName: row.org_name ?? 'Unknown workspace',
        conversationTitle: row.conversation_title ?? 'Untitled conversation',
        deviceId: row.device_id,
        deviceName: row.device_name ?? 'Unknown device',
        ...(row.model ? { model: row.model } : {}),
        harness: row.harness as HarnessId,
        userId: row.user_id,
        userName: row.user_name ?? 'Unknown user',
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        outcome: row.outcome,
        ...(row.scheduled_task_name ? { scheduledTaskName: row.scheduled_task_name } : {}),
      }))

      return reply.send({ live, recent } satisfies ActivityFeed)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/** Every org id the user belongs to (the activity feed's tenancy filter). */
async function userOrgIds(db: Db, userId: string): Promise<string[]> {
  const rows = await db.all<{ org_id: string }>(
    'SELECT org_id FROM memberships WHERE user_id = $1',
    [userId],
  )
  return rows.map((row) => row.org_id)
}
