/**
 * Wave 3 small backend security/consistency tests:
 * 1. DELETE /api/members/:userId passes actorUserId (`session.user.id`) to
 *    cleanupOrgMemberData so offboarding `device.grant.revoke` audit rows
 *    and `device_grants.ended_by_user_id` record who removed the member.
 * 2. DELETE /api/conversations/:id/queued-prompts/:queueId redacts private
 *    prompt text and attachmentIds when an admin cancels another user's
 *    queued prompt (while still returning them to the prompt's own owner).
 * 3. restoreBackup ends any active `device_grants` rows with
 *    `end_reason = 'revoked'` so restoring an older backup cannot resurrect
 *    revoked delegated access, while leaving already-ended grant history intact.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { SESSION_COOKIE, createSession, hashPassword } from '../src/auth.js'
import { exportBackup, restoreBackup, validateBackup } from '../src/backup.js'
import { registerMemberRoutes } from '../src/routes/members.js'
import { registerOfflineQueueRoutes } from '../src/routes/offline-queue.js'

const TEST_PASSWORD = 'correct-horse-battery-staple'

async function createSeededApp(): Promise<{
  db: Db
  app: FastifyInstance
  orgId: string
  adminId: string
  adminCookie: string
  memberId: string
  memberCookie: string
  ownerId: string
  deviceId: string
}> {
  const db = await createDb('memory://')
  const app = Fastify({ logger: false })
  await app.register(cookie)
  registerMemberRoutes(app, db)
  registerOfflineQueueRoutes(app, db)
  await app.ready()

  const now = nowIso()
  const orgId = newId()
  const adminId = newId()
  const memberId = newId()
  const ownerId = newId()
  const pwHash = await hashPassword(TEST_PASSWORD)

  await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
    orgId,
    'Wave3 Org',
    `wave3-${orgId.slice(0, 8)}`,
    now,
  ])

  for (const [id, email, name, role] of [
    [adminId, 'admin@w3.test', 'Admin', 'owner'],
    [memberId, 'member@w3.test', 'Member', 'member'],
    [ownerId, 'devowner@w3.test', 'Device Owner', 'member'],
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

  const deviceId = newId()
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
    [deviceId, orgId, ownerId, 'Owner Box', caps, now],
  )

  const adminToken = await createSession(db, adminId)
  const memberToken = await createSession(db, memberId)

  return {
    db,
    app,
    orgId,
    adminId,
    adminCookie: `${SESSION_COOKIE}=${adminToken}`,
    memberId,
    memberCookie: `${SESSION_COOKIE}=${memberToken}`,
    ownerId,
    deviceId,
  }
}

describe('Wave 3 small backend security/consistency fixes', () => {
  let ctx: Awaited<ReturnType<typeof createSeededApp>>

  beforeEach(async () => {
    ctx = await createSeededApp()
  })

  afterEach(async () => {
    await ctx.app.close()
    await ctx.db.close()
  })

  it('1. DELETE /api/members/:userId records actorUserId on offboarding device.grant.revoke audit rows', async () => {
    const now = nowIso()
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const grantId = newId()

    await ctx.db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'full', 'wave3 test', $6, $7, $7)`,
      [grantId, ctx.orgId, ctx.deviceId, ctx.memberId, ctx.ownerId, expiresAt, now],
    )

    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/members/${ctx.memberId}`,
      headers: { cookie: ctx.adminCookie },
    })
    expect(res.statusCode).toBe(200)

    const grant = await ctx.db.get<{
      end_reason: string | null
      ended_by_user_id: string | null
      ended_at: string | null
    }>(`SELECT end_reason, ended_by_user_id, ended_at FROM device_grants WHERE id = $1`, [grantId])
    expect(grant?.end_reason).toBe('offboarded')
    expect(grant?.ended_by_user_id).toBe(ctx.adminId)
    expect(grant?.ended_at).toBeTruthy()

    const auditRow = await ctx.db.get<{
      actor_user_id: string | null
      action: string
      target_id: string | null
    }>(
      `SELECT actor_user_id, action, target_id FROM audit_events
        WHERE org_id = $1 AND action = $2`,
      [ctx.orgId, AUDIT_ACTIONS.deviceGrantRevoke],
    )
    expect(auditRow).toBeDefined()
    expect(auditRow?.actor_user_id).toBe(ctx.adminId)
    expect(auditRow?.target_id).toBe(ctx.deviceId)
  })

  it('2. DELETE /api/conversations/:id/queued-prompts/:queueId does not echo prompt text to an admin cancelling another user prompt', async () => {
    const now = nowIso()
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    const conversationId = newId()
    const secretPrompt = 'super-secret-private-prompt-do-not-leak'
    const ownPrompt = 'my-own-prompt-text'

    await ctx.db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'opencode', 'Private Chat', $5, $5)`,
      [conversationId, ctx.orgId, ctx.memberId, ctx.deviceId, now],
    )

    const adminCancelQueueId = newId()
    await ctx.db.run(
      `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, attachment_ids_json, status, error, created_at, expires_at, resolved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', NULL, $8, $9, NULL)`,
      [
        adminCancelQueueId,
        ctx.orgId,
        conversationId,
        ctx.memberId,
        ctx.deviceId,
        secretPrompt,
        JSON.stringify(['att-secret-1']),
        now,
        expiresAt,
      ],
    )

    const ownCancelQueueId = newId()
    await ctx.db.run(
      `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, attachment_ids_json, status, error, created_at, expires_at, resolved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', NULL, $8, $9, NULL)`,
      [
        ownCancelQueueId,
        ctx.orgId,
        conversationId,
        ctx.memberId,
        ctx.deviceId,
        ownPrompt,
        JSON.stringify(['att-own-1']),
        now,
        expiresAt,
      ],
    )

    // Admin cancels the member's queued prompt: must NOT echo text or attachmentIds.
    const adminRes = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conversationId}/queued-prompts/${adminCancelQueueId}`,
      headers: { cookie: ctx.adminCookie },
    })
    expect(adminRes.statusCode).toBe(200)
    expect(adminRes.body).not.toContain(secretPrompt)
    expect(adminRes.body).not.toContain('att-secret-1')
    const adminJson = adminRes.json() as {
      ok: boolean
      queuedPrompt: { id: string; status: string; text: string; attachmentIds: string[] }
    }
    expect(adminJson.ok).toBe(true)
    expect(adminJson.queuedPrompt.id).toBe(adminCancelQueueId)
    expect(adminJson.queuedPrompt.status).toBe('cancelled')
    expect(adminJson.queuedPrompt.text).toBe('')
    expect(adminJson.queuedPrompt.attachmentIds).toEqual([])

    // Owner cancels their own queued prompt: keeps text and attachmentIds.
    const ownRes = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conversationId}/queued-prompts/${ownCancelQueueId}`,
      headers: { cookie: ctx.memberCookie },
    })
    expect(ownRes.statusCode).toBe(200)
    const ownJson = ownRes.json() as {
      ok: boolean
      queuedPrompt: { id: string; status: string; text: string; attachmentIds: string[] }
    }
    expect(ownJson.ok).toBe(true)
    expect(ownJson.queuedPrompt.status).toBe('cancelled')
    expect(ownJson.queuedPrompt.text).toBe(ownPrompt)
    expect(ownJson.queuedPrompt.attachmentIds).toEqual(['att-own-1'])
  })

  it('3. restoreBackup ends active device_grants with end_reason = revoked while preserving already-ended grants', async () => {
    const now = nowIso()
    const pastEndedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const activeGrantId = newId()
    const endedGrantId = newId()

    await ctx.db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'full', 'active before backup', $6, $7, $7)`,
      [activeGrantId, ctx.orgId, ctx.deviceId, ctx.memberId, ctx.ownerId, expiresAt, now],
    )
    await ctx.db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at, ended_at, end_reason)
       VALUES ($1, $2, $3, $4, $5, 'read', 'already expired', $6, $7, $7, $8, 'expired')`,
      [endedGrantId, ctx.orgId, ctx.deviceId, ctx.adminId, ctx.ownerId, expiresAt, now, pastEndedAt],
    )

    const exported = await exportBackup(ctx.db)
    const validated = await validateBackup(ctx.db, exported)
    await restoreBackup(ctx.db, validated)

    const activeRow = await ctx.db.get<{ ended_at: string | null; end_reason: string | null }>(
      `SELECT ended_at, end_reason FROM device_grants WHERE id = $1`,
      [activeGrantId],
    )
    expect(activeRow?.ended_at).toBeTruthy()
    expect(activeRow?.end_reason).toBe('revoked')

    const endedRow = await ctx.db.get<{ ended_at: string | null; end_reason: string | null }>(
      `SELECT ended_at, end_reason FROM device_grants WHERE id = $1`,
      [endedGrantId],
    )
    expect(endedRow?.ended_at).toBe(pastEndedAt)
    expect(endedRow?.end_reason).toBe('expired')
  })
})
