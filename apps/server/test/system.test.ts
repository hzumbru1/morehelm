/**
 * Instance-admin system status + image-pull tests (Scope A).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth and system routes directly onto a Fastify instance. Every host
 * command goes through a fake {@link CommandRunner} that records the exact
 * argv, so these tests are hermetic: no docker daemon and no tailscale.
 *
 * Covered:
 *  - `GET /api/admin/system`: instance-admin RBAC (401 anonymous, 403 any other
 *    account), app version from package.json, Node version, effective
 *    OpenChamber image + source (`settings` / `env` / `default`), docker and
 *    tailscale availability probes, and the `postgres`/`pglite` database label;
 *  - `POST /api/admin/system/pull`: pulls the effective image when the body is
 *    empty, pulls and validates an explicit image, `503` when docker is
 *    unavailable, `502` on a failed pull (exit code only, no raw output) and
 *    never restarts/stops a container;
 *  - the `system.image_pull` audit event (image reference only, no secrets) and
 *    that a missing docker/denied caller writes no audit row.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import {
  OPENCHAMBER_CONTAINER_PORT,
  OPENCHAMBER_IMAGE,
  OPENCHAMBER_VOLUME_MOUNTS,
  OpenChamberProvisioner,
  ProvisioningError,
  volumeName,
} from '../src/openchamber-provisioner.js'
import type {
  CommandOutcome,
  CommandRunner,
  ProvisionerOptions,
} from '../src/openchamber-provisioner.js'
import { buildApp } from '../src/app.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import {
  ADMIN_SYSTEM_PATH,
  ADMIN_SYSTEM_PULL_PATH,
  ADMIN_SYSTEM_RESTART_PATH,
  SYSTEM_PULL_TIMEOUT_MS,
  registerSystemRoutes,
  resolveAppVersion,
  type AdminSystemInfo,
  type SystemRouteOptions,
} from '../src/routes/system.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

/** Release version from the repo root package.json (what the endpoint reports). */
const ROOT_PACKAGE_VERSION = (
  JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
    version: string
  }
).version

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

interface ApiResult<T> {
  status: number
  body: T
  raw: string
}

interface ErrorBody {
  error?: string
}

interface AuditRow {
  action: string
  org_id: string
  actor_user_id: string | null
  target_type: string | null
  metadata_json: string | null
}

/* ------------------------------------------------------------------------- */
/* Fake host command runner                                                  */
/* ------------------------------------------------------------------------- */

interface HostCall {
  command: string
  args: string[]
  /** `command` + args, joined with spaces — handy for terse assertions. */
  line: string
}

type FakeHandler = (command: string, args: string[]) => CommandOutcome | undefined

interface FakeHost {
  calls: HostCall[]
  runner: CommandRunner
  /** Every recorded command line (`docker pull …`), in order. */
  lines(): string[]
  /** Calls made to the docker executable. */
  dockerCalls(): HostCall[]
  /** Recorded `docker pull` calls only. */
  pullCalls(): HostCall[]
}

/** Default fake host: every host command succeeds (daemon reachable, pull ok). */
function createFakeHost(handler: FakeHandler = () => undefined): FakeHost {
  const calls: HostCall[] = []
  const runner: CommandRunner = async (command, args) => {
    const argv = [...args]
    calls.push({ command, args: argv, line: [command, ...argv].join(' ') })
    return handler(command, argv) ?? { code: 0, stdout: '', stderr: '' }
  }
  return {
    calls,
    runner,
    lines: () => calls.map((call) => call.line),
    dockerCalls: () => calls.filter((call) => call.command === 'docker'),
    pullCalls: () => calls.filter((call) => call.command === 'docker' && call.args[0] === 'pull'),
  }
}

/* ------------------------------------------------------------------------- */
/* App + user helpers                                                        */
/* ------------------------------------------------------------------------- */

