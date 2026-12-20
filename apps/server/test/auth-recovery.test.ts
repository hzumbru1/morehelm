/**
 * #35/#37/#39: admin recovery can't impersonate a member, pending OIDC TOTP
 * challenges die with the credentials that minted them, and TOTP guessing has
 * a durable per-account and per-challenge budget that IP rotation can't reset.
 *
 * The first test walks the exact attack from #35 — reset the password, then
 * try to clear the authenticator and sign in as the member — and asserts the
 * admin is stopped at every step while the member still gets back in.
 */
import { createHash } from 'node:crypto'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { hashPassword } from '../src/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { OIDC_TOTP_COOKIE, registerAuthRoutes } from '../src/routes/auth.js'
import { registerAccountRoutes } from '../src/routes/account.js'
import { registerMemberRoutes } from '../src/routes/members.js'
import { registerTotpRoutes } from '../src/routes/totp.js'
import { TOTP_MAX_ATTEMPTS, generateTotpCode, verifyAndConsumeUserTotp } from '../src/totp.js'
import { createTestDb } from './helpers/db.js'
import { startMockSmtpServer, type MockSmtpServer } from './helpers/mock-smtp.js'

const SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const ADMIN_PASSWORD = 'admin-password-123'
const MEMBER_PASSWORD = 'member-only-password-123'

let db: Db
let app: FastifyInstance
let smtp: MockSmtpServer | null = null

function cookiePair(res: { headers: Record<string, unknown> }, name = 'wb_session'): string {
  const raw = res.headers['set-cookie']
  const all = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : []
  const found = all.find((value) => value.startsWith(`${name}=`) && !value.startsWith(`${name}=;`))
  return found?.split(';')[0] ?? ''
}

async function registerAdmin(): Promise<{ id: string; orgId: string; cookie: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'admin@example.com', password: ADMIN_PASSWORD, name: 'Admin' },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie: cookiePair(res) }
}

/** A member whose password the admin doesn't know (they changed the temporary one). */
async function createMember(adminCookie: string, email = 'member@example.com'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/members',
    headers: { cookie: adminCookie },
    payload: { email, name: 'Member', password: 'temporary-password-1', role: 'member' },
  })
  expect(res.statusCode).toBe(200)
  const { userId } = res.json() as { userId: string }
  await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [
    hashPassword(MEMBER_PASSWORD),
    userId,
  ])
  return userId
}

async function login(email: string, password: string, totpCode?: string, ip?: string) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    ...(ip ? { remoteAddress: ip } : {}),
    payload: { email, password, ...(totpCode !== undefined ? { totpCode } : {}) },
  })
}

async function enrollTotp(
  email: string,
  password: string,
): Promise<{ cookie: string; secret: string; recoveryCodes: string[] }> {
  const signedIn = await login(email, password)
  expect(signedIn.statusCode).toBe(200)
  const session = cookiePair(signedIn)
  const setup = await app.inject({
    method: 'POST',
    url: '/api/account/totp/setup',
    headers: { cookie: session },
    payload: { password },
  })
  expect(setup.statusCode).toBe(200)
  const { secretBase32 } = setup.json() as { secretBase32: string }
  const enable = await app.inject({
    method: 'POST',
    url: '/api/account/totp/enable',
    headers: { cookie: session },
    payload: { code: generateTotpCode(secretBase32) },
  })
  expect(enable.statusCode).toBe(200)
  return {
    cookie: session,
    secret: secretBase32,
    recoveryCodes: (enable.json() as { recoveryCodes: string[] }).recoveryCodes,
  }
}

/** A 6-digit code guaranteed outside the secret's current ±1 window. */
function wrongCode(secret: string): string {
  const valid = new Set([-30_000, 0, 30_000].map((d) => generateTotpCode(secret, Date.now() + d)))
  for (const candidate of ['000000', '111111', '222222', '333333', '444444']) {
    if (!valid.has(candidate)) return candidate
  }
  throw new Error('unreachable')
}

