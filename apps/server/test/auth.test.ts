/**
 * Auth tests: scrypt hashing, sessions, register/login/logout/me over Fastify inject.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import {
  SESSION_TTL_MS,
  createSession,
  destroySession,
  getSessionUser,
  hashPassword,
  hashSessionToken,
  loginUser,
  registerUser,
  verifyPassword,  createSessionIfPasswordCurrent,  verifyLoginCredentials,  setUserPassword,  destroyUserSessions,
} from '../src/auth.js'
import {
  ALLOW_REGISTRATION_ENV,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  SETUP_TOKEN_ENV,
  registerAuthRoutes,
} from '../src/routes/auth.js'
import { registerMemberRoutes } from '../src/routes/members.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
  instanceAdmin: boolean
}

/** Test app: cookie plugin + the real route plugins, in-memory db. */
async function buildApp(db: Db): Promise<FastifyInstance> {
  resetRateLimits()
  const app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  await app.ready()
  return app
}

function setCookieHeaders(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers['set-cookie']
  if (Array.isArray(raw)) return raw.filter((value): value is string => typeof value === 'string')
  return typeof raw === 'string' ? [raw] : []
}

function setCookieHeader(res: { headers: Record<string, unknown> }): string {
  return setCookieHeaders(res)[0] ?? ''
}

/** `wb_session=<token>` only, suitable for a Cookie request header. */
function sessionCookie(res: { headers: Record<string, unknown> }): string {
  return setCookieHeader(res).split(';')[0] ?? ''
}

async function register(
  app: FastifyInstance,
  payload: { email: string; password: string; name: string; setupToken?: string },
): Promise<{ status: number; body: SessionUserBody; cookie: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload })
  return { status: res.statusCode, body: res.json() as SessionUserBody, cookie: sessionCookie(res) }
}

describe('password hashing', () => {
  it('hashes with scrypt and a per-call salt, verifies correctly', () => {
    const a = hashPassword('correct horse battery staple')
    const b = hashPassword('correct horse battery staple')

    expect(a).not.toBe('correct horse battery staple')
    expect(a.startsWith('scrypt$')).toBe(true)
    expect(a).not.toBe(b) // unique salt per hash
    expect(verifyPassword('correct horse battery staple', a)).toBe(true)
    expect(verifyPassword('wrong password', a)).toBe(false)
    expect(verifyPassword('correct horse battery staple', b)).toBe(true)
  })

  it('rejects malformed stored hashes instead of throwing', () => {
    expect(verifyPassword('x', '')).toBe(false)
    expect(verifyPassword('x', 'plaintext')).toBe(false)
    expect(verifyPassword('x', 'scrypt$16384$8$1$zz$zz')).toBe(false)
  })
})

