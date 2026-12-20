/**
 * One-click OpenChamber sign-in hand-off tests (Scope A): `GET
 * /api/workspaces/:id/open`.
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth + workspace routes onto a Fastify instance. The loopback login POST
 * is injectable, so the suite never starts OpenChamber or opens a port: the fake
 * records the exact URL/password and returns canned `Set-Cookie` headers.
 *
 * Covered:
 *  - success: the row's sealed UI password is decrypted, POSTed to
 *    `http://127.0.0.1:<httpPort>/auth/session` as `{password}`, the returned
 *    `oc_ui_session*` value is re-issued as a browser cookie named for the
 *    workspace's **HTTPS** port (cookies are host-scoped, not port-scoped), and
 *    the response is a `302` to `workspace.url` with the exact cookie
 *    attributes (Path/HttpOnly/SameSite/Max-Age, `Secure` only over HTTPS);
 *  - `workspace.open` audit with the workspace as target and no password,
 *    ciphertext or session token anywhere;
 *  - 409 for external add-by-URL links and for managed rows without a usable
 *    stored credential (none, undecryptable, or `INSTANCE_SECRET_KEY` gone),
 *    without calling OpenChamber;
 *  - 404 for unknown/foreign/not-visible rows (org isolation + member
 *    visibility) and 401 anonymous;
 *  - 502 when the login fails, cannot be reached or returns no session cookie;
 *  - browser navigations (`Accept: text/html`) are redirected to
 *    `/?open_error=<code>` (the `/?sso_error=` contract) instead of a JSON page,
 *    while API callers keep the 401/404/409/502 JSON contract.
 *
 * The hand-off token gate (`POST /api/workspaces/:id/open-token` +
 * `?hand-off=<token>`, see src/handoff-tokens.ts) is covered by the last two
 * describes: the `open()` helper drives the SPA flow (mint, then navigate),
 * and the gate tests assert that a tokenless or cross-site navigation never
 * reaches the login, a token works exactly once, expiry and the
 * workspace/user/session bindings hold, and the per-session rate limits
 * trip. Token cryptography and consumption are unit-tested in
 * test/handoff-tokens.test.ts.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import {
  extractOpenChamberSessionValue,
  openChamberSessionCookieName,
  registerWorkspaceRoutes,
  type OpenChamberLogin,
  type OpenChamberLoginInput,
  type OpenChamberLoginResult,
  type WorkspaceRouteOptions,
} from '../src/routes/workspaces.js'
import { encryptWorkspaceSecret, INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'

const TAILNET_DNS = 'workstation.tail-test.ts.net'
const HTTP_PORT = 3100
const HTTPS_PORT = 8544
const SESSION_TOKEN = 'oc-session-token-abc123'
const MANAGED_PASSWORD = 'generated-oc-password-0123456789'

/** Fixed test sealing key (32 bytes as 64 hex chars); no suite reads the real env. */
const TEST_SECRET_KEY_HEX =
  'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'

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

interface AuditRow {
  action: string
  org_id: string
  actor_user_id: string | null
  target_type: string | null
  target_id: string | null
  metadata_json: string | null
}

/** Env for the route modules: the process env plus the test sealing key. */
function testEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, [INSTANCE_SECRET_KEY_ENV]: TEST_SECRET_KEY_HEX, ...overrides }
}

/* ------------------------------------------------------------------------- */
/* Fake OpenChamber login                                                    */
/* ------------------------------------------------------------------------- */

interface LoginCall {
  url: string
  password: string
}

type LoginHandler = (
  input: OpenChamberLoginInput,
) => OpenChamberLoginResult | Promise<OpenChamberLoginResult>

interface FakeLogin {
  calls: LoginCall[]
  login: OpenChamberLogin
  /** Canned success: OpenChamber answered 200 with its Host-scoped cookie. */
  setResult(handler: LoginHandler): void
}

/**
 * Default success: the loopback Host carries the HTTP port, so OpenChamber
 * returns `oc_ui_session_<httpPort>` — exactly the variant the route must
 * rename for the browser.
 */
function okLogin(token: string = SESSION_TOKEN): OpenChamberLoginResult {
  return {
    ok: true,
    status: 200,
    setCookies: [`oc_ui_session_${HTTP_PORT}=${token}; Path=/; HttpOnly; SameSite=Lax`],
  }
}

