/**
 * Device-registration policy: an org
 * admin picks which roles may add devices. The gate covers ONLY
 * `POST /api/devices` and `POST /api/devices/pairing-codes`.
 *
 * Pinned behaviour:
 * - The default (no setting saved — the migration state) allows every
 *   role, preserving the pre-setting behaviour exactly.
 * - A member excluded by the policy gets 403 on create and on
 *   pairing-code mint, with the plain-language message; admins and
 *   owners are unaffected; re-including the role restores access.
 * - The setting itself is manager-gated: members can neither read nor
 *   change it (403, the org-settings convention), and a role list
 *   without `owner` is refused (400) so an org cannot lock its owners
 *   out. Changes are audited as `org.device_registration_update`.
 * - A pairing code minted while its minter was allowed stays claimable
 *   after the minter's role is excluded, and the claimed device is the
 *   minter's and fully usable.
 * - Devices registered before an exclusion remain fully usable by
 *   their owner under any policy.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { type Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import {
  canRoleRegisterDevices,
  loadDeviceRegistrationSettings,
  saveDeviceRegistrationSettings,
} from '../src/org-device-settings.js'

interface Actor {
  cookie: string
  userId: string
  orgId: string
}

let db: Db
let app: FastifyInstance

beforeEach(async () => {
  process.env[INSTANCE_SECRET_KEY_ENV] = '42'.repeat(32)
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
  resetRateLimits()
  db = await createTestDb()
  app = buildApp(db)
  await app.ready()
})

afterEach(async () => {
  await app.close()
  await db.close()
})

function sessionCookie(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  if (typeof first !== 'string') throw new Error('expected a session cookie')
  const pair = first.split(';', 1)[0]
  if (!pair) throw new Error('expected a session cookie')
  return pair
}

async function createOrg(email: string, name: string): Promise<Actor> {
  const register = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'correct horse battery', name },
  })
  expect(register.statusCode).toBe(200)
  const body = register.json() as { org: { id: string }; user: { id: string } }
  return { cookie: sessionCookie(register.headers), userId: body.user.id, orgId: body.org.id }
}

async function login(email: string, password: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password },
  })
  expect(res.statusCode).toBe(200)
  return sessionCookie(res.headers)
}

/** Add `email` to the owner's org with `role`; returns the new user's actor. */
async function joinOrg(
  owner: Actor,
  orgId: string,
  email: string,
  name: string,
  role: 'admin' | 'member',
): Promise<Actor> {
  const password = 'correct horse battery'
  const add = await app.inject({
    method: 'POST',
    url: '/api/members',
    headers: { cookie: owner.cookie },
    payload: { email, name, password, role },
  })
  expect(add.statusCode).toBe(200)
  const body = add.json() as { userId: string }
  const cookie = await login(email, password)
  return { cookie, userId: body.userId, orgId }
}

async function createLocalDevice(actor: Actor, name: string) {
  return app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: actor.cookie },
    payload: { name, kind: 'local' },
  })
}

async function mintPairingCode(actor: Actor) {
  return app.inject({
    method: 'POST',
    url: '/api/devices/pairing-codes',
    headers: { cookie: actor.cookie },
    payload: {},
  })
}

async function getPolicy(actor: Actor) {
  return app.inject({
    method: 'GET',
    url: '/api/org/device-registration',
    headers: { cookie: actor.cookie },
  })
}

async function putPolicy(actor: Actor, roles: string[]) {
  return app.inject({
    method: 'PUT',
    url: '/api/org/device-registration',
    headers: { cookie: actor.cookie },
    payload: { roles },
  })
}

