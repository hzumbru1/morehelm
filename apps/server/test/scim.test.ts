import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { SSO_ONLY_PASSWORD_HASH } from '../src/auth.js'
import { createComputerUseRegistry } from '../src/computer-use.js'
import { saveOrgOidcSettings } from '../src/org-oidc.js'

async function registerUser(
  app: FastifyInstance,
  input: { email: string; password: string; name: string },
): Promise<{ cookie: string; userId: string; orgId: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: input,
  })
  expect(res.statusCode).toBe(200)
  const cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { cookie, userId: body.user.id, orgId: body.org.id }
}

describe('SCIM 2.0 provisioning & deprovisioning (#18)', () => {
  it('supports token lifecycle, RFC 7643/7644 Users & Groups, session revocation on deprovision, last-owner guard, and org isolation', async () => {
    const prevAllowReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const orgA = await registerUser(app, {
        email: 'owner-a@scim.test',
        password: 'password123456',
        name: 'Owner A',
      })
      const orgB = await registerUser(app, {
        email: 'owner-b@scim.test',
        password: 'password123456',
        name: 'Owner B',
      })

      // Plain member in Org A cannot manage SCIM tokens (403)
      const createMemberRes = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: orgA.cookie },
        payload: {
          email: 'member-a@scim.test',
          name: 'Member A',
          password: 'password123456',
          role: 'member',
        },
      })
      expect(createMemberRes.statusCode).toBe(200)
      const memberALogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'member-a@scim.test', password: 'password123456' },
      })
      expect(memberALogin.statusCode).toBe(200)
      const memberACookie = memberALogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
      const memberAId = (memberALogin.json() as { user: { id: string } }).user.id

      const memberTokenAttempt = await app.inject({
        method: 'POST',
        url: '/api/org/scim/tokens',
        headers: { cookie: memberACookie },
        payload: { name: 'Should fail', password: 'password123456' },
      })
      expect(memberTokenAttempt.statusCode).toBe(403)

      // Owner A creates a SCIM bearer token (plaintext returned once)
      const tokenARes = await app.inject({
        method: 'POST',
        url: '/api/org/scim/tokens',
        headers: { cookie: orgA.cookie },
        payload: { name: 'Okta Prod', password: 'password123456' },
      })
      expect(tokenARes.statusCode).toBe(201)
      const tokenABody = tokenARes.json() as {
        token: { id: string; name: string; tokenPrefix: string }
        bearerToken: string
      }
      expect(tokenABody.bearerToken).toMatch(/^ovk_scim_/)
      const authA = { authorization: `Bearer ${tokenABody.bearerToken}` }

      // List tokens never returns plaintext bearerToken
      const listTokensRes = await app.inject({
        method: 'GET',
        url: '/api/org/scim/tokens',
        headers: { cookie: orgA.cookie },
      })
      expect(listTokensRes.statusCode).toBe(200)
      expect(listTokensRes.body).not.toContain(tokenABody.bearerToken)

      // Owner B creates a separate SCIM token for isolation tests
      const tokenBRes = await app.inject({
        method: 'POST',
        url: '/api/org/scim/tokens',
        headers: { cookie: orgB.cookie },
        payload: { name: 'Entra Org B', password: 'password123456' },
      })
      expect(tokenBRes.statusCode).toBe(201)
      const authB = {
        authorization: `Bearer ${(tokenBRes.json() as { bearerToken: string }).bearerToken}`,
      }

      // Missing/invalid token → 401 SCIM Error
      const unauthRes = await app.inject({ method: 'GET', url: '/api/scim/v2/Users' })
      expect(unauthRes.statusCode).toBe(401)
      expect(unauthRes.json().schemas).toContain('urn:ietf:params:scim:api:messages:2.0:Error')

      // Discovery endpoints
      const spcRes = await app.inject({
        method: 'GET',
        url: '/api/scim/v2/ServiceProviderConfig',
        headers: authA,
      })
      expect(spcRes.statusCode).toBe(200)
      expect(spcRes.headers['content-type']).toContain('application/scim+json')
      expect(spcRes.json().patch.supported).toBe(true)
      expect(spcRes.json().filter.supported).toBe(true)

      const rtRes = await app.inject({
        method: 'GET',
        url: '/api/scim/v2/ResourceTypes',
        headers: authA,
      })
      expect(rtRes.statusCode).toBe(200)
      expect(rtRes.json().totalResults).toBe(2)

      // Provision a new user via SCIM using application/scim+json (Okta/Entra Content-Type)
      const createUserRes = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { ...authA, 'content-type': 'application/scim+json; charset=utf-8' },
        payload: JSON.stringify({
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
          externalId: 'idp-user-42',
          userName: 'alice@scim.test',
          name: { givenName: 'Alice', familyName: 'Zephyr' },
          emails: [{ value: 'alice@scim.test', primary: true }],
          active: true,
        }),
      })
      expect(createUserRes.statusCode).toBe(201)
      const alice = createUserRes.json() as {
        id: string
        userName: string
        displayName: string
        externalId: string
        active: boolean
      }
      expect(alice.userName).toBe('alice@scim.test')
      expect(alice.displayName).toBe('Alice Zephyr')
      expect(alice.externalId).toBe('idp-user-42')
      expect(alice.active).toBe(true)

      // Duplicate user in same org → 409 uniqueness
      const dupRes = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          userName: 'alice@scim.test',
          displayName: 'Alice Duplicate',
        }),
      })
      expect(dupRes.statusCode).toBe(409)

      // Filter by userName and externalId
      const filterRes = await app.inject({
        method: 'GET',
        url: `/api/scim/v2/Users?filter=${encodeURIComponent('userName eq "alice@scim.test"')}`,
        headers: authA,
      })
      expect(filterRes.statusCode).toBe(200)
      expect(filterRes.json().totalResults).toBe(1)
      expect(filterRes.json().Resources[0].id).toBe(alice.id)

      // Cross-org isolation: Org B cannot read or patch Alice
      const crossRead = await app.inject({
        method: 'GET',
        url: `/api/scim/v2/Users/${alice.id}`,
        headers: authB,
      })
      expect(crossRead.statusCode).toBe(404)

      // PUT updates displayName
      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/scim/v2/Users/${alice.id}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          userName: 'alice@scim.test',
          displayName: 'Alice Updated',
          externalId: 'idp-user-42',
          active: true,
        }),
      })
      expect(putRes.statusCode).toBe(200)
      expect(putRes.json().displayName).toBe('Alice Updated')

      // SCIM Groups + mappedRole promotion to admin
      const groupRes = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Groups',
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
          displayName: 'Platform Admins',
          externalId: 'idp-grp-admins',
          members: [{ value: alice.id }],
        }),
      })
      expect(groupRes.statusCode).toBe(201)
      const groupId = (groupRes.json() as { id: string }).id

      // Org admin maps SCIM group to 'admin' role → Alice becomes admin
      const mapGroupRes = await app.inject({
        method: 'PATCH',
        url: `/api/org/scim/groups/${groupId}`,
        headers: { cookie: orgA.cookie },
        payload: { mappedRole: 'admin' },
      })
      expect(mapGroupRes.statusCode).toBe(200)

      const membersAfterPromote = await app.inject({
        method: 'GET',
        url: '/api/members',
        headers: { cookie: orgA.cookie },
      })
      const aliceMember = (
        membersAfterPromote.json() as { members: Array<{ userId: string; role: string }> }
      ).members.find((m) => m.userId === alice.id)
      expect(aliceMember?.role).toBe('admin')

      // PATCH Group remove member (Entra-style path filter) → Alice demotes back to member
      const patchGroupRemove = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Groups/${groupId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'remove', path: `members[value eq "${alice.id}"]` }],
        }),
      })
      expect(patchGroupRemove.statusCode).toBe(200)
      expect(patchGroupRemove.json().members).toHaveLength(0)

      const membersAfterDemote = await app.inject({
        method: 'GET',
        url: '/api/members',
        headers: { cookie: orgA.cookie },
      })
      const aliceAfterDemote = (
        membersAfterDemote.json() as { members: Array<{ userId: string; role: string }> }
      ).members.find((m) => m.userId === alice.id)
      expect(aliceAfterDemote?.role).toBe('member')

      // Last-owner guard: cannot deactivate or delete the sole owner of Org A (409)
      const deactivateOwner = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${orgA.userId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'Replace', path: 'active', value: 'False' }],
        }),
      })
      expect(deactivateOwner.statusCode).toBe(409)

      // Deprovision Member A via Entra-style PATCH active="False" → revokes active session immediately!
      const memberBeforeDeprov = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: memberACookie },
      })
      expect(memberBeforeDeprov.statusCode).toBe(200)

      const deprovPatch = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${memberAId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'Replace', path: 'active', value: 'False' }],
        }),
      })
      expect(deprovPatch.statusCode).toBe(200)
      expect(deprovPatch.json().active).toBe(false)

      const memberAfterDeprov = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: memberACookie },
      })
      expect(memberAfterDeprov.statusCode).toBe(401)

      // DELETE Alice via SCIM → 204 and gone from Users
      const delAlice = await app.inject({
        method: 'DELETE',
        url: `/api/scim/v2/Users/${alice.id}`,
        headers: authA,
      })
      expect(delAlice.statusCode).toBe(204)

      const getDeletedAlice = await app.inject({
        method: 'GET',
        url: `/api/scim/v2/Users/${alice.id}`,
        headers: authA,
      })
      expect(getDeletedAlice.statusCode).toBe(404)

      // Revoking token immediately locks out SCIM calls (401)
      const revokeRes = await app.inject({
        method: 'DELETE',
        url: `/api/org/scim/tokens/${tokenABody.token.id}`,
        headers: { cookie: orgA.cookie },
      })
      expect(revokeRes.statusCode).toBe(200)

      const afterRevoke = await app.inject({
        method: 'GET',
        url: '/api/scim/v2/Users',
        headers: authA,
      })
      expect(afterRevoke.statusCode).toBe(401)

      // Audit log captured SCIM lifecycle without leaking bearerToken
      const auditRes = await app.inject({
        method: 'GET',
        url: '/api/audit?limit=50',
        headers: { cookie: orgA.cookie },
      })
      expect(auditRes.statusCode).toBe(200)
      expect(auditRes.body).not.toContain(tokenABody.bearerToken)
      const actions = (auditRes.json() as { events: Array<{ action: string }> }).events.map(
        (e) => e.action,
      )
      expect(actions).toContain('scim.token.create')
      expect(actions).toContain('scim.user.provision')
      expect(actions).toContain('scim.user.deprovision')
      expect(actions).toContain('scim.group.create')
      expect(actions).toContain('scim.token.revoke')
    } finally {
      if (prevAllowReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevAllowReg
      await app.close()
      await db.close()
    }
  })

  it('prevents OIDC group-name privilege escalation (#3) and demotes when unmapping or deleting the last admin SCIM group (NEW-8)', async () => {
    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const owner = await registerUser(app, {
        email: 'owner-roles@scim.test',
        password: 'password123456',
        name: 'Owner',
      })
      const tokenRes = await app.inject({
        method: 'POST',
        url: '/api/org/scim/tokens',
        headers: { cookie: owner.cookie },
        payload: { name: 'SCIM Role Sync', password: 'password123456' },
      })
      const auth = {
        authorization: `Bearer ${(tokenRes.json() as { bearerToken: string }).bearerToken}`,
      }

      // Configure OIDC groupRoleMapping for "Corp Admins" -> admin
      await saveOrgOidcSettings(db, owner.orgId, {
        groupRoleMapping: [{ group: 'Corp Admins', role: 'admin' }],
      })

      // Provision Bob (member) via SCIM and Carol (manually promoted admin)
      const bobCreate = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { ...auth, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ userName: 'bob@scim.test', displayName: 'Bob' }),
      })
      expect(bobCreate.statusCode).toBe(201)
      const bobId = (bobCreate.json() as { id: string }).id

      const carolCreate = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: owner.cookie },
        payload: {
          email: 'carol@scim.test',
          name: 'Carol',
          password: 'password123456',
          role: 'admin',
        },
      })
      expect(carolCreate.statusCode).toBe(200)
      const carolId = (carolCreate.json() as { userId: string }).userId

      // SCIM creates a group with the exact OIDC admin group name "Corp Admins"
      // containing Bob & Carol -> Bob MUST stay 'member' (#3) and manual admin Carol stays 'admin'.
      const groupRes = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Groups',
        headers: { ...auth, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          displayName: 'Corp Admins',
          members: [{ value: bobId }, { value: carolId }],
        }),
      })
      expect(groupRes.statusCode).toBe(201)
      const groupId = (groupRes.json() as { id: string }).id

      const roleOf = async (uid: string) =>
        (
          await db.get<{ role: string }>(
            'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
            [owner.orgId, uid],
          )
        )?.role

      expect(await roleOf(bobId)).toBe('member')
      expect(await roleOf(carolId)).toBe('admin')

      // Org admin explicitly maps SCIM group -> 'admin' -> Bob promoted to 'admin'
      const mapAdmin = await app.inject({
        method: 'PATCH',
        url: `/api/org/scim/groups/${groupId}`,
        headers: { cookie: owner.cookie },
        payload: { mappedRole: 'admin' },
      })
      expect(mapAdmin.statusCode).toBe(200)
      expect(await roleOf(bobId)).toBe('admin')

      // Unmapping the ONLY admin-mapped SCIM group demotes Bob back to 'member' (NEW-8)
      const unmap = await app.inject({
        method: 'PATCH',
        url: `/api/org/scim/groups/${groupId}`,
        headers: { cookie: owner.cookie },
        payload: { mappedRole: null },
      })
      expect(unmap.statusCode).toBe(200)
      expect(await roleOf(bobId)).toBe('member')

      // Re-map to 'admin', then DELETE the ONLY admin-mapped group via SCIM -> demotes Bob (NEW-8)
      await app.inject({
        method: 'PATCH',
        url: `/api/org/scim/groups/${groupId}`,
        headers: { cookie: owner.cookie },
        payload: { mappedRole: 'admin' },
      })
      expect(await roleOf(bobId)).toBe('admin')

      const delGroup = await app.inject({
        method: 'DELETE',
        url: `/api/scim/v2/Groups/${groupId}`,
        headers: auth,
      })
      expect(delGroup.statusCode).toBe(204)
      expect(await roleOf(bobId)).toBe('member')
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('supports reversible SCIM deprovisioning via PATCH/PUT/POST while blocking cross-org hijacking (#8)', async () => {
    const prevAllowReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const orgA = await registerUser(app, {
        email: 'owner-rev-a@scim.test',
        password: 'password123456',
        name: 'Owner A',
      })
      const orgB = await registerUser(app, {
        email: 'owner-rev-b@scim.test',
        password: 'password123456',
        name: 'Owner B',
      })
      const authA = {
        authorization: `Bearer ${(
          (
            await app.inject({
              method: 'POST',
              url: '/api/org/scim/tokens',
              headers: { cookie: orgA.cookie },
              payload: { name: 'Org A Token', password: 'password123456' },
            })
          ).json() as { bearerToken: string }
        ).bearerToken}`,
      }
      const authB = {
        authorization: `Bearer ${(
          (
            await app.inject({
              method: 'POST',
              url: '/api/org/scim/tokens',
              headers: { cookie: orgB.cookie },
              payload: { name: 'Org B Token', password: 'password123456' },
            })
          ).json() as { bearerToken: string }
        ).bearerToken}`,
      }

      // Provision Diana in Org A
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          userName: 'diana@scim.test',
          displayName: 'Diana',
          externalId: 'idp-diana',
        }),
      })
      expect(createRes.statusCode).toBe(201)
      const dianaId = (createRes.json() as { id: string }).id

      // 1. Soft-deactivate via PATCH active="False" -> still visible in GET /Users & /Users/:id as active:false
      const deactivatePatch = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${dianaId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'replace', path: 'active', value: 'False' }],
        }),
      })
      expect(deactivatePatch.statusCode).toBe(200)
      expect(deactivatePatch.json().active).toBe(false)

      const getInactive = await app.inject({
        method: 'GET',
        url: `/api/scim/v2/Users/${dianaId}`,
        headers: authA,
      })
      expect(getInactive.statusCode).toBe(200)
      expect(getInactive.json().active).toBe(false)

      const filterInactive = await app.inject({
        method: 'GET',
        url: `/api/scim/v2/Users?filter=${encodeURIComponent('userName eq "diana@scim.test"')}`,
        headers: authA,
      })
      expect(filterInactive.statusCode).toBe(200)
      expect(filterInactive.json().totalResults).toBe(1)
      expect(filterInactive.json().Resources[0].active).toBe(false)

      // Cross-org safety: Org B cannot hijack Org A's soft-deactivated user via POST /Users
      const hijackSoft = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { ...authB, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ userName: 'diana@scim.test', displayName: 'Hijack' }),
      })
      expect(hijackSoft.statusCode).toBe(409)

      // 2. Reactivate via PATCH active="True"
      const reactivatePatch = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${dianaId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'replace', path: 'active', value: 'True' }],
        }),
      })
      expect(reactivatePatch.statusCode).toBe(200)
      expect(reactivatePatch.json().active).toBe(true)
      expect(
        await db.get('SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2', [
          orgA.orgId,
          dianaId,
        ]),
      ).toEqual({ role: 'member' })

      // 3. Deactivate then reactivate via PUT active: true
      await app.inject({
        method: 'PUT',
        url: `/api/scim/v2/Users/${dianaId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ userName: 'diana@scim.test', displayName: 'Diana', active: false }),
      })
      const reactivatePut = await app.inject({
        method: 'PUT',
        url: `/api/scim/v2/Users/${dianaId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ userName: 'diana@scim.test', displayName: 'Diana Back', active: true }),
      })
      expect(reactivatePut.statusCode).toBe(200)
      expect(reactivatePut.json().active).toBe(true)
      expect(reactivatePut.json().displayName).toBe('Diana Back')

      // 4. Hard DELETE -> GET returns 404 -> POST /Users with same email reactivates in place (same id)
      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/scim/v2/Users/${dianaId}`,
        headers: authA,
      })
      expect(delRes.statusCode).toBe(204)
      expect(
        (await app.inject({ method: 'GET', url: `/api/scim/v2/Users/${dianaId}`, headers: authA }))
          .statusCode,
      ).toBe(404)

      // Org B STILL cannot hijack Org A's hard-deleted user
      const hijackHard = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { ...authB, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ userName: 'diana@scim.test', displayName: 'Hijack' }),
      })
      expect(hijackHard.statusCode).toBe(409)

      const reprovision = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          userName: 'diana@scim.test',
          displayName: 'Diana Reprovisioned',
          externalId: 'idp-diana-2',
        }),
      })
      expect(reprovision.statusCode).toBe(201)
      expect(reprovision.json().id).toBe(dianaId)
      expect(reprovision.json().active).toBe(true)
      expect(reprovision.json().externalId).toBe('idp-diana-2')
    } finally {
      if (prevAllowReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevAllowReg
      await app.close()
      await db.close()
    }
  })

  it('enforces group member-array size caps (#21), User.roles demotion-only semantics (#22), SSO-only hash (NEW-7), email guards (NEW-9), and PATCH edge cases (NEW-25)', async () => {
    const prevAllowReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      // orgA owner is instance_admin; orgB owner is a non-instance-admin sole workspace owner
      const orgA = await registerUser(app, {
        email: 'inst-owner-a@scim.test',
        password: 'password123456',
        name: 'Inst Owner A',
      })
      const orgB = await registerUser(app, {
        email: 'sole-owner-b@scim.test',
        password: 'password123456',
        name: 'Sole Owner B',
      })
      const authA = {
        authorization: `Bearer ${(
          (
            await app.inject({
              method: 'POST',
              url: '/api/org/scim/tokens',
              headers: { cookie: orgA.cookie },
              payload: { name: 'Org A', password: 'password123456' },
            })
          ).json() as { bearerToken: string }
        ).bearerToken}`,
      }
      const authB = {
        authorization: `Bearer ${(
          (
            await app.inject({
              method: 'POST',
              url: '/api/org/scim/tokens',
              headers: { cookie: orgB.cookie },
              payload: { name: 'Org B', password: 'password123456' },
            })
          ).json() as { bearerToken: string }
        ).bearerToken}`,
      }

      // #22: POST /Users rejects admin/owner roles with 400 mutability
      for (const roleVal of ['admin', 'owner']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/scim/v2/Users',
          headers: { ...authA, 'content-type': 'application/scim+json' },
          payload: JSON.stringify({
            userName: `bad-${roleVal}@scim.test`,
            roles: [{ value: roleVal }],
          }),
        })
        expect(res.statusCode).toBe(400)
        expect(res.json().scimType).toBe('mutability')
      }

      // NEW-7: POST /Users stores SSO_ONLY_PASSWORD_HASH
      const eveCreate = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          userName: 'eve@scim.test',
          displayName: 'Eve',
          roles: [{ value: 'member' }],
        }),
      })
      expect(eveCreate.statusCode).toBe(201)
      const eveId = (eveCreate.json() as { id: string }).id
      const eveHash = await db.get<{ password_hash: string }>(
        'SELECT password_hash FROM users WHERE id = $1',
        [eveId],
      )
      expect(eveHash?.password_hash).toBe(SSO_ONLY_PASSWORD_HASH)

      // #22: PUT/PATCH cannot promote member -> admin (400 mutability)
      const promotePut = await app.inject({
        method: 'PUT',
        url: `/api/scim/v2/Users/${eveId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          userName: 'eve@scim.test',
          displayName: 'Eve',
          roles: [{ value: 'admin' }],
        }),
      })
      expect(promotePut.statusCode).toBe(400)
      expect(promotePut.json().scimType).toBe('mutability')

      const promotePatch = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${eveId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'replace', path: 'roles', value: [{ value: 'admin' }] }],
        }),
      })
      expect(promotePatch.statusCode).toBe(400)
      expect(promotePatch.json().scimType).toBe('mutability')

      // #22: PUT/PATCH CAN demote admin -> member (and audits roleChanged)
      await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
        'admin',
        orgA.orgId,
        eveId,
      ])
      const demotePut = await app.inject({
        method: 'PUT',
        url: `/api/scim/v2/Users/${eveId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          userName: 'eve@scim.test',
          displayName: 'Eve',
          roles: [{ value: 'member' }],
        }),
      })
      expect(demotePut.statusCode).toBe(200)
      expect(
        (await db.get<{ role: string }>('SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2', [
          orgA.orgId,
          eveId,
        ]))?.role,
      ).toBe('member')

      await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
        'admin',
        orgA.orgId,
        eveId,
      ])
      const demotePatch = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${eveId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'replace', path: 'roles', value: [{ value: 'member' }] }],
        }),
      })
      expect(demotePatch.statusCode).toBe(200)
      expect(
        (await db.get<{ role: string }>('SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2', [
          orgA.orgId,
          eveId,
        ]))?.role,
      ).toBe('member')

      // #22: Modifying owner role returns 409
      const demoteOwner = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${orgA.userId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'replace', path: 'roles', value: [{ value: 'member' }] }],
        }),
      })
      expect(demoteOwner.statusCode).toBe(409)

      // NEW-9: Email mutation refused on instance_admin (403) and sole workspace owner (409)
      const instEmailPut = await app.inject({
        method: 'PUT',
        url: `/api/scim/v2/Users/${orgA.userId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ userName: 'hijacked-inst@scim.test', displayName: 'Inst Owner A' }),
      })
      expect(instEmailPut.statusCode).toBe(403)

      const instEmailPatch = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${orgA.userId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'replace', path: 'userName', value: 'hijacked-inst@scim.test' }],
        }),
      })
      expect(instEmailPatch.statusCode).toBe(403)

      const ownerEmailPatch = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${orgB.userId}`,
        headers: { ...authB, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'replace', path: 'userName', value: 'hijacked-owner@scim.test' }],
        }),
      })
      expect(ownerEmailPatch.statusCode).toBe(409)

      // NEW-25: PATCH emails[type eq "home"].value does NOT overwrite primary email; work/primary DO
      const homeEmailPatch = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${eveId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [
            { op: 'replace', path: 'emails[type eq "home"].value', value: 'eve-home@scim.test' },
          ],
        }),
      })
      expect(homeEmailPatch.statusCode).toBe(200)
      expect(homeEmailPatch.json().userName).toBe('eve@scim.test')

      const workEmailPatch = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${eveId}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [
            { op: 'replace', path: 'emails[type eq "work"].value', value: 'eve-work@scim.test' },
          ],
        }),
      })
      expect(workEmailPatch.statusCode).toBe(200)
      expect(workEmailPatch.json().userName).toBe('eve-work@scim.test')

      // #21: Oversized member arrays (> 1000) rejected with 400 tooMany on POST/PUT/PATCH Groups
      const tooManyMembers = Array.from({ length: 1001 }, (_, i) => ({ value: `fake-${i}` }))
      const postTooMany = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Groups',
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ displayName: 'Huge', members: tooManyMembers }),
      })
      expect(postTooMany.statusCode).toBe(400)
      expect(postTooMany.json().scimType).toBe('tooMany')

      const g1Res = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Groups',
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ displayName: 'Alpha', members: [{ value: eveId }] }),
      })
      expect(g1Res.statusCode).toBe(201)
      const g1Id = (g1Res.json() as { id: string }).id

      const g2Res = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Groups',
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ displayName: 'Beta', members: [] }),
      })
      expect(g2Res.statusCode).toBe(201)
      const g2Id = (g2Res.json() as { id: string }).id

      const putTooMany = await app.inject({
        method: 'PUT',
        url: `/api/scim/v2/Groups/${g1Id}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({ displayName: 'Alpha', members: tooManyMembers }),
      })
      expect(putTooMany.statusCode).toBe(400)
      expect(putTooMany.json().scimType).toBe('tooMany')

      const patchTooMany = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Groups/${g1Id}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [
            { op: 'add', path: 'members', value: tooManyMembers.slice(0, 600) },
            { op: 'add', path: 'members', value: tooManyMembers.slice(600) },
          ],
        }),
      })
      expect(patchTooMany.statusCode).toBe(400)
      expect(patchTooMany.json().scimType).toBe('tooMany')

      // NEW-25: PATCH Group displayName collision (case-insensitive) -> 409 uniqueness
      const renameCollision = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Groups/${g2Id}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'replace', path: 'displayName', value: 'alpha' }],
        }),
      })
      expect(renameCollision.statusCode).toBe(409)
      expect(renameCollision.json().scimType).toBe('uniqueness')

      // NEW-25: PATCH Group remove members with value: [] does NOT wipe; value: undefined DOES
      const emptyRemove = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Groups/${g1Id}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'remove', path: 'members', value: [] }],
        }),
      })
      expect(emptyRemove.statusCode).toBe(200)
      expect(emptyRemove.json().members).toHaveLength(1)

      const fullWipe = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Groups/${g1Id}`,
        headers: { ...authA, 'content-type': 'application/scim+json' },
        payload: JSON.stringify({
          Operations: [{ op: 'remove', path: 'members' }],
        }),
      })
      expect(fullWipe.statusCode).toBe(200)
      expect(fullWipe.json().members).toHaveLength(0)
    } finally {
      if (prevAllowReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevAllowReg
      await app.close()
      await db.close()
    }
  })

  it('cleans org-scoped personal tables, skill settings, and live computer-use grants on SCIM deprovision without harming other orgs (#30, NEW-6)', async () => {
    const prevAllowReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    const db = await createTestDb()
    const computerUse = createComputerUseRegistry()
    const app = buildApp(db, {
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
      computerUse,
    })
    await app.ready()

    try {
      const orgA = await registerUser(app, {
        email: 'owner-clean-a@scim.test',
        password: 'password123456',
        name: 'Owner A',
      })
      const orgB = await registerUser(app, {
        email: 'owner-clean-b@scim.test',
        password: 'password123456',
        name: 'Owner B',
      })
      const authA = {
        authorization: `Bearer ${(
          (
            await app.inject({
              method: 'POST',
              url: '/api/org/scim/tokens',
              headers: { cookie: orgA.cookie },
              payload: { name: 'Org A', password: 'password123456' },
            })
          ).json() as { bearerToken: string }
        ).bearerToken}`,
      }

      // Create Frank in Org A and also add him to Org B
      const frankCreate = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: orgA.cookie },
        payload: {
          email: 'frank@scim.test',
          name: 'Frank',
          password: 'password123456',
          role: 'member',
        },
      })
      expect(frankCreate.statusCode).toBe(200)
      const frankId = (frankCreate.json() as { userId: string }).userId
      await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        orgB.orgId,
        frankId,
        'member',
      ])
      const frankLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'frank@scim.test', password: 'password123456' },
      })
      const frankCookie = frankLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      const now = '2026-12-16T00:00:00Z'
      for (const orgId of [orgA.orgId, orgB.orgId]) {
        await db.run(
          `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, updated_at)
           VALUES ($1, $2, 'github', 'v1:sealed', $3)`,
          [orgId, frankId, now],
        )
        await db.run(
          `INSERT INTO user_memories (id, org_id, user_id, content, created_at, updated_at)
           VALUES ($1, $2, $3, 'prefers vim', $4, $4)`,
          [`mem-${orgId}`, orgId, frankId, now],
        )
        await db.run(
          `INSERT INTO user_memory_settings (org_id, user_id, enabled, auto_extract_enabled, updated_at)
           VALUES ($1, $2, 1, 0, $3)`,
          [orgId, frankId, now],
        )
        await db.run(
          `INSERT INTO user_instructions (org_id, user_id, instructions, response_style, updated_at)
           VALUES ($1, $2, 'be concise', 'concise', $3)`,
          [orgId, frankId, now],
        )
        await db.run(
          `INSERT INTO user_org_skill_settings (org_id, user_id, enabled, disabled_slugs_json, updated_at)
           VALUES ($1, $2, 1, '["old-skill"]', $3)`,
          [orgId, frankId, now],
        )
        await db.run(
          `INSERT INTO pairing_codes (id, org_id, code_hash, created_by, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, '2099-01-01T00:00:00Z')`,
          [`pc-${orgId}`, orgId, `hash-${orgId}`, frankId, now],
        )
        await db.run(
          `INSERT INTO saved_prompts (id, org_id, user_id, project_id, name, body, created_at, updated_at)
           VALUES ($1, $2, $3, NULL, 'private-prompt', 'hi', $4, $4)`,
          [`sp-${orgId}`, orgId, frankId, now],
        )
        await db.run(
          `INSERT INTO scheduled_tasks (id, org_id, user_id, name, prompt, harness, device_id, cron, timezone, enabled, next_run_at, created_at, updated_at)
           VALUES ($1, $2, $3, 'daily', 'run check', 'opencode', 'dev-1', '0 9 * * *', 'UTC', 1, '2099-01-01T09:00:00Z', $4, $4)`,
          [`st-${orgId}`, orgId, frankId, now],
        )
        await db.run(
          `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, status, created_at, expires_at)
           VALUES ($1, $2, 'c1', $3, 'dev-1', 'later', 'queued', $4, '2099-01-01T00:00:00Z')`,
          [`qp-${orgId}`, orgId, frankId, now],
        )
      }

      const grantA = computerUse.issueGrant({
        runId: 'run-test',
        orgId: orgA.orgId,
        userId: frankId,
        deviceId: 'dev-a',
        conversationId: 'conv-a',
        planMode: false,
      })
      const grantB = computerUse.issueGrant({
        runId: 'run-test',
        orgId: orgB.orgId,
        userId: frankId,
        deviceId: 'dev-b',
        conversationId: 'conv-b',
        planMode: false,
      })

      // Deprovision Frank from Org A via SCIM DELETE
      const delFrank = await app.inject({
        method: 'DELETE',
        url: `/api/scim/v2/Users/${frankId}`,
        headers: authA,
      })
      expect(delFrank.statusCode).toBe(204)

      // Org A personal data + skill settings + pairing codes + scheduled task + queued prompt + computer-use grant cleaned
      expect(
        await db.get('SELECT 1 FROM user_mcp_credentials WHERE org_id = $1 AND user_id = $2', [
          orgA.orgId,
          frankId,
        ]),
      ).toBeUndefined()
      expect(
        await db.get('SELECT 1 FROM user_memories WHERE org_id = $1 AND user_id = $2', [
          orgA.orgId,
          frankId,
        ]),
      ).toBeUndefined()
      expect(
        await db.get('SELECT 1 FROM user_memory_settings WHERE org_id = $1 AND user_id = $2', [
          orgA.orgId,
          frankId,
        ]),
      ).toBeUndefined()
      expect(
        await db.get('SELECT 1 FROM user_instructions WHERE org_id = $1 AND user_id = $2', [
          orgA.orgId,
          frankId,
        ]),
      ).toBeUndefined()
      expect(
        await db.get('SELECT 1 FROM user_org_skill_settings WHERE org_id = $1 AND user_id = $2', [
          orgA.orgId,
          frankId,
        ]),
      ).toBeUndefined()
      expect(
        await db.get('SELECT 1 FROM pairing_codes WHERE id = $1', [`pc-${orgA.orgId}`]),
      ).toBeUndefined()
      expect(
        await db.get('SELECT 1 FROM saved_prompts WHERE id = $1', [`sp-${orgA.orgId}`]),
      ).toBeUndefined()
      const taskA = await db.get<{ enabled: number; next_run_at: string | null }>(
        'SELECT enabled, next_run_at FROM scheduled_tasks WHERE id = $1',
        [`st-${orgA.orgId}`],
      )
      expect(taskA).toEqual({ enabled: 0, next_run_at: null })
      const qpA = await db.get<{ status: string }>(
        'SELECT status FROM queued_prompts WHERE id = $1',
        [`qp-${orgA.orgId}`],
      )
      expect(qpA?.status).toBe('failed')
      expect(computerUse.resolveGrant(grantA.token)).toBeNull()

      // Org B data, Org B computer-use grant, AND Frank's active session survive!
      expect(
        await db.get('SELECT 1 FROM user_mcp_credentials WHERE org_id = $1 AND user_id = $2', [
          orgB.orgId,
          frankId,
        ]),
      ).toBeDefined()
      expect(
        await db.get('SELECT 1 FROM user_org_skill_settings WHERE org_id = $1 AND user_id = $2', [
          orgB.orgId,
          frankId,
        ]),
      ).toBeDefined()
      expect(
        await db.get('SELECT 1 FROM pairing_codes WHERE id = $1', [`pc-${orgB.orgId}`]),
      ).toBeDefined()
      expect(
        await db.get<{ enabled: number }>('SELECT enabled FROM scheduled_tasks WHERE id = $1', [
          `st-${orgB.orgId}`,
        ]),
      ).toEqual({ enabled: 1 })
      expect(computerUse.resolveGrant(grantB.token)).not.toBeNull()
      expect(
        (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: frankCookie } }))
          .statusCode,
      ).toBe(200)
    } finally {
      if (prevAllowReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevAllowReg
      await app.close()
      await db.close()
    }
  })

  it('uses PUBLIC_URL origin for SCIM endpointUrl behind HTTPS reverse proxies', async () => {
    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()
    const prevPublicUrl = process.env.PUBLIC_URL
    try {
      process.env.PUBLIC_URL = 'https://hub.tailnet.example.ts.net/'
      const { cookie } = await registerUser(app, {
        email: 'scim-https@example.com',
        password: 'password123456',
        name: 'SCIM Admin',
      })
      const res = await app.inject({
        method: 'GET',
        url: '/api/org/scim/tokens',
        headers: { cookie, host: 'hub.tailnet.example.ts.net' },
      })
      expect(res.statusCode).toBe(200)
      expect((res.json() as { endpointUrl: string }).endpointUrl).toBe(
        'https://hub.tailnet.example.ts.net/api/scim/v2',
      )
    } finally {
      if (prevPublicUrl === undefined) delete process.env.PUBLIC_URL
      else process.env.PUBLIC_URL = prevPublicUrl
      await app.close()
      await db.close()
    }
  })
})