function createFakeLogin(handler: LoginHandler = () => okLogin()): FakeLogin {
  const calls: LoginCall[] = []
  let current = handler
  return {
    calls,
    setResult(next) {
      current = next
    },
    login: async (input) => {
      calls.push({ url: input.url, password: input.password })
      return current(input)
    },
  }
}

/* ------------------------------------------------------------------------- */
/* App + user helpers                                                        */
/* ------------------------------------------------------------------------- */

async function buildApp(
  db: Db,
  login: OpenChamberLogin,
  env: NodeJS.ProcessEnv = testEnv(),
  routeOptions: Partial<WorkspaceRouteOptions> = {},
): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  // The open route waits for loopback readiness before the login POST; this
  // suite never starts OpenChamber, so the probe answers ready at once. The
  // wait itself is covered in test/operations.test.ts.
  registerWorkspaceRoutes(app, db, {
    openChamberLogin: login,
    env,
    readinessProbe: async () => 200,
    ...routeOptions,
  })
  await app.ready()
  return app
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email: body.user.email, orgId: body.org.id, cookie: sessionCookie(res) }
}

/** Move an already-registered user into `orgId` with `role` (single membership). */
async function joinOrg(db: Db, user: TestUser, orgId: string, role: string): Promise<void> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
}

/** The first `Set-Cookie` header of a response, or '' when none was sent. */
function setCookieHeader(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? first : ''
}

/** `name=value` and `;`-separated attributes of one `Set-Cookie` value. */
function splitSetCookie(header: string): { pair: string; attributes: string[] } {
  const [pair = '', ...rest] = header.split(';')
  return {
    pair: pair.trim(),
    attributes: rest.map((attribute) => attribute.trim()).filter((attribute) => attribute.length > 0),
  }
}

interface OpenResult {
  status: number
  location: string
  setCookie: string
  body: string
  json: () => unknown
}

function shapeOpenResult(res: {
  statusCode: number
  headers: Record<string, unknown>
  body: string
}): OpenResult {
  const location = typeof res.headers.location === 'string' ? res.headers.location : ''
  return {
    status: res.statusCode,
    location,
    setCookie: setCookieHeader(res),
    body: res.body,
    json: () => JSON.parse(res.body) as unknown,
  }
}

/** Bare `GET …/open` with no hand-off token (the pre-fix navigation shape). */
async function openRaw(
  app: FastifyInstance,
  user: TestUser | null,
  workspaceId: string,
  headers: Record<string, string> = {},
  query = '',
): Promise<OpenResult> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/workspaces/${workspaceId}/open${query}`,
    headers: user ? { cookie: user.cookie, ...headers } : headers,
  })
  return shapeOpenResult(res)
}

/** Mint a hand-off token through `POST …/open-token` (the SPA's first step). */
async function mintHandoff(
  app: FastifyInstance,
  user: TestUser,
  workspaceId: string,
): Promise<{ status: number; token: string; openUrl: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/workspaces/${workspaceId}/open-token`,
    headers: { cookie: user.cookie },
  })
  const body = res.json() as { token?: string; openUrl?: string }
  return { status: res.statusCode, token: body.token ?? '', openUrl: body.openUrl ?? '' }
}

/**
 * Open the way the SPA does: mint a hand-off token, then navigate to the
 * returned `openUrl`. When minting is refused (a row the caller cannot see)
 * the bare GET is used instead, so the test still asserts the open route's
 * own answer (404) for that case.
 */
async function open(
  app: FastifyInstance,
  user: TestUser | null,
  workspaceId: string,
  headers: Record<string, string> = {},
): Promise<OpenResult> {
  if (user) {
    const minted = await mintHandoff(app, user, workspaceId)
    if (minted.status === 200 && minted.openUrl) {
      const res = await app.inject({
        method: 'GET',
        url: minted.openUrl,
        headers: { cookie: user.cookie, ...headers },
      })
      return shapeOpenResult(res)
    }
  }
  return openRaw(app, user, workspaceId, headers)
}

interface SeededManagedWorkspace {
  id: string
  containerName: string
  httpPort: number
  httpsPort: number | null
  url: string
  password: string
  secretCiphertext: string | null
}

