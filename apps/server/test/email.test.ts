/**
 * Configurable email provider tests.
 *
 * Covers the Settings → Instance → Email surface (see docs/email.md):
 * - SMTP config resolution precedence (saved UI config > `SMTP_URL`/`SMTP_FROM`
 *   env > no provider), including `SMTP_URL` parsing and the preset fill-in;
 * - the `GET`/`PUT /api/admin/settings` email contract: AES-256-GCM sealing
 *   of the password with `INSTANCE_SECRET_KEY` (round-trip, 503 without a
 *   key, rotated-key fallback), the password never being returned or stored
 *   in plaintext, payload validation, and clearing the provider;
 * - `POST /api/admin/settings/email/test`: instance-admin-only, 409 with no
 *   provider, 502 when the server is unreachable, and a real send against
 *   the test-only mock SMTP capture server (helpers/mock-smtp.ts);
 * - invite delivery through a configured provider (`emailSent: true`), with
 *   the copy/share link still returned as a fallback.
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth + settings + member routes directly, so the suite does not depend
 * on the HTTP integration in app.ts. No real mailbox or real credential is
 * ever involved: every send goes to the local mock server.
 */
import { randomBytes } from 'node:crypto'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import {
  INSTANCE_SECRET_KEY_ENV,
  SETTING_KEYS,
  decryptInstanceSecret,
  parseSmtpUrl,
  resolveEmailConfig,
  resolveEmailConfigFromEnv,
} from '../src/settings.js'
import { createTestDb } from './helpers/db.js'
import { startMockSmtpServer, type MockSmtpServer } from './helpers/mock-smtp.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerMemberRoutes } from '../src/routes/members.js'
import {
  ADMIN_EMAIL_TEST_PATH,
  ADMIN_SETTINGS_PATH,
  registerSettingsRoutes,
} from '../src/routes/settings.js'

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

interface EmailSettingsBody {
  preset: string
  host: string
  port: number
  username: string
  passwordSet: boolean
  tls: string
  from: string
  source: string
  configured: boolean
}

interface SettingsBody {
  settings: {
    email: EmailSettingsBody
    [key: string]: unknown
  }
}

interface ErrorBody {
  error?: string
}

interface TestEmailBody {
  ok?: boolean
  source?: string
  error?: string
}

interface InviteCreateBody {
  invite?: { id: string; email: string }
  inviteUrl?: string
  emailSent?: boolean
  mailerConfigured?: boolean
  error?: string
}

interface AuditRow {
  action: string
  metadata_json: string | null
}

interface SettingRow {
  key: string
  value_json: string
}

interface ApiResult<T> {
  status: number
  body: T
  /** Raw response text, for "the secret is never returned" assertions. */
  raw: string
}

/** Env vars the email code reads; saved and restored around every test. */
const EMAIL_ENV_NAMES = [INSTANCE_SECRET_KEY_ENV, 'SMTP_URL', 'SMTP_FROM', 'PUBLIC_URL'] as const

/** Valid 32-byte key in hex form (what an operator would generate). */
const SECRET_KEY_HEX = randomBytes(32).toString('hex')

/** A recognizable SMTP password; must never appear in API/DB/audit rows. */
const SMTP_PASSWORD = 'smtp-pass-do-not-leak'

let db: Db
let app: FastifyInstance
let mockSmtp: MockSmtpServer
let savedEnv: Record<string, string | undefined>

async function buildApp(): Promise<FastifyInstance> {
  const next = Fastify()
  await next.register(cookie)
  registerAuthRoutes(next, db)
  registerSettingsRoutes(next, db)
  registerMemberRoutes(next, db)
  await next.ready()
  return next
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password1234', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email: body.user.email, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function getSettings(user?: TestUser): Promise<ApiResult<SettingsBody & ErrorBody>> {
  const res = await app.inject({
    method: 'GET',
    url: ADMIN_SETTINGS_PATH,
    headers: user ? { cookie: user.cookie } : undefined,
  })
  return { status: res.statusCode, body: res.json() as SettingsBody & ErrorBody, raw: res.body }
}

