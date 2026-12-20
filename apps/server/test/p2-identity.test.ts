/**
 * Phase 2 identity cluster: #36 (requiring SSO must not brick anyone),
 * #38 (SCIM role provenance), #41 (invite tokens out of logs), #66
 * (the legal gate reaches unattended work), and #67 (SCIM edges).
 *
 * The link-SSO flow itself is exercised in oidc.test.ts, where the real
 * fake OpenID Provider already lives; everything that doesn't need a
 * provider is here. Tests go through routes rather than calling the
 * helpers directly wherever a route exists, because most of these
 * bugs were a correct helper that no door consulted.
 */
import { Writable } from 'node:stream'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { SSO_ONLY_PASSWORD_HASH } from '../src/auth.js'
import { createComputerUseRegistry, type ComputerUseRegistry } from '../src/computer-use.js'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { CURRENT_TERMS_VERSION } from '../src/legal-acceptance.js'
import { REDACTED, redactSensitiveUrl, serializeRequestForLog } from '../src/logging.js'
import { drainQueuedPrompts } from '../src/offline-queue.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerComputerUseRoutes } from '../src/routes/computer-use.js'
import { findConversationRow } from '../src/routes/conversations.js'
import { createRunRegistry } from '../src/runs.js'
import { fireScheduledTask, type ScheduledTaskRow } from '../src/scheduled-tasks.js'
import { createTestDb } from './helpers/db.js'

const PASSWORD = 'password123456'
const ISSUER = 'https://idp.p2.test'

interface Person {
  id: string
  email: string
  orgId: string
  cookie: string
}

let db: Db
let app: FastifyInstance

const ENV_KEYS = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_ALLOW_EMAIL_LINK', 'PUBLIC_URL'] as const
let savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const key of ENV_KEYS) delete process.env[key]
  resetRateLimits()
  db = await createTestDb()
  app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
  await app.ready()
})

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await app.close()
  await db.close()
})

const cookieOf = (res: { cookies: Array<{ name: string; value: string }> }) =>
  res.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

async function register(email: string, name = 'Person'): Promise<Person> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: PASSWORD, name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, email, orgId: body.org.id, cookie: cookieOf(res) }
}

async function login(email: string) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  })
}

/** A member created by hand in Settings, signed in. */
async function addMember(
  owner: Person,
  email: string,
  role: 'member' | 'admin' | 'owner' = 'member',
): Promise<Person> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/members',
    headers: { cookie: owner.cookie },
    payload: { email, name: email.split('@')[0], password: PASSWORD, role },
  })
  expect(res.statusCode, res.body).toBe(200)
  const id = (res.json() as { userId: string }).userId
  const signedIn = await login(email)
  expect(signedIn.statusCode).toBe(200)
  return { id, email, orgId: owner.orgId, cookie: cookieOf(signedIn) }
}

async function scimAuth(owner: Person): Promise<Record<string, string>> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/org/scim/tokens',
    headers: { cookie: owner.cookie },
    payload: { name: 'IdP', password: PASSWORD },
  })
  expect(res.statusCode, res.body).toBe(201)
  return { authorization: `Bearer ${(res.json() as { bearerToken: string }).bearerToken}` }
}

const scim = (auth: Record<string, string>, method: string, url: string, payload?: unknown) =>
  app.inject({
    method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url,
    headers: { ...auth, 'content-type': 'application/scim+json' },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  })

const patchOps = (Operations: unknown[]) => ({
  schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
  Operations,
})

async function scimUser(auth: Record<string, string>, email: string): Promise<string> {
  const res = await scim(auth, 'POST', '/api/scim/v2/Users', {
    userName: email,
    displayName: email.split('@')[0],
    active: true,
  })
  expect(res.statusCode, res.body).toBe(201)
  return (res.json() as { id: string }).id
}

async function scimGroup(
  auth: Record<string, string>,
  displayName: string,
  members: string[] = [],
): Promise<string> {
  const res = await scim(auth, 'POST', '/api/scim/v2/Groups', {
    displayName,
    members: members.map((value) => ({ value })),
  })
  expect(res.statusCode, res.body).toBe(201)
  return (res.json() as { id: string }).id
}

async function mapGroup(owner: Person, groupId: string, mappedRole: string | null) {
  return app.inject({
    method: 'PATCH',
    url: `/api/org/scim/groups/${groupId}`,
    headers: { cookie: owner.cookie },
    payload: { mappedRole },
  })
}

const seat = (orgId: string, userId: string) =>
  db.get<{ role: string; role_source: string }>(
    'SELECT role, role_source FROM memberships WHERE org_id = $1 AND user_id = $2',
    [orgId, userId],
  )

const groupMemberIds = async (groupId: string) =>
  (
    await db.all<{ user_id: string }>(
      'SELECT user_id FROM scim_group_members WHERE group_id = $1 ORDER BY user_id',
      [groupId],
    )
  ).map((r) => r.user_id)

function configureOidc() {
  process.env.OIDC_ISSUER = ISSUER
  process.env.OIDC_CLIENT_ID = 'overseeker-p2'
}

const linkIdentity = (userId: string, subject: string, issuer = ISSUER) =>
  db.run(
    'INSERT INTO oidc_identities (issuer, subject, user_id, created_at) VALUES ($1,$2,$3,$4)',
    [issuer, subject, userId, nowIso()],
  )

const putGovernance = (person: Person, payload: Record<string, unknown>) =>
  app.inject({
    method: 'PUT',
    url: '/api/org/governance',
    headers: { cookie: person.cookie },
    payload,
  })

