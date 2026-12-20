/**
 * Item 6 (bug-checking phase): Settings / invite end-to-end.
 *
 * Unlike email.test.ts / invites.test.ts (which wire routes directly and use
 * `app.inject`), this suite boots the *real* application factory
 * (`src/app.ts`) on an ephemeral port with an in-memory PGlite database and
 * drives it over real HTTP — the same shape as a browser session, minus the
 * React UI — plus the test-only mock SMTP capture server
 * (helpers/mock-smtp.ts). No real mailbox or credential is ever involved.
 *
 * Covered:
 *  - invite acceptance end-to-end with a UI-configured provider: the invite
 *    email is captured with the correct accept link, the invitee sets a
 *    password and lands signed-in in the right org with the right role;
 *  - expired / already-used / unknown tokens are rejected indistinguishably;
 *  - the copy/share-link path still works when no provider is configured;
 *  - Settings → Instance → Email: save a provider, change only the password,
 *    clear the provider (`email: null`), test-email success (200) and
 *    failure (502) surfaces, 409 with no provider;
 *  - Quota: values save and are reflected, validation + RBAC;
 *  - SSO per-org defaults: group→role mapping saves, first-entry-wins
 *    dedupe, validation, RBAC (config-level only — no live IdP);
 *  - Admin: password reset for another user (old session revoked), and the
 *    instance-admin seat grant / duplicate-409 / transfer / last-seat-409.
 *  - Providers tab APIs: credential store/list/remove, MCP definition
 *    add/edit/remove, local-provider add/discover/remove, and the
 *    deliver-to-wrong-device-kind error surfaces (live delivery to a real
 *    Open Terminal device is covered by providers/mcp/local-providers
 *    suites with a fake device upstream).
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'
import { startMockSmtpServer, type MockSmtpServer } from './helpers/mock-smtp.js'

const SECRET_KEY_HEX = randomBytes(32).toString('hex')
const SMTP_PASSWORD = 'fake-smtp-password-1'
const SMTP_PASSWORD_2 = 'fake-smtp-password-2'
const CREDENTIAL_SECRET = 'fake-provider-key-123'

let db: Db
let app: FastifyInstance
let base: string
let mockSmtp: MockSmtpServer
let fakeModels: Server
let savedEnv: Record<string, string | undefined>

interface Reply<T = Record<string, unknown>> {
  status: number
  body: T
  raw: string
  cookie: string
}

async function req<T = Record<string, unknown>>(
  method: string,
  path: string,
  opts: { cookie?: string; body?: unknown } = {},
): Promise<Reply<T>> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
    },
    body:
      opts.body !== undefined
        ? JSON.stringify(
            // Sensitive admin mutations need fresh re-authentication; the
            // refusals are covered in auth-harden-p1.test.ts and consensus-auth-scim.test.ts.
            typeof opts.body === 'object' &&
              opts.body !== null &&
              !Array.isArray(opts.body) &&
              !('password' in opts.body) &&
              ((method === 'PUT' &&
                path === '/api/admin/settings' &&
                ('email' in opts.body ||
                  'oidc' in opts.body ||
                  'openchamberImage' in opts.body ||
                  'openTerminalImage' in opts.body)) ||
                (method === 'PUT' && path === '/api/org/oidc') ||
                (method === 'POST' && path === '/api/admin/admins') ||
                (method === 'POST' && path === '/api/admin/admins/transfer'))
              ? { ...opts.body, password: 'password12345' }
              : opts.body,
          )
        : undefined,
  })
  const raw = await res.text()
  let body: T
  try {
    body = JSON.parse(raw) as T
  } catch {
    body = {} as T
  }
  const setCookies = res.headers.getSetCookie()
  const session = setCookies.find((c) => c.startsWith('wb_session='))
  return { status: res.status, body, raw, cookie: session ? session.split(';')[0] : '' }
}

interface SessionBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

let admin: { id: string; email: string; orgId: string; cookie: string }
const users: Record<string, { id: string; email: string; cookie: string }> = {}

function tokenFromUrl(inviteUrl: string): string {
  const parsed = new URL(inviteUrl, 'http://localhost')
  return new URLSearchParams(parsed.hash.replace(/^#/, '')).get('invite') ?? ''
}

async function createInvite(email: string, name: string, role: string) {
  const res = await req('POST', '/api/members/invites', {
    cookie: admin.cookie,
    body: { email, name, role },
  })
  expect(res.status).toBe(200)
  return res.body as unknown as {
    invite: { id: string; email: string; role: string }
    inviteUrl: string
    emailSent: boolean
    mailerConfigured: boolean
  }
}

async function accept(token: string, password = 'password12345') {
  resetRateLimits()
  return req('POST', '/api/auth/invites/accept', { body: { token, password } })
}

beforeAll(async () => {
  savedEnv = {}
  for (const name of [INSTANCE_SECRET_KEY_ENV, 'SMTP_URL', 'SMTP_FROM', 'PUBLIC_URL']) {
    savedEnv[name] = process.env[name]
  }
  process.env[INSTANCE_SECRET_KEY_ENV] = SECRET_KEY_HEX
  delete process.env.SMTP_URL
  delete process.env.SMTP_FROM
  delete process.env.PUBLIC_URL

  db = await createTestDb()
  app = buildApp(db)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address() as AddressInfo
  base = `http://127.0.0.1:${address.port}`
  // Emailed invite and recovery links come from the configured origin,
  // never the request, so the throwaway hub configures its own.
  process.env.PUBLIC_URL = base
  mockSmtp = await startMockSmtpServer()

  // A fake OpenAI-compatible models endpoint for local-provider discovery.
  fakeModels = createServer((request, res) => {
    if (request.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'org/model-b' }] }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise<void>((done) => fakeModels.listen(0, '127.0.0.1', done))

  resetRateLimits()
  const res = await req<SessionBody>('POST', '/api/auth/register', {
    body: { email: 'admin@example.com', password: 'password12345', name: 'Admin' },
  })
  expect(res.status).toBe(200)
  admin = { id: res.body.user.id, email: res.body.user.email, orgId: res.body.org.id, cookie: res.cookie }
  expect(admin.cookie).toContain('wb_session=')
}, 60_000)

afterAll(async () => {
  await mockSmtp.close()
  await new Promise<void>((done) => fakeModels.close(() => done()))
  await app.close()
  await db.close()
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('invite acceptance end-to-end (throwaway hub, real HTTP)', () => {
  it('no provider configured: copy/share link path works end to end', async () => {
    const settings = await req('GET', '/api/admin/settings', { cookie: admin.cookie })
    expect(settings.status).toBe(200)
    const email = (settings.body.settings as Record<string, unknown>).email as Record<string, unknown>
    expect(email.configured).toBe(false)
    expect(email.source).toBe('none')

    const created = await createInvite('first@example.com', 'First', 'member')
    expect(created.emailSent).toBe(false)
    expect(created.mailerConfigured).toBe(false)
    expect(created.inviteUrl).toContain('/#invite=')
    expect(mockSmtp.messages).toHaveLength(0)

    const token = tokenFromUrl(created.inviteUrl)
    const accepted = await accept(token)
    expect(accepted.status).toBe(200)
    const session = accepted.body as unknown as SessionBody
    expect(session.user.email).toBe('first@example.com')
    expect(session.org.id).toBe(admin.orgId)
    expect(session.role).toBe('member')
    expect(accepted.cookie).toContain('wb_session=')
    users.first = { id: session.user.id, email: session.user.email, cookie: accepted.cookie }

    const me = await req<SessionBody>('GET', '/api/auth/me', { cookie: accepted.cookie })
    expect(me.status).toBe(200)
    expect(me.body.org.id).toBe(admin.orgId)
    expect(me.body.role).toBe('member')

    // Already-used and unknown tokens fail indistinguishably.
    const again = await accept(token)
    expect(again.status).toBe(400)
    const unknown = await accept('no-such-token')
    expect(unknown.status).toBe(400)
    expect((again.body as { error?: string }).error).toBe((unknown.body as { error?: string }).error)
  })

  it('configures the email provider through the settings API (capture SMTP)', async () => {
    const saved = await req('PUT', '/api/admin/settings', {
      cookie: admin.cookie,
      body: {
        email: {
          preset: 'custom',
          host: '127.0.0.1',
          port: mockSmtp.port,
          username: 'hub@example.com',
          password: SMTP_PASSWORD,
          tls: 'none',
          from: 'hub@example.com',
        },
      },
    })
    expect(saved.status).toBe(200)
    expect(saved.raw).not.toContain(SMTP_PASSWORD)
    const email = (saved.body.settings as Record<string, unknown>).email as Record<string, unknown>
    expect(email.configured).toBe(true)
    expect(email.source).toBe('settings')
    expect(email.passwordSet).toBe(true)

    const rows = await db.all<{ value_json: string }>(
      'SELECT value_json FROM instance_settings WHERE key = $1',
      ['email.password'],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].value_json).toContain('v1.')
    expect(rows[0].value_json).not.toContain(SMTP_PASSWORD)
  })

  it('test email: success through the saved provider, then 502 when it is down', async () => {
    const ok = await req('POST', '/api/admin/settings/email/test', {
      cookie: admin.cookie,
      body: { to: 'someone@example.com' },
    })
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ ok: true, source: 'settings' })
    const message = mockSmtp.messages.at(-1)
    expect(message?.to).toEqual(['someone@example.com'])
    expect(message?.data).toContain('Subject: Overseeker test email')

    // Point the provider at a dead port: the failure surface is a 502 that
    // names the host/port, and changing only the port keeps the password.
    const moved = await req('PUT', '/api/admin/settings', {
      cookie: admin.cookie,
      body: { email: { port: 1 } },
    })
    expect(moved.status).toBe(200)
    const failed = await req('POST', '/api/admin/settings/email/test', {
      cookie: admin.cookie,
      body: { to: 'someone@example.com' },
    })
    expect(failed.status).toBe(502)
    expect((failed.body as { error?: string }).error ?? '').toContain('127.0.0.1:1')

    const restored = await req('PUT', '/api/admin/settings', {
      cookie: admin.cookie,
      body: { email: { port: mockSmtp.port } },
    })
    expect(restored.status).toBe(200)
    const again = await req('POST', '/api/admin/settings/email/test', {
      cookie: admin.cookie,
      body: { to: 'someone@example.com' },
    })
    expect(again.status).toBe(200)
  })

  it('changing only the email password keeps the provider working', async () => {
    const changed = await req('PUT', '/api/admin/settings', {
      cookie: admin.cookie,
      body: { email: { password: SMTP_PASSWORD_2 } },
    })
    expect(changed.status).toBe(200)
    expect(changed.raw).not.toContain(SMTP_PASSWORD_2)
    const email = (changed.body.settings as Record<string, unknown>).email as Record<string, unknown>
    expect(email.passwordSet).toBe(true)
    expect(email.configured).toBe(true)

    const ok = await req('POST', '/api/admin/settings/email/test', {
      cookie: admin.cookie,
      body: { to: 'someone@example.com' },
    })
    expect(ok.status).toBe(200)
    expect(mockSmtp.authAttempts.at(-1)).toBe('hub@example.com')
  })

  it('invite with a provider: email captured with the correct accept link, invitee lands in the org as admin', async () => {
    const before = mockSmtp.messages.length
    const created = await createInvite('second@example.com', 'Second', 'admin')
    expect(created.emailSent).toBe(true)
    expect(created.mailerConfigured).toBe(true)

    expect(mockSmtp.messages.length).toBe(before + 1)
    const message = mockSmtp.messages.at(-1)
    expect(message?.from).toBe('hub@example.com')
    expect(message?.to).toEqual(['second@example.com'])
    expect(message?.data).toContain("You're invited to join")
    expect(message?.data).toContain(created.inviteUrl)

    const accepted = await accept(tokenFromUrl(created.inviteUrl))
    expect(accepted.status).toBe(200)
    const session = accepted.body as unknown as SessionBody
    expect(session.user.email).toBe('second@example.com')
    expect(session.org.id).toBe(admin.orgId)
    expect(session.role).toBe('admin')
    users.second = { id: session.user.id, email: session.user.email, cookie: accepted.cookie }

    const members = await req('GET', '/api/members', { cookie: admin.cookie })
    const list = (members.body as unknown as { members: { email: string; role: string }[] }).members
    expect(list.find((m) => m.email === 'second@example.com')?.role).toBe('admin')
  })

  it('expired invite token is rejected with the same 400 as an unknown token', async () => {
    const created = await createInvite('third@example.com', 'Third', 'member')
    await db.run('UPDATE org_invites SET expires_at = $1 WHERE id = $2', [
      new Date(Date.now() - 1000).toISOString(),
      created.invite.id,
    ])
    const expired = await accept(tokenFromUrl(created.inviteUrl))
    expect(expired.status).toBe(400)
    const unknown = await accept('no-such-token')
    expect((expired.body as { error?: string }).error).toBe((unknown.body as { error?: string }).error)
  })

  it('clearing the provider (email: null) restores the copy/share path and the 409 test surface', async () => {
    const cleared = await req('PUT', '/api/admin/settings', {
      cookie: admin.cookie,
      body: { email: null },
    })
    expect(cleared.status).toBe(200)
    const email = (cleared.body.settings as Record<string, unknown>).email as Record<string, unknown>
    expect(email.configured).toBe(false)
    expect(email.source).toBe('none')

    const test = await req('POST', '/api/admin/settings/email/test', {
      cookie: admin.cookie,
      body: { to: 'someone@example.com' },
    })
    expect(test.status).toBe(409)

    const created = await createInvite('fourth@example.com', 'Fourth', 'member')
    expect(created.emailSent).toBe(false)
    expect(created.mailerConfigured).toBe(false)
    const accepted = await accept(tokenFromUrl(created.inviteUrl))
    expect(accepted.status).toBe(200)
    const session = accepted.body as unknown as SessionBody
    expect(session.org.id).toBe(admin.orgId)
    users.fourth = { id: session.user.id, email: session.user.email, cookie: accepted.cookie }
  })

  it('the exact patch the web UI built when clearing only host+sender is a 400 (documents the UI clear bug)', async () => {
    // Reconfigure, then replay what buildSettingsPatch produced before the
    // fix: { email: { host: null, from: null } } with port/username/tls left
    // stored. The server rightly refuses the half-cleared record — the UI
    // must send email: null instead (fixed in Settings.tsx).
    await req('PUT', '/api/admin/settings', {
      cookie: admin.cookie,
      body: {
        email: { preset: 'custom', host: '127.0.0.1', port: mockSmtp.port, tls: 'none', from: 'hub@example.com' },
      },
    })
    const replay = await req('PUT', '/api/admin/settings', {
      cookie: admin.cookie,
      body: { email: { host: null, from: null } },
    })
    expect(replay.status).toBe(400)
    await req('PUT', '/api/admin/settings', { cookie: admin.cookie, body: { email: null } })
  })
})

describe('Settings click-through at API level', () => {
  it('quota: saves, reflects, validates and is owner/admin-only for writes', async () => {
    const saved = await req('PUT', '/api/usage/quota', {
      cookie: admin.cookie,
      body: { monthlyTokenLimit: 5000 },
    })
    expect(saved.status).toBe(200)
    expect(saved.body.monthlyTokenLimit).toBe(5000)
    expect(saved.body.remainingTokens).toBe(5000)

    const read = await req('GET', '/api/usage/quota', { cookie: users.first.cookie })
    expect(read.status).toBe(200)
    expect(read.body.monthlyTokenLimit).toBe(5000)

    for (const bad of [-5, 2.5, '5000']) {
      const res = await req('PUT', '/api/usage/quota', {
        cookie: admin.cookie,
        body: { monthlyTokenLimit: bad },
      })
      expect(res.status).toBe(400)
    }
    const memberWrite = await req('PUT', '/api/usage/quota', {
      cookie: users.first.cookie,
      body: { monthlyTokenLimit: 10 },
    })
    expect(memberWrite.status).toBe(403)

    const cleared = await req('PUT', '/api/usage/quota', {
      cookie: admin.cookie,
      body: { monthlyTokenLimit: null },
    })
    expect(cleared.status).toBe(200)
    expect(cleared.body.monthlyTokenLimit).toBeNull()
    expect(cleared.body.remainingTokens).toBeNull()
  })

  it('SSO org defaults: mapping saves with first-entry-wins dedupe, validates, RBAC (config-level, no live IdP)', async () => {
    resetRateLimits()
    const saved = await req('PUT', '/api/org/oidc', {
      cookie: admin.cookie,
      body: {
        issuer: 'https://idp.example.com',
        defaultRole: 'member',
        groupRoleMapping: [
          { group: 'admins', role: 'admin' },
          { group: 'admins', role: 'member' },
          { group: 'devs', role: 'member' },
        ],
      },
    })
    expect(saved.status).toBe(200)
    const settings = (saved.body as unknown as { settings: { groupRoleMapping: unknown[] } }).settings
    expect(settings.groupRoleMapping).toEqual([
      { group: 'admins', role: 'admin' },
      { group: 'devs', role: 'member' },
    ])

    const badRole = await req('PUT', '/api/org/oidc', {
      cookie: admin.cookie,
      body: { groupRoleMapping: [{ group: 'x', role: 'superuser' }] },
    })
    expect(badRole.status).toBe(400)
    const badIssuer = await req('PUT', '/api/org/oidc', {
      cookie: admin.cookie,
      body: { issuer: 'not a url' },
    })
    expect(badIssuer.status).toBe(400)
    const tooMany = await req('PUT', '/api/org/oidc', {
      cookie: admin.cookie,
      body: {
        groupRoleMapping: Array.from({ length: 51 }, (_, i) => ({ group: `g${i}`, role: 'member' })),
      },
    })
    expect(tooMany.status).toBe(400)
    const memberWrite = await req('PUT', '/api/org/oidc', {
      cookie: users.first.cookie,
      body: { defaultRole: 'admin' },
    })
    expect(memberWrite.status).toBe(403)

    const cleared = await req('PUT', '/api/org/oidc', {
      cookie: admin.cookie,
      body: { issuer: null, defaultRole: null, groupRoleMapping: [] },
    })
    expect(cleared.status).toBe(200)
    const after = (cleared.body as unknown as { settings: { issuer: unknown; groupRoleMapping: unknown[] } }).settings
    expect(after.issuer).toBeNull()
    expect(after.groupRoleMapping).toEqual([])
  })

  it('admin recovery: link is emailed only to the member, old session revoked, member cannot reset (#35)', async () => {
    // No authenticator survives this reset, so email is the only delivery.
    const provider = await req('PUT', '/api/admin/settings', {
      cookie: admin.cookie,
      body: {
        email: {
          preset: 'custom',
          host: '127.0.0.1',
          port: mockSmtp.port,
          username: 'hub@example.com',
          password: SMTP_PASSWORD,
          tls: 'none',
          from: 'hub@example.com',
        },
      },
    })
    expect(provider.status).toBe(200)
    const before = mockSmtp.messages.length

    const reset = await req('POST', `/api/members/${users.first.id}/password`, {
      cookie: admin.cookie,
      body: { adminPassword: 'password12345' },
    })
    expect(reset.status).toBe(200)
    expect((reset.body as { recovery: { delivery: string; recoveryUrl?: string } }).recovery.delivery).toBe('email')
    expect((reset.body as { recovery: { recoveryUrl?: string } }).recovery.recoveryUrl).toBeUndefined()
    expect(mockSmtp.messages.length).toBe(before + 1)
    const message = mockSmtp.messages.at(-1)
    expect(message?.to).toEqual(['first@example.com'])
    const url = (message?.data ?? '').replace(/=\r?\n/g, '').replace(/=3D/g, '=').match(/https?:\/\/\S+#recovery=\S+/)?.[0] ?? ''
    const token = new URLSearchParams(new URL(url).hash.replace(/^#/, '')).get('recovery') ?? ''
    expect(token).toBeTruthy()
    expect(reset.raw).not.toContain(token)

    const stale = await req('GET', '/api/auth/me', { cookie: users.first.cookie })
    expect(stale.status).toBe(401)

    // The member chooses the new password; completion signs them in.
    resetRateLimits()
    const completed = await req('POST', '/api/auth/recovery/complete', {
      body: { token, newPassword: 'member-chosen-password-1' },
    })
    expect(completed.status).toBe(200)
    expect(completed.cookie).toContain('wb_session=')
    users.first.cookie = completed.cookie

    const forbidden = await req('POST', `/api/members/${admin.id}/password`, {
      cookie: users.first.cookie,
      body: { adminPassword: 'member-chosen-password-1' },
    })
    expect(forbidden.status).toBe(403)
  })

  it('instance-admin seats: grant, duplicate 409, transfer, last-seat 409', async () => {
    resetRateLimits()
    const list = await req('GET', '/api/admin/admins', { cookie: admin.cookie })
    expect(list.status).toBe(200)
    expect((list.body as unknown as { admins: unknown[] }).admins).toHaveLength(1)

    const granted = await req('POST', '/api/admin/admins', {
      cookie: admin.cookie,
      body: { email: 'second@example.com' },
    })
    expect(granted.status).toBe(200)
    expect((granted.body as unknown as { admins: unknown[] }).admins).toHaveLength(2)

    const duplicate = await req('POST', '/api/admin/admins', {
      cookie: admin.cookie,
      body: { email: 'second@example.com' },
    })
    expect(duplicate.status).toBe(409)
    const unknown = await req('POST', '/api/admin/admins', {
      cookie: admin.cookie,
      body: { email: 'ghost@example.com' },
    })
    expect(unknown.status).toBe(404)
    const selfTransfer = await req('POST', '/api/admin/admins/transfer', {
      cookie: admin.cookie,
      body: { email: 'admin@example.com' },
    })
    expect(selfTransfer.status).toBe(400)

    const transferred = await req('POST', '/api/admin/admins/transfer', {
      cookie: admin.cookie,
      body: { email: 'second@example.com' },
    })
    expect(transferred.status).toBe(200)
    const callerSettings = await req('GET', '/api/admin/settings', { cookie: admin.cookie })
    expect(callerSettings.status).toBe(403)
    const newAdminSettings = await req('GET', '/api/admin/settings', { cookie: users.second.cookie })
    expect(newAdminSettings.status).toBe(200)

    const lastRevoke = await req('DELETE', `/api/admin/admins/${users.second.id}`, {
      cookie: users.second.cookie,
      body: { password: 'password12345' },
    })
    expect(lastRevoke.status).toBe(409)

    const back = await req('POST', '/api/admin/admins/transfer', {
      cookie: users.second.cookie,
      body: { email: 'admin@example.com' },
    })
    expect(back.status).toBe(200)
    const restored = await req('GET', '/api/admin/settings', { cookie: admin.cookie })
    expect(restored.status).toBe(200)
  })

  it('providers tab APIs: credential store/remove, MCP add/edit/remove, local-provider add/discover/remove', async () => {
    // --- credentials ---
    const stored = await req('PUT', '/api/providers/credentials/anthropic', {
      cookie: admin.cookie,
      body: { secret: CREDENTIAL_SECRET },
    })
    expect(stored.status).toBe(200)
    expect(stored.raw).not.toContain(CREDENTIAL_SECRET)
    const creds = await req('GET', '/api/providers/credentials', { cookie: admin.cookie })
    expect(creds.raw).not.toContain(CREDENTIAL_SECRET)
    expect((creds.body as unknown as { provider: string }[]).map((c) => c.provider)).toEqual(['anthropic'])
    const memberStore = await req('PUT', '/api/providers/credentials/openai', {
      cookie: users.first.cookie,
      body: { secret: 'x' },
    })
    expect(memberStore.status).toBe(403)

    // --- a local device to hang providers on ---
    const device = await req('POST', '/api/devices', {
      cookie: admin.cookie,
      body: { name: 'Item6 Local', kind: 'local' },
    })
    expect(device.status).toBe(200)
    const deviceId = (device.body as unknown as { id: string }).id

    // Delivering a credential to a non-remote device is a 400 surface.
    const deliverLocal = await req(
      'POST',
      `/api/devices/${deviceId}/providers/credentials/anthropic/deliver`,
      { cookie: admin.cookie },
    )
    expect(deliverLocal.status).toBe(400)

    const removed = await req('DELETE', '/api/providers/credentials/anthropic', { cookie: admin.cookie })
    expect(removed.status).toBe(200)
    const removedAgain = await req('DELETE', '/api/providers/credentials/anthropic', {
      cookie: admin.cookie,
    })
    expect(removedAgain.status).toBe(404)

    // --- MCP definitions ---
    const mcpSaved = await req('PUT', '/api/mcp/servers/files', {
      cookie: admin.cookie,
      body: { type: 'local', command: ['npx', '-y', 'pkg'], environment: { TOKEN: 'fake' }, enabled: true },
    })
    expect(mcpSaved.status).toBe(200)
    expect(mcpSaved.raw).not.toContain('fake')
    const mcpList = await req('GET', '/api/mcp/servers', { cookie: admin.cookie })
    const servers = mcpList.body as unknown as { name: string; hasEnvironment: boolean; command: string[] }[]
    expect(servers).toHaveLength(1)
    expect(servers[0].hasEnvironment).toBe(true)
    expect(servers[0].command).toEqual(['npx', '-y', 'pkg'])

    // Partial edit: disabling keeps the stored command and environment.
    const mcpEdited = await req('PUT', '/api/mcp/servers/files', {
      cookie: admin.cookie,
      body: { enabled: false },
    })
    expect(mcpEdited.status).toBe(200)
    const edited = mcpEdited.body as unknown as { enabled: boolean; command: string[]; hasEnvironment: boolean }
    expect(edited.enabled).toBe(false)
    expect(edited.command).toEqual(['npx', '-y', 'pkg'])
    expect(edited.hasEnvironment).toBe(true)

    const mcpDeliverLocal = await req('POST', `/api/devices/${deviceId}/mcp/files/deliver`, {
      cookie: admin.cookie,
    })
    expect(mcpDeliverLocal.status).toBe(400)
    const mcpStatus = await req('GET', `/api/devices/${deviceId}/mcp`, { cookie: admin.cookie })
    expect(mcpStatus.status).toBe(200)

    const mcpDeleted = await req('DELETE', '/api/mcp/servers/files', { cookie: admin.cookie })
    expect(mcpDeleted.status).toBe(200)
    const mcpDeletedAgain = await req('DELETE', '/api/mcp/servers/files', { cookie: admin.cookie })
    expect(mcpDeletedAgain.status).toBe(404)

    // --- local providers + discovery against the fake models endpoint ---
    const modelsPort = (fakeModels.address() as AddressInfo).port
    const lpSaved = await req('PUT', `/api/devices/${deviceId}/local-providers/myllm`, {
      cookie: admin.cookie,
      body: { kind: 'custom', baseUrl: `http://127.0.0.1:${modelsPort}/v1`, models: [] },
    })
    expect(lpSaved.status).toBe(200)

    const discovered = await req('POST', `/api/devices/${deviceId}/local-providers/myllm/discover`, {
      cookie: admin.cookie,
    })
    expect(discovered.status).toBe(200)
    const probed = discovered.body as unknown as { error: string | null; models: { id: string }[] }
    // On success the probe omits  entirely (the UI checks truthiness).
    expect(probed.error).toBeUndefined()
    expect(probed.models.map((m) => m.id)).toEqual(['myllm/model-a', 'myllm/org/model-b'])

    const lpDeliverLocal = await req('POST', `/api/devices/${deviceId}/local-providers/myllm/deliver`, {
      cookie: admin.cookie,
    })
    expect(lpDeliverLocal.status).toBe(400)

    const lpDeleted = await req('DELETE', `/api/devices/${deviceId}/local-providers/myllm`, {
      cookie: admin.cookie,
    })
    expect(lpDeleted.status).toBe(200)
    const lpDeletedAgain = await req('DELETE', `/api/devices/${deviceId}/local-providers/myllm`, {
      cookie: admin.cookie,
    })
    expect(lpDeletedAgain.status).toBe(404)
  })
})