/**
 * Insert a managed `openchamber` row directly (no container is created). The
 * sealed credential is produced with the same helper production uses, unless
 * the test overrides it (`secretCiphertext: null` for a pre-SSO row).
 */
async function seedManagedWorkspace(
  db: Db,
  input: {
    orgId: string
    ownerUserId: string | null
    createdBy: string
    name?: string
    httpPort?: number
    httpsPort?: number | null
    url?: string
    password?: string
    secretCiphertext?: string | null
    env?: NodeJS.ProcessEnv
  },
): Promise<SeededManagedWorkspace> {
  const id = newId()
  const containerName = `overseeker-oc-test-${id.slice(0, 8)}`
  const httpPort = input.httpPort ?? HTTP_PORT
  const httpsPort = input.httpsPort === undefined ? HTTPS_PORT : input.httpsPort
  const url =
    input.url ??
    (httpsPort === null ? `https://${TAILNET_DNS}/` : `https://${TAILNET_DNS}:${httpsPort}/`)
  const password = input.password ?? MANAGED_PASSWORD
  const secretCiphertext =
    input.secretCiphertext === undefined
      ? encryptWorkspaceSecret(password, input.env ?? testEnv())
      : input.secretCiphertext

  await db.run(
    `INSERT INTO workspaces
       (id, org_id, owner_user_id, name, kind, url,
        container_name, http_port, https_port, secret_ciphertext, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      input.orgId,
      input.ownerUserId,
      input.name ?? 'Managed chamber',
      'openchamber',
      url,
      containerName,
      httpPort,
      httpsPort,
      secretCiphertext,
      input.createdBy,
      nowIso(),
    ],
  )
  return { id, containerName, httpPort, httpsPort, url, password, secretCiphertext }
}

/** Insert an external add-by-URL row (no container metadata, no credential). */
async function seedExternalWorkspace(
  db: Db,
  input: { orgId: string; ownerUserId: string | null; createdBy: string; name?: string; url?: string },
): Promise<string> {
  const id = newId()
  await db.run(
    `INSERT INTO workspaces
       (id, org_id, owner_user_id, name, kind, url, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      input.orgId,
      input.ownerUserId,
      input.name ?? 'External link',
      'openchamber',
      input.url ?? 'https://external.example.com/',
      input.createdBy,
      nowIso(),
    ],
  )
  return id
}

function workspaceAuditRows(db: Db, orgId: string): Promise<AuditRow[]> {
  return db.all<AuditRow>(
    `SELECT action, org_id, actor_user_id, target_type, target_id, metadata_json
       FROM audit_events
      WHERE org_id = $1 AND action LIKE 'workspace.%'
      ORDER BY created_at ASC`,
    [orgId],
  )
}

/* ------------------------------------------------------------------------- */
/* Auth                                                                     */
/* ------------------------------------------------------------------------- */

describe('workspace open hand-off auth', () => {
  let db: Db
  let app: FastifyInstance

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db, createFakeLogin().login)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('requires an authenticated session', async () => {
    const anonymous = await open(app, null, 'whatever-id')
    expect(anonymous.status).toBe(401)
    expect(anonymous.setCookie).toBe('')

    // A forged cookie is anonymous, never a member of any org.
    const forged = await app.inject({
      method: 'GET',
      url: '/api/workspaces/whatever-id/open',
      headers: { cookie: 'wb_session=forged' },
    })
    expect(forged.statusCode).toBe(401)
  })
})

/* ------------------------------------------------------------------------- */
/* Successful hand-off                                                       */
/* ------------------------------------------------------------------------- */