async function buildSystemTestApp(
  db: Db,
  host: FakeHost,
  options: SystemRouteOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerSystemRoutes(app, db, {
    runner: host.runner,
    dockerBin: 'docker',
    tailscaleBin: 'tailscale',
    ...options,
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
    payload: { email, password: 'password123454', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email: body.user.email, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function getSystem(app: FastifyInstance, user?: TestUser): Promise<ApiResult<AdminSystemInfo & ErrorBody>> {
  const res = await app.inject({
    method: 'GET',
    url: ADMIN_SYSTEM_PATH,
    headers: user ? { cookie: user.cookie } : undefined,
  })
  return {
    status: res.statusCode,
    body: res.json() as AdminSystemInfo & ErrorBody,
    raw: res.body,
  }
}

async function pullImage(
  app: FastifyInstance,
  user?: TestUser,
  payload?: unknown,
): Promise<ApiResult<{ ok?: boolean; image?: string } & ErrorBody>> {
  const res = await app.inject({
    method: 'POST',
    url: ADMIN_SYSTEM_PULL_PATH,
    headers: user
      ? { cookie: user.cookie, 'content-type': 'application/json' }
      : { 'content-type': 'application/json' },
    payload: payload === undefined ? undefined : JSON.stringify(payload),
  })
  return {
    status: res.statusCode,
    body: res.json() as { ok?: boolean; image?: string } & ErrorBody,
    raw: res.body,
  }
}

/** Write one instance setting row directly (as the settings route would). */
async function seedSetting(db: Db, key: string, value: unknown): Promise<void> {
  await db.run(
    `INSERT INTO instance_settings (key, value_json, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
    [key, JSON.stringify(value), '2024-01-01T00:00:00.000Z'],
  )
}

/** `system.*` audit rows for one org (oldest first). */
function systemAuditRows(db: Db, orgId: string): Promise<AuditRow[]> {
  return db.all<AuditRow>(
    `SELECT action, org_id, actor_user_id, target_type, metadata_json
       FROM audit_events
      WHERE org_id = $1 AND action LIKE 'system.%'
      ORDER BY created_at ASC`,
    [orgId],
  )
}

/** Env vars this suite reads; restored after the suite and cleared per test. */
const SYSTEM_ENV_NAMES = [
  'DATABASE_URL',
  'OPENCHAMBER_IMAGE',
  INSTANCE_SECRET_KEY_ENV,
  ALLOW_REGISTRATION_ENV,
] as const

/**
 * Fixed 32-byte test key: this suite provisions through the real app factory,
 * and provisioning now seals the generated OpenChamber UI password for the
 * one-click open hand-off (missing key -> 503 before docker).
 */
const TEST_INSTANCE_SECRET_KEY =
  'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899'

describe('instance system status + image pull', () => {
  let db: Db
  let app: FastifyInstance
  let host: FakeHost
  let admin: TestUser
  let savedEnv: Map<string, string | undefined>

  beforeAll(() => {
    savedEnv = new Map(SYSTEM_ENV_NAMES.map((name) => [name, process.env[name]]))
  })

  afterAll(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  beforeEach(async () => {
    for (const name of SYSTEM_ENV_NAMES) delete process.env[name]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
    host = createFakeHost()
    app = await buildSystemTestApp(db, host)
    admin = await registerUser(app, 'system-admin@example.com', 'System Admin')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    for (const name of SYSTEM_ENV_NAMES) delete process.env[name]
  })

  /* ----------------------------------------------------------------------- */
  /* RBAC                                                                    */
  /* ----------------------------------------------------------------------- */

  it('is instance-admin only: anonymous is 401 and another account is 403', async () => {
    const anonymousGet = await getSystem(app)
    expect(anonymousGet.status).toBe(401)
    const anonymousPull = await pullImage(app, undefined, {})
    expect(anonymousPull.status).toBe(401)

    const other = await registerUser(app, 'not-admin@example.com', 'Not Admin')
    const forbiddenGet = await getSystem(app, other)
    expect(forbiddenGet.status).toBe(403)
    expect(forbiddenGet.body.error).toContain('instance admin')
    const forbiddenPull = await pullImage(app, other, { image: 'ghcr.io/acme/oc:1' })
    expect(forbiddenPull.status).toBe(403)
    expect(forbiddenPull.body.error).toContain('instance admin')

    // Refused before any host probe or pull.
    expect(host.calls).toHaveLength(0)
    expect(await systemAuditRows(db, admin.orgId)).toEqual([])
  })

  /* ----------------------------------------------------------------------- */
  /* GET /api/admin/system                                                  */
  /* ----------------------------------------------------------------------- */

  it('reports app/runtime versions, the image and its source, host availability and the database', async () => {
    const res = await getSystem(app, admin)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      version: ROOT_PACKAGE_VERSION,
      nodeVersion: process.version,
      openChamberImage: OPENCHAMBER_IMAGE,
      openChamberImageSource: 'default',
      dockerAvailable: true,
      tailscaleAvailable: true,
      database: 'pglite',
      // No upgrade check has run yet in this test (see operations.test.ts).
      upgradeCheck: null,
      // The test app binds no socket and HOST is unset (loopback default):
      // no plain-HTTP exposure warning.
      plainHttpWarning: null,
      deploymentMode: 'native',
      containerNotice: null,
    })
    // Exactly the documented fields: nothing secret and no settings payload.
    expect(Object.keys(res.body).sort()).toEqual([
      'containerNotice',
      'database',
      'deploymentMode',
      'dockerAvailable',
      'nodeVersion',
      'openChamberImage',
      'openChamberImageSource',
      'plainHttpWarning',
      'tailscaleAvailable',
      'upgradeCheck',
      'version',
    ])
    expect(res.raw).not.toMatch(/clientSecret|password|token/i)

    // Availability is one short probe per host tool.
    expect(host.lines()).toEqual([
      'docker version --format {{.Server.Version}}',
      'tailscale version',
    ])
  })

  it('reports the effective image and where it came from (settings > env > default)', async () => {
    expect((await getSystem(app, admin)).body.openChamberImageSource).toBe('default')

    process.env.OPENCHAMBER_IMAGE = 'ghcr.io/acme/env-chamber:1'
    const fromEnv = await getSystem(app, admin)
    expect(fromEnv.body.openChamberImage).toBe('ghcr.io/acme/env-chamber:1')
    expect(fromEnv.body.openChamberImageSource).toBe('env')

    await seedSetting(db, 'openchamberImage', 'ghcr.io/acme/oc:2.0.0')
    const fromSettings = await getSystem(app, admin)
    expect(fromSettings.body.openChamberImage).toBe('ghcr.io/acme/oc:2.0.0')
    expect(fromSettings.body.openChamberImageSource).toBe('settings')

    // A hand-edited invalid row is ignored and the env value applies again.
    await seedSetting(db, 'openchamberImage', 'not a valid image!')
    const invalidStored = await getSystem(app, admin)
    expect(invalidStored.body.openChamberImage).toBe('ghcr.io/acme/env-chamber:1')
    expect(invalidStored.body.openChamberImageSource).toBe('env')
  })

  it('reports docker and tailscale as unavailable when their probes fail', async () => {
    host = createFakeHost((command, args) => {
      if (command === 'docker' && args[0] === 'version') {
        return { code: 127, stdout: '', stderr: 'docker: command not found' }
      }
      if (command === 'tailscale' && args[0] === 'version') {
        return { code: 1, stdout: '', stderr: 'tailscale is not running' }
      }
      return undefined
    })
    await app.close()
    app = await buildSystemTestApp(db, host)

    const res = await getSystem(app, admin)
    expect(res.status).toBe(200)
    expect(res.body.dockerAvailable).toBe(false)
    expect(res.body.tailscaleAvailable).toBe(false)
  })

  it('reports postgres when DATABASE_URL selects the pg driver', async () => {
    process.env.DATABASE_URL = 'postgres://overseeker:secret@localhost:5432/overseeker'
    await app.close()
    app = await buildSystemTestApp(db, host)

    const res = await getSystem(app, admin)
    expect(res.status).toBe(200)
    expect(res.body.database).toBe('postgres')
    // The URL (and any credentials in it) is never echoed back.
    expect(res.raw).not.toContain('secret')
    expect(res.raw).not.toContain('postgres://')
  })

  it('resolves the app version from package.json (and honours an injected version)', async () => {
    expect(resolveAppVersion()).toBe(ROOT_PACKAGE_VERSION)

    await app.close()
    app = await buildSystemTestApp(db, host, { version: '9.9.9-test' })
    expect((await getSystem(app, admin)).body.version).toBe('9.9.9-test')
  })

  /* ----------------------------------------------------------------------- */
  /* POST /api/admin/system/pull                                            */
  /* ----------------------------------------------------------------------- */

  it('pulls the effective image when the body is empty and audits it', async () => {
    await seedSetting(db, 'openchamberImage', 'ghcr.io/acme/oc:2.0.0')

    const res = await pullImage(app, admin, {})
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, image: 'ghcr.io/acme/oc:2.0.0' })

    const pulls = host.pullCalls()
    expect(pulls).toHaveLength(1)
    expect(pulls[0]?.args).toEqual(['pull', 'ghcr.io/acme/oc:2.0.0'])
    // A pull must never restart/stop/recreate a running workspace container.
    const dockerCommands = host.dockerCalls().map((call) => call.args[0])
    expect(dockerCommands).not.toContain('restart')
    expect(dockerCommands).not.toContain('stop')
    expect(dockerCommands).not.toContain('rm')
    expect(host.lines()).not.toContain(`docker run`)
    expect(host.lines().some((line) => line.includes('tailscale serve'))).toBe(false)

    const audits = await systemAuditRows(db, admin.orgId)
    expect(audits.map((row) => row.action)).toEqual([AUDIT_ACTIONS.systemImagePull])
    expect(audits[0]).toMatchObject({
      org_id: admin.orgId,
      actor_user_id: admin.id,
      target_type: 'instance',
    })
    expect(JSON.parse(audits[0]?.metadata_json ?? 'null')).toEqual({
      image: 'ghcr.io/acme/oc:2.0.0',
    })
    expect(res.raw).not.toMatch(/password|token|secret/i)
  })

  it('pulls an explicitly requested image and validates the reference', async () => {
    const res = await pullImage(app, admin, { image: ' ghcr.io/acme/other:3 ' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, image: 'ghcr.io/acme/other:3' })
    expect(host.pullCalls().map((call) => call.args)).toEqual([['pull', 'ghcr.io/acme/other:3']])

    for (const invalid of ['bad image!', 'x'.repeat(201), 42]) {
      const rejected = await pullImage(app, admin, { image: invalid })
      expect(rejected.status, JSON.stringify(invalid)).toBe(400)
      expect(rejected.body.error).toContain('container image')
    }
    // Invalid requests are rejected before the docker probe or pull: only the
    // one valid request probed docker and pulled.
    expect(host.pullCalls()).toHaveLength(1)
    expect(host.dockerCalls().filter((call) => call.args[0] === 'version')).toHaveLength(1)
  })

  it('returns 503 without pulling when docker is unavailable', async () => {
    host = createFakeHost((command, args) =>
      command === 'docker' && args[0] === 'version'
        ? { code: 127, stdout: '', stderr: 'docker: command not found' }
        : undefined,
    )
    await app.close()
    app = await buildSystemTestApp(db, host)

    const res = await pullImage(app, admin, { image: 'ghcr.io/acme/oc:2.0.0' })
    expect(res.status).toBe(503)
    expect(res.body.error).toContain('docker is not available')
    expect(host.pullCalls()).toHaveLength(0)
    expect(await systemAuditRows(db, admin.orgId)).toEqual([])
  })

  it('returns 502 on a failed pull, reporting only the exit code, with no audit', async () => {
    host = createFakeHost((command, args) =>
      command === 'docker' && args[0] === 'pull'
        ? {
            code: 125,
            stdout: '',
            stderr: 'unauthorized: registry-token=super-secret-token',
          }
        : undefined,
    )
    await app.close()
    app = await buildSystemTestApp(db, host)

    const res = await pullImage(app, admin, { image: 'ghcr.io/acme/oc:2.0.0' })
    expect(res.status).toBe(502)
    expect(res.body.error).toContain('docker exit 125')
    expect(res.body.error).not.toContain('super-secret-token')
    expect(res.raw).not.toContain('super-secret-token')
    expect(await systemAuditRows(db, admin.orgId)).toEqual([])
  })

  it('uses a 120 s timeout for docker pull', () => {
    expect(SYSTEM_PULL_TIMEOUT_MS).toBe(120_000)
  })
})

/* ------------------------------------------------------------------------- */
/* Provisioning image wiring                                                 */
/* ------------------------------------------------------------------------- */

/** The image argument of the last recorded `docker run` argv. */
function lastDockerRunImage(host: FakeHost): string {
  const runs = host.dockerCalls().filter((call) => call.args[0] === 'run')
  const last = runs[runs.length - 1]
  return last ? (last.args[last.args.length - 1] ?? '') : ''
}

describe('provisioning image wiring', () => {
  let db: Db
  let app: FastifyInstance
  let host: FakeHost
  let admin: TestUser
  let savedEnv: Map<string, string | undefined>

  async function buildProvisionApp(
    host: FakeHost,
    options: ProvisionerOptions = {},
  ): Promise<FastifyInstance> {
    // The real application factory, with one provisioner built on the fake host
    // runner (explicit ports/DNS keep it hermetic). This proves app.ts's own
    // workspace + provisioning wiring, not just the route modules in isolation.
    const provisioner = new OpenChamberProvisioner({
      runner: host.runner,
      dockerBin: 'docker',
      tailscaleBin: 'tailscale',
      tailnetDns: 'tail-test.ts.net',
      httpPort: 3100,
      httpsPort: 8544,
      generatePassword: () => 'test-password-0123456789012345678901234567890',
      ...options,
    })
    const instance = buildApp(db, { provisioner })
    await instance.ready()
    return instance
  }

  async function provision(name: string): Promise<ApiResult<{ workspace?: { id: string }; error?: string }>> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workspaces/provision',
      headers: { cookie: admin.cookie },
      payload: { name },
    })
    return {
      status: res.statusCode,
      body: res.json() as { workspace?: { id: string }; error?: string },
      raw: res.body,
    }
  }

  beforeAll(() => {
    savedEnv = new Map(SYSTEM_ENV_NAMES.map((name) => [name, process.env[name]]))
  })

  afterAll(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  beforeEach(async () => {
    for (const name of SYSTEM_ENV_NAMES) delete process.env[name]
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
    resetRateLimits()
    db = await createTestDb()
    host = createFakeHost()
    app = await buildProvisionApp(host)
    admin = await registerUser(app, 'provision-admin@example.com', 'Provision Admin')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    for (const name of SYSTEM_ENV_NAMES) delete process.env[name]
  })

  it('runs docker with the stored Settings → Instance image, then the env fallback, then the default', async () => {
    // No setting and no env: the built-in default image is used (unchanged).
    const first = await provision('Default image')
    expect(first.status).toBe(200)
    expect(lastDockerRunImage(host)).toBe(OPENCHAMBER_IMAGE)

    // A saved image is resolved per request and passed into the provisioner.
    await seedSetting(db, 'openchamberImage', 'ghcr.io/acme/oc:2.0.0')
    const saved = await provision('Saved image')
    expect(saved.status).toBe(200)
    expect(lastDockerRunImage(host)).toBe('ghcr.io/acme/oc:2.0.0')

    // Clearing the saved image falls back to OPENCHAMBER_IMAGE.
    await db.run('DELETE FROM instance_settings WHERE key = $1', ['openchamberImage'])
    process.env.OPENCHAMBER_IMAGE = 'ghcr.io/acme/env-chamber:1'
    const fromEnv = await provision('Env image')
    expect(fromEnv.status).toBe(200)
    expect(lastDockerRunImage(host)).toBe('ghcr.io/acme/env-chamber:1')

    // The password is still returned once and never appears in the row.
    const password = fromEnv.raw.includes('"password":"')
      ? (JSON.parse(fromEnv.raw) as { password: string }).password
      : ''
    expect(password.length).toBeGreaterThanOrEqual(43)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE url LIKE $1', ['%tail-test%'])).toBeTruthy()
    expect(JSON.stringify(await db.all('SELECT * FROM workspaces'))).not.toContain(password)
  })
})

/* ------------------------------------------------------------------------- */
/* Provisioner recreate (used by POST /api/admin/system/update)              */
/* ------------------------------------------------------------------------- */

/**
 * `OpenChamberProvisioner.recreate()` is the in-place upgrade behind
 * `POST /api/admin/system/update`: remove a workspace's container and re-run it
 * with the same name, loopback port mapping, password and four named volumes,
 * only changing the image. These hermetic tests pin the exact argv, the
 * tolerated missing container, the failure paths and the promise that Tailscale
 * and the data volumes are left alone.
 */
describe('OpenChamberProvisioner.recreate', () => {
  const instance = {
    containerName: 'overseeker-oc-acme-ws1',
    httpPort: 3107,
    httpsPort: 8544,
  }
  const password = 'ui-password-0123456789abcdef'
  const image = 'ghcr.io/acme/oc:2.0.0'
  const previousImage = 'ghcr.io/acme/oc:1.0.0'

  function inspectedContainer(
    env: string[] = [`OPENCHAMBER_UI_PASSWORD=inspected-old-password`],
    volumes: string[] = OPENCHAMBER_VOLUME_MOUNTS.map(
      (volume) => `${volumeName(instance.containerName, volume.suffix)}:${volume.target}`,
    ),
  ): string {
    return JSON.stringify([
      {
        Image: previousImage,
        Config: { Image: 'ghcr.io/acme/oc:latest', Env: env },
        HostConfig: { Binds: volumes },
      },
    ])
  }

  function createRecreateHost(handler: FakeHandler = () => undefined): FakeHost {
    return createFakeHost((command, args) => {
      const handled = handler(command, args)
      if (handled) return handled
      if (command === 'docker' && args[0] === 'inspect' && args.length === 2) {
        return { code: 0, stdout: inspectedContainer(), stderr: '' }
      }
      return undefined
    })
  }

  function buildProvisioner(
    runner: CommandRunner,
    options: Partial<ProvisionerOptions> = {},
  ): OpenChamberProvisioner {
    return new OpenChamberProvisioner({
      runner,
      dockerBin: 'docker',
      tailscaleBin: 'tailscale',
      tailnetDns: 'tail-test.ts.net',
      readinessProbe: async () => 401,
      sleep: async () => undefined,
      readinessTimeoutMs: 200,
      readinessPollIntervalMs: 50,
      ...options,
    })
  }

  it('inspects before changes, preserves name/port/env/volumes, and waits for 401-ready', async () => {
    const host = createRecreateHost()
    const probes: { url: string; timeoutMs: number }[] = []
    await buildProvisioner(host.runner, {
      readinessProbe: async (url, timeoutMs) => {
        probes.push({ url, timeoutMs })
        return 401
      },
    }).recreate(instance, password, image)

    const expectedRunArgs = [
      'docker',
      'run',
      '-d',
      '--name',
      instance.containerName,
      '-p',
      `127.0.0.1:${instance.httpPort}:${OPENCHAMBER_CONTAINER_PORT}`,
      '-e',
      `OPENCHAMBER_UI_PASSWORD=${password}`,
      ...OPENCHAMBER_VOLUME_MOUNTS.flatMap((volume) => [
        '-v',
        `${volumeName(instance.containerName, volume.suffix)}:${volume.target}`,
      ]),
      image,
    ]
    expect(host.lines()).toEqual([
      `docker inspect ${instance.containerName}`,
      `docker rm -f ${instance.containerName}`,
      expectedRunArgs.join(' '),
    ])
    expect(probes).toEqual([{ url: `http://127.0.0.1:${instance.httpPort}/`, timeoutMs: 200 }])

    // Tailscale serve is untouched and the named volumes are never deleted.
    expect(host.calls.every((call) => call.command === 'docker')).toBe(true)
    expect(host.lines().some((line) => line.includes('tailscale'))).toBe(false)
    expect(host.lines().some((line) => line.includes('volume rm'))).toBe(false)
  })

  it('polls through network errors and 5xx until an HTTP 401 is ready', async () => {
    const host = createRecreateHost()
    const statuses = [503, null, 401]
    const sleeps: number[] = []
    let clock = 0
    await buildProvisioner(host.runner, {
      readinessProbe: async () => statuses.shift() ?? null,
      sleep: async (timeoutMs) => {
        sleeps.push(timeoutMs)
        clock += timeoutMs
      },
      now: () => clock,
    }).recreate(instance, password, image)

    expect(sleeps).toEqual([50, 50])
    expect(host.dockerCalls().filter((call) => call.args[0] === 'run')).toHaveLength(1)
    expect(host.dockerCalls().filter((call) => call.args[0] === 'rm')).toHaveLength(1)
  })

  it('preserves additional inspected environment and exact volume options', async () => {
    const customVolumes = ['custom-config:/config:ro', 'custom-data:/data']
    const host = createRecreateHost((command, args) =>
      command === 'docker' && args[0] === 'inspect'
        ? {
            code: 0,
            stdout: inspectedContainer(
              ['PATH=/custom/bin', 'OPENCHAMBER_UI_PASSWORD=old', 'FEATURE_FLAG=enabled'],
              customVolumes,
            ),
            stderr: '',
          }
        : undefined,
    )
    await buildProvisioner(host.runner).recreate(instance, password, image)
    const run = host.dockerCalls().find((call) => call.args[0] === 'run')
    expect(run?.args).toContain('PATH=/custom/bin')
    expect(run?.args).toContain('FEATURE_FLAG=enabled')
    expect(run?.args).toContain(`OPENCHAMBER_UI_PASSWORD=${password}`)
    expect(run?.args).not.toContain('OPENCHAMBER_UI_PASSWORD=old')
    expect(run?.args.filter((arg) => arg === '-v')).toHaveLength(2)
    expect(run?.args).toContain('custom-config:/config:ro')
    expect(run?.args).toContain('custom-data:/data')
  })

  it('tolerates an old container already gone, with no rollback snapshot', async () => {
    const host = createRecreateHost((command, args) =>
      command === 'docker' && (args[0] === 'inspect' || args[0] === 'rm')
        ? { code: 1, stdout: '', stderr: `Error: No such container: ${instance.containerName}` }
        : undefined,
    )
    await buildProvisioner(host.runner).recreate(instance, password, image)
    expect(host.dockerCalls().map((call) => call.args[0])).toEqual(['inspect', 'rm', 'run'])
  })

  it('fails inspection before removing the old container', async () => {
    const host = createRecreateHost((command, args) =>
      command === 'docker' && args[0] === 'inspect'
        ? { code: 1, stdout: '', stderr: 'permission denied' }
        : undefined,
    )
    await expect(buildProvisioner(host.runner).recreate(instance, password, image)).rejects.toMatchObject({
      statusCode: 502,
    })
    expect(host.dockerCalls().map((call) => call.args[0])).toEqual(['inspect'])
  })

  it('does not run the new container when the old one cannot be removed', async () => {
    const host = createRecreateHost((command, args) =>
      command === 'docker' && args[0] === 'rm'
        ? { code: 1, stdout: '', stderr: 'permission denied while trying to connect' }
        : undefined,
    )
    await expect(buildProvisioner(host.runner).recreate(instance, password, image)).rejects.toMatchObject({
      statusCode: 502,
    })
    expect(host.dockerCalls().map((call) => call.args[0])).toEqual(['inspect', 'rm'])
  })

  it('rolls back a failed new run with identical config and waits for old-image readiness', async () => {
    const host = createRecreateHost((command, args) =>
      command === 'docker' && args[0] === 'run' && args.at(-1) === image
        ? { code: 125, stdout: '', stderr: `Error: registry-token=super-secret ${password}` }
        : undefined,
    )
    const probedImages: string[] = []
    let thrown: unknown
    try {
      await buildProvisioner(host.runner, {
        readinessProbe: async () => {
          probedImages.push(host.dockerCalls().filter((call) => call.args[0] === 'run').at(-1)?.args.at(-1) ?? '')
          return 401
        },
      }).recreate(instance, password, image)
    } catch (err) {
      thrown = err
    }

    expect(thrown).toBeInstanceOf(ProvisioningError)
    expect((thrown as ProvisioningError).statusCode).toBe(502)
    expect((thrown as Error).message).toContain('docker exit 125')
    expect((thrown as Error).message).toContain('rolled back to the previous image and restored readiness')
    expect((thrown as Error).message).not.toContain(password)
    expect((thrown as Error).message).not.toContain('super-secret')
    const runs = host.dockerCalls().filter((call) => call.args[0] === 'run')
    expect(runs.map((call) => call.args.at(-1))).toEqual([image, previousImage])
    expect(runs[1]?.args.slice(0, -1)).toEqual(runs[0]?.args.slice(0, -1))
    expect(probedImages).toEqual([previousImage])
    expect(host.dockerCalls().some((call) => call.args[0] === 'volume')).toBe(false)
  })

  it('times out an unready new container, rolls back, and requires readiness again', async () => {
    const host = createRecreateHost()
    let clock = 0
    const sleeps: number[] = []
    let thrown: unknown
    try {
      await buildProvisioner(host.runner, {
        readinessProbe: async () => {
          const runs = host.dockerCalls().filter((call) => call.args[0] === 'run')
          return runs.at(-1)?.args.at(-1) === previousImage ? 401 : 503
        },
        sleep: async (timeoutMs) => {
          sleeps.push(timeoutMs)
          clock += timeoutMs
        },
        now: () => clock,
      }).recreate(instance, password, image)
    } catch (err) {
      thrown = err
    }

    expect((thrown as Error).message).toContain('did not become ready within 200 ms')
    expect((thrown as Error).message).toContain('rolled back to the previous image and restored readiness')
    expect(sleeps).toEqual([50, 50, 50, 50])
    expect(host.dockerCalls().filter((call) => call.args[0] === 'run').map((call) => call.args.at(-1))).toEqual([
      image,
      previousImage,
    ])
  })

  it('reports an explicit error when rollback docker run also fails, without secrets', async () => {
    const host = createRecreateHost((command, args) =>
      command === 'docker' && args[0] === 'run'
        ? {
            code: args.at(-1) === image ? 125 : 126,
            stdout: '',
            stderr: `registry-token=super-secret ${password}`,
          }
        : undefined,
    )
    let thrown: unknown
    try {
      await buildProvisioner(host.runner).recreate(instance, password, image)
    } catch (err) {
      thrown = err
    }
    expect((thrown as Error).message).toContain('docker exit 125')
    expect((thrown as Error).message).toContain('rollback to the previous image failed (docker exit 126)')
    expect((thrown as Error).message).not.toContain(password)
    expect((thrown as Error).message).not.toContain('super-secret')
    expect(host.dockerCalls().filter((call) => call.args[0] === 'rm')).toHaveLength(3)
  })

  it('reports an explicit error when the rolled-back container also stays unready', async () => {
    const host = createRecreateHost()
    let clock = 0
    let thrown: unknown
    try {
      await buildProvisioner(host.runner, {
        readinessProbe: async () => 503,
        sleep: async (timeoutMs) => {
          clock += timeoutMs
        },
        now: () => clock,
      }).recreate(instance, password, image)
    } catch (err) {
      thrown = err
    }
    expect((thrown as Error).message).toContain(
      'rollback to the previous image failed because it did not become ready within 200 ms',
    )
    expect(clock).toBe(400)
  })

  it('refuses to recreate without a recorded loopback port, without touching docker', async () => {
    const host = createRecreateHost()
    await expect(
      buildProvisioner(host.runner).recreate({ ...instance, httpPort: null }, password, image),
    ).rejects.toMatchObject({ statusCode: 502 })
    expect(host.calls).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------------- */
/* POST /api/admin/system/restart                                            */
/* ------------------------------------------------------------------------- */

describe('POST /api/admin/system/restart', () => {
  let db: Db

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
  })

  afterEach(async () => {
    await db.close()
    delete process.env[ALLOW_REGISTRATION_ENV]
  })

  async function postRestart(
    app: FastifyInstance,
    user?: TestUser,
  ): Promise<ApiResult<{ ok?: boolean } & ErrorBody>> {
    const res = await app.inject({
      method: 'POST',
      url: ADMIN_SYSTEM_RESTART_PATH,
      headers: user ? { cookie: user.cookie } : undefined,
    })
    return {
      status: res.statusCode,
      body: res.json() as { ok?: boolean } & ErrorBody,
      raw: res.body,
    }
  }

  it('is instance-admin only: anonymous is 401 and another account is 403', async () => {
    const app = await buildSystemTestApp(db, createFakeHost(), {
      onRestart: () => undefined,
      restartDelayMs: 0,
    })
    const admin = await registerUser(app, 'restart-admin@example.com', 'Restart Admin')
    expect((await postRestart(app)).status).toBe(401)
    const other = await registerUser(app, 'restart-member@example.com', 'Restart Member')
    expect((await postRestart(app, other)).status).toBe(403)
    expect(await systemAuditRows(db, admin.orgId)).toEqual([])
    await app.close()
  })

  it('answers 503 and writes no audit row when no restart handler is wired', async () => {
    const app = await buildSystemTestApp(db, createFakeHost())
    const admin = await registerUser(app, 'restart-admin@example.com', 'Restart Admin')
    const res = await postRestart(app, admin)
    expect(res.status).toBe(503)
    expect(res.body.error).toContain('not available')
    expect(await systemAuditRows(db, admin.orgId)).toEqual([])
    await app.close()
  })

  it('answers ok, audits system.restart and invokes the handler', async () => {
    let calls = 0
    const app = await buildSystemTestApp(db, createFakeHost(), {
      onRestart: () => {
        calls += 1
      },
      restartDelayMs: 0,
    })
    const admin = await registerUser(app, 'restart-admin@example.com', 'Restart Admin')
    const res = await postRestart(app, admin)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(calls).toBe(1)
    const rows = await systemAuditRows(db, admin.orgId)
    expect(rows.map((row) => row.action)).toEqual(['system.restart'])
    await app.close()
  })
})

describe('container control-plane mode (Slice 26)', () => {
  let db: Db

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
  })

  afterEach(async () => {
    await db.close()
    delete process.env[ALLOW_REGISTRATION_ENV]
  })

  it('reports deploymentMode: container and containerNotice when containerized', async () => {
    const app = await buildSystemTestApp(db, createFakeHost(), {
      containerized: true,
    })
    const admin = await registerUser(app, 'container-admin@example.com', 'Container Admin')
    const res = await getSystem(app, admin)
    expect(res.status).toBe(200)
    expect(res.body.deploymentMode).toBe('container')
    expect(res.body.containerNotice).toContain('control plane only')
    expect(res.body.containerNotice).toContain('no Docker socket')
    await app.close()
  })

  it('reports deploymentMode: native and null containerNotice when not containerized', async () => {
    const app = await buildSystemTestApp(db, createFakeHost(), {
      containerized: false,
    })
    const admin = await registerUser(app, 'native-admin@example.com', 'Native Admin')
    const res = await getSystem(app, admin)
    expect(res.status).toBe(200)
    expect(res.body.deploymentMode).toBe('native')
    expect(res.body.containerNotice).toBeNull()
    await app.close()
  })

  it('explains container control-plane limitation on 503 for pull and update', async () => {
    const host = createFakeHost((command) =>
      command === 'docker' ? { code: 127, stdout: '', stderr: 'not found' } : undefined,
    )
    const app = await buildSystemTestApp(db, host, {
      containerized: true,
    })
    const admin = await registerUser(app, 'container-pull-admin@example.com', 'Container Pull Admin')
    const pullRes = await pullImage(app, admin, {})
    expect(pullRes.status).toBe(503)
    expect(pullRes.body.error).toContain('containerised control plane')
    expect(pullRes.body.error).toContain('without a Docker socket')

    const updateNoReauth = await app.inject({
      method: 'POST',
      url: '/api/admin/system/update',
      headers: { cookie: admin.cookie, 'content-type': 'application/json' },
      payload: JSON.stringify({}),
    })
    expect(updateNoReauth.statusCode).toBe(401)

    const updateRes = await app.inject({
      method: 'POST',
      url: '/api/admin/system/update',
      headers: { cookie: admin.cookie, 'content-type': 'application/json' },
      payload: JSON.stringify({ password: 'password123454' }),
    })
    expect(updateRes.statusCode).toBe(503)
    expect((updateRes.json() as ErrorBody).error).toContain('containerised control plane')
    await app.close()
  })
})