function tokenFromUrl(url: string): string {
  const token = new URLSearchParams(new URL(url, 'http://localhost').hash.replace(/^#/, '')).get('recovery')
  expect(token).toBeTruthy()
  return token as string
}

async function seedChallenge(userId: string, orgId: string, raw = 'challenge-token-1'): Promise<string> {
  await db.run(
    `INSERT INTO oidc_totp_challenges (token_hash, user_id, org_id, metadata_json, expires_at, created_at)
     VALUES ($1, $2, $3, '{}', $4, $5)`,
    [
      createHash('sha256').update(raw).digest('hex'),
      userId,
      orgId,
      new Date(Date.now() + 5 * 60_000).toISOString(),
      new Date().toISOString(),
    ],
  )
  return `${OIDC_TOTP_COOKIE}=${raw}`
}

async function completeChallenge(challengeCookie: string, totpCode: string, ip?: string) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/oidc/totp',
    headers: { cookie: challengeCookie },
    ...(ip ? { remoteAddress: ip } : {}),
    payload: { totpCode },
  })
}

beforeEach(async () => {
  process.env.INSTANCE_SECRET_KEY = SECRET_KEY
  delete process.env.SMTP_URL
  delete process.env.SMTP_FROM
  delete process.env.PUBLIC_URL
  resetRateLimits()
  db = await createTestDb()
  app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerMemberRoutes(app, db)
  registerTotpRoutes(app, db)
  registerAccountRoutes(app, db)
  await app.ready()
})

afterEach(async () => {
  await smtp?.close()
  smtp = null
  await app.close()
  await db.close()
  delete process.env.SMTP_URL
  delete process.env.SMTP_FROM
  delete process.env.PUBLIC_URL
})

