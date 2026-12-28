/**
 * Delegated device access grant routes (schema v44).
 *
 * Owner-only sharing management, access requests, per-device activity feed,
 * and secret-free sharing disclosure. No break-glass: admins and instance
 * admins get 404 on every owner-only route here and may only submit a request.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type {
  DeviceAccessLevel,
  DeviceActivityEntry,
  DeviceGrant,
  DeviceGrantEndReason,
  DeviceGrantRequest,
  DeviceGrantRequestStatus,
  DeviceSharingOverview,
} from '@morehelm/shared'
import type { Db } from '../db.js'
import { newId, nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAuditOrThrow } from '../audit.js'
import { createNotification } from '../notifications.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  enforceAdminReauthRateLimit,
  requireFreshReauthentication,
} from '../fresh-reauth.js'
import {
  endDeviceGrant,
  getDeviceSharingDisclosure,
  retryPendingBrowserSessionCloses,
  type DeviceGrantDeps,
} from '../device-grants.js'
import { rowToDevice, type DeviceRow } from './devices.js'

const MAX_REASON_LENGTH = 500
const MAX_DURATION_HOURS = 24 * 365
const DEFAULT_ACTIVITY_LIMIT = 100
const MAX_ACTIVITY_LIMIT = 200
const DEFAULT_CANCEL_GRACE_MS = 5_000

interface DeviceGrantRow {
  id: string
  org_id: string
  device_id: string
  grantee_user_id: string
  grantee_name: string | null
  grantee_email: string | null
  granted_by_user_id: string
  granted_by_name: string | null
  level: DeviceAccessLevel
  reason: string
  expires_at: string
  created_at: string
  updated_at: string
  ended_at: string | null
  end_reason: DeviceGrantEndReason | null
  ended_by_user_id: string | null
}

interface DeviceGrantRequestRow {
  id: string
  org_id: string
  device_id: string
  device_name: string | null
  requester_user_id: string
  requester_name: string | null
  requester_email: string | null
  requested_level: DeviceAccessLevel
  reason: string
  requested_duration_hours: number
  status: DeviceGrantRequestStatus
  created_at: string
  resolved_at: string | null
  resolved_by_user_id: string | null
  grant_id: string | null
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === '23505'
  )
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readParam(request: FastifyRequest, key: string): string {
  const raw = (request.params as Record<string, unknown> | undefined)?.[key]
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError(`${key} is required`)
  }
  return raw
}

function parseLevel(value: unknown): DeviceAccessLevel {
  if (value === 'read' || value === 'full') return value
  throw new BadRequestError("level must be 'read' or 'full'")
}

function parseReason(value: unknown): string {
  const reason = typeof value === 'string' ? value.trim() : ''
  if (!reason) throw new BadRequestError('reason is required')
  if (reason.length > MAX_REASON_LENGTH) {
    throw new BadRequestError(`reason must be ${MAX_REASON_LENGTH} characters or fewer`)
  }
  return reason
}

function parseExpiresAt(value: unknown, fallbackDurationHours?: unknown): string {
  const nowMs = Date.now()
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim())
    if (!Number.isFinite(parsed)) {
      throw new BadRequestError('expiresAt must be a valid ISO timestamp')
    }
    if (parsed <= nowMs) {
      throw new BadRequestError('expiresAt must be in the future')
    }
    const maxMs = nowMs + MAX_DURATION_HOURS * 3_600_000
    if (parsed > maxMs) {
      throw new BadRequestError(`expiresAt must be within ${MAX_DURATION_HOURS} hours`)
    }
    return new Date(parsed).toISOString()
  }
  if (fallbackDurationHours !== undefined) {
    const hours = Number(fallbackDurationHours)
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_DURATION_HOURS) {
      throw new BadRequestError(`durationHours must be between 1 and ${MAX_DURATION_HOURS}`)
    }
    return new Date(nowMs + hours * 3_600_000).toISOString()
  }
  throw new BadRequestError('expiresAt is required')
}

function parseDurationHours(value: unknown): number {
  const hours = Number(value)
  if (!Number.isInteger(hours) || hours < 1 || hours > MAX_DURATION_HOURS) {
    throw new BadRequestError(`requestedDurationHours must be an integer between 1 and ${MAX_DURATION_HOURS}`)
  }
  return hours
}

function rowToGrant(row: DeviceGrantRow): DeviceGrant {
  const out: DeviceGrant = {
    id: row.id,
    orgId: row.org_id,
    deviceId: row.device_id,
    granteeUserId: row.grantee_user_id,
    grantedByUserId: row.granted_by_user_id,
    level: row.level,
    reason: row.reason,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
    endReason: row.end_reason,
    endedByUserId: row.ended_by_user_id,
  }
  if (row.grantee_name) out.granteeName = row.grantee_name
  if (row.grantee_email) out.granteeEmail = row.grantee_email
  if (row.granted_by_name) out.grantedByName = row.granted_by_name
  return out
}

function rowToRequest(row: DeviceGrantRequestRow): DeviceGrantRequest {
  const out: DeviceGrantRequest = {
    id: row.id,
    orgId: row.org_id,
    deviceId: row.device_id,
    requesterUserId: row.requester_user_id,
    requestedLevel: row.requested_level,
    reason: row.reason,
    requestedDurationHours: row.requested_duration_hours,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedByUserId: row.resolved_by_user_id,
    grantId: row.grant_id,
  }
  if (row.device_name) out.deviceName = row.device_name
  if (row.requester_name) out.requesterName = row.requester_name
  if (row.requester_email) out.requesterEmail = row.requester_email
  return out
}

const GRANT_SELECT = `
  SELECT g.id, g.org_id, g.device_id, g.grantee_user_id,
         gu.name AS grantee_name, gu.email AS grantee_email,
         g.granted_by_user_id, bu.name AS granted_by_name,
         g.level, g.reason, g.expires_at, g.created_at, g.updated_at,
         g.ended_at, g.end_reason, g.ended_by_user_id
    FROM device_grants g
    LEFT JOIN users gu ON gu.id = g.grantee_user_id
    LEFT JOIN users bu ON bu.id = g.granted_by_user_id
`

const REQUEST_SELECT = `
  SELECT r.id, r.org_id, r.device_id, d.name AS device_name,
         r.requester_user_id, u.name AS requester_name, u.email AS requester_email,
         r.requested_level, r.reason, r.requested_duration_hours, r.status,
         r.created_at, r.resolved_at, r.resolved_by_user_id, r.grant_id
    FROM device_grant_requests r
    LEFT JOIN devices d ON d.id = r.device_id AND d.org_id = r.org_id
    LEFT JOIN users u ON u.id = r.requester_user_id
`

/** Load a device strictly owned by `userId` in `orgId`; 404 for everyone else. */
async function requireOwnedDevice(
  db: Db,
  orgId: string,
  userId: string,
  deviceId: string,
): Promise<DeviceRow & { requestable: number }> {
  const row = await db.get<DeviceRow & { requestable: number }>(
    `SELECT id, org_id, owner_user_id, disconnected_at, name, kind, status,
            capabilities_json, config_json, created_at, requestable
       FROM devices
      WHERE id = $1 AND org_id = $2 AND owner_user_id = $3`,
    [deviceId, orgId, userId],
  )
  if (!row) throw new NotFoundError('device not found')
  return row
}

