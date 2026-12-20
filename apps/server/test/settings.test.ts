/**
 * Instance settings + instance-admin tests.
 *
 * Covers the DB-backed Settings → Instance surface:
 * - first-registration promotion to instance admin (and the migrate() promotion
 *   for a database that predates the feature), plus anonymous/non-admin guards;
 * - the GET/PUT `/api/admin/settings` contract (partial updates, env fallbacks,
 *   clearing a stored override);
 * - AES-256-GCM sealing of the OIDC client secret with `INSTANCE_SECRET_KEY`
 *   (round-trip, fresh IV, tamper/wrong-key rejection, 503 without a key) and
 *   the rule that the secret is never returned by the API or written to the
 *   database/audit log in plaintext;
 * - payload validation (URLs, roles, day counts, image references).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts); the routes
 * are wired directly (like members.test.ts) so the suite is independent of the
 * HTTP integration in app.ts.
 */
import { randomBytes } from 'node:crypto'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { migrate } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { OPENCHAMBER_IMAGE } from '../src/openchamber-provisioner.js'
import { OPEN_TERMINAL_IMAGE } from '../src/open-terminal-provisioner.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { ADMIN_SETTINGS_PATH, registerSettingsRoutes } from '../src/routes/settings.js'
import {
  INSTANCE_SECRET_KEY_ENV,
  MAX_AUDIT_RETENTION_DAYS,
  decryptInstanceSecret,
  encryptInstanceSecret,
  ensureFirstInstanceAdmin,
  listInstanceAdminIds,
  resolveEffectiveAuditRetentionDays,
  resolveInstanceSecretKey,
  resolveOpenChamberImageSettings,
  SETTING_KEYS,
  type InstanceSettingsView,
} from '../src/settings.js'
import { loadOidcConfig } from '../src/oidc.js'
import { createTestDb } from './helpers/db.js'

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

interface SettingsBody {
  settings: InstanceSettingsView
}

interface ErrorBody {
  error?: string
}

interface ApiResult<T> {
  status: number
  body: T
  /** Raw response text, for "the secret is never returned" assertions. */
  raw: string
}

/** Env vars the settings/OIDC code reads; reset between tests. */
const SETTINGS_ENV_NAMES = [
  INSTANCE_SECRET_KEY_ENV,
  'ALLOW_REGISTRATION',
  'AUDIT_RETENTION_DAYS',
  'OPENCHAMBER_IMAGE',
  'OPEN_TERMINAL_IMAGE',
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_REDIRECT_URI',
  'OIDC_SCOPES',
  'OIDC_DEFAULT_ORG_SLUG',
  'OIDC_AUTO_PROVISION',
  'OIDC_ROLE',
  'PUBLIC_URL',
  'PORT',
] as const

/** Valid 32-byte key in hex form (what an operator would generate). */
const SECRET_KEY_HEX = randomBytes(32).toString('hex')

/** A recognizable client-secret plaintext; must never appear in API/DB rows. */
const CLIENT_SECRET = 's3cr3t-client-value-do-not-leak'

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerSettingsRoutes(app, db)
  await app.ready()
  return app
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

function clearSettingsEnv(): void {
  for (const name of SETTINGS_ENV_NAMES) delete process.env[name]
}

async function registerUser(
  app: FastifyInstance,
  email: string,
  name: string,
): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password1234', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email: body.user.email, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function getSettings(app: FastifyInstance, user?: TestUser): Promise<ApiResult<SettingsBody & ErrorBody>> {
  const res = await app.inject({
    method: 'GET',
    url: ADMIN_SETTINGS_PATH,
    headers: user ? { cookie: user.cookie } : undefined,
  })
  return { status: res.statusCode, body: res.json() as SettingsBody & ErrorBody, raw: res.body }
}

async function putSettings(
  app: FastifyInstance,
  user: TestUser,
  payload: unknown,
): Promise<ApiResult<SettingsBody & ErrorBody>> {
  const res = await app.inject({
    method: 'PUT',
    url: ADMIN_SETTINGS_PATH,
    headers: { cookie: user.cookie, 'content-type': 'application/json' },
    payload: payload === undefined ? undefined : JSON.stringify(payload),
  })
  return { status: res.statusCode, body: res.json() as SettingsBody & ErrorBody, raw: res.body }
}