describe('admin account recovery (#35)', () => {
  it('stops the impersonation sequence: no chosen password, no session-only reset, link gated by the member authenticator', async () => {
    const admin = await registerAdmin()
    const memberId = await createMember(admin.cookie)
    const member = await enrollTotp('member@example.com', MEMBER_PASSWORD)
    const challenge = await seedChallenge(memberId, admin.orgId)

    // The old endpoint shape is refused loudly, not silently reinterpreted.
    const chosen = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/password`,
      headers: { cookie: admin.cookie },
      payload: { password: 'admin-knows-this-1', adminPassword: ADMIN_PASSWORD },
    })
    expect(chosen.statusCode).toBe(400)

    // A hijacked admin session on its own can't start a reset.
    const noReauth = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/password`,
      headers: { cookie: admin.cookie },
      payload: {},
    })
    expect(noReauth.statusCode).toBe(400)
    const badReauth = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/password`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: 'not-the-admin-password' },
    })
    expect(badReauth.statusCode).toBe(401)
    // Neither attempt touched the member.
    expect((await login('member@example.com', MEMBER_PASSWORD, member.recoveryCodes[0])).statusCode).toBe(200)

    const issued = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/password`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: ADMIN_PASSWORD },
    })
    expect(issued.statusCode).toBe(200)
    const { recovery } = issued.json() as {
      recovery: { delivery: string; proof: string; recoveryUrl: string; requiresTotpEnrollment: boolean }
    }
    expect(recovery.delivery).toBe('link')
    expect(recovery.proof).toBe('totp')
    expect(recovery.requiresTotpEnrollment).toBe(false)
    const token = tokenFromUrl(recovery.recoveryUrl)

    // Sessions, the pending OIDC challenge, and the old password all died at issue.
    expect(await db.get('SELECT 1 FROM sessions WHERE user_id = $1', [memberId])).toBeUndefined()
    expect(await db.get('SELECT 1 FROM oidc_totp_challenges WHERE user_id = $1', [memberId])).toBeUndefined()
    expect((await completeChallenge(challenge, member.recoveryCodes[1] as string)).statusCode).toBe(401)
    expect((await login('member@example.com', MEMBER_PASSWORD)).statusCode).toBe(401)

    // The admin holds the link and still can't redeem it: no code, wrong code.
    for (const payload of [
      { token, newPassword: 'admin-chosen-password-1' },
      { token, newPassword: 'admin-chosen-password-1', proofTotpCode: wrongCode(member.secret) },
    ]) {
      const attempt = await app.inject({ method: 'POST', url: '/api/auth/recovery/complete', payload })
      expect(attempt.statusCode).toBeGreaterThanOrEqual(400)
      expect(cookiePair(attempt)).toBe('')
    }

    // Step two of the old attack — clear the authenticator — now combines
    // into a recovery with no surviving factor, which without email is refused.
    const clearTotp = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/totp/reset`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: ADMIN_PASSWORD },
    })
    expect(clearTotp.statusCode).toBe(409)
    expect((await login('member@example.com', 'admin-chosen-password-1')).statusCode).toBe(401)

    // Only the hash is at rest, and the audit trail carries no token or password.
    const stored = await db.get<{ token_hash: string }>(
      'SELECT token_hash FROM account_recoveries WHERE user_id = $1',
      [memberId],
    )
    expect(stored?.token_hash).toBe(createHash('sha256').update(token).digest('hex'))
    const audit = await db.all<{ metadata_json: string }>('SELECT metadata_json FROM audit_events')
    expect(JSON.stringify(audit)).not.toContain(token)
    expect(JSON.stringify(audit)).not.toContain(ADMIN_PASSWORD)

    // The member finishes with their authenticator and a password only they know.
    const completed = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/complete',
      payload: {
        token,
        newPassword: 'member-new-password-123',
        proofTotpCode: generateTotpCode(member.secret, Date.now() + 30_000),
      },
    })
    expect(completed.statusCode).toBe(200)
    expect(cookiePair(completed)).toMatch(/^wb_session=/)
    expect((completed.json() as { session: { user: { id: string } } }).session.user.id).toBe(memberId)

    // Single-use, and the new password still needs the authenticator.
    const replay = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/complete',
      payload: { token, newPassword: 'another-password-123', proofTotpCode: member.recoveryCodes[2] },
    })
    expect(replay.statusCode).toBe(400)
    expect((await login('member@example.com', 'member-new-password-123')).statusCode).toBe(401)
    expect(
      (await login('member@example.com', 'member-new-password-123', member.recoveryCodes[2])).statusCode,
    ).toBe(200)
  })

  it('forces TOTP re-enrollment behind the member password, and holds sign-in until it is done', async () => {
    const admin = await registerAdmin()
    const memberId = await createMember(admin.cookie)
    const member = await enrollTotp('member@example.com', MEMBER_PASSWORD)
    const oldSecretRow = await db.get<{ secret_ciphertext: string }>(
      'SELECT secret_ciphertext FROM user_totp WHERE user_id = $1',
      [memberId],
    )

    const issued = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/totp/reset`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: ADMIN_PASSWORD },
    })
    expect(issued.statusCode).toBe(200)
    const { recovery, totpEnabled } = issued.json() as {
      totpEnabled: boolean
      recovery: { proof: string; recoveryUrl: string; requiresNewPassword: boolean; requiresTotpEnrollment: boolean }
    }
    expect(totpEnabled).toBe(true) // not deleted out from under the password
    expect(recovery.proof).toBe('password')
    expect(recovery.requiresNewPassword).toBe(false)
    expect(recovery.requiresTotpEnrollment).toBe(true)
    const token = tokenFromUrl(recovery.recoveryUrl)

    // The hold: even the correct password plus a valid old code gets no session.
    const held = await login('member@example.com', MEMBER_PASSWORD, member.recoveryCodes[0])
    expect(held.statusCode).toBe(403)
    expect(cookiePair(held)).toBe('')

    // The admin's copy of the link doesn't get them a new secret either.
    const adminSetup = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/totp-setup',
      payload: { token, currentPassword: 'guessed-password-123' },
    })
    expect(adminSetup.statusCode).toBe(401)

    // Completion without enrollment is refused; a wrong enrollment code too.
    const setup = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/totp-setup',
      payload: { token, currentPassword: MEMBER_PASSWORD },
    })
    expect(setup.statusCode).toBe(200)
    const { secretBase32 } = setup.json() as { secretBase32: string }
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/complete',
      payload: { token, currentPassword: MEMBER_PASSWORD, enrollmentCode: wrongCode(secretBase32) },
    })
    expect(wrong.statusCode).toBe(400)
    expect(cookiePair(wrong)).toBe('')

    const completed = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/complete',
      payload: {
        token,
        currentPassword: MEMBER_PASSWORD,
        enrollmentCode: generateTotpCode(secretBase32),
      },
    })
    expect(completed.statusCode).toBe(200)
    const body = completed.json() as { recoveryCodes: string[] }
    expect(body.recoveryCodes).toHaveLength(8)
    expect(cookiePair(completed)).toMatch(/^wb_session=/)

    const newSecretRow = await db.get<{ secret_ciphertext: string; enabled: number }>(
      'SELECT secret_ciphertext, enabled FROM user_totp WHERE user_id = $1',
      [memberId],
    )
    expect(newSecretRow?.enabled).toBe(1)
    expect(newSecretRow?.secret_ciphertext).not.toBe(oldSecretRow?.secret_ciphertext)
    // Old recovery codes are gone with the old secret; the new ones work.
    expect((await login('member@example.com', MEMBER_PASSWORD, member.recoveryCodes[1])).statusCode).toBe(401)
    expect((await login('member@example.com', MEMBER_PASSWORD, body.recoveryCodes[0])).statusCode).toBe(200)
  })

  it('emails a combined recovery only to the member, and rolls back cleanly when delivery fails', async () => {
    const admin = await registerAdmin()
    const memberId = await createMember(admin.cookie)
    const member = await enrollTotp('member@example.com', MEMBER_PASSWORD)

    // Delivery failure first: nothing may change for the member.
    process.env.SMTP_URL = 'smtp://127.0.0.1:1'
    process.env.SMTP_FROM = 'hub@example.com'
    process.env.PUBLIC_URL = 'https://hub.example.com'
    const failed = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/password`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: ADMIN_PASSWORD, clearTotp: true },
    })
    expect(failed.statusCode).toBe(502)
    expect(await db.get('SELECT 1 FROM account_recoveries WHERE user_id = $1', [memberId])).toBeUndefined()
    expect((await login('member@example.com', MEMBER_PASSWORD, member.recoveryCodes[0])).statusCode).toBe(200)

    smtp = await startMockSmtpServer()
    process.env.SMTP_URL = `smtp://127.0.0.1:${smtp.port}`
    process.env.PUBLIC_URL = 'https://hub.example.com'
    const issued = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/password`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: ADMIN_PASSWORD, clearTotp: true },
    })
    expect(issued.statusCode).toBe(200)
    const { recovery } = issued.json() as {
      recovery: { delivery: string; proof: string; recoveryUrl?: string }
    }
    expect(recovery.delivery).toBe('email')
    expect(recovery.proof).toBe('none')
    expect(recovery.recoveryUrl).toBeUndefined()

    expect(smtp.messages).toHaveLength(1)
    expect(smtp.messages[0]?.to.join(' ')).toContain('member@example.com')
    const url = (smtp.messages[0]?.data ?? '').replace(/=\r?\n/g, '').replace(/=3D/g, '=').match(/https?:\/\/\S+#recovery=\S+/)?.[0] ?? ''
    const token = tokenFromUrl(url.replace(/\r$/, ''))
    expect(issued.body).not.toContain(token) // the admin never sees it

    // No session until both the new password and the new authenticator exist.
    const premature = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/complete',
      payload: { token, newPassword: 'fresh-member-password-1' },
    })
    expect(premature.statusCode).toBe(400)
    const setup = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/totp-setup',
      payload: { token },
    })
    expect(setup.statusCode).toBe(200)
    const { secretBase32 } = setup.json() as { secretBase32: string }
    const completed = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/complete',
      payload: {
        token,
        newPassword: 'fresh-member-password-1',
        enrollmentCode: generateTotpCode(secretBase32),
      },
    })
    expect(completed.statusCode).toBe(200)
    expect(cookiePair(completed)).toMatch(/^wb_session=/)
  })

  it('refuses a no-factor reset without email, expires tokens without lifting the hold, and caps redemption attempts', async () => {
    const admin = await registerAdmin()
    const plainId = await createMember(admin.cookie, 'plain@example.com')

    const refused = await app.inject({
      method: 'POST',
      url: `/api/members/${plainId}/password`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: ADMIN_PASSWORD },
    })
    expect(refused.statusCode).toBe(409)
    expect((await login('plain@example.com', MEMBER_PASSWORD)).statusCode).toBe(200)

    const memberId = await createMember(admin.cookie)
    await enrollTotp('member@example.com', MEMBER_PASSWORD)
    const issued = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/totp/reset`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: ADMIN_PASSWORD },
    })
    const token = tokenFromUrl(
      (issued.json() as { recovery: { recoveryUrl: string } }).recovery.recoveryUrl,
    )

    // Guessing the member password against the link burns the token.
    resetRateLimits()
    let last = 0
    for (let i = 0; i < 11; i += 1) {
      const attempt = await app.inject({
        method: 'POST',
        url: '/api/auth/recovery/totp-setup',
        remoteAddress: `10.0.0.${i + 1}`,
        payload: { token, currentPassword: `guess-${i}-password-123` },
      })
      last = attempt.statusCode
    }
    expect(last).toBe(429)
    const inspect = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/inspect',
      payload: { token },
    })
    expect(inspect.statusCode).toBe(400)
    // The hold survives the dead token; only a fresh admin recovery lifts it.
    expect((await login('member@example.com', MEMBER_PASSWORD)).statusCode).toBe(403)

    const reissued = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/totp/reset`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: ADMIN_PASSWORD },
    })
    expect(reissued.statusCode).toBe(200)
    const freshToken = tokenFromUrl(
      (reissued.json() as { recovery: { recoveryUrl: string } }).recovery.recoveryUrl,
    )
    await db.run('UPDATE account_recoveries SET expires_at = $1 WHERE user_id = $2', [
      new Date(Date.now() - 1000).toISOString(),
      memberId,
    ])
    expect(
      (await app.inject({ method: 'POST', url: '/api/auth/recovery/inspect', payload: { token: freshToken } }))
        .statusCode,
    ).toBe(400)
    expect((await login('member@example.com', MEMBER_PASSWORD)).statusCode).toBe(403)
  })

  it('re-enrolls an SSO-only account by email without inventing a password or a session', async () => {
    const admin = await registerAdmin()
    const memberId = await createMember(admin.cookie)
    await enrollTotp('member@example.com', MEMBER_PASSWORD)
    await db.run("UPDATE users SET password_hash = 'oidc$sso-only' WHERE id = $1", [memberId])
    smtp = await startMockSmtpServer()
    process.env.SMTP_URL = `smtp://127.0.0.1:${smtp.port}`
    process.env.PUBLIC_URL = 'https://hub.example.com'
    process.env.SMTP_FROM = 'hub@example.com'

    const issued = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/totp/reset`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: ADMIN_PASSWORD },
    })
    expect(issued.statusCode).toBe(200)
    expect(issued.json().recovery).toMatchObject({
      delivery: 'email',
      proof: 'none',
      requiresNewPassword: false,
      requiresTotpEnrollment: true,
    })
    const url =
      (smtp.messages[0]?.data ?? '')
        .replace(/=\r?\n/g, '')
        .replace(/=3D/g, '=')
        .match(/https?:\/\/\S+#recovery=\S+/)?.[0] ?? ''
    const token = tokenFromUrl(url)
    const setup = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/totp-setup',
      payload: { token },
    })
    expect(setup.statusCode).toBe(200)
    const completed = await app.inject({
      method: 'POST',
      url: '/api/auth/recovery/complete',
      payload: {
        token,
        enrollmentCode: generateTotpCode((setup.json() as { secretBase32: string }).secretBase32),
      },
    })
    expect(completed.statusCode).toBe(200)
    expect(completed.json().session).toBeNull()
    expect(cookiePair(completed)).toBe('')
    const user = await db.get<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [memberId],
    )
    expect(user?.password_hash).toBe('oidc$sso-only')
  })

  it('requires the admin authenticator code too when the admin has TOTP', async () => {
    const admin = await registerAdmin()
    const memberId = await createMember(admin.cookie)
    await enrollTotp('member@example.com', MEMBER_PASSWORD)
    const adminTotp = await enrollTotp('admin@example.com', ADMIN_PASSWORD)

    const withoutCode = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/password`,
      headers: { cookie: adminTotp.cookie },
      payload: { adminPassword: ADMIN_PASSWORD },
    })
    expect(withoutCode.statusCode).toBe(401)
    const withCode = await app.inject({
      method: 'POST',
      url: `/api/members/${memberId}/password`,
      headers: { cookie: adminTotp.cookie },
      payload: {
        adminPassword: ADMIN_PASSWORD,
        adminTotpCode: generateTotpCode(adminTotp.secret, Date.now() + 30_000),
      },
    })
    expect(withCode.statusCode).toBe(200)
  })
})

