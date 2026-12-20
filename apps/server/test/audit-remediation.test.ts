/**
 * Focused regression tests for High/Medium audit remediation findings:
 *  1. db.ts: reconcile duplicate active device_grants & pending device_grant_requests
 *     before creating partial unique indexes.
 *  2. member-cleanup.ts / routes/members.ts / routes/scim.ts: capture open browser
 *     sessions before wiping devices.config_json, return ended owned-device grants,
 *     and run post-commit teardown (cancel runs, dispose ephemeral, close browser tabs).
 *  3. routes/devices.ts: disconnect queues close_requested_at and retries closes even
 *     with zero active grants; DELETE cancels the device owner's live run.
 *  4. routes/device-grants.ts: PATCH uses optimistic concurrency on updated_at (409).
 */
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEVICE_GRANT_REQUESTS_UNIQUE_PENDING_INDEX_SQL,
  DEVICE_GRANTS_UNIQUE_ACTIVE_INDEX_SQL,
  newId,
  nowIso,
  reconcileDuplicateDeviceGrantsAndRequests,
  type Db,
} from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { serializeOpenTerminalConfig } from '../src/device/open-terminal.js'
import {
  cleanupOrgMemberData,
  offboardingAuditCounts,
  teardownOffboardedOwnedDeviceWork,
} from '../src/member-cleanup.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerDeviceGrantRoutes } from '../src/routes/device-grants.js'
import { registerMemberRoutes } from '../src/routes/members.js'
import { registerScimRoutes } from '../src/routes/scim.js'
import { createScimToken } from '../src/scim.js'
import { createRunRegistry } from '../src/runs.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET_KEY = 'a'.repeat(64)
const TEST_PASSWORD = 'correct-horse-battery-staple'

async function seedOrgAndUser(
  db: Db,
  orgId: string,
  email: string,
  role: 'owner' | 'admin' | 'member',
): Promise<{ id: string; cookie: string }> {
  await db.run(
    `INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
    [orgId, `Org ${orgId}`, orgId, nowIso()],
  )
  const id = `u_${newId()}`
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [id, email, email.split('@')[0] ?? 'User', hashPassword(TEST_PASSWORD), nowIso()],
  )
  await db.run(
    `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`,
    [orgId, id, role],
  )
  const token = await createSession(db, id)
  return { id, cookie: `wb_session=${token}` }
}

async function seedOpenTerminalDevice(
  db: Db,
  orgId: string,
  ownerUserId: string,
  name = 'OT Node',
): Promise<{ id: string; configJson: string }> {
  const id = `dev_${newId()}`
  const configJson = serializeOpenTerminalConfig({
    baseUrl: 'http://127.0.0.1:4999',
    token: 'tok_secret_value',
  })
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
     VALUES ($1, $2, $3, $4, 'open-terminal', 'online', '{"terminal":true,"files":true,"browser":true,"desktop":true,"harnesses":[]}', $5, $6)`,
    [id, orgId, ownerUserId, name, configJson, nowIso()],
  )
  return { id, configJson }
}

