/**
 * Per-org IdP defaults + group→role mapping tests (slice 5).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth + org-OIDC routes directly, so the suite does not depend on the HTTP
 * integration in app.ts.
 *
 * Covered:
 *  - GET/PUT /api/org/oidc: defaults, round-trip, validation (issuer URL,
 *    role, mapping size), owner/admin RBAC, and the `org.oidc_update` audit;
 *  - the pure helpers in src/org-oidc.ts: `groupsFromClaims` (array and
 *    space-separated string), `resolveSsoRoleForGroups` (highest privilege
 *    wins, default fallback), and `issuerMatchesOrg` (null issuer = any).
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import {
  MAX_GROUP_ROLE_MAPPINGS,
  groupsFromClaims,
  issuerMatchesOrg,
  resolveSsoRoleForGroups,
  type GroupRoleMapping,
  type OrgOidcSettings,
} from '../src/org-oidc.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerOrgOidcRoutes } from '../src/routes/org-oidc.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  email: string
  orgId: string
  cookie: string
}

interface OrgOidcBody {
  settings?: OrgOidcSettings
  error?: string
}

let db: Db
let app: FastifyInstance

async function buildApp(): Promise<FastifyInstance> {
  const next = Fastify()
  await next.register(cookie)
  registerAuthRoutes(next, db)
  registerOrgOidcRoutes(next, db)
  await next.ready()
  return next
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

const USER_PASSWORD = 'password12345'

async function registerUser(email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: USER_PASSWORD, name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email: body.user.email, orgId: body.org.id, cookie: sessionCookie(res) }
}

/** Move an already-registered user into `orgId` with `role` (single membership). */
async function joinOrg(user: TestUser, orgId: string, role: string): Promise<void> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
}

async function putSettings(
  caller: TestUser,
  payload: Record<string, unknown>,
  options: { omitPassword?: boolean } = {},
): Promise<{ status: number; body: OrgOidcBody }> {
  const res = await app.inject({
    method: 'PUT',
    url: '/api/org/oidc',
    headers: { cookie: caller.cookie },
    payload: options.omitPassword || 'password' in payload ? payload : { ...payload, password: USER_PASSWORD },
  })
  return { status: res.statusCode, body: res.json() as OrgOidcBody }
}

beforeEach(async () => {
  db = await createTestDb()
  app = await buildApp()
  resetRateLimits()
})

afterEach(async () => {
  await app.close()
})