describe('sessions', () => {
  let db: Db
  let token: string
  let userId: string

  beforeEach(async () => {
    db = await createTestDb()
    // registerUser is the cheapest way to get a user + org membership
    const session = await registerUser(db, { email: 'sess@example.com', password: 'hunter2', name: 'Sam' })
    userId = session.user.id
    token = await createSession(db, userId)
  })

  afterEach(async () => {
    await db.close()
  })

  it('stores only the SHA-256 hash of the token', async () => {
    const row = await db.get<{ token_hash: string; user_id: string }>(
      'SELECT token_hash, user_id FROM sessions WHERE user_id = $1',
      [userId],
    )
    expect(row).toBeDefined()
    expect(row?.token_hash).toBe(hashSessionToken(token))
    expect(row?.token_hash).not.toBe(token)
    expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('resolves a valid token to its SessionUser and destroys it on logout', async () => {
    const session = await getSessionUser(db, token)
    expect(session?.user.id).toBe(userId)
    expect(session?.org.name).toBe("Sam's workspace")
    expect(session?.role).toBe('owner')

    await destroySession(db, token)
    expect(await getSessionUser(db, token)).toBeNull()
  })

  it('rejects expired tokens and prunes them', async () => {
    await db.run('UPDATE sessions SET expires_at = $1 WHERE user_id = $2', [
      new Date(Date.now() - 1000).toISOString(),
      userId,
    ])
    expect(await getSessionUser(db, token)).toBeNull()
    const row = await db.get('SELECT 1 AS x FROM sessions WHERE user_id = $1', [userId])
    expect(row).toBeUndefined()
  })

  it('reports the instance-admin seat on the session user', async () => {
    // No instance_admins row yet (createTestDb applies the schema before any
    // user exists, so the first-account migration is a no-op).
    expect((await getSessionUser(db, token))?.instanceAdmin).toBe(false)

    await db.run('INSERT INTO instance_admins (user_id) VALUES ($1)', [userId])
    expect((await getSessionUser(db, token))?.instanceAdmin).toBe(true)
    expect((await loginUser(db, { email: 'sess@example.com', password: 'hunter2' }))?.instanceAdmin).toBe(
      true,
    )

    await db.run('DELETE FROM instance_admins WHERE user_id = $1', [userId])
    expect((await getSessionUser(db, token))?.instanceAdmin).toBe(false)
  })

  it('creates distinct tokens and validates credentials', async () => {
    const token2 = await createSession(db, userId)
    expect(token2).not.toBe(token)

    expect((await loginUser(db, { email: 'sess@example.com', password: 'hunter2' }))?.user.id).toBe(
      userId,
    )
    expect((await loginUser(db, { email: 'SESS@example.com', password: 'hunter2' }))?.user.id).toBe(
      userId,
    )
    expect(await loginUser(db, { email: 'sess@example.com', password: 'nope' })).toBeNull()
    expect(await loginUser(db, { email: 'missing@example.com', password: 'hunter2' })).toBeNull()
  })
})

describe('registration and GET /api/auth/status', () => {
  let app: FastifyInstance
  let db: Db
  let savedAllowRegistration: string | undefined
  let savedSetupToken: string | undefined

  beforeEach(async () => {
    savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
    savedSetupToken = process.env[SETUP_TOKEN_ENV]
    delete process.env[ALLOW_REGISTRATION_ENV]
    delete process.env[SETUP_TOKEN_ENV]
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    if (savedAllowRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = savedAllowRegistration
    if (savedSetupToken === undefined) delete process.env[SETUP_TOKEN_ENV]
    else process.env[SETUP_TOKEN_ENV] = savedSetupToken
  })

  it('returns only the public registration and first-run setup status', async () => {
    const fresh = await app.inject({ method: 'GET', url: '/api/auth/status' })
    expect(fresh.statusCode).toBe(200)
    expect(fresh.json()).toEqual({ registrationEnabled: true, setupRequired: false })

    process.env[SETUP_TOKEN_ENV] = 'first-run-secret'
    const setup = await app.inject({ method: 'GET', url: '/api/auth/status' })
    expect(setup.statusCode).toBe(200)
    expect(setup.json()).toEqual({ registrationEnabled: true, setupRequired: true })

    const created = await register(app, {
      email: 'status@example.com',
      password: 'password1234',
      name: 'Status',
      setupToken: 'first-run-secret',
    })
    expect(created.status).toBe(200)

    const closed = await app.inject({ method: 'GET', url: '/api/auth/status' })
    expect(closed.json()).toEqual({ registrationEnabled: false, setupRequired: false })

    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    const open = await app.inject({ method: 'GET', url: '/api/auth/status' })
    expect(open.json()).toEqual({ registrationEnabled: true, setupRequired: false })
  })

  it('requires the exact setup token for anonymous first-run registration', async () => {
    process.env[SETUP_TOKEN_ENV] = 'first-run-secret'
    const account = { email: 'bootstrap@example.com', password: 'password1234', name: 'Bootstrap' }

    const missing = await register(app, account)
    expect(missing.status).toBe(403)
    expect(missing.cookie).toBe('')
    expect((missing.body as unknown as { error: string }).error).toBe('a valid setup token is required')

    const wrong = await register(app, { ...account, setupToken: 'First-run-secret' })
    expect(wrong.status).toBe(403)
    expect(wrong.cookie).toBe('')

    const correct = await register(app, { ...account, setupToken: 'first-run-secret' })
    expect(correct.status).toBe(200)
    expect(correct.body.user.email).toBe(account.email)
    expect(correct.cookie).toMatch(/^wb_session=/)

    const count = await db.get<{ count: number }>('SELECT COUNT(*)::int AS count FROM users')
    expect(count?.count).toBe(1)

    const closed = await register(app, {
      email: 'second-token@example.com',
      password: 'password1234',
      name: 'Second Token',
      setupToken: 'first-run-secret',
    })
    expect(closed.status).toBe(403)
    expect(closed.cookie).toBe('')
  })

  it('enforces the password policy when a valid setup token is supplied', async () => {
    process.env[SETUP_TOKEN_ENV] = 'first-run-secret'
    const res = await register(app, {
      email: 'short@example.com',
      password: 'x'.repeat(MIN_PASSWORD_LENGTH - 1),
      name: 'Short',
      setupToken: 'first-run-secret',
    })
    expect(res.status).toBe(400)
    expect(res.cookie).toBe('')
    expect((res.body as unknown as { error: string }).error).toContain(
      `between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH}`,
    )
    expect(await db.get('SELECT 1 AS x FROM users LIMIT 1')).toBeUndefined()
  })

  it('does not require the setup token for login or explicitly enabled later registration', async () => {
    process.env[SETUP_TOKEN_ENV] = 'first-run-secret'
    const first = await register(app, {
      email: 'first-token@example.com',
      password: 'password1234',
      name: 'First Token',
      setupToken: 'first-run-secret',
    })
    expect(first.status).toBe(200)

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'first-token@example.com', password: 'password1234' },
    })
    expect(login.statusCode).toBe(200)

    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    const second = await register(app, {
      email: 'second-open@example.com',
      password: 'password1234',
      name: 'Second Open',
    })
    expect(second.status).toBe(200)
  })

  it('creates the user, a personal org, an owner membership and a session cookie', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'ada@example.com', password: 'secret-password', name: 'Ada' },
    })

    expect(res.statusCode).toBe(200)
    const body = res.json() as SessionUserBody
    expect(body.user.email).toBe('ada@example.com')
    expect(body.user.name).toBe('Ada')
    expect(body.user.id).toBeTruthy()
    expect(body.org.name).toBe("Ada's workspace")
    expect(body.org.slug).toBeTruthy()
    expect(body.role).toBe('owner')
    // The register route claims the first instance-admin seat and then
    // recomputes the session user, so the register reply already reports it.
    expect(body.instanceAdmin).toBe(true)

    const cookieHeader = setCookieHeader(res)
    expect(cookieHeader).toMatch(/^wb_session=[A-Za-z0-9_-]+/)
    expect(cookieHeader).toMatch(/HttpOnly/i)
    expect(cookieHeader).toMatch(/SameSite=Lax/i)
    expect(cookieHeader).toMatch(/Path=\//)
    expect(cookieHeader).toMatch(new RegExp(`Max-Age=${SESSION_TTL_MS / 1000}`))

    // password is never stored in plaintext
    const row = await db.get<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE email = $1',
      ['ada@example.com'],
    )
    expect(row?.password_hash).not.toContain('secret-password')
    expect(verifyPassword('secret-password', row?.password_hash ?? '')).toBe(true)
  })

  it('rejects duplicate emails (including different casing) with 409 when registration is enabled', async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    const first = await register(app, { email: 'dup@example.com', password: 'password1234', name: 'Dup' })
    expect(first.status).toBe(200)

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'DUP@example.com', password: 'password1234', name: 'Dup Two' },
    })
    expect(res.statusCode).toBe(409)
    expect((res.json() as { error: string }).error).toBeTruthy()
  })

  it('validates the body', async () => {
    for (const payload of [
      {},
      { email: 'not-an-email', password: 'pw', name: 'X' },
      { email: 'x@example.com', password: '', name: 'X' },
      { email: 'x@example.com', password: 'x'.repeat(MIN_PASSWORD_LENGTH - 1), name: 'X' },
      { email: 'x@example.com', password: 'x'.repeat(MAX_PASSWORD_LENGTH + 1), name: 'X' },
      { email: 'x@example.com', password: 'password1234', name: '' },
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload })
      expect(res.statusCode).toBe(400)
      expect(typeof (res.json() as { error: string }).error).toBe('string')
    }
  })

  it('gives each user their own org when open registration is explicitly enabled', async () => {
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    const a = await register(app, { email: 'a@example.com', password: 'password1234', name: 'A' })
    const b = await register(app, { email: 'b@example.com', password: 'password1234', name: 'B' })

    expect(a.body.org.id).not.toBe(b.body.org.id)
    expect(a.body.org.slug).not.toBe(b.body.org.slug)
    expect(a.body.role).toBe('owner')
    expect(b.body.role).toBe('owner')
  })

  it('closes anonymous registration after the first account unless explicitly enabled', async () => {
    const first = await register(app, {
      email: 'first-run@example.com',
      password: 'password1234',
      name: 'First Run',
    })
    expect(first.status).toBe(200)

    const closed = await register(app, {
      email: 'anonymous-second@example.com',
      password: 'password1234',
      name: 'Anonymous Second',
    })
    expect(closed.status).toBe(403)
    expect(closed.cookie).toBe('')
    const count = await db.get<{ count: number }>('SELECT COUNT(*)::int AS count FROM users')
    expect(count?.count).toBe(1)

    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    const allowed = await register(app, {
      email: 'allowed-second@example.com',
      password: 'password1234',
      name: 'Allowed Second',
    })
    expect(allowed.status).toBe(200)
  })

  it('accepts both password length boundaries for new password accounts', async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    const shortest = await register(app, {
      email: 'shortest@example.com',
      password: 'x'.repeat(MIN_PASSWORD_LENGTH),
      name: 'Shortest',
    })
    const longest = await register(app, {
      email: 'longest@example.com',
      password: 'x'.repeat(MAX_PASSWORD_LENGTH),
      name: 'Longest',
    })
    expect(shortest.status).toBe(200)
    expect(longest.status).toBe(200)
  })
})

