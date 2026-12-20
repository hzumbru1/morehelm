/**
 * OpenChamber provisioning + lifecycle tests (Scope A).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth, workspace-registry and provisioning routes directly onto a Fastify
 * instance. All docker/tailscale work goes through a fake {@link CommandRunner}
 * that records the exact argv, so these tests are hermetic: no docker daemon,
 * no tailscale and no real network.
 *
 * Covered:
 *  - POST /api/workspaces/provision: owner/admin RBAC, name/scope validation,
 *    container name + `docker run` argv, free-port discovery (3100+/8544+) and
 *    explicit ports, `tailscale serve --bg --https=<https> <http>` argv, the
 *    tailnet URL, and the password being returned exactly once — stored only as
 *    AES-256-GCM ciphertext in `workspaces.secret_ciphertext` (for the open
 *    hand-off), never in plaintext in the row, the audit log or another
 *    response;
 *  - the missing/invalid `INSTANCE_SECRET_KEY` path: `503` before any host
 *    command and no row, because one-click sign-in can no longer be set up;
 *  - failure cleanup: docker failure -> 502 + `docker rm -f`, tailscale failure
 *    -> 503 + serve-off + `docker rm -f`, with no secrets in the error and no
 *    workspace row left behind;
 *  - lifecycle RBAC/org isolation for start/stop/restart/deprovision, external
 *    (add-by-URL) links rejected with 400 while their DELETE keeps working, and
 *    the `workspace.provision/start/stop/restart/deprovision` audit trail;
 *  - deprovision: `docker rm -f` + serve-off + row delete, data volumes kept by
 *    default and removed only with `{ purge: true }`.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerWorkspaceRoutes } from '../src/routes/workspaces.js'
import {
  registerProvisionRoutes,
  type ProvisionedWorkspace,
} from '../src/routes/provision.js'
import { decryptWorkspaceSecret, INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  OpenChamberProvisioner,
  provisionContainerName,
  type CommandOutcome,
  type CommandRunner,
  type ProvisionerOptions,
} from '../src/openchamber-provisioner.js'

const TAILNET_DNS = 'workstation.tail-test.ts.net'
const IMAGE = 'ghcr.io/openchamber/openchamber:latest'
/** Fixed test key (32 bytes as 64 hex chars) so no suite touches the real env. */
export const TEST_INSTANCE_SECRET_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

/** Env for the route modules: the process env plus the test sealing key. */
function testEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, [INSTANCE_SECRET_KEY_ENV]: TEST_INSTANCE_SECRET_KEY, ...overrides }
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
  slug: string
  cookie: string
}

interface WorkspaceListBody {
  workspaces: ProvisionedWorkspace[]
}

interface AuditRow {
  action: string
  org_id: string
  actor_user_id: string | null
  target_type: string | null
  target_id: string | null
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
  /** Calls made to the docker executable. */
  dockerCalls(): HostCall[]
  /** Calls made to the tailscale executable. */
  tailscaleCalls(): HostCall[]
  /** Every recorded command line (`docker run …`), in order. */
  lines(): string[]
}

/** Default successful behaviour for the fake host (empty listings, running containers). */
function defaultOutcome(command: string, args: string[]): CommandOutcome {
  if (command === 'tailscale' && args[0] === 'status' && args[1] === '--json') {
    return { code: 0, stdout: JSON.stringify({ Self: { DNSName: `${TAILNET_DNS}.` } }), stderr: '' }
  }
  if (command === 'docker' && args[0] === 'inspect') {
    return { code: 0, stdout: 'running\n', stderr: '' }
  }
  return { code: 0, stdout: '', stderr: '' }
}

function createFakeHost(handler: FakeHandler = () => undefined): FakeHost {
  const calls: HostCall[] = []
  const runner: CommandRunner = async (command, args) => {
    const argv = [...args]
    calls.push({ command, args: argv, line: [command, ...argv].join(' ') })
    return handler(command, argv) ?? defaultOutcome(command, argv)
  }
  return {
    calls,
    runner,
    dockerCalls: () => calls.filter((call) => call.command === 'docker'),
    tailscaleCalls: () => calls.filter((call) => call.command === 'tailscale'),
    lines: () => calls.map((call) => call.line),
  }
}

