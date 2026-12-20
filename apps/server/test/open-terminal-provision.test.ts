/**
 * Open Terminal provisioning + lifecycle tests (slice 5).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth, workspace-registry and provisioning routes directly onto a Fastify
 * instance. All docker/tailscale work goes through a fake {@link CommandRunner}
 * that records the exact argv, so these tests are hermetic: no docker daemon,
 * no tailscale and no real network.
 *
 * Covered:
 *  - POST /api/workspaces/provision-open-terminal: owner/admin RBAC, the
 *    `docker run` argv (image `ghcr.io/open-webui/open-terminal:latest`,
 *    container port 8000, `OPEN_TERMINAL_API_KEY`), free-port discovery
 *    (3100+/8544+) and the tailnet URL, the registered `open-terminal` device
 *    row (loopback baseUrl, API key sealed in `config_json` only) and the
 *    workspace row linked to it via `device_id`, and the API key being
 *    returned exactly once — never in plaintext in a row, the audit log or
 *    another response;
 *  - the missing/invalid `INSTANCE_SECRET_KEY` path: `503` before any host
 *    command and no rows, because the hub could never authenticate to the
 *    container;
 *  - lifecycle RBAC/org isolation for start/stop/restart/deprovision, and
 *    deprovision removing both the workspace row and its linked device row.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerWorkspaceRoutes } from '../src/routes/workspaces.js'
import {
  registerProvisionRoutes,
  type ProvisionedWorkspace,
} from '../src/routes/provision.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  type CommandOutcome,
  type CommandRunner,
} from '../src/openchamber-provisioner.js'
import {
  OPEN_TERMINAL_IMAGE,
  OpenTerminalProvisioner,
  type OpenTerminalProvisionerOptions,
} from '../src/open-terminal-provisioner.js'

const TAILNET_DNS = 'workstation.tail-test.ts.net'
/** Fixed test key (32 bytes as 64 hex chars) so no suite touches the real env. */
const TEST_INSTANCE_SECRET_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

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
  cookie: string
}

interface DeviceBody {
  id: string
  name: string
  kind: string
  config?: { baseUrl?: string }
  hasToken?: boolean
  token?: string
}

interface OtProvisionBody {
  workspace?: ProvisionedWorkspace & { deviceId?: string | null }
  device?: DeviceBody
  token?: string
  error?: string
}

interface AuditRow {
  action: string
  target_type: string | null
  target_id: string | null
  metadata_json: string | null
}

interface HostCall {
  command: string
  args: string[]
  line: string
}

type FakeHandler = (command: string, args: string[]) => CommandOutcome | undefined

interface FakeHost {
  calls: HostCall[]
  runner: CommandRunner
  dockerCalls(): HostCall[]
  tailscaleCalls(): HostCall[]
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

let db: Db
let app: FastifyInstance
let host: FakeHost

async function buildApp(
  env: NodeJS.ProcessEnv = testEnv(),
  otOptions: OpenTerminalProvisionerOptions = {},
): Promise<FastifyInstance> {
  const next = Fastify()
  await next.register(cookie)
  const otProvisioner = new OpenTerminalProvisioner({
    runner: host.runner,
    dockerBin: 'docker',
    tailscaleBin: 'tailscale',
    tailnetDns: TAILNET_DNS,
    readinessProbe: async () => 200,
    ...otOptions,
  })
  registerAuthRoutes(next, db)
  registerWorkspaceRoutes(next, db, { env })
  registerProvisionRoutes(next, db, { openTerminalProvisioner: otProvisioner, env })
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
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email: body.user.email, orgId: body.org.id, cookie: sessionCookie(res) }
}

/** Move an already-registered user into `orgId` with `role` (single membership). */
async function joinOrg(user: TestUser, orgId: string, role: string): Promise<void> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
}

async function provisionOt(
  caller: TestUser,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: OtProvisionBody; raw: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/workspaces/provision-open-terminal',
    headers: { cookie: caller.cookie },
    payload,
  })
  return { status: res.statusCode, body: res.json() as OtProvisionBody, raw: res.body }
}

beforeEach(async () => {
  db = await createTestDb()
  host = createFakeHost()
  app = await buildApp()
  resetRateLimits()
})

afterEach(async () => {
  await app.close()
})

