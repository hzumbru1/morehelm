/**
 * Hub backup / restore routes (Settings → Instance), instance-admin only.
 *
 *   POST /api/admin/backup          download a JSON backup archive of every
 *                                   durable application table (sealed
 *                                   secrets stay sealed; transient
 *                                   credential tables are absent). A POST,
 *                                   not a GET, because the body carries the
 *                                   fresh re-authentication below. Audited
 *                                   `backup.download`.
 *   POST /api/admin/backup/restore  body `{ confirmation: "RESTORE",
 *                                   archive: <backup archive> }`. The archive
 *                                   is fully validated before any live row is
 *                                   touched, then wiped+loaded in ONE
 *                                   transaction (see backup.ts). On success
 *                                   ALL sessions are invalidated — the caller
 *                                   must sign in again. Audited
 *                                   `backup.restore` / `backup.restore_failed`
 *                                   with counts/reason only, never contents.
 *
 * Both routes also require fresh re-authentication (#68, see
 * `src/fresh-reauth.ts`): an instance-admin session alone — 30 days
 * old and possibly hijacked — must not be able to download the whole
 * hub or replace it. Password accounts re-enter their password (plus
 * a two-factor code when enabled); SSO-only accounts need a session
 * from the last ten minutes. Attempts are rate-limited per user and
 * IP, and failures are audited without any submitted value.
 *
 * Anonymous is `401`, a signed-in non-admin `403` (via requireInstanceAdmin).
 * A backup is only fully restorable with the same INSTANCE_SECRET_KEY the
 * source hub used; the key itself is never in the archive
 * (see docs/backup-restore.md).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  RESTORE_CONFIRMATION,
  assertBackupSecretsReadable,
  backupCounts,
  exportBackup,
  restoreBackup,
  validateBackup,
} from '../backup.js'
import { requireFreshReauthentication } from '../fresh-reauth.js'
import { enforceUserRateLimit } from '../rate-limit.js'
import { requireInstanceAdmin } from '../settings.js'
import { BadRequestError, HttpError, sendError } from '../tenancy.js'

export const ADMIN_BACKUP_PATH = '/api/admin/backup'
export const ADMIN_RESTORE_PATH = '/api/admin/backup/restore'
/** Rate-limit bucket for backup re-authentication attempts. */
export const BACKUP_REAUTH_RATE_LIMIT_ROUTE = 'admin.backup.reauth'

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * The re-authentication gate both backup routes share. Returns false
 * when the rate limiter already answered 429; throws 401 (audited as
 * `backup.reauth_failed`, values never recorded) when the fresh proof
 * is missing or wrong.
 */
async function requireBackupReauth(
  db: Db,
  request: FastifyRequest,
  reply: FastifyReply,
  session: { org: { id: string }; user: { id: string } },
  body: Record<string, unknown>,
  action: 'download' | 'restore',
): Promise<boolean> {
  if (enforceUserRateLimit(request, reply, BACKUP_REAUTH_RATE_LIMIT_ROUTE, session.user.id)) {
    return false
  }
  try {
    await requireFreshReauthentication(db, request, session.user.id, {
      password: body.password,
      totpCode: body.totpCode,
    })
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 401) {
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.backupReauthFailed,
        targetType: 'backup',
        metadata: { attempted: action },
        ip: clientIp(request),
      })
    }
    throw err
  }
  return true
}

/** Env override for the JSON body limit on `POST /api/admin/backup/restore`. */
export const RESTORE_BODY_LIMIT_ENV = 'OVERSEEKER_RESTORE_BODY_LIMIT_BYTES'
/** Default restore upload cap (256 MiB) — accommodates multi-version `model3d` BYTEA blobs. */
export const DEFAULT_RESTORE_BODY_LIMIT = 256 * 1024 * 1024
const MIN_RESTORE_BODY_LIMIT = 1024 * 1024
const MAX_RESTORE_BODY_LIMIT = 2 * 1024 * 1024 * 1024

export function resolveRestoreBodyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[RESTORE_BODY_LIMIT_ENV]?.trim()
  if (!raw) return DEFAULT_RESTORE_BODY_LIMIT
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < MIN_RESTORE_BODY_LIMIT) {
    return DEFAULT_RESTORE_BODY_LIMIT
  }
  return Math.min(Math.trunc(parsed), MAX_RESTORE_BODY_LIMIT)
}

/** Restore uploads are whole-hub JSON: allow far more than Fastify's 1 MiB default. */
export const RESTORE_BODY_LIMIT = resolveRestoreBodyLimit()