/* ------------------------------------------------------------------------- */
/* App + user helpers                                                        */
/* ------------------------------------------------------------------------- */

async function buildApp(
  db: Db,
  host: FakeHost,
  options: ProvisionerOptions = {},
  env: NodeJS.ProcessEnv = testEnv(),
): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(cookie)
  // The real app shares one provisioner between the registry (live `status`)
  // and the provisioning/lifecycle routes; the fake runner backs both here.
  const provisioner = new OpenChamberProvisioner({
    runner: host.runner,
    dockerBin: 'docker',
    tailscaleBin: 'tailscale',
    tailnetDns: TAILNET_DNS,
    ...options,
  })
  registerAuthRoutes(app, db)
  registerWorkspaceRoutes(app, db, { provisioner, env })
  registerProvisionRoutes(app, db, { provisioner, env })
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
  return {
    id: body.user.id,
    email: body.user.email,
    orgId: body.org.id,
    slug: body.org.slug,
    cookie: sessionCookie(res),
  }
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

interface ProvisionResponseBody {
  workspace?: ProvisionedWorkspace
  password?: string
  error?: string
}

async function provisionWorkspace(
  app: FastifyInstance,
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: ProvisionResponseBody }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/workspaces/provision',
    headers: { cookie: user.cookie },
    payload,
  })
  return { status: res.statusCode, body: res.json() as ProvisionResponseBody }
}

async function lifecycle(
  app: FastifyInstance,
  user: TestUser,
  id: string,
  action: 'start' | 'stop' | 'restart' | 'deprovision',
  payload?: Record<string, unknown>,
): Promise<{ status: number; body: { workspace?: ProvisionedWorkspace; ok?: boolean; purged?: boolean; error?: string } }> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/workspaces/${id}/${action}`,
    headers: { cookie: user.cookie },
    ...(payload ? { payload } : {}),
  })
  return { status: res.statusCode, body: res.json() as { workspace?: ProvisionedWorkspace; ok?: boolean; purged?: boolean; error?: string } }
}

async function listWorkspaces(
  app: FastifyInstance,
  user: TestUser,
): Promise<{ status: number; body: WorkspaceListBody }> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/workspaces',
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as WorkspaceListBody }
}

/** Insert a provisioned `openchamber` row directly (no container is created). */
async function seedProvisionedWorkspace(
  db: Db,
  input: {
    orgId: string
    ownerUserId: string | null
    createdBy: string
    name?: string
    containerName?: string
    httpPort?: number
    httpsPort?: number
  },
): Promise<{ id: string; containerName: string; httpPort: number; httpsPort: number }> {
  const id = newId()
  const containerName = input.containerName ?? provisionContainerName('seeded', id)
  const httpPort = input.httpPort ?? 3100
  const httpsPort = input.httpsPort ?? 8544
  await db.run(
    `INSERT INTO workspaces
       (id, org_id, owner_user_id, name, kind, url,
        container_name, http_port, https_port, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      id,
      input.orgId,
      input.ownerUserId,
      input.name ?? 'Provisioned',
      'openchamber',
      `https://${TAILNET_DNS}:${httpsPort}/`,
      containerName,
      httpPort,
      httpsPort,
      input.createdBy,
      nowIso(),
    ],
  )
  return { id, containerName, httpPort, httpsPort }
}

/** Insert an external add-by-URL row (no container metadata). */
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

/** Extract the `-e OPENCHAMBER_UI_PASSWORD=…` value from a docker run argv. */
function passwordFromDockerRun(args: string[]): string {
  const index = args.indexOf('-e')
  const entry = index >= 0 ? args[index + 1] : undefined
  const prefix = 'OPENCHAMBER_UI_PASSWORD='
  return typeof entry === 'string' && entry.startsWith(prefix) ? entry.slice(prefix.length) : ''
}

/* ------------------------------------------------------------------------- */
/* Provisioning                                                              */
/* ------------------------------------------------------------------------- */