describe('#36 requiring SSO does not brick anyone', () => {
  it('refuses the whole save and names the unlinked, while provisioned and email-linkable members do not block', async () => {
    const owner = await register('owner@sso.test')
    const unlinked = await addMember(owner, 'unlinked@sso.test')
    const auth = await scimAuth(owner)
    // SCIM-provisioned: no password, no identity, and its first
    // verified sign-in binds it. Blocking on this person would make
    // the policy unusable for exactly the orgs it exists for.
    await scimUser(auth, 'provisioned@sso.test')
    configureOidc()
    await linkIdentity(owner.id, 'owner-sub')

    // The panel can ask before the admin commits to anything.
    const readiness = await app.inject({
      method: 'GET',
      url: '/api/org/governance/sso-readiness',
      headers: { cookie: owner.cookie },
    })
    expect(readiness.statusCode, readiness.body).toBe(200)
    expect(readiness.json().blockedMembers).toEqual([
      expect.objectContaining({ email: 'unlinked@sso.test', reason: 'unlinked_password' }),
    ])
    // A plain member doesn't get the list of who hasn't linked.
    const memberReadiness = await app.inject({
      method: 'GET',
      url: '/api/org/governance/sso-readiness',
      headers: { cookie: unlinked.cookie },
    })
    expect(memberReadiness.statusCode).toBe(403)

    const refused = await putGovernance(owner, {
      requireSsoLogin: true,
      mandatoryInstructions: 'should not be saved',
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.json().code).toBe('sso_unlinked_members')
    expect(refused.json().error).toContain('unlinked@sso.test')
    expect(refused.json().blockedMembers).toHaveLength(1)
    // Half a save is harder to reason about than a refused one.
    const policy = await db.get<{ mandatory_instructions: string; require_sso_login: number }>(
      'SELECT mandatory_instructions, require_sso_login FROM org_governance_policies WHERE org_id = $1',
      [owner.orgId],
    )
    expect(policy?.mandatory_instructions ?? '').not.toContain('should not be saved')
    expect(policy?.require_sso_login ?? 0).toBe(0)

    // A deployment that opted into email linking has a path for this
    // person, so it isn't blocked either.
    process.env.OIDC_ALLOW_EMAIL_LINK = 'true'
    const allowed = await putGovernance(owner, { requireSsoLogin: true })
    expect(allowed.statusCode, allowed.body).toBe(200)
    expect(allowed.json().requireSsoLogin).toBe(true)
  })

  it('blocks an SSO-only account bound to another issuer, which the member cannot fix themselves', async () => {
    const owner = await register('owner@issuer.test')
    const auth = await scimAuth(owner)
    const stranded = await scimUser(auth, 'stranded@issuer.test')
    configureOidc()
    await linkIdentity(owner.id, 'owner-sub')
    await linkIdentity(stranded, 'old-sub', 'https://old-idp.test')
    // Email linking doesn't help here: oidc.ts won't add an issuer to
    // an SSO-only account by matching an address.
    process.env.OIDC_ALLOW_EMAIL_LINK = 'true'

    const refused = await putGovernance(owner, { requireSsoLogin: true })
    expect(refused.statusCode).toBe(409)
    expect(refused.json().blockedMembers).toEqual([
      expect.objectContaining({ email: 'stranded@issuer.test', reason: 'other_issuer' }),
    ])
    expect(refused.json().error).toContain('different issuer')
  })

  it('revokes password and pre-v42 sessions on the transition, spares SSO ones, and tells the admin their own cookie died', async () => {
    const owner = await register('owner@revoke.test')
    const member = await addMember(owner, 'member@revoke.test')
    const legacy = await addMember(owner, 'legacy@revoke.test')
    configureOidc()
    for (const [person, sub] of [
      [owner, 'o'],
      [member, 'm'],
      [legacy, 'l'],
    ] as const) {
      await linkIdentity(person.id, sub)
    }
    // One member already signed in through the provider; one session
    // predates schema v42, so nobody knows how it signed in.
    await db.run("UPDATE sessions SET auth_method = 'oidc' WHERE user_id = $1", [member.id])
    await db.run('UPDATE sessions SET auth_method = NULL WHERE user_id = $1', [legacy.id])

    const saved = await putGovernance(owner, { requireSsoLogin: true })
    expect(saved.statusCode, saved.body).toBe(200)
    expect(saved.json().ssoSessionsRevoked).toBe(2)
    // The admin's own password session isn't special, and the reply
    // says so rather than leaving the browser to discover it.
    expect(saved.json().currentSessionRevoked).toBe(true)

    const me = (person: Person) =>
      app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: person.cookie } })
    expect((await me(owner)).statusCode).toBe(401)
    expect((await me(legacy)).statusCode).toBe(401)
    expect((await me(member)).statusCode).toBe(200)
    expect((await login('member@revoke.test')).statusCode).toBe(403)

    // An unrelated save while the policy is already on revokes
    // nothing and isn't blocked by members who arrived since.
    await db.run(
      `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1,$2,$3,$4,$5)`,
      ['late-password', 'late@revoke.test', 'Late', 'not-a-real-hash', nowIso()],
    )
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3)', [
      owner.orgId,
      'late-password',
      'member',
    ])
    await db.run("UPDATE sessions SET auth_method = 'oidc' WHERE user_id = $1", [member.id])
    // The member is a plain member, so give them the seat directly.
    await db.run("UPDATE memberships SET role = 'admin' WHERE user_id = $1", [member.id])
    const unrelated = await putGovernance(member, { mandatoryInstructions: 'be kind' })
    expect(unrelated.statusCode, unrelated.body).toBe(200)
    expect(unrelated.json().ssoSessionsRevoked).toBe(0)
    expect((await me(member)).statusCode).toBe(200)
  })

  it('kills a password session minted behind the policy, and spares a pre-v42 one that may be the only way to the link flow', async () => {
    const owner = await register('owner@backstop.test')
    const racer = await addMember(owner, 'racer@backstop.test')
    const legacy = await addMember(owner, 'legacy@backstop.test')
    // The policy lands directly, the way it would for an org that
    // turned it on before v42 — or for a sign-in that was already in
    // flight while an admin saved it.
    await db.run('UPDATE sessions SET auth_method = NULL WHERE user_id = $1', [legacy.id])
    await db.run(
      `INSERT INTO org_governance_policies (org_id, require_sso_login, updated_at) VALUES ($1,1,$2)
       ON CONFLICT (org_id) DO UPDATE SET require_sso_login = 1`,
      [owner.orgId, nowIso()],
    )
    const me = (person: Person) =>
      app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: person.cookie } })
    expect((await me(racer)).statusCode).toBe(401)
    // Deleted, not merely refused, so it can't come back if the
    // policy is switched off again.
    expect(
      await db.get('SELECT 1 AS x FROM sessions WHERE user_id = $1', [racer.id]),
    ).toBeUndefined()
    // NULL is spared here on purpose. In an org that already required
    // SSO, this cookie may be an unlinked member's only way to reach
    // Account settings and link.
    expect((await me(legacy)).statusCode).toBe(200)
  })

  it('closes the side doors: direct member creation and SCIM reactivation into an SSO-only workspace', async () => {
    const owner = await register('owner@doors.test')
    const leaver = await addMember(owner, 'leaver@doors.test')
    const auth = await scimAuth(owner)
    configureOidc()
    await linkIdentity(owner.id, 'owner-sub')
    await linkIdentity(leaver.id, 'leaver-sub')
    await db.run("UPDATE sessions SET auth_method = 'oidc' WHERE user_id = $1", [owner.id])
    expect((await putGovernance(owner, { requireSsoLogin: true })).statusCode).toBe(200)

    // Invites already refused this; creating the member directly
    // didn't, and produced somebody who could never sign in.
    const created = await app.inject({
      method: 'POST',
      url: '/api/members',
      headers: { cookie: owner.cookie },
      payload: { email: 'new@doors.test', name: 'New', password: PASSWORD, role: 'member' },
    })
    expect(created.statusCode).toBe(403)
    expect(await db.get('SELECT 1 AS x FROM users WHERE email = $1', ['new@doors.test'])).toBeUndefined()

    // A password account removed earlier, with no identity, can't be
    // reactivated into the workspace by the IdP either.
    await db.run('DELETE FROM oidc_identities WHERE user_id = $1', [leaver.id])
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/members/${leaver.id}`,
      headers: { cookie: owner.cookie },
    })
    expect(removed.statusCode, removed.body).toBe(200)
    const reactivated = await scim(auth, 'POST', '/api/scim/v2/Users', {
      userName: 'leaver@doors.test',
      displayName: 'Leaver',
      active: true,
    })
    expect(reactivated.statusCode).toBe(409)
    expect(await seat(owner.orgId, leaver.id)).toBeUndefined()
    const patched = await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Users/${leaver.id}`,
      patchOps([{ op: 'replace', path: 'active', value: true }]),
    )
    expect(patched.statusCode).toBe(409)

    // A provisioned SSO-only account still arrives fine: the IdP
    // bringing new people in is the whole point of the policy.
    expect(await scimUser(auth, 'fresh@doors.test')).toBeTruthy()

    // With email linking on, the password account has a path again.
    process.env.OIDC_ALLOW_EMAIL_LINK = 'true'
    const nowAllowed = await scim(auth, 'POST', '/api/scim/v2/Users', {
      userName: 'leaver@doors.test',
      displayName: 'Leaver',
      active: true,
    })
    expect(nowAllowed.statusCode, nowAllowed.body).toBeLessThan(300)
  })
})