/** Live-runtime teardown hooks invoked around a validated backup restore. */
export interface BackupRouteDeps {
  /**
   * Called after read-only archive validation (`validateBackup` +
   * `assertBackupSecretsReadable`) succeeds and before `restoreBackup` touches
   * the database. Flips the restoring gate (`503` on new live work) and drains
   * live runs, ephemeral sessions, grants, SSE subscribers, and replay buffers.
   */
  beforeRestore?: () => Promise<void>
  /** Always called in `finally` when `beforeRestore` was entered. */
  afterRestore?: () => void
  /** Optional shared restoring check so concurrent restore attempts return 503. */
  isRestoring?: () => boolean
}

export function registerBackupRoutes(
  app: FastifyInstance,
  db: Db,
  deps: BackupRouteDeps = {},
): void {
  let restoring = false
  app.post(ADMIN_BACKUP_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      if (!(await requireBackupReauth(db, request, reply, session, asRecord(request.body), 'download'))) {
        return reply
      }
      const archive = await exportBackup(db)
      const counts = backupCounts(archive)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.backupDownload,
        targetType: 'backup',
        metadata: { ...counts, schemaVersion: archive.manifest.schemaVersion },
        ip: clientIp(request),
      })
      const stamp = archive.manifest.createdAt.replace(/[:.]/g, '-')
      return reply
        .header('content-type', 'application/json; charset=utf-8')
        .header('content-disposition', `attachment; filename="overseeker-backup-${stamp}.json"`)
        .send(JSON.stringify(archive))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    ADMIN_RESTORE_PATH,
    { bodyLimit: resolveRestoreBodyLimit() },
    async (request: FastifyRequest, reply: FastifyReply) => {
      let orgId: string | null = null
      let actorUserId: string | null = null
      let restoreEntered = false
      try {
        const { session } = await requireInstanceAdmin(db, request)
        orgId = session.org.id
        actorUserId = session.user.id
        const body = asRecord(request.body)
        if (body.confirmation !== RESTORE_CONFIRMATION) {
          throw new BadRequestError(`restore requires confirmation: type ${RESTORE_CONFIRMATION}`)
        }
        // Fresh proof before the archive is even validated: a hijacked
        // session should not get to spend the hub's CPU on validation,
        // let alone replace its data. The cost is that a bad archive
        // burns a two-factor code, so the UI says to wait for the next.
        if (!(await requireBackupReauth(db, request, reply, session, body, 'restore'))) {
          return reply
        }
        if (restoring || deps.isRestoring?.()) {
          throw new HttpError(503, 'another backup restore is already in progress')
        }
        // (a) Full read-only validation happens BEFORE any live run or DB row is touched.
        // An invalid archive or wrong INSTANCE_SECRET_KEY fails 400 with live work intact.
        const archive = await validateBackup(db, body.archive)
        assertBackupSecretsReadable(archive)
        if (restoring || deps.isRestoring?.()) {
          throw new HttpError(503, 'another backup restore is already in progress')
        }
        // (b)+(c) Flip restoring gate (503 on new runs/ephemeral starts) and drain/revoke
        // all live in-process state BEFORE mutating the database.
        restoring = true
        restoreEntered = true
        await deps.beforeRestore?.()
        const counts = await restoreBackup(db, archive)
        // The restore wiped audit_events and sessions (including the caller's
        // own session row and the pre-restore audit trail, which the archive
        // replaced). This event is therefore written into the RESTORED
        // database, attributed to the restored org/admin ids when they match;
        // writeAudit is best-effort and silently no-ops if the org is gone.
        await writeAudit(db, {
          orgId,
          actorUserId,
          action: AUDIT_ACTIONS.backupRestore,
          targetType: 'backup',
          metadata: { ...counts, schemaVersion: archive.manifest.schemaVersion },
          ip: clientIp(request),
        })
        return reply.send({ ok: true, restored: counts, sessionsInvalidated: true })
      } catch (err) {
        if (orgId && actorUserId) {
          await writeAudit(db, {
            orgId,
            actorUserId,
            action: AUDIT_ACTIONS.backupRestoreFailed,
            targetType: 'backup',
            metadata: {
              reason:
                err instanceof BadRequestError
                  ? 'invalid_archive'
                  : err instanceof HttpError && err.statusCode === 401
                    ? 'reauth_failed'
                    : 'restore_failed',
            },
            ip: clientIp(request),
          })
        }
        return sendError(reply, err)
      } finally {
        if (restoreEntered) {
          restoring = false
          deps.afterRestore?.()
        }
      }
    },
  )
}
