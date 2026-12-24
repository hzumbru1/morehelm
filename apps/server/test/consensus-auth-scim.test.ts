/**
 * Focused security regression tests for Consensus Findings:
 *   - [F-G1]: Fresh re-auth on instance-admin seat routes, sensitive instance
 *     settings (email, oidc, openchamberImage, openTerminalImage), system
 *     update, and per-org OIDC; plus schema_migrations sentinel locking in
 *     assertRemovableInstanceAdmin.
 *   - [F-C8]: Unconditional recovery-hold, alreadyBound, and org-issuer checks
 *     in OIDC existingSsoSession under users FOR UPDATE, plus ssoReadiness /
 *     ssoPathBlockedForUser parity for password accounts bound to another issuer.
 *   - [F-C9]: RFC 7644 SCIM Group PATCH with op:"replace", omitted path, and
 *     value.members (including []/null, combined displayName+members, and entry
 *     ceiling) plus org-scoped DELETE FROM scim_group_members.
 *   - [F-G7]: Undelivered recovery email rollback restores any superseded
 *     account_recoveries hold row (all 12 columns) under users FOR UPDATE while
 *     still restoring sign-in when no prior hold existed.
 *   - [F-G6]: Offboarded grantee's open remote browser sessions are captured
 *     and closed immediately post-commit on both manual removal and SCIM
 *     deprovisioning without touching unrelated users' sessions.
 *   - [F-U5]: cleanupOrgMemberData deletes personal assistants (is_org_shared=0)
 *     in the departed org while preserving org-shared templates (is_org_shared=1)
 *     and assistants in other orgs.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso, withTransaction } from '../src/db.js'
import {
  RECOVERY_PENDING_PASSWORD_HASH,
  hasPendingRecovery,
  insertRecovery,
  inspectRecovery,
  rollbackUndeliveredRecovery,
  type AccountRecoveryRow,
} from '../src/account-recovery.js'
import { SSO_ONLY_PASSWORD_HASH, createSession } from '../src/auth.js'
import type { BrowserTabCloseFn } from '../src/device-grants.js'
import { serializeOpenTerminalConfig } from '../src/device/open-terminal.js'
import { FRESH_SESSION_MAX_AGE_MS } from '../src/fresh-reauth.js'
import {
  OIDC_ALLOW_EMAIL_LINK_ENV,
  OIDC_BROWSER_COOKIE,
  loadOidcConfig,
} from '../src/oidc.js'
import { saveOrgOidcSettings } from '../src/org-oidc.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerInstanceAdminRoutes } from '../src/routes/instance-admins.js'
import { registerMemberRoutes } from '../src/routes/members.js'
import { registerOrgOidcRoutes } from '../src/routes/org-oidc.js'
import { registerScimRoutes } from '../src/routes/scim.js'
import { registerSettingsRoutes } from '../src/routes/settings.js'
import { registerSystemRoutes } from '../src/routes/system.js'
import { registerTotpRoutes } from '../src/routes/totp.js'
import { createScimToken } from '../src/scim.js'
import { INSTANCE_SECRET_KEY_ENV, saveInstanceSettings } from '../src/settings.js'
import { ssoPathBlockedForUser, ssoReadiness } from '../src/sso-readiness.js'
import { generateTotpCode } from '../src/totp.js'
import { createTestDb } from './helpers/db.js'

const PASSWORD = 'password123456'
const SECRET_KEY_HEX = randomBytes(32).toString('hex')

interface TestUser {
  id: string
  email: string
  orgId: string
  cookie: string
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

function namedCookie(res: { headers: Record<string, unknown> }, name: string): string {
  const raw = res.headers['set-cookie']
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  const hit = list.find((entry) => entry.startsWith(`${name}=`))
  return hit ? (hit.split(';')[0] ?? '') : ''
}

async function registerUser(
  app: FastifyInstance,
  email: string,
  name: string,
  password = PASSWORD,
): Promise<TestUser> {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password, name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string; email: string }; org: { id: string } }
  return {
    id: body.user.id,
    email: body.user.email,
    orgId: body.org.id,
    cookie: sessionCookie(res),
  }
}

async function joinOrg(
  app: FastifyInstance,
  db: Db,
  user: TestUser,
  orgId: string,
  role: 'owner' | 'admin' | 'member',
): Promise<TestUser> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: user.email, password: PASSWORD },
  })
  expect(res.statusCode).toBe(200)
  return { ...user, orgId, cookie: sessionCookie(res) }
}

/* ------------------------------------------------------------------------- */
/* [F-G1] Fresh re-auth + instance-admin removal lock                        */
/* ------------------------------------------------------------------------- */

