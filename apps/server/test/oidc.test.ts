/**
 * OIDC SSO tests.
 *
 * A fake OpenID Provider runs over real HTTP (discovery document, JWKS signed
 * with `jose`, authorization endpoint, token endpoint) and the tests drive the
 * real flow through Fastify inject:
 *
 *   GET /api/auth/oidc/start → 302 to the fake /authorize
 *   fake /authorize          → 302 back to /api/auth/oidc/callback?code&state
 *   GET /api/auth/oidc/callback → session cookie + 302 to `/`
 *   GET /api/auth/me         → the signed-in user
 *
 * The fake verifies client credentials, the exact redirect_uri and the PKCE
 * code_verifier, and signs the ID token with the JWKS private key, so the
 * callback's discovery/JWKS/nonce/state validation is exercised for real.
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts).
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose'
import type { AuditEvent } from '../src/audit.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuditRoutes } from '../src/routes/audit.js'
import { OIDC_TOTP_COOKIE, registerAuthRoutes } from '../src/routes/auth.js'
import { registerScimRoutes } from '../src/routes/scim.js'
import { registerTotpRoutes } from '../src/routes/totp.js'
import {
  AUTH_RATE_LIMIT_MAX_ENV,
  AUTH_RATE_LIMIT_WINDOW_MS_ENV,
  resetRateLimits,
} from '../src/rate-limit.js'
import { generateTotpCode } from '../src/totp.js'
import { SSO_ONLY_PASSWORD_HASH } from '../src/auth.js'
import { saveOrgOidcSettings } from '../src/org-oidc.js'
import {
  OIDC_ALLOW_EMAIL_LINK_ENV,
  OIDC_BROWSER_COOKIE,
  loadOidcConfig,
  resolveOidcConfig,
} from '../src/oidc.js'
import { INSTANCE_SECRET_KEY_ENV, saveInstanceSettings } from '../src/settings.js'

const CLIENT_ID = 'overseeker-test'
const CLIENT_SECRET = 'test-secret'
const REDIRECT_URI = 'http://127.0.0.1:8787/api/auth/oidc/callback'

/** Every env var the OIDC code reads; reset between tests. */
const OIDC_ENV_NAMES = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_REDIRECT_URI',
  'OIDC_SCOPES',
  'OIDC_DEFAULT_ORG_SLUG',
  'OIDC_AUTO_PROVISION',
  'OIDC_ROLE',
  OIDC_ALLOW_EMAIL_LINK_ENV,
  'PUBLIC_URL',
  'PORT',
  INSTANCE_SECRET_KEY_ENV,
] as const

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface AuditListBody {
  events: AuditEvent[]
}

/* ------------------------------------------------------------------------- */
/* Fake OpenID Provider                                                      */
/* ------------------------------------------------------------------------- */

interface PendingAuthorization {
  code: string
  nonce: string
  codeChallenge: string | null
  redirectUri: string
  email: string
  emailVerified: boolean | undefined
  name: string
  subject: string | null
}

class FakeOidcProvider {
  issuer = ''
  /** Client credentials this provider accepts (tests override for DB settings). */
  clientId = CLIENT_ID
  clientSecret = CLIENT_SECRET
  /** Identity the (already authenticated) fake user consents with. */
  email = 'sso-user@example.com'
  name = 'SSO User'
  emailVerified: boolean | undefined = true
  /** Stable OIDC subject; null omits sub from the next signed ID tokens. */
  subject: string | null = 'oidc-test-subject'
  /** Next /authorize answers `error=access_denied` instead of a code. */
  denyNextAuthorization = false
  authorizeRequests = 0
  tokenRequests = 0
  lastCodeVerifier: string | null = null

  private server: Server | null = null
  private keys!: { privateKey: CryptoKey; publicKey: CryptoKey }
  private jwk!: JWK
  private pending = new Map<string, PendingAuthorization>()
  private usedCodes = new Set<string>()

  async start(): Promise<void> {
    this.keys = await generateKeyPair('RS256')
    const jwk = await exportJWK(this.keys.publicKey)
    this.jwk = { ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }
    this.server = createServer((request, response) => {
      void this.handle(request, response)
    })
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve))
    const address = this.server.address() as AddressInfo
    this.issuer = `http://127.0.0.1:${address.port}`
  }

  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = null
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? '/', this.issuer)
      if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
        return sendJson(response, this.metadata())
      }
      if (request.method === 'GET' && url.pathname === '/jwks') {
        return sendJson(response, { keys: [this.jwk] })
      }
      if (request.method === 'GET' && url.pathname === '/authorize') {
        return this.authorize(url, response)
      }
      if (request.method === 'POST' && url.pathname === '/token') {
        return await this.token(request, response)
      }
      response.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
    } catch (err) {
      response.writeHead(500, { 'content-type': 'text/plain' }).end(String(err))
    }
  }

  private metadata(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      jwks_uri: `${this.issuer}/jwks`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      scopes_supported: ['openid', 'email', 'profile'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
      code_challenge_methods_supported: ['S256'],
      claims_supported: ['sub', 'email', 'email_verified', 'name'],
    }
  }

  private authorize(url: URL, response: ServerResponse): void {
    const clientId = url.searchParams.get('client_id')
    const redirectUri = url.searchParams.get('redirect_uri')
    const state = url.searchParams.get('state')
    const nonce = url.searchParams.get('nonce')
    const responseType = url.searchParams.get('response_type')
    const scope = url.searchParams.get('scope') ?? ''
    if (
      clientId !== this.clientId ||
      !redirectUri ||
      !state ||
      !nonce ||
      responseType !== 'code' ||
      !scope.split(' ').includes('openid')
    ) {
      response.writeHead(400, { 'content-type': 'text/plain' }).end('invalid authorization request')
      return
    }
    this.authorizeRequests += 1

    const location = new URL(redirectUri)
    if (this.denyNextAuthorization) {
      this.denyNextAuthorization = false
      location.searchParams.set('error', 'access_denied')
      location.searchParams.set('error_description', 'the user denied the request')
      location.searchParams.set('state', state)
      response.writeHead(302, { location: location.toString() }).end()
      return
    }

    const code = randomBytes(16).toString('base64url')
    this.pending.set(code, {
      code,
      nonce,
      codeChallenge: url.searchParams.get('code_challenge'),
      redirectUri,
      email: this.email,
      emailVerified: this.emailVerified,
      name: this.name,
      subject: this.subject,
    })
    location.searchParams.set('code', code)
    location.searchParams.set('state', state)
    response.writeHead(302, { location: location.toString() }).end()
  }

  private async token(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.tokenRequests += 1
    const body = await readBody(request)
    const params = new URLSearchParams(body)
    const code = params.get('code') ?? ''
    const authorization = this.pending.get(code)

    if (!authorization || this.usedCodes.has(code)) {
      return sendOAuthError(response, 400, 'invalid_grant', 'unknown or already used code')
    }
    if (params.get('grant_type') !== 'authorization_code') {
      return sendOAuthError(response, 400, 'unsupported_grant_type', 'expected authorization_code')
    }
    if (params.get('client_id') !== this.clientId || params.get('client_secret') !== this.clientSecret) {
      return sendOAuthError(response, 401, 'invalid_client', 'bad client credentials')
    }
    if (params.get('redirect_uri') !== authorization.redirectUri) {
      return sendOAuthError(response, 400, 'invalid_grant', 'redirect_uri mismatch')
    }

    const codeVerifier = params.get('code_verifier') ?? ''
    this.lastCodeVerifier = codeVerifier
    const challenge = createHash('sha256').update(codeVerifier).digest('base64url')
    if (!authorization.codeChallenge || challenge !== authorization.codeChallenge) {
      return sendOAuthError(response, 400, 'invalid_grant', 'PKCE verification failed')
    }

    this.usedCodes.add(code)
    this.pending.delete(code)

    let jwt = new SignJWT({
      nonce: authorization.nonce,
      email: authorization.email,
      ...(authorization.emailVerified === undefined
        ? {}
        : { email_verified: authorization.emailVerified }),
      name: authorization.name,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })
      .setIssuer(this.issuer)
      .setAudience(this.clientId)
      .setIssuedAt()
      .setExpirationTime('5m')
    if (authorization.subject !== null) jwt = jwt.setSubject(authorization.subject)
    const idToken = await jwt.sign(this.keys.privateKey)

    sendJson(response, {
      access_token: `access-${code}`,
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: idToken,
    })
  }
}

