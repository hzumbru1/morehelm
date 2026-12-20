/**
 * Identity/offboarding cluster (#40, #55, #56), driven through the real
 * `buildApp` wiring so the shared offboarding hook has to reach the actual
 * run registry chat registers into and the actual ephemeral sessions:
 *
 *   - #40: a SCIM token cannot deprovision an owner of a two-owner org or
 *     an instance admin, by DELETE, PATCH or PUT, and a refused attempt
 *     does not kill that person's live run on its way out.
 *   - #55: removing an admin kills the invite links and SCIM tokens they
 *     created, and demotion stops both too — a token is delegated manager
 *     authority, so it doesn't outlive the manager seat.
 *   - #56: manual removal and SCIM deprovisioning both cancel in-flight
 *     runs, wipe ephemeral transcripts (still gone after rejoining),
 *     disconnect devices and delete sealed device credentials, without
 *     touching a colleague or the same person's other org. A run still in
 *     pre-registration setup when the removal commits never starts.
 */
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'
import { serializeOpenTerminalConfig } from '../src/device/open-terminal.js'
import { createScimToken } from '../src/scim.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

const PASSWORD = 'password12345'

interface TestUser {
  id: string
  email: string
  orgId: string
  cookie: string
}

let db: Db
let app: FastifyInstance

beforeEach(async () => {
  resetRateLimits()
  db = await createTestDb()
  app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
  await app.ready()
})

afterEach(async () => {
  await app.close()
  await db.close()
})

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function login(email: string): Promise<string> {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  return sessionCookie(res)
}

/** Register a user; with `orgId`/`role`, move their only membership there and sign in again. */
async function makeUser(
  email: string,
  name: string,
  placement?: { orgId: string; role: string },
): Promise<TestUser> {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: PASSWORD, name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  const user: TestUser = { id: body.user.id, email, orgId: body.org.id, cookie: sessionCookie(res) }
  if (placement) {
    await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      placement.orgId,
      user.id,
      placement.role,
    ])
    user.orgId = placement.orgId
    user.cookie = await login(email)
  }
  return user
}

async function mintScimToken(caller: TestUser, name = 'IdP'): Promise<{ authorization: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/org/scim/tokens',
    headers: { cookie: caller.cookie },
    payload: { name, password: PASSWORD },
  })
  expect(res.statusCode).toBe(201)
  return { authorization: `Bearer ${(res.json() as { bearerToken: string }).bearerToken}` }
}

async function addLocalDevice(user: TestUser, name = 'laptop'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name, kind: 'local' },
  })
  expect(res.statusCode).toBe(200)
  return (res.json() as { id: string }).id
}

/** Start a mock chat run and leave it parked on its permission request. */
async function startParkedRun(user: TestUser, deviceId: string, text: string): Promise<string> {
  const conv = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness: 'mock' },
  })
  expect(conv.statusCode).toBe(200)
  const conversationId = (conv.json() as { id: string }).id
  const prompt = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text },
  })
  expect(prompt.statusCode).toBe(202)
  return conversationId
}

async function finishedOutcome(conversationId: string): Promise<string | undefined> {
  const row = await db.get<{ outcome: string }>(
    'SELECT outcome FROM finished_runs WHERE conversation_id = $1',
    [conversationId],
  )
  return row?.outcome
}

async function auditMetadata(action: string, targetId: string): Promise<Record<string, unknown>> {
  const row = await db.get<{ metadata_json: string }>(
    'SELECT metadata_json FROM audit_events WHERE action = $1 AND target_id = $2 ORDER BY created_at DESC LIMIT 1',
    [action, targetId],
  )
  expect(row).toBeTruthy()
  return JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>
}

