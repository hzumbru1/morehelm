/**
 * TDD tests for Wave 1 PR A — Zero-Client Remote Access:
 *   1. Runtime live PUBLIC_URL resolver (validation + live wiring across settings,
 *      CSRF security, session cookies, VAPID notifications, SCIM, diagnostics)
 *   2. AES-256-GCM v2 AAD encrypted storage for Cloudflare tunnel tokens
 *   3. Managed tunnel supervisor (cloudflare_named, cloudflare_quick, tailscale_funnel,
 *      env-only token passing, JWT scrubbing, exponential backoff restart, dispose)
 *   4. Admin routes, instance-admin + fresh-reauth gates, Public Exposure MFA/SSO gate,
 *      and secret-free audit events
 */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { resolveHubOrigin } from '../src/routes/chat.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  INSTANCE_SECRET_KEY_ENV,
  SETTING_KEYS,
  defaultOidcRedirectUri,
  decryptInstanceSecret,
  loadDecryptedCloudflareToken,
  loadRemoteAccessConfig,
  readSettingJson,
  resolveInstanceSecretKey,
  saveInstanceSettings,
  saveRemoteAccessConfig,
} from '../src/settings.js'
import { isRequestToHttpsOrigin, isSessionCookieSecure } from '../src/tenancy.js'
import { resolveVapidSubject } from '../src/notifications.js'
import {
  getEffectivePublicUrl,
  getRuntimePublicUrlOverride,
  setRuntimePublicUrlOverride,
  validateHttpsPublicOrigin,
} from '../src/public-url.js'
import {
  createRemoteAccessManager,
  scrubRemoteAccessMessage,
  type ManagedTunnelProcess,
  type TunnelProcessSpawner,
} from '../src/remote-access.js'
import type { TailscaleCommandRunner } from '../src/tailscale-diagnostics.js'
import { generateRecoveryCodes } from '../src/totp.js'

const TEST_SECRET_KEY = '4a'.repeat(32)
const TEST_PASSWORD = 'Password123!'
const FAKE_CF_TOKEN =
  'eyJhIjoiYWJjZGVmMDEyMzQ1Njc4OSIsInQiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJzIjoiYWJjZGVmZ2hpamtsbW5vcCJ9'

class FakeTunnelChild extends EventEmitter implements ManagedTunnelProcess {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  exitCode: number | null = null
  killed = false
  signals: Array<NodeJS.Signals | undefined> = []

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true
    this.signals.push(signal)
    if (this.exitCode === null) {
      this.exitCode = 0
      queueMicrotask(() => {
        this.emit('exit', 0, signal ?? 'SIGTERM')
      })
    }
    return true
  }

  crash(code = 1): void {
    if (this.exitCode !== null) return
    this.exitCode = code
    this.emit('exit', code, null)
  }
}

async function seedAdminAndMember(db: Db) {
  const orgId = `org_${newId()}`
  const adminId = `u_admin_${newId()}`
  const memberId = `u_mem_${newId()}`
  await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
    orgId,
    'Acme',
    `acme-${orgId.slice(-6)}`,
    nowIso(),
  ])
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [adminId, 'alice@example.com', 'Alice', hashPassword(TEST_PASSWORD), nowIso()],
  )
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [memberId, 'bob@example.com', 'Bob', hashPassword(TEST_PASSWORD), nowIso()],
  )
  await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [
    orgId,
    adminId,
  ])
  await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
    orgId,
    memberId,
  ])
  await db.run(`INSERT INTO instance_admins (user_id) VALUES ($1)`, [adminId])

  const adminToken = await createSession(db, adminId, 'password')
  const memberToken = await createSession(db, memberId, 'password')
  const adminCsrf = randomBytes(32).toString('base64url')
  const memberCsrf = randomBytes(32).toString('base64url')
  return {
    orgId,
    admin: {
      userId: adminId,
      cookie: `wb_session=${adminToken}; morehelm_csrf=${adminCsrf}`,
      csrf: adminCsrf,
    },
    member: {
      userId: memberId,
      cookie: `wb_session=${memberToken}; morehelm_csrf=${memberCsrf}`,
      csrf: memberCsrf,
    },
  }
}