/** Insert a bare `users` row (no org/membership) for migration tests. */
async function insertUser(
  db: Db,
  id: string,
  email: string,
  createdAt: string,
): Promise<void> {
  await db.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)', [
    id,
    email,
    email.split('@')[0] ?? 'user',
    'oidc$sso-only',
    createdAt,
  ])
}

async function settingRows(db: Db): Promise<{ key: string; value_json: string }[]> {
  return db.all<{ key: string; value_json: string }>(
    'SELECT key, value_json FROM instance_settings ORDER BY key ASC',
  )
}

/** Write one instance setting row directly (simulates a hand-edited value). */
async function seedSetting(db: Db, key: string, value: unknown): Promise<void> {
  await db.run(
    `INSERT INTO instance_settings (key, value_json, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
    [key, JSON.stringify(value), '2024-01-01T00:00:00.000Z'],
  )
}

async function auditRows(db: Db): Promise<{ action: string; metadata_json: string | null }[]> {
  return db.all<{ action: string; metadata_json: string | null }>(
    'SELECT action, metadata_json FROM audit_events ORDER BY created_at ASC',
  )
}

describe('instance settings', () => {
  let app: FastifyInstance
  let db: Db
  let savedEnv: Map<string, string | undefined>

  beforeAll(() => {
    savedEnv = new Map(SETTINGS_ENV_NAMES.map((name) => [name, process.env[name]]))
  })

  afterAll(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  beforeEach(async () => {
    clearSettingsEnv()
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    clearSettingsEnv()
  })

  /* ----------------------------------------------------------------------- */
  /* Instance admin seat + RBAC                                              */
  /* ----------------------------------------------------------------------- */

  it('promotes the first registered user to instance admin and refuses everyone else', async () => {
    const anonymous = await getSettings(app)
    expect(anonymous.status).toBe(401)

    const first = await registerUser(app, 'first@example.com', 'First User')
    const admin = await getSettings(app, first)
    expect(admin.status).toBe(200)
    expect(admin.body.settings.oidc.clientSecretSet).toBe(false)
    expect(await listInstanceAdminIds(db)).toEqual([first.id])

    // This RBAC test intentionally opts into a second account; the separate
    // registration-policy tests cover the secure default.
    process.env.ALLOW_REGISTRATION = 'true'
    const second = await registerUser(app, 'second@example.com', 'Second User')
    const forbidden = await getSettings(app, second)
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error).toContain('instance admin')

    const forbiddenPut = await putSettings(app, second, { auditRetentionDays: 5 })
    expect(forbiddenPut.status).toBe(403)
    expect(await settingRows(db)).toEqual([])
  })

  it('promotes the earliest existing user on migrate() and never adds a second admin', async () => {
    // Simulate a deployment that predates the instance-admins table: users
    // exist, no seat has been claimed.
    await insertUser(db, 'user-late', 'late@example.com', '2024-02-02T00:00:00.000Z')
    await insertUser(db, 'user-early', 'early@example.com', '2024-01-01T00:00:00.000Z')

    await migrate(db)
    expect(await listInstanceAdminIds(db)).toEqual(['user-early'])

    // Idempotent on every later boot, and a later (even older-dated) user does
    // not displace or duplicate the seat.
    await insertUser(db, 'user-oldest', 'oldest@example.com', '2023-12-31T00:00:00.000Z')
    await migrate(db)
    expect(await listInstanceAdminIds(db)).toEqual(['user-early'])

    expect(await ensureFirstInstanceAdmin(db, 'user-late')).toBe(false)
    expect(await listInstanceAdminIds(db)).toEqual(['user-early'])
  })

  it('allows exactly one winner when first-admin claims race', async () => {
    await insertUser(db, 'race-a', 'race-a@example.com', '2024-01-01T00:00:00.000Z')
    await insertUser(db, 'race-b', 'race-b@example.com', '2024-01-01T00:00:01.000Z')

    const claims = await Promise.all([
      ensureFirstInstanceAdmin(db, 'race-a'),
      ensureFirstInstanceAdmin(db, 'race-b'),
    ])
    expect(claims.filter(Boolean)).toHaveLength(1)
    const admins = await listInstanceAdminIds(db)
    expect(admins).toHaveLength(1)
    expect(['race-a', 'race-b']).toContain(admins[0])
    expect(await ensureFirstInstanceAdmin(db, admins[0] as string)).toBe(false)
  })

  /* ----------------------------------------------------------------------- */
  /* GET: env-backed defaults                                               */
  /* ----------------------------------------------------------------------- */

  it('returns env-backed defaults when no settings row exists', async () => {
    process.env.AUDIT_RETENTION_DAYS = '14'
    process.env.OIDC_ISSUER = 'https://idp.example.com/realms/acme'
    process.env.OIDC_CLIENT_ID = 'overseeker'
    process.env.OIDC_CLIENT_SECRET = 'env-only-secret'
    process.env.OIDC_SCOPES = 'openid email'
    process.env.OIDC_DEFAULT_ORG_SLUG = 'acme'
    process.env.OIDC_AUTO_PROVISION = 'false'
    process.env.OIDC_ROLE = 'admin'
    process.env.PUBLIC_URL = 'https://overseeker.example.com'

    const admin = await registerUser(app, 'env-admin@example.com', 'Env Admin')
    const res = await getSettings(app, admin)
    expect(res.status).toBe(200)
    expect(res.body.settings).toEqual({
      oidc: {
        issuer: 'https://idp.example.com/realms/acme',
        clientId: 'overseeker',
        clientSecretSet: true,
        redirectUri: 'https://overseeker.example.com/api/auth/oidc/callback',
        scopes: 'openid email',
        defaultOrgSlug: 'acme',
        autoProvision: false,
        role: 'admin',
      },
      ssoEnabled: true,
      email: {
        preset: 'custom',
        host: '',
        port: 587,
        username: '',
        passwordSet: false,
        tls: 'starttls',
        from: '',
        source: 'none',
        configured: false,
      },
      auditRetentionDays: 14,
      openchamberImage: OPENCHAMBER_IMAGE,
      openTerminalImage: OPEN_TERMINAL_IMAGE,
      updatedAt: null,
    })
    // Env-derived settings are not copied into the database.
    expect(await settingRows(db)).toEqual([])
  })

  it('falls back to built-in defaults when the environment is empty', async () => {
    const admin = await registerUser(app, 'defaults@example.com', 'Defaults User')
    const res = await getSettings(app, admin)
    expect(res.status).toBe(200)
    expect(res.body.settings.oidc).toEqual({
      issuer: '',
      clientId: '',
      clientSecretSet: false,
      redirectUri: 'http://127.0.0.1:8787/api/auth/oidc/callback',
      scopes: 'openid email profile',
      defaultOrgSlug: null,
      autoProvision: true,
      role: 'member',
    })
    expect(res.body.settings.ssoEnabled).toBe(false)
    expect(res.body.settings.auditRetentionDays).toBe(0)
    expect(res.body.settings.openchamberImage).toBe(OPENCHAMBER_IMAGE)
    expect(res.body.settings.openTerminalImage).toBe(OPEN_TERMINAL_IMAGE)
    expect(res.body.settings.updatedAt).toBeNull()
  })

  it('wires the stored audit-retention override into the effective retention window', async () => {
    process.env.AUDIT_RETENTION_DAYS = '7'
    const admin = await registerUser(app, 'retention@example.com', 'Retention User')

    // No stored value: the env fallback applies.
    expect(await resolveEffectiveAuditRetentionDays(db)).toBe(7)

    // A saved value wins over the env...
    const saved = await putSettings(app, admin, { auditRetentionDays: 30 })
    expect(saved.status).toBe(200)
    expect(saved.body.settings.auditRetentionDays).toBe(30)
    expect(await resolveEffectiveAuditRetentionDays(db)).toBe(30)

    // ...and 0 (keep everything) is a meaningful override, not "unset".
    await seedSetting(db, SETTING_KEYS.auditRetentionDays, 0)
    expect(await resolveEffectiveAuditRetentionDays(db)).toBe(0)

    // Out-of-range / non-integer stored values are ignored (env fallback), so a
    // hand-edited row can never prune the whole log or run unbounded.
    for (const bad of [MAX_AUDIT_RETENTION_DAYS + 1, -1, 1.5, 'many', null]) {
      await seedSetting(db, SETTING_KEYS.auditRetentionDays, bad)
      expect(await resolveEffectiveAuditRetentionDays(db), JSON.stringify(bad)).toBe(7)
    }

    // The upper bound itself is valid.
    await seedSetting(db, SETTING_KEYS.auditRetentionDays, MAX_AUDIT_RETENTION_DAYS)
    expect(await resolveEffectiveAuditRetentionDays(db)).toBe(MAX_AUDIT_RETENTION_DAYS)

    // Clearing the saved override falls back to the env again.
    expect((await putSettings(app, admin, { auditRetentionDays: null })).status).toBe(200)
    expect(await resolveEffectiveAuditRetentionDays(db)).toBe(7)

    // An env-less deployment keeps everything (0) when nothing is stored.
    delete process.env.AUDIT_RETENTION_DAYS
    expect(await resolveEffectiveAuditRetentionDays(db)).toBe(0)
  })

  it('resolves the provisioning image from settings, then env, then the built-in default', async () => {
    const admin = await registerUser(app, 'image@example.com', 'Image User')

    expect(await resolveOpenChamberImageSettings(db)).toEqual({
      image: OPENCHAMBER_IMAGE,
      source: 'default',
    })

    process.env.OPENCHAMBER_IMAGE = 'ghcr.io/acme/env-chamber:1'
    expect(await resolveOpenChamberImageSettings(db)).toEqual({
      image: 'ghcr.io/acme/env-chamber:1',
      source: 'env',
    })

    // A saved Settings → Instance image wins over the env (requires fresh re-auth).
    const saved = await putSettings(app, admin, {
      openchamberImage: 'ghcr.io/acme/oc:2.0.0',
      password: 'password1234',
    })
    expect(saved.status).toBe(200)
    expect(await resolveOpenChamberImageSettings(db)).toEqual({
      image: 'ghcr.io/acme/oc:2.0.0',
      source: 'settings',
    })

    // A hand-edited/blank stored value is ignored: the env value applies again.
    await seedSetting(db, SETTING_KEYS.openchamberImage, 'not a valid image!')
    expect(await resolveOpenChamberImageSettings(db)).toEqual({
      image: 'ghcr.io/acme/env-chamber:1',
      source: 'env',
    })

    // With neither a stored nor an env value, the built-in default applies.
    delete process.env.OPENCHAMBER_IMAGE
    await db.run('DELETE FROM instance_settings WHERE key = $1', [SETTING_KEYS.openchamberImage])
    expect(await resolveOpenChamberImageSettings(db)).toEqual({
      image: OPENCHAMBER_IMAGE,
      source: 'default',
    })
  })

  /* ----------------------------------------------------------------------- */
  /* PUT: partial updates + clearing                                        */
  /* ----------------------------------------------------------------------- */

  it('persists a partial update and clears stored values back to the env fallback', async () => {
    process.env.AUDIT_RETENTION_DAYS = '7'
    const admin = await registerUser(app, 'writer@example.com', 'Writer')

    const first = await putSettings(app, admin, {
      auditRetentionDays: 30,
      openchamberImage: 'ghcr.io/acme/openchamber:1.2.3',
      password: 'password1234',
    })
    expect(first.status).toBe(200)
    expect(first.body.settings.auditRetentionDays).toBe(30)
    expect(first.body.settings.openchamberImage).toBe('ghcr.io/acme/openchamber:1.2.3')
    expect(first.body.settings.updatedAt).toEqual(expect.any(String))
    expect(Number.isNaN(Date.parse(first.body.settings.updatedAt as string))).toBe(false)
    expect(await settingRows(db)).toEqual([
      { key: SETTING_KEYS.auditRetentionDays, value_json: '30' },
      { key: SETTING_KEYS.openchamberImage, value_json: '"ghcr.io/acme/openchamber:1.2.3"' },
    ])

    // A later partial PUT only touches the fields it carries.
    const second = await putSettings(app, admin, {
      oidc: { issuer: 'https://idp.example.com', clientId: 'overseeker' },
      password: 'password1234',
    })
    expect(second.status).toBe(200)
    expect(second.body.settings.auditRetentionDays).toBe(30)
    expect(second.body.settings.openchamberImage).toBe('ghcr.io/acme/openchamber:1.2.3')
    expect(second.body.settings.oidc.issuer).toBe('https://idp.example.com')
    expect(second.body.settings.oidc.role).toBe('member')

    // null clears a stored value: the env/default applies again.
    const cleared = await putSettings(app, admin, {
      auditRetentionDays: null,
      openchamberImage: null,
      password: 'password1234',
    })
    expect(cleared.status).toBe(200)
    expect(cleared.body.settings.auditRetentionDays).toBe(7)
    expect(cleared.body.settings.openchamberImage).toBe(OPENCHAMBER_IMAGE)
    const keys = (await settingRows(db)).map((row) => row.key)
    expect(keys).toEqual([SETTING_KEYS.oidc])

    // Clearing the last OIDC field deletes the row too.
    const clearOidc = await putSettings(app, admin, {
      oidc: { issuer: null, clientId: null },
      password: 'password1234',
    })
    expect(clearOidc.status).toBe(200)
    expect(clearOidc.body.settings.oidc.issuer).toBe('')
    expect(await settingRows(db)).toEqual([])
  })

  it('validates the settings payload and writes nothing on rejection', async () => {
    const admin = await registerUser(app, 'validator@example.com', 'Validator')
    const invalid: [unknown, string][] = [
      [{ oidc: 'not-an-object' }, 'oidc must be an object'],
      [{ oidc: { issuer: 'not-a-url' } }, 'issuer'],
      [{ oidc: { issuer: 'ftp://idp.example.com' } }, 'http(s)'],
      [{ oidc: { redirectUri: 'relative/path' } }, 'redirectUri'],
      [{ oidc: { role: 'superuser' } }, 'role'],
      [{ oidc: { clientSecret: 42 } }, 'clientSecret'],
      [{ oidc: { autoProvision: 'yes' } }, 'boolean'],
      [{ oidc: { scopes: 'openid email!!' } }, 'scope tokens'],
      [{ oidc: { defaultOrgSlug: 'Not A Slug' } }, 'slug'],
      [{ auditRetentionDays: -1 }, 'between 0 and'],
      [{ auditRetentionDays: 1.5 }, 'integer'],
      [{ auditRetentionDays: 'many' }, 'integer'],
      [{ openchamberImage: 'bad image!' }, 'container image'],
      [{ openchamberImage: 42 }, 'must be a string'],
      ['"a string body"', 'JSON object'],
    ]
    for (const [payload, message] of invalid) {
      const body =
        payload !== null &&
        typeof payload === 'object' &&
        !Array.isArray(payload) &&
        ('oidc' in payload || 'openchamberImage' in payload || 'openTerminalImage' in payload)
          ? { ...(payload as Record<string, unknown>), password: 'password1234' }
          : payload
      const res = await putSettings(app, admin, body)
      expect(res.status, JSON.stringify(payload)).toBe(400)
      expect(res.body.error, JSON.stringify(payload)).toContain(message)
    }
    expect(await settingRows(db)).toEqual([])
  })

  /* ----------------------------------------------------------------------- */
  /* OIDC client secret: encryption, redaction, 503                         */
  /* ----------------------------------------------------------------------- */

  it('seals the OIDC client secret and never returns, stores or audits it in plaintext', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser(app, 'secret-admin@example.com', 'Secret Admin')

    const saved = await putSettings(app, admin, {
      oidc: {
        issuer: 'https://idp.example.com',
        clientId: 'overseeker',
        redirectUri: 'https://overseeker.example.com/api/auth/oidc/callback',
        scopes: 'openid email profile',
        defaultOrgSlug: 'acme',
        autoProvision: false,
        role: 'admin',
        clientSecret: CLIENT_SECRET,
      },
      password: 'password1234',
    })
    expect(saved.status).toBe(200)
    expect(saved.raw).not.toContain(CLIENT_SECRET)
    expect(saved.body.settings.oidc).toMatchObject({
      issuer: 'https://idp.example.com',
      clientId: 'overseeker',
      clientSecretSet: true,
      scopes: 'openid email profile',
      defaultOrgSlug: 'acme',
      autoProvision: false,
      role: 'admin',
    })
    expect(saved.body.settings.ssoEnabled).toBe(true)
    expect(saved.body.settings.updatedAt).toEqual(expect.any(String))

    // GET never returns the secret either.
    const fetched = await getSettings(app, admin)
    expect(fetched.status).toBe(200)
    expect(fetched.raw).not.toContain(CLIENT_SECRET)
    expect(fetched.body.settings.oidc.clientSecretSet).toBe(true)

    // The database only holds the AES-256-GCM ciphertext.
    const rows = await settingRows(db)
    expect(JSON.stringify(rows)).not.toContain(CLIENT_SECRET)
    const ciphertext = rows.find((row) => row.key === SETTING_KEYS.oidcClientSecret)?.value_json
    expect(ciphertext).toBeDefined()
    const sealed = JSON.parse(ciphertext as string) as string
    expect(sealed.startsWith('v1.')).toBe(true)
    const key = resolveInstanceSecretKey()
    expect(key).not.toBeNull()
    expect(decryptInstanceSecret(sealed, key as Buffer)).toBe(CLIENT_SECRET)
    // Fresh IV per write: sealing the same plaintext twice differs.
    expect(encryptInstanceSecret(CLIENT_SECRET, key as Buffer)).not.toBe(
      encryptInstanceSecret(CLIENT_SECRET, key as Buffer),
    )

    // The effective OIDC config decrypts the stored secret.
    const config = await loadOidcConfig(db)
    expect(config?.clientSecret).toBe(CLIENT_SECRET)
    expect(config).toMatchObject({
      issuer: 'https://idp.example.com',
      clientId: 'overseeker',
      scopes: 'openid email profile',
      defaultOrgSlug: 'acme',
      autoProvision: false,
      role: 'admin',
    })

    // The audit row names the changed fields but contains no secret value.
    const audits = await auditRows(db)
    const update = audits.find((row) => row.action === AUDIT_ACTIONS.settingsUpdate)
    expect(update).toBeDefined()
    expect(JSON.stringify(audits)).not.toContain(CLIENT_SECRET)
    expect(JSON.parse(update?.metadata_json ?? '{}')).toMatchObject({
      changed: expect.arrayContaining([
        'oidc.issuer',
        'oidc.clientId',
        'oidc.clientSecret',
        'oidc.redirectUri',
        'oidc.scopes',
        'oidc.defaultOrgSlug',
        'oidc.autoProvision',
        'oidc.role',
      ]),
      oidcEnabled: true,
      oidcClientSecretSet: true,
    })
  })

  it('keeps a stored client secret on an omitted/empty value and clears it on null', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    process.env.OIDC_ISSUER = 'https://idp.example.com'
    process.env.OIDC_CLIENT_ID = 'overseeker'
    process.env.OIDC_CLIENT_SECRET = 'env-fallback-secret'
    const admin = await registerUser(app, 'clear-secret@example.com', 'Clear Secret')

    const saved = await putSettings(app, admin, {
      oidc: { clientSecret: CLIENT_SECRET },
      password: 'password1234',
    })
    expect(saved.status).toBe(200)
    expect(saved.body.settings.oidc.clientSecretSet).toBe(true)
    expect((await loadOidcConfig(db))?.clientSecret).toBe(CLIENT_SECRET)

    // An untouched secret field reaches the server as omitted/empty: it keeps
    // the stored ciphertext instead of clearing it.
    const kept = await putSettings(app, admin, {
      oidc: { clientSecret: '' },
      password: 'password1234',
    })
    expect(kept.status).toBe(200)
    expect(kept.body.settings.oidc.clientSecretSet).toBe(true)
    expect((await loadOidcConfig(db))?.clientSecret).toBe(CLIENT_SECRET)
    const keptSecretRow = (await settingRows(db)).find((row) => row.key === SETTING_KEYS.oidcClientSecret)
    expect(keptSecretRow).toBeDefined()

    // An explicit null deletes the stored secret; the env fallback applies.
    const cleared = await putSettings(app, admin, {
      oidc: { clientSecret: null },
      password: 'password1234',
    })
    expect(cleared.status).toBe(200)
    expect(cleared.body.settings.oidc.clientSecretSet).toBe(true) // env fallback
    expect((await settingRows(db)).some((row) => row.key === SETTING_KEYS.oidcClientSecret)).toBe(false)
    expect((await loadOidcConfig(db))?.clientSecret).toBe('env-fallback-secret')

    delete process.env.OIDC_CLIENT_SECRET
    const clearedNoEnv = await getSettings(app, admin)
    expect(clearedNoEnv.body.settings.oidc.clientSecretSet).toBe(false)
    expect(clearedNoEnv.body.settings.ssoEnabled).toBe(true)
  })

  it('rejects secret persistence with 503 when INSTANCE_SECRET_KEY is missing or invalid', async () => {
    const admin = await registerUser(app, 'no-key@example.com', 'No Key')
    const before = await getSettings(app, admin)

    const rejected = await putSettings(app, admin, {
      oidc: { issuer: 'https://idp.example.com', clientId: 'overseeker', clientSecret: CLIENT_SECRET },
      password: 'password1234',
    })
    expect(rejected.status).toBe(503)
    expect(rejected.body.error).toContain(INSTANCE_SECRET_KEY_ENV)
    expect(rejected.raw).not.toContain(CLIENT_SECRET)
    // Nothing from that payload was written (not even the issuer/client id).
    expect(await settingRows(db)).toEqual([])
    expect((await getSettings(app, admin)).body.settings).toEqual(before.body.settings)

    // Invalid keys are treated as absent.
    for (const badKey of ['', 'too-short', randomBytes(16).toString('hex'), 'z'.repeat(64)]) {
      process.env[INSTANCE_SECRET_KEY_ENV] = badKey
      const res = await putSettings(app, admin, {
        oidc: { clientSecret: CLIENT_SECRET },
        password: 'password1234',
      })
      expect(res.status, badKey).toBe(503)
    }
    expect(await settingRows(db)).toEqual([])
  })

  it('parses INSTANCE_SECRET_KEY as hex or base64 and rejects other values', () => {
    const keyBytes = randomBytes(32)
    expect(resolveInstanceSecretKey({ [INSTANCE_SECRET_KEY_ENV]: keyBytes.toString('hex') })).toEqual(keyBytes)
    expect(resolveInstanceSecretKey({ [INSTANCE_SECRET_KEY_ENV]: keyBytes.toString('base64') })).toEqual(keyBytes)
    expect(resolveInstanceSecretKey({ [INSTANCE_SECRET_KEY_ENV]: keyBytes.toString('base64url') })).toEqual(
      keyBytes,
    )
    expect(resolveInstanceSecretKey({ [INSTANCE_SECRET_KEY_ENV]: '' })).toBeNull()
    expect(resolveInstanceSecretKey({ [INSTANCE_SECRET_KEY_ENV]: 'abc' })).toBeNull()
    expect(resolveInstanceSecretKey({ [INSTANCE_SECRET_KEY_ENV]: randomBytes(16).toString('hex') })).toBeNull()
    expect(resolveInstanceSecretKey({ [INSTANCE_SECRET_KEY_ENV]: 'z'.repeat(64) })).toBeNull()
  })

  it('rejects a wrong key, a tampered ciphertext and an unknown format', () => {
    const key = randomBytes(32)
    const sealed = encryptInstanceSecret(CLIENT_SECRET, key)
    expect(decryptInstanceSecret(sealed, key)).toBe(CLIENT_SECRET)
    expect(() => decryptInstanceSecret(sealed, randomBytes(32))).toThrow()
    const parts = sealed.split('.')
    const tampered = [parts[0], parts[1], parts[2], `${parts[3]}x`].join('.')
    expect(() => decryptInstanceSecret(tampered, key)).toThrow()
    expect(() => decryptInstanceSecret('v1.bad', key)).toThrow()
    expect(() => decryptInstanceSecret('v2.a.b.c', key)).toThrow()
    expect(() => decryptInstanceSecret(sealed, randomBytes(31))).toThrow()
  })

  it('requires fresh re-authentication for oidc and container image settings, keeping auditRetentionDays session-only', async () => {
    const admin = await registerUser(app, 'reauth-settings@example.com', 'Reauth Admin')

    // Session-only fails with 401 for oidc, openchamberImage, and openTerminalImage.
    expect((await putSettings(app, admin, { oidc: { issuer: 'https://idp.example.com' } })).status).toBe(401)
    expect((await putSettings(app, admin, { openchamberImage: 'ghcr.io/acme/oc:1.0.0' })).status).toBe(401)
    expect((await putSettings(app, admin, { openTerminalImage: 'ghcr.io/acme/ot:1.0.0' })).status).toBe(401)
    expect(await settingRows(db)).toEqual([])

    // Non-sensitive auditRetentionDays remains session-only.
    expect((await putSettings(app, admin, { auditRetentionDays: 21 })).status).toBe(200)

    // With fresh password, sensitive updates succeed.
    expect(
      (
        await putSettings(app, admin, {
          openTerminalImage: 'ghcr.io/acme/ot:1.0.0',
          password: 'password1234',
        })
      ).status,
    ).toBe(200)
  })
})