describe('session cookie auth flow', () => {
  let app: FastifyInstance
  let db: Db
  let cookieHeader: string

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
    const created = await register(app, { email: 'flow@example.com', password: 'password1234', name: 'Flow' })
    cookieHeader = created.cookie
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('GET /api/auth/me returns the session user', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieHeader } })
    expect(res.statusCode).toBe(200)
    const body = res.json() as SessionUserBody
    expect(body.user.email).toBe('flow@example.com')
    expect(body.role).toBe('owner')
    // The first account on a fresh deployment holds the instance-admin seat, so
    // the session user reports it after the register route claimed it.
    expect(body.instanceAdmin).toBe(true)
  })

  it('GET /api/auth/me is 401 without a cookie or with a bogus token', async () => {
    const anon = await app.inject({ method: 'GET', url: '/api/auth/me' })
    expect(anon.statusCode).toBe(401)

    const bogus = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: 'wb_session=not-a-real-token' },
    })
    expect(bogus.statusCode).toBe(401)
  })

  it('login works and rejects a wrong password', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'flow@example.com', password: 'wrong' },
    })
    expect(bad.statusCode).toBe(401)
    expect(setCookieHeader(bad)).toBe('')

    const ok = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'FLOW@example.com', password: 'password1234' },
    })
    expect(ok.statusCode).toBe(200)
    expect((ok.json() as SessionUserBody).user.email).toBe('flow@example.com')
    const loginCookie = sessionCookie(ok)
    expect(loginCookie).toMatch(/^wb_session=/)

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: loginCookie } })
    expect(me.statusCode).toBe(200)
  })

  it('logout destroys the session and expires Overseeker/downstream browser cookies', async () => {
    const savedPublicUrl = process.env.PUBLIC_URL
    process.env.PUBLIC_URL = 'https://overseeker.example.com'
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: {
          cookie: `${cookieHeader}; oc_ui_session=plain; oc_ui_session_8544=port; oc_ui_sessionish=not-downstream; unrelated=keep`,
        },
      })
      expect(res.statusCode).toBe(200)
      const cookies = setCookieHeaders(res)
      const expired = cookies.filter((value) =>
        /^(wb_session|oc_ui_session|oc_ui_session_8544)=/.test(value),
      )
      expect(expired).toHaveLength(3)
      for (const value of expired) {
        expect(value).toMatch(/Max-Age=0/i)
        expect(value).toMatch(/Path=\//i)
        expect(value).toMatch(/Secure/i)
      }
      expect(cookies.some((value) => value.startsWith('oc_ui_sessionish='))).toBe(false)
      expect(cookies.some((value) => value.startsWith('unrelated='))).toBe(false)

      const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieHeader } })
      expect(me.statusCode).toBe(401)
      expect(await getSessionUser(db, cookieHeader.split('=')[1] ?? '')).toBeNull()
    } finally {
      if (savedPublicUrl === undefined) delete process.env.PUBLIC_URL
      else process.env.PUBLIC_URL = savedPublicUrl
    }
  })
})