describe('#41 invite tokens stay out of logs', () => {
  it('redacts credentials wherever they ride, and leaves the rest of the URL readable', () => {
    const cases: Array<[string, string]> = [
      [`/?invite=abc123`, `/?invite=${REDACTED}`],
      [`/?Invite=abc123&tab=members`, `/?Invite=${REDACTED}&tab=members`],
      [`/?%69nvite=abc123`, `/?%69nvite=${REDACTED}`],
      [
        `/api/auth/oidc/callback?code=xyz&state=uvw&session_state=1`,
        `/api/auth/oidc/callback?code=${REDACTED}&state=${REDACTED}&session_state=${REDACTED}`,
      ],
      [`/#invite=abc123`, `/#invite=${REDACTED}`],
      [`/#recovery=abc&next=/chat`, `/#recovery=${REDACTED}&next=/chat`],
      [`/api/workspaces/1/open?hand-off=abc`, `/api/workspaces/1/open?hand-off=${REDACTED}`],
      [`/?token=a&token=b`, `/?token=${REDACTED}&token=${REDACTED}`],
      // Parameters that merely look sensitive keep their values, or
      // the log stops being useful for anything.
      ['/api/conversations?limit=50&cursor=abc&codebase=overseeker', '/api/conversations?limit=50&cursor=abc&codebase=overseeker'],
      ['/api/auth/me', '/api/auth/me'],
      // A scanner's malformed target still deserves a log line.
      ['/%zz?invite=abc&&=', `/%zz?invite=${REDACTED}&&=`],
      ['/?invite', '/?invite'],
      ['', ''],
    ]
    for (const [input, expected] of cases) expect(redactSensitiveUrl(input)).toBe(expected)
    // Headers never enter the line, so cookies and bearer tokens
    // aren't logged either.
    const line = serializeRequestForLog({
      method: 'GET',
      url: '/?invite=abc123',
      headers: { host: 'hub.test', cookie: 'session=secret', authorization: 'Bearer secret' },
      ip: '10.0.0.1',
    })
    expect(JSON.stringify(line)).not.toContain('secret')
    expect(JSON.stringify(line)).not.toContain('abc123')
    expect(line.host).toBe('hub.test')
  })

  it('issues invite links in the fragment, and a real logger never sees a legacy token', async () => {
    const owner = await register('owner@logs.test')
    const invite = await app.inject({
      method: 'POST',
      url: '/api/members/invites',
      headers: { cookie: owner.cookie },
      payload: { email: 'invitee@logs.test', name: 'Invitee', role: 'admin' },
    })
    expect(invite.statusCode, invite.body).toBe(200)
    const inviteUrl = (invite.json() as { inviteUrl: string }).inviteUrl
    const parsed = new URL(inviteUrl, 'http://hub.test')
    // Nothing in the query is the point: a browser sends that part to
    // the hub and to every proxy in between, and keeps the fragment.
    expect(parsed.search).toBe('')
    const token = new URLSearchParams(parsed.hash.replace(/^#/, '')).get('invite') ?? ''
    expect(token.length).toBeGreaterThan(20)

    // Links issued before the move stay valid for seven days, so the
    // logger has to cover those too. This is the production logger,
    // not the helper in isolation.
    const lines: string[] = []
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk))
        done()
      },
    })
    const logged = buildApp(db, {
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
      logger: true,
      loggerStream: stream,
    })
    await logged.ready()
    try {
      await logged.inject({ method: 'GET', url: `/?invite=${token}` })
      await logged.inject({
        method: 'GET',
        url: '/api/auth/oidc/callback?code=provider-code-secret&state=state-secret',
      })
      await logged.inject({ method: 'GET', url: '/api/auth/status?limit=5' })
    } finally {
      await logged.close()
    }
    const output = lines.join('')
    expect(output).toContain('incoming request')
    expect(output).not.toContain(token)
    expect(output).not.toContain('provider-code-secret')
    expect(output).not.toContain('state-secret')
    expect(output).toContain(REDACTED)
    // Still a usable log.
    expect(output).toContain('/api/auth/status?limit=5')
  })
})

