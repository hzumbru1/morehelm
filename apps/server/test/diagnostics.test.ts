import { describe, expect, it } from 'vitest'
import type { OrgDiagnosticsReport } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { createTestDb } from './helpers/db.js'

describe('secret-free environment diagnostics endpoint (/api/org/diagnostics)', () => {
  it('enforces owner/admin RBAC, reports security checks accurately, and never leaks secrets', async () => {
    const prevKey = process.env.INSTANCE_SECRET_KEY
    const secretVal = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    process.env.INSTANCE_SECRET_KEY = secretVal

    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      // Anonymous -> 401
      const anon = await app.inject({ method: 'GET', url: '/api/org/diagnostics' })
      expect(anon.statusCode).toBe(401)

      // Register owner + plain member
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'owner@diag.test', password: 'password123456', name: 'Owner' },
      })
      expect(reg.statusCode).toBe(200)
      const ownerCookie = reg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: ownerCookie },
        payload: {
          email: 'member@diag.test',
          name: 'Member',
          password: 'password123456',
          role: 'member',
        },
      })
      const memLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'member@diag.test', password: 'password123456' },
      })
      const memberCookie = memLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // Member -> 403
      const memRes = await app.inject({
        method: 'GET',
        url: '/api/org/diagnostics',
        headers: { cookie: memberCookie },
      })
      expect(memRes.statusCode).toBe(403)

      // Owner -> 200 with structured report + AI advisor prompt, zero secrets leaked
      const ownerRes = await app.inject({
        method: 'GET',
        url: '/api/org/diagnostics',
        headers: { cookie: ownerCookie },
      })
      expect(ownerRes.statusCode).toBe(200)
      expect(ownerRes.body).not.toContain(secretVal)
      // Typed as the shared report on purpose: this is the shape web
      // consumers compile against, so it has to describe both scopes (#76).
      const body = ownerRes.json() as OrgDiagnosticsReport
      expect(body.scope).toBe('instance')
      expect(typeof body.nodeVersion).toBe('string')
      expect(body.databaseDriver).toBe('pglite')
      expect(body.posture?.instanceSecretKeyValid).toBe(true)
      expect(body.workspace.memberCount).toBe(2)
      expect(body.workspace.ownerCount).toBe(1)
      expect(body.checks.find((c) => c.id === 'instance_secret_key')?.severity).toBe('ok')
      expect(body.aiAdvisorPrompt).toContain('security & DevOps advisor')
    } finally {
      if (prevKey === undefined) delete process.env.INSTANCE_SECRET_KEY
      else process.env.INSTANCE_SECRET_KEY = prevKey
      await app.close()
      await db.close()
    }
  })

  it('scopes non-instance-admin workspace owners to workspace-only diagnostics and lets instance admins who are plain org members inspect instance scope (NEW-30)', async () => {
    const prevKey = process.env.INSTANCE_SECRET_KEY
    const prevAllowReg = process.env[ALLOW_REGISTRATION_ENV]
    const secretVal = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    process.env.INSTANCE_SECRET_KEY = secretVal
    process.env[ALLOW_REGISTRATION_ENV] = 'true'

    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      // First registered user is automatically an instance_admin
      const firstReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'inst-admin@diag.test', password: 'password123456', name: 'Instance Admin' },
      })
      expect(firstReg.statusCode).toBe(200)
      const instAdminUserId = (firstReg.json() as { user: { id: string } }).user.id
      const instAdminOrgId = (firstReg.json() as { org: { id: string } }).org.id

      // Second registered user owns Org B, NOT an instance_admin
      const secondReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'org-b-owner@diag.test', password: 'password123456', name: 'Org B Owner' },
      })
      expect(secondReg.statusCode).toBe(200)
      const orgBOwnerCookie = secondReg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // Workspace-only owner receives scope: 'workspace' with NO host-level fields/checks
      const wsRes = await app.inject({
        method: 'GET',
        url: '/api/org/diagnostics',
        headers: { cookie: orgBOwnerCookie },
      })
      expect(wsRes.statusCode).toBe(200)
      expect(wsRes.body).not.toContain(secretVal)
      const wsBody = wsRes.json() as OrgDiagnosticsReport
      expect(wsBody.scope).toBe('workspace')
      expect(wsBody.nodeVersion).toBeUndefined()
      expect(wsBody.databaseDriver).toBeUndefined()
      expect(wsBody.posture).toBeUndefined()
      const wsCheckIds = wsBody.checks.map((c) => c.id)
      expect(wsCheckIds).not.toContain('instance_secret_key')
      expect(wsCheckIds).not.toContain('https_posture')
      expect(wsCheckIds).not.toContain('local_terminal')
      expect(wsCheckIds).toContain('mfa_sso')
      expect(wsCheckIds).toContain('governance_compliance')
      expect(wsBody.workspace.memberCount).toBe(1)
      expect(wsBody.workspace.ownerCount).toBe(1)
      expect(wsBody.aiAdvisorPrompt).not.toContain('instanceSecretKeyValid')
      expect(wsBody.aiAdvisorPrompt).not.toContain('databaseDriver')

      // Instance admin who is a plain 'member' in their org STILL gets 200 with scope: 'instance'
      const coOwner = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: firstReg.cookies.map((c) => `${c.name}=${c.value}`).join('; ') },
        payload: {
          email: 'co-owner@diag.test',
          name: 'Co Owner',
          password: 'password123456',
          role: 'admin',
        },
      })
      expect(coOwner.statusCode).toBe(200)
      const coOwnerId = (coOwner.json() as { userId: string }).userId
      await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
        'owner',
        instAdminOrgId,
        coOwnerId,
      ])
      await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
        'member',
        instAdminOrgId,
        instAdminUserId,
      ])

      const instMemberRes = await app.inject({
        method: 'GET',
        url: '/api/org/diagnostics',
        headers: { cookie: firstReg.cookies.map((c) => `${c.name}=${c.value}`).join('; ') },
      })
      expect(instMemberRes.statusCode).toBe(200)
      const instMemberBody = instMemberRes.json() as OrgDiagnosticsReport
      expect(instMemberBody.scope).toBe('instance')
      expect(typeof instMemberBody.nodeVersion).toBe('string')
      expect(instMemberBody.posture?.instanceSecretKeyValid).toBe(true)
    } finally {
      if (prevKey === undefined) delete process.env.INSTANCE_SECRET_KEY
      else process.env.INSTANCE_SECRET_KEY = prevKey
      if (prevAllowReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevAllowReg
      await app.close()
      await db.close()
    }
  })
})