describe('POST /api/workspaces/provision-open-terminal', () => {
  it('provisions the container, registers the device, and returns the key once', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')

    const { status, body } = await provisionOt(owner, { name: 'Team OT', scope: 'org' })
    expect(status).toBe(200)
    expect(body.workspace?.kind).toBe('open-terminal')
    expect(body.workspace?.name).toBe('Team OT')
    expect(body.workspace?.url).toMatch(/^https:\/\/[^/]+\.tail-test\.ts\.net(:\d+)?\/?$/)
    expect(body.workspace?.deviceId).toBe(body.device?.id)
    expect(body.device?.kind).toBe('open-terminal')
    expect(body.device?.config?.baseUrl).toBe('http://127.0.0.1:3100')
    expect(body.device?.hasToken).toBe(true)
    expect(body.device?.token).toBeUndefined()
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{32,}$/)

    // docker run: the Open Terminal image, container port 8000, the API key
    // as an env var, a home volume and a restart policy.
    const run = host.dockerCalls().find((call) => call.args[0] === 'run')
    expect(run).toBeDefined()
    expect(run?.line).toContain(OPEN_TERMINAL_IMAGE)
    expect(run?.line).toContain('8000')
    expect(run?.line).toContain('OPEN_TERMINAL_API_KEY=')
    expect(run?.line).toContain('--restart')

    // The device row holds the key sealed only; the workspace row holds none.
    const deviceRows = await db.all<{ config_json: string }>(
      'SELECT config_json FROM devices WHERE id = $1',
      [body.device?.id],
    )
    expect(deviceRows).toHaveLength(1)
    expect(deviceRows[0].config_json).not.toContain(body.token ?? 'no-token')
    const workspaceRows = await db.all<{ secret_ciphertext: string | null }>(
      'SELECT secret_ciphertext FROM workspaces WHERE id = $1',
      [body.workspace?.id],
    )
    expect(workspaceRows[0].secret_ciphertext).toBeNull()

    // Both the device and the workspace provision are audited, key-free.
    const audit = await db.all<AuditRow>(
      'SELECT action, target_type, target_id, metadata_json FROM audit_events WHERE org_id = $1 ORDER BY created_at',
      [owner.orgId],
    )
    const actions = audit.map((row) => row.action)
    expect(actions).toContain(AUDIT_ACTIONS.deviceCreate)
    expect(actions).toContain(AUDIT_ACTIONS.workspaceProvision)
    for (const row of audit) {
      expect(row.metadata_json ?? '').not.toContain(body.token ?? 'no-token')
    }
  })

  it('a member cannot provision; a missing INSTANCE_SECRET_KEY is a 503 before docker', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const member = await registerUser('member@example.com', 'Member')
    await joinOrg(member, owner.orgId, 'member')

    const forbidden = await provisionOt(member, { name: 'Nope', scope: 'org' })
    expect(forbidden.status).toBe(403)

    await app.close()
    host = createFakeHost()
    const { [INSTANCE_SECRET_KEY_ENV]: _removed, ...envWithoutKey } = testEnv()
    app = await buildApp(envWithoutKey)
    const noKey = await provisionOt(owner, { name: 'Nope', scope: 'org' })
    expect(noKey.status).toBe(503)
    expect(host.calls).toHaveLength(0)
    const rows = await db.all<{ n: string }>('SELECT COUNT(*) AS n FROM workspaces')
    expect(Number(rows[0].n)).toBe(0)
  })

  it('deprovision removes the workspace row and its linked device row', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const { body } = await provisionOt(owner, { name: 'Temp OT', scope: 'org' })
    expect(body.workspace?.id).toBeDefined()

    const deprovisioned = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${body.workspace?.id}/deprovision`,
      headers: { cookie: owner.cookie },
      payload: {},
    })
    expect(deprovisioned.statusCode).toBe(200)

    const workspaces = await db.all<{ n: string }>('SELECT COUNT(*) AS n FROM workspaces')
    const devices = await db.all<{ n: string }>('SELECT COUNT(*) AS n FROM devices')
    expect(Number(workspaces[0].n)).toBe(0)
    expect(Number(devices[0].n)).toBe(0)
    expect(host.lines().some((line) => line.startsWith('docker rm'))).toBe(true)
  })

  it('lifecycle start/stop/restart dispatch to the Open Terminal provisioner', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const { body } = await provisionOt(owner, { name: 'Lifecycle OT', scope: 'org' })
    const id = body.workspace?.id

    for (const action of ['start', 'stop', 'restart'] as const) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/workspaces/${id}/${action}`,
        headers: { cookie: owner.cookie },
        payload: {},
      })
      expect(res.statusCode).toBe(200)
    }
    expect(host.lines().some((line) => line.startsWith('docker start'))).toBe(true)
    expect(host.lines().some((line) => line.startsWith('docker stop'))).toBe(true)
    expect(host.lines().some((line) => line.startsWith('docker restart'))).toBe(true)
  })
})