describe('#38 SCIM groups only undo what SCIM granted', () => {
  it('keeps a hand-appointed admin through unmapped touches, mapped removal, unmapping and deletion', async () => {
    const owner = await register('owner@prov.test')
    const manual = await addMember(owner, 'manual@prov.test', 'admin')
    const auth = await scimAuth(owner)
    const granted = await scimUser(auth, 'granted@prov.test')
    const admins = await scimGroup(auth, 'Platform Admins', [granted])
    expect((await mapGroup(owner, admins, 'admin')).statusCode).toBe(200)
    expect(await seat(owner.orgId, granted)).toEqual({ role: 'admin', role_source: 'scim' })

    // The reported bug: adding a hand-appointed admin to some
    // unmapped group reconciled them, and reconciliation only knew
    // they weren't in the admin group.
    const everyone = await scimGroup(auth, 'Everyone')
    const touched = await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${everyone}`,
      patchOps([{ op: 'add', path: 'members', value: [{ value: manual.id }] }]),
    )
    expect(touched.statusCode, touched.body).toBe(200)
    expect(await seat(owner.orgId, manual.id)).toEqual({ role: 'admin', role_source: 'manual' })

    // Joining the mapped group doesn't convert the seat either, so
    // leaving it again can't take it away.
    await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${admins}`,
      patchOps([{ op: 'add', path: 'members', value: [{ value: manual.id }] }]),
    )
    expect(await seat(owner.orgId, manual.id)).toEqual({ role: 'admin', role_source: 'manual' })
    await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${admins}`,
      patchOps([{ op: 'remove', path: `members[value eq "${manual.id}"]` }]),
    )
    expect(await seat(owner.orgId, manual.id)).toEqual({ role: 'admin', role_source: 'manual' })

    // The seat a group did grant ends when the group stops granting
    // it, however that happens.
    expect((await mapGroup(owner, admins, null)).statusCode).toBe(200)
    expect((await seat(owner.orgId, granted))?.role).toBe('member')
    expect((await mapGroup(owner, admins, 'admin')).statusCode).toBe(200)
    expect(await seat(owner.orgId, granted)).toEqual({ role: 'admin', role_source: 'scim' })
    expect((await scim(auth, 'DELETE', `/api/scim/v2/Groups/${admins}`)).statusCode).toBe(204)
    expect((await seat(owner.orgId, granted))?.role).toBe('member')
    expect((await seat(owner.orgId, manual.id))?.role).toBe('admin')
  })

  it('makes an explicit demotion stick, from the IdP and from Settings, without locking the IdP out', async () => {
    const owner = await register('owner@demote.test')
    const auth = await scimAuth(owner)
    const person = await scimUser(auth, 'person@demote.test')
    const other = await scimUser(auth, 'other@demote.test')
    const admins = await scimGroup(auth, 'Admins', [person])
    await mapGroup(owner, admins, 'admin')
    const unrelated = await scimGroup(auth, 'Unrelated')
    expect((await seat(owner.orgId, person))?.role).toBe('admin')

    // User.roles says member. Before provenance this left the mapped
    // membership in place, so the next group touch of any kind
    // promoted them straight back and the demotion looked imaginary.
    const demoted = await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Users/${person}`,
      patchOps([{ op: 'replace', path: 'roles', value: [{ value: 'member' }] }]),
    )
    expect(demoted.statusCode, demoted.body).toBe(200)
    expect(await seat(owner.orgId, person)).toEqual({ role: 'member', role_source: 'manual' })
    expect(await groupMemberIds(admins)).toEqual([])
    await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${unrelated}`,
      patchOps([{ op: 'add', path: 'members', value: [{ value: person }] }]),
    )
    expect((await seat(owner.orgId, person))?.role).toBe('member')

    // The IdP syncing the group again is its latest word, not an
    // accident, so that does promote them.
    await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${admins}`,
      patchOps([{ op: 'add', path: 'members', value: [{ value: person }] }]),
    )
    expect(await seat(owner.orgId, person)).toEqual({ role: 'admin', role_source: 'scim' })

    // Confirming a SCIM-granted admin in Settings is a manual
    // appointment, even though the role doesn't change.
    const confirmed = await app.inject({
      method: 'PATCH',
      url: `/api/members/${person}`,
      headers: { cookie: owner.cookie },
      payload: { role: 'admin' },
    })
    expect(confirmed.statusCode, confirmed.body).toBe(200)
    expect(await seat(owner.orgId, person)).toEqual({ role: 'admin', role_source: 'manual' })
    await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${admins}`,
      patchOps([{ op: 'remove', path: `members[value eq "${person}"]` }]),
    )
    expect((await seat(owner.orgId, person))?.role).toBe('admin')

    // An explicit roles write isn't silent, so it can still demote a
    // hand-appointed admin. Explicit demotion is supported; unmapped
    // touches must leave existing roles intact.
    const explicit = await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Users/${person}`,
      patchOps([{ op: 'replace', path: 'roles', value: [{ value: 'member' }] }]),
    )
    expect(explicit.statusCode).toBe(200)
    expect((await seat(owner.orgId, person))?.role).toBe('member')

    // Settings demotion behaves the same way.
    await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${admins}`,
      patchOps([{ op: 'add', path: 'members', value: [{ value: other }] }]),
    )
    expect((await seat(owner.orgId, other))?.role).toBe('admin')
    const settings = await app.inject({
      method: 'PATCH',
      url: `/api/members/${other}`,
      headers: { cookie: owner.cookie },
      payload: { role: 'member' },
    })
    expect(settings.statusCode, settings.body).toBe(200)
    expect(await groupMemberIds(admins)).toEqual([])
    await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${unrelated}`,
      patchOps([{ op: 'add', path: 'members', value: [{ value: other }] }]),
    )
    expect((await seat(owner.orgId, other))?.role).toBe('member')
  })

  it('never moves an owner or an instance admin, in either direction', async () => {
    const owner = await register('owner@seats.test')
    const second = await addMember(owner, 'second@seats.test', 'admin')
    await db.run('INSERT INTO instance_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [
      second.id,
    ])
    const auth = await scimAuth(owner)
    const admins = await scimGroup(auth, 'Admins', [owner.id, second.id])
    await mapGroup(owner, admins, 'admin')
    expect((await seat(owner.orgId, owner.id))?.role).toBe('owner')
    expect(await seat(owner.orgId, second.id)).toEqual({ role: 'admin', role_source: 'manual' })

    // Wiping the mapped group touches both of them and moves neither.
    const wiped = await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${admins}`,
      patchOps([{ op: 'remove', path: 'members' }]),
    )
    expect(wiped.statusCode, wiped.body).toBe(200)
    expect((await seat(owner.orgId, owner.id))?.role).toBe('owner')
    expect((await seat(owner.orgId, second.id))?.role).toBe('admin')

    // A legacy admin reads as manual: nobody can prove a group
    // granted them, and protecting a person beats tidying a group.
    const legacy = await addMember(owner, 'legacy@seats.test', 'admin')
    await db.run("UPDATE memberships SET role_source = 'manual' WHERE user_id = $1", [legacy.id])
    const group = await scimGroup(auth, 'Later', [legacy.id])
    await mapGroup(owner, group, 'member')
    expect((await seat(owner.orgId, legacy.id))?.role).toBe('admin')
  })
})

describe('#67 SCIM edges', () => {
  it('re-provisions somebody removed by hand, without letting a token claim another workspace account', async () => {
    const owner = await register('owner@return.test')
    const elsewhere = await register('owner@elsewhere.test')
    const foreign = await addMember(elsewhere, 'foreign@elsewhere.test')
    const member = await addMember(owner, 'returning@return.test')
    const auth = await scimAuth(owner)

    // Removed by hand before SCIM ever saw them, which used to leave
    // no link and therefore a permanent 409 on every sync.
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/members/${member.id}`,
      headers: { cookie: owner.cookie },
    })
    expect(removed.statusCode, removed.body).toBe(200)
    const listed = await scim(auth, 'GET', `/api/scim/v2/Users/${member.id}`)
    expect(listed.statusCode).toBe(200)
    expect(listed.json().active).toBe(false)

    const back = await scim(auth, 'POST', '/api/scim/v2/Users', {
      userName: 'returning@return.test',
      displayName: 'Returning',
      active: true,
    })
    expect(back.statusCode, back.body).toBeLessThan(300)
    // The same account, not a second one with the same address.
    expect(back.json().id).toBe(member.id)
    expect((await seat(owner.orgId, member.id))?.role).toBe('member')

    // Somebody who never belonged here has no link, so a token still
    // can't claim their account by naming their email.
    const claimed = await scim(auth, 'POST', '/api/scim/v2/Users', {
      userName: foreign.email,
      displayName: 'Foreign',
      active: true,
    })
    expect(claimed.statusCode).toBe(409)
    expect(await seat(owner.orgId, foreign.id)).toBeUndefined()
  })

  it('honours remove roles in every shape an IdP sends, and protects the seats roles cannot touch', async () => {
    const owner = await register('owner@roles.test')
    const instanceAdmin = await addMember(owner, 'instance@roles.test', 'admin')
    await db.run('INSERT INTO instance_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [
      instanceAdmin.id,
    ])
    const auth = await scimAuth(owner)
    const people: string[] = []
    for (const name of ['bare', 'filter', 'list', 'empty', 'noop']) {
      people.push(await scimUser(auth, `${name}@roles.test`))
    }
    const admins = await scimGroup(auth, 'Admins', people)
    await mapGroup(owner, admins, 'admin')
    for (const id of people) expect((await seat(owner.orgId, id))?.role).toBe('admin')
    const [bare, filter, list, empty, noop] = people as [string, string, string, string, string]

    const patchUser = (id: string, ops: unknown[]) =>
      scim(auth, 'PATCH', `/api/scim/v2/Users/${id}`, patchOps(ops))
    expect((await patchUser(bare, [{ op: 'remove', path: 'roles' }])).statusCode).toBe(200)
    expect(
      (await patchUser(filter, [{ op: 'remove', path: 'roles[value eq "admin"]' }])).statusCode,
    ).toBe(200)
    expect(
      (await patchUser(list, [{ op: 'remove', path: 'roles', value: [{ value: 'admin' }] }]))
        .statusCode,
    ).toBe(200)
    // An explicitly empty list is the IdP saying they hold no elevated
    // role, which used to read as no opinion at all.
    expect(
      (await patchUser(empty, [{ op: 'replace', path: 'roles', value: [] }])).statusCode,
    ).toBe(200)
    for (const id of [bare, filter, list, empty]) {
      expect((await seat(owner.orgId, id))?.role).toBe('member')
    }
    // The mapped memberships went with them, so none of it comes back
    // on the next touch.
    expect(await groupMemberIds(admins)).toEqual([noop])

    // Removing a role they don't hold, or the baseline itself,
    // changes nothing.
    expect(
      (await patchUser(noop, [{ op: 'remove', path: 'roles[value eq "owner"]' }])).statusCode,
    ).toBe(200)
    expect((await seat(owner.orgId, noop))?.role).toBe('admin')
    expect(
      (await patchUser(bare, [{ op: 'remove', path: 'roles[value eq "member"]' }])).statusCode,
    ).toBe(200)
    expect((await seat(owner.orgId, bare))?.role).toBe('member')
    // An absent attribute is still no opinion.
    expect(
      (await patchUser(noop, [{ op: 'replace', path: 'displayName', value: 'Renamed' }]))
        .statusCode,
    ).toBe(200)
    expect((await seat(owner.orgId, noop))?.role).toBe('admin')

    // Owners and instance admins stay protected, and promotion
    // through roles stays refused.
    expect((await patchUser(owner.id, [{ op: 'remove', path: 'roles' }])).statusCode).toBe(409)
    expect((await seat(owner.orgId, owner.id))?.role).toBe('owner')
    expect((await patchUser(instanceAdmin.id, [{ op: 'remove', path: 'roles' }])).statusCode).toBe(
      403,
    )
    expect((await seat(owner.orgId, instanceAdmin.id))?.role).toBe('admin')
    expect(
      (await patchUser(bare, [{ op: 'replace', path: 'roles', value: [{ value: 'admin' }] }]))
        .statusCode,
    ).toBe(400)
  })

  it('caps the users one request can affect, including the wipes a body-entry cap cannot see', async () => {
    const owner = await register('owner@cap.test')
    const auth = await scimAuth(owner)
    const group = await scimGroup(auth, 'Enormous')
    // Seeded in SQL: 2001 accounts through the API would take minutes
    // and prove nothing extra. A group this size is reachable in
    // production by adding people in legal batches.
    await db.exec(`
      INSERT INTO users (id, email, name, password_hash, created_at)
      SELECT 'cap-' || n, 'cap' || n || '@cap.test', 'Cap ' || n, '${SSO_ONLY_PASSWORD_HASH}', '${nowIso()}'
        FROM generate_series(1, 2001) AS n;
      INSERT INTO memberships (org_id, user_id, role)
      SELECT '${owner.orgId}', 'cap-' || n, 'member' FROM generate_series(1, 2001) AS n;
      INSERT INTO scim_group_members (org_id, group_id, user_id, added_at)
      SELECT '${owner.orgId}', '${group}', 'cap-' || n, '${nowIso()}' FROM generate_series(1, 2001) AS n;
    `)
    const size = async () =>
      (
        await db.get<{ n: number }>(
          'SELECT COUNT(*)::int AS n FROM scim_group_members WHERE group_id = $1',
          [group],
        )
      )?.n

    // A bare remove carries no entries at all and wipes everybody.
    const wipe = await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${group}`,
      patchOps([{ op: 'remove', path: 'members' }]),
    )
    expect(wipe.statusCode, wipe.body).toBe(400)
    expect(wipe.json().scimType).toBe('tooMany')
    // Rolled back whole, not half-synced.
    expect(await size()).toBe(2001)

    // A rename riding along with a refused wipe doesn't land either.
    const mixed = await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${group}`,
      patchOps([
        { op: 'replace', path: 'displayName', value: 'Renamed Anyway' },
        { op: 'replace', path: 'members', value: [] },
      ]),
    )
    expect(mixed.statusCode).toBe(400)
    expect(
      (await db.get<{ display_name: string }>('SELECT display_name FROM scim_groups WHERE id = $1', [group]))
        ?.display_name,
    ).toBe('Enormous')
    expect(await size()).toBe(2001)

    const put = await scim(auth, 'PUT', `/api/scim/v2/Groups/${group}`, {
      displayName: 'Enormous',
      members: [],
    })
    expect(put.statusCode).toBe(400)
    const deleted = await scim(auth, 'DELETE', `/api/scim/v2/Groups/${group}`)
    expect(deleted.statusCode).toBe(400)
    expect(deleted.body).toContain('batches')
    const mapped = await mapGroup(owner, group, 'admin')
    expect(mapped.statusCode).toBe(400)
    expect(
      (await db.get<{ mapped_role: string | null }>('SELECT mapped_role FROM scim_groups WHERE id = $1', [group]))
        ?.mapped_role,
    ).toBeNull()
    expect(await size()).toBe(2001)

    // Removing people in batches is the way through, and it works.
    const batch = await scim(
      auth,
      'PATCH',
      `/api/scim/v2/Groups/${group}`,
      patchOps([
        {
          op: 'remove',
          path: 'members',
          value: Array.from({ length: 500 }, (_, i) => ({ value: `cap-${i + 1}` })),
        },
      ]),
    )
    expect(batch.statusCode, batch.body).toBe(200)
    expect(await size()).toBe(1501)
    // Now the whole group fits under the ceiling.
    expect((await mapGroup(owner, group, 'admin')).statusCode).toBe(200)
    expect((await seat(owner.orgId, 'cap-2001'))?.role).toBe('admin')
  }, 60_000)
})