describe('OpenChamber provisioning', () => {
  let db: Db
  let app: FastifyInstance
  let host: FakeHost
  let alice: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    host = createFakeHost()
    app = await buildApp(db, host)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('requires a session for every provisioning/lifecycle route', async () => {
    for (const [method, url] of [
      ['POST', '/api/workspaces/provision'],
      ['POST', '/api/workspaces/abc/start'],
      ['POST', '/api/workspaces/abc/stop'],
      ['POST', '/api/workspaces/abc/restart'],
      ['POST', '/api/workspaces/abc/deprovision'],
    ] as const) {
      const res = await app.inject({ method, url, payload: { name: 'x', scope: 'org' } })
      expect(res.statusCode, url).toBe(401)
    }
    // A forged cookie is anonymous, never an owner.
    const forged = await app.inject({
      method: 'POST',
      url: '/api/workspaces/provision',
      headers: { cookie: 'wb_session=forged' },
      payload: { name: 'x' },
    })
    expect(forged.statusCode).toBe(401)
    expect(host.calls).toHaveLength(0)
  })

  it('provisions an isolated container and returns the password exactly once', async () => {
    const { status, body } = await provisionWorkspace(app, alice, {
      name: '  Alice Chamber  ',
      scope: 'user',
    })

    expect(status).toBe(200)
    const workspace = body.workspace
    expect(workspace).toBeDefined()
    if (!workspace) throw new Error('provision response has no workspace')
    expect(workspace.id).toBeTruthy()
    expect(workspace.orgId).toBe(alice.orgId)
    expect(workspace.ownerUserId).toBe(alice.id)
    expect(workspace.name).toBe('Alice Chamber')
    expect(workspace.kind).toBe('openchamber')
    expect(workspace.url).toBe(`https://${TAILNET_DNS}:8544/`)
    expect(workspace.httpPort).toBe(3100)
    expect(workspace.httpsPort).toBe(8544)
    expect(workspace.provisioned).toBe(true)
    expect(workspace.status).toBe('running')
    expect(workspace.createdBy).toBe(alice.id)
    expect(Date.parse(workspace.createdAt)).not.toBeNaN()

    const expectedContainer = provisionContainerName(alice.slug, workspace.id)
    expect(workspace.containerName).toBe(expectedContainer)

    // The generated password: >=32 bytes -> 43 base64url characters.
    const password = body.password ?? ''
    expect(password.length).toBeGreaterThanOrEqual(43)
    expect(password).toMatch(/^[A-Za-z0-9_-]+$/)

    // Exact `docker run` argv, including per-workspace volumes.
    const dockerRun = host.dockerCalls().find((call) => call.args[0] === 'run')
    expect(dockerRun).toBeDefined()
    expect(dockerRun?.args).toEqual([
      'run',
      '-d',
      '--name',
      expectedContainer,
      '-p',
      '127.0.0.1:3100:3000',
      '-e',
      `OPENCHAMBER_UI_PASSWORD=${password}`,
      '-v',
      `${expectedContainer}-config:/home/openchamber/.config`,
      '-v',
      `${expectedContainer}-data:/home/openchamber/.local`,
      '-v',
      `${expectedContainer}-ssh:/home/openchamber/.ssh`,
      '-v',
      `${expectedContainer}-workspaces:/home/openchamber/workspaces`,
      IMAGE,
    ])

    // Exact `tailscale serve` argv: HTTPS port publishes the loopback HTTP port.
    const serve = host.tailscaleCalls().find((call) => call.args[0] === 'serve' && call.args[1] === '--bg')
    expect(serve?.args).toEqual(['serve', '--bg', '--https=8544', '3100'])

    // The password is not stored in plaintext in the workspace row: the row
    // holds only the AES-256-GCM ciphertext used by the one-click open route.
    const row = await db.get<Record<string, unknown>>('SELECT * FROM workspaces WHERE id = $1', [
      workspace.id,
    ])
    expect(row).toBeDefined()
    expect(Object.values(row ?? {})).not.toContain(password)
    expect(JSON.stringify(row)).not.toContain(password)
    expect(Object.keys(row ?? {}).map((key) => key.toLowerCase())).not.toContain('password')

    const ciphertext = row?.secret_ciphertext
    expect(typeof ciphertext).toBe('string')
    expect(ciphertext).not.toBe(password)
    expect(ciphertext).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    // The same key the deployment holds opens it back to the one-time password.
    expect(decryptWorkspaceSecret(String(ciphertext), testEnv())).toBe(password)
    expect(decryptWorkspaceSecret(String(ciphertext), testEnv({ [INSTANCE_SECRET_KEY_ENV]: 'x' }))).toBeNull()

    // ... nor in the audit log.
    const auditRows = await workspaceAuditRows(db, alice.orgId)
    expect(auditRows.map((event) => event.action)).toEqual([AUDIT_ACTIONS.workspaceProvision])
    expect(JSON.stringify(auditRows)).not.toContain(password)
    expect(JSON.parse(auditRows[0]?.metadata_json ?? 'null')).toEqual({
      name: 'Alice Chamber',
      kind: 'openchamber',
      scope: 'user',
      containerName: expectedContainer,
      httpPort: 3100,
      httpsPort: 8544,
    })
    expect(auditRows[0]).toMatchObject({
      org_id: alice.orgId,
      actor_user_id: alice.id,
      target_type: 'workspace',
      target_id: workspace.id,
    })

    // ... nor in the regular list response.
    const listed = await listWorkspaces(app, alice)
    expect(listed.status).toBe(200)
    expect(listed.body.workspaces).toHaveLength(1)
    expect(listed.body.workspaces[0]).toMatchObject({
      id: workspace.id,
      provisioned: true,
      containerName: expectedContainer,
      httpPort: 3100,
      httpsPort: 8544,
      status: 'running',
    })
    expect(JSON.stringify(listed.body)).not.toContain(password)
    expect(JSON.stringify(listed.body)).not.toContain(String(ciphertext))
  })

  it('refuses to provision (503, no host command, no row) without a valid INSTANCE_SECRET_KEY', async () => {
    // One-click sign-in needs the password sealed at rest, so provisioning must
    // stop before docker when the key is missing or invalid. The route gets the
    // key through its injectable env (production reads process.env).
    for (const env of [
      testEnv({ [INSTANCE_SECRET_KEY_ENV]: undefined }),
      testEnv({ [INSTANCE_SECRET_KEY_ENV]: 'not-a-32-byte-key' }),
      testEnv({ [INSTANCE_SECRET_KEY_ENV]: '' }),
    ]) {
      await app.close()
      app = await buildApp(db, host, {}, env)

      const { status, body } = await provisionWorkspace(app, alice, { name: 'No key' })
      expect(status).toBe(503)
      expect(body.error).toContain(INSTANCE_SECRET_KEY_ENV)
      expect(body.password).toBeUndefined()
      expect(body.workspace).toBeUndefined()

      // Nothing was created on the host and nothing was persisted/audited.
      expect(host.calls).toHaveLength(0)
      expect(host.lines()).toEqual([])
      expect(await db.get('SELECT 1 AS x FROM workspaces WHERE org_id = $1', [alice.orgId])).toBeUndefined()
      expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
    }
  })

  it('defaults a provisioned workspace to org scope', async () => {
    const { status, body } = await provisionWorkspace(app, alice, { name: 'Shared chamber' })
    expect(status).toBe(200)
    expect(body.workspace?.ownerUserId).toBeNull()
    expect(body.workspace?.kind).toBe('openchamber')
  })

  it('reports live docker status for provisioned rows and unknown for external links', async () => {
    const running = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Running',
      containerName: 'overseeker-oc-alice-running1',
    })
    const stopped = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Stopped',
      containerName: 'overseeker-oc-alice-stopped',
    })
    const gone = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Gone',
      containerName: 'overseeker-oc-alice-gone',
    })
    const unreachable = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Unreachable',
      containerName: 'overseeker-oc-alice-unreach',
    })
    const externalId = await seedExternalWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'External',
    })

    await app.close()
    host = createFakeHost((command, args) => {
      if (command !== 'docker' || args[0] !== 'inspect') return undefined
      const name = args[args.length - 1]
      if (name === running.containerName) return { code: 0, stdout: 'running\n', stderr: '' }
      if (name === stopped.containerName) return { code: 0, stdout: 'exited\n', stderr: '' }
      if (name === gone.containerName) {
        return { code: 1, stdout: '', stderr: `Error: No such container: ${String(name)}` }
      }
      if (name === unreachable.containerName) {
        return { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }
      }
      return undefined
    })
    app = await buildApp(db, host)

    const listed = await listWorkspaces(app, alice)
    expect(listed.status).toBe(200)
    const byId = new Map(listed.body.workspaces.map((workspace) => [workspace.id, workspace]))
    expect(byId.get(running.id)).toMatchObject({
      provisioned: true,
      status: 'running',
      containerName: running.containerName,
    })
    expect(byId.get(stopped.id)?.status).toBe('stopped')
    expect(byId.get(gone.id)?.status).toBe('error')
    expect(byId.get(unreachable.id)?.status).toBe('unknown')
    // External links are never inspected and always report `unknown`.
    expect(byId.get(externalId)).toMatchObject({ provisioned: false, status: 'unknown' })
    const inspected = host.dockerCalls().filter((call) => call.args[0] === 'inspect')
    expect(inspected).toHaveLength(4)
    expect(inspected.every((call) => !String(call.args[call.args.length - 1]).includes('external'))).toBe(
      true,
    )
  })

  it('only owners/admins may provision; a member is refused before any host command', async () => {
    const bob = await registerUser(app, 'bob-member@example.com', 'Bob')
    await joinOrg(db, bob, alice.orgId, 'member')

    const refused = await provisionWorkspace(app, bob, { name: 'Nope', scope: 'org' })
    expect(refused.status).toBe(403)
    expect(refused.body.error).toMatch(/owners and admins/)
    expect(host.calls).toHaveLength(0)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE org_id = $1', [alice.orgId])).toBeUndefined()
  })

  it('rejects invalid names and scopes without touching docker or tailscale', async () => {
    for (const payload of [
      {},
      { name: '   ' },
      { name: 'x'.repeat(121) },
      { name: 'ok', scope: 'team' },
    ]) {
      const res = await provisionWorkspace(app, alice, payload)
      expect(res.status, JSON.stringify(payload)).toBe(400)
    }
    expect(host.calls).toHaveLength(0)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE org_id = $1', [alice.orgId])).toBeUndefined()
  })

  it('picks the next free loopback HTTP and Tailscale HTTPS ports', async () => {
    host = createFakeHost((command, args) => {
      if (command === 'docker' && args[0] === 'ps') {
        return {
          code: 0,
          stdout: '127.0.0.1:3100->3000/tcp, 127.0.0.1:3102->3000/tcp',
          stderr: '',
        }
      }
      if (command === 'tailscale' && args[0] === 'serve' && args[1] === 'status') {
        return {
          code: 0,
          stdout:
            'https://workstation.tail-test.ts.net:8544 (tailnet only)\n' +
            'https://workstation.tail-test.ts.net:8546 (tailnet only)',
          stderr: '',
        }
      }
      return undefined
    })
    await app.close()
    app = await buildApp(db, host)

    const { status, body } = await provisionWorkspace(app, alice, { name: 'Ports', scope: 'org' })
    expect(status).toBe(200)
    expect(body.workspace?.httpPort).toBe(3101)
    expect(body.workspace?.httpsPort).toBe(8545)
    expect(body.workspace?.url).toBe(`https://${TAILNET_DNS}:8545/`)
    expect(host.lines()).toContain('tailscale serve --bg --https=8545 3101')
  })

  it('honours explicit ports and tailnet DNS (no discovery needed)', async () => {
    await app.close()
    app = await buildApp(db, host, {
      httpPort: 4100,
      httpsPort: 9443,
      tailnetDns: 'explicit.example.ts.net',
    })

    const { status, body } = await provisionWorkspace(app, alice, { name: 'Explicit' })
    expect(status).toBe(200)
    expect(body.workspace?.httpPort).toBe(4100)
    expect(body.workspace?.httpsPort).toBe(9443)
    expect(body.workspace?.url).toBe('https://explicit.example.ts.net:9443/')
    expect(body.workspace?.containerName).toBe(
      provisionContainerName(alice.slug, body.workspace?.id ?? ''),
    )
    // Port discovery is bypassed entirely.
    expect(host.dockerCalls().some((call) => call.args[0] === 'ps')).toBe(false)
    expect(host.tailscaleCalls().some((call) => call.args[0] === 'serve' && call.args[1] === 'status')).toBe(
      false,
    )
  })

  it('resolves the tailnet DNS name from tailscale status and strips the trailing dot', async () => {
    await app.close()
    app = await buildApp(db, host, { tailnetDns: undefined })
    const { status, body } = await provisionWorkspace(app, alice, { name: 'DNS' })
    expect(status).toBe(200)
    expect(body.workspace?.url).toBe(`https://${TAILNET_DNS}:8544/`)
    expect(host.lines()).toContain('tailscale status --json')
  })

  it('falls back to the hostname when tailscale status cannot report a DNS name', async () => {
    host = createFakeHost((command, args) =>
      command === 'tailscale' && args[0] === 'status'
        ? { code: 1, stdout: '', stderr: 'tailscale is not running' }
        : undefined,
    )
    await app.close()
    app = await buildApp(db, host, { tailnetDns: undefined, hostname: 'fallback-host' })

    const { status, body } = await provisionWorkspace(app, alice, { name: 'Fallback' })
    expect(status).toBe(200)
    expect(body.workspace?.url).toBe('https://fallback-host:8544/')
  })

  it('uses the macOS Tailscale app CLI when its candidate path exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'overseeker-tailscale-'))
    const cli = join(dir, 'Tailscale')
    await writeFile(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    try {
      await app.close()
      const cliHost = createFakeHost()
      app = await buildApp(db, cliHost, { tailscaleBin: undefined, tailscaleCandidates: [cli] })
      const { status } = await provisionWorkspace(app, alice, { name: 'App CLI' })
      expect(status).toBe(200)
      const serveCalls = cliHost.calls.filter((call) => call.command === cli)
      expect(serveCalls.length).toBeGreaterThan(0)
      expect(serveCalls.every((call) => call.command === cli)).toBe(true)
      expect(serveCalls.some((call) => call.args[0] === 'serve' && call.args[1] === '--bg')).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns 502, cleans up the container and leaks no password when docker run fails', async () => {
    host = createFakeHost((command, args) => {
      if (command === 'docker' && args[0] === 'run') {
        // Even an intentionally leaky stderr must never reach the response.
        return {
          code: 125,
          stdout: '',
          stderr: `failed: ${passwordFromDockerRun(args)}`,
        }
      }
      return undefined
    })
    await app.close()
    app = await buildApp(db, host)

    const { status, body } = await provisionWorkspace(app, alice, { name: 'Broken' })
    expect(status).toBe(502)
    expect(body.error).toBeTruthy()
    expect(body.password).toBeUndefined()
    expect(body.workspace).toBeUndefined()
    expect(body.error).not.toMatch(/OPENCHAMBER_UI_PASSWORD/)

    // Nothing was published, the partial container was removed, no row exists.
    expect(host.tailscaleCalls().some((call) => call.args[0] === 'serve' && call.args[1] === '--bg')).toBe(
      false,
    )
    const generated = passwordFromDockerRun(
      host.dockerCalls().find((call) => call.args[0] === 'run')?.args ?? [],
    )
    expect(generated.length).toBeGreaterThanOrEqual(43)
    expect(body.error).not.toContain(generated)
    expect(host.lines()).toContain(`docker rm -f ${containerNameFromDockerRun(host)}`)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE org_id = $1', [alice.orgId])).toBeUndefined()
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
  })

  it('returns 503 and undoes container + serve rule when tailscale serve fails', async () => {
    host = createFakeHost((command, args) =>
      command === 'tailscale' && args[0] === 'serve' && args[1] === '--bg'
        ? { code: 1, stdout: '', stderr: 'serve denied' }
        : undefined,
    )
    await app.close()
    app = await buildApp(db, host)

    const { status, body } = await provisionWorkspace(app, alice, { name: 'Unpublished' })
    expect(status).toBe(503)
    expect(body.error).toBeTruthy()
    expect(body.password).toBeUndefined()
    expect(body.workspace).toBeUndefined()

    const generated = passwordFromDockerRun(
      host.dockerCalls().find((call) => call.args[0] === 'run')?.args ?? [],
    )
    expect(body.error).not.toContain(generated)

    const containerName = containerNameFromDockerRun(host)
    expect(host.lines()).toContain(`tailscale serve --https=8544 off`)
    expect(host.lines()).toContain(`docker rm -f ${containerName}`)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE org_id = $1', [alice.orgId])).toBeUndefined()
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
  })
})