describe('[F-G1] fresh re-auth on privileged routes & instance-admin removal lock', () => {
  let db: Db
  let app: FastifyInstance
  let dockerCalls: string[]
  let savedKey: string | undefined

  beforeEach(async () => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    resetRateLimits()
    db = await createTestDb()
    dockerCalls = []
    app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerTotpRoutes(app, db)
    registerInstanceAdminRoutes(app, db)
    registerSettingsRoutes(app, db)
    registerOrgOidcRoutes(app, db)
    registerMemberRoutes(app, db)
    registerSystemRoutes(app, db, {
      runner: async (cmd, args) => {
        dockerCalls.push(`${cmd} ${args.join(' ')}`)
        return { code: 0, stdout: '27.0.0\n', stderr: '' }
      },
      dockerBin: 'docker',
      tailscaleBin: 'tailscale',
    })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
  })

  it('blocks session-only calls with 401 and allows valid fresh password/TOTP on all 6 endpoints', async () => {
    const admin = await registerUser(app, 'fg1-admin@example.com', 'Admin')
    const second = await registerUser(app, 'fg1-second@example.com', 'Second')

    // Enroll TOTP on admin so we prove both password + TOTP are checked.
    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/account/totp/setup',
      headers: { cookie: admin.cookie },
      payload: { password: PASSWORD },
    })
    expect(setupRes.statusCode).toBe(200)
    const { secretBase32 } = setupRes.json() as { secretBase32: string }
    const enableRes = await app.inject({
      method: 'POST',
      url: '/api/account/totp/enable',
      headers: { cookie: admin.cookie },
      payload: { code: generateTotpCode(secretBase32) },
    })
    expect(enableRes.statusCode).toBe(200)
    const recoveryCodes = (enableRes.json() as { recoveryCodes: string[] }).recoveryCodes
    expect(recoveryCodes.length).toBeGreaterThanOrEqual(8)
    let codeIdx = 0
    const nextCode = () => recoveryCodes[codeIdx++]!

    // 1. POST /api/admin/admins
    const grantNoAuth = await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: admin.cookie },
      payload: { email: second.email },
    })
    expect(grantNoAuth.statusCode).toBe(401)

    const grantNoTotp = await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: admin.cookie },
      payload: { email: second.email, password: PASSWORD },
    })
    expect(grantNoTotp.statusCode).toBe(401)

    const grantOk = await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: admin.cookie },
      payload: { email: second.email, password: PASSWORD, totpCode: nextCode() },
    })
    expect(grantOk.statusCode).toBe(200)

    // 2. DELETE /api/admin/admins/:userId
    const revokeNoAuth = await app.inject({
      method: 'DELETE',
      url: `/api/admin/admins/${second.id}`,
      headers: { cookie: admin.cookie },
    })
    expect(revokeNoAuth.statusCode).toBe(401)

    const revokeOk = await app.inject({
      method: 'DELETE',
      url: `/api/admin/admins/${second.id}`,
      headers: { cookie: admin.cookie },
      payload: { password: PASSWORD, totpCode: nextCode() },
    })
    expect(revokeOk.statusCode).toBe(200)

    // 3. POST /api/admin/system/update
    const updateNoAuth = await app.inject({
      method: 'POST',
      url: '/api/admin/system/update',
      headers: { cookie: admin.cookie },
      payload: {},
    })
    expect(updateNoAuth.statusCode).toBe(401)
    expect(dockerCalls).toHaveLength(0)

    const updateOk = await app.inject({
      method: 'POST',
      url: '/api/admin/system/update',
      headers: { cookie: admin.cookie },
      payload: { password: PASSWORD, totpCode: nextCode() },
    })
    expect(updateOk.statusCode).toBe(200)
    expect(dockerCalls.length).toBeGreaterThan(0)

    // 4. PUT /api/org/oidc
    const orgOidcNoAuth = await app.inject({
      method: 'PUT',
      url: '/api/org/oidc',
      headers: { cookie: admin.cookie },
      payload: { issuer: 'https://idp.example.com', defaultRole: 'admin' },
    })
    expect(orgOidcNoAuth.statusCode).toBe(401)

    const orgOidcOk = await app.inject({
      method: 'PUT',
      url: '/api/org/oidc',
      headers: { cookie: admin.cookie },
      payload: {
        issuer: 'https://idp.example.com',
        defaultRole: 'member',
        password: PASSWORD,
        totpCode: nextCode(),
      },
    })
    expect(orgOidcOk.statusCode).toBe(200)

    // 5. PUT /api/admin/settings — sensitive fields require re-auth, non-sensitive stays session-only.
    for (const sensitivePatch of [
      { email: null },
      { oidc: { issuer: 'https://idp.example.com', clientId: 'client-1' } },
      { openchamberImage: 'ghcr.io/acme/oc:1.0.0' },
      { openTerminalImage: 'ghcr.io/acme/ot:1.0.0' },
    ]) {
      const blocked = await app.inject({
        method: 'PUT',
        url: '/api/admin/settings',
        headers: { cookie: admin.cookie },
        payload: sensitivePatch,
      })
      expect(blocked.statusCode, JSON.stringify(sensitivePatch)).toBe(401)
    }

    // Non-sensitive setting remains session-only (no password or TOTP required).
    const retentionOk = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie: admin.cookie },
      payload: { auditRetentionDays: 14 },
    })
    expect(retentionOk.statusCode).toBe(200)
    expect((retentionOk.json() as { settings: { auditRetentionDays: number } }).settings.auditRetentionDays).toBe(14)

    resetRateLimits()
    const settingsOk = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie: admin.cookie },
      payload: {
        oidc: { issuer: 'https://idp.example.com', clientId: 'client-1' },
        openchamberImage: 'ghcr.io/acme/oc:1.0.0',
        openTerminalImage: 'ghcr.io/acme/ot:1.0.0',
        password: PASSWORD,
        totpCode: nextCode(),
      },
    })
    expect(settingsOk.statusCode).toBe(200)

    // 6. POST /api/admin/admins/transfer
    const transferNoAuth = await app.inject({
      method: 'POST',
      url: '/api/admin/admins/transfer',
      headers: { cookie: admin.cookie },
      payload: { email: second.email },
    })
    expect(transferNoAuth.statusCode).toBe(401)

    const transferOk = await app.inject({
      method: 'POST',
      url: '/api/admin/admins/transfer',
      headers: { cookie: admin.cookie },
      payload: { email: second.email, password: PASSWORD, totpCode: nextCode() },
    })
    expect(transferOk.statusCode).toBe(200)
  })

  it('accepts fresh SSO-only sessions (<10m) and rejects stale SSO-only sessions (>10m)', async () => {
    const admin = await registerUser(app, 'sso-admin@example.com', 'SSO Admin')
    await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [
      SSO_ONLY_PASSWORD_HASH,
      admin.id,
    ])
    const freshToken = await createSession(db, admin.id, 'oidc')
    const freshCookie = `wb_session=${freshToken}`

    const freshRes = await app.inject({
      method: 'PUT',
      url: '/api/org/oidc',
      headers: { cookie: freshCookie },
      payload: { defaultRole: 'member' },
    })
    expect(freshRes.statusCode).toBe(200)

    // Age the session past FRESH_SESSION_MAX_AGE_MS.
    const staleCreatedAt = new Date(Date.now() - FRESH_SESSION_MAX_AGE_MS - 60_000).toISOString()
    await db.run('UPDATE sessions SET created_at = $1 WHERE user_id = $2', [
      staleCreatedAt,
      admin.id,
    ])
    const staleRes = await app.inject({
      method: 'PUT',
      url: '/api/org/oidc',
      headers: { cookie: freshCookie },
      payload: { defaultRole: 'admin' },
    })
    expect(staleRes.statusCode).toBe(401)
  })

  it('assertRemovableInstanceAdmin prevents removing the last instance admin with an active org membership', async () => {
    const first = await registerUser(app, 'ia-first@example.com', 'IA First')
    const secondRaw = await registerUser(app, 'ia-second@example.com', 'IA Second')
    const second = await joinOrg(app, db, secondRaw, first.orgId, 'owner')

    // Promote second to instance admin too.
    const grant = await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: first.cookie },
      payload: { userId: second.id, password: PASSWORD },
    })
    expect(grant.statusCode).toBe(200)

    // Remove second from the org: succeeds because first is still an active instance admin.
    const removeSecond = await app.inject({
      method: 'DELETE',
      url: `/api/members/${second.id}`,
      headers: { cookie: first.cookie },
    })
    expect(removeSecond.statusCode).toBe(200)

    // Add a third org owner (NOT instance admin) and try removing first (last active instance admin) -> 403/409.
    const thirdRaw = await registerUser(app, 'ia-third@example.com', 'IA Third')
    const third = await joinOrg(app, db, thirdRaw, first.orgId, 'owner')
    // Even if second still has an instance_admins row, second has NO remaining org membership!
    // Promote third to instance admin? No — test directly: promote third to instance admin, then
    // concurrent removal of first (by third) and third (by first) keeps >= 1 active instance admin.
    const grantThird = await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: first.cookie },
      payload: { userId: third.id, password: PASSWORD },
    })
    expect(grantThird.statusCode).toBe(200)

    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/api/members/${third.id}`,
        headers: { cookie: first.cookie },
      }),
      app.inject({
        method: 'DELETE',
        url: `/api/members/${first.id}`,
        headers: { cookie: third.cookie },
      }),
    ])
    const statuses = [r1.statusCode, r2.statusCode].sort()
    expect(statuses[0]).toBe(200)
    expect([403, 404, 409]).toContain(statuses[1])

    // At least one instance admin with an active membership remains.
    const remaining = await db.get<{ count: number | string }>(
      `SELECT COUNT(*) AS count
         FROM instance_admins ia
        WHERE EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = ia.user_id)`,
    )
    expect(Number(remaining?.count ?? 0)).toBeGreaterThanOrEqual(1)
  })
})

/* ------------------------------------------------------------------------- */
/* [F-C8] OIDC existingSsoSession guards + ssoReadiness parity               */
/* ------------------------------------------------------------------------- */

class MinimalFakeOidcProvider {
  issuer = ''
  email = 'victim@example.com'
  name = 'Victim'
  emailVerified = true
  subject = 'sub-1'

  private server: Server | null = null
  private keys!: { privateKey: CryptoKey; publicKey: CryptoKey }
  private jwk!: JWK
  private pending = new Map<
    string,
    { nonce: string; codeChallenge: string | null; email: string; emailVerified: boolean; name: string; subject: string }
  >()

  async start(): Promise<void> {
    this.keys = await generateKeyPair('RS256')
    const jwk = await exportJWK(this.keys.publicKey)
    this.jwk = { ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }
    this.server = createServer((req, res) => {
      void this.handle(req, res)
    })
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve))
    const addr = this.server.address() as AddressInfo
    this.issuer = `http://127.0.0.1:${addr.port}`
  }

  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = null
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.issuer)
    if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
        }),
      )
      return
    }
    if (req.method === 'GET' && url.pathname === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [this.jwk] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/authorize') {
      const state = url.searchParams.get('state') ?? ''
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const nonce = url.searchParams.get('nonce') ?? ''
      const codeChallenge = url.searchParams.get('code_challenge')
      const code = randomBytes(16).toString('base64url')
      this.pending.set(code, {
        nonce,
        codeChallenge,
        email: this.email,
        emailVerified: this.emailVerified,
        name: this.name,
        subject: this.subject,
      })
      const back = new URL(redirectUri)
      back.searchParams.set('code', code)
      back.searchParams.set('state', state)
      res.writeHead(302, { location: back.toString() }).end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
      const code = params.get('code') ?? ''
      const grant = this.pending.get(code)
      this.pending.delete(code)
      if (!grant) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }))
        return
      }
      const verifier = params.get('code_verifier') ?? ''
      if (grant.codeChallenge) {
        const expected = createHash('sha256').update(verifier).digest('base64url')
        if (expected !== grant.codeChallenge) {
          res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
      }
      const idToken = await new SignJWT({
        sub: grant.subject,
        email: grant.email,
        email_verified: grant.emailVerified,
        name: grant.name,
        nonce: grant.nonce,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(this.issuer)
        .setAudience('overseeker-fc8')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(this.keys.privateKey)
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300, id_token: idToken }),
      )
      return
    }
    res.writeHead(404).end()
  }
}

