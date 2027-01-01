/**
 * Reusable enrollment keys (#161): create, list and revoke, plus the claim
 * grant `POST /api/pair/claim` spends. Only a SHA-256 of each key is stored.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Role } from '@morehelm/shared'
import type { Db } from '../db.js'
import { newId, nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { requireFreshReauthentication } from '../fresh-reauth.js'
import { canRoleRegisterDevices } from '../org-device-settings.js'
import { enforceRateLimit } from '../rate-limit.js'
import { ForbiddenError, HttpError, NotFoundError, requireSession, sendError } from '../tenancy.js'
import { asRecord, assertCanRegisterDevice } from './devices.js'

const DEFAULT_HOURS = 24
const MAX_HOURS = 7 * 24
const DEFAULT_USES = 5
const MAX_USES = 50
const REFUSED = 'invalid or expired enrollment key'

/** What a claim credential entitles its holder to. */
export interface ClaimGrant {
  orgId: string
  userId: string
  keyId?: string
  keyName?: string
  /** Spend one use inside the claim transaction; throws when there is none left. */
  consume(tx: Db, minterRole: Role, claimedAt: string, deviceId: string): Promise<void>
}

interface KeyRow {
  id: string
  org_id: string
  created_by: string
  name: string
  created_at: string
  expires_at: string
  max_uses: number
  uses: number
  revoked_at: string | null
  last_used_at: string | null
}

const KEY_COLUMNS =
  'id, org_id, created_by, name, created_at, expires_at, max_uses, uses, revoked_at, last_used_at'

const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex')

export async function findEnrollmentGrant(db: Db, key: string): Promise<ClaimGrant> {
  const row = await db.get<KeyRow>(`SELECT ${KEY_COLUMNS} FROM enrollment_keys WHERE key_hash = $1`, [
    hashKey(key),
  ])
  // Unknown, expired, revoked and used up all answer alike (no oracle).
  if (!row || row.revoked_at || row.uses >= row.max_uses || Date.parse(row.expires_at) <= Date.now()) {
    throw new HttpError(400, REFUSED)
  }
  return {
    orgId: row.org_id,
    userId: row.created_by,
    keyId: row.id,
    keyName: row.name,
    async consume(tx, minterRole, claimedAt) {
      // A key outlives a pairing code by days, so the role policy is re-checked.
      if (!(await canRoleRegisterDevices(tx, row.org_id, minterRole))) {
        throw new ForbiddenError('the user who created this key can no longer add devices')
      }
      const spent = await tx.run(
        `UPDATE enrollment_keys SET uses = uses + 1, last_used_at = $1
          WHERE id = $2 AND org_id = $3 AND revoked_at IS NULL AND uses < max_uses AND expires_at > $1`,
        [claimedAt, row.id, row.org_id],
      )
      if (spent === 0) throw new HttpError(400, REFUSED)
    },
  }
}

function wholeNumber(value: unknown, fallback: number, max: number, field: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new HttpError(400, `${field} must be a whole number from 1 to ${max}`)
  }
  return value
}

function toView(row: KeyRow) {
  return {
    id: row.id,
    name: row.name,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    maxUses: row.max_uses,
    uses: row.uses,
    revokedAt: row.revoked_at ?? undefined,
    lastUsedAt: row.last_used_at ?? undefined,
  }
}

const isManager = (role: Role): boolean => role === 'owner' || role === 'admin'

export function registerEnrollmentKeyRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/devices/enrollment-keys', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const own = isManager(session.role) ? '' : ' AND created_by = $2'
      const rows = await db.all<KeyRow>(
        `SELECT ${KEY_COLUMNS} FROM enrollment_keys WHERE org_id = $1${own} ORDER BY created_at DESC LIMIT 100`,
        own ? [session.org.id, session.user.id] : [session.org.id],
      )
      return reply.send({ keys: rows.map(toView) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/devices/enrollment-keys', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceRateLimit(request, reply, 'device.enrollment_key')) return reply
      await assertCanRegisterDevice(db, session)
      const body = asRecord(request.body)
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : ''
      if (!name) throw new HttpError(400, 'name is required')
      const hours = wholeNumber(body.expiresInHours, DEFAULT_HOURS, MAX_HOURS, 'expiresInHours')
      const maxUses = wholeNumber(body.maxUses, DEFAULT_USES, MAX_USES, 'maxUses')
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })
      const key = `mhe_${randomBytes(32).toString('base64url')}`
      const id = newId()
      const createdAt = nowIso()
      const expiresAt = new Date(Date.now() + hours * 3_600_000).toISOString()
      await db.run(
        `INSERT INTO enrollment_keys (id, org_id, created_by, name, key_hash, created_at, expires_at, max_uses)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, session.org.id, session.user.id, name, hashKey(key), createdAt, expiresAt, maxUses],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.deviceEnrollmentKeyCreate,
        targetType: 'device',
        targetId: id,
        metadata: { name, expiresAt, maxUses },
        ip: clientIp(request),
      })
      return reply.send({ id, key, expiresAt, maxUses })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete<{ Params: { id: string } }>('/api/devices/enrollment-keys/:id', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const row = await db.get<KeyRow>(
        `SELECT ${KEY_COLUMNS} FROM enrollment_keys WHERE id = $1 AND org_id = $2`,
        [request.params.id, session.org.id],
      )
      if (!row || (row.created_by !== session.user.id && !isManager(session.role))) {
        throw new NotFoundError('enrollment key not found')
      }
      await db.run(
        'UPDATE enrollment_keys SET revoked_at = $1 WHERE id = $2 AND org_id = $3 AND revoked_at IS NULL',
        [nowIso(), row.id, session.org.id],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.deviceEnrollmentKeyRevoke,
        targetType: 'device',
        targetId: row.id,
        metadata: { name: row.name },
        ip: clientIp(request),
      })
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
