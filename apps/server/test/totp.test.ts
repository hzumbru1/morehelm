import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { generateTotpCode } from '../src/totp.js'
import {
  AUTH_RATE_LIMIT_MAX_ENV,
  AUTH_RATE_LIMIT_WINDOW_MS_ENV,
  resetRateLimits,
} from '../src/rate-limit.js'
import { SSO_ONLY_PASSWORD_HASH, createSession, provisionSsoUser } from '../src/auth.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'

const TEST_SECRET_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const ROTATED_SECRET_KEY =
  'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'

describe('TOTP two-factor authentication (#19, #6, #7, #24, NEW-20, NEW-24, NEW-34)', () => {
  afterEach(() => {
    delete process.env[AUTH_RATE_LIMIT_MAX_ENV]
    delete process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV]
    delete process.env[ALLOW_REGISTRATION_ENV]
    resetRateLimits()
  })

  it('enrolls TOTP with re-auth, revokes other sessions on enable/disable, enforces login TOTP, supports recovery codes, and audits failed disables', async () => {
    const prevKey = process.env.INSTANCE_SECRET_KEY
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    resetRateLimits()

    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'totp-user@example.test',
          password: 'password123456',
          name: 'TOTP User',
        },
      })
      expect(regRes.statusCode).toBe(200)
      const cookie = regRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // Second concurrent session to verify revocation on enable (#6)
      const otherLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'totp-user@example.test', password: 'password123456' },
      })
      expect(otherLogin.statusCode).toBe(200)
      const otherCookie = otherLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // Initially disabled and not SSO-only
      const initStatus = await app.inject({
        method: 'GET',
        url: '/api/account/totp',
        headers: { cookie },
      })
      expect(initStatus.statusCode).toBe(200)
      expect(initStatus.json()).toEqual({
        enabled: false,
        enabledAt: null,
        recoveryCodesRemaining: 0,
        ssoOnly: false,
      })

      // Setup requires current password (#6)
      const noPwSetup = await app.inject({
        method: 'POST',
        url: '/api/account/totp/setup',
        headers: { cookie },
        payload: {},
      })
      expect(noPwSetup.statusCode).toBe(400)

      const badPwSetup = await app.inject({
        method: 'POST',
        url: '/api/account/totp/setup',
        headers: { cookie },
        payload: { password: 'wrong-password-123' },
      })
      expect(badPwSetup.statusCode).toBe(401)

      // Setup with valid password returns secretBase32 + otpauthUri
      const setupRes = await app.inject({
        method: 'POST',
        url: '/api/account/totp/setup',
        headers: { cookie },
        payload: { password: 'password123456' },
      })
      expect(setupRes.statusCode).toBe(200)
      const setup = setupRes.json() as { secretBase32: string; otpauthUri: string }
      expect(setup.secretBase32).toMatch(/^[A-Z2-7]{20,}$/)
      expect(setup.otpauthUri).toContain('otpauth://totp/')

      // Wrong code rejected
      const badEnable = await app.inject({
        method: 'POST',
        url: '/api/account/totp/enable',
        headers: { cookie },
        payload: { code: '000000' },
      })
      expect(badEnable.statusCode).toBe(400)

      // Valid RFC 6238 code enables TOTP, returns 8 recovery codes, and revokes other sessions (#6)
      const validCode = generateTotpCode(setup.secretBase32)
      const enableRes = await app.inject({
        method: 'POST',
        url: '/api/account/totp/enable',
        headers: { cookie },
        payload: { code: validCode },
      })
      expect(enableRes.statusCode).toBe(200)
      const enabledBody = enableRes.json() as { enabled: boolean; recoveryCodes: string[] }
      expect(enabledBody.enabled).toBe(true)
      expect(enabledBody.recoveryCodes).toHaveLength(8)

      // Pre-2FA other session is now dead; current session still alive (#6)
      expect(
        (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: otherCookie } }))
          .statusCode,
      ).toBe(401)
      expect(
        (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode,
      ).toBe(200)

      // Re-running setup while already enabled returns 409 (NEW-20)
      const dupSetup = await app.inject({
        method: 'POST',
        url: '/api/account/totp/setup',
        headers: { cookie },
        payload: { password: 'password123456' },
      })
      expect(dupSetup.statusCode).toBe(409)

      // Login without totpCode returns 401 + totpRequired: true (no session cookie)
      const noTotpLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'totp-user@example.test', password: 'password123456' },
      })
      expect(noTotpLogin.statusCode).toBe(401)
      expect(noTotpLogin.json().totpRequired).toBe(true)
      expect(noTotpLogin.cookies.some((c) => c.name === 'wb_session')).toBe(false)

      // Enrollment code itself cannot be replayed for login
      const replayEnrollLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          email: 'totp-user@example.test',
          password: 'password123456',
          totpCode: validCode,
        },
      })
      expect(replayEnrollLogin.statusCode).toBe(401)

      // Next-step TOTP code (+30s window) succeeds, and monotonic replay guard (#24)
      // rejects both replay of +1 step and earlier step 0
      const stepCode = generateTotpCode(setup.secretBase32, Date.now() + 30_000)
      const okTotpLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          email: 'totp-user@example.test',
          password: 'password123456',
          totpCode: stepCode,
        },
      })
      expect(okTotpLogin.statusCode).toBe(200)
      expect(okTotpLogin.cookies.some((c) => c.name === 'wb_session')).toBe(true)
      const post2faOtherCookie = okTotpLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      const replayTotpLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          email: 'totp-user@example.test',
          password: 'password123456',
          totpCode: stepCode,
        },
      })
      expect(replayTotpLogin.statusCode).toBe(401)
      expect(replayTotpLogin.json().totpRequired).toBe(true)

      // Login with a recovery code succeeds once and consumes it
      const recoveryCode = enabledBody.recoveryCodes[0]!
      const recLogin1 = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          email: 'totp-user@example.test',
          password: 'password123456',
          totpCode: recoveryCode,
        },
      })
      expect(recLogin1.statusCode).toBe(200)

      const recLogin2 = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          email: 'totp-user@example.test',
          password: 'password123456',
          totpCode: recoveryCode,
        },
      })
      expect(recLogin2.statusCode).toBe(401)
      expect(recLogin2.json().totpRequired).toBe(true)

      const midStatus = await app.inject({
        method: 'GET',
        url: '/api/account/totp',
        headers: { cookie },
      })
      expect(midStatus.json().recoveryCodesRemaining).toBe(7)

      // Disable TOTP requires current password + valid unused code; failures audited
      const secondRecoveryCode = enabledBody.recoveryCodes[1]!
      const badDisable = await app.inject({
        method: 'POST',
        url: '/api/account/totp/disable',
        headers: { cookie },
        payload: { password: 'wrong-password-123', code: secondRecoveryCode },
      })
      expect(badDisable.statusCode).toBe(401)

      const failedAudit = await db.all<{ action: string; metadata_json: string }>(
        'SELECT action, metadata_json FROM audit_events WHERE action = $1',
        [AUDIT_ACTIONS.totpDisableFailed],
      )
      expect(failedAudit).toHaveLength(1)
      expect(JSON.parse(failedAudit[0]!.metadata_json)).toEqual({ reason: 'invalid_password' })

      const okDisable = await app.inject({
        method: 'POST',
        url: '/api/account/totp/disable',
        headers: { cookie },
        payload: { password: 'password123456', code: secondRecoveryCode },
      })
      expect(okDisable.statusCode).toBe(200)
      expect(okDisable.json().enabled).toBe(false)

      // Disabling TOTP also revokes other active sessions (#6)
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/auth/me',
            headers: { cookie: post2faOtherCookie },
          })
        ).statusCode,
      ).toBe(401)
      expect(
        (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode,
      ).toBe(200)

      // Password-only login works again
      const afterDisableLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'totp-user@example.test', password: 'password123456' },
      })
      expect(afterDisableLogin.statusCode).toBe(200)
    } finally {
      if (prevKey === undefined) delete process.env.INSTANCE_SECRET_KEY
      else process.env.INSTANCE_SECRET_KEY = prevKey
      await app.close()
      await db.close()
    }
  })

  it('rejects SSO-only accounts on /totp/setup and /totp/disable with 409 (NEW-24)', async () => {
    const prevKey = process.env.INSTANCE_SECRET_KEY
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    resetRateLimits()

    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const ssoSession = await provisionSsoUser(db, {
        email: 'sso-only@example.test',
        name: 'SSO Only',
        identity: { issuer: 'https://idp.example.test', subject: 'sub-sso-1' },
      })
      expect(ssoSession).not.toBeNull()
      const token = await createSession(db, ssoSession!.user.id)
      const cookie = `wb_session=${token}`

      // Verify stored hash is SSO-only marker
      const userRow = await db.get<{ password_hash: string }>(
        'SELECT password_hash FROM users WHERE id = $1',
        [ssoSession!.user.id],
      )
      expect(userRow?.password_hash).toBe(SSO_ONLY_PASSWORD_HASH)

      const statusRes = await app.inject({
        method: 'GET',
        url: '/api/account/totp',
        headers: { cookie },
      })
      expect(statusRes.statusCode).toBe(200)
      expect(statusRes.json()).toEqual({
        enabled: false,
        enabledAt: null,
        recoveryCodesRemaining: 0,
        ssoOnly: true,
      })

      const setupRes = await app.inject({
        method: 'POST',
        url: '/api/account/totp/setup',
        headers: { cookie },
        payload: { password: 'any-password-123' },
      })
      expect(setupRes.statusCode).toBe(409)

      const disableRes = await app.inject({
        method: 'POST',
        url: '/api/account/totp/disable',
        headers: { cookie },
        payload: { password: 'any-password-123', code: '123456' },
      })
      expect(disableRes.statusCode).toBe(409)
    } finally {
      if (prevKey === undefined) delete process.env.INSTANCE_SECRET_KEY
      else process.env.INSTANCE_SECRET_KEY = prevKey
      await app.close()
      await db.close()
    }
  })

  it('rate-limits /totp/setup, /totp/enable, and /totp/disable per IP and per user (#7)', async () => {
    const prevKey = process.env.INSTANCE_SECRET_KEY
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    process.env[AUTH_RATE_LIMIT_MAX_ENV] = '2'
    process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV] = '60000'
    resetRateLimits()

    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'ratelimit-totp@example.test',
          password: 'password123456',
          name: 'Rate Limit User',
        },
      })
      expect(regRes.statusCode).toBe(200)
      const cookie = regRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // Setup: 2 attempts from DIFFERENT IPs exhaust the per-user budget; 3rd is 429
      const s1 = await app.inject({
        method: 'POST',
        url: '/api/account/totp/setup',
        headers: { cookie },
        remoteAddress: '10.0.0.1',
        payload: { password: 'wrong-password-123' },
      })
      expect(s1.statusCode).toBe(401)
      const s2 = await app.inject({
        method: 'POST',
        url: '/api/account/totp/setup',
        headers: { cookie },
        remoteAddress: '10.0.0.2',
        payload: { password: 'password123456' },
      })
      expect(s2.statusCode).toBe(200)
      const s3 = await app.inject({
        method: 'POST',
        url: '/api/account/totp/setup',
        headers: { cookie },
        remoteAddress: '10.0.0.3',
        payload: { password: 'password123456' },
      })
      expect(s3.statusCode).toBe(429)
      expect(Number(s3.headers['retry-after'])).toBeGreaterThanOrEqual(1)

      // Enable: 2 bad attempts exhaust per-user budget; 3rd is 429
      for (const ip of ['10.0.1.1', '10.0.1.2']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/account/totp/enable',
          headers: { cookie },
          remoteAddress: ip,
          payload: { code: '000000' },
        })
        expect(res.statusCode).toBe(400)
      }
      const enableThrottled = await app.inject({
        method: 'POST',
        url: '/api/account/totp/enable',
        headers: { cookie },
        remoteAddress: '10.0.1.3',
        payload: { code: '000000' },
      })
      expect(enableThrottled.statusCode).toBe(429)

      // Disable: 2 bad attempts exhaust per-user budget across IPs; 3rd is 429
      for (const ip of ['10.0.2.1', '10.0.2.2']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/account/totp/disable',
          headers: { cookie },
          remoteAddress: ip,
          payload: { password: 'wrong-password-123', code: '000000' },
        })
        expect(res.statusCode).toBe(401)
      }
      const disableThrottled = await app.inject({
        method: 'POST',
        url: '/api/account/totp/disable',
        headers: { cookie },
        remoteAddress: '10.0.2.3',
        payload: { password: 'wrong-password-123', code: '000000' },
      })
      expect(disableThrottled.statusCode).toBe(429)
    } finally {
      if (prevKey === undefined) delete process.env.INSTANCE_SECRET_KEY
      else process.env.INSTANCE_SECRET_KEY = prevKey
      await app.close()
      await db.close()
    }
  })

  it('recovery codes still succeed if INSTANCE_SECRET_KEY is rotated or missing (NEW-34)', async () => {
    const prevKey = process.env.INSTANCE_SECRET_KEY
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    resetRateLimits()

    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'recovery-key@example.test',
          password: 'password123456',
          name: 'Recovery User',
        },
      })
      expect(regRes.statusCode).toBe(200)
      const cookie = regRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      const setup = (
        await app.inject({
          method: 'POST',
          url: '/api/account/totp/setup',
          headers: { cookie },
          payload: { password: 'password123456' },
        })
      ).json() as { secretBase32: string }
      const enableRes = await app.inject({
        method: 'POST',
        url: '/api/account/totp/enable',
        headers: { cookie },
        payload: { code: generateTotpCode(setup.secretBase32) },
      })
      expect(enableRes.statusCode).toBe(200)
      const { recoveryCodes } = enableRes.json() as { recoveryCodes: string[] }

      // Rotate INSTANCE_SECRET_KEY so secret_ciphertext cannot be decrypted
      process.env.INSTANCE_SECRET_KEY = ROTATED_SECRET_KEY

      // A 6-digit TOTP code fails cleanly with 401 (no 500/503 crash)
      const sixDigitAfterRotate = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          email: 'recovery-key@example.test',
          password: 'password123456',
          totpCode: generateTotpCode(setup.secretBase32, Date.now() + 30_000),
        },
      })
      expect(sixDigitAfterRotate.statusCode).toBe(401)
      expect(sixDigitAfterRotate.json().totpRequired).toBe(true)

      // A single-use recovery code STILL logs in even with rotated key
      const recLoginRotated = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          email: 'recovery-key@example.test',
          password: 'password123456',
          totpCode: recoveryCodes[0],
        },
      })
      expect(recLoginRotated.statusCode).toBe(200)

      // Even with INSTANCE_SECRET_KEY completely unset, recovery codes still work
      delete process.env.INSTANCE_SECRET_KEY
      const recLoginUnset = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          email: 'recovery-key@example.test',
          password: 'password123456',
          totpCode: recoveryCodes[1],
        },
      })
      expect(recLoginUnset.statusCode).toBe(200)
    } finally {
      if (prevKey === undefined) delete process.env.INSTANCE_SECRET_KEY
      else process.env.INSTANCE_SECRET_KEY = prevKey
      await app.close()
      await db.close()
    }
  })

  it('refuses password login if ANY organization the user belongs to requires SSO (NEW-15)', async () => {
    const prevIssuer = process.env.OIDC_ISSUER
    const prevClientId = process.env.OIDC_CLIENT_ID
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env.OIDC_ISSUER = 'https://idp.multi-org.test'
    process.env.OIDC_CLIENT_ID = 'overseeker-multi-org'
    resetRateLimits()

    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const orgAReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'multi-org-user@example.test',
          password: 'password123456',
          name: 'Multi Org User',
        },
      })
      expect(orgAReg.statusCode).toBe(200)
      const userAId = (orgAReg.json() as { user: { id: string } }).user.id

      const orgBReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'org-b-owner@example.test',
          password: 'password123456',
          name: 'Org B Owner',
        },
      })
      expect(orgBReg.statusCode).toBe(200)
      const orgBId = (orgBReg.json() as { org: { id: string } }).org.id
      const orgBOwnerId = (orgBReg.json() as { user: { id: string } }).user.id
      const orgBCookie = orgBReg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // Add User A as a member of Org B while Org A remains their primary org.
      await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        orgBId,
        userAId,
        'member',
      ])

      // Password login succeeds before Org B requires SSO.
      const beforeRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'multi-org-user@example.test', password: 'password123456' },
      })
      expect(beforeRes.statusCode).toBe(200)

      // Both of Org B's members link the provider first, and its owner
      // signs in through it (#36): the save would otherwise be refused
      // for bricking them, and a password session wouldn't survive it.
      for (const [userId, subject] of [
        [orgBOwnerId, 'org-b-owner-sub'],
        [userAId, 'multi-org-sub'],
      ]) {
        await db.run(
          'INSERT INTO oidc_identities (issuer, subject, user_id, created_at) VALUES ($1, $2, $3, $4)',
          ['https://idp.multi-org.test', subject, userId, new Date().toISOString()],
        )
      }
      await db.run("UPDATE sessions SET auth_method = 'oidc' WHERE user_id = $1", [orgBOwnerId])

      // Org B enables requireSsoLogin; Org A still has requireSsoLogin = false.
      const govOn = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: { cookie: orgBCookie },
        payload: { requireSsoLogin: true },
      })
      expect(govOn.statusCode).toBe(200)

      // Password login MUST be blocked with 403 because Org B requires SSO.
      const blockedRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'multi-org-user@example.test', password: 'password123456' },
      })
      expect(blockedRes.statusCode).toBe(403)
      expect(blockedRes.cookies.some((c) => c.name === 'wb_session')).toBe(false)

      // Turning requireSsoLogin off in Org B restores password login.
      const govOff = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: { cookie: orgBCookie },
        payload: { requireSsoLogin: false },
      })
      expect(govOff.statusCode).toBe(200)

      const afterRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'multi-org-user@example.test', password: 'password123456' },
      })
      expect(afterRes.statusCode).toBe(200)
    } finally {
      if (prevIssuer === undefined) delete process.env.OIDC_ISSUER
      else process.env.OIDC_ISSUER = prevIssuer
      if (prevClientId === undefined) delete process.env.OIDC_CLIENT_ID
      else process.env.OIDC_CLIENT_ID = prevClientId
      await app.close()
      await db.close()
    }
  })
})