async function putSettings(
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<ApiResult<SettingsBody & ErrorBody>> {
  const res = await app.inject({
    method: 'PUT',
    url: ADMIN_SETTINGS_PATH,
    headers: { cookie: user.cookie },
    // Changing the email provider needs fresh re-authentication; the
    // refusal itself is covered in auth-harden-p1.test.ts.
    payload: 'email' in payload && !('password' in payload) ? { ...payload, password: 'password1234' } : payload,
  })
  return { status: res.statusCode, body: res.json() as SettingsBody & ErrorBody, raw: res.body }
}

async function postTestEmail(
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<ApiResult<TestEmailBody>> {
  const res = await app.inject({
    method: 'POST',
    url: ADMIN_EMAIL_TEST_PATH,
    headers: { cookie: user.cookie },
    payload,
  })
  return { status: res.statusCode, body: res.json() as TestEmailBody, raw: res.body }
}

/** SMTP_URL for the mock server (plain, no TLS, no auth required). */
function mockSmtpUrl(): string {
  return `smtp://127.0.0.1:${mockSmtp.port}`
}

/** A saved-UI provider pointed at the mock server. */
function mockEmailPatch(): Record<string, unknown> {
  return {
    preset: 'custom',
    host: '127.0.0.1',
    port: mockSmtp.port,
    username: 'hub@example.com',
    password: SMTP_PASSWORD,
    tls: 'none',
    from: 'hub@example.com',
  }
}

beforeEach(async () => {
  savedEnv = {}
  for (const name of EMAIL_ENV_NAMES) savedEnv[name] = process.env[name]
  db = await createTestDb()
  app = await buildApp()
  mockSmtp = await startMockSmtpServer()
  resetRateLimits()
})

afterEach(async () => {
  await mockSmtp.close()
  await app.close()
  for (const name of EMAIL_ENV_NAMES) {
    const value = savedEnv[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('parseSmtpUrl', () => {
  it('parses smtp:// (STARTTLS, default 587) and smtps:// (implicit, default 465)', () => {
    expect(parseSmtpUrl('smtp://user:pass@smtp.example.com')).toEqual({
      host: 'smtp.example.com',
      port: 587,
      username: 'user',
      password: 'pass',
      tls: 'starttls',
    })
    expect(parseSmtpUrl('smtps://user:pass@smtp.example.com')).toEqual({
      host: 'smtp.example.com',
      port: 465,
      username: 'user',
      password: 'pass',
      tls: 'implicit',
    })
  })

  it('keeps an explicit port and percent-decodes the userinfo', () => {
    expect(parseSmtpUrl('smtp://user:p%40ss%3Aword@smtp.example.com:2525')).toEqual({
      host: 'smtp.example.com',
      port: 2525,
      username: 'user',
      password: 'p@ss:word',
      tls: 'starttls',
    })
  })

  it('accepts a URL without credentials and rejects bad schemes/hosts/ports', () => {
    expect(parseSmtpUrl('smtp://smtp.example.com:587')).toEqual({
      host: 'smtp.example.com',
      port: 587,
      username: null,
      password: null,
      tls: 'starttls',
    })
    expect(parseSmtpUrl('https://smtp.example.com')).toBeNull()
    expect(parseSmtpUrl('smtp://')).toBeNull()
    expect(parseSmtpUrl('smtp://smtp.example.com:99999')).toBeNull()
    expect(parseSmtpUrl('not a url')).toBeNull()
  })
})

describe('email provider config (settings)', () => {
  it('GET returns the email provider unconfigured by default', async () => {
    const admin = await registerUser('admin@example.com', 'Admin')
    const { status, body } = await getSettings(admin)
    expect(status).toBe(200)
    expect(body.settings.email).toEqual({
      preset: 'custom',
      host: '',
      port: 587,
      username: '',
      passwordSet: false,
      tls: 'starttls',
      from: '',
      source: 'none',
      configured: false,
    })
  })

  it('PUT saves an SMTP provider; the password is sealed and never returned', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser('admin@example.com', 'Admin')

    const { status, body, raw } = await putSettings(admin, { email: mockEmailPatch() })
    expect(status).toBe(200)
    expect(body.settings.email.configured).toBe(true)
    expect(body.settings.email.source).toBe('settings')
    expect(body.settings.email.host).toBe('127.0.0.1')
    expect(body.settings.email.port).toBe(mockSmtp.port)
    expect(body.settings.email.passwordSet).toBe(true)
    expect(raw).not.toContain(SMTP_PASSWORD)

    // The `email` row carries no password field at all; the password lives
    // only as a `v1.…` ciphertext in its own row.
    const rows = await db.all<SettingRow>(
      'SELECT key, value_json FROM instance_settings WHERE key LIKE $1 ORDER BY key ASC',
      ['email%'],
    )
    expect(rows.map((row) => row.key)).toEqual([SETTING_KEYS.email, SETTING_KEYS.emailPassword])
    const stored = JSON.parse(rows[0]?.value_json ?? '{}') as Record<string, unknown>
    expect(JSON.stringify(stored)).not.toContain(SMTP_PASSWORD)
    expect(stored.host).toBe('127.0.0.1')
    const ciphertext = JSON.parse(rows[1]?.value_json ?? '""') as string
    expect(ciphertext.startsWith('v1.')).toBe(true)
    expect(ciphertext).not.toContain(SMTP_PASSWORD)
    const key = Buffer.from(SECRET_KEY_HEX, 'hex')
    expect(decryptInstanceSecret(ciphertext, key)).toBe(SMTP_PASSWORD)
  })

  it('PUT with a password but no INSTANCE_SECRET_KEY is 503 and writes nothing', async () => {
    delete process.env[INSTANCE_SECRET_KEY_ENV]
    const admin = await registerUser('admin@example.com', 'Admin')

    const { status, body } = await putSettings(admin, { email: mockEmailPatch() })
    expect(status).toBe(503)
    expect(body.error ?? '').toContain('INSTANCE_SECRET_KEY')

    const { body: after } = await getSettings(admin)
    expect(after.settings.email.configured).toBe(false)
    const rows = await db.all<SettingRow>('SELECT key FROM instance_settings WHERE key LIKE $1', [
      'email%',
    ])
    expect(rows).toEqual([])
  })

  it('PUT validation rejects a bad host, port, TLS mode, from address and preset', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser('admin@example.com', 'Admin')
    const base = mockEmailPatch()

    for (const [label, patch] of [
      ['host', { ...base, host: 'not a host!' }],
      ['port', { ...base, port: 70000 }],
      ['port-type', { ...base, port: '587' }],
      ['tls', { ...base, tls: 'ssl' }],
      ['from', { ...base, from: 'not-an-email' }],
      ['preset', { ...base, preset: 'yahoo' }],
    ] as const) {
      const { status, body } = await putSettings(admin, { email: patch })
      expect(status, label).toBe(400)
      expect(body.error ?? '', label).toMatch(/email\./)
    }

    // A host without a sender (or vice versa) is a half-configured provider.
    const { status } = await putSettings(admin, { email: { host: '127.0.0.1' } })
    expect(status).toBe(400)
    const { status: fromOnly } = await putSettings(admin, {
      email: { from: 'hub@example.com' },
    })
    expect(fromOnly).toBe(400)
  })

  it('a password on its own (no stored provider) is a 400, not an orphaned row', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser('admin@example.com', 'Admin')

    const { status, body } = await putSettings(admin, { email: { password: SMTP_PASSWORD } })
    expect(status).toBe(400)
    expect(body.error ?? '').toMatch(/email\.host/)
    const rows = await db.all<SettingRow>('SELECT key FROM instance_settings WHERE key LIKE $1', [
      'email%',
    ])
    expect(rows).toEqual([])
  })

  it('a preset fills in host/port/TLS when they are not given', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser('admin@example.com', 'Admin')

    const { status, body } = await putSettings(admin, {
      email: { preset: 'gmail', from: 'hub@example.com' },
    })
    expect(status).toBe(200)
    expect(body.settings.email.preset).toBe('gmail')
    expect(body.settings.email.host).toBe('smtp.gmail.com')
    expect(body.settings.email.port).toBe(587)
    expect(body.settings.email.tls).toBe('starttls')
    expect(body.settings.email.configured).toBe(true)
  })

  it('PUT email:null clears the stored provider', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser('admin@example.com', 'Admin')
    await putSettings(admin, { email: mockEmailPatch() })

    const { status, body } = await putSettings(admin, { email: null })
    expect(status).toBe(200)
    expect(body.settings.email.configured).toBe(false)
    expect(body.settings.email.source).toBe('none')
    const rows = await db.all<SettingRow>('SELECT key FROM instance_settings WHERE key LIKE $1', [
      'email%',
    ])
    expect(rows).toEqual([])
  })

  it('a stored password survives a PUT that omits it, and null clears it', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser('admin@example.com', 'Admin')
    await putSettings(admin, { email: mockEmailPatch() })

    const kept = await putSettings(admin, { email: { from: 'other@example.com' } })
    expect(kept.status).toBe(200)
    expect(kept.body.settings.email.passwordSet).toBe(true)
    expect(kept.body.settings.email.from).toBe('other@example.com')

    const cleared = await putSettings(admin, { email: { password: null } })
    expect(cleared.status).toBe(200)
    expect(cleared.body.settings.email.passwordSet).toBe(false)
  })

  it('a rotated INSTANCE_SECRET_KEY makes the stored password unreadable (env fallback)', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser('admin@example.com', 'Admin')
    await putSettings(admin, { email: mockEmailPatch() })

    process.env[INSTANCE_SECRET_KEY_ENV] = randomBytes(32).toString('hex')
    const { body } = await getSettings(admin)
    expect(body.settings.email.configured).toBe(true)
    expect(body.settings.email.source).toBe('settings')
    expect(body.settings.email.passwordSet).toBe(false)
  })

  it('env SMTP_URL configures the provider; a saved provider wins over env', async () => {
    process.env.SMTP_URL = mockSmtpUrl()
    process.env.SMTP_FROM = 'env@example.com'
    const admin = await registerUser('admin@example.com', 'Admin')

    const { body } = await getSettings(admin)
    expect(body.settings.email.configured).toBe(true)
    expect(body.settings.email.source).toBe('env')
    expect(body.settings.email.host).toBe('127.0.0.1')
    expect(body.settings.email.from).toBe('env@example.com')

    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const saved = await putSettings(admin, { email: mockEmailPatch() })
    expect(saved.body.settings.email.source).toBe('settings')
    expect(saved.body.settings.email.from).toBe('hub@example.com')

    // Clearing the saved provider falls back to env again.
    const cleared = await putSettings(admin, { email: null })
    expect(cleared.body.settings.email.source).toBe('env')
  })

  it('env SMTP_URL without a sender address leaves email unconfigured', async () => {
    // No SMTP_FROM, and the username is not an email address.
    process.env.SMTP_URL = `smtp://apikey:${encodeURIComponent('secret')}@127.0.0.1:${mockSmtp.port}`
    const config = resolveEmailConfigFromEnv(process.env)
    expect(config).toBeNull()
  })

  it('an incomplete stored row falls back to env instead of breaking sends', async () => {
    process.env.SMTP_URL = mockSmtpUrl()
    process.env.SMTP_FROM = 'env@example.com'
    const admin = await registerUser('admin@example.com', 'Admin')
    // A hand-edited row with a host but no sender address.
    await db.run(
      `INSERT INTO instance_settings (key, value_json, updated_at)
       VALUES ($1, $2, $3)`,
      [SETTING_KEYS.email, JSON.stringify({ host: '127.0.0.1' }), new Date().toISOString()],
    )

    const config = await resolveEmailConfig(db, process.env)
    expect(config?.source).toBe('env')
    const { body } = await getSettings(admin)
    expect(body.settings.email.source).toBe('env')
  })

  it('settings.update audit lists email field names only, never values', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser('admin@example.com', 'Admin')
    await putSettings(admin, { email: mockEmailPatch() })

    const rows = await db.all<AuditRow>(
      'SELECT action, metadata_json FROM audit_events WHERE action = $1',
      [AUDIT_ACTIONS.settingsUpdate],
    )
    expect(rows.length).toBe(1)
    const metadata = JSON.parse(rows[0]?.metadata_json ?? '{}') as {
      changed?: string[]
      emailConfigured?: boolean
      emailSource?: string
    }
    expect(metadata.changed).toContain('email.host')
    expect(metadata.changed).toContain('email.password')
    expect(metadata.emailConfigured).toBe(true)
    expect(metadata.emailSource).toBe('settings')
    expect(rows[0]?.metadata_json ?? '').not.toContain(SMTP_PASSWORD)
  })
})

