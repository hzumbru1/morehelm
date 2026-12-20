/**
 * Instance-admin image update tests (Scope A): `POST /api/admin/system/update`.
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth and system routes directly onto a Fastify instance. Every host
 * command goes through a fake {@link CommandRunner} that records the exact
 * argv, so these tests are hermetic: no docker daemon and no tailscale.
 *
 * Covered:
 *  - instance-admin RBAC (anonymous `401`, any other account `403`), before any
 *    host command;
 *  - the image is resolved (explicit body value, then the effective Settings →
 *    Instance image) and pulled with `docker pull <image>` before anything is
 *    recreated;
 *  - managed OpenChamber workspaces are selected (all of them, or only the
 *    requested `workspaceIds`), external add-by-URL links and Open Terminal
 *    links are skipped, and each selected container is recreated sequentially
 *    with the same name, loopback port mapping, four named volumes, UI password
 *    and the new image;
 *  - managed rows without a usable sealed credential are reported in `failed`
 *    instead of recreated, a failed `docker run` lands in `failed` with only the
 *    exit code, and the other workspaces still update (`ok: false`, HTTP `200`);
 *  - `503` without docker, `502` when the pull fails (nothing recreated), `400`
 *    for an invalid image or malformed `workspaceIds` — all before any recreate;
 *  - the `system.update` audit event carries the image, the updated count and
 *    the failed workspace names only — never a password, ciphertext or docker
 *    output — and no response carries a secret either.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import {
  ADMIN_SYSTEM_UPDATE_PATH,
  registerSystemRoutes,
  type SystemRouteOptions,
  type SystemUpdateResponse,
} from '../src/routes/system.js'
import {
  OPENCHAMBER_IMAGE,
  OPENCHAMBER_VOLUME_MOUNTS,
  OpenChamberProvisioner,
  provisionContainerName,
  volumeName,
  type CommandOutcome,
  type CommandRunner,
  type ProvisionerOptions,
} from '../src/openchamber-provisioner.js'
import {
  INSTANCE_SECRET_KEY_ENV,
  encryptInstanceSecret,
  encryptWorkspaceSecret,
  resolveInstanceSecretKey,
} from '../src/settings.js'

/** Fixed 32-byte test keys (64 hex chars) so no suite touches the real env. */
const TEST_INSTANCE_SECRET_KEY =
  '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff'
const ROTATED_INSTANCE_SECRET_KEY =
  'ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211'

/** Env map the route resolves/decrypts with (never the real process env). */
function testEnv(key: string = TEST_INSTANCE_SECRET_KEY): NodeJS.ProcessEnv {
  return { [INSTANCE_SECRET_KEY_ENV]: key }
}

const TEST_ENV = testEnv()
const PREVIOUS_IMAGE = 'ghcr.io/acme/oc:previous'

/** Valid old-container snapshot returned by the fake unless a test overrides it. */
function inspectedContainer(containerName: string): string {
  return JSON.stringify([
    {
      Image: PREVIOUS_IMAGE,
      Config: {
        Image: 'ghcr.io/acme/oc:latest',
        Env: ['OPENCHAMBER_UI_PASSWORD=inspected-old-password'],
      },
      HostConfig: {
        Binds: OPENCHAMBER_VOLUME_MOUNTS.map(
          (volume) => `${volumeName(containerName, volume.suffix)}:${volume.target}`,
        ),
      },
    },
  ])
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
  /** Recorded `docker rm -f` calls only. */
  removeCalls(): HostCall[]
  /** Recorded `docker run` calls only. */
  runCalls(): HostCall[]
  /** Calls made to the tailscale executable (must stay empty for updates). */
  tailscaleCalls(): HostCall[]
}