describe('#66 the legal gate reaches work nobody is watching', () => {
  /**
   * A standalone registration with the gate on. `buildApp` resolves
   * the same option and passes it down, but its HTTP hook would also
   * block the setup these tests need, and the point here is precisely
   * the surfaces that hook never sees.
   */
  async function gatedApp() {
    process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
    const runs = createRunRegistry()
    const registry: ComputerUseRegistry = createComputerUseRegistry()
    const gated = Fastify({ forceCloseConnections: true })
    await gated.register(cookie)
    const chat = registerChatRoutes(gated, db, {
      runs,
      computerUse: registry,
      enforceLegalAcceptance: true,
    })
    registerComputerUseRoutes(gated, db, registry, { enforceLegalAcceptance: true })
    const { registerDeviceRoutes } = await import('../src/routes/devices.js')
    registerDeviceRoutes(gated, db, { enforceLegalAcceptance: true })
    await gated.ready()
    return { gated, chat, runs, registry }
  }

  const accept = (person: Person) =>
    db.run(
      'INSERT INTO legal_acceptances (user_id, org_id, terms_version, accepted_at) VALUES ($1,$2,$3,$4)',
      [person.id, person.orgId, CURRENT_TERMS_VERSION, nowIso()],
    )

  async function seedConversation(person: Person, id: string) {
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, computer_use, plan_mode, title, created_at, updated_at)
       VALUES ($1,$2,$3,'dev-p2','mock',1,0,$1,$4,$4)`,
      [id, person.orgId, person.id, nowIso()],
    )
    const row = await findConversationRow(db, person.orgId, id)
    if (!row) throw new Error('seeded conversation missing')
    return row
  }

  it('stops a scheduled fire and leaves a queued prompt queued, then both work once the owner accepts', async () => {
    const owner = await register('owner@legal66.test')
    const { gated, chat, runs } = await gatedApp()
    try {
      const conversation = await seedConversation(owner, 'conv-legal')
      const taskId = newId()
      await db.run(
        `INSERT INTO scheduled_tasks (id, org_id, user_id, name, prompt, harness, device_id, conversation_id, cron, timezone, enabled, created_at, updated_at)
         VALUES ($1,$2,$3,'Nightly','do the thing','mock','dev-p2',$4,'0 3 * * *','UTC',1,$5,$5)`,
        [taskId, owner.orgId, owner.id, conversation.id, nowIso()],
      )
      const task = (await db.get<ScheduledTaskRow>(
        'SELECT * FROM scheduled_tasks WHERE id = $1',
        [taskId],
      ))!
      // Nobody is signed in at 3am, which is why the HTTP hook alone
      // let this run every night.
      const fired = await fireScheduledTask(db, { startRun: chat.startRun, runs }, task, 'scheduled')
      expect(fired.run.status).toBe('failed')
      expect(fired.run.error).toContain('terms acceptance is required')
      // Recorded as that fire's failure, not a disabled task: the
      // next tick tries again.
      expect(
        (await db.get<{ enabled: number }>('SELECT enabled FROM scheduled_tasks WHERE id = $1', [taskId]))
          ?.enabled,
      ).toBe(1)

      await db.run(
        `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, status, created_at, expires_at)
         VALUES ($1,$2,$3,$4,'dev-p2','wait for me','queued',$5,$6)`,
        [
          'q-legal',
          owner.orgId,
          conversation.id,
          owner.id,
          nowIso(),
          new Date(Date.now() + 3_600_000).toISOString(),
        ],
      )
      const drained = await drainQueuedPrompts(db, { startRun: chat.startRun, runs })
      // Retryable, so the prompt waits for the acceptance instead of
      // being failed for good over a checkbox.
      expect(drained.deferred).toEqual(['q-legal'])
      expect(drained.failed).toEqual([])
      expect(
        await db.get<{ status: string; error: string | null }>(
          'SELECT status, error FROM queued_prompts WHERE id = $1',
          ['q-legal'],
        ),
      ).toMatchObject({ status: 'queued', error: null })
      expect(
        (await db.get<{ n: number }>('SELECT COUNT(*)::int AS n FROM messages WHERE conversation_id = $1', [conversation.id]))?.n,
      ).toBe(0)

      await accept(owner)
      const after = await drainQueuedPrompts(db, { startRun: chat.startRun, runs })
      expect(after.failed).toEqual([])
      expect(
        (await db.get<{ status: string }>('SELECT status FROM queued_prompts WHERE id = $1', ['q-legal']))
          ?.status,
      ).toBe('started')
    } finally {
      await runs.cancelAll(0)
      await gated.close()
      delete process.env[ALLOW_MOCK_HARNESS_ENV]
    }
  })

  it('revokes a computer-use grant and refuses a pairing claim without burning the code', async () => {
    const owner = await register('owner@machine.test')
    // Minted while the gate was off, the way a code minted before a
    // terms bump would be.
    const mint = await app.inject({
      method: 'POST',
      url: '/api/devices/pairing-codes',
      headers: { cookie: owner.cookie },
      payload: {},
    })
    expect(mint.statusCode, mint.body).toBe(200)
    const code = (mint.json() as { code: string }).code
    const { gated, registry } = await gatedApp()
    try {
      const conversation = await seedConversation(owner, 'conv-machine')
      const grant = registry.issueGrant({
        runId: 'run-test',
        orgId: owner.orgId,
        userId: owner.id,
        deviceId: 'dev-p2',
        conversationId: conversation.id,
        planMode: false,
      })
      const call = () =>
        gated.inject({
          method: 'POST',
          url: '/api/computer-use/mcp',
          headers: { authorization: `Bearer ${grant.token}` },
          payload: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'desktop_status', arguments: {} },
          },
        })
      const refused = await call()
      expect(refused.body).toContain('has not accepted the current terms')
      // Revoked, not merely refused: the agent holding this token
      // isn't going to accept anything, and leaving it live would let
      // the run resume mid-flight the moment its owner did.
      expect(registry.resolveGrant(grant.token)).toBeNull()
      expect((await call()).statusCode).toBe(401)

      const claim = () =>
        gated.inject({
          method: 'POST',
          url: '/api/pair/claim',
          payload: {
            code,
            name: 'node',
            baseUrl: 'http://127.0.0.1:18080',
            token: 'device-token',
          },
        })
      const blocked = await claim()
      expect(blocked.statusCode).toBe(403)
      expect(blocked.body).toContain('has not accepted the current terms')
      // The code survives the refusal, so the installer can retry the
      // same one rather than making its owner mint another.
      expect(
        (await db.get<{ claimed_at: string | null }>('SELECT claimed_at FROM pairing_codes WHERE created_by = $1', [owner.id]))
          ?.claimed_at,
      ).toBeNull()
      await accept(owner)
      const allowed = await claim()
      expect(allowed.statusCode, allowed.body).toBe(200)
      expect(allowed.json().deviceId).toBeTruthy()
    } finally {
      await gated.close()
      delete process.env[ALLOW_MOCK_HARNESS_ENV]
    }
  })

  it('leaves SCIM deprovisioning alone, because stopping it keeps departed employees alive', async () => {
    const owner = await register('owner@scimlegal.test')
    const auth = await scimAuth(owner)
    const leaver = await scimUser(auth, 'leaver@scimlegal.test')
    // The admin who minted the token hasn't accepted the new terms.
    // SCIM is the org's identity provider, not that admin acting, and
    // gating it would mean a terms bump quietly suspends
    // deprovisioning across the workspace.
    const gated = buildApp(db, {
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
      enforceLegalAcceptance: true,
    })
    await gated.ready()
    try {
      // The gate really is on for the admin's own session.
      const own = await gated.inject({
        method: 'GET',
        url: '/api/members',
        headers: { cookie: owner.cookie },
      })
      expect(own.statusCode).toBe(403)
      const deprovisioned = await gated.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${leaver}`,
        headers: { ...auth, 'content-type': 'application/scim+json' },
        payload: JSON.stringify(patchOps([{ op: 'replace', path: 'active', value: false }])),
      })
      expect(deprovisioned.statusCode, deprovisioned.body).toBe(200)
      expect(await seat(owner.orgId, leaver)).toBeUndefined()
    } finally {
      await gated.close()
    }
  })
})