describe('send test email', () => {
  it('anonymous is 401 and a signed-in non-admin is 403', async () => {
    const admin = await registerUser('admin@example.com', 'Admin')
    const other = await registerUser('other@example.com', 'Other')
    expect(admin.id).not.toBe(other.id)

    const anon = await app.inject({
      method: 'POST',
      url: ADMIN_EMAIL_TEST_PATH,
      payload: { to: 'someone@example.com' },
    })
    expect(anon.statusCode).toBe(401)

    const { status } = await postTestEmail(other, { to: 'someone@example.com' })
    expect(status).toBe(403)
  })

  it('rejects a missing or malformed recipient', async () => {
    process.env.SMTP_URL = mockSmtpUrl()
    process.env.SMTP_FROM = 'env@example.com'
    const admin = await registerUser('admin@example.com', 'Admin')

    for (const payload of [{}, { to: '' }, { to: 'not-an-email' }, { to: 42 }] as Record<
      string,
      unknown
    >[]) {
      const { status, body } = await postTestEmail(admin, payload)
      expect(status).toBe(400)
      expect(body.error ?? '').toMatch(/to must be an email address/)
    }
  })

  it('answers 409 when no provider is configured', async () => {
    const admin = await registerUser('admin@example.com', 'Admin')
    const { status, body } = await postTestEmail(admin, { to: 'someone@example.com' })
    expect(status).toBe(409)
    expect(body.error ?? '').toContain('no email provider is configured')
  })

  it('sends through the env provider and audits the outcome (never the address)', async () => {
    process.env.SMTP_URL = mockSmtpUrl()
    process.env.SMTP_FROM = 'env@example.com'
    const admin = await registerUser('admin@example.com', 'Admin')

    const { status, body } = await postTestEmail(admin, { to: 'someone@example.com' })
    expect(status).toBe(200)
    expect(body).toEqual({ ok: true, source: 'env' })

    expect(mockSmtp.messages.length).toBe(1)
    const message = mockSmtp.messages[0]
    expect(message?.from).toBe('env@example.com')
    expect(message?.to).toEqual(['someone@example.com'])
    expect(message?.data).toContain('Subject: Overseeker test email')
    expect(message?.data).toContain('invitations will be sent by email')

    const rows = await db.all<AuditRow>(
      'SELECT action, metadata_json FROM audit_events WHERE action = $1',
      [AUDIT_ACTIONS.emailTest],
    )
    expect(rows.length).toBe(1)
    expect(JSON.parse(rows[0]?.metadata_json ?? '{}')).toEqual({
      emailSource: 'env',
      ok: true,
    })
    expect(rows[0]?.metadata_json ?? '').not.toContain('someone@example.com')
  })

  it('sends through a saved provider with auth', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
    const admin = await registerUser('admin@example.com', 'Admin')
    await putSettings(admin, { email: mockEmailPatch() })

    const { status, body } = await postTestEmail(admin, { to: 'someone@example.com' })
    expect(status).toBe(200)
    expect(body).toEqual({ ok: true, source: 'settings' })
    expect(mockSmtp.messages.length).toBe(1)
    expect(mockSmtp.authAttempts).toEqual(['hub@example.com'])
  })

  it('answers 502 when the SMTP server is unreachable', async () => {
    process.env.SMTP_URL = 'smtp://127.0.0.1:1'
    process.env.SMTP_FROM = 'env@example.com'
    const admin = await registerUser('admin@example.com', 'Admin')

    const { status, body } = await postTestEmail(admin, { to: 'someone@example.com' })
    expect(status).toBe(502)
    expect(body.error ?? '').toContain('could not send the test email')
    expect(body.error ?? '').toContain('127.0.0.1:1')
  })
})