describe('[F-C8] OIDC existingSsoSession unconditional checks & ssoReadiness parity', () => {
  const provider = new MinimalFakeOidcProvider()
  let db: Db
  let app: FastifyInstance
  let savedEnv: Record<string, string | undefined>
  const ENV_KEYS = [
    'OIDC_ISSUER',
    'OIDC_CLIENT_ID',
    'OIDC_CLIENT_SECRET',
    'OIDC_REDIRECT_URI',
    OIDC_ALLOW_EMAIL_LINK_ENV,
  ]

  beforeAll(async () => {
    await provider.start()
  })

  afterAll(async () => {
    await provider.stop()
  })

  beforeEach(async () => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
    process.env.OIDC_ISSUER = provider.issuer
    process.env.OIDC_CLIENT_ID = 'overseeker-fc8'
    process.env.OIDC_CLIENT_SECRET = 'secret-fc8'
    process.env.OIDC_REDIRECT_URI = 'http://127.0.0.1:8787/api/auth/oidc/callback'
    process.env[OIDC_ALLOW_EMAIL_LINK_ENV] = 'true'

    resetRateLimits()
    db = await createTestDb()
    app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  })

  async function runOidcLogin(opts: { email: string; subject: string }): Promise<{
    location: string
    sessionCookie: string
  }> {
    provider.email = opts.email
    provider.subject = opts.subject
    provider.emailVerified = true
    resetRateLimits()
    const start = await app.inject({ method: 'GET', url: '/api/auth/oidc/start' })
    expect(start.statusCode).toBe(302)
    const browserCookie = namedCookie(start, OIDC_BROWSER_COOKIE)
    const authRes = await fetch(start.headers.location as string, { redirect: 'manual' })
    expect(authRes.status).toBe(302)
    const callbackUrl = new URL(authRes.headers.get('location')!)
    const done = await app.inject({
      method: 'GET',
      url: `${callbackUrl.pathname}${callbackUrl.search}`,
      headers: { cookie: browserCookie },
    })
    expect(done.statusCode).toBe(302)
    return {
      location: String(done.headers.location ?? ''),
      sessionCookie: namedCookie(done, 'wb_session'),
    }
  }

  it('blocks second subject auto-link on an already-bound password account under OIDC_ALLOW_EMAIL_LINK=true', async () => {
    const user = await registerUser(app, 'bound-pw@example.com', 'Bound PW')
    // First-time link succeeds legitimately.
    const first = await runOidcLogin({ email: user.email, subject: 'sub-legit' })
    expect(first.location).toBe('/')
    expect(first.sessionCookie).toContain('wb_session=')

    // Second subject with same verified email MUST be refused, with no new oidc_identities row.
    const second = await runOidcLogin({ email: user.email, subject: 'sub-attacker' })
    expect(second.location).toBe('/?sso_error=sso_link_required')
    expect(second.sessionCookie).toBe('')

    const rows = await db.all<{ subject: string }>(
      'SELECT subject FROM oidc_identities WHERE user_id = $1',
      [user.id],
    )
    expect(rows.map((r) => r.subject)).toEqual(['sub-legit'])
  })

  it('refuses auto-linking and writes zero oidc_identities rows while a recovery hold is pending', async () => {
    const admin = await registerUser(app, 'rec-admin@example.com', 'Rec Admin')
    const user = await registerUser(app, 'rec-victim@example.com', 'Rec Victim')
    await withTransaction(db, async (tx) => {
      await insertRecovery(tx, {
        userId: user.id,
        orgId: user.orgId,
        createdBy: admin.id,
        plan: { resetPassword: false, clearTotp: true, proof: 'password' },
      })
    })

    const attempt = await runOidcLogin({ email: user.email, subject: 'sub-during-hold' })
    expect(attempt.location).toBe('/?sso_error=sso_recovery_pending')
    expect(attempt.sessionCookie).toBe('')

    const identities = await db.all('SELECT * FROM oidc_identities WHERE user_id = $1', [user.id])
    expect(identities).toHaveLength(0)
  })

  it('enforces org OIDC issuer policy on password accounts under OIDC_ALLOW_EMAIL_LINK=true', async () => {
    const user = await registerUser(app, 'org-issuer-pw@example.com', 'Org Issuer PW')
    await saveOrgOidcSettings(db, user.orgId, { issuer: 'https://different-idp.example.com' })

    const mismatch = await runOidcLogin({ email: user.email, subject: 'sub-wrong-idp' })
    expect(mismatch.location).toBe('/?sso_error=sso_link_required')
    expect(mismatch.sessionCookie).toBe('')

    const identities = await db.all('SELECT * FROM oidc_identities WHERE user_id = $1', [user.id])
    expect(identities).toHaveLength(0)

    // Matching org issuer allows legitimate first-time link.
    await saveOrgOidcSettings(db, user.orgId, { issuer: provider.issuer })
    const matched = await runOidcLogin({ email: user.email, subject: 'sub-right-idp' })
    expect(matched.location).toBe('/')
    expect(matched.sessionCookie).toContain('wb_session=')
  })

  it('ssoReadiness & ssoPathBlockedForUser flag password accounts already bound to another issuer as unlinked_password', async () => {
    const owner = await registerUser(app, 'ready-owner@example.com', 'Ready Owner')
    const boundOtherRaw = await registerUser(app, 'bound-other@example.com', 'Bound Other')
    const boundOther = await joinOrg(app, db, boundOtherRaw, owner.orgId, 'member')
    const freshPwRaw = await registerUser(app, 'fresh-pw@example.com', 'Fresh PW')
    const freshPw = await joinOrg(app, db, freshPwRaw, owner.orgId, 'member')

    // Bind boundOther to a DIFFERENT issuer.
    await db.run(
      'INSERT INTO oidc_identities (issuer, subject, user_id, created_at) VALUES ($1, $2, $3, $4)',
      ['https://old-idp.example.com', 'old-sub', boundOther.id, nowIso()],
    )
    // Bind owner to current issuer.
    await db.run(
      'INSERT INTO oidc_identities (issuer, subject, user_id, created_at) VALUES ($1, $2, $3, $4)',
      [provider.issuer, 'owner-sub', owner.id, nowIso()],
    )

    const config = await loadOidcConfig(db)
    expect(config?.allowEmailLink).toBe(true)

    const readiness = await ssoReadiness(db, owner.orgId, config!)
    // freshPw (0 identities + allowEmailLink=true) is NOT blocked; boundOther (>0 identities, !linked_to_issuer) IS blocked!
    expect(readiness.blockedMembers).toEqual([
      expect.objectContaining({
        userId: boundOther.id,
        email: boundOther.email,
        reason: 'unlinked_password',
      }),
    ])

    // Enable require_sso_login policy and check ssoPathBlockedForUser parity.
    await db.run(
      `INSERT INTO org_governance_policies (org_id, require_sso_login, updated_at)
       VALUES ($1, 1, $2)
       ON CONFLICT (org_id) DO UPDATE SET require_sso_login = 1`,
      [owner.orgId, nowIso()],
    )
    expect(await ssoPathBlockedForUser(db, owner.orgId, boundOther.id)).toBe(true)
    expect(await ssoPathBlockedForUser(db, owner.orgId, freshPw.id)).toBe(false)
    expect(await ssoPathBlockedForUser(db, owner.orgId, owner.id)).toBe(false)
  })
})

