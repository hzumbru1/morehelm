/**
 * Wave 2 tests for #95 and #96:
 * - #95: cleanupOrgMemberData writes AUDIT_ACTIONS.deviceGrantRevoke rows inside
 *   the transaction for active grants held by the removed member AND on devices
 *   owned by the removed member, with end_reason = 'offboarded', ended_by_user_id,
 *   and metadata { deviceId, ownerUserId, grantId, granteeUserId, level, endReason: 'offboarded' }.
 * - #96: cleanupOrgMemberData disables grantees' scheduled_tasks, fails grantees'
 *   queued_prompts, and cancels pending device_grant_requests on the departing
 *   owner's devices.
 * - #96: POST /api/devices/:id/disconnect also cancels the owner's live runs on
 *   that device via grantDeps.runs.cancelForUserOnDevice (not just grantees').
 */
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import { createDb, newId, nowIso, withTransaction, type Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { SESSION_COOKIE, createSession, hashPassword } from '../src/auth.js'
import { cleanupOrgMemberData } from '../src/member-cleanup.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import type { RunRegistry } from '../src/runs.js'

const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'

interface SeedFixture {
  orgId: string
  adminId: string
  adminCookie: string
  adminCsrf: string
  ownerId: string
  granteeId: string
  requesterId: string
  ownerDeviceId: string
  granteeDeviceId: string
}

async function seedFixture(db: Db): Promise<SeedFixture> {
  const now = nowIso()
  const orgId = newId()
  const adminId = newId()
  const ownerId = newId()
  const granteeId = newId()
  const requesterId = newId()
  const pwHash = await hashPassword(TEST_PASSWORD)

  await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
    orgId,
    'Wave2 Org',
    `wave2-${orgId.slice(0, 8)}`,
    now,
  ])

  for (const [id, email, name, role] of [
    [adminId, 'admin@w2.test', 'Admin', 'admin'],
    [ownerId, 'owner@w2.test', 'Owner', 'member'],
    [granteeId, 'grantee@w2.test', 'Grantee', 'member'],
    [requesterId, 'requester@w2.test', 'Requester', 'member'],
  ] as const) {
    await db.run(
      `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [id, email, name, pwHash, now],
    )
    await db.run(
      `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`,
      [orgId, id, role],
    )
  }

  const adminCsrf = randomBytes(16).toString('hex')
  const adminToken = await createSession(db, adminId)

  const ownerDeviceId = newId()
  const granteeDeviceId = newId()
  const caps = JSON.stringify({
    terminal: true,
    files: true,
    browser: true,
    desktop: true,
    harnesses: [],
  })
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
     VALUES ($1, $2, $3, $4, 'open-terminal', 'online', $5, NULL, $6)`,
    [ownerDeviceId, orgId, ownerId, 'Owner Box', caps, now],
  )
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
     VALUES ($1, $2, $3, $4, 'open-terminal', 'online', $5, NULL, $6)`,
    [granteeDeviceId, orgId, granteeId, 'Grantee Box', caps, now],
  )

  return {
    orgId,
    adminId,
    adminCookie: `${SESSION_COOKIE}=${adminToken}`,
    adminCsrf,
    ownerId,
    granteeId,
    requesterId,
    ownerDeviceId,
    granteeDeviceId,
  }
}

async function insertGrant(
  db: Db,
  opts: {
    orgId: string
    deviceId: string
    granteeUserId: string
    grantedByUserId: string
    level: 'read' | 'full'
  },
): Promise<string> {
  const id = newId()
  const now = nowIso()
  const expiresAt = new Date(Date.now() + 24 * 3_600_000).toISOString()
  await db.run(
    `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'wave2 test grant', $7, $8, $8)`,
    [id, opts.orgId, opts.deviceId, opts.granteeUserId, opts.grantedByUserId, opts.level, expiresAt, now],
  )
  return id
}

describe('Wave 2 device grant offboarding & disconnect (#95, #96)', () => {
  let db: Db
  let app: FastifyInstance | null = null

  beforeEach(async () => {
    db = await createDb(':memory:')
  })

  afterEach(async () => {
    if (app) {
      await app.close()
      app = null
    }
    await db.close()
  })

  it('#95/#96: offboarding an owner ends both held and owned-device grants with audit rows and stops grantee work', async () => {
    const fx = await seedFixture(db)
    const now = nowIso()

    // Grant held BY the departing owner on grantee's device.
    const heldGrantId = await insertGrant(db, {
      orgId: fx.orgId,
      deviceId: fx.granteeDeviceId,
      granteeUserId: fx.ownerId,
      grantedByUserId: fx.granteeId,
      level: 'read',
    })
    // Grant ON the departing owner's device held by grantee.
    const ownedDeviceGrantId = await insertGrant(db, {
      orgId: fx.orgId,
      deviceId: fx.ownerDeviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
    })

    // Grantee's conversation, scheduled task, and queued prompt on the owner's device.
    const granteeConvId = newId()
    await db.run(
      `INSERT INTO conversations (id, org_id, device_id, user_id, harness, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'mock', 'Grantee work', $5, $5)`,
      [granteeConvId, fx.orgId, fx.ownerDeviceId, fx.granteeId, now],
    )
    const granteeTaskId = newId()
    await db.run(
      `INSERT INTO scheduled_tasks (id, org_id, user_id, name, prompt, harness, device_id, cron, timezone, enabled, next_run_at, created_at, updated_at)
       VALUES ($1, $2, $3, 'Grantee task', 'check build', 'mock', $4, '0 * * * *', 'UTC', 1, $5, $6, $6)`,
      [granteeTaskId, fx.orgId, fx.granteeId, fx.ownerDeviceId, now, now],
    )
    const granteePromptId = newId()
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString()
    await db.run(
      `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, status, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'queued msg', 'queued', $6, $7)`,
      [granteePromptId, fx.orgId, granteeConvId, fx.granteeId, fx.ownerDeviceId, now, expiresAt],
    )

    // Pending access request targeting the owner's device (by requester).
    const requestOnOwnerDeviceId = newId()
    await db.run(
      `INSERT INTO device_grant_requests (id, org_id, device_id, requester_user_id, requested_level, requested_duration_hours, reason, status, created_at)
       VALUES ($1, $2, $3, $4, 'read', 24, 'need to inspect logs', 'pending', $5)`,
      [requestOnOwnerDeviceId, fx.orgId, fx.ownerDeviceId, fx.requesterId, now],
    )

    await withTransaction(db, (tx) =>
      cleanupOrgMemberData(tx, fx.orgId, fx.ownerId, now, fx.adminId),
    )

    // Both grants ended as 'offboarded' with ended_by_user_id = adminId.
    const grants = await db.all<{
      id: string
      end_reason: string | null
      ended_by_user_id: string | null
      ended_at: string | null
    }>(`SELECT id, end_reason, ended_by_user_id, ended_at FROM device_grants ORDER BY id`)
    expect(grants).toHaveLength(2)
    for (const g of grants) {
      expect(g.ended_at).toBe(now)
      expect(g.end_reason).toBe('offboarded')
      expect(g.ended_by_user_id).toBe(fx.adminId)
    }

    // Both grants have device.grant.revoke audit rows with full metadata.
    const auditRows = await db.all<{
      actor_user_id: string | null
      action: string
      target_id: string | null
      metadata_json: string | null
    }>(
      `SELECT actor_user_id, action, target_id, metadata_json
         FROM audit_events
        WHERE org_id = $1 AND action = $2`,
      [fx.orgId, AUDIT_ACTIONS.deviceGrantRevoke],
    )
    expect(auditRows).toHaveLength(2)
    const metaByGrant = new Map(
      auditRows.map((r) => {
        const meta = JSON.parse(r.metadata_json ?? '{}') as Record<string, unknown>
        return [String(meta.grantId), { row: r, meta }]
      }),
    )

    const heldAudit = metaByGrant.get(heldGrantId)
    expect(heldAudit?.row.actor_user_id).toBe(fx.adminId)
    expect(heldAudit?.row.target_id).toBe(fx.granteeDeviceId)
    expect(heldAudit?.meta).toMatchObject({
      deviceId: fx.granteeDeviceId,
      ownerUserId: fx.granteeId,
      grantId: heldGrantId,
      granteeUserId: fx.ownerId,
      level: 'read',
      endReason: 'offboarded',
    })

    const ownedAudit = metaByGrant.get(ownedDeviceGrantId)
    expect(ownedAudit?.row.actor_user_id).toBe(fx.adminId)
    expect(ownedAudit?.row.target_id).toBe(fx.ownerDeviceId)
    expect(ownedAudit?.meta).toMatchObject({
      deviceId: fx.ownerDeviceId,
      ownerUserId: fx.ownerId,
      grantId: ownedDeviceGrantId,
      granteeUserId: fx.granteeId,
      level: 'full',
      endReason: 'offboarded',
    })

    // Grantee's scheduled task on owner's device is disabled.
    const task = await db.get<{ enabled: number; next_run_at: string | null }>(
      `SELECT enabled, next_run_at FROM scheduled_tasks WHERE id = $1`,
      [granteeTaskId],
    )
    expect(task?.enabled).toBe(0)
    expect(task?.next_run_at).toBeNull()

    // Grantee's queued prompt on owner's device is failed.
    const prompt = await db.get<{ status: string; resolved_at: string | null }>(
      `SELECT status, resolved_at FROM queued_prompts WHERE id = $1`,
      [granteePromptId],
    )
    expect(prompt?.status).toBe('failed')
    expect(prompt?.resolved_at).toBe(now)

    // Pending access request on owner's device is cancelled.
    const reqRow = await db.get<{ status: string; resolved_at: string | null }>(
      `SELECT status, resolved_at FROM device_grant_requests WHERE id = $1`,
      [requestOnOwnerDeviceId],
    )
    expect(reqRow?.status).toBe('cancelled')
    expect(reqRow?.resolved_at).toBe(now)
  })

  it('#96: POST /api/devices/:id/disconnect cancels owner live runs as well as grantee runs', async () => {
    const fx = await seedFixture(db)
    await insertGrant(db, {
      orgId: fx.orgId,
      deviceId: fx.ownerDeviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
    })

    const cancelForUserOnDevice = vi.fn<
      (orgId: string, userId: string, deviceId: string, graceMs?: number, reason?: string) => Promise<{ cancelled: number; startsCancelled: number }>
    >(async () => ({ cancelled: 1, startsCancelled: 0 }))
    const disposeEphemeralForUserOnDevice = vi.fn<
      (orgId: string, userId: string, deviceId: string) => Promise<number>
    >(async () => 0)
    const runsStub = { cancelForUserOnDevice } as unknown as RunRegistry

    app = Fastify()
    await app.register(cookie)
    registerDeviceRoutes(app, db, {
      grantDeps: {
        runs: runsStub,
        disposeEphemeralForUserOnDevice,
        cancelGraceMs: 100,
      },
    })
    await app.ready()

    const res = await app.inject({
      method: 'POST',
      url: `/api/devices/${fx.ownerDeviceId}/disconnect`,
      headers: {
        origin: ORIGIN,
        cookie: fx.adminCookie,
        'x-csrf-token': fx.adminCsrf,
      },
    })
    expect(res.statusCode).toBe(200)

    const cancelledUsers = cancelForUserOnDevice.mock.calls.map((c) => c[1])
    expect(cancelledUsers).toContain(fx.granteeId)
    expect(cancelledUsers).toContain(fx.ownerId)
    expect(new Set(cancelledUsers).size).toBe(2)

    const disposedUsers = disposeEphemeralForUserOnDevice.mock.calls.map((c) => c[1])
    expect(disposedUsers).toContain(fx.granteeId)
    expect(disposedUsers).toContain(fx.ownerId)
    expect(new Set(disposedUsers).size).toBe(2)
  })
})
