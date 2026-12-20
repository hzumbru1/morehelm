import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import {
  CURRENT_TERMS_VERSION,
  hasAcceptedCurrentTerms,
  registerLegalAcceptanceGate,
  registerLegalRoutes,
} from '../src/routes/legal.js'
import { registerMemberRoutes } from '../src/routes/members.js'
import { registerScimRoutes } from '../src/routes/scim.js'
import { redactSensitiveUrl } from '../src/logging.js'
import { createTestDb } from './helpers/db.js'

async function registerAndCookie(
  app: FastifyInstance,
  input: { email: string; password: string; name: string },
): Promise<{ cookie: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: input,
  })
  expect(res.statusCode).toBe(200)
  const cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
  return { cookie }
}

describe('legal documents and acceptance gate (#17)', () => {
  it('serves Apache-2.0 license, AS-IS terms, and AI risk disclaimer publicly and records per-user audited acceptance', async () => {
    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      // 1. Public legal documents endpoint works without auth
      const docsRes = await app.inject({
        method: 'GET',
        url: '/api/legal/documents',
      })
      expect(docsRes.statusCode).toBe(200)
      const docs = docsRes.json() as {
        licenseName: string
        termsVersion: string
        summary: string
        licenseText: string
        termsMarkdown: string
        disclaimerMarkdown: string
      }
      expect(docs.licenseName).toBe('Apache-2.0')
      expect(docs.termsVersion).toMatch(/^\d{4}-\d{2}-\d{2}/)
      expect(docs.licenseText).toContain('Apache License')
      expect(docs.licenseText).toContain('Limitation of Liability')
      expect(docs.termsMarkdown).toContain('AS IS')
      expect(docs.termsMarkdown).toContain('Limitation of Liability')
      expect(docs.termsMarkdown).toContain('Indemnification')
      expect(docs.disclaimerMarkdown).toContain('Autonomous AI Agent')

      // 2. Acceptance status requires auth
      const anonStatus = await app.inject({
        method: 'GET',
        url: '/api/account/legal-acceptance',
      })
      expect(anonStatus.statusCode).toBe(401)

      const anonAccept = await app.inject({
        method: 'POST',
        url: '/api/account/legal-acceptance',
        payload: { termsVersion: docs.termsVersion, accepted: true },
      })
      expect(anonAccept.statusCode).toBe(401)

      // 3. Register owner + second user in same org
      const owner = await registerAndCookie(app, {
        email: 'owner@legal.test',
        password: 'password123456',
        name: 'Owner',
      })
      const createMember = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: owner.cookie },
        payload: {
          email: 'member@legal.test',
          name: 'Member',
          password: 'password123456',
          role: 'member',
        },
      })
      expect(createMember.statusCode).toBe(200)
      const memberLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'member@legal.test', password: 'password123456' },
      })
      expect(memberLogin.statusCode).toBe(200)
      const memberCookie = memberLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // 4. Initially unaccepted
      const beforeStatus = await app.inject({
        method: 'GET',
        url: '/api/account/legal-acceptance',
        headers: { cookie: owner.cookie },
      })
      expect(beforeStatus.statusCode).toBe(200)
      expect(beforeStatus.json()).toEqual({
        termsVersion: docs.termsVersion,
        accepted: false,
        acceptedAt: null,
      })

      // 5. Rejects accepted: false or wrong version
      const badAccepted = await app.inject({
        method: 'POST',
        url: '/api/account/legal-acceptance',
        headers: { cookie: owner.cookie },
        payload: { termsVersion: docs.termsVersion, accepted: false },
      })
      expect(badAccepted.statusCode).toBe(400)

      const badVersion = await app.inject({
        method: 'POST',
        url: '/api/account/legal-acceptance',
        headers: { cookie: owner.cookie },
        payload: { termsVersion: '1999-01-01', accepted: true },
      })
      expect(badVersion.statusCode).toBe(400)

      // 6. Owner accepts current terms
      const acceptRes = await app.inject({
        method: 'POST',
        url: '/api/account/legal-acceptance',
        headers: { cookie: owner.cookie },
        payload: { termsVersion: docs.termsVersion, accepted: true },
      })
      expect(acceptRes.statusCode).toBe(200)
      const acceptedBody = acceptRes.json() as {
        termsVersion: string
        accepted: boolean
        acceptedAt: string
      }
      expect(acceptedBody.termsVersion).toBe(docs.termsVersion)
      expect(acceptedBody.accepted).toBe(true)
      expect(typeof acceptedBody.acceptedAt).toBe('string')

      // 7. Subsequent GET returns accepted=true; repeat POST is idempotent
      const afterStatus = await app.inject({
        method: 'GET',
        url: '/api/account/legal-acceptance',
        headers: { cookie: owner.cookie },
      })
      expect(afterStatus.statusCode).toBe(200)
      expect(afterStatus.json()).toMatchObject({
        termsVersion: docs.termsVersion,
        accepted: true,
      })

      const repeatAccept = await app.inject({
        method: 'POST',
        url: '/api/account/legal-acceptance',
        headers: { cookie: owner.cookie },
        payload: { termsVersion: docs.termsVersion, accepted: true },
      })
      expect(repeatAccept.statusCode).toBe(200)

      // 8. Member in same org is still unaccepted (strict per-user isolation)
      const memberStatus = await app.inject({
        method: 'GET',
        url: '/api/account/legal-acceptance',
        headers: { cookie: memberCookie },
      })
      expect(memberStatus.statusCode).toBe(200)
      expect(memberStatus.json()).toEqual({
        termsVersion: docs.termsVersion,
        accepted: false,
        acceptedAt: null,
      })

      // 9. Audit log recorded legal.terms_accept
      const auditRes = await app.inject({
        method: 'GET',
        url: '/api/audit?action=legal.terms_accept',
        headers: { cookie: owner.cookie },
      })
      expect(auditRes.statusCode).toBe(200)
      const auditBody = auditRes.json() as {
        events: Array<{ action: string; metadata: Record<string, unknown> }>
      }
      expect(auditBody.events.length).toBeGreaterThanOrEqual(1)
      expect(auditBody.events[0]?.action).toBe('legal.terms_accept')
      expect(auditBody.events[0]?.metadata).toMatchObject({
        termsVersion: docs.termsVersion,
      })
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('enforces server-side legal terms acceptance gate across gated /api/* routes while preserving allowlist & unauthenticated semantics (#5)', async () => {
    const db = await createTestDb()
    const app = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    registerLegalAcceptanceGate(app, db)
    app.get('/api/health', async () => ({ ok: true }))
    registerAuthRoutes(app, db)
    registerLegalRoutes(app, db)
    registerMemberRoutes(app, db)
    registerScimRoutes(app, db)
    await app.ready()

    try {
      const owner = await registerAndCookie(app, {
        email: 'gated-owner@legal.test',
        password: 'password123456',
        name: 'Gated Owner',
      })
      const me = (
        await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: owner.cookie } })
      ).json() as { user: { id: string } }
      expect(await hasAcceptedCurrentTerms(db, me.user.id)).toBe(false)

      // 1. Unauthenticated requests still get 401 (not 403)
      const unauthMembers = await app.inject({ method: 'GET', url: '/api/members' })
      expect(unauthMembers.statusCode).toBe(401)

      // 2. Signed-in user who has NOT accepted terms is blocked with 403 on gated API routes
      const blockedMembers = await app.inject({
        method: 'GET',
        url: '/api/members',
        headers: { cookie: owner.cookie },
      })
      expect(blockedMembers.statusCode).toBe(403)
      expect(blockedMembers.json()).toEqual({
        error: 'terms acceptance required',
        termsRequired: true,
        termsVersion: CURRENT_TERMS_VERSION,
      })

      const blockedPost = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: owner.cookie },
        payload: {
          email: 'should-block@legal.test',
          name: 'Blocked',
          password: 'password123456',
        },
      })
      expect(blockedPost.statusCode).toBe(403)
      expect(blockedPost.json().termsRequired).toBe(true)

      // 3. Allowlisted routes remain accessible before acceptance
      for (const path of [
        '/api/health',
        '/api/auth/status',
        '/api/auth/csrf',
        '/api/auth/me',
        '/api/legal/documents',
        '/api/account/legal-acceptance',
      ]) {
        const res = await app.inject({
          method: 'GET',
          url: path,
          headers: { cookie: owner.cookie },
        })
        expect(res.statusCode, `allowlisted GET ${path}`).toBe(200)
      }

      // Machine endpoints (e.g. SCIM) bypass the legal gate even if a browser cookie is present
      const scimNoToken = await app.inject({
        method: 'GET',
        url: '/api/scim/v2/ServiceProviderConfig',
        headers: { cookie: owner.cookie },
      })
      expect(scimNoToken.statusCode).toBe(401)

      // 4. Accepting current terms unblocks gated routes immediately
      const acceptRes = await app.inject({
        method: 'POST',
        url: '/api/account/legal-acceptance',
        headers: { cookie: owner.cookie },
        payload: { termsVersion: CURRENT_TERMS_VERSION, accepted: true },
      })
      expect(acceptRes.statusCode).toBe(200)
      expect(await hasAcceptedCurrentTerms(db, me.user.id)).toBe(true)

      const unblockedMembers = await app.inject({
        method: 'GET',
        url: '/api/members',
        headers: { cookie: owner.cookie },
      })
      expect(unblockedMembers.statusCode).toBe(200)

      // 5. Logout remains allowlisted even for a user who has NOT accepted terms
      const memberCreate = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: owner.cookie },
        payload: {
          email: 'unaccepted-member@legal.test',
          name: 'Unaccepted',
          password: 'password123456',
          role: 'member',
        },
      })
      expect(memberCreate.statusCode).toBe(200)
      const memberLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'unaccepted-member@legal.test', password: 'password123456' },
      })
      const memberCookie = memberLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
      expect(
        (await app.inject({ method: 'GET', url: '/api/members', headers: { cookie: memberCookie } }))
          .statusCode,
      ).toBe(403)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/auth/logout',
            headers: { cookie: memberCookie },
          })
        ).statusCode,
      ).toBe(200)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('wires enforceLegalAcceptance: true end-to-end through buildApp (#5)', async () => {
    const db = await createTestDb()
    const app = buildApp(db, {
      enforceLegalAcceptance: true,
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
    })
    await app.ready()

    try {
      const owner = await registerAndCookie(app, {
        email: 'buildapp-gate@legal.test',
        password: 'password123456',
        name: 'BuildApp Gate',
      })
      const blocked = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: owner.cookie },
      })
      expect(blocked.statusCode).toBe(403)
      expect(blocked.json()).toEqual({
        error: 'terms acceptance required',
        termsRequired: true,
        termsVersion: CURRENT_TERMS_VERSION,
      })

      const accepted = await app.inject({
        method: 'POST',
        url: '/api/account/legal-acceptance',
        headers: { cookie: owner.cookie },
        payload: { termsVersion: CURRENT_TERMS_VERSION, accepted: true },
      })
      expect(accepted.statusCode).toBe(200)

      const allowed = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: owner.cookie },
      })
      expect(allowed.statusCode).toBe(200)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('gates an encoded path exactly like the plain one, and redacts encoded tokens', async () => {
    const db = await createTestDb()
    const app = buildApp(db, {
      enforceLegalAcceptance: true,
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
    })
    await app.ready()
    try {
      const owner = await registerAndCookie(app, {
        email: 'encoded-gate@legal.test',
        password: 'password123456',
        name: 'Encoded Gate',
      })
      // Fastify decodes before it routes, so each of these reaches the
      // same handler as the plain path. Judging the raw target let all
      // of them past the gate, ephemeral runs included.
      for (const url of [
        '/api/devices',
        '/%61pi/devices',
        '/api/%64evices',
        '/%61%70%69/devices',
        '/api/devices?x=1',
      ]) {
        const res = await app.inject({ method: 'GET', url, headers: { cookie: owner.cookie } })
        expect(res.statusCode, url).toBe(403)
        expect(res.json().termsRequired, url).toBe(true)
      }
      const ephemeral = await app.inject({
        method: 'POST',
        url: '/%61pi/ephemeral/conversations',
        headers: { cookie: owner.cookie },
        payload: {},
      })
      expect(ephemeral.statusCode).toBe(403)
      // The allowlist still works through the same spellings.
      for (const url of ['/api/auth/me', '/%61pi/auth/me']) {
        const res = await app.inject({ method: 'GET', url, headers: { cookie: owner.cookie } })
        expect(res.statusCode, url).toBe(200)
      }
      // Same root cause in the log: an encoded prefix used to carry the
      // share token straight through the redactor.
      for (const url of [
        '/api/artifacts/shared/SECRETTOKEN',
        '/%61pi/artifacts/shared/SECRETTOKEN',
        '/api%2Fartifacts%2Fshared%2FSECRETTOKEN',
        '/api/artifacts/shared/SECRETTOKEN?csrfToken=SECRETTOKEN',
        '/api/terminal?csrfToken=SECRETTOKEN&device=1',
      ]) {
        expect(redactSensitiveUrl(url), url).not.toContain('SECRETTOKEN')
      }
      expect(redactSensitiveUrl('/api/devices?limit=3')).toBe('/api/devices?limit=3')
    } finally {
      await app.close()
      await db.close()
    }
  })
})
