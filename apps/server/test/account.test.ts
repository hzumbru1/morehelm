import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { createSession, provisionSsoUser } from '../src/auth.js'
import { generateTotpCode } from '../src/totp.js'
import {
  AUTH_RATE_LIMIT_MAX_ENV,
  AUTH_RATE_LIMIT_WINDOW_MS_ENV,
  resetRateLimits,
} from '../src/rate-limit.js'
import { ACCOUNT_PASSWORD_CHANGE_ACTION } from '../src/routes/account.js'

const TEST_SECRET_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

describe('account password change hardening (NEW-19, #7)', () => {
  afterEach(() => {
    delete process.env[AUTH_RATE_LIMIT_MAX_ENV]
    delete process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV]
    resetRateLimits()
  })

  it('changes password atomically, revokes other sessions, requires TOTP when enabled, and rejects SSO-only', async () => {
    const prevKey = process.env.INSTANCE_SECRET_KEY
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    resetRateLimits()

    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'acct@example.test',
          password: 'password123456',
          name: 'Account User',
        },
      })
      expect(reg.statusCode).toBe(200)
      let cookie = reg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      const otherLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'acct@example.test', password: 'password123456' },
      })
      expect(otherLogin.statusCode).toBe(200)
      const otherCookie = otherLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // Without TOTP enabled: valid change succeeds, revokes old + other sessions, issues fresh cookie
      const change1 = await app.inject({
        method: 'POST',
        url: '/api/account/password',
        headers: { cookie },
        payload: { currentPassword: 'password123456', newPassword: 'newpassword123456' },
      })
      expect(change1.statusCode).toBe(200)
      const freshCookie = change1.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
      expect(freshCookie).toContain('wb_session=')
      expect(freshCookie).not.toBe(cookie)

      // Old session and other session are revoked; replacement session works
      expect(
        (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode,
      ).toBe(401)
      expect(
        (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: otherCookie } }))
          .statusCode,
      ).toBe(401)
      expect(
        (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: freshCookie } }))
          .statusCode,
      ).toBe(200)
      cookie = freshCookie

      // Enable TOTP
      const setup = (
        await app.inject({
          method: 'POST',
          url: '/api/account/totp/setup',
          headers: { cookie },
          payload: { password: 'newpassword123456' },
        })
      ).json() as { secretBase32: string }
      const enable = await app.inject({
        method: 'POST',
        url: '/api/account/totp/enable',
        headers: { cookie },
        payload: { code: generateTotpCode(setup.secretBase32) },
      })
      expect(enable.statusCode).toBe(200)
      const { recoveryCodes } = enable.json() as { recoveryCodes: string[] }

      // With TOTP enabled, password change without totpCode returns 401 totpRequired
      const missingTotp = await app.inject({
        method: 'POST',
        url: '/api/account/password',
        headers: { cookie },
        payload: { currentPassword: 'newpassword123456', newPassword: 'thirdpassword1234' },
      })
      expect(missingTotp.statusCode).toBe(401)
      expect(missingTotp.json().totpRequired).toBe(true)

      // With valid recovery code, password change succeeds
      const withTotp = await app.inject({
        method: 'POST',
        url: '/api/account/password',
        headers: { cookie },
        payload: {
          currentPassword: 'newpassword123456',
          newPassword: 'thirdpassword1234',
          totpCode: recoveryCodes[0],
        },
      })
      expect(withTotp.statusCode).toBe(200)

      const auditRows = await db.all<{ action: string }>(
        'SELECT action FROM audit_events WHERE action = $1',
        [ACCOUNT_PASSWORD_CHANGE_ACTION],
      )
      expect(auditRows).toHaveLength(2)

      // SSO-only account returns 409
      const sso = await provisionSsoUser(db, {
        email: 'sso-pw@example.test',
        name: 'SSO Pw',
        identity: { issuer: 'https://idp.example.test', subject: 'sub-pw-1' },
      })
      const ssoToken = await createSession(db, sso!.user.id)
      const ssoAttempt = await app.inject({
        method: 'POST',
        url: '/api/account/password',
        headers: { cookie: `wb_session=${ssoToken}` },
        payload: { currentPassword: 'password123456', newPassword: 'anotherpassword123' },
      })
      expect(ssoAttempt.statusCode).toBe(409)
    } finally {
      if (prevKey === undefined) delete process.env.INSTANCE_SECRET_KEY
      else process.env.INSTANCE_SECRET_KEY = prevKey
      await app.close()
      await db.close()
    }
  })

  it('rate-limits /api/account/password per IP and per user (NEW-19, #7)', async () => {
    process.env[AUTH_RATE_LIMIT_MAX_ENV] = '2'
    process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV] = '60000'
    resetRateLimits()

    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'acct-rl@example.test',
          password: 'password123456',
          name: 'Rate User',
        },
      })
      expect(reg.statusCode).toBe(200)
      const cookie = reg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      for (const ip of ['10.1.0.1', '10.1.0.2']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/account/password',
          headers: { cookie },
          remoteAddress: ip,
          payload: { currentPassword: 'wrong-password-1', newPassword: 'newpassword123456' },
        })
        expect(res.statusCode).toBe(400)
      }

      const throttled = await app.inject({
        method: 'POST',
        url: '/api/account/password',
        headers: { cookie },
        remoteAddress: '10.1.0.3',
        payload: { currentPassword: 'wrong-password-1', newPassword: 'newpassword123456' },
      })
      expect(throttled.statusCode).toBe(429)
      expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