/** The `--name` value from the recorded `docker run` argv. */
function containerNameFromDockerRun(host: FakeHost): string {
  const run = host.dockerCalls().find((call) => call.args[0] === 'run')
  const nameIndex = run?.args.indexOf('--name') ?? -1
  return nameIndex >= 0 ? (run?.args[nameIndex + 1] ?? '') : ''
}

/* ------------------------------------------------------------------------- */
/* Lifecycle                                                                 */
/* ------------------------------------------------------------------------- */

describe('provisioned workspace lifecycle', () => {
  let db: Db
  let app: FastifyInstance
  let host: FakeHost
  let alice: TestUser
  let bob: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    host = createFakeHost()
    app = await buildApp(db, host)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
    await joinOrg(db, bob, alice.orgId, 'member')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('lets the owner of a user-scoped workspace start/stop/restart it, and refuses shared rows', async () => {
    const own = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: bob.id,
      createdBy: bob.id,
      name: 'Bob chamber',
    })
    const shared = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Shared chamber',
    })

    const started = await lifecycle(app, bob, own.id, 'start')
    expect(started.status).toBe(200)
    expect(started.body.workspace?.provisioned).toBe(true)
    expect(started.body.workspace?.status).toBe('running')
    expect(started.body.workspace?.containerName).toBe(own.containerName)
    expect(host.lines()).toContain(`docker start ${own.containerName}`)
    expect(host.lines()).toContain(`tailscale serve --bg --https=${own.httpsPort} ${own.httpPort}`)

    const stopped = await lifecycle(app, bob, own.id, 'stop')
    expect(stopped.status).toBe(200)
    expect(stopped.body.workspace?.status).toBe('stopped')
    expect(host.lines()).toContain(`docker stop ${own.containerName}`)

    const restarted = await lifecycle(app, bob, own.id, 'restart')
    expect(restarted.status).toBe(200)
    expect(restarted.body.workspace?.status).toBe('running')
    expect(host.lines()).toContain(`docker restart ${own.containerName}`)

    // A member cannot touch an org-shared row...
    const denied = await lifecycle(app, bob, shared.id, 'start')
    expect(denied.status).toBe(403)
    expect(host.lines()).not.toContain(`docker start ${shared.containerName}`)

    // ...but an owner can.
    expect((await lifecycle(app, alice, shared.id, 'start')).status).toBe(200)
    expect(host.lines()).toContain(`docker start ${shared.containerName}`)

    // Every action is audited with the workspace as the target and no secrets.
    const auditRows = await workspaceAuditRows(db, alice.orgId)
    const actions = auditRows.map((row) => row.action)
    expect(actions).toContain(AUDIT_ACTIONS.workspaceStart)
    expect(actions).toContain(AUDIT_ACTIONS.workspaceStop)
    expect(actions).toContain(AUDIT_ACTIONS.workspaceRestart)
    for (const row of auditRows) {
      expect(row.target_type).toBe('workspace')
      expect(row.actor_user_id).toBeTruthy()
    }
    expect(JSON.stringify(auditRows)).not.toMatch(/password|OPENCHAMBER_UI_PASSWORD/)
  })

  it('rejects external add-by-URL links with 400 and keeps DELETE unchanged', async () => {
    const externalId = await seedExternalWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Hand-added chamber',
    })

    for (const action of ['start', 'stop', 'restart', 'deprovision'] as const) {
      const res = await lifecycle(app, alice, externalId, action)
      expect(res.status, action).toBe(400)
      expect(res.body.error).toMatch(/provisioned/i)
    }
    expect(host.calls).toHaveLength(0)

    // External links are still removed by the existing DELETE route.
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/workspaces/${externalId}`,
      headers: { cookie: alice.cookie },
    })
    expect(deleted.statusCode).toBe(200)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE id = $1', [externalId])).toBeUndefined()
  })

  it('is org scoped: another org gets 404 on every lifecycle route', async () => {
    const carol = await registerUser(app, 'carol@example.com', 'Carol')
    const seeded = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: alice.id,
      createdBy: alice.id,
    })

    for (const action of ['start', 'stop', 'restart', 'deprovision'] as const) {
      const res = await lifecycle(app, carol, seeded.id, action)
      expect(res.status, action).toBe(404)
    }
    expect(host.calls).toHaveLength(0)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE id = $1', [seeded.id])).toBeTruthy()
  })

  it('deprovisions the container and serve rule, keeping data volumes by default', async () => {
    const seeded = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Doomed chamber',
    })

    const res = await lifecycle(app, alice, seeded.id, 'deprovision')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, purged: false })

    expect(host.lines()).toContain(`docker rm -f ${seeded.containerName}`)
    expect(host.lines()).toContain(`tailscale serve --https=${seeded.httpsPort} off`)
    // No data volume is deleted unless `purge` is requested.
    expect(host.lines().some((line) => line.startsWith('docker volume rm'))).toBe(false)

    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE id = $1', [seeded.id])).toBeUndefined()
    const auditRows = await workspaceAuditRows(db, alice.orgId)
    expect(auditRows.map((row) => row.action)).toEqual([AUDIT_ACTIONS.workspaceDeprovision])
    expect(JSON.parse(auditRows[0]?.metadata_json ?? 'null')).toEqual({
      name: 'Doomed chamber',
      kind: 'openchamber',
      containerName: seeded.containerName,
      purge: false,
    })
  })

  it('purges the four data volumes only with { purge: true }', async () => {
    const seeded = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })

    const res = await lifecycle(app, alice, seeded.id, 'deprovision', { purge: true })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, purged: true })

    for (const suffix of ['config', 'data', 'ssh', 'workspaces']) {
      expect(host.lines()).toContain(`docker volume rm ${seeded.containerName}-${suffix}`)
    }
    const auditRows = await workspaceAuditRows(db, alice.orgId)
    expect(JSON.parse(auditRows[0]?.metadata_json ?? 'null')).toMatchObject({ purge: true })
  })

  it('requires owner/admin to deprovision; a member may not remove a workspace', async () => {
    const seeded = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: bob.id,
      createdBy: bob.id,
    })

    const denied = await lifecycle(app, bob, seeded.id, 'deprovision')
    expect(denied.status).toBe(403)
    expect(host.calls).toHaveLength(0)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE id = $1', [seeded.id])).toBeTruthy()

    expect((await lifecycle(app, alice, seeded.id, 'deprovision')).status).toBe(200)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE id = $1', [seeded.id])).toBeUndefined()
  })

  it('keeps the row and returns 502 when the container cannot be removed', async () => {
    const seeded = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })
    host = createFakeHost((command, args) =>
      command === 'docker' && args[0] === 'rm'
        ? { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }
        : undefined,
    )
    await app.close()
    app = await buildApp(db, host)

    const res = await lifecycle(app, alice, seeded.id, 'deprovision')
    expect(res.status).toBe(502)
    expect(res.body.error).toBeTruthy()
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE id = $1', [seeded.id])).toBeTruthy()
    expect(await workspaceAuditRows(db, alice.orgId)).toEqual([])
  })

  it('treats an already-missing container as a successful deprovision', async () => {
    const seeded = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })
    host = createFakeHost((command, args) =>
      command === 'docker' && args[0] === 'rm'
        ? { code: 1, stdout: '', stderr: `Error: No such container: ${String(args[2])}` }
        : undefined,
    )
    await app.close()
    app = await buildApp(db, host)

    const res = await lifecycle(app, alice, seeded.id, 'deprovision')
    expect(res.status).toBe(200)
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE id = $1', [seeded.id])).toBeUndefined()
  })

  it('returns 502 when start/stop/restart fails, keeping the row', async () => {
    const seeded = await seedProvisionedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })
    host = createFakeHost((command, args) =>
      command === 'docker' && (args[0] === 'start' || args[0] === 'stop' || args[0] === 'restart')
        ? { code: 1, stdout: '', stderr: 'daemon unreachable' }
        : undefined,
    )
    await app.close()
    app = await buildApp(db, host)

    for (const action of ['start', 'stop', 'restart'] as const) {
      const res = await lifecycle(app, alice, seeded.id, action)
      expect(res.status, action).toBe(502)
      expect(res.body.error).toBeTruthy()
    }
    expect(await db.get('SELECT 1 AS x FROM workspaces WHERE id = $1', [seeded.id])).toBeTruthy()
  })
})