describe('invites via a configured provider', () => {
  it('emails the invite and still returns the copy/share link', async () => {
    process.env.SMTP_URL = mockSmtpUrl()
    process.env.SMTP_FROM = 'invites@example.com'
    // Emailed bearer links are built only from the configured origin.
    process.env.PUBLIC_URL = 'https://hub.example.com'
    const owner = await registerUser('owner@example.com', 'Owner')

    const res = await app.inject({
      method: 'POST',
      url: '/api/members/invites',
      headers: { cookie: owner.cookie },
      payload: { email: 'invitee@example.com', name: 'Invitee', role: 'member' },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as InviteCreateBody
    expect(body.emailSent).toBe(true)
    expect(body.mailerConfigured).toBe(true)
    expect(typeof body.inviteUrl).toBe('string')
    expect(body.inviteUrl ?? '').toContain('/#invite=')

    expect(mockSmtp.messages.length).toBe(1)
    const message = mockSmtp.messages[0]
    expect(message?.from).toBe('invites@example.com')
    expect(message?.to).toEqual(['invitee@example.com'])
    expect(message?.data).toContain('Subject: You\'re invited to join')
    // The invite URL is in the delivered email (that is the point of sending
    // it); it is asserted here from the captured message, never logged.
    expect(message?.data).toContain(body.inviteUrl ?? 'no-url')
  })
})