describe('workspace open hand-off', () => {
  let db: Db
  let app: FastifyInstance
  let fake: FakeLogin
  let alice: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    fake = createFakeLogin()
    app = await buildApp(db, fake.login)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('decrypts the stored password, sets the HTTPS-port cookie and 302s to the workspace URL', async () => {
    const seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Alice Chamber',
    })

    const res = await open(app, alice, seeded.id)

    expect(res.status).toBe(302)
    expect(res.location).toBe(seeded.url)
    expect(res.body).toBe('')

    // The exact browser cookie: named for the public HTTPS port, value taken
    // from OpenChamber, and the required attributes.
    const { pair, attributes } = splitSetCookie(res.setCookie)
    expect(pair).toBe(`oc_ui_session_${HTTPS_PORT}=${SESSION_TOKEN}`)
    expect(attributes).toEqual(
      expect.arrayContaining(['Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=43200']),
    )
    expect(attributes).not.toContain('Secure')
    expect(res.setCookie).not.toContain(MANAGED_PASSWORD)
    expect(res.setCookie).not.toContain('v1.')

    // The login POST went over loopback with the decrypted password, once.
    expect(fake.calls).toEqual([
      { url: `http://127.0.0.1:${HTTP_PORT}/auth/session`, password: MANAGED_PASSWORD },
    ])

    // The response body/headers carry neither the password nor the ciphertext.
    expect(res.body).not.toContain(MANAGED_PASSWORD)
    expect(res.body).not.toContain(String(seeded.secretCiphertext))

    // `workspace.open` is audited with the workspace as target and no secrets.
    const audit = await workspaceAuditRows(db, alice.orgId)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      action: AUDIT_ACTIONS.workspaceOpen,
      org_id: alice.orgId,
      actor_user_id: alice.id,
      target_type: 'workspace',
      target_id: seeded.id,
    })
    expect(JSON.parse(audit[0]?.metadata_json ?? 'null')).toEqual({
      name: 'Alice Chamber',
      kind: 'openchamber',
      containerName: seeded.containerName,
      httpPort: HTTP_PORT,
      httpsPort: HTTPS_PORT,
    })
    const auditJson = JSON.stringify(audit)
    expect(auditJson).not.toContain(MANAGED_PASSWORD)
    expect(auditJson).not.toContain(String(seeded.secretCiphertext))
    expect(auditJson).not.toContain(SESSION_TOKEN)
  })

  it('uses the unsuffixed oc_ui_session name when the workspace has no HTTPS port', async () => {
    const seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      httpsPort: null,
    })

    const res = await open(app, alice, seeded.id)
    expect(res.status).toBe(302)
    expect(res.location).toBe(`https://${TAILNET_DNS}/`)
    const { pair } = splitSetCookie(res.setCookie)
    expect(pair).toBe(`oc_ui_session=${SESSION_TOKEN}`)
    // The loopback cookie name (port 3100) is not what the browser gets.
    expect(res.setCookie).not.toContain(`oc_ui_session_${HTTP_PORT}`)
  })

  it('marks the cookie Secure when PUBLIC_URL is https', async () => {
    await app.close()
    app = await buildApp(
      db,
      fake.login,
      testEnv({ PUBLIC_URL: 'https://hub.tail-test.ts.net' }),
    )
    const seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })

    const res = await open(app, alice, seeded.id)
    expect(res.status).toBe(302)
    const { attributes } = splitSetCookie(res.setCookie)
    expect(attributes).toContain('Secure')
    expect(attributes).toContain('Path=/')
    expect(attributes).toContain('HttpOnly')
  })

  it('never returns the ciphertext or password, and the list route hides them too', async () => {
    const seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })
    const opened = await open(app, alice, seeded.id)
    expect(opened.status).toBe(302)

    const listed = await app.inject({
      method: 'GET',
      url: '/api/workspaces',
      headers: { cookie: alice.cookie },
    })
    expect(listed.statusCode).toBe(200)
    for (const payload of [listed.body, opened.body]) {
      expect(payload).not.toContain(String(seeded.secretCiphertext))
      expect(payload).not.toContain(MANAGED_PASSWORD)
      expect(payload).not.toContain('secret_ciphertext')
    }
    // The stored row still has it (only the API surface hides it).
    const row = await db.get<{ secret_ciphertext: string | null }>(
      'SELECT secret_ciphertext FROM workspaces WHERE id = $1',
      [seeded.id],
    )
    expect(row?.secret_ciphertext).toBe(seeded.secretCiphertext)
  })

  it('exports the hand-off helpers used above', () => {
    // Cookie-name rule: port-scoped unless there is no HTTPS port.
    expect(openChamberSessionCookieName(8544)).toBe('oc_ui_session_8544')
    expect(openChamberSessionCookieName(null)).toBe('oc_ui_session')
    expect(openChamberSessionCookieName(undefined)).toBe('oc_ui_session')
    expect(openChamberSessionCookieName(0)).toBe('oc_ui_session')

    // Extract the value from either OpenChamber name, ignoring other cookies.
    expect(
      extractOpenChamberSessionValue([
        'other=1; Path=/',
        `oc_ui_session_3100=${SESSION_TOKEN}; Path=/; HttpOnly`,
      ]),
    ).toBe(SESSION_TOKEN)
    expect(
      extractOpenChamberSessionValue([`oc_ui_session="${SESSION_TOKEN}"; Path=/`]),
    ).toBe(SESSION_TOKEN)
    expect(extractOpenChamberSessionValue(['oc_ui_session_3100=; Path=/'])).toBeNull()
    expect(extractOpenChamberSessionValue(['other=1; Path=/'])).toBeNull()
  })
})