/** Default fake host: daemon/pull/rm/run succeed and inspect has an old image. */
function createFakeHost(handler: FakeHandler = () => undefined): FakeHost {
  const calls: HostCall[] = []
  const runner: CommandRunner = async (command, args) => {
    const argv = [...args]
    calls.push({ command, args: argv, line: [command, ...argv].join(' ') })
    const handled = handler(command, argv)
    if (handled) return handled
    if (command === 'docker' && argv[0] === 'inspect' && argv.length === 2) {
      return { code: 0, stdout: inspectedContainer(argv[1] ?? ''), stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return {
    calls,
    runner,
    lines: () => calls.map((call) => call.line),
    dockerCalls: () => calls.filter((call) => call.command === 'docker'),
    pullCalls: () => calls.filter((call) => call.command === 'docker' && call.args[0] === 'pull'),
    removeCalls: () => calls.filter((call) => call.command === 'docker' && call.args[0] === 'rm'),
    runCalls: () => calls.filter((call) => call.command === 'docker' && call.args[0] === 'run'),
    tailscaleCalls: () => calls.filter((call) => call.command === 'tailscale'),
  }
}

/* ------------------------------------------------------------------------- */
/* App + user helpers                                                        */
/* ------------------------------------------------------------------------- */

function createUpdateProvisioner(
  host: FakeHost,
  options: Partial<ProvisionerOptions> = {},
): OpenChamberProvisioner {
  return new OpenChamberProvisioner({
    runner: host.runner,
    dockerBin: 'docker',
    tailscaleBin: 'tailscale',
    readinessProbe: async () => 401,
    sleep: async () => undefined,
    readinessTimeoutMs: 200,
    readinessPollIntervalMs: 50,
    ...options,
  })
}

async function buildUpdateTestApp(
  db: Db,
  host: FakeHost,
  options: SystemRouteOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  // One provisioner backs inspect, recreate, readiness and possible rollback.
  const provisioner = options.provisioner ?? createUpdateProvisioner(host)
  registerSystemRoutes(app, db, {
    runner: host.runner,
    dockerBin: 'docker',
    tailscaleBin: 'tailscale',
    env: TEST_ENV,
    provisioner,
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

const ADMIN_PASSWORD = 'password123454'

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: ADMIN_PASSWORD, name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email: body.user.email, orgId: body.org.id, cookie: sessionCookie(res) }
}

interface ApiResult {
  status: number
  body: SystemUpdateResponse & { error?: string }
  raw: string
}

async function update(
  app: FastifyInstance,
  user?: TestUser,
  payload?: unknown,
  options: { omitPassword?: boolean } = {},
): Promise<ApiResult> {
  const withAuth =
    user &&
    !options.omitPassword &&
    payload !== null &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    !('password' in payload)
      ? { ...(payload as Record<string, unknown>), password: ADMIN_PASSWORD }
      : payload
  const res = await app.inject({
    method: 'POST',
    url: ADMIN_SYSTEM_UPDATE_PATH,
    headers: user
      ? { cookie: user.cookie, 'content-type': 'application/json' }
      : { 'content-type': 'application/json' },
    payload: withAuth === undefined ? undefined : JSON.stringify(withAuth),
  })
  return {
    status: res.statusCode,
    body: res.json() as SystemUpdateResponse & { error?: string },
    raw: res.body,
  }
}

/* ------------------------------------------------------------------------- */
/* Workspace seeding                                                         */
/* ------------------------------------------------------------------------- */

interface SeededWorkspace {
  id: string
  name: string
  containerName: string
  httpPort: number
  httpsPort: number
  /** The sealed plaintext UI password (never stored by the app in the clear). */
  password: string
}

const DEFAULT_PASSWORD = 'seeded-ui-password-0123456789abcdef'

async function seedManagedWorkspace(
  db: Db,
  input: {
    name?: string
    containerName?: string
    httpPort?: number
    httpsPort?: number
    password?: string
    /** Override the stored ciphertext (e.g. an undecryptable/hand-edited one). */
    secretCiphertext?: string | null
    env?: NodeJS.ProcessEnv
  } = {},
): Promise<SeededWorkspace> {
  const id = newId()
  const name = input.name ?? `Managed ${id.slice(0, 4)}`
  const containerName = input.containerName ?? provisionContainerName('update-test', id)
  const httpPort = input.httpPort ?? 3200
  const httpsPort = input.httpsPort ?? 8600
  const password = input.password ?? DEFAULT_PASSWORD
  const secretCiphertext =
    input.secretCiphertext === undefined
      ? encryptWorkspaceSecret(password, input.env ?? TEST_ENV)
      : input.secretCiphertext
  await db.run(
    `INSERT INTO workspaces
       (id, org_id, owner_user_id, name, kind, url,
        container_name, http_port, https_port, secret_ciphertext, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      // The instance admin is deployment-wide; the org value only matters for
      // the audit row (which uses the caller's org), not for selection.
      'org-placeholder',
      null,
      name,
      'openchamber',
      `https://test-tail.ts.net:${httpsPort}/`,
      containerName,
      httpPort,
      httpsPort,
      secretCiphertext,
      'system',
      nowIso(),
    ],
  )
  return { id, name, containerName, httpPort, httpsPort, password }
}

/** Insert an external add-by-URL OpenChamber link (no container metadata). */
async function seedExternalWorkspace(db: Db, name: string): Promise<string> {
  const id = newId()
  await db.run(
    `INSERT INTO workspaces
       (id, org_id, owner_user_id, name, kind, url, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, 'org-placeholder', null, name, 'openchamber', 'https://external.example.com/', 'system', nowIso()],
  )
  return id
}

/** Insert an Open Terminal link (never a managed OpenChamber container). */
async function seedOpenTerminalWorkspace(db: Db, name: string): Promise<string> {
  const id = newId()
  await db.run(
    `INSERT INTO workspaces
       (id, org_id, owner_user_id, name, kind, url, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, 'org-placeholder', null, name, 'open-terminal', 'https://terminal.example.com/', 'system', nowIso()],
  )
  return id
}

/* ------------------------------------------------------------------------- */
/* Audit helpers                                                             */
/* ------------------------------------------------------------------------- */

interface AuditRow {
  action: string
  org_id: string
  actor_user_id: string | null
  target_type: string | null
  target_id: string | null
  metadata_json: string | null
}

function systemUpdateAuditRows(db: Db, orgId: string): Promise<AuditRow[]> {
  return db.all<AuditRow>(
    `SELECT action, org_id, actor_user_id, target_type, target_id, metadata_json
       FROM audit_events
      WHERE org_id = $1 AND action = $2
      ORDER BY created_at ASC`,
    [orgId, AUDIT_ACTIONS.systemUpdate],
  )
}

/** Every host command line that runs or removes a given container. */
function containerLifecycleLines(host: FakeHost, containerName: string): string[] {
  return host
    .lines()
    .filter(
      (line) =>
        line === `docker rm -f ${containerName}` ||
        (line.startsWith('docker run ') && line.includes(` --name ${containerName} `)),
    )
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                     */
/* ------------------------------------------------------------------------- */

describe('instance image update (POST /api/admin/system/update)', () => {
  let db: Db
  let app: FastifyInstance
  let host: FakeHost
  let admin: TestUser

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
    host = createFakeHost()
    app = await buildUpdateTestApp(db, host)
    // The first account on a deployment claims the instance-admin seat.
    admin = await registerUser(app, 'update-admin@example.com', 'Update Admin')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    delete process.env[ALLOW_REGISTRATION_ENV]
  })

  /* ----------------------------------------------------------------------- */
  /* RBAC                                                                    */
  /* ----------------------------------------------------------------------- */

  it('is instance-admin only: anonymous is 401 and another account is 403, before any host command', async () => {
    const other = await registerUser(app, 'update-not-admin@example.com', 'Not Admin')

    const anonymous = await update(app, undefined, {})
    expect(anonymous.status).toBe(401)
    const forbidden = await update(app, other, {})
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error).toContain('instance admin')

    // Refused before any probe, pull, rm or run — and nothing is audited.
    expect(host.calls).toHaveLength(0)
    expect(await systemUpdateAuditRows(db, admin.orgId)).toEqual([])
  })

  it('refuses session-only update requests without fresh re-authentication', async () => {
    const refused = await update(app, admin, {}, { omitPassword: true })
    expect(refused.status).toBe(401)
    expect(host.calls).toHaveLength(0)
    expect(await systemUpdateAuditRows(db, admin.orgId)).toEqual([])
  })

  /* ----------------------------------------------------------------------- */
  /* Effective image + selection                                            */
  /* ----------------------------------------------------------------------- */

  it('pulls the effective image and recreates every managed OpenChamber workspace', async () => {
    const first = await seedManagedWorkspace(db, { name: 'Alpha', httpPort: 3201, httpsPort: 8601 })
    const second = await seedManagedWorkspace(db, { name: 'Beta', httpPort: 3202, httpsPort: 8602 })
    await seedExternalWorkspace(db, 'External OpenChamber')
    await seedOpenTerminalWorkspace(db, 'Terminal host')

    const res = await update(app, admin, {})
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.image).toBe(OPENCHAMBER_IMAGE)
    expect(res.body.failed).toEqual([])
    expect(res.body.updated.map((item) => item.name).sort()).toEqual(['Alpha', 'Beta'])
    for (const item of res.body.updated) {
      expect(item.status).toBe('ready')
      expect((item as { containerName?: string }).containerName).toMatch(/^overseeker-oc-/)
    }

    // Probe, then exactly one pull of the effective image, then per workspace a
    // remove and a run — external/terminal rows were never selected.
    expect(host.lines()[0]).toBe('docker version --format {{.Server.Version}}')
    expect(host.pullCalls().map((call) => call.args)).toEqual([['pull', OPENCHAMBER_IMAGE]])
    expect(containerLifecycleLines(host, first.containerName)).toHaveLength(2)
    expect(containerLifecycleLines(host, second.containerName)).toHaveLength(2)
    expect(host.lines().some((line) => line.includes('External OpenChamber'))).toBe(false)
    expect(host.lines().some((line) => line.includes('Terminal host'))).toBe(false)
    expect(host.tailscaleCalls()).toHaveLength(0)
  })

  it('pulls an explicitly requested image and recreates on it', async () => {
    const seeded = await seedManagedWorkspace(db, { name: 'On explicit image' })

    const res = await update(app, admin, { image: ' ghcr.io/acme/oc:9.9.9 ' })
    expect(res.status).toBe(200)
    expect(res.body.image).toBe('ghcr.io/acme/oc:9.9.9')
    expect(host.pullCalls().map((call) => call.args)).toEqual([['pull', 'ghcr.io/acme/oc:9.9.9']])

    const run = host.runCalls().find((call) => call.args.includes(seeded.containerName))
    expect(run?.args[run.args.length - 1]).toBe('ghcr.io/acme/oc:9.9.9')
  })

  it('uses the stored Settings → Instance image when the body carries none', async () => {
    const seeded = await seedManagedWorkspace(db, { name: 'Stored image' })
    await db.run(
      `INSERT INTO instance_settings (key, value_json, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
      ['openchamberImage', JSON.stringify('ghcr.io/acme/stored:1.2.3'), '2024-01-01T00:00:00.000Z'],
    )

    const res = await update(app, admin, {})
    expect(res.status).toBe(200)
    expect(res.body.image).toBe('ghcr.io/acme/stored:1.2.3')
    const run = host.runCalls().find((call) => call.args.includes(seeded.containerName))
    expect(run?.args[run.args.length - 1]).toBe('ghcr.io/acme/stored:1.2.3')
  })

  it('updates only the requested workspaceIds and ignores unknown ids', async () => {
    const first = await seedManagedWorkspace(db, { name: 'Selected', httpPort: 3210, httpsPort: 8610 })
    const second = await seedManagedWorkspace(db, { name: 'Untouched', httpPort: 3211, httpsPort: 8611 })

    const res = await update(app, admin, {
      workspaceIds: [first.id, 'no-such-workspace-id'],
    })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.updated.map((item) => item.id)).toEqual([first.id])
    expect(res.body.failed).toEqual([])

    expect(containerLifecycleLines(host, first.containerName)).toHaveLength(2)
    expect(containerLifecycleLines(host, second.containerName)).toHaveLength(0)
  })

  it('recreates a container with the same name, loopback port, volumes and password, only changing the image', async () => {
    const seeded = await seedManagedWorkspace(db, {
      name: 'Preserve me',
      containerName: 'overseeker-oc-preserve',
      httpPort: 3222,
      httpsPort: 8622,
      password: 'preserved-ui-password-42',
    })

    const res = await update(app, admin, { image: 'ghcr.io/acme/new:2.0.0' })
    expect(res.status).toBe(200)

    const run = host.runCalls().find((call) => call.args.includes(seeded.containerName))
    expect(run).toBeTruthy()
    const args = run?.args ?? []

    expect(args[0]).toBe('run')
    expect(args.slice(1, 4)).toEqual(['-d', '--name', seeded.containerName])
    expect(args.slice(4, 6)).toEqual(['-p', `127.0.0.1:${seeded.httpPort}:3000`])
    expect(args.slice(6, 8)).toEqual(['-e', `OPENCHAMBER_UI_PASSWORD=${seeded.password}`])
    expect(args.slice(8, 16)).toEqual(
      OPENCHAMBER_VOLUME_MOUNTS.flatMap((volume) => [
        '-v',
        `${volumeName(seeded.containerName, volume.suffix)}:${volume.target}`,
      ]),
    )
    expect(args[args.length - 1]).toBe('ghcr.io/acme/new:2.0.0')

    // Remove first, then run; volumes are never deleted and Tailscale is not
    // touched (the serve rule already points at the preserved loopback port).
    const lifecycle = containerLifecycleLines(host, seeded.containerName)
    expect(lifecycle[0]).toBe(`docker rm -f ${seeded.containerName}`)
    expect(lifecycle[1]).toContain('docker run ')
    expect(host.lines().some((line) => line.includes('volume rm'))).toBe(false)
    expect(host.tailscaleCalls()).toHaveLength(0)
    expect(res.raw).not.toContain(seeded.password)
  })

  it('reports ready only after bounded loopback polling; 401 is ready', async () => {
    await seedManagedWorkspace(db, { name: 'Eventually ready', httpPort: 3223 })
    let clock = 0
    const statuses: (number | null)[] = [503, null, 401]
    const probes: { url: string; timeoutMs: number }[] = []
    const sleeps: number[] = []
    await app.close()
    app = await buildUpdateTestApp(db, host, {
      provisioner: createUpdateProvisioner(host, {
        readinessProbe: async (url, timeoutMs) => {
          probes.push({ url, timeoutMs })
          return statuses.shift() ?? null
        },
        sleep: async (timeoutMs) => {
          sleeps.push(timeoutMs)
          clock += timeoutMs
        },
        now: () => clock,
      }),
    })

    const res = await update(app, admin, {})
    expect(res.status).toBe(200)
    expect(res.body.updated).toHaveLength(1)
    expect(res.body.updated[0]?.status).toBe('ready')
    expect(probes).toEqual([
      { url: 'http://127.0.0.1:3223/', timeoutMs: 200 },
      { url: 'http://127.0.0.1:3223/', timeoutMs: 150 },
      { url: 'http://127.0.0.1:3223/', timeoutMs: 100 },
    ])
    expect(sleeps).toEqual([50, 50])
    expect(host.runCalls()).toHaveLength(1)
  })

  it('rolls back a readiness timeout and still updates later rows', async () => {
    const bad = await seedManagedWorkspace(db, {
      name: 'Unready new image',
      httpPort: 3224,
      password: 'timeout-secret-password',
    })
    const good = await seedManagedWorkspace(db, { name: 'Ready after failure', httpPort: 3225 })
    let clock = 0
    await app.close()
    app = await buildUpdateTestApp(db, host, {
      provisioner: createUpdateProvisioner(host, {
        readinessProbe: async () => {
          const latestRun = host.runCalls().at(-1)
          return latestRun?.args.includes(bad.containerName) && latestRun.args.at(-1) === OPENCHAMBER_IMAGE
            ? 503
            : 401
        },
        sleep: async (timeoutMs) => {
          clock += timeoutMs
        },
        now: () => clock,
      }),
    })

    const res = await update(app, admin, {})
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(false)
    expect(res.body.updated.map((item) => item.id)).toEqual([good.id])
    expect(res.body.failed).toHaveLength(1)
    expect(res.body.failed[0]?.id).toBe(bad.id)
    expect(res.body.failed[0]?.error).toContain('did not become ready within 200 ms')
    expect(res.body.failed[0]?.error).toContain('rolled back to the previous image and restored readiness')
    expect(res.raw).not.toContain('timeout-secret-password')
    expect(host.runCalls().filter((call) => call.args.includes(bad.containerName)).map((call) => call.args.at(-1))).toEqual([
      OPENCHAMBER_IMAGE,
      PREVIOUS_IMAGE,
    ])
    expect(host.runCalls().filter((call) => call.args.includes(good.containerName))).toHaveLength(1)
    expect(host.tailscaleCalls()).toHaveLength(0)
    expect(host.lines().some((line) => line.includes('volume rm'))).toBe(false)
  })

  /* ----------------------------------------------------------------------- */
  /* Skipped / failed rows                                                   */
  /* ----------------------------------------------------------------------- */

  it('skips external links and reports managed rows without a usable credential', async () => {
    const good = await seedManagedWorkspace(db, { name: 'Good credential', httpPort: 3230 })
    const missing = await seedManagedWorkspace(db, {
      name: 'No credential',
      httpPort: 3231,
      secretCiphertext: null,
    })
    const rotated = await seedManagedWorkspace(db, {
      name: 'Rotated key',
      httpPort: 3232,
      secretCiphertext: encryptInstanceSecret(
        'old-key-password',
        resolveInstanceSecretKey(testEnv(ROTATED_INSTANCE_SECRET_KEY)) as Buffer,
      ),
    })
    const externalId = await seedExternalWorkspace(db, 'External link')

    const res = await update(app, admin, {})
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(false)
    expect(res.body.updated.map((item) => item.id)).toEqual([good.id])
    expect(res.body.failed.map((item) => item.name).sort()).toEqual(['No credential', 'Rotated key'])
    for (const failure of res.body.failed) {
      expect(failure.error).toMatch(/sealed credential/i)
      // No ciphertext or password in the failure text.
      expect(failure.error).not.toMatch(/v1\.|password/i)
    }
    expect(res.body.failed.some((item) => item.id === externalId)).toBe(false)

    // Only the usable row reached docker.
    expect(containerLifecycleLines(host, good.containerName)).toHaveLength(2)
    expect(containerLifecycleLines(host, missing.containerName)).toHaveLength(0)
    expect(containerLifecycleLines(host, rotated.containerName)).toHaveLength(0)

    // The stored ciphertext never appears in the response.
    expect(res.raw).not.toMatch(/v1\./)
  })

  it('reports a partial recreate failure with only the docker exit code and still updates the rest', async () => {
    const good = await seedManagedWorkspace(db, { name: 'Survives', httpPort: 3240 })
    const bad = await seedManagedWorkspace(db, { name: 'Broken container', httpPort: 3241 })

    host = createFakeHost((command, args) =>
      command === 'docker' &&
      args[0] === 'run' &&
      args.includes(bad.containerName) &&
      args.at(-1) === OPENCHAMBER_IMAGE
        ? { code: 125, stdout: '', stderr: 'Error: registry-token=super-secret-token' }
        : undefined,
    )
    await app.close()
    app = await buildUpdateTestApp(db, host)

    const res = await update(app, admin, {})
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(false)
    expect(res.body.updated.map((item) => item.name)).toEqual(['Survives'])
    expect(res.body.failed).toHaveLength(1)
    expect(res.body.failed[0]).toMatchObject({ id: bad.id, name: 'Broken container' })
    expect(res.body.failed[0]?.error).toContain('docker exit 125')
    expect(res.body.failed[0]?.error).toContain('rolled back to the previous image')
    expect(res.body.failed[0]?.error).not.toContain('super-secret-token')
    expect(res.raw).not.toContain('super-secret-token')

    // Failed new run is removed and replaced by a ready old-image rollback; the
    // other row still updates. Both runs retain identical config except image.
    expect(containerLifecycleLines(host, bad.containerName)).toHaveLength(4)
    expect(containerLifecycleLines(host, good.containerName)).toHaveLength(2)
    const badRuns = host.runCalls().filter((call) => call.args.includes(bad.containerName))
    expect(badRuns.map((call) => call.args.at(-1))).toEqual([OPENCHAMBER_IMAGE, PREVIOUS_IMAGE])
    expect(badRuns[1]?.args.slice(0, -1)).toEqual(badRuns[0]?.args.slice(0, -1))
  })

  it('returns an empty success when no managed OpenChamber workspace is selected', async () => {
    await seedExternalWorkspace(db, 'Only an external link')

    const res = await update(app, admin, {})
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      ok: true,
      image: OPENCHAMBER_IMAGE,
      updated: [],
      failed: [],
    })
    expect(host.pullCalls()).toHaveLength(1)
    expect(host.runCalls()).toHaveLength(0)
    expect(host.removeCalls()).toHaveLength(0)
    expect(host.tailscaleCalls()).toHaveLength(0)
  })

  /* ----------------------------------------------------------------------- */
  /* Validation / host failures                                             */
  /* ----------------------------------------------------------------------- */

  it('validates the image and workspaceIds before touching the host', async () => {
    const invalidPayloads = [
      { image: 'bad image!' },
      { image: 'x'.repeat(201) },
      { image: 42 },
      { workspaceIds: 'not-a-list' },
      { workspaceIds: [42] },
      { workspaceIds: [''] },
    ]
    for (const payload of invalidPayloads) {
      const rejected = await update(app, admin, payload)
      expect(rejected.status, JSON.stringify(payload)).toBe(400)
      expect(rejected.body.error).toBeTruthy()
    }
    expect(host.calls).toHaveLength(0)
    expect(await systemUpdateAuditRows(db, admin.orgId)).toEqual([])
  })

  it('returns 503 without pulling or recreating when docker is unavailable', async () => {
    const seeded = await seedManagedWorkspace(db, { name: 'Untouchable' })
    host = createFakeHost((command, args) =>
      command === 'docker' && args[0] === 'version'
        ? { code: 127, stdout: '', stderr: 'docker: command not found' }
        : undefined,
    )
    await app.close()
    app = await buildUpdateTestApp(db, host)

    const res = await update(app, admin, { image: 'ghcr.io/acme/oc:2.0.0' })
    expect(res.status).toBe(503)
    expect(res.body.error).toContain('docker is not available')
    expect(host.pullCalls()).toHaveLength(0)
    expect(host.removeCalls()).toHaveLength(0)
    expect(host.runCalls()).toHaveLength(0)
    expect(containerLifecycleLines(host, seeded.containerName)).toHaveLength(0)
    expect(await systemUpdateAuditRows(db, admin.orgId)).toEqual([])
  })

  it('returns 502 on a failed pull, reporting only the exit code, and recreates nothing', async () => {
    const seeded = await seedManagedWorkspace(db, { name: 'Keeps its image' })
    host = createFakeHost((command, args) =>
      command === 'docker' && args[0] === 'pull'
        ? { code: 125, stdout: '', stderr: 'unauthorized: registry-token=super-secret-token' }
        : undefined,
    )
    await app.close()
    app = await buildUpdateTestApp(db, host)

    const res = await update(app, admin, { image: 'ghcr.io/acme/oc:2.0.0' })
    expect(res.status).toBe(502)
    expect(res.body.error).toContain('docker exit 125')
    expect(res.body.error).not.toContain('super-secret-token')
    expect(res.raw).not.toContain('super-secret-token')
    expect(host.removeCalls()).toHaveLength(0)
    expect(host.runCalls()).toHaveLength(0)
    expect(containerLifecycleLines(host, seeded.containerName)).toHaveLength(0)
    expect(await systemUpdateAuditRows(db, admin.orgId)).toEqual([])
  })

  /* ----------------------------------------------------------------------- */
  /* Audit                                                                   */
  /* ----------------------------------------------------------------------- */

  it('audits system.update with the image, counts and failed names only — never a secret', async () => {
    await seedManagedWorkspace(db, { name: 'Updated row', password: 'audit-password-1' })
    await seedManagedWorkspace(db, {
      name: 'Failed row',
      password: 'audit-password-2',
      secretCiphertext: null,
    })

    const res = await update(app, admin, { image: 'ghcr.io/acme/audited:1' })
    expect(res.status).toBe(200)

    const audits = await systemUpdateAuditRows(db, admin.orgId)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      action: AUDIT_ACTIONS.systemUpdate,
      org_id: admin.orgId,
      actor_user_id: admin.id,
      target_type: 'instance',
    })
    expect(JSON.parse(audits[0]?.metadata_json ?? 'null')).toEqual({
      image: 'ghcr.io/acme/audited:1',
      updated: 1,
      failed: ['Failed row'],
    })
    // No password, ciphertext, workspace id or docker output in the audit/response.
    expect(audits[0]?.metadata_json ?? '').not.toMatch(/v1\.|password|audit-password/i)
    expect(res.raw).not.toMatch(/v1\.|audit-password/i)
  })
})