describe('OIDC TOTP challenge invalidation (#37)', () => {
  it('fails closed when TOTP is no longer enabled, empty code included', async () => {
    const admin = await registerAdmin()
    const memberId = await createMember(admin.cookie)
    await enrollTotp('member@example.com', MEMBER_PASSWORD)
    const challenge = await seedChallenge(memberId, admin.orgId)

    // Simulate a challenge that outlived the factor (pre-fix row, restore, race).
    await db.run('DELETE FROM user_totp WHERE user_id = $1', [memberId])
    const attempt = await completeChallenge(challenge, '')
    expect(attempt.statusCode).toBe(401)
    expect(cookiePair(attempt)).toBe('')
    expect(await db.get('SELECT 1 FROM oidc_totp_challenges WHERE user_id = $1', [memberId])).toBeUndefined()
  })

  it('deletes challenges on TOTP disable, password change, and member removal', async () => {
    const admin = await registerAdmin()

    const firstId = await createMember(admin.cookie, 'first@example.com')
    const first = await enrollTotp('first@example.com', MEMBER_PASSWORD)
    await seedChallenge(firstId, admin.orgId, 'challenge-disable')
    const disable = await app.inject({
      method: 'POST',
      url: '/api/account/totp/disable',
      headers: { cookie: first.cookie },
      payload: { password: MEMBER_PASSWORD, code: first.recoveryCodes[0] },
    })
    expect(disable.statusCode).toBe(200)
    expect(await db.get('SELECT 1 FROM oidc_totp_challenges WHERE user_id = $1', [firstId])).toBeUndefined()

    const secondId = await createMember(admin.cookie, 'second@example.com')
    const second = await enrollTotp('second@example.com', MEMBER_PASSWORD)
    await seedChallenge(secondId, admin.orgId, 'challenge-password')
    const change = await app.inject({
      method: 'POST',
      url: '/api/account/password',
      headers: { cookie: second.cookie },
      payload: {
        currentPassword: MEMBER_PASSWORD,
        newPassword: 'second-new-password-123',
        totpCode: second.recoveryCodes[0],
      },
    })
    expect(change.statusCode).toBe(200)
    expect(await db.get('SELECT 1 FROM oidc_totp_challenges WHERE user_id = $1', [secondId])).toBeUndefined()

    await seedChallenge(secondId, admin.orgId, 'challenge-removal')
    await db.run(
      `INSERT INTO account_recoveries
         (id, token_hash, user_id, org_id, created_by, reset_password, clear_totp, proof, expires_at, created_at)
       VALUES ('rec-1', 'hash-1', $1, $2, $3, 0, 1, 'password', $4, $4)`,
      [secondId, admin.orgId, admin.id, new Date(Date.now() + 60_000).toISOString()],
    )
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/members/${secondId}`,
      headers: { cookie: admin.cookie },
    })
    expect(removed.statusCode).toBe(200)
    expect(await db.get('SELECT 1 FROM oidc_totp_challenges WHERE user_id = $1', [secondId])).toBeUndefined()
    expect(await db.get('SELECT 1 FROM account_recoveries WHERE user_id = $1', [secondId])).toBeUndefined()
  })
})

describe('durable TOTP attempt budgets (#39)', () => {
  it('caps password-login codes per account across IPs and process limiters, then recovers on its own', async () => {
    const admin = await registerAdmin()
    const memberId = await createMember(admin.cookie)
    const member = await enrollTotp('member@example.com', MEMBER_PASSWORD)

    // Empty probes ("code required") are not guesses and don't spend the budget.
    for (let i = 0; i < 6; i += 1) {
      expect((await login('member@example.com', MEMBER_PASSWORD, '', `10.1.0.${i + 1}`)).statusCode).toBe(401)
    }

    for (let i = 0; i < TOTP_MAX_ATTEMPTS; i += 1) {
      resetRateLimits() // a restart clears the IP limiter; the account budget must not care
      const attempt = await login(
        'member@example.com',
        MEMBER_PASSWORD,
        wrongCode(member.secret),
        `10.2.0.${i + 1}`,
      )
      expect(attempt.statusCode).toBe(401)
    }

    resetRateLimits()
    const correctButLocked = await login(
      'member@example.com',
      MEMBER_PASSWORD,
      member.recoveryCodes[0],
      '10.2.0.99',
    )
    expect(correctButLocked.statusCode).toBe(429)
    expect(Number(correctButLocked.headers['retry-after'])).toBeGreaterThan(0)
    expect(cookiePair(correctButLocked)).toBe('')

    // Bounded, not permanent: once the window passes the member gets in
    // without an admin, and the recovery code wasn't consumed while locked.
    await db.run('UPDATE user_totp_attempts SET window_started_at = $1 WHERE user_id = $2', [
      new Date(Date.now() - 16 * 60_000).toISOString(),
      memberId,
    ])
    expect((await login('member@example.com', MEMBER_PASSWORD, member.recoveryCodes[0])).statusCode).toBe(200)
    expect(await db.get('SELECT 1 FROM user_totp_attempts WHERE user_id = $1', [memberId])).toBeUndefined()
  })

  it('kills an OIDC challenge after three wrong codes, whatever IP they come from', async () => {
    const admin = await registerAdmin()
    const memberId = await createMember(admin.cookie)
    const member = await enrollTotp('member@example.com', MEMBER_PASSWORD)
    const challenge = await seedChallenge(memberId, admin.orgId)

    for (let i = 0; i < 3; i += 1) {
      resetRateLimits()
      const attempt = await completeChallenge(challenge, wrongCode(member.secret), `10.3.0.${i + 1}`)
      expect(attempt.statusCode).toBe(401)
    }
    expect(await db.get('SELECT 1 FROM oidc_totp_challenges WHERE user_id = $1', [memberId])).toBeUndefined()
    const tooLate = await completeChallenge(challenge, member.recoveryCodes[0] as string, '10.3.0.99')
    expect(tooLate.statusCode).toBe(401)
    expect(cookiePair(tooLate)).toBe('')
  })

  it('holds the account cap under parallel guessing', async () => {
    const admin = await registerAdmin()
    const memberId = await createMember(admin.cookie)
    const member = await enrollTotp('member@example.com', MEMBER_PASSWORD)

    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        verifyAndConsumeUserTotp(db, memberId, wrongCode(member.secret)),
      ),
    )
    const checked = results.filter((r) => r.required && !r.locked)
    const locked = results.filter((r) => r.required && r.locked)
    expect(checked).toHaveLength(TOTP_MAX_ATTEMPTS)
    expect(locked).toHaveLength(12 - TOTP_MAX_ATTEMPTS)
  })
})