/* ------------------------------------------------------------------------- */
/* 409: external links and unavailable credentials                          */
/* ------------------------------------------------------------------------- */

describe('workspace open hand-off conflicts', () => {
  let db: Db
  let app: FastifyInstance
  let fake: FakeLogin
  let alice: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    fake = createFakeLogin()
    app = await buildApp(db, fake.login)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('rejects external add-by-URL links with 409 without calling OpenChamber', async () => {
    const externalId = await seedExternalWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })

    const res = await open(app, alice, externalId)
    expect(res.status).toBe(409)
    expect((res.json() as { error?: string }).error).toMatch(/external|one-click sign-in/i)
    expect(fake.calls).toHaveLength(0)
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
  })

  it('rejects a managed row without a stored credential with 409', async () => {
    const seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      secretCiphertext: null,
    })

    const res = await open(app, alice, seeded.id)
    expect(res.status).toBe(409)
    expect((res.json() as { error?: string }).error).toMatch(/no stored sign-in credential/i)
    expect(fake.calls).toHaveLength(0)
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
  })

  it('rejects an undecryptable credential with 409 (rotated key / hand-edited row)', async () => {
    // Sealed under a different key than the one the app resolves.
    const otherKey = randomBytes(32).toString('hex')
    const sealedElsewhere = encryptWorkspaceSecret(MANAGED_PASSWORD, {
      [INSTANCE_SECRET_KEY_ENV]: otherKey,
    })
    const seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      secretCiphertext: sealedElsewhere,
    })

    const res = await open(app, alice, seeded.id)
    expect(res.status).toBe(409)
    expect((res.json() as { error?: string }).error).toMatch(/cannot be decrypted/i)
    expect(fake.calls).toHaveLength(0)
    expect(res.body).not.toContain(sealedElsewhere)
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])

    // A syntactically broken ciphertext is a conflict too, never a 500.
    const broken = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      secretCiphertext: 'v1.not-base64.not-base64.not-base64',
    })
    expect((await open(app, alice, broken.id)).status).toBe(409)
    expect(fake.calls).toHaveLength(0)
  })

  it('treats a missing INSTANCE_SECRET_KEY at open time as 409, not a crash', async () => {
    const seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })
    await app.close()
    app = await buildApp(
      db,
      fake.login,
      testEnv({ [INSTANCE_SECRET_KEY_ENV]: undefined }),
    )

    const res = await open(app, alice, seeded.id)
    expect(res.status).toBe(409)
    expect((res.json() as { error?: string }).error).toMatch(/cannot be decrypted/i)
    expect(fake.calls).toHaveLength(0)
    expect(res.body).not.toContain(String(seeded.secretCiphertext))
  })
})

/* ------------------------------------------------------------------------- */
/* 404: unknown / foreign / not visible                                     */
/* ------------------------------------------------------------------------- */