/* ------------------------------------------------------------------------- */
/* [F-C9] SCIM Group PATCH omitted-path replace with value.members           */
/* ------------------------------------------------------------------------- */

describe('[F-C9] SCIM PATCH /api/scim/v2/Groups/:id omitted-path replace members', () => {
  let db: Db
  let app: FastifyInstance

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerScimRoutes(app, db)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('handles op:"replace" with omitted path and value.members ([]/null/replacement) and preserves members when members key is omitted', async () => {
    const owner = await registerUser(app, 'scim-owner@example.com', 'Owner')
    const aliceRaw = await registerUser(app, 'scim-alice@example.com', 'Alice')
    const alice = await joinOrg(app, db, aliceRaw, owner.orgId, 'member')
    const bobRaw = await registerUser(app, 'scim-bob@example.com', 'Bob')
    const bob = await joinOrg(app, db, bobRaw, owner.orgId, 'member')

    const { bearerToken } = await createScimToken(db, {
      orgId: owner.orgId,
      name: 'IdP',
      createdBy: owner.id,
    })
    const authHeader = { authorization: `Bearer ${bearerToken}` }

    // Create an admin-mapped SCIM group containing Alice.
    const created = await app.inject({
      method: 'POST',
      url: '/api/scim/v2/Groups',
      headers: authHeader,
      payload: {
        displayName: 'Admins',
        members: [{ value: alice.id }],
      },
    })
    expect(created.statusCode).toBe(201)
    const groupId = (created.json() as { id: string }).id
    await db.run('UPDATE scim_groups SET mapped_role = $1 WHERE id = $2', ['admin', groupId])
    // Reconcile via add/replace so Alice gets promoted with scim provenance.
    const promote = await app.inject({
      method: 'PATCH',
      url: `/api/scim/v2/Groups/${groupId}`,
      headers: authHeader,
      payload: {
        Operations: [{ op: 'replace', value: { members: [{ value: alice.id }] } }],
      },
    })
    expect(promote.statusCode).toBe(200)
    const roleOf = async (uid: string) =>
      (
        await db.get<{ role: string }>(
          'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
          [owner.orgId, uid],
        )
      )?.role
    expect(await roleOf(alice.id)).toBe('admin')

    // Legitimate rename WITHOUT `members` key preserves existing members and admin role.
    const renameOnly = await app.inject({
      method: 'PATCH',
      url: `/api/scim/v2/Groups/${groupId}`,
      headers: authHeader,
      payload: {
        Operations: [{ op: 'replace', value: { displayName: 'Core Admins' } }],
      },
    })
    expect(renameOnly.statusCode).toBe(200)
    expect((renameOnly.json() as { displayName: string; members: unknown[] }).displayName).toBe('Core Admins')
    expect((renameOnly.json() as { members: unknown[] }).members).toHaveLength(1)
    expect(await roleOf(alice.id)).toBe('admin')

    // RFC 7644 omitted-path replace with `members: []` empties the group and demotes Alice to member!
    const clearEmpty = await app.inject({
      method: 'PATCH',
      url: `/api/scim/v2/Groups/${groupId}`,
      headers: authHeader,
      payload: {
        Operations: [{ op: 'replace', value: { members: [] } }],
      },
    })
    expect(clearEmpty.statusCode).toBe(200)
    expect((clearEmpty.json() as { members: unknown[] }).members).toEqual([])
    expect(await roleOf(alice.id)).toBe('member')

    // Combined displayName + members replacement in one op promotes Bob and renames group.
    const swapToBob = await app.inject({
      method: 'PATCH',
      url: `/api/scim/v2/Groups/${groupId}`,
      headers: authHeader,
      payload: {
        Operations: [
          { op: 'replace', value: { displayName: 'Platform Admins', members: [{ value: bob.id }] } },
        ],
      },
    })
    expect(swapToBob.statusCode).toBe(200)
    expect((swapToBob.json() as { displayName: string }).displayName).toBe('Platform Admins')
    expect(await roleOf(bob.id)).toBe('admin')
    expect(await roleOf(alice.id)).toBe('member')

    // Omitted-path replace with `members: null` clears the group and demotes Bob too.
    const clearNull = await app.inject({
      method: 'PATCH',
      url: `/api/scim/v2/Groups/${groupId}`,
      headers: authHeader,
      payload: {
        Operations: [{ op: 'replace', value: { members: null } }],
      },
    })
    expect(clearNull.statusCode).toBe(200)
    expect((clearNull.json() as { members: unknown[] }).members).toEqual([])
    expect(await roleOf(bob.id)).toBe('member')

    // Pre-validation entry ceiling catches oversized omitted-path replace.value.members (> 1000).
    const oversized = await app.inject({
      method: 'PATCH',
      url: `/api/scim/v2/Groups/${groupId}`,
      headers: authHeader,
      payload: {
        Operations: [
          {
            op: 'replace',
            value: {
              members: Array.from({ length: 1001 }, (_, i) => ({ value: `u-${i}` })),
            },
          },
        ],
      },
    })
    expect(oversized.statusCode).toBe(400)
    expect((oversized.json() as { scimType?: string }).scimType).toBe('tooMany')
  })
})