/** Verify grantee belongs to `orgId` and is not the device owner. */
async function requireGranteeMembership(
  db: Db,
  orgId: string,
  ownerUserId: string,
  granteeUserId: string,
): Promise<void> {
  if (!granteeUserId) throw new BadRequestError('granteeUserId is required')
  if (granteeUserId === ownerUserId) {
    throw new BadRequestError('you already own this device')
  }
  const member = await db.get<{ user_id: string }>(
    `SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = $2`,
    [orgId, granteeUserId],
  )
  if (!member) {
    throw new NotFoundError('member not found in this organization')
  }
}

export function registerDeviceGrantRoutes(
  app: FastifyInstance,
  db: Db,
  deps: DeviceGrantDeps = {},
): void {
  // 1. Owner's sharing overview (no admin role needed)
  app.get('/api/devices/sharing', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const now = nowIso()
      const ownedRows = await db.all<DeviceRow & { requestable: number }>(
        `SELECT id, org_id, owner_user_id, disconnected_at, name, kind, status,
                capabilities_json, config_json, created_at, requestable
           FROM devices
          WHERE org_id = $1 AND owner_user_id = $2
          ORDER BY created_at DESC, ctid DESC`,
        [session.org.id, session.user.id],
      )
      const deviceIds = ownedRows.map((d) => d.id)
      const grantsByDevice = new Map<string, DeviceGrant[]>()
      const requestsByDevice = new Map<string, DeviceGrantRequest[]>()

      if (deviceIds.length > 0) {
        const activeGrantRows = await db.all<DeviceGrantRow>(
          `${GRANT_SELECT}
            WHERE g.org_id = $1
              AND g.device_id = ANY($2::text[])
              AND g.ended_at IS NULL
              AND g.expires_at > $3
            ORDER BY g.created_at DESC`,
          [session.org.id, deviceIds, now],
        )
        for (const row of activeGrantRows) {
          const list = grantsByDevice.get(row.device_id) ?? []
          list.push(rowToGrant(row))
          grantsByDevice.set(row.device_id, list)
        }

        const pendingRequestRows = await db.all<DeviceGrantRequestRow>(
          `${REQUEST_SELECT}
            WHERE r.org_id = $1
              AND r.device_id = ANY($2::text[])
              AND r.status = 'pending'
            ORDER BY r.created_at DESC`,
          [session.org.id, deviceIds],
        )
        for (const row of pendingRequestRows) {
          const list = requestsByDevice.get(row.device_id) ?? []
          list.push(rowToRequest(row))
          requestsByDevice.set(row.device_id, list)
        }
      }

      const body: DeviceSharingOverview = {
        devices: ownedRows.map((row) => ({
          device: rowToDevice(row),
          requestable: row.requestable === 1,
          activeGrants: grantsByDevice.get(row.id) ?? [],
          pendingRequests: requestsByDevice.get(row.id) ?? [],
        })),
      }
      return reply.send(body)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // 2. Owner-only: active + historical grants & pending requests for one device
  app.get('/api/devices/:id/grants', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const device = await requireOwnedDevice(db, session.org.id, session.user.id, readParam(request, 'id'))
      const grantRows = await db.all<DeviceGrantRow>(
        `${GRANT_SELECT}
          WHERE g.org_id = $1 AND g.device_id = $2
          ORDER BY g.created_at DESC`,
        [session.org.id, device.id],
      )
      const requestRows = await db.all<DeviceGrantRequestRow>(
        `${REQUEST_SELECT}
          WHERE r.org_id = $1 AND r.device_id = $2
          ORDER BY r.created_at DESC`,
        [session.org.id, device.id],
      )
      return reply.send({
        deviceId: device.id,
        requestable: device.requestable === 1,
        grants: grantRows.map(rowToGrant),
        requests: requestRows.map(rowToRequest),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // 3. Owner-only: create grant ('full' requires fresh reauthentication)
  app.post('/api/devices/:id/grants', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const device = await requireOwnedDevice(db, session.org.id, session.user.id, readParam(request, 'id'))
      const body = asRecord(request.body)
      const granteeUserId = typeof body.granteeUserId === 'string' ? body.granteeUserId.trim() : ''
      const level = parseLevel(body.level)
      const reason = parseReason(body.reason)
      const expiresAt = parseExpiresAt(body.expiresAt, body.durationHours)

      await requireGranteeMembership(db, session.org.id, session.user.id, granteeUserId)

      if (level === 'full') {
        if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return
        await requireFreshReauthentication(db, request, session.user.id, {
          password: body.password,
          totpCode: body.totpCode,
        })
      }

      const id = `dgr_${newId()}`
      const now = nowIso()
      await withTransaction(db, async (tx) => {
        const ownedDevice = await tx.get<{ id: string }>(
          `SELECT id FROM devices WHERE id = $1 AND org_id = $2 AND owner_user_id = $3`,
          [device.id, session.org.id, session.user.id],
        )
        if (!ownedDevice) throw new NotFoundError('device not found')
        const granteeMember = await tx.get<{ user_id: string }>(
          `SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = $2`,
          [session.org.id, granteeUserId],
        )
        if (!granteeMember) throw new NotFoundError('member not found in this organization')
        const existingActive = await tx.get<{ id: string }>(
          `SELECT id FROM device_grants
            WHERE org_id = $1 AND device_id = $2 AND grantee_user_id = $3 AND ended_at IS NULL`,
          [session.org.id, device.id, granteeUserId],
        )
        if (existingActive) {
          throw new ConflictError(
            'an active grant already exists for this user on this device; update or revoke it first',
          )
        }
        try {
          await tx.run(
            `INSERT INTO device_grants
               (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
            [id, session.org.id, device.id, granteeUserId, session.user.id, level, reason, expiresAt, now],
          )
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new ConflictError(
              'an active grant already exists for this user on this device; update or revoke it first',
            )
          }
          throw err
        }
        await writeAuditOrThrow(tx, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceGrantCreate,
          targetType: 'device',
          targetId: device.id,
          metadata: {
            grantId: id,
            granteeUserId,
            level,
            reason,
            expiresAt,
            ownerUserId: session.user.id,
          },
          ip: clientIp(request),
        })
      })

      await createNotification(db, {
        userId: granteeUserId,
        orgId: session.org.id,
        type: 'device_grant',
        title: 'Device access granted',
        body: `You were granted ${level} access to ${device.name}.`,
        deviceName: device.name,
      }).catch(() => {})

      const created = await db.get<DeviceGrantRow>(
        `${GRANT_SELECT} WHERE g.id = $1 AND g.org_id = $2`,
        [id, session.org.id],
      )
      return reply.code(201).send(created ? rowToGrant(created) : { id })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // 4. Owner-only: update grant (upgrade requires fresh reauth; downgrade ends old + creates replacement + teardown)
  app.patch(
    '/api/devices/:id/grants/:grantId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const device = await requireOwnedDevice(db, session.org.id, session.user.id, readParam(request, 'id'))
        const grantId = readParam(request, 'grantId')
        const body = asRecord(request.body)

        const existing = await db.get<{
          id: string
          org_id: string
          device_id: string
          grantee_user_id: string
          level: DeviceAccessLevel
          reason: string
          expires_at: string
          updated_at: string
          ended_at: string | null
        }>(
          `SELECT id, org_id, device_id, grantee_user_id, level, reason, expires_at, updated_at, ended_at
             FROM device_grants
            WHERE id = $1 AND org_id = $2 AND device_id = $3`,
          [grantId, session.org.id, device.id],
        )
        if (!existing || existing.ended_at !== null || Date.parse(existing.expires_at) <= Date.now()) {
          throw new NotFoundError('active device grant not found')
        }

        const nextLevel = body.level !== undefined ? parseLevel(body.level) : existing.level
        const nextReason = body.reason !== undefined ? parseReason(body.reason) : existing.reason
        const nextExpiresAt =
          body.expiresAt !== undefined || body.durationHours !== undefined
            ? parseExpiresAt(body.expiresAt, body.durationHours)
            : existing.expires_at

        const isUpgrade = existing.level === 'read' && nextLevel === 'full'
        const isDowngrade = existing.level === 'full' && nextLevel === 'read'
        const isFullExtension =
          existing.level === 'full' &&
          nextLevel === 'full' &&
          Date.parse(nextExpiresAt) > Date.parse(existing.expires_at)

        if (isUpgrade || isFullExtension) {
          if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return
          await requireFreshReauthentication(db, request, session.user.id, {
            password: body.password,
            totpCode: body.totpCode,
          })
        }

        const now = nowIso()
        let resultGrantId = existing.id

        if (isDowngrade) {
          const replacementId = `dgr_${newId()}`
          resultGrantId = replacementId
          await withTransaction(db, async (tx) => {
            const endedCount = await tx.run(
              `UPDATE device_grants
                  SET ended_at = $1, end_reason = 'downgraded', ended_by_user_id = $2, updated_at = $1
                WHERE id = $3 AND org_id = $4 AND level = 'full' AND ended_at IS NULL AND expires_at > $1 AND updated_at = $5`,
              [now, session.user.id, existing.id, session.org.id, existing.updated_at],
            )
            if (endedCount === 0) {
              const current = await tx.get<{ ended_at: string | null; expires_at: string }>(
                `SELECT ended_at, expires_at FROM device_grants WHERE id = $1 AND org_id = $2`,
                [existing.id, session.org.id],
              )
              if (current && current.ended_at === null && Date.parse(current.expires_at) > Date.parse(now)) {
                throw new ConflictError('device grant changed concurrently; please refresh and try again')
              }
              throw new NotFoundError('active device grant not found')
            }
            await tx.run(
              `UPDATE scheduled_tasks
                  SET enabled = 0, next_run_at = NULL, updated_at = $1
                WHERE org_id = $2 AND user_id = $3 AND device_id = $4 AND enabled = 1`,
              [now, session.org.id, existing.grantee_user_id, device.id],
            )
            await tx.run(
              `UPDATE queued_prompts
                  SET status = 'failed', error = 'device access grant ended', resolved_at = $1
                WHERE org_id = $2 AND user_id = $3 AND device_id = $4 AND status IN ('queued', 'paused')`,
              [now, session.org.id, existing.grantee_user_id, device.id],
            )
            await tx.run(
              `UPDATE device_grant_browser_sessions
                  SET close_requested_at = COALESCE(close_requested_at, $1)
                WHERE org_id = $2 AND device_id = $3 AND user_id = $4 AND closed_at IS NULL`,
              [now, session.org.id, device.id, existing.grantee_user_id],
            )
            await tx.run(
              `INSERT INTO device_grants
                 (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, 'read', $6, $7, $8, $8)`,
              [
                replacementId,
                session.org.id,
                device.id,
                existing.grantee_user_id,
                session.user.id,
                nextReason,
                nextExpiresAt,
                now,
              ],
            )
            await writeAuditOrThrow(tx, {
              orgId: session.org.id,
              actorUserId: session.user.id,
              action: AUDIT_ACTIONS.deviceGrantUpdate,
              targetType: 'device',
              targetId: device.id,
              metadata: {
                previousGrantId: existing.id,
                grantId: replacementId,
                granteeUserId: existing.grantee_user_id,
                previousLevel: existing.level,
                level: nextLevel,
                reason: nextReason,
                expiresAt: nextExpiresAt,
                downgraded: true,
                ownerUserId: session.user.id,
              },
              ip: clientIp(request),
            })
          })

          // Post-commit teardown for full-use work that is no longer permitted.
          if (deps.runs) {
            await deps.runs
              .cancelForUserOnDevice(
                session.org.id,
                existing.grantee_user_id,
                device.id,
                deps.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
                'offboarded',
              )
              .catch(() => {})
          }
          if (deps.disposeEphemeralForUserOnDevice) {
            await deps
              .disposeEphemeralForUserOnDevice(session.org.id, existing.grantee_user_id, device.id)
              .catch(() => {})
          }
          await retryPendingBrowserSessionCloses(db, device.id, deps.closeBrowserTab).catch(() => {})
          await createNotification(db, {
            userId: existing.grantee_user_id,
            orgId: session.org.id,
            type: 'device_grant',
            title: 'Device access downgraded',
            body: `Your access to ${device.name} was downgraded to read-only.`,
            deviceName: device.name,
          }).catch(() => {})
        } else {
          await withTransaction(db, async (tx) => {
            const updatedCount = await tx.run(
              `UPDATE device_grants
                  SET level = $1, reason = $2, expires_at = $3, updated_at = $4
                WHERE id = $5 AND org_id = $6 AND level = $7 AND ended_at IS NULL AND expires_at > $4 AND updated_at = $8`,
              [
                nextLevel,
                nextReason,
                nextExpiresAt,
                now,
                existing.id,
                session.org.id,
                existing.level,
                existing.updated_at,
              ],
            )
            if (updatedCount === 0) {
              const current = await tx.get<{ ended_at: string | null; expires_at: string }>(
                `SELECT ended_at, expires_at FROM device_grants WHERE id = $1 AND org_id = $2`,
                [existing.id, session.org.id],
              )
              if (current && current.ended_at === null && Date.parse(current.expires_at) > Date.parse(now)) {
                throw new ConflictError('device grant changed concurrently; please refresh and try again')
              }
              throw new NotFoundError('active device grant not found')
            }
            await writeAuditOrThrow(tx, {
              orgId: session.org.id,
              actorUserId: session.user.id,
              action: AUDIT_ACTIONS.deviceGrantUpdate,
              targetType: 'device',
              targetId: device.id,
              metadata: {
                grantId: existing.id,
                granteeUserId: existing.grantee_user_id,
                previousLevel: existing.level,
                level: nextLevel,
                reason: nextReason,
                expiresAt: nextExpiresAt,
                upgraded: isUpgrade,
                ownerUserId: session.user.id,
              },
              ip: clientIp(request),
            })
          })
        }

        const updated = await db.get<DeviceGrantRow>(
          `${GRANT_SELECT} WHERE g.id = $1 AND g.org_id = $2`,
          [resultGrantId, session.org.id],
        )
        return reply.send(updated ? rowToGrant(updated) : { id: resultGrantId })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // 5. Owner-only: revoke grant
  app.delete(
    '/api/devices/:id/grants/:grantId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const device = await requireOwnedDevice(db, session.org.id, session.user.id, readParam(request, 'id'))
        const grantId = readParam(request, 'grantId')
        const existing = await db.get<{ id: string }>(
          `SELECT id FROM device_grants WHERE id = $1 AND org_id = $2 AND device_id = $3 AND ended_at IS NULL`,
          [grantId, session.org.id, device.id],
        )
        if (!existing) throw new NotFoundError('active device grant not found')

        const result = await endDeviceGrant(db, deps, {
          grantId: existing.id,
          orgId: session.org.id,
          reason: 'revoked',
          endedByUserId: session.user.id,
          request,
        })
        if (!result) throw new NotFoundError('active device grant not found')
        return reply.send({ ok: true, result })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // 6. Owner-only: toggle devices.requestable
  app.patch('/api/devices/:id/requestable', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const device = await requireOwnedDevice(db, session.org.id, session.user.id, readParam(request, 'id'))
      const body = asRecord(request.body)
      if (typeof body.requestable !== 'boolean') {
        throw new BadRequestError('requestable must be a boolean')
      }
      const next = body.requestable ? 1 : 0
      await withTransaction(db, async (tx) => {
        await tx.run(
          `UPDATE devices SET requestable = $1 WHERE id = $2 AND org_id = $3 AND owner_user_id = $4`,
          [next, device.id, session.org.id, session.user.id],
        )
        await writeAuditOrThrow(tx, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceRequestableUpdate,
          targetType: 'device',
          targetId: device.id,
          metadata: { requestable: body.requestable, ownerUserId: session.user.id },
          ip: clientIp(request),
        })
      })
      return reply.send({ deviceId: device.id, requestable: body.requestable })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // 7. Submit access request (any member if requestable = 1, or org owner/admin for any device)
  app.post(
    '/api/devices/:id/grant-requests',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const deviceId = readParam(request, 'id')
        const device = await db.get<{
          id: string
          org_id: string
          owner_user_id: string | null
          requestable: number
        }>(
          `SELECT id, org_id, owner_user_id, requestable
             FROM devices
            WHERE id = $1 AND org_id = $2`,
          [deviceId, session.org.id],
        )
        if (!device || !device.owner_user_id) {
          throw new NotFoundError('device not found')
        }
        if (device.owner_user_id === session.user.id) {
          throw new BadRequestError('you already own this device')
        }
        const isOrgManager = session.role === 'owner' || session.role === 'admin'
        if (!isOrgManager && device.requestable !== 1) {
          throw new NotFoundError('device not found')
        }

        const body = asRecord(request.body)
        const requestedLevel = parseLevel(body.requestedLevel ?? body.level)
        const reason = parseReason(body.reason)
        const requestedDurationHours = parseDurationHours(
          body.requestedDurationHours ?? body.durationHours ?? 24,
        )

        const id = `dgrq_${newId()}`
        const now = nowIso()
        await withTransaction(db, async (tx) => {
          const existingPending = await tx.get<{ id: string }>(
            `SELECT id FROM device_grant_requests
              WHERE org_id = $1 AND device_id = $2 AND requester_user_id = $3 AND status = 'pending'`,
            [session.org.id, device.id, session.user.id],
          )
          if (existingPending) {
            throw new ConflictError('you already have a pending access request for this device')
          }
          try {
            await tx.run(
              `INSERT INTO device_grant_requests
                 (id, org_id, device_id, requester_user_id, requested_level, reason, requested_duration_hours, status, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)`,
              [
                id,
                session.org.id,
                device.id,
                session.user.id,
                requestedLevel,
                reason,
                requestedDurationHours,
                now,
              ],
            )
          } catch (err) {
            if (isUniqueViolation(err)) {
              throw new ConflictError('you already have a pending access request for this device')
            }
            throw err
          }
          await writeAuditOrThrow(tx, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.deviceGrantRequestCreate,
            targetType: 'device',
            targetId: device.id,
            metadata: {
              requestId: id,
              requestedLevel,
              requestedDurationHours,
              reason,
              ownerUserId: device.owner_user_id,
            },
            ip: clientIp(request),
          })
        })

        const created = await db.get<DeviceGrantRequestRow>(
          `${REQUEST_SELECT} WHERE r.id = $1 AND r.org_id = $2`,
          [id, session.org.id],
        )
        const ownerUserId = device.owner_user_id
        const deviceName = created?.device_name ?? undefined
        await createNotification(db, {
          userId: ownerUserId,
          orgId: session.org.id,
          type: 'device_grant',
          title: 'Device access requested',
          body: `${session.user.name || session.user.email} requested ${requestedLevel} access to ${deviceName ?? 'your device'}.`,
          ...(deviceName ? { deviceName } : {}),
        }).catch(() => {})
        return reply.code(201).send(created ? rowToRequest(created) : { id })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // 8. Owner-only: approve or deny access request (approving 'full' requires fresh reauth)
  app.post(
    '/api/devices/:id/grant-requests/:requestId/resolve',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const device = await requireOwnedDevice(db, session.org.id, session.user.id, readParam(request, 'id'))
        const requestId = readParam(request, 'requestId')
        const body = asRecord(request.body)
        const decision = body.decision
        if (decision !== 'approve' && decision !== 'deny') {
          throw new BadRequestError("decision must be 'approve' or 'deny'")
        }

        const reqRow = await db.get<{
          id: string
          requester_user_id: string
          requested_level: DeviceAccessLevel
          reason: string
          requested_duration_hours: number
          status: DeviceGrantRequestStatus
        }>(
          `SELECT id, requester_user_id, requested_level, reason, requested_duration_hours, status
             FROM device_grant_requests
            WHERE id = $1 AND org_id = $2 AND device_id = $3`,
          [requestId, session.org.id, device.id],
        )
        if (!reqRow) throw new NotFoundError('grant request not found')
        if (reqRow.status !== 'pending') {
          throw new ConflictError('grant request has already been resolved')
        }

        const now = nowIso()
        let grantId: string | null = null

        if (decision === 'approve') {
          const level = body.level !== undefined ? parseLevel(body.level) : reqRow.requested_level
          const reason = body.reason !== undefined ? parseReason(body.reason) : reqRow.reason
          const expiresAt =
            body.expiresAt !== undefined || body.durationHours !== undefined
              ? parseExpiresAt(body.expiresAt, body.durationHours)
              : new Date(Date.now() + reqRow.requested_duration_hours * 3_600_000).toISOString()

          await requireGranteeMembership(db, session.org.id, session.user.id, reqRow.requester_user_id)

          if (level === 'full') {
            if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return
            await requireFreshReauthentication(db, request, session.user.id, {
              password: body.password,
              totpCode: body.totpCode,
            })
          }

          grantId = `dgr_${newId()}`
          await withTransaction(db, async (tx) => {
            const claimed = await tx.run(
              `UPDATE device_grant_requests
                  SET status = 'approved', resolved_at = $1, resolved_by_user_id = $2
                WHERE id = $3 AND org_id = $4 AND device_id = $5 AND status = 'pending'`,
              [now, session.user.id, reqRow.id, session.org.id, device.id],
            )
            if (claimed === 0) {
              throw new ConflictError('grant request has already been resolved')
            }
            const ownedDevice = await tx.get<{ id: string }>(
              `SELECT id FROM devices WHERE id = $1 AND org_id = $2 AND owner_user_id = $3`,
              [device.id, session.org.id, session.user.id],
            )
            if (!ownedDevice) throw new NotFoundError('device not found')
            const granteeMember = await tx.get<{ user_id: string }>(
              `SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = $2`,
              [session.org.id, reqRow.requester_user_id],
            )
            if (!granteeMember) throw new NotFoundError('member not found in this organization')
            const existingActive = await tx.get<{ id: string }>(
              `SELECT id FROM device_grants
                WHERE org_id = $1 AND device_id = $2 AND grantee_user_id = $3 AND ended_at IS NULL`,
              [session.org.id, device.id, reqRow.requester_user_id],
            )
            if (existingActive) {
              throw new ConflictError(
                'an active grant already exists for this user on this device; update or revoke it first',
              )
            }
            try {
              await tx.run(
                `INSERT INTO device_grants
                   (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
                [
                  grantId,
                  session.org.id,
                  device.id,
                  reqRow.requester_user_id,
                  session.user.id,
                  level,
                  reason,
                  expiresAt,
                  now,
                ],
              )
            } catch (err) {
              if (isUniqueViolation(err)) {
                throw new ConflictError(
                  'an active grant already exists for this user on this device; update or revoke it first',
                )
              }
              throw err
            }
            await tx.run(
              `UPDATE device_grant_requests
                  SET grant_id = $1
                WHERE id = $2 AND org_id = $3`,
              [grantId, reqRow.id, session.org.id],
            )
            await writeAuditOrThrow(tx, {
              orgId: session.org.id,
              actorUserId: session.user.id,
              action: AUDIT_ACTIONS.deviceGrantCreate,
              targetType: 'device',
              targetId: device.id,
              metadata: {
                grantId,
                requestId: reqRow.id,
                granteeUserId: reqRow.requester_user_id,
                level,
                reason,
                expiresAt,
                ownerUserId: session.user.id,
              },
              ip: clientIp(request),
            })
            await writeAuditOrThrow(tx, {
              orgId: session.org.id,
              actorUserId: session.user.id,
              action: AUDIT_ACTIONS.deviceGrantRequestResolve,
              targetType: 'device',
              targetId: device.id,
              metadata: {
                requestId: reqRow.id,
                decision: 'approve',
                grantId,
                ownerUserId: session.user.id,
              },
              ip: clientIp(request),
            })
          })
        } else {
          await withTransaction(db, async (tx) => {
            const claimed = await tx.run(
              `UPDATE device_grant_requests
                  SET status = 'denied', resolved_at = $1, resolved_by_user_id = $2
                WHERE id = $3 AND org_id = $4 AND device_id = $5 AND status = 'pending'`,
              [now, session.user.id, reqRow.id, session.org.id, device.id],
            )
            if (claimed === 0) {
              throw new ConflictError('grant request has already been resolved')
            }
            await writeAuditOrThrow(tx, {
              orgId: session.org.id,
              actorUserId: session.user.id,
              action: AUDIT_ACTIONS.deviceGrantRequestResolve,
              targetType: 'device',
              targetId: device.id,
              metadata: {
                requestId: reqRow.id,
                decision: 'deny',
                ownerUserId: session.user.id,
              },
              ip: clientIp(request),
            })
          })
        }

        if (decision === 'approve') {
          await createNotification(db, {
            userId: reqRow.requester_user_id,
            orgId: session.org.id,
            type: 'device_grant',
            title: 'Device access approved',
            body: `Your access request for ${device.name} was approved.`,
            deviceName: device.name,
          }).catch(() => {})
        } else {
          await createNotification(db, {
            userId: reqRow.requester_user_id,
            orgId: session.org.id,
            type: 'device_grant',
            title: 'Device access denied',
            body: `Your access request for ${device.name} was denied.`,
            deviceName: device.name,
          }).catch(() => {})
        }

        const updatedRequest = await db.get<DeviceGrantRequestRow>(
          `${REQUEST_SELECT} WHERE r.id = $1 AND r.org_id = $2`,
          [reqRow.id, session.org.id],
        )
        const createdGrant = grantId
          ? await db.get<DeviceGrantRow>(
              `${GRANT_SELECT} WHERE g.id = $1 AND g.org_id = $2`,
              [grantId, session.org.id],
            )
          : null

        return reply.send({
          request: updatedRequest ? rowToRequest(updatedRequest) : null,
          grant: createdGrant ? rowToGrant(createdGrant) : null,
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // 9. Owner-only: per-device activity feed (no admin role needed)
  app.get('/api/devices/:id/activity', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const device = await requireOwnedDevice(db, session.org.id, session.user.id, readParam(request, 'id'))
      const query = asRecord(request.query)
      const rawLimit = Number(query.limit)
      const limit =
        Number.isInteger(rawLimit) && rawLimit > 0
          ? Math.min(rawLimit, MAX_ACTIVITY_LIMIT)
          : DEFAULT_ACTIVITY_LIMIT

      const rows = await db.all<{
        id: string
        actor_user_id: string | null
        actor_email: string | null
        actor_name: string | null
        action: string
        metadata_json: string | null
        ip: string | null
        created_at: string
      }>(
        `SELECT a.id, a.actor_user_id, u.email AS actor_email, u.name AS actor_name,
                a.action, a.metadata_json, a.ip, a.created_at
           FROM audit_events a
           LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE a.org_id = $1 AND a.target_type = 'device' AND a.target_id = $2
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT $3`,
        [session.org.id, device.id, limit],
      )

      const entries: DeviceActivityEntry[] = rows.map((row) => {
        let metadata: Record<string, unknown> | null = null
        if (row.metadata_json) {
          try {
            const parsed = JSON.parse(row.metadata_json)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              metadata = parsed as Record<string, unknown>
            }
          } catch {
            metadata = null
          }
        }
        return {
          id: row.id,
          actorUserId: row.actor_user_id,
          actorEmail: row.actor_email,
          actorName: row.actor_name,
          action: row.action,
          metadata,
          ip: row.ip,
          createdAt: row.created_at,
        }
      })

      return reply.send({ deviceId: device.id, entries })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // 10. Owner-only: secret-free sharing disclosure (names/counts only)
  app.get(
    '/api/devices/:id/sharing-disclosure',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const device = await requireOwnedDevice(db, session.org.id, session.user.id, readParam(request, 'id'))
        const disclosure = await getDeviceSharingDisclosure(db, session.org.id, device.id)
        return reply.send(disclosure)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}