describe('device-registration policy', () => {
  it('defaults to all roles: members can create devices and mint codes, and the setting reads back as the default', async () => {
    const alice = await createOrg('devreg-alice@example.com', 'Alice')
    const bob = await joinOrg(alice, alice.orgId, 'devreg-bob@example.com', 'Bob', 'member')

    // The stored default (nothing saved) is all roles, no timestamp.
    const stored = await loadDeviceRegistrationSettings(db, alice.orgId)
    expect(stored.roles).toEqual(['owner', 'admin', 'member'])
    expect(stored.updatedAt).toBeNull()
    expect(await canRoleRegisterDevices(db, alice.orgId, 'member')).toBe(true)

    const policy = await getPolicy(alice)
    expect(policy.statusCode).toBe(200)
    expect(policy.json().settings.roles).toEqual(['owner', 'admin', 'member'])
    expect(policy.json().settings.updatedAt).toBeNull()

    // Pre-setting behaviour preserved: a plain member registers freely.
    expect((await createLocalDevice(bob, 'bob-laptop')).statusCode).toBe(200)
    const mint = await mintPairingCode(bob)
    expect(mint.statusCode).toBe(200)
    expect(typeof mint.json().code).toBe('string')
  })

  it('is manager-gated and validated: members get 403, owner-less lists get 400, changes are audited', async () => {
    const alice = await createOrg('devreg2-alice@example.com', 'Alice')
    const bob = await joinOrg(alice, alice.orgId, 'devreg2-bob@example.com', 'Bob', 'member')
    const carol = await joinOrg(alice, alice.orgId, 'devreg2-carol@example.com', 'Carol', 'admin')

    expect((await getPolicy(bob)).statusCode).toBe(403)
    expect((await putPolicy(bob, ['owner', 'admin', 'member'])).statusCode).toBe(403)

    // Validation: owner can never be dropped; junk roles are refused.
    expect((await putPolicy(alice, ['admin', 'member'])).statusCode).toBe(400)
    expect((await putPolicy(alice, [])).statusCode).toBe(400)
    expect((await putPolicy(alice, ['owner', 'superuser'])).statusCode).toBe(400)
    await expect(saveDeviceRegistrationSettings(db, alice.orgId, ['admin'])).rejects.toThrow(/owner/)

    // An admin can change it; the change is audited as its own action.
    const saved = await putPolicy(carol, ['owner', 'admin'])
    expect(saved.statusCode).toBe(200)
    expect(saved.json().settings.roles).toEqual(['owner', 'admin'])
    expect(saved.json().settings.updatedAt).toBeTruthy()

    const audit = await db.get<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM audit_events
        WHERE action = 'org.device_registration_update' AND actor_user_id = $1`,
      [carol.userId],
    )
    expect(audit?.n).toBe(1)
  })

  it('enforces the policy on create + mint only: excluded members get 403, their existing devices keep working', async () => {
    const alice = await createOrg('devreg3-alice@example.com', 'Alice')
    const bob = await joinOrg(alice, alice.orgId, 'devreg3-bob@example.com', 'Bob', 'member')
    const carol = await joinOrg(alice, alice.orgId, 'devreg3-carol@example.com', 'Carol', 'admin')

    // Bob registers a device while members are allowed.
    const created = await createLocalDevice(bob, 'bob-workstation')
    expect(created.statusCode).toBe(200)
    const bobDeviceId = (created.json() as { id: string }).id

    // Exclude members.
    expect((await putPolicy(alice, ['owner', 'admin'])).statusCode).toBe(200)

    const deniedCreate = await createLocalDevice(bob, 'bob-second')
    expect(deniedCreate.statusCode).toBe(403)
    expect(deniedCreate.json().error).toContain('add devices')
    expect((await mintPairingCode(bob)).statusCode).toBe(403)

    // Admins and owners are unaffected.
    expect((await createLocalDevice(carol, 'carol-laptop')).statusCode).toBe(200)
    expect((await createLocalDevice(alice, 'alice-laptop')).statusCode).toBe(200)

    // Bob's existing device is fully usable under the exclusion: listed,
    // renamable, and it can host a new conversation.
    const list = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: bob.cookie },
    })
    expect(list.statusCode).toBe(200)
    expect(JSON.stringify(list.json())).toContain(bobDeviceId)

    const rename = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${bobDeviceId}`,
      headers: { cookie: bob.cookie },
      payload: { name: 'bob-workstation-renamed' },
    })
    expect(rename.statusCode).toBe(200)

    const conversation = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: bob.cookie },
      payload: { deviceId: bobDeviceId, harness: 'opencode' },
    })
    expect(conversation.statusCode).toBe(200)

    // Re-including members restores registration.
    expect((await putPolicy(alice, ['owner', 'admin', 'member'])).statusCode).toBe(200)
    expect((await createLocalDevice(bob, 'bob-third')).statusCode).toBe(200)
  })

  it('a code minted while allowed stays claimable after the minter is excluded, and the claimed device is theirs', async () => {
    const alice = await createOrg('devreg4-alice@example.com', 'Alice')
    const bob = await joinOrg(alice, alice.orgId, 'devreg4-bob@example.com', 'Bob', 'member')

    const mint = await mintPairingCode(bob)
    expect(mint.statusCode).toBe(200)
    const code = (mint.json() as { code: string }).code

    // Members are excluded AFTER the mint.
    expect((await putPolicy(alice, ['owner', 'admin'])).statusCode).toBe(200)
    expect((await mintPairingCode(bob)).statusCode).toBe(403)

    // The public claim path is not gated: the code still claims.
    const claim = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: {
        code,
        name: 'bob-node',
        baseUrl: 'http://127.0.0.1:18080',
        token: 'node-token-for-claim-test',
      },
    })
    expect(claim.statusCode).toBe(200)
    const deviceId = (claim.json() as { deviceId: string }).deviceId
    expect(deviceId).toBeTruthy()

    // The claimed device belongs to Bob and is usable by him.
    const list = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: bob.cookie },
    })
    expect(JSON.stringify(list.json())).toContain(deviceId)
  })
})