function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

function sendOAuthError(response: ServerResponse, status: number, error: string, description: string): void {
  sendJson(response, { error, error_description: description }, status)
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/* ------------------------------------------------------------------------- */
/* Test app + env helpers                                                    */
/* ------------------------------------------------------------------------- */

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerTotpRoutes(app, db)
  registerScimRoutes(app, db)
  registerAuditRoutes(app, db)
  await app.ready()
  return app
}

function responseCookies(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers['set-cookie']
  if (Array.isArray(raw)) return raw.filter((value): value is string => typeof value === 'string')
  return typeof raw === 'string' ? [raw] : []
}

function responseCookie(res: { headers: Record<string, unknown> }, name: string): string {
  return responseCookies(res).find((value) => value.startsWith(`${name}=`)) ?? ''
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  return responseCookie(res, 'wb_session').split(';')[0] ?? ''
}

function clearOidcEnv(): void {
  for (const name of OIDC_ENV_NAMES) delete process.env[name]
}

/** Point the app at the fake provider. Overrides win over the defaults. */
function applyOidcEnv(provider: FakeOidcProvider, overrides: Record<string, string> = {}): void {
  clearOidcEnv()
  process.env.OIDC_ISSUER = provider.issuer
  process.env.OIDC_CLIENT_ID = CLIENT_ID
  process.env.OIDC_CLIENT_SECRET = CLIENT_SECRET
  process.env.OIDC_REDIRECT_URI = REDIRECT_URI
  for (const [name, value] of Object.entries(overrides)) process.env[name] = value
}

interface StartResult {
  status: number
  location: string | null
  setCookie: string | null
  url: URL | null
}

async function startLogin(app: FastifyInstance): Promise<StartResult> {
  const res = await app.inject({ method: 'GET', url: '/api/auth/oidc/start' })
  const rawCookie = res.headers['set-cookie']
  const location = typeof res.headers.location === 'string' ? res.headers.location : null
  return {
    status: res.statusCode,
    location,
    setCookie: Array.isArray(rawCookie) ? (rawCookie[0] ?? null) : typeof rawCookie === 'string' ? rawCookie : null,
    // Only absolute IdP URLs parse; the disabled path is a relative SPA URL.
    url: location && /^https?:\/\//i.test(location) ? new URL(location) : null,
  }
}

/** Simulate the user visiting the provider's authorization endpoint. */
async function authorizeAtProvider(authorizeUrl: URL): Promise<{ status: number; callbackUrl: URL }> {
  const res = await fetch(authorizeUrl, { redirect: 'manual' })
  const location = res.headers.get('location')
  expect(location).toBeTruthy()
  return { status: res.status, callbackUrl: new URL(location as string) }
}

/** Inject the provider's redirect with the browser-binding cookie from start. */
async function completeLogin(
  app: FastifyInstance,
  callbackUrl: URL,
  browserCookie?: string | null,
) {
  const cookie = browserCookie?.split(';')[0] ?? ''
  const res = await app.inject({
    method: 'GET',
    url: `${callbackUrl.pathname}${callbackUrl.search}`,
    ...(cookie ? { headers: { cookie: `${cookie}; wb_other=unchanged` } } : {}),
  })
  return {
    status: res.statusCode,
    location: res.headers.location ?? null,
    cookie: sessionCookie(res),
    totpPendingCookie: responseCookie(res, OIDC_TOTP_COOKIE),
    clearedBrowserCookie: responseCookie(res, OIDC_BROWSER_COOKIE),
  }
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<{ body: SessionUserBody; cookie: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password1234', name },
  })
  expect(res.statusCode).toBe(200)
  return { body: res.json() as SessionUserBody, cookie: sessionCookie(res) }
}

async function fetchMe(app: FastifyInstance, cookieHeader: string) {
  const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieHeader } })
  return { status: res.statusCode, body: res.json() as SessionUserBody }
}

async function listAudit(app: FastifyInstance, cookieHeader: string): Promise<AuditEvent[]> {
  const res = await app.inject({ method: 'GET', url: '/api/audit', headers: { cookie: cookieHeader } })
  expect(res.statusCode).toBe(200)
  return (res.json() as AuditListBody).events
}