describe('workspace open hand-off visibility', () => {
  let db: Db
  let app: FastifyInstance
  let fake: FakeLogin
  let alice: TestUser
  let bob: TestUser
  let carol: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    fake = createFakeLogin()
    app = await buildApp(db, fake.login)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
    await joinOrg(db, bob, alice.orgId, 'member')
    carol = await registerUser(app, 'carol@example.com', 'Carol')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('404s unknown ids and rows from another org, without calling OpenChamber', async () => {
    const seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })

    expect((await open(app, alice, 'does-not-exist')).status).toBe(404)
    expect((await open(app, carol, seeded.id)).status).toBe(404)
    expect(fake.calls).toHaveLength(0)
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
    expect(await workspaceAuditRows(db, carol.orgId)).toEqual([])
  })

  it('applies the list visibility rule: members see shared + own rows, owners see all', async () => {
    const shared = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Org shared',
    })
    const alicePersonal = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: alice.id,
      createdBy: alice.id,
      name: 'Alice personal',
    })
    const bobPersonal = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: bob.id,
      createdBy: bob.id,
      name: 'Bob personal',
    })

    // A plain member can open the shared row and its own, but not a peer's
    // personal one (404 — indistinguishable from a missing row).
    expect((await open(app, bob, shared.id)).status).toBe(302)
    expect((await open(app, bob, bobPersonal.id)).status).toBe(302)
    expect((await open(app, bob, alicePersonal.id)).status).toBe(404)
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls.every((call) => call.password === MANAGED_PASSWORD)).toBe(true)

    // Owners/admins see (and can open) every row in the org.
    expect((await open(app, alice, alicePersonal.id)).status).toBe(302)
    await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
      'admin',
      alice.orgId,
      bob.id,
    ])
    expect((await open(app, bob, alicePersonal.id)).status).toBe(302)
    expect(fake.calls).toHaveLength(4)
  })
})

/* ------------------------------------------------------------------------- */
/* 502: login failures                                                      */
/* ------------------------------------------------------------------------- */

describe('workspace open hand-off login failures', () => {
  let db: Db
  let app: FastifyInstance
  let fake: FakeLogin
  let alice: TestUser
  let managedId: string

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    fake = createFakeLogin()
    app = await buildApp(db, fake.login)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    managedId = (
      await seedManagedWorkspace(db, {
        orgId: alice.orgId,
        ownerUserId: null,
        createdBy: alice.id,
      })
    ).id
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('returns 502 when OpenChamber refuses the stored password', async () => {
    fake.setResult(() => ({ ok: false, status: 401, setCookies: [] }))

    const res = await open(app, alice, managedId)
    expect(res.status).toBe(502)
    expect(res.setCookie).toBe('')
    const error = (res.json() as { error?: string }).error ?? ''
    expect(error).toMatch(/refused the sign-in \(HTTP 401\)/i)
    // No password, ciphertext or response body from OpenChamber leaks out.
    expect(res.body).not.toContain(MANAGED_PASSWORD)
    expect(res.body).not.toContain('v1.')
    expect(fake.calls).toHaveLength(1)
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
  })

  it('returns 502 when OpenChamber cannot be reached', async () => {
    fake.setResult(() => {
      throw new Error(`connect ECONNREFUSED 127.0.0.1:${HTTP_PORT}`)
    })

    const res = await open(app, alice, managedId)
    expect(res.status).toBe(502)
    expect(res.setCookie).toBe('')
    expect((res.json() as { error?: string }).error).toMatch(/could not reach/i)
    expect(res.body).not.toContain('ECONNREFUSED')
    expect(res.body).not.toContain(MANAGED_PASSWORD)
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
  })

  it('returns 502 when OpenChamber answers without an oc_ui_session cookie', async () => {
    fake.setResult(() => ({
      ok: true,
      status: 204,
      setCookies: ['unrelated=1; Path=/', 'oc_ui_session_3100=; Path=/'],
    }))

    const res = await open(app, alice, managedId)
    expect(res.status).toBe(502)
    expect(res.setCookie).toBe('')
    expect((res.json() as { error?: string }).error).toMatch(/did not return a session cookie/i)
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
  })
})

/* ------------------------------------------------------------------------- */
/* Browser navigation vs API contract                                       */
/* ------------------------------------------------------------------------- */