/* ------------------------------------------------------------------------- */
/* [F-G7] Recovery rollback preserves pre-existing recovery hold             */
/* ------------------------------------------------------------------------- */

describe('[F-G7] rollbackUndeliveredRecovery preserves superseded recovery hold', () => {
  let db: Db
  let app: FastifyInstance
  let savedKey: string | undefined
  let savedPublicUrl: string | undefined

  beforeEach(async () => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    savedPublicUrl = process.env.PUBLIC_URL
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    process.env.PUBLIC_URL = 'https://hub.example.com'
    resetRateLimits()
    db = await createTestDb()
    app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerMemberRoutes(app, db)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
    if (savedPublicUrl === undefined) delete process.env.PUBLIC_URL
    else process.env.PUBLIC_URL = savedPublicUrl
  })

  it('restores the prior TOTP-reset recovery hold row verbatim when a second emailed recovery fails to deliver', async () => {
    const admin = await registerUser(app, 'fg7-admin@example.com', 'Admin')
    const memberRaw = await registerUser(app, 'fg7-member@example.com', 'Member')
    const member = await joinOrg(app, db, memberRaw, admin.orgId, 'member')

    const origHash = (
      await db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [
        member.id,
      ])
    )!.password_hash

    // Seed an active TOTP-reset recovery hold (with non-zero attempts & pending ciphertext).
    const prior = await withTransaction(db, (tx) =>
      insertRecovery(tx, {
        userId: member.id,
        orgId: admin.orgId,
        createdBy: admin.id,
        plan: { resetPassword: false, clearTotp: true, proof: 'password' },
      }),
    )
    await db.run(
      'UPDATE account_recoveries SET attempts = 3, pending_totp_secret_ciphertext = $1 WHERE id = $2',
      ['sealed-pending-secret', prior.id],
    )
    const beforeRow = await db.get<AccountRecoveryRow>(
      'SELECT * FROM account_recoveries WHERE id = $1',
      [prior.id],
    )
    expect(beforeRow).toBeTruthy()

    // Point SMTP at an unreachable loopback port so delivery fails (502) and triggers rollback.
    await saveInstanceSettings(db, {
      email: {
        preset: 'custom',
        host: '127.0.0.1',
        port: 1,
        username: 'hub@example.com',
        password: 'smtp-password',
        tls: 'none',
        from: 'hub@example.com',
      },
    })

    const failed = await app.inject({
      method: 'POST',
      url: `/api/members/${member.id}/password`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: PASSWORD },
    })
    expect(failed.statusCode).toBe(502)

    // Prior hold row is STILL active with all 12 columns intact!
    expect(await hasPendingRecovery(db, member.id)).toBe(true)
    const afterRow = await db.get<AccountRecoveryRow>(
      'SELECT * FROM account_recoveries WHERE user_id = $1',
      [member.id],
    )
    expect(afterRow).toEqual(beforeRow)

    // Password hash was restored from recovery$pending back to origHash (needed for proof='password'),
    // yet ordinary sign-in stays BLOCKED by the restored hold row!
    const hashAfter = (
      await db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [
        member.id,
      ])
    )!.password_hash
    expect(hashAfter).toBe(origHash)

    resetRateLimits()
    const loginBlocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: member.email, password: PASSWORD },
    })
    expect(loginBlocked.statusCode).toBe(403)
    expect((loginBlocked.json() as { error?: string }).error).toContain('recovery')
    // And the original recovery token is still redeemable/inspectable.
    const inspected = await inspectRecovery(db, prior.token)
    expect(inspected.email).toBe(member.email)
    expect(inspected.requiresTotpEnrollment).toBe(true)

    // SSO-only account with an active recovery hold also keeps its hold on failing mailer.
    const ssoRaw = await registerUser(app, 'fg7-sso@example.com', 'SSO Member')
    const ssoMember = await joinOrg(app, db, ssoRaw, admin.orgId, 'member')
    await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [
      SSO_ONLY_PASSWORD_HASH,
      ssoMember.id,
    ])
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, enabled_at, updated_at)
       VALUES ($1, 'sealed-totp', 1, '[]', $2, $2)`,
      [ssoMember.id, nowIso()],
    )
    const ssoPrior = await withTransaction(db, (tx) =>
      insertRecovery(tx, {
        userId: ssoMember.id,
        orgId: admin.orgId,
        createdBy: admin.id,
        plan: { resetPassword: false, clearTotp: true, proof: 'none' },
      }),
    )
    resetRateLimits()
    const ssoFailed = await app.inject({
      method: 'POST',
      url: `/api/members/${ssoMember.id}/totp/reset`,
      headers: { cookie: admin.cookie },
      payload: { adminPassword: PASSWORD },
    })
    expect(ssoFailed.statusCode).toBe(502)
    expect(await hasPendingRecovery(db, ssoMember.id)).toBe(true)
    const ssoAfter = await db.get<AccountRecoveryRow>(
      'SELECT * FROM account_recoveries WHERE user_id = $1',
      [ssoMember.id],
    )
    expect(ssoAfter?.id).toBe(ssoPrior.id)
  })

  it('restores normal sign-in when rolling back a failed recovery with no prior hold, and is a no-op if superseded', async () => {
    const admin = await registerUser(app, 'fg7-admin2@example.com', 'Admin 2')
    const memberRaw = await registerUser(app, 'fg7-clean@example.com', 'Clean Member')
    const member = await joinOrg(app, db, memberRaw, admin.orgId, 'member')
    const origHash = (
      await db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [
        member.id,
      ])
    )!.password_hash

    // Case 1: no prior hold -> rollback restores sign-in.
    const first = await withTransaction(db, (tx) =>
      insertRecovery(tx, {
        userId: member.id,
        orgId: admin.orgId,
        createdBy: admin.id,
        plan: { resetPassword: true, clearTotp: false, proof: 'none' },
      }),
    )
    expect(first.superseded).toBeNull()
    await rollbackUndeliveredRecovery(db, {
      id: first.id,
      userId: member.id,
      priorPasswordHash: origHash,
      supersededRecovery: first.superseded,
    })
    expect(await hasPendingRecovery(db, member.id)).toBe(false)
    resetRateLimits()
    const loginOk = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: member.email, password: PASSWORD },
    })
    expect(loginOk.statusCode).toBe(200)

    // Case 2: if another recovery superseded `second` before rollback runs, rollback is a no-op.
    const holdA = await withTransaction(db, (tx) =>
      insertRecovery(tx, {
        userId: member.id,
        orgId: admin.orgId,
        createdBy: admin.id,
        plan: { resetPassword: false, clearTotp: true, proof: 'password' },
      }),
    )
    const holdB = await withTransaction(db, (tx) =>
      insertRecovery(tx, {
        userId: member.id,
        orgId: admin.orgId,
        createdBy: admin.id,
        plan: { resetPassword: true, clearTotp: true, proof: 'none' },
      }),
    )
    expect(holdB.superseded?.id).toBe(holdA.id)
    const holdC = await withTransaction(db, (tx) =>
      insertRecovery(tx, {
        userId: member.id,
        orgId: admin.orgId,
        createdBy: admin.id,
        plan: { resetPassword: true, clearTotp: false, proof: 'none' },
      }),
    )
    await rollbackUndeliveredRecovery(db, {
      id: holdB.id,
      userId: member.id,
      priorPasswordHash: origHash,
      supersededRecovery: holdB.superseded,
    })
    const active = await db.all<{ id: string }>(
      'SELECT id FROM account_recoveries WHERE user_id = $1',
      [member.id],
    )
    expect(active.map((r) => r.id)).toEqual([holdC.id])
    const hashNow = (
      await db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [
        member.id,
      ])
    )!.password_hash
    expect(hashNow).toBe(RECOVERY_PENDING_PASSWORD_HASH)
  })
})

/* ------------------------------------------------------------------------- */
/* [F-G6] & [F-U5] Offboarding browser sessions & assistants cleanup         */
/* ------------------------------------------------------------------------- */

describe('[F-G6] & [F-U5] offboarding closes grantee browser sessions & cleans personal assistants', () => {
  let db: Db
  let app: FastifyInstance
  let closeBrowserTab: ReturnType<typeof vi.fn<BrowserTabCloseFn>>
  let savedKey: string | undefined

  beforeEach(async () => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    resetRateLimits()
    db = await createTestDb()
    closeBrowserTab = vi.fn<BrowserTabCloseFn>(async () => true)
    app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerMemberRoutes(app, db, { closeBrowserTab })
    registerScimRoutes(app, db, { closeBrowserTab })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
  })

  async function seedOpenTerminalDevice(orgId: string, ownerUserId: string): Promise<string> {
    const deviceId = newId()
    const configJson = serializeOpenTerminalConfig({
      baseUrl: 'http://127.0.0.1:8123',
      token: 'ot-secret-token',
    })
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'shared-ot', 'open-terminal', 'online', '{}', $4, $5)`,
      [deviceId, orgId, ownerUserId, configJson, nowIso()],
    )
    return deviceId
  }

  async function seedBrowserSession(input: {
    orgId: string
    deviceId: string
    userId: string
    sessionId: string
    sessionKey: string
  }): Promise<string> {
    const id = newId()
    await db.run(
      `INSERT INTO device_grant_browser_sessions
         (id, org_id, device_id, user_id, grant_id, session_id, session_key, created_at)
       VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)`,
      [id, input.orgId, input.deviceId, input.userId, input.sessionId, input.sessionKey, nowIso()],
    )
    return id
  }

  it('[F-G6] immediately closes an offboarded grantee browser session on manual removal and SCIM deprovisioning without touching bystanders', async () => {
    const owner = await registerUser(app, 'fg6-owner@example.com', 'Owner')
    const granteeManual = await joinOrg(
      app,
      db,
      await registerUser(app, 'fg6-grantee-manual@example.com', 'Grantee Manual'),
      owner.orgId,
      'member',
    )
    const granteeScim = await joinOrg(
      app,
      db,
      await registerUser(app, 'fg6-grantee-scim@example.com', 'Grantee SCIM'),
      owner.orgId,
      'member',
    )
    const bystander = await joinOrg(
      app,
      db,
      await registerUser(app, 'fg6-bystander@example.com', 'Bystander'),
      owner.orgId,
      'member',
    )

    const deviceId = await seedOpenTerminalDevice(owner.orgId, owner.id)
    const manualSessId = await seedBrowserSession({
      orgId: owner.orgId,
      deviceId,
      userId: granteeManual.id,
      sessionId: 'sess-manual',
      sessionKey: 'key-manual',
    })
    const scimSessId = await seedBrowserSession({
      orgId: owner.orgId,
      deviceId,
      userId: granteeScim.id,
      sessionId: 'sess-scim',
      sessionKey: 'key-scim',
    })
    const bystanderSessId = await seedBrowserSession({
      orgId: owner.orgId,
      deviceId,
      userId: bystander.id,
      sessionId: 'sess-bystander',
      sessionKey: 'key-bystander',
    })

    // 1. Manual removal closes granteeManual's browser session immediately post-commit.
    const removedManual = await app.inject({
      method: 'DELETE',
      url: `/api/members/${granteeManual.id}`,
      headers: { cookie: owner.cookie },
    })
    expect(removedManual.statusCode).toBe(200)
    expect(closeBrowserTab).toHaveBeenCalledTimes(1)
    expect(closeBrowserTab).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'http://127.0.0.1:8123' }),
      { sessionId: 'sess-manual', sessionKey: 'key-manual' },
    )
    const manualRow = await db.get<{ closed_at: string | null }>(
      'SELECT closed_at FROM device_grant_browser_sessions WHERE id = $1',
      [manualSessId],
    )
    expect(manualRow?.closed_at).not.toBeNull()

    // 2. SCIM deprovisioning closes granteeScim's browser session immediately post-commit.
    const { bearerToken } = await createScimToken(db, {
      orgId: owner.orgId,
      name: 'SCIM IdP',
      createdBy: owner.id,
    })
    const removedScim = await app.inject({
      method: 'DELETE',
      url: `/api/scim/v2/Users/${granteeScim.id}`,
      headers: { authorization: `Bearer ${bearerToken}` },
    })
    expect(removedScim.statusCode).toBe(204)
    expect(closeBrowserTab).toHaveBeenCalledTimes(2)
    expect(closeBrowserTab).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'http://127.0.0.1:8123' }),
      { sessionId: 'sess-scim', sessionKey: 'key-scim' },
    )
    const scimRow = await db.get<{ closed_at: string | null }>(
      'SELECT closed_at FROM device_grant_browser_sessions WHERE id = $1',
      [scimSessId],
    )
    expect(scimRow?.closed_at).not.toBeNull()

    // Bystander's browser session on the same device remains open and untouched.
    const bystanderRow = await db.get<{ closed_at: string | null; close_requested_at: string | null }>(
      'SELECT closed_at, close_requested_at FROM device_grant_browser_sessions WHERE id = $1',
      [bystanderSessId],
    )
    expect(bystanderRow).toEqual({ closed_at: null, close_requested_at: null })
  })

  it('[F-U5] deletes personal assistants (is_org_shared=0) in the departed org while keeping org-shared templates and other-org assistants', async () => {
    const owner = await registerUser(app, 'fu5-owner@example.com', 'Owner')
    const departing = await registerUser(app, 'fu5-admin@example.com', 'Departing Admin')
    // Departing belongs to BOTH their own Org B and Owner's Org A (as admin).
    const otherOrgId = departing.orgId
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      owner.orgId,
      departing.id,
      'admin',
    ])

    const insertAssistant = async (
      orgId: string,
      ownerUserId: string,
      isOrgShared: number,
      name: string,
    ): Promise<string> => {
      const id = newId()
      const now = nowIso()
      await db.run(
        `INSERT INTO assistants
           (id, org_id, owner_user_id, is_org_shared, name, instructions, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'test instructions', $6, $6)`,
        [id, orgId, ownerUserId, isOrgShared, name, now],
      )
      return id
    }

    const personalOrgA = await insertAssistant(owner.orgId, departing.id, 0, 'Personal A')
    const sharedOrgA = await insertAssistant(owner.orgId, departing.id, 1, 'Shared Template A')
    const personalOrgB = await insertAssistant(otherOrgId, departing.id, 0, 'Personal B')
    const ownerPersonalA = await insertAssistant(owner.orgId, owner.id, 0, 'Owner Personal A')

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/members/${departing.id}`,
      headers: { cookie: owner.cookie },
    })
    expect(removed.statusCode).toBe(200)

    const remainingIds = (
      await db.all<{ id: string }>('SELECT id FROM assistants ORDER BY id')
    ).map((r) => r.id)
    expect(remainingIds).not.toContain(personalOrgA)
    expect(remainingIds).toContain(sharedOrgA)
    expect(remainingIds).toContain(personalOrgB)
    expect(remainingIds).toContain(ownerPersonalA)
  })
})