describe('Runtime live PUBLIC_URL resolver and consumer wiring', () => {
  let savedPublicUrl: string | undefined

  beforeEach(() => {
    savedPublicUrl = process.env.PUBLIC_URL
    delete process.env.PUBLIC_URL
    setRuntimePublicUrlOverride(null)
  })

  afterEach(() => {
    setRuntimePublicUrlOverride(null)
    if (savedPublicUrl === undefined) delete process.env.PUBLIC_URL
    else process.env.PUBLIC_URL = savedPublicUrl
  })

  it('strictly validates https:// non-loopback non-private origins and rejects unsafe inputs', () => {
    expect(validateHttpsPublicOrigin('https://hub.example.com/')).toBe('https://hub.example.com')
    expect(validateHttpsPublicOrigin('https://hub.example.com:8443')).toBe(
      'https://hub.example.com:8443',
    )

    const invalid = [
      '',
      'http://hub.example.com',
      'https://localhost',
      'https://sub.localhost',
      'https://127.0.0.1',
      'https://[::1]',
      'https://10.0.0.5',
      'https://172.16.0.1',
      'https://192.168.1.10',
      'https://100.64.0.1',
      'https://169.254.169.254',
      'https://[::ffff:127.0.0.1]',
      'https://[fe80::1]',
      'https://[fd00:ec2::254]',
      'https://hub.example.com/subpath',
      'https://hub.example.com?x=1',
      'https://hub.example.com#frag',
      'https://alice:secret@hub.example.com',
      'https://intranet',
    ]
    for (const candidate of invalid) {
      expect(() => validateHttpsPublicOrigin(candidate), candidate).toThrow()
    }
  })

  it('updates OIDC callback, session cookie Secure flag, VAPID subject, CSRF Origin, SCIM, and diagnostics live without restart', async () => {
    process.env.PUBLIC_URL = 'http://127.0.0.1:8787'
    expect(getEffectivePublicUrl()).toBe('http://127.0.0.1:8787')
    expect(isSessionCookieSecure()).toBe(false)
    expect(defaultOidcRedirectUri()).toBe('http://127.0.0.1:8787/api/auth/oidc/callback')

    setRuntimePublicUrlOverride('https://my-hub.example.com')
    expect(getRuntimePublicUrlOverride()).toBe('https://my-hub.example.com')
    expect(getEffectivePublicUrl()).toBe('https://my-hub.example.com')
    expect(isSessionCookieSecure()).toBe(true)
    expect(defaultOidcRedirectUri()).toBe('https://my-hub.example.com/api/auth/oidc/callback')
    expect(resolveVapidSubject(process.env)).toBe('https://my-hub.example.com')

    // Verify live CSRF Origin allowlist & diagnostics posture in a running app!
    const db = await createDb(':memory:')
    const app = buildApp(db, {
      enforceLegalAcceptance: false,
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })
    await app.ready()
    try {
      const { admin } = await seedAdminAndMember(db)

      // Live Origin matching runtime tunnel origin is allowed immediately without restart.
      const allowedPost = await app.inject({
        method: 'POST',
        url: '/api/auth/csrf',
        headers: {
          origin: 'https://my-hub.example.com',
          cookie: admin.cookie,
          'x-csrf-token': admin.csrf,
        },
      })
      // 404 (not 403 CSRF cross-origin denial!) proves security preValidation admitted the live origin.
      expect(allowedPost.statusCode).not.toBe(403)

      // Diagnostics reflects live HTTPS posture immediately.
      const diag = await app.inject({
        method: 'GET',
        url: '/api/org/diagnostics',
        headers: { cookie: admin.cookie },
      })
      expect(diag.statusCode).toBe(200)
      expect(diag.json().posture.publicUrlProtocol).toBe('https')

      // SCIM ServiceProviderConfig / Users location reflects live PUBLIC_URL immediately!
      const scimTokenRes = await app.inject({
        method: 'POST',
        url: '/api/org/scim/tokens',
        headers: { cookie: admin.cookie },
        payload: { name: 'Remote Access SCIM Check', password: TEST_PASSWORD },
      })
      expect(scimTokenRes.statusCode).toBe(201)
      const scimBearer = scimTokenRes.json().bearerToken as string
      const scimUsers = await app.inject({
        method: 'GET',
        url: '/api/scim/v2/Users',
        headers: { authorization: `Bearer ${scimBearer}` },
      })
      expect(scimUsers.statusCode).toBe(200)
      expect(scimUsers.json().Resources[0].meta.location).toMatch(
        /^https:\/\/my-hub\.example\.com\/api\/scim\/v2\/Users\//,
      )

      // Clearing runtime override immediately revokes that origin in CSRF guard.
      setRuntimePublicUrlOverride(null)
      const deniedPost = await app.inject({
        method: 'POST',
        url: '/api/auth/csrf',
        headers: {
          origin: 'https://my-hub.example.com',
          cookie: admin.cookie,
          'x-csrf-token': admin.csrf,
        },
      })
      expect(deniedPost.statusCode).toBe(403)
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('Encrypted remoteAccess settings storage (AES-256-GCM v2 AAD)', () => {
  let savedKey: string | undefined

  beforeEach(() => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
  })

  afterEach(() => {
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
  })

  it('seals Cloudflare token with v2 AAD, rejects missing INSTANCE_SECRET_KEY with 503, preserves on omit, and clears on null', async () => {
    const db = await createDb(':memory:')
    try {
      delete process.env[INSTANCE_SECRET_KEY_ENV]
      await expect(
        saveRemoteAccessConfig(db, {
          mode: 'cloudflare_named',
          publicUrl: 'https://hub.example.com',
          enabled: false,
          cloudflareToken: FAKE_CF_TOKEN,
        }),
      ).rejects.toMatchObject({ statusCode: 503 })

      // Nothing persisted on 503 failure.
      expect(await readSettingJson(db, SETTING_KEYS.remoteAccess)).toBeUndefined()
      expect(await readSettingJson(db, SETTING_KEYS.remoteAccessCloudflareToken)).toBeUndefined()

      // With valid INSTANCE_SECRET_KEY, seals as v2.<iv>.<tag>.<ct> with AAD.
      process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
      const saved = await saveRemoteAccessConfig(db, {
        mode: 'cloudflare_named',
        publicUrl: 'https://hub.example.com/',
        enabled: false,
        cloudflareToken: FAKE_CF_TOKEN,
      })
      expect(saved.hasCloudflareToken).toBe(true)
      expect(saved.config.publicUrl).toBe('https://hub.example.com')

      const rawCiphertext = await readSettingJson(db, SETTING_KEYS.remoteAccessCloudflareToken)
      expect(typeof rawCiphertext).toBe('string')
      expect((rawCiphertext as string).startsWith('v2.')).toBe(true)
      expect(rawCiphertext as string).not.toContain(FAKE_CF_TOKEN)

      // Must fail without AAD!
      const key = resolveInstanceSecretKey(process.env)!
      expect(() => decryptInstanceSecret(rawCiphertext as string, key)).toThrow()

      // Decrypts cleanly through helper.
      expect(await loadDecryptedCloudflareToken(db)).toBe(FAKE_CF_TOKEN)

      // Omitting cloudflareToken preserves existing token.
      await saveRemoteAccessConfig(db, { allowWithoutMfa: true })
      expect((await loadRemoteAccessConfig(db)).hasCloudflareToken).toBe(true)
      expect(await loadDecryptedCloudflareToken(db)).toBe(FAKE_CF_TOKEN)

      // Explicitly passing null deletes stored token.
      await saveRemoteAccessConfig(db, { cloudflareToken: null })
      expect((await loadRemoteAccessConfig(db)).hasCloudflareToken).toBe(false)
      expect(await loadDecryptedCloudflareToken(db)).toBeNull()
    } finally {
      await db.close()
    }
  })
})

describe('Managed Tunnel Supervisor (cloudflare_named, cloudflare_quick, tailscale_funnel)', () => {
  let savedKey: string | undefined

  beforeEach(() => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    setRuntimePublicUrlOverride(null)
  })

  afterEach(() => {
    setRuntimePublicUrlOverride(null)
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
  })

  it('spawns cloudflare_named with token strictly in env (never argv), sets live PUBLIC_URL on connect, scrubs JWTs, and auto-restarts on crash', async () => {
    const db = await createDb(':memory:')
    const spawned: Array<{
      cmd: string
      args: readonly string[]
      env: NodeJS.ProcessEnv
      shell: boolean
      child: FakeTunnelChild
    }> = []

    const spawner: TunnelProcessSpawner = (cmd, args, opts) => {
      const child = new FakeTunnelChild()
      spawned.push({ cmd, args, env: opts.env, shell: opts.shell, child })
      return child
    }

    const manager = createRemoteAccessManager(db, {
      spawner,
      existsFn: (p) => p === '/opt/homebrew/bin/cloudflared',
      platform: 'darwin',
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
      backoffBaseMs: 25,
      backoffMaxMs: 100,
    })

    try {
      await saveRemoteAccessConfig(db, {
        mode: 'cloudflare_named',
        publicUrl: 'https://chat.example.com',
        enabled: true,
        cloudflareToken: FAKE_CF_TOKEN,
      })

      await manager.start()
      expect(spawned).toHaveLength(1)
      expect(spawned[0]!.cmd).toBe('/opt/homebrew/bin/cloudflared')
      expect(spawned[0]!.args).toEqual(['tunnel', '--no-autoupdate', 'run'])
      expect(spawned[0]!.args.join(' ')).not.toContain(FAKE_CF_TOKEN)
      expect(spawned[0]!.shell).toBe(false)
      expect(spawned[0]!.env.TUNNEL_TOKEN).toBe(FAKE_CF_TOKEN)
      // Must NOT leak hub's INSTANCE_SECRET_KEY into tunnel child env!
      expect(spawned[0]!.env[INSTANCE_SECRET_KEY_ENV]).toBeUndefined()

      expect((await manager.getStatus(true)).state).toBe('starting')

      // Simulate cloudflared stderr emitting JWT noise + connection established.
      spawned[0]!.child.stderr.write(`ERR auth check failed for ${FAKE_CF_TOKEN}\n`)
      spawned[0]!.child.stderr.write('INF Registered tunnel connection connIndex=0\n')
      await new Promise((r) => setTimeout(r, 20))

      const connected = await manager.getStatus(true)
      expect(connected.state).toBe('connected')
      expect(connected.livePublicUrl).toBe('https://chat.example.com')
      expect(getRuntimePublicUrlOverride()).toBe('https://chat.example.com')

      // Scrubbing strips JWTs / tskey / Bearer cleanly.
      expect(scrubRemoteAccessMessage(`failed with ${FAKE_CF_TOKEN} and tskey-auth-12345`)).not.toContain('eyJh')
      expect(scrubRemoteAccessMessage(`failed with ${FAKE_CF_TOKEN} and tskey-auth-12345`)).not.toContain('tskey-auth-12345')

      // Crash child -> clears override, scrubs error, and auto-restarts!
      spawned[0]!.child.stderr.write(`ERR tunnel died with token ${FAKE_CF_TOKEN}\n`)
      spawned[0]!.child.crash(1)
      await new Promise((r) => setTimeout(r, 60))

      expect(spawned.length).toBeGreaterThanOrEqual(2)
      const afterCrash = await manager.getStatus(true)
      expect(afterCrash.lastError ?? '').not.toContain('eyJh')

      // Reconnects on 2nd child!
      spawned[1]!.child.stderr.write('INF Registered tunnel connection connIndex=0\n')
      await new Promise((r) => setTimeout(r, 20))
      expect((await manager.getStatus(true)).state).toBe('connected')

      await manager.dispose()
      expect(spawned[1]!.child.killed).toBe(true)
      expect(getRuntimePublicUrlOverride()).toBeNull()
    } finally {
      await manager.dispose()
      await db.close()
    }
  })

  it('spawns cloudflare_quick, extracts valid trycloudflare.com origin, and clears override on stop', async () => {
    const db = await createDb(':memory:')
    const children: FakeTunnelChild[] = []
    let capturedArgs: readonly string[] = []

    const manager = createRemoteAccessManager(db, {
      spawner: (_cmd, args) => {
        capturedArgs = args
        const child = new FakeTunnelChild()
        children.push(child)
        return child
      },
      existsFn: (p) => p === '/usr/local/bin/cloudflared',
      platform: 'linux',
      env: { ...process.env, PORT: '9090' },
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })

    try {
      await saveRemoteAccessConfig(db, {
        mode: 'cloudflare_quick',
        enabled: true,
      })
      await manager.start()
      expect(capturedArgs).toEqual(['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:9090'])

      // Malicious/non-trycloudflare URL in stderr is ignored; real trycloudflare URL activates.
      children[0]!.stderr.write('INF https://127.0.0.1/not-valid\n')
      children[0]!.stderr.write('INF |  https://bright-forest-123.trycloudflare.com  |\n')
      await new Promise((r) => setTimeout(r, 20))

      const st = await manager.getStatus(true)
      expect(st.state).toBe('connected')
      expect(st.livePublicUrl).toBe('https://bright-forest-123.trycloudflare.com')
      expect(getRuntimePublicUrlOverride()).toBe('https://bright-forest-123.trycloudflare.com')

      await manager.stop()
      expect(children[0]!.killed).toBe(true)
      expect(getRuntimePublicUrlOverride()).toBeNull()
      expect((await manager.getStatus(true)).state).toBe('stopped')
    } finally {
      await manager.dispose()
      await db.close()
    }
  })

  it('enables and disables hub-only tailscale_funnel without touching tailscale serve', async () => {
    const db = await createDb(':memory:')
    const commands: Array<{ cmd: string; args: readonly string[] }> = []

    const tailscaleRunner: TailscaleCommandRunner = async (cmd, args) => {
      commands.push({ cmd, args })
      if (args[0] === 'status') {
        return {
          code: 0,
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: {
              DNSName: 'hub.tailnet.ts.net.',
              TailscaleIPs: ['100.64.0.1'],
              CapMap: { https: [] },
            },
          }),
          stderr: '',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    }

    const manager = createRemoteAccessManager(db, {
      existsFn: (p) => p === '/usr/bin/tailscale',
      platform: 'linux',
      env: { ...process.env, PORT: '8787' },
      tailscaleRunner,
      commandRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })

    try {
      await saveRemoteAccessConfig(db, {
        mode: 'tailscale_funnel',
        enabled: true,
      })

      await manager.start()
      expect(
        commands.some(
          (c) =>
            c.args.join(' ') === 'funnel --bg --https=443 http://127.0.0.1:8787',
        ),
      ).toBe(true)
      const st = await manager.getStatus(true)
      expect(st.state).toBe('connected')
      expect(st.livePublicUrl).toBe('https://hub.tailnet.ts.net')
      expect(getRuntimePublicUrlOverride()).toBe('https://hub.tailnet.ts.net')

      await manager.stop()
      expect(commands.some((c) => c.args.join(' ') === 'funnel --https=443 off')).toBe(true)
      expect(commands.some((c) => c.args[0] === 'serve')).toBe(false)
      expect(getRuntimePublicUrlOverride()).toBeNull()
      expect((await manager.getStatus(true)).state).toBe('stopped')
    } finally {
      await manager.dispose()
      await db.close()
    }
  })
})

describe('Admin remote-access routes, fresh-reauth, MFA/SSO safety gate, and audit hygiene', () => {
  let db: Db | undefined
  let app: FastifyInstance | undefined
  let savedKey: string | undefined

  beforeEach(() => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    resetRateLimits()
    setRuntimePublicUrlOverride(null)
  })

  afterEach(async () => {
    setRuntimePublicUrlOverride(null)
    const a = app
    const d = db
    app = undefined
    db = undefined
    if (a) await a.close()
    if (d) await d.close()
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
  })

  it('enforces instance-admin, fresh-reauth, MFA/SSO public exposure gate, and zero-secret audit trail', async () => {
    db = await createDb(':memory:')
    const children: FakeTunnelChild[] = []
    const manager = createRemoteAccessManager(db, {
      spawner: () => {
        const child = new FakeTunnelChild()
        children.push(child)
        queueMicrotask(() => {
          child.stderr.write('INF Registered tunnel connection connIndex=0\n')
        })
        return child
      },
      existsFn: (p) => p === '/opt/homebrew/bin/cloudflared',
      platform: 'darwin',
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
      commandRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })

    app = buildApp(db, {
      enforceLegalAcceptance: false,
      remoteAccess: manager,
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })
    await app.ready()

    const { admin, member } = await seedAdminAndMember(db)

    // 1. Anonymous rejected (401); non-admin member rejected (403).
    expect((await app.inject({ method: 'GET', url: '/api/admin/remote-access' })).statusCode).toBe(401)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/admin/remote-access',
          headers: { cookie: member.cookie },
        })
      ).statusCode,
    ).toBe(403)
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/admin/remote-access',
          headers: { cookie: member.cookie },
          payload: { mode: 'cloudflare_quick', enabled: false, password: TEST_PASSWORD },
        })
      ).statusCode,
    ).toBe(403)

    // 2. GET returns clean initial status with mfaOrSsoReady: false and no binaryPath leak.
    const initial = await app.inject({
      method: 'GET',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
    })
    expect(initial.statusCode).toBe(200)
    const initialJson = initial.json()
    expect(initialJson).toMatchObject({
      mode: 'none',
      enabled: false,
      state: 'stopped',
      configuredPublicUrl: null,
      livePublicUrl: null,
      hasCloudflareToken: false,
      allowWithoutMfa: false,
      mfaOrSsoReady: false,
      binaries: {
        cloudflared: { installed: true },
        tailscale: { installed: false, status: 'not_installed' },
      },
    })
    expect(initialJson.binaries.cloudflared.binaryPath).toBeUndefined()

    // 3. PUT without fresh reauth is rejected (401)!
    const noReauth = await app.inject({
      method: 'PUT',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
      payload: {
        mode: 'cloudflare_named',
        publicUrl: 'https://remote.example.com',
        cloudflareToken: FAKE_CF_TOKEN,
        enabled: true,
        allowWithoutMfa: true,
      },
    })
    expect(noReauth.statusCode).toBe(401)

    // 4. Public Exposure Safety Gate: without OIDC or TOTP (and without allowWithoutMfa), enabling is blocked (409)!
    const blockedNoMfa = await app.inject({
      method: 'PUT',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
      payload: {
        mode: 'cloudflare_named',
        publicUrl: 'https://remote.example.com',
        cloudflareToken: FAKE_CF_TOKEN,
        enabled: true,
        password: TEST_PASSWORD,
      },
    })
    expect(blockedNoMfa.statusCode).toBe(409)

    // 4b. Explicit allowWithoutMfa: true bypasses the gate cleanly (still requires fresh reauth!).
    const ackNoMfa = await app.inject({
      method: 'PUT',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
      payload: {
        mode: 'cloudflare_named',
        publicUrl: 'https://remote.example.com',
        cloudflareToken: FAKE_CF_TOKEN,
        enabled: false,
        allowWithoutMfa: true,
        password: TEST_PASSWORD,
      },
    })
    expect(ackNoMfa.statusCode).toBe(200)
    expect(ackNoMfa.json().allowWithoutMfa).toBe(true)

    // 5. Enabling TOTP on acting admin unlocks the safety gate even with allowWithoutMfa: false!
    const recovery = generateRecoveryCodes()
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, updated_at)
       VALUES ($1, 'v1.placeholder', 1, $2, $3)`,
      [admin.userId, JSON.stringify(recovery.hashes), nowIso()],
    )

    const enabledRes = await app.inject({
      method: 'PUT',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
      payload: {
        mode: 'cloudflare_named',
        publicUrl: 'https://remote.example.com',
        cloudflareToken: FAKE_CF_TOKEN,
        enabled: true,
        allowWithoutMfa: false,
        password: TEST_PASSWORD,
        totpCode: recovery.plaintext[0],
      },
    })
    expect(enabledRes.statusCode).toBe(200)
    const enabledBody = enabledRes.json()
    expect(enabledBody.mfaOrSsoReady).toBe(true)
    expect(enabledBody.hasCloudflareToken).toBe(true)
    expect(enabledBody.configuredPublicUrl).toBe('https://remote.example.com')
    expect(JSON.stringify(enabledBody)).not.toContain(FAKE_CF_TOKEN)

    await new Promise((r) => setTimeout(r, 20))
    const liveStatus = (
      await app.inject({
        method: 'GET',
        url: '/api/admin/remote-access',
        headers: { cookie: admin.cookie },
      })
    ).json()
    expect(liveStatus.state).toBe('connected')
    expect(liveStatus.livePublicUrl).toBe('https://remote.example.com')
    expect(getRuntimePublicUrlOverride()).toBe('https://remote.example.com')

    // 6. POST /stop requires fresh reauth (401), stops tunnel, clears live override.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/remote-access/stop',
          headers: { cookie: admin.cookie },
          payload: {},
        })
      ).statusCode,
    ).toBe(401)

    const stopRes = await app.inject({
      method: 'POST',
      url: '/api/admin/remote-access/stop',
      headers: { cookie: admin.cookie },
      payload: { password: TEST_PASSWORD, totpCode: recovery.plaintext[1] },
    })
    expect(stopRes.statusCode).toBe(200)
    expect(stopRes.json().state).toBe('stopped')
    expect(getRuntimePublicUrlOverride()).toBeNull()

    // 7. POST /start requires fresh reauth and restarts tunnel.
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/admin/remote-access/start',
      headers: { cookie: admin.cookie },
      payload: { password: TEST_PASSWORD, totpCode: recovery.plaintext[2] },
    })
    expect(startRes.statusCode).toBe(200)
    await new Promise((r) => setTimeout(r, 20))
    expect(getRuntimePublicUrlOverride()).toBe('https://remote.example.com')

    // 8. Verify audit_events logged all 3 actions with ZERO secrets!
    const audits = await db.all<{ action: string; metadata_json: string | null }>(
      `SELECT action, metadata_json FROM audit_events ORDER BY created_at ASC`,
    )
    const actions = audits.map((a) => a.action)
    expect(actions).toContain('remote_access.update')
    expect(actions).toContain('remote_access.stop')
    expect(actions).toContain('remote_access.start')
    const serializedAudit = JSON.stringify(audits)
    expect(serializedAudit).not.toContain(FAKE_CF_TOKEN)
    expect(serializedAudit).not.toContain(TEST_PASSWORD)
    expect(serializedAudit).not.toContain('eyJh')

    // 9. App close cleanly disposes child process and clears runtime PUBLIC_URL override.
    await app.close()
    app = undefined
    expect(getRuntimePublicUrlOverride()).toBeNull()
    expect(children[children.length - 1]!.killed).toBe(true)
  })

  it('auto-starts an enabled tunnel on hub boot when autoStartRemoteAccess is true and turns off Tailscale Funnel when switching modes', async () => {
    db = await createDb(':memory:')
    const tsCalls: string[] = []
    const spawned: FakeTunnelChild[] = []
    const tsRunner: TailscaleCommandRunner = async (_cmd, args) => {
      tsCalls.push(args.join(' '))
      if (args[0] === 'status') {
        return {
          code: 0,
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { DNSName: 'hub.tailnet.ts.net.', TailscaleIPs: ['100.64.0.1'], CapMap: { https: [] } },
          }),
          stderr: '',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    }

    await saveRemoteAccessConfig(db, {
      mode: 'tailscale_funnel',
      enabled: true,
      allowWithoutMfa: true,
    })

    const manager = createRemoteAccessManager(db, {
      spawner: () => {
        const child = new FakeTunnelChild()
        spawned.push(child)
        return child
      },
      existsFn: (p) => p === '/usr/bin/tailscale' || p === '/usr/local/bin/cloudflared',
      platform: 'linux',
      tailscaleRunner: tsRunner,
      commandRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })

    app = buildApp(db, {
      enforceLegalAcceptance: false,
      remoteAccess: manager,
      autoStartRemoteAccess: true,
      tailscaleRunner: tsRunner,
    })
    await app.ready()

    // Wait briefly for startIfEnabled() boot task to settle.
    const deadline = Date.now() + 1_000
    while (Date.now() < deadline && getRuntimePublicUrlOverride() === null) {
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(getRuntimePublicUrlOverride()).toBe('https://hub.tailnet.ts.net')

    const { admin } = await seedAdminAndMember(db)
    // Switching from tailscale_funnel to cloudflare_quick must turn off funnel first!
    const switched = await app.inject({
      method: 'PUT',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
      payload: {
        mode: 'cloudflare_quick',
        enabled: true,
        allowWithoutMfa: true,
        password: TEST_PASSWORD,
      },
    })
    expect(switched.statusCode).toBe(200)
    expect(tsCalls).toContain('funnel --https=443 off')
    expect(spawned).toHaveLength(1)
  })
})

describe('Chat resolveHubOrigin runtime PUBLIC_URL override wiring', () => {
  afterEach(() => {
    setRuntimePublicUrlOverride(null)
  })

  it('prefers setRuntimePublicUrlOverride over env.PUBLIC_URL and falls back cleanly when cleared', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PUBLIC_URL: 'https://static.example.com/subpath',
      PORT: '8787',
    }
    expect(resolveHubOrigin(baseEnv)).toBe('https://static.example.com')

    setRuntimePublicUrlOverride('https://tunnel.example.com')
    expect(resolveHubOrigin(baseEnv)).toBe('https://tunnel.example.com')
    expect(resolveHubOrigin({ PORT: '9090' })).toBe('https://tunnel.example.com')

    setRuntimePublicUrlOverride(null)
    expect(resolveHubOrigin(baseEnv)).toBe('https://static.example.com')
    expect(resolveHubOrigin({ PORT: '9090' })).toBe('http://127.0.0.1:9090')
  })
})

describe('v0.14.1 hardening fixes (#2, #3, #4, #8, #16, #17, #19)', () => {
  let db: Db | undefined
  let app: FastifyInstance | undefined
  let savedKey: string | undefined
  let savedPublicUrl: string | undefined
  let savedCookieSecure: string | undefined

  beforeEach(() => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    savedPublicUrl = process.env.PUBLIC_URL
    savedCookieSecure = process.env.COOKIE_SECURE
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    delete process.env.PUBLIC_URL
    delete process.env.COOKIE_SECURE
    resetRateLimits()
    setRuntimePublicUrlOverride(null)
  })

  afterEach(async () => {
    setRuntimePublicUrlOverride(null)
    const a = app
    const d = db
    app = undefined
    db = undefined
    if (a) await a.close()
    if (d) await d.close()
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
    if (savedPublicUrl === undefined) delete process.env.PUBLIC_URL
    else process.env.PUBLIC_URL = savedPublicUrl
    if (savedCookieSecure === undefined) delete process.env.COOKIE_SECURE
    else process.env.COOKIE_SECURE = savedCookieSecure
  })

  it('#19: rejects RFC 5737 TEST-NET CIDRs and scrubs padded JWT (=) tokens completely', () => {
    const testNetUrls = [
      'https://192.0.2.1',
      'https://192.0.2.254',
      'https://198.51.100.1',
      'https://198.51.100.42',
      'https://203.0.113.1',
      'https://203.0.113.99',
      'https://[::ffff:192.0.2.1]',
      'https://[::ffff:198.51.100.42]',
      'https://[::ffff:203.0.113.99]',
    ]
    for (const candidate of testNetUrls) {
      expect(() => validateHttpsPublicOrigin(candidate), candidate).toThrow()
    }

    const paddedToken = 'eyJhIjoiYWJjZGVmIn0=='
    const scrubbed = scrubRemoteAccessMessage(`tunnel failed token=${paddedToken} done`)
    expect(scrubbed).toBe('tunnel failed token=[redacted-token] done')
    expect(scrubbed).not.toContain('==')
    expect(scrubbed).not.toContain('eyJh')
  })

  it('#2: org_oidc_settings.issuer alone does NOT satisfy mfaOrSsoReady; real instance OIDC (issuer+clientId) is required', async () => {
    db = await createDb(':memory:')
    const manager = createRemoteAccessManager(db, {
      spawner: () => new FakeTunnelChild(),
      existsFn: (p) => p === '/opt/homebrew/bin/cloudflared',
      platform: 'darwin',
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
      commandRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })
    app = buildApp(db, {
      enforceLegalAcceptance: false,
      remoteAccess: manager,
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })
    await app.ready()

    const { orgId, admin } = await seedAdminAndMember(db)

    // Configure ONLY org_oidc_settings.issuer (an org issuer guard, NOT a working IdP).
    await db.run(
      `INSERT INTO org_oidc_settings (org_id, issuer, default_role, group_role_mapping_json, updated_at)
       VALUES ($1, $2, NULL, NULL, $3)`,
      [orgId, 'https://idp.example.com', nowIso()],
    )

    const statusWithOrgIssuerOnly = await app.inject({
      method: 'GET',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
    })
    expect(statusWithOrgIssuerOnly.statusCode).toBe(200)
    expect(statusWithOrgIssuerOnly.json().mfaOrSsoReady).toBe(false)

    // Must still be blocked (409) without allowWithoutMfa!
    const blocked = await app.inject({
      method: 'PUT',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
      payload: {
        mode: 'cloudflare_quick',
        enabled: true,
        password: TEST_PASSWORD,
      },
    })
    expect(blocked.statusCode).toBe(409)

    // Partial instance OIDC (issuer only, no clientId) is still NOT ready.
    await saveInstanceSettings(db, { oidc: { issuer: 'https://idp.example.com' } })
    const partialStatus = await app.inject({
      method: 'GET',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
    })
    expect(partialStatus.json().mfaOrSsoReady).toBe(false)

    // Complete instance OIDC (both issuer AND clientId) satisfies mfaOrSsoReady and unlocks PUT!
    await saveInstanceSettings(db, {
      oidc: { issuer: 'https://idp.example.com', clientId: 'morehelm-client' },
    })
    const readyStatus = await app.inject({
      method: 'GET',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
    })
    expect(readyStatus.json().mfaOrSsoReady).toBe(true)

    const allowed = await app.inject({
      method: 'PUT',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
      payload: {
        mode: 'cloudflare_quick',
        enabled: true,
        password: TEST_PASSWORD,
      },
    })
    expect(allowed.statusCode).toBe(200)
    expect(allowed.json().mfaOrSsoReady).toBe(true)
  })

  it('#3: per-request Secure cookies keep plain-HTTP loopback/LAN admins unlocked while live HTTPS tunnel stays Secure', async () => {
    db = await createDb(':memory:')
    app = buildApp(db, {
      enforceLegalAcceptance: false,
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })
    await app.ready()

    await seedAdminAndMember(db)
    process.env.PUBLIC_URL = 'http://127.0.0.1:8787'
    setRuntimePublicUrlOverride('https://tunnel.example.com')

    const readCookies = (header: string | string[] | undefined): string[] =>
      Array.isArray(header) ? header : header ? [header] : []

    // 1. Plain-HTTP loopback request -> CSRF & session cookies MUST NOT carry Secure!
    const loopbackCsrf = await app.inject({
      method: 'GET',
      url: '/api/auth/csrf',
      headers: { host: '127.0.0.1:8787' },
    })
    expect(loopbackCsrf.statusCode).toBe(200)
    expect(readCookies(loopbackCsrf.headers['set-cookie']).join('\n')).not.toMatch(/;\s*Secure\b/i)

    const loopbackLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host: '127.0.0.1:8787' },
      payload: { email: 'alice@example.com', password: TEST_PASSWORD },
    })
    expect(loopbackLogin.statusCode).toBe(200)
    expect(readCookies(loopbackLogin.headers['set-cookie']).join('\n')).not.toMatch(/;\s*Secure\b/i)

    // 2. Plain-HTTP LAN request -> CSRF & session cookies MUST NOT carry Secure!
    const lanCsrf = await app.inject({
      method: 'GET',
      url: '/api/auth/csrf',
      headers: { host: '192.168.1.50:8787' },
    })
    expect(lanCsrf.statusCode).toBe(200)
    expect(readCookies(lanCsrf.headers['set-cookie']).join('\n')).not.toMatch(/;\s*Secure\b/i)

    const lanLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host: '192.168.1.50:8787' },
      payload: { email: 'alice@example.com', password: TEST_PASSWORD },
    })
    expect(lanLogin.statusCode).toBe(200)
    expect(readCookies(lanLogin.headers['set-cookie']).join('\n')).not.toMatch(/;\s*Secure\b/i)

    // 3. Request arriving via the active HTTPS tunnel Host -> MUST carry Secure!
    const tunnelCsrf = await app.inject({
      method: 'GET',
      url: '/api/auth/csrf',
      headers: { host: 'tunnel.example.com' },
    })
    expect(tunnelCsrf.statusCode).toBe(200)
    expect(readCookies(tunnelCsrf.headers['set-cookie']).join('\n')).toMatch(/;\s*Secure\b/i)

    const tunnelLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host: 'tunnel.example.com' },
      payload: { email: 'alice@example.com', password: TEST_PASSWORD },
    })
    expect(tunnelLogin.statusCode).toBe(200)
    expect(readCookies(tunnelLogin.headers['set-cookie']).join('\n')).toMatch(/;\s*Secure\b/i)

    // 4. Plain-HTTP loopback logout clears cookies WITHOUT Secure while tunnel override is active.
    const loopbackLogout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: {
        host: '127.0.0.1:8787',
        cookie: 'oc_ui_session=abc',
      },
    })
    expect(loopbackLogout.statusCode).toBe(200)
    expect(readCookies(loopbackLogout.headers['set-cookie']).join('\n')).not.toMatch(/;\s*Secure\b/i)

    // 5. Direct helper checks: protocol === 'https', host/port normalization, and COOKIE_SECURE=1.
    const httpsReq = {
      protocol: 'https',
      host: '127.0.0.1:8787',
      headers: { host: '127.0.0.1:8787' },
    } as unknown as FastifyRequest
    const httpLoopbackReq = {
      protocol: 'http',
      host: '127.0.0.1:8787',
      headers: { host: '127.0.0.1:8787' },
    } as unknown as FastifyRequest
    const upperPort443Req = {
      protocol: 'http',
      host: 'TUNNEL.EXAMPLE.COM:443',
      headers: { host: 'TUNNEL.EXAMPLE.COM:443' },
    } as unknown as FastifyRequest
    expect(isSessionCookieSecure(process.env, httpsReq)).toBe(true)
    expect(isSessionCookieSecure(process.env, httpLoopbackReq)).toBe(false)
    expect(isSessionCookieSecure(process.env, upperPort443Req)).toBe(true)
    expect(isSessionCookieSecure({ ...process.env, COOKIE_SECURE: '1' }, httpLoopbackReq)).toBe(true)
    expect(isRequestToHttpsOrigin(upperPort443Req, 'https://tunnel.example.com')).toBe(true)
    expect(isRequestToHttpsOrigin(httpLoopbackReq, 'https://tunnel.example.com')).toBe(false)
  })

  it('#4: concurrent stop() during start() aborts cloudflared spawn and immediately tears down Tailscale Funnel', async () => {
    db = await createDb(':memory:')

    // 4a. cloudflare_quick: stop() arrives while detectCloudflared() is awaiting commandRunner -> 0 spawns!
    let resolveDetect!: (val: { code: number; stdout: string; stderr: string }) => void
    let detectStarted!: () => void
    const detectEntered = new Promise<void>((r) => {
      detectStarted = r
    })
    let detectCalls = 0
    const cfSpawned: FakeTunnelChild[] = []
    const cfManager = createRemoteAccessManager(db, {
      spawner: () => {
        const child = new FakeTunnelChild()
        cfSpawned.push(child)
        return child
      },
      existsFn: () => false,
      platform: 'linux',
      commandRunner: () => {
        detectCalls += 1
        if (detectCalls === 1) {
          detectStarted()
          return new Promise((resolve) => {
            resolveDetect = resolve
          })
        }
        return Promise.resolve({ code: 0, stdout: 'cloudflared version 2026.1.0', stderr: '' })
      },
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })

    await saveRemoteAccessConfig(db, {
      mode: 'cloudflare_quick',
      enabled: true,
      allowWithoutMfa: true,
    })
    const startPromise = cfManager.start()
    await detectEntered
    await cfManager.stop()
    resolveDetect({ code: 0, stdout: 'cloudflared version 2026.1.0', stderr: '' })
    await startPromise
    expect(cfSpawned).toHaveLength(0)
    expect((await cfManager.getStatus(true)).state).toBe('stopped')
    await cfManager.dispose()

    // 4a-ii. cloudflare_named: stop() arrives while loadDecryptedCloudflareToken() is pending -> 0 spawns!
    await saveRemoteAccessConfig(db, {
      mode: 'cloudflare_named',
      publicUrl: 'https://race.example.com',
      cloudflareToken: FAKE_CF_TOKEN,
      enabled: true,
      allowWithoutMfa: true,
    })
    let tokenGateEnteredResolve!: () => void
    const tokenGateEntered = new Promise<void>((r) => {
      tokenGateEnteredResolve = r
    })
    let releaseTokenGate!: () => void
    const tokenGateRelease = new Promise<void>((r) => {
      releaseTokenGate = r
    })
    const origGet = db.get.bind(db)
    let tokenReads = 0
    const gatedDb: Db = {
      ...db,
      get: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
        if (Array.isArray(params) && params[0] === SETTING_KEYS.remoteAccessCloudflareToken) {
          tokenReads += 1
          // 1st read is loadRemoteAccessConfig(); 2nd read is loadDecryptedCloudflareToken() after runGen is set.
          if (tokenReads === 2) {
            tokenGateEnteredResolve()
            await tokenGateRelease
          }
        }
        return origGet<T>(sql, params)
      },
    }
    const namedSpawned: FakeTunnelChild[] = []
    const namedManager = createRemoteAccessManager(gatedDb, {
      spawner: () => {
        const child = new FakeTunnelChild()
        namedSpawned.push(child)
        return child
      },
      existsFn: (p) => p === '/opt/homebrew/bin/cloudflared',
      platform: 'darwin',
      commandRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })
    const namedStartPromise = namedManager.start()
    await tokenGateEntered
    await namedManager.stop()
    releaseTokenGate()
    await namedStartPromise
    expect(namedSpawned).toHaveLength(0)
    expect((await namedManager.getStatus(true)).state).toBe('stopped')
    await namedManager.dispose()

    // 4b. tailscale_funnel: stop() arrives while `tailscale funnel --bg` is in flight -> immediately runs `funnel --https=443 off`!
    const tsCalls: string[] = []
    let funnelBgEnteredResolve!: () => void
    const funnelBgEntered = new Promise<void>((r) => {
      funnelBgEnteredResolve = r
    })
    let resolveFunnelBg!: (val: { code: number; stdout: string; stderr: string }) => void
    const tsManager = createRemoteAccessManager(db, {
      existsFn: (p) => p === '/usr/bin/tailscale',
      platform: 'linux',
      env: { ...process.env, PORT: '8787' },
      commandRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
      tailscaleRunner: async (_cmd, args) => {
        const joined = args.join(' ')
        tsCalls.push(joined)
        if (args[0] === 'status') {
          return {
            code: 0,
            stdout: JSON.stringify({
              BackendState: 'Running',
              Self: {
                DNSName: 'hub.tailnet.ts.net.',
                TailscaleIPs: ['100.64.0.1'],
                CapMap: { https: [] },
              },
            }),
            stderr: '',
          }
        }
        if (args[0] === 'funnel' && args[1] === '--bg') {
          funnelBgEnteredResolve()
          return new Promise((resolve) => {
            resolveFunnelBg = resolve
          })
        }
        return { code: 0, stdout: '', stderr: '' }
      },
    })

    await saveRemoteAccessConfig(db, {
      mode: 'tailscale_funnel',
      enabled: true,
      allowWithoutMfa: true,
    })
    const tsStartPromise = tsManager.start()
    await funnelBgEntered
    const stopPromise = tsManager.stop()
    await stopPromise
    const callsBeforeResolve = tsCalls.length
    resolveFunnelBg({ code: 0, stdout: '', stderr: '' })
    await tsStartPromise

    // After `--bg` resolved post-stop, manager MUST immediately run `funnel --https=443 off`!
    expect(tsCalls.slice(callsBeforeResolve)).toContain('funnel --https=443 off')
    expect(getRuntimePublicUrlOverride()).toBeNull()
    expect((await tsManager.getStatus(true)).state).toBe('stopped')
    await tsManager.dispose()
  })

  it('#8 and #16: failed start rolls back enabled=false with secret-free failure audit, stop() clears lastError, and hints strip backticks', async () => {
    db = await createDb(':memory:')

    // #16: install hints have ZERO backticks on all platforms.
    for (const plat of ['darwin', 'win32', 'linux'] as const) {
      const m = createRemoteAccessManager(db, {
        existsFn: () => false,
        platform: plat,
        commandRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
        tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
      })
      const st = await m.getStatus(false)
      expect(st.binaries.cloudflared.hint).not.toContain('`')
      await m.dispose()
    }

    const manager = createRemoteAccessManager(db, {
      existsFn: () => false,
      platform: 'darwin',
      commandRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })
    app = buildApp(db, {
      enforceLegalAcceptance: false,
      remoteAccess: manager,
      tailscaleRunner: async () => ({ code: 127, stdout: '', stderr: '' }),
    })
    await app.ready()

    const { admin } = await seedAdminAndMember(db)

    // #8a: PUT with enabled=true when cloudflared is missing -> 409, DB rolled back to enabled=false, failure audited!
    const failedPut = await app.inject({
      method: 'PUT',
      url: '/api/admin/remote-access',
      headers: { cookie: admin.cookie },
      payload: {
        mode: 'cloudflare_named',
        publicUrl: 'https://fail.example.com',
        cloudflareToken: FAKE_CF_TOKEN,
        enabled: true,
        allowWithoutMfa: true,
        password: TEST_PASSWORD,
      },
    })
    expect(failedPut.statusCode).toBe(409)

    const storedAfterPut = await loadRemoteAccessConfig(db)
    expect(storedAfterPut.config.enabled).toBe(false)
    expect(storedAfterPut.config.mode).toBe('cloudflare_named')
    expect(storedAfterPut.hasCloudflareToken).toBe(true)

    // Status currently has lastError populated from the failed start.
    const statusErr = (
      await app.inject({
        method: 'GET',
        url: '/api/admin/remote-access',
        headers: { cookie: admin.cookie },
      })
    ).json()
    expect(statusErr.lastError).toBeTruthy()
    expect(statusErr.lastError).not.toContain('`')

    // #8b: POST /start on broken config -> 409, DB still rolled back to enabled=false, failure audited!
    const failedStart = await app.inject({
      method: 'POST',
      url: '/api/admin/remote-access/start',
      headers: { cookie: admin.cookie },
      payload: { password: TEST_PASSWORD },
    })
    expect(failedStart.statusCode).toBe(409)
    expect((await loadRemoteAccessConfig(db)).config.enabled).toBe(false)

    // Verify failure audits recorded with outcome='failed' and ZERO leaked secrets!
    const audits = await db.all<{ action: string; metadata_json: string | null }>(
      `SELECT action, metadata_json FROM audit_events WHERE action IN ('remote_access.update', 'remote_access.start') ORDER BY created_at ASC`,
    )
    expect(audits.length).toBeGreaterThanOrEqual(2)
    const parsedAudits = audits.map((a) => ({
      action: a.action,
      meta: a.metadata_json ? (JSON.parse(a.metadata_json) as Record<string, unknown>) : {},
    }))
    expect(
      parsedAudits.some((a) => a.action === 'remote_access.update' && a.meta.outcome === 'failed'),
    ).toBe(true)
    expect(
      parsedAudits.some((a) => a.action === 'remote_access.start' && a.meta.outcome === 'failed'),
    ).toBe(true)
    const serialized = JSON.stringify(audits)
    expect(serialized).not.toContain(FAKE_CF_TOKEN)
    expect(serialized).not.toContain(TEST_PASSWORD)
    expect(serialized).not.toContain('eyJh')

    // #16: stop() clears lastError back to null!
    const stopRes = await app.inject({
      method: 'POST',
      url: '/api/admin/remote-access/stop',
      headers: { cookie: admin.cookie },
      payload: { password: TEST_PASSWORD },
    })
    expect(stopRes.statusCode).toBe(200)
    expect(stopRes.json().lastError).toBeNull()
    expect(stopRes.json().state).toBe('stopped')
  })

  it('#17: RemoteAccessPanel renders inline field errors for URL/token and scrolls errors into view', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const panelPath = resolve(here, '../../web/src/components/RemoteAccessPanel.tsx')
    const src = readFileSync(panelPath, 'utf8')
    expect(src).toContain('publicUrlError')
    expect(src).toContain('tokenError')
    expect(src).toContain('ui-field-error')
    expect(src).toContain('remote-access-public-url-error')
    expect(src).toContain('remote-access-cf-token-error')
    expect(src).toContain('actionErrorRef')
    expect(src).toContain('scrollIntoView')
  })
})