describe('audit remediation', () => {
  let db: Db

  beforeEach(async () => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    db = await createTestDb()
  })

  afterEach(async () => {
    await db.close()
  })

  it('reconciles duplicate active device_grants and duplicate pending device_grant_requests before creating unique indexes', async () => {
    const orgId = `org_${newId()}`
    const owner = await seedOrgAndUser(db, orgId, 'owner@example.com', 'owner')
    const grantee = await seedOrgAndUser(db, orgId, 'grantee@example.com', 'member')
    const device = await seedOpenTerminalDevice(db, orgId, owner.id)

    // Simulate pre-v49 DB without the partial unique indexes.
    await db.exec('DROP INDEX IF EXISTS idx_device_grants_unique_active')
    await db.exec('DROP INDEX IF EXISTS idx_device_grant_requests_unique_pending')

    const t1 = '2026-01-01T00:00:00.000Z'
    const t2 = '2026-01-02T00:00:00.000Z'
    const t3 = '2026-01-03T00:00:00.000Z'
    const future = new Date(Date.now() + 86_400_000).toISOString()

    // Two active grants with same created_at -> tie-broken by id DESC (g_b wins)
    await db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'read', 'old', $6, $7, $7),
              ($8, $2, $3, $4, $5, 'read', 'tie-loser', $6, $9, $9),
              ($10, $2, $3, $4, $5, 'full', 'newest', $6, $9, $9)`,
      ['dgr_0_old', orgId, device.id, grantee.id, owner.id, future, t1, 'dgr_a_mid', t2, 'dgr_z_new'],
    )

    // Three pending requests -> newest (t3) wins, older marked 'cancelled'
    await db.run(
      `INSERT INTO device_grant_requests (id, org_id, device_id, requester_user_id, requested_level, reason, requested_duration_hours, status, created_at)
       VALUES ($1, $2, $3, $4, 'read', 'r1', 24, 'pending', $5),
              ($6, $2, $3, $4, 'read', 'r2', 24, 'pending', $7),
              ($8, $2, $3, $4, 'full', 'r3', 24, 'pending', $9)`,
      ['req_1', orgId, device.id, grantee.id, t1, 'req_2', t2, 'req_3', t3],
    )

    await reconcileDuplicateDeviceGrantsAndRequests(db)
    await db.exec(DEVICE_GRANTS_UNIQUE_ACTIVE_INDEX_SQL)
    await db.exec(DEVICE_GRANT_REQUESTS_UNIQUE_PENDING_INDEX_SQL)

    const grants = await db.all<{ id: string; ended_at: string | null; end_reason: string | null }>(
      `SELECT id, ended_at, end_reason FROM device_grants WHERE org_id = $1 ORDER BY id ASC`,
      [orgId],
    )
    const grantMap = new Map(grants.map((g) => [g.id, g]))
    expect(grantMap.get('dgr_z_new')?.ended_at).toBeNull()
    expect(grantMap.get('dgr_0_old')?.ended_at).not.toBeNull()
    expect(grantMap.get('dgr_0_old')?.end_reason).toBe('revoked')
    expect(grantMap.get('dgr_a_mid')?.ended_at).not.toBeNull()
    expect(grantMap.get('dgr_a_mid')?.end_reason).toBe('revoked')

    const reqs = await db.all<{ id: string; status: string; resolved_at: string | null }>(
      `SELECT id, status, resolved_at FROM device_grant_requests WHERE org_id = $1 ORDER BY id ASC`,
      [orgId],
    )
    const reqMap = new Map(reqs.map((r) => [r.id, r]))
    expect(reqMap.get('req_3')?.status).toBe('pending')
    expect(reqMap.get('req_3')?.resolved_at).toBeNull()
    expect(reqMap.get('req_1')?.status).toBe('cancelled')
    expect(reqMap.get('req_1')?.resolved_at).not.toBeNull()
    expect(reqMap.get('req_2')?.status).toBe('cancelled')
    expect(reqMap.get('req_2')?.resolved_at).not.toBeNull()

    // Unique indexes reject further duplicates.
    await expect(
      db.run(
        `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'read', 'dup', $6, $7, $7)`,
        ['dgr_dup', orgId, device.id, grantee.id, owner.id, future, t3],
      ),
    ).rejects.toThrow()
    await expect(
      db.run(
        `INSERT INTO device_grant_requests (id, org_id, device_id, requester_user_id, requested_level, reason, requested_duration_hours, status, created_at)
         VALUES ($1, $2, $3, $4, 'read', 'dup', 24, 'pending', $5)`,
        ['req_dup', orgId, device.id, grantee.id, t3],
      ),
    ).rejects.toThrow()
  })

  it('captures browser sessions before wiping config_json and tears down owned-device grants post-commit (member remove & SCIM)', async () => {
    const orgId = `org_${newId()}`
    const admin = await seedOrgAndUser(db, orgId, 'admin@example.com', 'owner')
    const deviceOwner = await seedOrgAndUser(db, orgId, 'devowner@example.com', 'member')
    const grantee = await seedOrgAndUser(db, orgId, 'grantee@example.com', 'member')
    const device = await seedOpenTerminalDevice(db, orgId, deviceOwner.id)
    const future = new Date(Date.now() + 86_400_000).toISOString()
    const now = nowIso()

    await db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'full', 'pair', $6, $7, $7)`,
      [`dgr_${newId()}`, orgId, device.id, grantee.id, deviceOwner.id, future, now],
    )
    const browserRowId = `bs_${newId()}`
    await db.run(
      `INSERT INTO device_grant_browser_sessions (id, org_id, device_id, user_id, session_id, session_key, created_at)
       VALUES ($1, $2, $3, $4, 'sess_1', 'key_1', $5)`,
      [browserRowId, orgId, device.id, grantee.id, now],
    )

    // Verify cleanupOrgMemberData + offboardingAuditCounts directly.
    const cleanup = await cleanupOrgMemberData(db, orgId, deviceOwner.id, now, admin.id)
    expect(cleanup.endedOwnedDeviceGrants).toEqual([
      { deviceId: device.id, granteeUserId: grantee.id },
    ])
    expect(cleanup.openBrowserSessions).toEqual([
      {
        id: browserRowId,
        deviceId: device.id,
        kind: 'open-terminal',
        configJson: device.configJson,
        sessionId: 'sess_1',
        sessionKey: 'key_1',
      },
    ])
    const counts = offboardingAuditCounts(cleanup)
    expect(counts.endedOwnedDeviceGrants).toBeUndefined()
    expect(counts.openBrowserSessions).toBeUndefined()

    const devAfter = await db.get<{ config_json: string | null }>(
      `SELECT config_json FROM devices WHERE id = $1`,
      [device.id],
    )
    expect(devAfter?.config_json).toBeNull()

    const runs = createRunRegistry()
    const cancelSpy = vi.spyOn(runs, 'cancelForUserOnDevice')
    const disposeOnDevice = vi.fn(async () => 1)
    const closeBrowserTab = vi.fn(async () => true)

    await teardownOffboardedOwnedDeviceWork(
      db,
      {
        runs,
        ephemeral: {
          disposeSessionsForUser: async () => 0,
          disposeSessionsForUserOnDevice: disposeOnDevice,
        },
        closeBrowserTab,
      },
      orgId,
      cleanup,
    )

    expect(cancelSpy).toHaveBeenCalledWith(orgId, grantee.id, device.id, expect.any(Number), 'offboarded')
    expect(disposeOnDevice).toHaveBeenCalledWith(orgId, grantee.id, device.id)
    expect(closeBrowserTab).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'http://127.0.0.1:4999', token: 'tok_secret_value' }),
      { sessionId: 'sess_1', sessionKey: 'key_1' },
    )
    const bsAfter = await db.get<{ closed_at: string | null }>(
      `SELECT closed_at FROM device_grant_browser_sessions WHERE id = $1`,
      [browserRowId],
    )
    expect(bsAfter?.closed_at).not.toBeNull()

    // Now test through DELETE /api/members/:userId and DELETE /api/scim/v2/Users/:id
    for (const mode of ['members', 'scim'] as const) {
      const mOwner = await seedOrgAndUser(db, orgId, `${mode}-owner@example.com`, 'member')
      const mGrantee = await seedOrgAndUser(db, orgId, `${mode}-grantee@example.com`, 'member')
      const mDevice = await seedOpenTerminalDevice(db, orgId, mOwner.id, `${mode}-dev`)
      await db.run(
        `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'full', 'pair', $6, $7, $7)`,
        [`dgr_${newId()}`, orgId, mDevice.id, mGrantee.id, mOwner.id, future, nowIso()],
      )
      const mBsId = `bs_${newId()}`
      await db.run(
        `INSERT INTO device_grant_browser_sessions (id, org_id, device_id, user_id, session_id, session_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [mBsId, orgId, mDevice.id, mGrantee.id, `s_${mode}`, `k_${mode}`, nowIso()],
      )

      const routeRuns = createRunRegistry()
      const routeCancelSpy = vi.spyOn(routeRuns, 'cancelForUserOnDevice')
      const routeDispose = vi.fn(async () => 0)
      const routeCloseTab = vi.fn(async () => true)
      const app = Fastify()
      const deps = {
        runs: routeRuns,
        ephemeral: {
          disposeSessionsForUser: async () => 0,
          disposeSessionsForUserOnDevice: routeDispose,
        },
        closeBrowserTab: routeCloseTab,
      }
      if (mode === 'members') {
        registerMemberRoutes(app, db, deps)
        const res = await app.inject({
          method: 'DELETE',
          url: `/api/members/${mOwner.id}`,
          headers: { cookie: admin.cookie },
        })
        expect(res.statusCode).toBe(200)
      } else {
        registerScimRoutes(app, db, deps)
        const token = await createScimToken(db, {
          orgId,
          name: 'Test IdP',
          createdBy: admin.id,
        })
        const res = await app.inject({
          method: 'DELETE',
          url: `/api/scim/v2/Users/${mOwner.id}`,
          headers: { authorization: `Bearer ${token.bearerToken}` },
        })
        expect(res.statusCode).toBe(204)
      }
      await app.close()

      expect(routeCancelSpy).toHaveBeenCalledWith(orgId, mGrantee.id, mDevice.id, expect.any(Number), 'offboarded')
      expect(routeDispose).toHaveBeenCalledWith(orgId, mGrantee.id, mDevice.id)
      expect(routeCloseTab).toHaveBeenCalledWith(
        expect.objectContaining({ baseUrl: 'http://127.0.0.1:4999' }),
        { sessionId: `s_${mode}`, sessionKey: `k_${mode}` },
      )
      const row = await db.get<{ closed_at: string | null }>(
        `SELECT closed_at FROM device_grant_browser_sessions WHERE id = $1`,
        [mBsId],
      )
      expect(row?.closed_at).not.toBeNull()
    }
  })

  it('disconnects device with no active grants still closing all open browser sessions, and delete cancels owner live run', async () => {
    const orgId = `org_${newId()}`
    const owner = await seedOrgAndUser(db, orgId, 'owner2@example.com', 'owner')
    const devDisconnect = await seedOpenTerminalDevice(db, orgId, owner.id, 'disc-dev')
    const devDelete = await seedOpenTerminalDevice(db, orgId, owner.id, 'del-dev')

    const bsId = `bs_${newId()}`
    await db.run(
      `INSERT INTO device_grant_browser_sessions (id, org_id, device_id, user_id, session_id, session_key, created_at)
       VALUES ($1, $2, $3, $4, 'tab_owner', 'key_owner', $5)`,
      [bsId, orgId, devDisconnect.id, owner.id, nowIso()],
    )

    const runs = createRunRegistry()
    const cancelSpy = vi.spyOn(runs, 'cancelForUserOnDevice')
    const closeBrowserTab = vi.fn(async () => true)

    const app = Fastify()
    registerDeviceRoutes(app, db, {
      grantDeps: { runs, closeBrowserTab },
    })

    // POST /api/devices/:id/disconnect with 0 active grants
    const discRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${devDisconnect.id}/disconnect`,
      headers: { cookie: owner.cookie },
    })
    expect(discRes.statusCode).toBe(200)
    expect(closeBrowserTab).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'http://127.0.0.1:4999' }),
      { sessionId: 'tab_owner', sessionKey: 'key_owner' },
    )
    const bsAfter = await db.get<{ close_requested_at: string | null; closed_at: string | null }>(
      `SELECT close_requested_at, closed_at FROM device_grant_browser_sessions WHERE id = $1`,
      [bsId],
    )
    expect(bsAfter?.close_requested_at).not.toBeNull()
    expect(bsAfter?.closed_at).not.toBeNull()

    // DELETE /api/devices/:id with 0 active grants still cancels owner's run
    cancelSpy.mockClear()
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${devDelete.id}`,
      headers: { cookie: owner.cookie },
    })
    expect(delRes.statusCode).toBe(200)
    expect(cancelSpy).toHaveBeenCalledWith(
      orgId,
      owner.id,
      devDelete.id,
      expect.any(Number),
      'offboarded',
    )

    await app.close()
  })

  it('PATCH /api/devices/:id/grants/:grantId returns 409 Conflict when updated_at changed concurrently', async () => {
    const orgId = `org_${newId()}`
    const owner = await seedOrgAndUser(db, orgId, 'owner3@example.com', 'owner')
    const grantee = await seedOrgAndUser(db, orgId, 'grantee3@example.com', 'member')
    const device = await seedOpenTerminalDevice(db, orgId, owner.id, 'grant-dev')
    const grantId = `dgr_${newId()}`
    const future = new Date(Date.now() + 86_400_000).toISOString()
    const originalUpdatedAt = '2026-01-01T00:00:00.000Z'

    await db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'read', 'initial', $6, $7, $7)`,
      [grantId, orgId, device.id, grantee.id, owner.id, future, originalUpdatedAt],
    )

    // Intercept db.get to simulate a concurrent reason/expiry update landing right after the initial read.
    let bumped = false
    const origGet = db.get.bind(db)
    vi.spyOn(db, 'get').mockImplementation(async (...args: Parameters<Db['get']>) => {
      const result = await origGet(...args)
      if (
        !bumped &&
        typeof args[0] === 'string' &&
        args[0].includes('FROM device_grants') &&
        args[0].includes('updated_at')
      ) {
        bumped = true
        await db.run(
          `UPDATE device_grants SET reason = 'concurrent edit', updated_at = $1 WHERE id = $2`,
          ['2026-01-02T00:00:00.000Z', grantId],
        )
      }
      return result
    })

    const app = Fastify()
    registerDeviceGrantRoutes(app, db)

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${device.id}/grants/${grantId}`,
      headers: { cookie: owner.cookie },
      payload: { reason: 'stale update' },
    })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ error: string }>().error).toMatch(/concurrently/i)

    const row = await db.get<{ reason: string; updated_at: string }>(
      `SELECT reason, updated_at FROM device_grants WHERE id = $1`,
      [grantId],
    )
    expect(row?.reason).toBe('concurrent edit')
    expect(row?.updated_at).toBe('2026-01-02T00:00:00.000Z')

    await app.close()
  })
})