describe('a SCIM link only proves what its provenance says', () => {
  it('refuses an email rewrite after manual removal, and after a harmless first update', async () => {
    const owner = await register('owner@provenance.test')
    const removed = await addMember(owner, 'removed@provenance.test')
    const current = await addMember(owner, 'current@provenance.test')
    // Both sign in only through the IdP, which is exactly the shape the
    // password and TOTP guards can't help with: moving the address
    // moves email-only recovery with it.
    for (const person of [removed, current]) {
      await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [
        SSO_ONLY_PASSWORD_HASH,
        person.id,
      ])
    }
    const auth = await scimAuth(owner)
    const emailOf = async (id: string) =>
      (await db.get<{ email: string }>('SELECT email FROM users WHERE id = $1', [id]))?.email
    const provenanceOf = async (id: string) =>
      (
        await db.get<{ provenance: string | null }>(
          'SELECT provenance FROM scim_user_links WHERE org_id = $1 AND user_id = $2',
          [owner.orgId, id],
        )
      )?.provenance

    // The reproduced route: removal by hand wrote an inactive link, the
    // token reactivated the person through it, and the email guard read
    // that same link as proof the IdP had provisioned the account.
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/members/${removed.id}`,
          headers: { cookie: owner.cookie },
        })
      ).statusCode,
    ).toBe(200)
    expect(await provenanceOf(removed.id)).toBe('former_member')
    const back = await scim(auth, 'POST', '/api/scim/v2/Users', {
      userName: 'removed@provenance.test',
      displayName: 'Removed',
      active: true,
    })
    expect(back.statusCode, back.body).toBeLessThan(300)
    const rewrite = await scim(auth, 'PUT', `/api/scim/v2/Users/${removed.id}`, {
      userName: 'attacker@evil.test',
      displayName: 'Removed',
      active: true,
    })
    expect(rewrite.statusCode, rewrite.body).toBe(409)
    expect(await emailOf(removed.id)).toBe('removed@provenance.test')

    // The same trick in two requests: one harmless update to a current
    // member used to create the link the next request spent.
    const harmless = await scim(auth, 'PATCH', `/api/scim/v2/Users/${current.id}`, patchOps([
      { op: 'replace', path: 'displayName', value: 'Current Person' },
    ]))
    expect(harmless.statusCode, harmless.body).toBe(200)
    expect(await provenanceOf(current.id)).toBe('scim_linked')
    const second = await scim(auth, 'PUT', `/api/scim/v2/Users/${current.id}`, {
      userName: 'attacker2@evil.test',
      displayName: 'Current Person',
      active: true,
    })
    expect(second.statusCode, second.body).toBe(409)
    expect(await emailOf(current.id)).toBe('current@provenance.test')

    // A person SCIM really did create still follows an IdP rename.
    const provisioned = await scimUser(auth, 'provisioned@provenance.test')
    expect(await provenanceOf(provisioned)).toBe('scim_provisioned')
    const renamed = await scim(auth, 'PUT', `/api/scim/v2/Users/${provisioned}`, {
      userName: 'renamed@provenance.test',
      displayName: 'Renamed',
      active: true,
    })
    expect(renamed.statusCode, renamed.body).toBe(200)
    expect(await emailOf(provisioned)).toBe('renamed@provenance.test')
  })
})

describe('re-saving an SSO policy that is already on', () => {
  it('revokes a pre-v42 session whose owner has an SSO path, and spares one with none', async () => {
    const owner = await register('owner@resave.test')
    const linked = await addMember(owner, 'linked@resave.test')
    const stranded = await addMember(owner, 'stranded@resave.test')
    configureOidc()
    await linkIdentity(owner.id, 'owner-sub')
    await linkIdentity(linked.id, 'linked-sub')
    await db.run("UPDATE sessions SET auth_method = 'oidc' WHERE user_id = $1", [owner.id])
    // The org required SSO before v42 recorded how anybody signed in,
    // so it never makes the transition the sweep used to hang off.
    await db.run('UPDATE sessions SET auth_method = NULL WHERE user_id <> $1', [owner.id])
    await db.run(
      `INSERT INTO org_governance_policies (org_id, require_sso_login, updated_at) VALUES ($1,1,$2)
       ON CONFLICT (org_id) DO UPDATE SET require_sso_login = 1`,
      [owner.orgId, nowIso()],
    )
    const me = (person: Person) =>
      app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: person.cookie } })
    expect((await me(linked)).statusCode).toBe(200)

    const saved = await putGovernance(owner, { requireSsoLogin: true })
    expect(saved.statusCode, saved.body).toBe(200)
    expect(saved.json().ssoSessionsRevoked).toBe(1)
    expect((await me(linked)).statusCode).toBe(401)
    // The member with no identity keeps the cookie, because it's how
    // they reach Account settings to link one.
    expect((await me(stranded)).statusCode).toBe(200)
    expect((await me(owner)).statusCode).toBe(200)
  })
})