/** Run the whole login flow and return the resulting app session. */
async function ssoLogin(app: FastifyInstance, provider: FakeOidcProvider) {
  const started = await startLogin(app)
  expect(started.status).toBe(302)
  expect(started.url).not.toBeNull()
  const authorized = await authorizeAtProvider(started.url as URL)
  expect(authorized.status).toBe(302)
  const completed = await completeLogin(app, authorized.callbackUrl, started.setCookie)
  return { started, authorized, completed }
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                     */
/* ------------------------------------------------------------------------- */

describe('OIDC single sign-on', () => {
  let app: FastifyInstance
  let db: Db
  let provider: FakeOidcProvider
  let savedEnv: Map<string, string | undefined>

  beforeAll(() => {
    savedEnv = new Map(OIDC_ENV_NAMES.map((name) => [name, process.env[name]]))
  })

  afterAll(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  beforeEach(async () => {
    clearOidcEnv()
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    provider = new FakeOidcProvider()
    await provider.start()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    await provider.stop()
    clearOidcEnv()
  })

  it('reports SSO as disabled and redirects start/callback with a code', async () => {
    const status = await app.inject({ method: 'GET', url: '/api/auth/oidc/status' })
    expect(status.statusCode).toBe(200)
    expect(status.json()).toEqual({ enabled: false, loginUrl: null })

    const start = await startLogin(app)
    expect(start.status).toBe(302)
    expect(start.location).toBe('/?sso_error=sso_not_configured')

    const callback = await completeLogin(app, new URL('http://127.0.0.1:8787/api/auth/oidc/callback?code=x&state=y'))
    expect(callback.status).toBe(302)
    expect(callback.location).toBe('/?sso_error=sso_not_configured')
  })

  it('advertises the login URL when configured', async () => {
    applyOidcEnv(provider)
    const status = await app.inject({ method: 'GET', url: '/api/auth/oidc/status' })
    expect(status.statusCode).toBe(200)
    expect(status.json()).toEqual({ enabled: true, loginUrl: '/api/auth/oidc/start' })
  })

  it('runs start → callback → session and auto-provisions a user and org', async () => {
    applyOidcEnv(provider)
    provider.email = 'new-sso@example.com'
    provider.name = 'New SSO'

    const started = await startLogin(app)
    expect(started.status).toBe(302)
    // Only a one-way state hash is put in the short-lived browser cookie; the
    // nonce and PKCE verifier remain server-side.
    expect(started.setCookie).toMatch(new RegExp(`^${OIDC_BROWSER_COOKIE}=[0-9a-f]{64}`))
    expect(started.setCookie).toMatch(/HttpOnly/i)
    expect(started.setCookie).toMatch(/SameSite=Lax/i)
    expect(started.setCookie).toMatch(/Path=\/api\/auth\/oidc/i)
    expect(started.setCookie).toMatch(/Max-Age=600/i)
    expect(started.setCookie).not.toContain(started.url?.searchParams.get('state') ?? 'missing')
    expect(started.url?.origin).toBe(provider.issuer)
    expect(started.url?.pathname).toBe('/authorize')
    expect(started.url?.searchParams.get('client_id')).toBe(CLIENT_ID)
    expect(started.url?.searchParams.get('response_type')).toBe('code')
    expect(started.url?.searchParams.get('scope')).toBe('openid email profile')
    expect(started.url?.searchParams.get('response_type')).toBe('code')
    expect(started.url?.searchParams.get('code_challenge_method')).toBe('S256')
    expect(started.url?.searchParams.get('code_challenge')).toBeTruthy()
    expect(started.url?.searchParams.get('state')).toBeTruthy()
    expect(started.url?.searchParams.get('nonce')).toBeTruthy()
    expect(started.location).not.toContain(CLIENT_SECRET)

    const authorized = await authorizeAtProvider(started.url as URL)
    expect(authorized.status).toBe(302)
    expect(`${authorized.callbackUrl.origin}${authorized.callbackUrl.pathname}`).toBe(REDIRECT_URI)

    const completed = await completeLogin(app, authorized.callbackUrl, started.setCookie)
    expect(completed.status).toBe(302)
    expect(completed.location).toBe('/')
    expect(completed.cookie.startsWith('wb_session=')).toBe(true)
    expect(completed.clearedBrowserCookie).toMatch(new RegExp(`^${OIDC_BROWSER_COOKIE}=;`))
    expect(completed.clearedBrowserCookie).toMatch(/Max-Age=0/i)

    const me = await fetchMe(app, completed.cookie)
    expect(me.status).toBe(200)
    expect(me.body.user.email).toBe('new-sso@example.com')
    expect(me.body.user.name).toBe('New SSO')
    expect(me.body.role).toBe('owner')
    expect(me.body.org.id).toBeTruthy()

    // PKCE really travelled to the token endpoint.
    expect(provider.tokenRequests).toBe(1)
    expect(provider.lastCodeVerifier).toBeTruthy()

    // SSO accounts cannot be logged into with a password.
    const user = await db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE email = $1', [
      'new-sso@example.com',
    ])
    expect(user?.password_hash).toBe('oidc$sso-only')
    const identity = await db.get<{ user_id: string; created_at: string }>(
      `SELECT user_id, created_at FROM oidc_identities
        WHERE issuer = $1 AND subject = $2`,
      [provider.issuer, provider.subject],
    )
    expect(identity).toMatchObject({ user_id: me.body.user.id, created_at: expect.any(String) })
    const passwordLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'new-sso@example.com', password: 'password123' },
    })
    expect(passwordLogin.statusCode).toBe(401)

    // The login is audited in the user's org.
    const events = await listAudit(app, completed.cookie)
    const oidcEvent = events.find((event) => event.action === AUDIT_ACTIONS.oidcLogin)
    expect(oidcEvent).toBeDefined()
    expect(oidcEvent?.orgId).toBe(me.body.org.id)
    expect(oidcEvent?.actorEmail).toBe('new-sso@example.com')
    expect(oidcEvent?.metadata).toMatchObject({ provisioned: true, issuer: provider.issuer })

    // The state is single-use even if a replay manually resends the now-cleared
    // binding cookie: binding validation passes, but no state row remains.
    const replay = await completeLogin(app, authorized.callbackUrl, started.setCookie)
    expect(replay.status).toBe(302)
    expect(replay.location).toBe('/?sso_error=sso_invalid_state')
    expect(replay.cookie).toBe('')
  })

  it('provisions a new user into OIDC_DEFAULT_ORG_SLUG with OIDC_ROLE', async () => {
    const owner = await registerUser(app, 'default-org-owner@example.com', 'Org Owner')
    applyOidcEnv(provider, {
      OIDC_DEFAULT_ORG_SLUG: owner.body.org.slug,
      OIDC_ROLE: 'member',
    })
    provider.email = 'joined-sso@example.com'

    const { completed } = await ssoLogin(app, provider)
    expect(completed.location).toBe('/')
    const me = await fetchMe(app, completed.cookie)
    expect(me.status).toBe(200)
    expect(me.body.user.email).toBe('joined-sso@example.com')
    expect(me.body.org.id).toBe(owner.body.org.id)
    expect(me.body.role).toBe('member')

    const membership = await db.get<{ role: string }>('SELECT role FROM memberships WHERE user_id = $1 AND org_id = $2', [
      me.body.user.id,
      owner.body.org.id,
    ])
    expect(membership?.role).toBe('member')
  })

  it('rejects password-account pre-hijack by a matching verified SSO email and subject', async () => {
    const existing = await registerUser(app, 'existing@example.com', 'Existing User')
    applyOidcEnv(provider)
    provider.email = 'existing@example.com'
    provider.subject = 'attacker-controlled-subject'
    provider.name = 'Attacker-controlled SSO profile'

    const { completed } = await ssoLogin(app, provider)
    expect(completed.status).toBe(302)
    expect(completed.location).toBe('/?sso_error=sso_link_required')
    expect(completed.cookie).toBe('')

    const count = await db.get<{ count: number }>('SELECT COUNT(*)::int AS count FROM users WHERE email = $1', [
      'existing@example.com',
    ])
    expect(count?.count).toBe(1)
    const sessions = await db.get<{ count: number }>('SELECT COUNT(*)::int AS count FROM sessions WHERE user_id = $1', [
      existing.body.user.id,
    ])
    expect(sessions?.count).toBe(1) // only the password registration session
    expect(await db.get('SELECT 1 AS x FROM oidc_identities')).toBeUndefined()

    // Changing the attacker-controlled subject does not turn the same email
    // into a fallback identity key or partially bind the pre-created account.
    provider.subject = 'another-attacker-subject'
    const second = await ssoLogin(app, provider)
    expect(second.completed.location).toBe('/?sso_error=sso_link_required')
    expect(second.completed.cookie).toBe('')
    expect(await db.get('SELECT 1 AS x FROM oidc_identities')).toBeUndefined()
  })

  it('allows an explicit verified-email password-account link only by deployment opt-in', async () => {
    const existing = await registerUser(app, 'existing@example.com', 'Existing User')
    applyOidcEnv(provider, { [OIDC_ALLOW_EMAIL_LINK_ENV]: 'true' })
    provider.email = 'existing@example.com'
    provider.name = 'Existing User'

    const { completed } = await ssoLogin(app, provider)
    expect(completed.location).toBe('/')
    const me = await fetchMe(app, completed.cookie)
    expect(me.status).toBe(200)
    expect(me.body.user.id).toBe(existing.body.user.id)
    expect(me.body.org.id).toBe(existing.body.org.id)

    const count = await db.get<{ count: number }>('SELECT COUNT(*)::int AS count FROM users WHERE email = $1', [
      'existing@example.com',
    ])
    expect(count?.count).toBe(1)
    const identity = await db.get<{ user_id: string }>(
      'SELECT user_id FROM oidc_identities WHERE issuer = $1 AND subject = $2',
      [provider.issuer, provider.subject],
    )
    expect(identity?.user_id).toBe(existing.body.user.id)

    const events = await listAudit(app, completed.cookie)
    const oidcEvent = events.find((event) => event.action === AUDIT_ACTIONS.oidcLogin)
    expect(oidcEvent?.metadata).toMatchObject({ provisioned: false })
  })

  it('uses the mapped issuer+subject when the IdP email later changes', async () => {
    applyOidcEnv(provider)
    provider.email = 'returning-sso@example.com'

    const first = await ssoLogin(app, provider)
    expect(first.completed.location).toBe('/')
    const firstMe = await fetchMe(app, first.completed.cookie)

    // Same external identity, different email claim. The new address must not
    // provision or select another account, and the stored profile stays put.
    provider.email = 'changed-sso-email@example.com'
    const second = await ssoLogin(app, provider)
    expect(second.completed.location).toBe('/')
    const secondMe = await fetchMe(app, second.completed.cookie)
    expect(secondMe.body.user.id).toBe(firstMe.body.user.id)
    expect(secondMe.body.user.email).toBe('returning-sso@example.com')
    expect(secondMe.body.org.id).toBe(firstMe.body.org.id)

    const count = await db.get<{ count: number }>('SELECT COUNT(*)::int AS count FROM users WHERE email = $1', [
      'returning-sso@example.com',
    ])
    expect(count?.count).toBe(1)
    expect(await db.get('SELECT 1 AS x FROM users WHERE email = $1', [
      'changed-sso-email@example.com',
    ])).toBeUndefined()
    expect(await db.all('SELECT user_id FROM oidc_identities')).toHaveLength(1)
  })

  it('does not reuse a mapped SSO account for the same email with a different subject', async () => {
    applyOidcEnv(provider)
    provider.email = 'subject-bound@example.com'
    provider.subject = 'original-subject'

    const first = await ssoLogin(app, provider)
    expect(first.completed.location).toBe('/')
    const firstMe = await fetchMe(app, first.completed.cookie)

    provider.subject = 'different-subject-same-email'
    const second = await ssoLogin(app, provider)
    expect(second.completed.location).toBe('/?sso_error=sso_link_required')
    expect(second.completed.cookie).toBe('')

    expect(await db.all('SELECT id FROM users')).toHaveLength(1)
    const identities = await db.all<{ subject: string; user_id: string }>(
      'SELECT subject, user_id FROM oidc_identities',
    )
    expect(identities).toEqual([
      { subject: 'original-subject', user_id: firstMe.body.user.id },
    ])
  })

  it('does not silently migrate a mapped identity when the issuer changes', async () => {
    applyOidcEnv(provider)
    provider.email = 'issuer-bound@example.com'
    provider.subject = 'stable-subject'
    const first = await ssoLogin(app, provider)
    expect(first.completed.location).toBe('/')
    const firstMe = await fetchMe(app, first.completed.cookie)

    const replacementProvider = new FakeOidcProvider()
    await replacementProvider.start()
    replacementProvider.email = provider.email
    replacementProvider.subject = provider.subject
    try {
      applyOidcEnv(replacementProvider)
      const changed = await ssoLogin(app, replacementProvider)
      expect(changed.completed.location).toBe('/?sso_error=sso_link_required')
      expect(changed.completed.cookie).toBe('')

      const identities = await db.all<{ issuer: string; user_id: string }>(
        'SELECT issuer, user_id FROM oidc_identities',
      )
      expect(identities).toEqual([{ issuer: provider.issuer, user_id: firstMe.body.user.id }])
    } finally {
      await replacementProvider.stop()
    }
  })

  it('requires explicit verification for a legacy SSO-only link, then migrates it once', async () => {
    const now = new Date().toISOString()
    await db.run(
      'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
      ['legacy-sso-user', 'legacy-sso@example.com', 'Legacy SSO', 'oidc$sso-only', now],
    )
    await db.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
      'legacy-sso-org',
      'Legacy SSO workspace',
      'legacy-sso-org',
      now,
    ])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      'legacy-sso-org',
      'legacy-sso-user',
      'owner',
    ])

    applyOidcEnv(provider)
    provider.email = 'legacy-sso@example.com'
    provider.subject = 'legacy-oidc-subject'
    provider.emailVerified = undefined
    const omitted = await ssoLogin(app, provider)
    expect(omitted.completed.location).toBe('/?sso_error=sso_email_unverified')
    expect(omitted.completed.cookie).toBe('')
    expect(await db.get('SELECT 1 AS x FROM oidc_identities')).toBeUndefined()

    provider.emailVerified = true
    const verified = await ssoLogin(app, provider)
    expect(verified.completed.location).toBe('/')
    const me = await fetchMe(app, verified.completed.cookie)
    expect(me.body.user.id).toBe('legacy-sso-user')
    const identity = await db.get<{ issuer: string; subject: string; user_id: string }>(
      'SELECT issuer, subject, user_id FROM oidc_identities',
    )
    expect(identity).toEqual({
      issuer: provider.issuer,
      subject: 'legacy-oidc-subject',
      user_id: 'legacy-sso-user',
    })
  })

  it('makes concurrent first logins for one issuer+subject converge on one user', async () => {
    applyOidcEnv(provider)
    provider.email = 'concurrent-first@example.com'
    provider.subject = 'concurrent-first-subject'

    const [first, second] = await Promise.all([ssoLogin(app, provider), ssoLogin(app, provider)])
    expect(first.completed.location).toBe('/')
    expect(second.completed.location).toBe('/')
    const [firstMe, secondMe] = await Promise.all([
      fetchMe(app, first.completed.cookie),
      fetchMe(app, second.completed.cookie),
    ])
    expect(secondMe.body.user.id).toBe(firstMe.body.user.id)
    expect(await db.all('SELECT id FROM users')).toHaveLength(1)
    expect(await db.all('SELECT user_id FROM oidc_identities')).toEqual([
      { user_id: firstMe.body.user.id },
    ])
  })

  it('rejects a subject concurrently linked to someone else during account linking', async () => {
    const existing = await registerUser(app, 'link-target@example.com', 'Link Target')
    applyOidcEnv(provider, { [OIDC_ALLOW_EMAIL_LINK_ENV]: 'true' })
    provider.email = 'link-target@example.com'
    provider.subject = 'contested-subject'
    const now = new Date().toISOString()
    await db.run(
      'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
      ['other-user', 'other-user@example.com', 'Other User', 'oidc$sso-only', now],
    )

    // Simulate another request committing the binding after this request's
    // initial identity miss but before its transactional link. The recheck must
    // reject rather than overwriting the mapping or logging in by email.
    const originalGet = db.get.bind(db)
    let injected = false
    db.get = async <T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | undefined> => {
      const row = await originalGet<T>(sql, params)
      if (
        !injected &&
        !row &&
        sql.includes('SELECT user_id FROM oidc_identities') &&
        sql.includes('WHERE issuer = $1 AND subject = $2')
      ) {
        injected = true
        await db.run(
          `INSERT INTO oidc_identities (issuer, subject, user_id, created_at)
           VALUES ($1, $2, $3, $4)`,
          [provider.issuer, 'contested-subject', 'other-user', now],
        )
      }
      return row
    }

    let completed!: Awaited<ReturnType<typeof ssoLogin>>['completed']
    try {
      const result = await ssoLogin(app, provider)
      completed = result.completed
    } finally {
      db.get = originalGet
    }
    expect(injected).toBe(true)
    expect(completed.location).toBe('/?sso_error=sso_identity_conflict')
    expect(completed.cookie).toBe('')
    const identity = await db.get<{ user_id: string }>(
      'SELECT user_id FROM oidc_identities WHERE issuer = $1 AND subject = $2',
      [provider.issuer, 'contested-subject'],
    )
    expect(identity?.user_id).toBe('other-user')
    const sessions = await db.get<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM sessions WHERE user_id = $1',
      [existing.body.user.id],
    )
    expect(sessions?.count).toBe(1)
  })

  it('rejects an ID token with a missing subject before provisioning or linking', async () => {
    applyOidcEnv(provider)
    provider.email = 'missing-subject@example.com'
    provider.subject = null

    const { completed } = await ssoLogin(app, provider)
    expect(completed.location).toBe('/?sso_error=sso_failed')
    expect(completed.cookie).toBe('')
    expect(await db.get('SELECT 1 AS x FROM users')).toBeUndefined()
    expect(await db.get('SELECT 1 AS x FROM oidc_identities')).toBeUndefined()
  })

  it('rejects an unknown or forged state without creating a session', async () => {
    applyOidcEnv(provider)
    const forged = await completeLogin(
      app,
      new URL('http://127.0.0.1:8787/api/auth/oidc/callback?code=whatever&state=forged-state'),
    )
    expect(forged.status).toBe(302)
    expect(forged.location).toBe('/?sso_error=sso_invalid_state')
    expect(forged.cookie).toBe('')
    expect(provider.tokenRequests).toBe(0)
  })

  it('requires the matching browser cookie and rejects missing/forged bindings without provisioning', async () => {
    applyOidcEnv(provider)
    provider.email = 'cookie-bound@example.com'
    const started = await startLogin(app)
    const authorized = await authorizeAtProvider(started.url as URL)

    const missing = await completeLogin(app, authorized.callbackUrl)
    expect(missing.location).toBe('/?sso_error=sso_invalid_state')
    expect(missing.cookie).toBe('')
    expect(missing.clearedBrowserCookie).toMatch(/Max-Age=0/i)
    expect(provider.tokenRequests).toBe(0)

    const forged = await completeLogin(
      app,
      authorized.callbackUrl,
      `${OIDC_BROWSER_COOKIE}=${'0'.repeat(64)}`,
    )
    expect(forged.location).toBe('/?sso_error=sso_invalid_state')
    expect(forged.cookie).toBe('')
    expect(forged.clearedBrowserCookie).toMatch(/Max-Age=0/i)
    expect(provider.tokenRequests).toBe(0)
    expect(await db.get('SELECT 1 AS x FROM users')).toBeUndefined()

    // A bad browser did not consume the real login's state; the browser that
    // started it can still finish, after which the state and cookie are gone.
    const valid = await completeLogin(app, authorized.callbackUrl, started.setCookie)
    expect(valid.location).toBe('/')
    expect(valid.cookie.startsWith('wb_session=')).toBe(true)
    expect(valid.clearedBrowserCookie).toMatch(/Max-Age=0/i)
    expect(provider.tokenRequests).toBe(1)
  })

  it('refuses to provision when OIDC_AUTO_PROVISION is off', async () => {
    applyOidcEnv(provider, { OIDC_AUTO_PROVISION: 'false' })
    provider.email = 'no-provision@example.com'

    const { completed } = await ssoLogin(app, provider)
    expect(completed.status).toBe(302)
    expect(completed.location).toBe('/?sso_error=sso_not_provisioned')
    expect(completed.cookie).toBe('')

    const count = await db.get<{ count: number }>('SELECT COUNT(*)::int AS count FROM users', [])
    expect(count?.count).toBe(0)
  })

  it('maps a denied authorization to sso_denied', async () => {
    applyOidcEnv(provider)
    provider.denyNextAuthorization = true

    const started = await startLogin(app)
    const authorized = await authorizeAtProvider(started.url as URL)
    expect(authorized.callbackUrl.searchParams.get('error')).toBe('access_denied')

    const completed = await completeLogin(app, authorized.callbackUrl, started.setCookie)
    expect(completed.status).toBe(302)
    expect(completed.location).toBe('/?sso_error=sso_denied')
    expect(completed.cookie).toBe('')
  })

  it('rejects an ID token whose email the provider marks unverified', async () => {
    applyOidcEnv(provider)
    provider.email = 'unverified@example.com'
    provider.emailVerified = false

    const { completed } = await ssoLogin(app, provider)
    expect(completed.status).toBe(302)
    expect(completed.location).toBe('/?sso_error=sso_email_unverified')
    expect(completed.cookie).toBe('')

    const count = await db.get<{ count: number }>('SELECT COUNT(*)::int AS count FROM users', [])
    expect(count?.count).toBe(0)
  })

  it('derives the redirect URI from PUBLIC_URL when OIDC_REDIRECT_URI is unset', async () => {
    applyOidcEnv(provider, { PUBLIC_URL: 'https://overseeker.example.com' })
    delete process.env.OIDC_REDIRECT_URI

    const started = await startLogin(app)
    expect(started.status).toBe(302)
    expect(started.url?.searchParams.get('redirect_uri')).toBe(
      'https://overseeker.example.com/api/auth/oidc/callback',
    )
    expect(started.setCookie).toMatch(/Secure/i)
  })

  /* ----------------------------------------------------------------------- */
  /* DB-backed instance settings layered over the environment               */
  /* ----------------------------------------------------------------------- */

  it('resolves exactly the environment configuration when no settings row exists', async () => {
    applyOidcEnv(provider)
    const envOnly = resolveOidcConfig()
    expect(envOnly).not.toBeNull()
    // Env-only behavior is unchanged: the DB layer contributes nothing.
    expect(await loadOidcConfig(db)).toEqual(envOnly)

    // A partial DB override wins field by field; the rest still comes from env.
    process.env[INSTANCE_SECRET_KEY_ENV] = randomBytes(32).toString('hex')
    await saveInstanceSettings(db, { oidc: { role: 'admin' } }, process.env)
    expect(await loadOidcConfig(db)).toEqual({ ...envOnly, role: 'admin' })

    // With no issuer/clientId anywhere the provider is disabled, even when a
    // DB override supplies one half of the pair.
    clearOidcEnv()
    await saveInstanceSettings(db, { oidc: { clientId: 'only-a-client-id' } }, process.env)
    expect(await loadOidcConfig(db)).toBeNull()
  })

  it('prefers DB settings over the OIDC environment (issuer, clientId, secret, role)', async () => {
    // Env points at `provider` with the env client id/secret…
    applyOidcEnv(provider)
    process.env[INSTANCE_SECRET_KEY_ENV] = randomBytes(32).toString('hex')

    // …while the DB override points at a second provider with different
    // credentials, so only the DB values can complete the login.
    const dbProvider = new FakeOidcProvider()
    await dbProvider.start()
    dbProvider.clientId = 'db-client-id'
    dbProvider.clientSecret = 'db-client-secret'
    dbProvider.email = 'db-override@example.com'
    dbProvider.name = 'DB Override'
    try {
      const existing = await registerUser(app, 'db-override-owner@example.com', 'Org Owner')
      await saveInstanceSettings(
        db,
        {
          oidc: {
            issuer: dbProvider.issuer,
            clientId: dbProvider.clientId,
            clientSecret: dbProvider.clientSecret,
            role: 'admin',
            scopes: 'openid email profile',
            defaultOrgSlug: existing.body.org.slug,
          },
        },
        process.env,
      )

      const config = await loadOidcConfig(db)
      expect(config).toMatchObject({
        issuer: dbProvider.issuer,
        clientId: 'db-client-id',
        clientSecret: 'db-client-secret',
        role: 'admin',
      })

      const status = await app.inject({ method: 'GET', url: '/api/auth/oidc/status' })
      expect(status.json()).toEqual({ enabled: true, loginUrl: '/api/auth/oidc/start' })

      const started = await startLogin(app)
      expect(started.status).toBe(302)
      expect(started.url?.origin).toBe(dbProvider.issuer)
      expect(started.url?.searchParams.get('client_id')).toBe('db-client-id')

      const authorized = await authorizeAtProvider(started.url as URL)
      const completed = await completeLogin(app, authorized.callbackUrl, started.setCookie)
      expect(completed.location).toBe('/')
      expect(completed.cookie.startsWith('wb_session=')).toBe(true)

      const me = await fetchMe(app, completed.cookie)
      expect(me.status).toBe(200)
      expect(me.body.user.email).toBe('db-override@example.com')
      // The DB role override ('admin') wins over the env default ('member').
      expect(me.body.org.id).toBe(existing.body.org.id)
      expect(me.body.role).toBe('admin')

      // Only the DB-configured provider was contacted.
      expect(provider.authorizeRequests).toBe(0)
      expect(provider.tokenRequests).toBe(0)
      expect(dbProvider.authorizeRequests).toBe(1)
      expect(dbProvider.tokenRequests).toBe(1)

      const events = await listAudit(app, completed.cookie)
      const oidcEvent = events.find((event) => event.action === AUDIT_ACTIONS.oidcLogin)
      expect(oidcEvent?.metadata).toMatchObject({ issuer: dbProvider.issuer, provisioned: true })
    } finally {
      await dbProvider.stop()
    }
  })

  it('enables SSO entirely from DB settings when no OIDC env is configured', async () => {
    clearOidcEnv()
    process.env[INSTANCE_SECRET_KEY_ENV] = randomBytes(32).toString('hex')

    const dbProvider = new FakeOidcProvider()
    await dbProvider.start()
    dbProvider.email = 'db-only-sso@example.com'
    dbProvider.name = 'DB Only SSO'
    try {
      await saveInstanceSettings(
        db,
        {
          oidc: {
            issuer: dbProvider.issuer,
            clientId: CLIENT_ID,
            clientSecret: CLIENT_SECRET,
          },
        },
        process.env,
      )

      // No start/callback redirect while SSO was disabled is not cached: the
      // status endpoint reads the settings on every request.
      const status = await app.inject({ method: 'GET', url: '/api/auth/oidc/status' })
      expect(status.json()).toEqual({ enabled: true, loginUrl: '/api/auth/oidc/start' })

      const { completed } = await ssoLogin(app, provider)
      expect(completed.location).toBe('/')
      const me = await fetchMe(app, completed.cookie)
      expect(me.status).toBe(200)
      expect(me.body.user.email).toBe('db-only-sso@example.com')
      // No default org configured → personal workspace as owner.
      expect(me.body.role).toBe('owner')
      expect(dbProvider.tokenRequests).toBe(1)

      // The very first account on the instance (provisioned through SSO) also
      // claims the instance-admin seat.
      const seat = await db.get('SELECT user_id FROM instance_admins WHERE user_id = $1', [
        me.body.user.id,
      ])
      expect(seat).toBeDefined()
    } finally {
      await dbProvider.stop()
    }
  })

  /* ----------------------------------------------------------------------- */
  /* OIDC + TOTP 2FA enforcement (#2) & SCIM-provisioned auto-link (NEW-7)  */
  /* ----------------------------------------------------------------------- */

  it('enforces TOTP 2FA challenge on OIDC callback, supports recovery codes, prevents replay, and rate-limits /api/auth/oidc/totp (#2)', async () => {
    const secretKey = randomBytes(32).toString('hex')
    applyOidcEnv(provider, {
      [OIDC_ALLOW_EMAIL_LINK_ENV]: 'true',
      [INSTANCE_SECRET_KEY_ENV]: secretKey,
    })
    provider.email = 'oidc-2fa@example.com'
    provider.name = 'OIDC 2FA User'
    provider.subject = 'oidc-2fa-sub'

    // 1. Register password account, link via OIDC once, then enroll TOTP 2FA.
    const registered = await registerUser(app, 'oidc-2fa@example.com', 'OIDC 2FA User')
    const initialSso = await ssoLogin(app, provider)
    expect(initialSso.completed.status).toBe(302)
    expect(initialSso.completed.location).toBe('/')
    expect(initialSso.completed.cookie.startsWith('wb_session=')).toBe(true)

    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/account/totp/setup',
      headers: { cookie: registered.cookie },
      payload: { password: 'password1234' },
    })
    expect(setupRes.statusCode).toBe(200)
    const { secretBase32 } = setupRes.json() as { secretBase32: string }

    const enableRes = await app.inject({
      method: 'POST',
      url: '/api/account/totp/enable',
      headers: { cookie: registered.cookie },
      payload: { code: generateTotpCode(secretBase32) },
    })
    expect(enableRes.statusCode).toBe(200)
    const { recoveryCodes } = enableRes.json() as { recoveryCodes: string[] }

    // 2. Subsequent OIDC login must NOT issue wb_session; it issues wb_totp_pending
    //    and redirects to /?totp_challenge=1.
    const challenged = await ssoLogin(app, provider)
    expect(challenged.completed.status).toBe(302)
    expect(challenged.completed.location).toBe('/?totp_challenge=1')
    expect(challenged.completed.cookie).toBe('')
    expect(challenged.completed.clearedBrowserCookie).toMatch(/Max-Age=0/i)
    expect(challenged.completed.totpPendingCookie).toMatch(new RegExp(`^${OIDC_TOTP_COOKIE}=`))
    expect(challenged.completed.totpPendingCookie).toMatch(/HttpOnly/i)
    expect(challenged.completed.totpPendingCookie).toMatch(/Path=\/api\/auth\/oidc\/totp/i)
    const pendingCookiePair = challenged.completed.totpPendingCookie.split(';')[0] ?? ''

    // Missing cookie -> 401
    const noCookieRes = await app.inject({
      method: 'POST',
      url: '/api/auth/oidc/totp',
      payload: { totpCode: '123456' },
    })
    expect(noCookieRes.statusCode).toBe(401)

    // Wrong code -> 401 { totpRequired: true }, does NOT consume the challenge
    const wrongCodeRes = await app.inject({
      method: 'POST',
      url: '/api/auth/oidc/totp',
      headers: { cookie: pendingCookiePair },
      payload: { totpCode: '000000' },
    })
    expect(wrongCodeRes.statusCode).toBe(401)
    expect(wrongCodeRes.json().totpRequired).toBe(true)
    expect(sessionCookie(wrongCodeRes)).toBe('')

    // Valid TOTP code (+30s step so it doesn't collide with enrollment step)
    const validTotpRes = await app.inject({
      method: 'POST',
      url: '/api/auth/oidc/totp',
      headers: { cookie: pendingCookiePair },
      payload: { totpCode: generateTotpCode(secretBase32, Date.now() + 30_000) },
    })
    expect(validTotpRes.statusCode).toBe(200)
    const sessionBody = validTotpRes.json() as SessionUserBody
    expect(sessionBody.user.id).toBe(registered.body.user.id)
    const newSession = sessionCookie(validTotpRes)
    expect(newSession.startsWith('wb_session=')).toBe(true)
    expect(responseCookie(validTotpRes, OIDC_TOTP_COOKIE)).toMatch(/Max-Age=0/i)

    const me = await fetchMe(app, newSession)
    expect(me.status).toBe(200)
    expect(me.body.user.id).toBe(registered.body.user.id)

    // Audit log recorded OIDC login with totp: true
    const events = await listAudit(app, newSession)
    const totpOidcAudit = events.find(
      (e) => e.action === AUDIT_ACTIONS.oidcLogin && e.metadata?.totp === true,
    )
    expect(totpOidcAudit).toBeDefined()
    expect(totpOidcAudit?.metadata?.usedRecoveryCode).toBe(false)

    // Replaying the consumed wb_totp_pending cookie fails with 401
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/auth/oidc/totp',
      headers: { cookie: pendingCookiePair },
      payload: { totpCode: recoveryCodes[0] },
    })
    expect(replayRes.statusCode).toBe(401)

    // 3. Recovery code completes a fresh OIDC+TOTP challenge
    const challenged2 = await ssoLogin(app, provider)
    expect(challenged2.completed.location).toBe('/?totp_challenge=1')
    const pendingCookiePair2 = challenged2.completed.totpPendingCookie.split(';')[0] ?? ''
    const recRes = await app.inject({
      method: 'POST',
      url: '/api/auth/oidc/totp',
      headers: { cookie: pendingCookiePair2 },
      payload: { totpCode: recoveryCodes[0] },
    })
    expect(recRes.statusCode).toBe(200)
    expect(sessionCookie(recRes).startsWith('wb_session=')).toBe(true)

    // 4. Rate limiting on POST /api/auth/oidc/totp
    const prevMax = process.env[AUTH_RATE_LIMIT_MAX_ENV]
    const prevWindow = process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV]
    process.env[AUTH_RATE_LIMIT_MAX_ENV] = '2'
    process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV] = '60000'
    resetRateLimits()
    try {
      const challenged3 = await ssoLogin(app, provider)
      const pendingCookiePair3 = challenged3.completed.totpPendingCookie.split(';')[0] ?? ''
      for (let i = 0; i < 2; i += 1) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/auth/oidc/totp',
          headers: { cookie: pendingCookiePair3 },
          payload: { totpCode: '000000' },
        })
        expect(res.statusCode).toBe(401)
      }
      const throttled = await app.inject({
        method: 'POST',
        url: '/api/auth/oidc/totp',
        headers: { cookie: pendingCookiePair3 },
        payload: { totpCode: '000000' },
      })
      expect(throttled.statusCode).toBe(429)
    } finally {
      if (prevMax === undefined) delete process.env[AUTH_RATE_LIMIT_MAX_ENV]
      else process.env[AUTH_RATE_LIMIT_MAX_ENV] = prevMax
      if (prevWindow === undefined) delete process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV]
      else process.env[AUTH_RATE_LIMIT_WINDOW_MS_ENV] = prevWindow
    }
  })

  it('auto-links SCIM-provisioned users on matching OIDC issuer and refuses mismatched org issuer (NEW-7)', async () => {
    const secretKey = randomBytes(32).toString('hex')
    applyOidcEnv(provider, { [INSTANCE_SECRET_KEY_ENV]: secretKey })

    const owner = await registerUser(app, 'scim-owner@example.com', 'Org Owner')
    const tokenRes = await app.inject({
      method: 'POST',
      url: '/api/org/scim/tokens',
      headers: { cookie: owner.cookie },
      payload: { name: 'IdP Sync', password: 'password1234' },
    })
    expect(tokenRes.statusCode).toBe(201)
    const { bearerToken } = tokenRes.json() as { bearerToken: string }

    // Provision a user via SCIM -> stores SSO_ONLY_PASSWORD_HASH
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/scim/v2/Users',
      headers: {
        authorization: `Bearer ${bearerToken}`,
        'content-type': 'application/scim+json',
      },
      payload: JSON.stringify({
        userName: 'scim-sso@example.com',
        displayName: 'SCIM SSO User',
        externalId: 'idp-scim-1',
        active: true,
      }),
    })
    expect(createRes.statusCode).toBe(201)
    const scimUserId = (createRes.json() as { id: string }).id
    const userRow = await db.get<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [scimUserId],
    )
    expect(userRow?.password_hash).toBe(SSO_ONLY_PASSWORD_HASH)

    // Case 1: Org OIDC settings point to a DIFFERENT issuer -> auto-link MUST be refused
    await saveOrgOidcSettings(db, owner.body.org.id, {
      issuer: 'https://different-idp.example.com',
    })
    provider.email = 'scim-sso@example.com'
    provider.name = 'SCIM SSO User'
    provider.subject = 'sub-scim-sso-1'

    const mismatched = await ssoLogin(app, provider)
    expect(mismatched.completed.status).toBe(302)
    expect(mismatched.completed.location).toBe('/?sso_error=sso_link_required')
    expect(mismatched.completed.cookie).toBe('')
    const unlinked = await db.get(
      'SELECT 1 AS x FROM oidc_identities WHERE user_id = $1',
      [scimUserId],
    )
    expect(unlinked).toBeUndefined()

    // Case 2: Org OIDC settings match provider.issuer -> auto-link succeeds and preserves SCIM user id
    await saveOrgOidcSettings(db, owner.body.org.id, {
      issuer: provider.issuer,
    })
    const matched = await ssoLogin(app, provider)
    expect(matched.completed.status).toBe(302)
    expect(matched.completed.location).toBe('/')
    expect(matched.completed.cookie.startsWith('wb_session=')).toBe(true)

    const me = await fetchMe(app, matched.completed.cookie)
    expect(me.status).toBe(200)
    expect(me.body.user.id).toBe(scimUserId)
    expect(me.body.org.id).toBe(owner.body.org.id)
  })

  /* #36: the authenticated link flow. A password account couldn't be
     linked by email — a matching address isn't proof — so requiring
     SSO bricked everybody the provider hadn't provisioned, and
     recovery meant database edits. */
  async function startLink(cookieHeader: string, payload: Record<string, unknown> = { password: 'password1234' }) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/oidc/link/start',
      headers: { cookie: cookieHeader },
      payload,
    })
    return {
      status: res.statusCode,
      body: res.body,
      url: res.statusCode === 200 ? new URL((res.json() as { url: string }).url) : null,
      browserCookie: responseCookies(res)[0] ?? '',
    }
  }

  /** Finish a link flow at the provider and present the callback with `cookieHeader`. */
  async function finishLink(
    started: Awaited<ReturnType<typeof startLink>>,
    cookieHeader: string,
  ) {
    const authorized = await authorizeAtProvider(started.url as URL)
    expect(authorized.status).toBe(302)
    const browser = started.browserCookie.split(';')[0] ?? ''
    const res = await app.inject({
      method: 'GET',
      url: `${authorized.callbackUrl.pathname}${authorized.callbackUrl.search}`,
      headers: { cookie: [cookieHeader, browser].filter(Boolean).join('; ') },
    })
    return { status: res.statusCode, location: res.headers.location ?? null, cookie: sessionCookie(res) }
  }

  it('links a password account while signed in, whatever the provider email says, and mints no session (#36)', async () => {
    const person = await registerUser(app, 'hub-address@example.com', 'Hub Address')
    applyOidcEnv(provider)
    // A different address entirely. The session proved whose account
    // this is and the provider proved who they are there, so email
    // doesn't enter into it.
    provider.email = 'someone.else@corp.example'
    provider.subject = 'sub-linked-person'

    const before = await app.inject({
      method: 'GET',
      url: '/api/account/sso-link',
      headers: { cookie: person.cookie },
    })
    expect(before.json()).toMatchObject({ configured: true, linked: false })

    // A signed-in browser on its own isn't enough to add a way in.
    expect((await startLink(person.cookie, {})).status).toBe(401)
    expect((await startLink(person.cookie, { password: 'wrong-password' })).status).toBe(401)
    expect((await startLink('')).status).toBe(401)

    const started = await startLink(person.cookie)
    expect(started.status, started.body).toBe(200)
    const done = await finishLink(started, person.cookie)
    expect(done.status).toBe(302)
    expect(done.location).toBe('/?sso_linked=1')
    // No fresh session: that would quietly turn a password session
    // into an SSO one without the authenticator challenge.
    expect(done.cookie).toBe('')
    expect(
      await db.get<{ auth_method: string | null }>('SELECT auth_method FROM sessions WHERE user_id = $1', [person.body.user.id]),
    ).toEqual({ auth_method: 'password' })

    const after = await app.inject({
      method: 'GET',
      url: '/api/account/sso-link',
      headers: { cookie: person.cookie },
    })
    expect(after.json()).toMatchObject({ configured: true, linked: true })
    expect(after.body).not.toContain('sub-linked-person')
    // Linking again is a conflict rather than a second identity.
    expect((await startLink(person.cookie)).status).toBe(409)
    expect((await listAudit(app, person.cookie)).map((e) => e.action)).toContain('auth.oidc_link')

    // And the provider now signs them into the same account, with a
    // session that records how it was minted.
    const signedIn = await ssoLogin(app, provider)
    expect(signedIn.completed.location).toBe('/')
    const me = await fetchMe(app, signedIn.completed.cookie)
    expect(me.body.user.id).toBe(person.body.user.id)
    expect(
      await db.all<{ auth_method: string }>(
        'SELECT auth_method FROM sessions WHERE user_id = $1 ORDER BY created_at',
        [person.body.user.id],
      ),
    ).toEqual([{ auth_method: 'password' }, { auth_method: 'oidc' }])
  })

  it('refuses a link callback from another session, a revoked one, or a subject somebody else holds (#36)', async () => {
    const person = await registerUser(app, 'target@example.com', 'Target')
    const other = await registerUser(app, 'other@example.com', 'Other')
    applyOidcEnv(provider)
    provider.email = 'target@corp.example'
    provider.subject = 'sub-target'

    // The state remembers which session freshly re-authenticated. A
    // different signed-in browser presenting the callback — the
    // classic link-your-identity-to-my-account shape — gets nothing.
    let started = await startLink(person.cookie)
    expect(started.status, started.body).toBe(200)
    let done = await finishLink(started, other.cookie)
    expect(done.location).toContain('sso_link_error=')
    expect(done.cookie).toBe('')
    expect(await db.get('SELECT 1 AS x FROM oidc_identities')).toBeUndefined()

    // Nor does an anonymous browser, and the failure lands in the
    // signed-in app rather than on a login page nobody is looking at.
    started = await startLink(person.cookie)
    done = await finishLink(started, '')
    expect(done.location).toContain('/?sso_link_error=')
    expect(await db.get('SELECT 1 AS x FROM oidc_identities')).toBeUndefined()

    // Revoking the session mid-flow ends it too.
    started = await startLink(person.cookie)
    await db.run('DELETE FROM sessions WHERE user_id = $1', [person.body.user.id])
    done = await finishLink(started, person.cookie)
    expect(done.location).toContain('sso_link_error=')
    expect(await db.get('SELECT 1 AS x FROM oidc_identities')).toBeUndefined()

    // Sign back in, then try to take a subject another account holds.
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'target@example.com', password: 'password1234' },
    })
    expect(login.statusCode).toBe(200)
    const freshCookie = sessionCookie(login)
    await db.run(
      'INSERT INTO oidc_identities (issuer, subject, user_id, created_at) VALUES ($1,$2,$3,$4)',
      [provider.issuer, 'sub-target', other.body.user.id, new Date().toISOString()],
    )
    started = await startLink(freshCookie)
    expect(started.status, started.body).toBe(200)
    done = await finishLink(started, freshCookie)
    expect(done.location).toBe('/?sso_link_error=sso_identity_conflict')
    expect(
      await db.get<{ user_id: string }>('SELECT user_id FROM oidc_identities WHERE subject = $1', ['sub-target']),
    ).toEqual({ user_id: other.body.user.id })
  })

  it('never signs anyone in through a link state, even for an unknown identity (#36)', async () => {
    const person = await registerUser(app, 'linker@example.com', 'Linker')
    applyOidcEnv(provider)
    provider.email = 'brand-new@corp.example'
    provider.subject = 'sub-brand-new'
    const started = await startLink(person.cookie)
    // Presented without the session that started it, this state must
    // not fall through to provisioning a new account.
    const done = await finishLink(started, '')
    expect(done.location).toContain('sso_link_error=')
    expect(done.cookie).toBe('')
    expect(await db.get('SELECT 1 AS x FROM users WHERE email = $1', ['brand-new@corp.example'])).toBeUndefined()
    expect(await db.get('SELECT 1 AS x FROM oidc_identities')).toBeUndefined()
  })
})