describe('GET/PUT /api/org/oidc', () => {
  it('defaults are all null/empty, and a PUT round-trips', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')

    const get = await app.inject({
      method: 'GET',
      url: '/api/org/oidc',
      headers: { cookie: owner.cookie },
    })
    expect(get.statusCode).toBe(200)
    const initial = (get.json() as OrgOidcBody).settings
    expect(initial?.orgId).toBe(owner.orgId)
    expect(initial?.issuer).toBeNull()
    expect(initial?.defaultRole).toBeNull()
    expect(initial?.groupRoleMapping).toEqual([])
    expect(initial?.updatedAt).toBeNull()

    const { status, body } = await putSettings(owner, {
      issuer: 'https://idp.example.com/realms/acme',
      defaultRole: 'admin',
      groupRoleMapping: [
        { group: 'overseeker-admins', role: 'admin' },
        { group: 'overseeker-owners', role: 'owner' },
      ],
    })
    expect(status).toBe(200)
    expect(body.settings?.issuer).toBe('https://idp.example.com/realms/acme')
    expect(body.settings?.defaultRole).toBe('admin')
    expect(body.settings?.groupRoleMapping).toHaveLength(2)
    expect(body.settings?.updatedAt).not.toBeNull()

    const again = await app.inject({
      method: 'GET',
      url: '/api/org/oidc',
      headers: { cookie: owner.cookie },
    })
    expect((again.json() as OrgOidcBody).settings?.issuer).toBe(
      'https://idp.example.com/realms/acme',
    )
  })

  it('rejects a non-URL issuer, an unknown role, and more than 50 mappings', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')

    const badIssuer = await putSettings(owner, { issuer: 'not-a-url' })
    expect(badIssuer.status).toBe(400)

    const badRole = await putSettings(owner, { defaultRole: 'superuser' })
    expect(badRole.status).toBe(400)

    const tooMany: GroupRoleMapping[] = Array.from(
      { length: MAX_GROUP_ROLE_MAPPINGS + 1 },
      (_, i) => ({ group: `group-${i}`, role: 'member' as const }),
    )
    const tooBig = await putSettings(owner, { groupRoleMapping: tooMany })
    expect(tooBig.status).toBe(400)

    // Nothing was saved by the failed PUTs.
    const get = await app.inject({
      method: 'GET',
      url: '/api/org/oidc',
      headers: { cookie: owner.cookie },
    })
    expect((get.json() as OrgOidcBody).settings?.issuer).toBeNull()
  })

  it('members get 403; updates are audited with field names only', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const member = await registerUser('member@example.com', 'Member')
    await joinOrg(member, owner.orgId, 'member')

    const forbidden = await putSettings(member, { defaultRole: 'admin' })
    expect(forbidden.status).toBe(403)
    const getForbidden = await app.inject({
      method: 'GET',
      url: '/api/org/oidc',
      headers: { cookie: member.cookie },
    })
    expect(getForbidden.statusCode).toBe(403)

    await putSettings(owner, { issuer: 'https://idp.example.com/', defaultRole: 'member' })
    const rows = await db.all<{ action: string; metadata_json: string | null }>(
      'SELECT action, metadata_json FROM audit_events WHERE org_id = $1 AND action = $2',
      [owner.orgId, AUDIT_ACTIONS.orgOidcUpdate],
    )
    expect(rows).toHaveLength(1)
    const metadata = JSON.parse(rows[0].metadata_json ?? '{}') as { changed?: string[] }
    expect(metadata.changed).toContain('issuer')
    expect(metadata.changed).toContain('defaultRole')
  })

  it('refuses session-only PUT without fresh re-authentication', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const refused = await putSettings(
      owner,
      { issuer: 'https://idp.example.com/', defaultRole: 'admin' },
      { omitPassword: true },
    )
    expect(refused.status).toBe(401)
    const get = await app.inject({
      method: 'GET',
      url: '/api/org/oidc',
      headers: { cookie: owner.cookie },
    })
    expect((get.json() as OrgOidcBody).settings?.issuer).toBeNull()
  })
})

describe('org-oidc helpers', () => {
  it('groupsFromClaims reads an array or a space-separated string', () => {
    expect(groupsFromClaims({ groups: ['a', 'b'] })).toEqual(['a', 'b'])
    expect(groupsFromClaims({ groups: 'a b  c' })).toEqual(['a', 'b', 'c'])
    expect(groupsFromClaims({ groups: 'a' })).toEqual(['a'])
    expect(groupsFromClaims({})).toEqual([])
    expect(groupsFromClaims({ groups: 42 })).toEqual([])
    expect(groupsFromClaims({ groups: ['a', 7, null] })).toEqual(['a'])
  })

  it('resolveSsoRoleForGroups picks the highest-privilege match, else the default', () => {
    const settings: OrgOidcSettings = {
      orgId: 'org-1',
      issuer: null,
      defaultRole: 'member',
      groupRoleMapping: [
        { group: 'admins', role: 'admin' },
        { group: 'owners', role: 'owner' },
      ],
      updatedAt: null,
    }
    expect(resolveSsoRoleForGroups(settings, ['admins'])).toBe('admin')
    expect(resolveSsoRoleForGroups(settings, ['owners', 'admins'])).toBe('owner')
    expect(resolveSsoRoleForGroups(settings, ['nobody'])).toBe('member')
    expect(resolveSsoRoleForGroups({ ...settings, defaultRole: 'admin' }, [])).toBe('admin')
    expect(resolveSsoRoleForGroups({ ...settings, groupRoleMapping: [] }, ['admins'])).toBe(
      'member',
    )
    expect(resolveSsoRoleForGroups({ ...settings, defaultRole: null }, ['nobody'])).toBeNull()
  })

  it('issuerMatchesOrg treats a null issuer as any issuer', () => {
    const open: OrgOidcSettings = {
      orgId: 'org-1',
      issuer: null,
      defaultRole: null,
      groupRoleMapping: [],
      updatedAt: null,
    }
    expect(issuerMatchesOrg(open, 'https://anything.example.com')).toBe(true)
    const guarded: OrgOidcSettings = { ...open, issuer: 'https://idp.example.com/' }
    expect(issuerMatchesOrg(guarded, 'https://idp.example.com/')).toBe(true)
    expect(issuerMatchesOrg(guarded, 'https://other.example.com/')).toBe(false)
  })
})