describe('SCIM deprovisioning protections (#40)', () => {
  it('refuses owners and instance admins in a two-owner org, without touching their work', async () => {
    const alice = await makeUser('alice@off.test', 'Alice') // first user: instance admin + owner
    const bob = await makeUser('bob@off.test', 'Bob', { orgId: alice.orgId, role: 'owner' })
    const carol = await makeUser('carol@off.test', 'Carol', { orgId: alice.orgId, role: 'member' })
    const dave = await makeUser('dave@off.test', 'Dave', { orgId: alice.orgId, role: 'member' })
    // Carol is an instance admin holding only a plain member seat here —
    // the seat SCIM used to be able to remove with everything attached.
    await db.run('INSERT INTO instance_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [
      carol.id,
    ])
    const scim = await mintScimToken(alice)

    // Bob has a run in flight and Carol has org-scoped data worth losing.
    const bobRun = await startParkedRun(bob, await addLocalDevice(bob), 'owner work in flight')
    await db.run(
      'INSERT INTO user_memories (id, org_id, user_id, content, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
      [newId(), alice.orgId, carol.id, 'instance admin memory', nowIso()],
    )

    const patchInactive = (id: string) =>
      app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${id}`,
        headers: { ...scim, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'Replace', path: 'active', value: false }],
        }),
      })
    const putInactive = (user: TestUser) =>
      app.inject({
        method: 'PUT',
        url: `/api/scim/v2/Users/${user.id}`,
        headers: { ...scim, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ userName: user.email, displayName: 'X', active: false }),
      })

    // Bob is one of two owners, so the old sole-owner check waved this through.
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/scim/v2/Users/${bob.id}`, headers: scim }))
        .statusCode,
    ).toBe(409)
    expect((await patchInactive(bob.id)).statusCode).toBe(409)
    expect((await putInactive(bob)).statusCode).toBe(409)

    expect(
      (await app.inject({ method: 'DELETE', url: `/api/scim/v2/Users/${carol.id}`, headers: scim }))
        .statusCode,
    ).toBe(403)
    expect((await patchInactive(carol.id)).statusCode).toBe(403)
    expect((await putInactive(carol)).statusCode).toBe(403)

    // Nothing was cleaned up, and the refused attempts did not cancel Bob's
    // run: it is still parked on its permission, which he can still answer.
    const memberships = await db.all<{ user_id: string; role: string }>(
      'SELECT user_id, role FROM memberships WHERE org_id = $1 ORDER BY user_id',
      [alice.orgId],
    )
    expect(memberships).toHaveLength(4)
    expect(memberships.find((m) => m.user_id === bob.id)?.role).toBe('owner')
    expect(
      await db.all('SELECT id FROM user_memories WHERE user_id = $1', [carol.id]),
    ).toHaveLength(1)
    expect(await finishedOutcome(bobRun)).toBeUndefined()
    const approve = await app.inject({
      method: 'POST',
      url: `/api/conversations/${bobRun}/permissions/${MOCK_PERMISSION_ID}`,
      headers: { cookie: bob.cookie },
      payload: { optionId: 'allow' },
    })
    expect(approve.statusCode).toBe(200)

    // Control: a plain member still deprovisions normally.
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/scim/v2/Users/${dave.id}`,
      headers: scim,
    })
    expect(removed.statusCode).toBe(204)
    expect(
      await db.get('SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = $2', [
        alice.orgId,
        dave.id,
      ]),
    ).toBeUndefined()
  })
})

describe('delegated authority on removal (#55)', () => {
  it('kills a removed admin\'s invite and SCIM token; demotion stops both as well', async () => {
    const alice = await makeUser('alice@inv.test', 'Alice')
    const admin = await makeUser('admin@inv.test', 'Admin', { orgId: alice.orgId, role: 'admin' })
    const staying = await makeUser('staying@inv.test', 'Staying', {
      orgId: alice.orgId,
      role: 'admin',
    })

    async function inviteFrom(caller: TestUser, email: string): Promise<string> {
      const res = await app.inject({
        method: 'POST',
        url: '/api/members/invites',
        headers: { cookie: caller.cookie },
        payload: { email, name: 'Invitee', role: 'admin' },
      })
      expect(res.statusCode).toBe(200)
      const url = (res.json() as { inviteUrl: string }).inviteUrl
      const parsed = new URL(url, 'http://localhost')
      return new URLSearchParams(parsed.hash.replace(/^#/, '')).get('invite') ?? ''
    }
    const accept = (token: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/invites/accept',
        payload: { token, password: PASSWORD },
      })

    // The admin, expecting to be deprovisioned, mints themselves a way back
    // in and a token that can provision people.
    const backDoor = await inviteFrom(admin, 'admin-alt@inv.test')
    const adminScim = await mintScimToken(admin, 'Departing admin IdP')
    const stayingInvite = await inviteFrom(staying, 'welcome@inv.test')
    const stayingScim = await mintScimToken(staying, 'Staying IdP')

    const removal = await app.inject({
      method: 'DELETE',
      url: `/api/members/${admin.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(removal.statusCode).toBe(200)

    // The invite is dead and no account appeared; the token is revoked and
    // the IdP gets a 401 until a remaining admin replaces it.
    expect((await accept(backDoor)).statusCode).toBe(400)
    expect(await db.get('SELECT id FROM users WHERE email = $1', ['admin-alt@inv.test'])).toBeUndefined()
    expect(
      (await app.inject({ method: 'GET', url: '/api/scim/v2/Users', headers: adminScim }))
        .statusCode,
    ).toBe(401)
    const revoked = await db.get<{ revoked_at: string | null }>(
      'SELECT revoked_at FROM scim_tokens WHERE created_by = $1',
      [admin.id],
    )
    expect(revoked?.revoked_at).toBeTruthy()
    expect(await auditMetadata('member.remove', admin.id)).toMatchObject({
      invitesRevoked: 1,
      scimTokensRevoked: 1,
    })

    // A token that slipped in concurrently with the removal (seeded here the
    // way that race would leave it) still cannot authenticate, because its
    // creator is no longer in the org.
    const raced = await createScimToken(db, {
      orgId: alice.orgId,
      name: 'Raced',
      createdBy: admin.id,
    })
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/scim/v2/Users',
          headers: { authorization: `Bearer ${raced.bearerToken}` },
        })
      ).statusCode,
    ).toBe(401)

    // The staying admin's authority is untouched by someone else's removal.
    expect(
      (await app.inject({ method: 'GET', url: '/api/scim/v2/Users', headers: stayingScim }))
        .statusCode,
    ).toBe(200)

    // Demotion stops the token as well as the invite. The creator saw the
    // token's plaintext once, so leaving it working would let a demoted
    // admin deprovision people and re-add themselves to an admin-mapped
    // group. Provisioning pauses until a remaining manager mints a
    // replacement, which is the documented cost.
    const demote = await app.inject({
      method: 'PATCH',
      url: `/api/members/${staying.id}`,
      headers: { cookie: alice.cookie },
      payload: { role: 'member' },
    })
    expect(demote.statusCode).toBe(200)
    expect((await accept(stayingInvite)).statusCode).toBe(400)
    // The dead row does not linger in Settings looking pending.
    expect(
      await db.all('SELECT id FROM org_invites WHERE org_id = $1', [alice.orgId]),
    ).toHaveLength(0)
    expect(
      (await app.inject({ method: 'GET', url: '/api/scim/v2/Users', headers: stayingScim }))
        .statusCode,
    ).toBe(401)
    // Not revoked, just unauthorised while its creator isn't a manager:
    // restoring the seat restores the integration without a new token.
    expect(
      (await db.get<{ revoked_at: string | null }>(
        'SELECT revoked_at FROM scim_tokens WHERE created_by = $1',
        [staying.id],
      ))?.revoked_at,
    ).toBeNull()
  })
})