describe('login vs password reset (C1)', () => {
  /**
   * One-shot gate: the first `db.get` whose SQL contains `marker`
   * waits until `release()` is called, then passes through. Lets a
   * test park one request at an exact statement while another request
   * runs to completion — the interleaving the race needs.
   */
  function gateGet(db: Db, marker: string): { tripped: Promise<void>; release: () => void } {
    const original = db.get.bind(db) as (
      sql: string,
      params?: readonly unknown[],
    ) => Promise<unknown>
    let release!: () => void
    let trip!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const tripped = new Promise<void>((resolve) => {
      trip = resolve
    })
    let armed = true
    ;(db as { get: unknown }).get = async (sql: string, params?: readonly unknown[]) => {
      if (armed && sql.includes(marker)) {
        armed = false
        trip()
        await released
      }
      return original(sql, params)
    }
    return { tripped, release }
  }

  async function buildAppWithMembers(db: Db): Promise<FastifyInstance> {
    resetRateLimits()
    const app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerMemberRoutes(app, db)
    await app.ready()
    return app
  }

  it('createSessionIfPasswordCurrent issues only while the verified hash is current', async () => {
    const db = await createTestDb()
    try {
      const session = await registerUser(db, {
        email: 'epoch@example.com',
        password: 'password12345',
        name: 'Epoch',
      })
      const verified = await verifyLoginCredentials(db, {
        email: 'epoch@example.com',
        password: 'password12345',
      })
      expect(verified).not.toBeNull()
      const token = await createSessionIfPasswordCurrent(db, session.user.id, verified!.passwordHash)
      expect(token).not.toBeNull()
      expect(await getSessionUser(db, token!)).toMatchObject({ user: { id: session.user.id } })

      // The two writes every password reset makes.
      await setUserPassword(db, session.user.id, 'anotherpassword1')
      await destroyUserSessions(db, session.user.id)

      // The pre-reset session is gone, and the verified credential can
      // no longer mint a new one.
      expect(await getSessionUser(db, token!)).toBeNull()
      const stale = await createSessionIfPasswordCurrent(db, session.user.id, verified!.passwordHash)
      expect(stale).toBeNull()

      // A fresh verification against the new password still issues.
      const reverified = await verifyLoginCredentials(db, {
        email: 'epoch@example.com',
        password: 'anotherpassword1',
      })
      expect(reverified).not.toBeNull()
      const fresh = await createSessionIfPasswordCurrent(db, session.user.id, reverified!.passwordHash)
      expect(fresh).not.toBeNull()
    } finally {
      await db.close()
    }
  })

  it('a login verified against the old password cannot mint a session after an admin reset', async () => {
    const db = await createTestDb()
    const app = await buildAppWithMembers(db)
    try {
      const admin = await register(app, {
        email: 'admin-c1@example.com',
        password: 'password12345',
        name: 'Admin',
      })
      const victim = await register(app, {
        email: 'victim-c1@example.com',
        password: 'password12345',
        name: 'Victim',
      })
      // The victim joins the admin's org as a plain member, so the
      // admin's reset route can reach them.
      await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        admin.body.org.id,
        victim.body.user.id,
        'member',
      ])
      // An authenticator survives the recovery, so no mailer is needed (#35).
      await db.run(
        `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, enabled_at, updated_at)
         VALUES ($1, 'v1:fake:cipher', 1, '[]', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')`,
        [victim.body.user.id],
      )

      // Park the login immediately after its credential verification
      // (the session-user load is the first statement past verify) —
      // the exact interleaving the adjudicator's probe forced.
      const gate = gateGet(db, 'JOIN memberships')
      const loginPromise = app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'victim-c1@example.com', password: 'password12345' },
      })
      await gate.tripped

      const reset = await app.inject({
        method: 'POST',
        url: `/api/members/${victim.body.user.id}/password`,
        headers: { cookie: admin.cookie },
        payload: { adminPassword: 'password12345' },
      })
      expect(reset.statusCode).toBe(200)

      gate.release()
      const login = await loginPromise
      // The recovery destroyed every session, killed the old password, and
      // put the account on hold; the parked login must not slip a fresh
      // session in behind it.
      expect(login.statusCode).toBe(403)
      expect(sessionCookie(login)).toBe('')
      const stale = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'victim-c1@example.com', password: 'password12345' },
      })
      expect(stale.statusCode).toBe(401)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
