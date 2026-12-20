import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { endDeviceGrant } from '../src/device-grants.js'
import { listNotifications, updateNotificationPreferences } from '../src/notifications.js'

const TEST_SECRET_KEY = 'b'.repeat(64)
const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'

interface SeededUser {
  id: string
  cookie: string
  csrf: string
}

async function seedUser(
  db: Db,
  orgId: string,
  email: string,
  name: string,
  role: 'owner' | 'admin' | 'member',
): Promise<SeededUser> {
  const id = `u_${newId()}`
  const now = nowIso()
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, email, name, hashPassword(TEST_PASSWORD), now],
  )
  await db.run(
    `INSERT INTO memberships (org_id, user_id, role)
     VALUES ($1, $2, $3)`,
    [orgId, id, role],
  )
  const token = await createSession(db, id, 'password')
  const csrf = randomBytes(32).toString('base64url')
  return {
    id,
    cookie: `wb_session=${token}; overseeker_csrf=${csrf}`,
    csrf,
  }
}

describe('device grant in-app notifications', () => {
  let db: Db
  let app: FastifyInstance
  let prevKey: string | undefined
  let orgId: string
  let otherOrgId: string
  let owner: SeededUser
  let requester: SeededUser
  let grantee: SeededUser
  let deviceId: string

  beforeEach(async () => {
    prevKey = process.env.INSTANCE_SECRET_KEY
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    db = await createDb(':memory:')
    app = await buildApp(db)

    orgId = `org_${newId()}`
    otherOrgId = `org_${newId()}`
    const now = nowIso()
    await db.run(
      `INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'Primary Org', $2, $3)`,
      [orgId, `primary-${newId().slice(0, 6)}`, now],
    )
    await db.run(
      `INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'Other Org', $2, $3)`,
      [otherOrgId, `other-${newId().slice(0, 6)}`, now],
    )

    owner = await seedUser(db, orgId, 'owner@example.com', 'Owner Alice', 'owner')
    requester = await seedUser(db, orgId, 'requester@example.com', 'Requester Bob', 'member')
    grantee = await seedUser(db, orgId, 'grantee@example.com', 'Grantee Carol', 'member')

    deviceId = `dev_${newId()}`
    await db.run(
      `INSERT INTO devices
         (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, requestable, created_at)
       VALUES ($1, $2, $3, 'Lab Workstation', 'open-terminal', 'connected', '[]', NULL, 1, $4)`,
      [deviceId, orgId, owner.id, now],
    )
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    if (prevKey === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevKey
  })

  it('notifies the device owner when a grant request is created', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grant-requests`,
      headers: { origin: ORIGIN, cookie: requester.cookie, 'x-csrf-token': requester.csrf },
      payload: {
        requestedLevel: 'read',
        reason: 'Investigating build failure',
        requestedDurationHours: 4,
      },
    })
    expect(res.statusCode).toBe(201)

    const ownerNotifs = await listNotifications(db, owner.id)
    expect(ownerNotifs.notifications).toHaveLength(1)
    expect(ownerNotifs.notifications[0]).toMatchObject({
      orgId,
      type: 'device_grant',
      title: 'Device access requested',
      deviceName: 'Lab Workstation',
    })
    expect(ownerNotifs.notifications[0].body).toContain('Requester Bob')
    expect(ownerNotifs.notifications[0].body).toContain('Lab Workstation')

    const requesterNotifs = await listNotifications(db, requester.id)
    expect(requesterNotifs.notifications).toHaveLength(0)
  })

  it('notifies the requester when a grant request is approved', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grant-requests`,
      headers: { origin: ORIGIN, cookie: requester.cookie, 'x-csrf-token': requester.csrf },
      payload: { requestedLevel: 'read', reason: 'Read logs', requestedDurationHours: 2 },
    })
    expect(createRes.statusCode).toBe(201)
    const requestId = (createRes.json() as { id: string }).id

    const resolveRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grant-requests/${requestId}/resolve`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
      payload: { decision: 'approve' },
    })
    expect(resolveRes.statusCode).toBe(200)

    const requesterNotifs = await listNotifications(db, requester.id)
    expect(requesterNotifs.notifications).toHaveLength(1)
    expect(requesterNotifs.notifications[0]).toMatchObject({
      orgId,
      type: 'device_grant',
      title: 'Device access approved',
      deviceName: 'Lab Workstation',
    })
    expect(requesterNotifs.notifications[0].body).toContain('Lab Workstation')
  })

  it('notifies the requester when a grant request is denied', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grant-requests`,
      headers: { origin: ORIGIN, cookie: requester.cookie, 'x-csrf-token': requester.csrf },
      payload: { requestedLevel: 'read', reason: 'Peek', requestedDurationHours: 1 },
    })
    expect(createRes.statusCode).toBe(201)
    const requestId = (createRes.json() as { id: string }).id

    const resolveRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grant-requests/${requestId}/resolve`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
      payload: { decision: 'deny' },
    })
    expect(resolveRes.statusCode).toBe(200)

    const requesterNotifs = await listNotifications(db, requester.id)
    expect(requesterNotifs.notifications).toHaveLength(1)
    expect(requesterNotifs.notifications[0]).toMatchObject({
      orgId,
      type: 'device_grant',
      title: 'Device access denied',
      deviceName: 'Lab Workstation',
    })
    expect(requesterNotifs.notifications[0].body).toContain('Lab Workstation')
  })

  it('notifies the grantee when a grant is created directly, even when run preferences are muted', async () => {
    await updateNotificationPreferences(db, grantee.id, {
      runFinished: false,
      runFailed: false,
      approvalNeeded: false,
    })

    const expiresAt = new Date(Date.now() + 6 * 3_600_000).toISOString()
    const res = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grants`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
      payload: {
        granteeUserId: grantee.id,
        level: 'read',
        reason: 'Pairing session',
        expiresAt,
      },
    })
    expect(res.statusCode).toBe(201)

    const granteeNotifs = await listNotifications(db, grantee.id)
    expect(granteeNotifs.notifications).toHaveLength(1)
    expect(granteeNotifs.notifications[0]).toMatchObject({
      orgId,
      type: 'device_grant',
      title: 'Device access granted',
      deviceName: 'Lab Workstation',
    })
    expect(granteeNotifs.notifications[0].body).toContain('read')
    expect(granteeNotifs.notifications[0].body).toContain('Lab Workstation')

    const ownerNotifs = await listNotifications(db, owner.id)
    expect(ownerNotifs.notifications).toHaveLength(0)
  })

  it('notifies the grantee when a grant is revoked or expires', async () => {
    const expiresAt = new Date(Date.now() + 6 * 3_600_000).toISOString()
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grants`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
      payload: {
        granteeUserId: grantee.id,
        level: 'read',
        reason: 'Debug',
        expiresAt,
      },
    })
    expect(createRes.statusCode).toBe(201)
    const grantId = (createRes.json() as { id: string }).id

    // Revoke via route
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${deviceId}/grants/${grantId}`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
    })
    expect(revokeRes.statusCode).toBe(200)

    const afterRevoke = await listNotifications(db, grantee.id)
    expect(afterRevoke.notifications.some((n) => n.title === 'Device access revoked' && n.orgId === orgId)).toBe(true)

    // Create another grant and expire it via endDeviceGrant
    const createRes2 = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grants`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
      payload: {
        granteeUserId: requester.id,
        level: 'read',
        reason: 'Short window',
        expiresAt,
      },
    })
    expect(createRes2.statusCode).toBe(201)
    const grantId2 = (createRes2.json() as { id: string }).id

    const ended = await endDeviceGrant(
      db,
      {},
      { grantId: grantId2, orgId, reason: 'expired' },
    )
    expect(ended).not.toBeNull()

    const afterExpire = await listNotifications(db, requester.id)
    const expiredNotif = afterExpire.notifications.find((n) => n.title === 'Device access expired')
    expect(expiredNotif).toMatchObject({
      orgId,
      type: 'device_grant',
      deviceName: 'Lab Workstation',
    })
    expect(expiredNotif?.body).toContain('expired')
  })

  it('notifies active grantees when a shared device is deleted', async () => {
    const expiresAt = new Date(Date.now() + 6 * 3_600_000).toISOString()
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grants`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
      payload: {
        granteeUserId: grantee.id,
        level: 'read',
        reason: 'Inspect logs',
        expiresAt,
      },
    })
    expect(createRes.statusCode).toBe(201)

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${deviceId}`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
    })
    expect(delRes.statusCode).toBe(200)

    const granteeNotifs = await listNotifications(db, grantee.id)
    const ended = granteeNotifs.notifications.find((n) => n.title === 'Device access ended')
    expect(ended).toMatchObject({
      orgId,
      type: 'device_grant',
      title: 'Device access ended',
      deviceName: 'Lab Workstation',
    })
    expect(ended?.body).toContain('Lab Workstation')
    expect(ended?.body).toContain('deleted')

    const ownerNotifs = await listNotifications(db, owner.id)
    expect(ownerNotifs.notifications).toHaveLength(0)
  })

  it('notifies active grantees once when a shared device is disconnected', async () => {
    const expiresAt = new Date(Date.now() + 6 * 3_600_000).toISOString()
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grants`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
      payload: {
        granteeUserId: grantee.id,
        level: 'read',
        reason: 'Inspect build',
        expiresAt,
      },
    })
    expect(createRes.statusCode).toBe(201)

    const discRes1 = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/disconnect`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
    })
    expect(discRes1.statusCode).toBe(200)

    // Second disconnect is idempotent and must not emit a duplicate notification.
    const discRes2 = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/disconnect`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
    })
    expect(discRes2.statusCode).toBe(200)

    const granteeNotifs = await listNotifications(db, grantee.id)
    const endedNotifs = granteeNotifs.notifications.filter((n) => n.title === 'Device access ended')
    expect(endedNotifs).toHaveLength(1)
    expect(endedNotifs[0]).toMatchObject({
      orgId,
      type: 'device_grant',
      deviceName: 'Lab Workstation',
    })
    expect(endedNotifs[0].body).toContain('disconnected')
  })

  it('notifies the grantee when a full grant is downgraded to read-only', async () => {
    const expiresAt = new Date(Date.now() + 6 * 3_600_000).toISOString()
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/grants`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
      payload: {
        granteeUserId: grantee.id,
        level: 'full',
        reason: 'Deploy hotfix',
        expiresAt,
        password: TEST_PASSWORD,
      },
    })
    expect(createRes.statusCode).toBe(201)
    const grantId = (createRes.json() as { id: string }).id

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${deviceId}/grants/${grantId}`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
      payload: {
        level: 'read',
        reason: 'Deployment finished',
      },
    })
    expect(patchRes.statusCode).toBe(200)

    const granteeNotifs = await listNotifications(db, grantee.id)
    const downgraded = granteeNotifs.notifications.find((n) => n.title === 'Device access downgraded')
    expect(downgraded).toMatchObject({
      orgId,
      type: 'device_grant',
      deviceName: 'Lab Workstation',
    })
    expect(downgraded?.body).toContain('Lab Workstation')
    expect(downgraded?.body).toContain('read-only')
  })

  it('notifies active grantees when a device owner is offboarded from the org', async () => {
    const memberDeviceId = `dev_${newId()}`
    await db.run(
      `INSERT INTO devices
         (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, requestable, created_at)
       VALUES ($1, $2, $3, 'Bob Laptop', 'open-terminal', 'connected', '[]', NULL, 0, $4)`,
      [memberDeviceId, orgId, requester.id, nowIso()],
    )

    const expiresAt = new Date(Date.now() + 6 * 3_600_000).toISOString()
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${memberDeviceId}/grants`,
      headers: { origin: ORIGIN, cookie: requester.cookie, 'x-csrf-token': requester.csrf },
      payload: {
        granteeUserId: grantee.id,
        level: 'read',
        reason: 'Handover check',
        expiresAt,
      },
    })
    expect(createRes.statusCode).toBe(201)

    const removeRes = await app.inject({
      method: 'DELETE',
      url: `/api/members/${requester.id}`,
      headers: { origin: ORIGIN, cookie: owner.cookie, 'x-csrf-token': owner.csrf },
    })
    expect(removeRes.statusCode).toBe(200)

    const granteeNotifs = await listNotifications(db, grantee.id)
    const ended = granteeNotifs.notifications.find((n) => n.title === 'Device access ended')
    expect(ended).toMatchObject({
      orgId,
      type: 'device_grant',
      title: 'Device access ended',
    })
    expect(ended?.body).toContain('removed')

    const departedOwnerNotifs = await listNotifications(db, requester.id)
    expect(departedOwnerNotifs.notifications.some((n) => n.title === 'Device access ended')).toBe(
      false,
    )
  })
})