describe('live work and devices on removal (#56)', () => {
  it('cancels runs, wipes ephemeral chats, and severs devices with their sealed credentials', async () => {
    const alice = await makeUser('alice@live.test', 'Alice')
    const member = await makeUser('member@live.test', 'Member', {
      orgId: alice.orgId,
      role: 'member',
    })
    const colleague = await makeUser('colleague@live.test', 'Colleague', {
      orgId: alice.orgId,
      role: 'member',
    })
    // The member also belongs to another org, with a configured device there.
    const otherOrgId = newId()
    await db.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
      otherOrgId,
      'Other',
      `other-${otherOrgId.slice(0, 8)}`,
      nowIso(),
    ])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      otherOrgId,
      member.id,
      'member',
    ])

    const memberDevice = await addLocalDevice(member)
    const memberRun = await startParkedRun(member, memberDevice, 'spend tokens after I leave')
    const colleagueRun = await startParkedRun(
      colleague,
      await addLocalDevice(colleague),
      'colleague work',
    )

    // An ephemeral chat with a transcript and a run parked on its permission.
    const eph = await app.inject({
      method: 'POST',
      url: '/api/ephemeral/conversations',
      headers: { cookie: member.cookie },
      payload: { deviceId: memberDevice, harness: 'mock', title: 'Sensitive' },
    })
    expect(eph.statusCode).toBe(200)
    const ephemeralId = (eph.json() as { id: string }).id
    const ephPrompt = await app.inject({
      method: 'POST',
      url: `/api/ephemeral/conversations/${ephemeralId}/prompt`,
      headers: { cookie: member.cookie },
      payload: { text: 'sensitive transcript' },
    })
    expect(ephPrompt.statusCode).toBe(202)

    // A remote device carrying a sealed Open Terminal token, a sealed
    // local-provider key, and a delivered-credential tracking row.
    const now = nowIso()
    const remoteId = newId()
    const sealedConfig = serializeOpenTerminalConfig({
      baseUrl: 'http://127.0.0.1:18080',
      token: 'open-terminal-secret',
    })
    expect(sealedConfig).not.toContain('open-terminal-secret')
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'remote', 'open-terminal', 'online', '[]', $4, $5)`,
      [remoteId, alice.orgId, member.id, sealedConfig, now],
    )
    await db.run(
      `INSERT INTO device_local_providers (org_id, device_id, provider, kind, base_url, api_key_ciphertext, created_at, updated_at)
       VALUES ($1, $2, 'ollama', 'ollama', 'http://127.0.0.1:11434', 'sealed-key', $3, $3)`,
      [alice.orgId, remoteId, now],
    )
    await db.run(
      `INSERT INTO device_provider_credentials (org_id, device_id, provider, env_var, secret_sha256, delivered_at, updated_at)
       VALUES ($1, $2, 'anthropic', 'ANTHROPIC_API_KEY', 'abc123', $3, $3)`,
      [alice.orgId, remoteId, now],
    )
    const otherDeviceId = newId()
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'other remote', 'open-terminal', 'online', '[]', $4, $5)`,
      [otherDeviceId, otherOrgId, member.id, sealedConfig, now],
    )

    const removal = await app.inject({
      method: 'DELETE',
      url: `/api/members/${member.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(removal.statusCode).toBe(200)

    // The member's run was cancelled and recorded; the colleague's is still
    // parked on its permission and can be answered.
    expect(await finishedOutcome(memberRun)).toBe('cancelled')
    expect(await finishedOutcome(colleagueRun)).toBeUndefined()
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/conversations/${colleagueRun}/permissions/${MOCK_PERMISSION_ID}`,
          headers: { cookie: colleague.cookie },
          payload: { optionId: 'allow' },
        })
      ).statusCode,
    ).toBe(200)

    // Both of the member's devices in this org are severed with no stored
    // connection config, and the sealed local-provider key is gone. The
    // delivery tracking row stays on purpose: it holds only a hash, and it
    // is how a reconfigured device would undeliver its own copy.
    const devices = await db.all<{
      id: string
      disconnected_at: string | null
      config_json: string | null
    }>('SELECT id, disconnected_at, config_json FROM devices WHERE org_id = $1 AND owner_user_id = $2', [
      alice.orgId,
      member.id,
    ])
    expect(devices).toHaveLength(2)
    for (const device of devices) {
      expect(device.disconnected_at).toBeTruthy()
      expect(device.config_json).toBeNull()
    }
    expect(
      (
        await db.get<{ api_key_ciphertext: string | null }>(
          'SELECT api_key_ciphertext FROM device_local_providers WHERE device_id = $1',
          [remoteId],
        )
      )?.api_key_ciphertext,
    ).toBeNull()
    expect(
      await db.all('SELECT device_id FROM device_provider_credentials WHERE device_id = $1', [
        remoteId,
      ]),
    ).toHaveLength(1)

    // The other org is exactly as it was.
    const other = await db.get<{ disconnected_at: string | null; config_json: string | null }>(
      'SELECT disconnected_at, config_json FROM devices WHERE id = $1',
      [otherDeviceId],
    )
    expect(other?.disconnected_at).toBeNull()
    expect(other?.config_json).toBe(sealedConfig)

    expect(await auditMetadata('member.remove', member.id)).toMatchObject({
      runsCancelled: 1,
      ephemeralSessionsDisposed: 1,
      devicesDisconnected: 2,
      localProviderKeysCleared: 1,
    })

    // Rejoining does not resurrect the transcript: the ephemeral session was
    // wiped, not merely made unreachable while they were out.
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      alice.orgId,
      member.id,
      'member',
    ])
    const rejoined = await login(member.email)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/ephemeral/conversations/${ephemeralId}/messages`,
          headers: { cookie: rejoined },
        })
      ).statusCode,
    ).toBe(404)
  })

  it('SCIM deprovisioning cancels live work through the same hook', async () => {
    const alice = await makeUser('alice@scimlive.test', 'Alice')
    const member = await makeUser('member@scimlive.test', 'Member', {
      orgId: alice.orgId,
      role: 'member',
    })
    const scim = await mintScimToken(alice)
    const device = await addLocalDevice(member)
    const run = await startParkedRun(member, device, 'idp is about to remove me')
    const eph = await app.inject({
      method: 'POST',
      url: '/api/ephemeral/conversations',
      headers: { cookie: member.cookie },
      payload: { deviceId: device, harness: 'mock' },
    })
    const ephemeralId = (eph.json() as { id: string }).id
    await app.inject({
      method: 'POST',
      url: `/api/ephemeral/conversations/${ephemeralId}/prompt`,
      headers: { cookie: member.cookie },
      payload: { text: 'temporary secrets' },
    })

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/scim/v2/Users/${member.id}`,
      headers: scim,
    })
    expect(removed.statusCode).toBe(204)
    expect(await finishedOutcome(run)).toBe('cancelled')
    expect(await auditMetadata('scim.user.deprovision', member.id)).toMatchObject({
      runsCancelled: 1,
      ephemeralSessionsDisposed: 1,
      devicesDisconnected: 1,
    })
  })

  it('a run still in setup when the removal commits never starts a harness', async () => {
    const alice = await makeUser('alice@race.test', 'Alice')
    const member = await makeUser('member@race.test', 'Member', {
      orgId: alice.orgId,
      role: 'member',
    })
    const device = await addLocalDevice(member)
    const conv = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: member.cookie },
      payload: { deviceId: device, harness: 'mock' },
    })
    const conversationId = (conv.json() as { id: string }).id

    // Park the prompt inside run setup, after its membership check has
    // already read "still a member" and before it can write or register
    // anything. That is the window a registry-only cancellation misses.
    const originalGet = db.get.bind(db)
    let release!: () => void
    let parked!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const isParked = new Promise<void>((resolve) => {
      parked = resolve
    })
    let armed = true
    db.get = async <T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> => {
      const row = await originalGet<T>(sql, params)
      if (
        armed &&
        sql === 'SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = $2' &&
        params[1] === member.id
      ) {
        armed = false
        parked()
        await gate
      }
      return row
    }

    try {
      const promptPromise = app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/prompt`,
        headers: { cookie: member.cookie },
        payload: { text: 'start me after I am gone' },
      })
      await isParked
      const removal = await app.inject({
        method: 'DELETE',
        url: `/api/members/${member.id}`,
        headers: { cookie: alice.cookie },
      })
      expect(removal.statusCode).toBe(200)
      expect(await auditMetadata('member.remove', member.id)).toMatchObject({
        runStartsCancelled: 1,
      })
      release()
      const prompt = await promptPromise
      expect(prompt.statusCode).toBe(403)
    } finally {
      release()
      db.get = originalGet
    }

    // No harness ran and nothing was written for the turn.
    expect(
      await db.all('SELECT id FROM messages WHERE conversation_id = $1', [conversationId]),
    ).toHaveLength(0)
    expect(await finishedOutcome(conversationId)).toBeUndefined()
  })
})