describe('workspace open hand-off browser redirects', () => {
  let db: Db
  let app: FastifyInstance
  let fake: FakeLogin
  let alice: TestUser

  const HTML = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    fake = createFakeLogin()
    app = await buildApp(db, fake.login)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('redirects browser failures to /?open_error=<code> instead of a JSON page', async () => {
    const externalId = await seedExternalWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })
    const noSecretId = (
      await seedManagedWorkspace(db, {
        orgId: alice.orgId,
        ownerUserId: null,
        createdBy: alice.id,
        secretCiphertext: null,
      })
    ).id
    const managed = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })

    // 409: external link / unavailable credential.
    const external = await open(app, alice, externalId, HTML)
    expect(external.status).toBe(302)
    expect(external.location).toBe('/?open_error=workspace_not_managed')

    const noSecret = await open(app, alice, noSecretId, HTML)
    expect(noSecret.status).toBe(302)
    expect(noSecret.location).toBe('/?open_error=workspace_sso_unavailable')

    // 404 and 401 keep their own codes.
    const missing = await open(app, alice, 'does-not-exist', HTML)
    expect(missing.location).toBe('/?open_error=workspace_not_found')

    const anonymous = await open(app, null, managed.id, HTML)
    expect(anonymous.location).toBe('/?open_error=workspace_unauthorized')

    // 502: the login fails.
    fake.setResult(() => ({ ok: false, status: 401, setCookies: [] }))
    const failed = await open(app, alice, managed.id, HTML)
    expect(failed.status).toBe(302)
    expect(failed.location).toBe('/?open_error=workspace_login_failed')
    expect(failed.setCookie).toBe('')
    expect(failed.body).toBe('')

    // A browser success is still the real redirect + hand-off cookie.
    fake.setResult(() => okLogin())
    const success = await open(app, alice, managed.id, HTML)
    expect(success.status).toBe(302)
    expect(success.location).toBe(`https://${TAILNET_DNS}:${HTTPS_PORT}/`)
    expect(splitSetCookie(success.setCookie).pair).toBe(
      `oc_ui_session_${HTTPS_PORT}=${SESSION_TOKEN}`,
    )
    expect(success.body).toBe('')
  })

  it('keeps the JSON status contract for non-browser/API callers', async () => {
    const externalId = await seedExternalWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })

    const res = await open(app, alice, externalId)
    expect(res.status).toBe(409)
    expect((res.json() as { error?: string }).error).toMatch(/external/i)
    expect(res.setCookie).toBe('')
  })
})

/* ------------------------------------------------------------------------- */
/* Hand-off token gate                                                       */
/* ------------------------------------------------------------------------- */

describe('workspace open hand-off token gate', () => {
  let db: Db
  let app: FastifyInstance
  let fake: FakeLogin
  let alice: TestUser
  let seeded: SeededManagedWorkspace

  const HTML = { accept: 'text/html,application/xhtml+xml' }

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    fake = createFakeLogin()
    app = await buildApp(db, fake.login)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('refuses a tokenless navigation — including a cross-site one — without logging in', async () => {
    // The measured attack: a cross-site top-level navigation carrying the
    // victim's session cookie (SameSite=Lax allows those). No token, so
    // the hand-off must not happen.
    const crossSite = await openRaw(app, alice, seeded.id, {
      ...HTML,
      'sec-fetch-site': 'cross-site',
      referer: 'https://evil.example/landing',
    })
    expect(crossSite.status).toBe(302)
    expect(crossSite.location).toBe('/?open_error=workspace_handoff_invalid')
    expect(crossSite.setCookie).toBe('')
    expect(fake.calls).toHaveLength(0)

    // Same for an API caller: a plain 403, still no login.
    const api = await openRaw(app, alice, seeded.id)
    expect(api.status).toBe(403)
    expect((api.json() as { error?: string }).error).toMatch(/hand-off token/i)
    expect(fake.calls).toHaveLength(0)
  })

  it('opens with a minted token exactly once; a replay is refused', async () => {
    const minted = await mintHandoff(app, alice, seeded.id)
    expect(minted.status).toBe(200)
    expect(minted.token).not.toBe('')
    expect(minted.openUrl).toContain('?hand-off=')

    const first = await app.inject({
      method: 'GET',
      url: minted.openUrl,
      headers: { cookie: alice.cookie },
    })
    expect(first.statusCode).toBe(302)
    expect(first.headers.location).toBe(seeded.url)
    expect(fake.calls).toHaveLength(1)

    // Replay: same URL again — the token was consumed by the first open.
    const replay = await app.inject({
      method: 'GET',
      url: minted.openUrl,
      headers: { cookie: alice.cookie },
    })
    expect(replay.statusCode).toBe(403)
    expect(fake.calls).toHaveLength(1)

    const replayBrowser = await app.inject({
      method: 'GET',
      url: minted.openUrl,
      headers: { cookie: alice.cookie, ...HTML },
    })
    expect(replayBrowser.statusCode).toBe(302)
    expect(replayBrowser.headers.location).toBe('/?open_error=workspace_handoff_invalid')
    expect(fake.calls).toHaveLength(1)
  })

  it('binds the token to the workspace, the user and the session', async () => {
    const other = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Other chamber',
    })
    const minted = await mintHandoff(app, alice, seeded.id)
    expect(minted.status).toBe(200)
    const tokenQuery = `?hand-off=${encodeURIComponent(minted.token)}`

    // Presented against a different workspace: refused, and NOT consumed —
    // the token still works for its own workspace afterwards.
    const wrongWorkspace = await openRaw(app, alice, other.id, {}, tokenQuery)
    expect(wrongWorkspace.status).toBe(403)
    expect(fake.calls).toHaveLength(0)

    // Presented by another member of the same org (who can see the row):
    // refused on the user binding.
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    await joinOrg(db, bob, alice.orgId, 'member')
    const wrongUser = await openRaw(app, bob, seeded.id, {}, tokenQuery)
    expect(wrongUser.status).toBe(403)
    expect(fake.calls).toHaveLength(0)

    // Presented under a second session of the same user: refused on the
    // session binding.
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: 'password12345' },
    })
    expect(login.statusCode).toBe(200)
    const secondSession: TestUser = { ...alice, cookie: sessionCookie(login) }
    expect(secondSession.cookie).not.toBe(alice.cookie)
    const wrongSession = await openRaw(app, secondSession, seeded.id, {}, tokenQuery)
    expect(wrongSession.status).toBe(403)
    expect(fake.calls).toHaveLength(0)

    // The genuine presentation still succeeds (nothing above consumed it).
    const genuine = await openRaw(app, alice, seeded.id, {}, tokenQuery)
    expect(genuine.status).toBe(302)
    expect(fake.calls).toHaveLength(1)
  })

  it('refuses an expired token without logging in', async () => {
    await app.close()
    app = await buildApp(db, fake.login, testEnv(), { handoffTokenTtlMs: -1_000 })
    const minted = await mintHandoff(app, alice, seeded.id)
    expect(minted.status).toBe(200)

    const res = await app.inject({
      method: 'GET',
      url: minted.openUrl,
      headers: { cookie: alice.cookie },
    })
    expect(res.statusCode).toBe(403)
    expect(fake.calls).toHaveLength(0)
  })

  it('mints only for an authenticated caller who can see the workspace', async () => {
    const anonymous = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${seeded.id}/open-token`,
    })
    expect(anonymous.statusCode).toBe(401)

    // A member of another org gets the same 404 as for an unknown id.
    const carol = await registerUser(app, 'carol@example.com', 'Carol')
    const foreign = await mintHandoff(app, carol, seeded.id)
    expect(foreign.status).toBe(404)
    const unknown = await mintHandoff(app, alice, 'does-not-exist')
    expect(unknown.status).toBe(404)
  })
})

describe('workspace open hand-off rate limiting', () => {
  let db: Db
  let app: FastifyInstance
  let fake: FakeLogin
  let alice: TestUser
  let seeded: SeededManagedWorkspace

  const HTML = { accept: 'text/html,application/xhtml+xml' }

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    fake = createFakeLogin()
    app = await buildApp(db, fake.login, testEnv(), {
      handoffRateLimit: { max: 2, windowMs: 60_000 },
    })
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    seeded = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('trips the mint limit per session with a 429 + Retry-After', async () => {
    expect((await mintHandoff(app, alice, seeded.id)).status).toBe(200)
    expect((await mintHandoff(app, alice, seeded.id)).status).toBe(200)
    const third = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${seeded.id}/open-token`,
      headers: { cookie: alice.cookie },
    })
    expect(third.statusCode).toBe(429)
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0)
    expect((third.json() as { error?: string }).error).toMatch(/too many attempts/i)
  })

  it('trips the open limit per session; browsers are redirected with the rate-limit code', async () => {
    // Tokenless attempts count against the open budget before token checks.
    expect((await openRaw(app, alice, seeded.id)).status).toBe(403)
    expect((await openRaw(app, alice, seeded.id)).status).toBe(403)
    const third = await openRaw(app, alice, seeded.id)
    expect(third.status).toBe(429)
    expect(fake.calls).toHaveLength(0)

    const browser = await openRaw(app, alice, seeded.id, HTML)
    expect(browser.status).toBe(302)
    expect(browser.location).toBe('/?open_error=workspace_rate_limited')
    expect(fake.calls).toHaveLength(0)
  })
})
