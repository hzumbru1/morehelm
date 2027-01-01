/**
 * Slice 6 (operations + composition gaps) tests.
 *
 * Runs on isolated in-memory PGlite databases; no docker, network or CLI is
 * touched — the GitHub lookups, the `opencode --version` probe, the loopback
 * readiness probe and the container host are all fakes.
 *
 * Covered:
 *  - upgrade checks (`runUpgradeCheck`): latest versions from canned GitHub
 *    releases, installed versions from the effective image tags and
 *    `opencode --version`, up-to-date comparison, the floating-`latest`
 *    unknown, and a failed lookup recorded per component;
 *  - the upgrade-check scheduler: off by default, ticks with a short
 *    interval, never overlaps, stops cleanly;
 *  - `POST /api/admin/system/upgrade-check`: instance-admin only, returns
 *    the check and audits `system.upgrade_check`, and `GET
 *    /api/admin/system` then carries the last result;
 *  - the open readiness wait: an Open that starts while the instance is
 *    still booting waits for loopback readiness instead of failing the
 *    login, and a never-ready instance is a 502 naming the wait
 *    (`workspace_not_ready`, including the browser redirect);
 *  - shared provisioning: one managed org-scoped OpenChamber per org (a
 *    second shared provision is a 409, a personal provision does not block
 *    it, members cannot provision);
 *  - attachments: upload validation (type/size/tenancy), metadata-only
 *    lists, download, delete rules, and a prompt that carries attachments
 *    into the stored user message (mock harness); PDF uploads (magic-byte
 *    check) and a prompt that extracts a PDF's text — or fails cleanly
 *    when the PDF cannot be read.
 *
 * Not covered here (deferred to the review/bug-checking phase): the ACP
 * content-block mapping against a real OpenCode agent (the harness unit
 * covers the block builder's shape only through the prompt route's stored
 * message), live GitHub/Docker probes, and the UI panels.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import { makePdf } from './helpers/pdf-fixture.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerAttachmentRoutes } from '../src/routes/attachments.js'
import {
  ADMIN_SYSTEM_PATH,
  ADMIN_SYSTEM_UPGRADE_CHECK_PATH,
  registerSystemRoutes,
} from '../src/routes/system.js'
import {
  registerWorkspaceRoutes,
  type OpenChamberLogin,
} from '../src/routes/workspaces.js'
import {
  WORKSPACE_PROVISION_SHARED_PATH,
  registerProvisionRoutes,
} from '../src/routes/provision.js'
import {
  OPENCHAMBER_IMAGE,
  OpenChamberProvisioner,
  type CommandOutcome,
  type CommandRunner,
} from '../src/openchamber-provisioner.js'
import { encryptWorkspaceSecret, INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  compareVersions,
  getLastUpgradeCheck,
  imageTag,
  resolveUpgradeCheckIntervalMs,
  runUpgradeCheck,
  setLastUpgradeCheck,
  startUpgradeCheckScheduler,
  type UpgradeCheckResult,
} from '../src/upgrade-check.js'

/** Fixed test sealing key (32 bytes as 64 hex chars); no suite reads the real env. */
const TEST_SECRET_KEY_HEX =
  'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'
const TAILNET_DNS = 'workstation.tail-test.ts.net'
const HTTP_PORT = 3100
const HTTPS_PORT = 8544
const SESSION_TOKEN = 'oc-session-token'
const MANAGED_PASSWORD = 'managed-ui-password'

function testEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, [INSTANCE_SECRET_KEY_ENV]: TEST_SECRET_KEY_HEX, ...overrides }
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

interface ApiResponse {
  status: number
  body: Record<string, unknown>
  raw: string
  headers: Record<string, unknown>
}

/* ------------------------------------------------------------------------- */
/* Shared helpers                                                            */
/* ------------------------------------------------------------------------- */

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

async function inject(
  app: FastifyInstance,
  options: {
    method: 'GET' | 'POST' | 'DELETE' | 'PUT' | 'PATCH'
    url: string
    user?: TestUser | null
    payload?: unknown
    headers?: Record<string, string>
  },
): Promise<ApiResponse> {
  // The union-typed method/payload does not match Fastify's inject
  // overloads, so the call is cast through `never` and the result is read
  // through a minimal structural type.
  const res = (await app.inject({
    method: options.method,
    url: options.url,
    headers: {
      ...(options.headers ?? {}),
      ...(options.user ? { cookie: options.user.cookie } : {}),
    },
    payload: options.payload,
  } as never)) as unknown as {
    statusCode: number
    body: string
    headers: Record<string, unknown>
    json: () => unknown
  }
  let body: Record<string, unknown> = {}
  try {
    body = res.json() as Record<string, unknown>
  } catch {
    body = {}
  }
  return { status: res.statusCode, body, raw: res.body, headers: res.headers }
}

/* ------------------------------------------------------------------------- */
/* Upgrade checks                                                            */
/* ------------------------------------------------------------------------- */

/** Canned GitHub releases API: repo → latest tag. */
function githubReleasesFetch(tags: Record<string, string>): typeof fetch {
  return (async (url: unknown) => {
    const raw = String(url)
    const repo = raw
      .replace('https://api.github.com/repos/', '')
      .replace('/releases/latest', '')
    const tag = tags[repo]
    if (!tag) {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
    }
    return new Response(
      JSON.stringify({ tag_name: tag, html_url: `https://github.com/${repo}/releases/tag/${tag}` }),
      { status: 200 },
    )
  }) as unknown as typeof fetch
}

const OPENCODE_RUNNER: CommandRunner = async () => ({
  code: 0,
  stdout: 'opencode 1.2.3\n',
  stderr: '',
})

const LATEST_TAGS = {
  'hzumbru1/morehelm': 'v0.2.0',
  'openchamber/openchamber': 'v2.9.1',
  'anomalyco/opencode': 'v2.4.6',
  'open-webui/open-terminal': 'v0.19.0',
}

describe('upgrade checks', () => {
  let db: Db

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    setLastUpgradeCheck(null)
  })

  afterEach(async () => {
    setLastUpgradeCheck(null)
    await db.close()
  })

  it('compares installed versions with the latest releases', async () => {
    const result = await runUpgradeCheck(db, {
      fetchImpl: githubReleasesFetch(LATEST_TAGS),
      runner: OPENCODE_RUNNER,
      appVersion: '0.1.0',
      env: testEnv({
        OPENCHAMBER_IMAGE: 'ghcr.io/openchamber/openchamber:v2.9.1',
        OPEN_TERMINAL_IMAGE: 'ghcr.io/open-webui/open-terminal:v0.18.0',
      }),
    })
    expect(result.components).toHaveLength(4)
    const byId = new Map(result.components.map((c) => [c.component, c]))
    expect(byId.get('morehelm')).toMatchObject({
      installed: '0.1.0',
      latest: 'v0.2.0',
      upToDate: false,
      releaseUrl: 'https://github.com/hzumbru1/morehelm/releases/tag/v0.2.0',
    })
    expect(byId.get('openchamber')).toMatchObject({
      installed: 'v2.9.1',
      latest: 'v2.9.1',
      upToDate: true,
      releaseUrl: 'https://github.com/openchamber/openchamber/releases/tag/v2.9.1',
    })
    expect(byId.get('opencode')).toMatchObject({
      installed: '1.2.3',
      latest: 'v2.4.6',
      upToDate: false,
      releaseUrl: 'https://github.com/anomalyco/opencode/releases/tag/v2.4.6',
    })
    expect(byId.get('open-terminal')).toMatchObject({
      installed: 'v0.18.0',
      latest: 'v0.19.0',
      upToDate: false,
    })
    expect(Date.parse(result.checkedAt)).not.toBeNaN()
  })

  it('reports unknown when the image uses the floating latest tag', async () => {
    const result = await runUpgradeCheck(db, {
      fetchImpl: githubReleasesFetch(LATEST_TAGS),
      runner: OPENCODE_RUNNER,
      env: testEnv(),
    })
    const chamber = result.components.find((c) => c.component === 'openchamber')
    expect(chamber?.installed).toBe(OPENCHAMBER_IMAGE)
    expect(chamber?.latest).toBe('v2.9.1')
    expect(chamber?.upToDate).toBeNull()
    expect(chamber?.note).toMatch(/floating "latest"/)
  })

  it('reports a missing OpenCode install instead of failing the check', async () => {
    const missingRunner: CommandRunner = async () => ({ code: 127, stdout: '', stderr: '' })
    const result = await runUpgradeCheck(db, {
      fetchImpl: githubReleasesFetch(LATEST_TAGS),
      runner: missingRunner,
      env: testEnv(),
    })
    const opencode = result.components.find((c) => c.component === 'opencode')
    expect(opencode?.installed).toBeNull()
    expect(opencode?.latest).toBe('v2.4.6')
    expect(opencode?.upToDate).toBeNull()
    expect(opencode?.note).toMatch(/not installed on the hub host/)
    expect(result.components).toHaveLength(4)
  })

  it('records a failed GitHub lookup per component, not for the whole check', async () => {
    const failingFetch = (async () => {
      throw new Error('network down')
    }) as unknown as typeof fetch
    const result = await runUpgradeCheck(db, {
      fetchImpl: failingFetch,
      runner: OPENCODE_RUNNER,
      env: testEnv(),
    })
    expect(result.components).toHaveLength(4)
    for (const component of result.components) {
      expect(component.latest).toBeNull()
      expect(component.upToDate).toBeNull()
      expect(component.error).toMatch(/GitHub releases API/)
    }
  })

  it('parses image tags and compares versions', () => {
    expect(imageTag('ghcr.io/openchamber/openchamber:v2.9.1')).toBe('v2.9.1')
    expect(imageTag('ghcr.io/openchamber/openchamber:latest')).toBe('latest')
    expect(imageTag('ghcr.io/openchamber/openchamber')).toBeNull()
    expect(imageTag('ghcr.io/openchamber/openchamber:v2.9.1@sha256:abc')).toBe('v2.9.1')
    expect(compareVersions('v2.9.1', 'v2.9.1')).toBe(0)
    expect(compareVersions('1.2.3', 'v2.4.6')).toBeLessThan(0)
    expect(compareVersions('v0.19.0', 'v0.18.0')).toBeGreaterThan(0)
    expect(compareVersions('latest', 'v2.9.1')).toBeNull()
  })

  it('is off by default and ticks on a short interval when enabled', async () => {
    expect(resolveUpgradeCheckIntervalMs({ env: {} })).toBe(0)
    expect(resolveUpgradeCheckIntervalMs({ env: { UPGRADE_CHECK_INTERVAL_MS: '60000' } })).toBe(60000)

    const seen: UpgradeCheckResult[] = []
    const canned: UpgradeCheckResult = { checkedAt: new Date().toISOString(), components: [] }
    const stop = startUpgradeCheckScheduler(db, {
      intervalMs: 15,
      runCheck: async () => canned,
      onCheck: (result) => seen.push(result),
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    stop()
    stop()
    expect(seen.length).toBeGreaterThanOrEqual(1)
    expect(seen[0]).toBe(canned)
    expect(getLastUpgradeCheck()).toBe(canned)
    const countAfterStop = seen.length
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(seen.length).toBe(countAfterStop)
  })

  it('does not start a scheduler when the interval is off', () => {
    let calls = 0
    const stop = startUpgradeCheckScheduler(db, {
      intervalMs: 0,
      runCheck: async () => {
        calls += 1
        return { checkedAt: new Date().toISOString(), components: [] }
      },
    })
    stop()
    expect(calls).toBe(0)
  })
})

describe('upgrade-check routes', () => {
  let db: Db
  let app: FastifyInstance
  let admin: TestUser
  let member: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    setLastUpgradeCheck(null)
    const host = createFakeHost()
    app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerSystemRoutes(app, db, {
      runner: host.runner,
      pullRunner: host.runner,
      env: testEnv({
        OPENCHAMBER_IMAGE: 'ghcr.io/openchamber/openchamber:v2.9.1',
        OPEN_TERMINAL_IMAGE: 'ghcr.io/open-webui/open-terminal:v0.19.0',
      }),
      upgradeCheck: {
        fetchImpl: githubReleasesFetch(LATEST_TAGS),
        runner: OPENCODE_RUNNER,
        env: testEnv({
          OPENCHAMBER_IMAGE: 'ghcr.io/openchamber/openchamber:v2.9.1',
          OPEN_TERMINAL_IMAGE: 'ghcr.io/open-webui/open-terminal:v0.19.0',
        }),
      },
    })
    await app.ready()
    admin = await registerUser(app, 'alice@example.com', 'Alice')
    member = await registerUser(app, 'bob@example.com', 'Bob')
  })

  afterEach(async () => {
    setLastUpgradeCheck(null)
    await app.close()
    await db.close()
  })

  it('returns an empty result before any check and the last result after one', async () => {
    const before = await inject(app, { method: 'GET', url: ADMIN_SYSTEM_UPGRADE_CHECK_PATH, user: admin })
    expect(before.status).toBe(200)
    expect(before.body).toEqual({ checkedAt: null, components: [] })

    const run = await inject(app, { method: 'POST', url: ADMIN_SYSTEM_UPGRADE_CHECK_PATH, user: admin })
    expect(run.status).toBe(200)
    const components = run.body.components as Array<Record<string, unknown>>
    expect(components).toHaveLength(4)
    expect(components.find((c) => c.component === 'opencode')?.upToDate).toBe(false)

    const after = await inject(app, { method: 'GET', url: ADMIN_SYSTEM_UPGRADE_CHECK_PATH, user: admin })
    expect(after.status).toBe(200)
    expect(after.body).toEqual(run.body)

    const info = await inject(app, { method: 'GET', url: ADMIN_SYSTEM_PATH, user: admin })
    expect(info.status).toBe(200)
    expect(info.body.upgradeCheck).toEqual(run.body)

    const audits = await db.all<{ action: string; metadata_json: string | null }>(
      "SELECT action, metadata_json FROM audit_events WHERE action = 'system.upgrade_check'",
    )
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0]?.metadata_json ?? 'null')).toEqual({
      components: ['morehelm', 'openchamber', 'opencode', 'open-terminal'],
      updatesAvailable: ['opencode'],
    })
  })

  it('refuses non-admins and anonymous callers', async () => {
    expect((await inject(app, { method: 'GET', url: ADMIN_SYSTEM_UPGRADE_CHECK_PATH, user: member })).status).toBe(403)
    expect((await inject(app, { method: 'POST', url: ADMIN_SYSTEM_UPGRADE_CHECK_PATH, user: member })).status).toBe(403)
    expect((await inject(app, { method: 'GET', url: ADMIN_SYSTEM_UPGRADE_CHECK_PATH })).status).toBe(401)
    expect((await inject(app, { method: 'POST', url: ADMIN_SYSTEM_UPGRADE_CHECK_PATH })).status).toBe(401)
  })
})

/* ------------------------------------------------------------------------- */
/* Open readiness wait                                                       */
/* ------------------------------------------------------------------------- */

interface LoginCall {
  url: string
}

function createFakeLogin(): { calls: LoginCall[]; login: OpenChamberLogin } {
  const calls: LoginCall[] = []
  return {
    calls,
    login: async (input) => {
      calls.push({ url: input.url })
      return {
        ok: true,
        status: 200,
        setCookies: [`oc_ui_session_${HTTP_PORT}=${SESSION_TOKEN}; Path=/; HttpOnly`],
      }
    },
  }
}

async function seedManagedWorkspace(
  db: Db,
  input: { orgId: string; ownerUserId: string | null; createdBy: string },
): Promise<string> {
  const id = newId()
  await db.run(
    `INSERT INTO workspaces
       (id, org_id, owner_user_id, name, kind, url,
        container_name, http_port, https_port, secret_ciphertext, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      input.orgId,
      input.ownerUserId,
      'Managed chamber',
      'openchamber',
      `https://${TAILNET_DNS}:${HTTPS_PORT}/`,
      `morehelm-oc-test-${id.slice(0, 8)}`,
      HTTP_PORT,
      HTTPS_PORT,
      encryptWorkspaceSecret(MANAGED_PASSWORD, testEnv()),
      input.createdBy,
      nowIso(),
    ],
  )
  return id
}

describe('open readiness wait', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let workspaceId: string
  let fakeLogin: ReturnType<typeof createFakeLogin>
  let probeStatuses: Array<number | null>
  let probeCalls: number

  async function buildOpenApp(): Promise<FastifyInstance> {
    const next = Fastify()
    await next.register(cookie)
    registerAuthRoutes(next, db)
    registerWorkspaceRoutes(next, db, {
      openChamberLogin: fakeLogin.login,
      env: testEnv({ PUBLIC_URL: 'https://hub.tail-test.ts.net' }),
      readinessProbe: async () => {
        probeCalls += 1
        return probeStatuses.length > 0 ? (probeStatuses.shift() ?? null) : 200
      },
      readinessTimeoutMs: 100,
      readinessPollIntervalMs: 10,
      sleep: async () => undefined,
    })
    await next.ready()
    return next
  }

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    fakeLogin = createFakeLogin()
    probeStatuses = []
    probeCalls = 0
    app = await buildOpenApp()
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    workspaceId = await seedManagedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
    })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  /** Open through the SPA flow: mint a hand-off token, then navigate. */
  async function openWithHandoff(headers: Record<string, string> = {}) {
    const minted = await inject(app, {
      method: 'POST',
      url: `/api/workspaces/${workspaceId}/open-token`,
      user: alice,
    })
    expect(minted.status).toBe(200)
    const openUrl = String(minted.body.openUrl ?? '')
    expect(openUrl).toContain('?hand-off=')
    return inject(app, { method: 'GET', url: openUrl, user: alice, headers })
  }

  it('waits for loopback readiness before logging in', async () => {
    probeStatuses = [null, null, 200]
    const res = await openWithHandoff()
    expect(res.status).toBe(302)
    expect(res.headers.location).toBe(`https://${TAILNET_DNS}:${HTTPS_PORT}/`)
    expect(probeCalls).toBe(3)
    expect(fakeLogin.calls).toHaveLength(1)
    expect(fakeLogin.calls[0]?.url).toBe(`http://127.0.0.1:${HTTP_PORT}/auth/session`)
  })

  it('answers 502 naming the wait when the instance never becomes ready', async () => {
    probeStatuses = [null, null, null, null, null, null, null, null, null, null, null]
    const res = await openWithHandoff()
    expect(res.status).toBe(502)
    expect(String(res.body.error ?? '')).toMatch(/still starting/)
    expect(fakeLogin.calls).toHaveLength(0)
  })

  it('redirects a browser navigation with workspace_not_ready on timeout', async () => {
    probeStatuses = [null, null, null, null, null, null, null, null, null, null, null]
    const res = await openWithHandoff({ accept: 'text/html' })
    expect(res.status).toBe(302)
    expect(res.headers.location).toBe('/?open_error=workspace_not_ready')
    expect(fakeLogin.calls).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------------- */
/* Shared provisioning                                                       */
/* ------------------------------------------------------------------------- */

interface HostCall {
  command: string
  args: string[]
  line: string
}

type FakeHandler = (command: string, args: string[]) => CommandOutcome | undefined

interface FakeHost {
  calls: HostCall[]
  runner: CommandRunner
}

function createFakeHost(handler: FakeHandler = () => undefined): FakeHost {
  const calls: HostCall[] = []
  const runner: CommandRunner = async (command, args) => {
    const argv = [...args]
    calls.push({ command, args: argv, line: [command, ...argv].join(' ') })
    if (command === 'tailscale' && args[0] === 'status' && args[1] === '--json') {
      return { code: 0, stdout: JSON.stringify({ Self: { DNSName: `${TAILNET_DNS}.` } }), stderr: '' }
    }
    if (command === 'docker' && args[0] === 'inspect') {
      return { code: 0, stdout: 'running\n', stderr: '' }
    }
    return handler(command, argv) ?? { code: 0, stdout: '', stderr: '' }
  }
  return { calls, runner }
}

describe('shared provisioning', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let bob: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    const host = createFakeHost()
    const provisioner = new OpenChamberProvisioner({
      runner: host.runner,
      dockerBin: 'docker',
      tailscaleBin: 'tailscale',
      tailnetDns: TAILNET_DNS,
    })
    app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerWorkspaceRoutes(app, db, { provisioner, env: testEnv() })
    registerProvisionRoutes(app, db, { provisioner, env: testEnv() })
    await app.ready()
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
    await joinOrg(db, bob, alice.orgId, 'member')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  async function provisionShared(user: TestUser, name: string): Promise<ApiResponse> {
    return inject(app, {
      method: 'POST',
      url: WORKSPACE_PROVISION_SHARED_PATH,
      user,
      payload: { name },
    })
  }

  it('provisions one org-shared workspace and refuses a second', async () => {
    const first = await provisionShared(alice, 'Team Chamber')
    expect(first.status).toBe(200)
    const workspace = first.body.workspace as Record<string, unknown>
    expect(workspace.ownerUserId).toBeNull()
    expect(workspace.kind).toBe('openchamber')
    expect(workspace.provisioned).toBe(true)
    expect(typeof first.body.password).toBe('string')
    expect(String(first.body.password).length).toBeGreaterThanOrEqual(43)

    const second = await provisionShared(alice, 'Second Chamber')
    expect(second.status).toBe(409)
    expect(String(second.body.error ?? '')).toMatch(/already has a shared OpenChamber workspace/)

    // The shared row is visible to every org member through the list.
    const list = await inject(app, { method: 'GET', url: '/api/workspaces', user: bob })
    expect(list.status).toBe(200)
    const rows = list.body.workspaces as Array<Record<string, unknown>>
    expect(rows.map((row) => row.id)).toContain(workspace.id)

    const audits = await db.all<{ metadata_json: string | null }>(
      "SELECT metadata_json FROM audit_events WHERE action = 'workspace.provision'",
    )
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0]?.metadata_json ?? 'null')).toMatchObject({ shared: true, scope: 'org' })
  })

  it('refuses a shared provision while an org-scoped provision already exists', async () => {
    const provisioned = await inject(app, {
      method: 'POST',
      url: '/api/workspaces/provision',
      user: alice,
      payload: { name: 'Org Chamber', scope: 'org' },
    })
    expect(provisioned.status).toBe(200)
    const shared = await provisionShared(alice, 'Team Chamber')
    expect(shared.status).toBe(409)
  })

  it('allows a shared provision when only a personal provision exists', async () => {
    const personal = await inject(app, {
      method: 'POST',
      url: '/api/workspaces/provision',
      user: alice,
      payload: { name: 'Alice Chamber', scope: 'user' },
    })
    expect(personal.status).toBe(200)
    const shared = await provisionShared(alice, 'Team Chamber')
    expect(shared.status).toBe(200)
  })

  it('refuses members and anonymous callers', async () => {
    expect((await provisionShared(bob, 'Team Chamber')).status).toBe(403)
    expect((await inject(app, { method: 'POST', url: WORKSPACE_PROVISION_SHARED_PATH, payload: { name: 'x' } })).status).toBe(401)
  })
})

/* ------------------------------------------------------------------------- */
/* Attachments                                                               */
/* ------------------------------------------------------------------------- */

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const TINY_TEXT_BASE64 = Buffer.from('hello attachment\n', 'utf8').toString('base64')

describe('chat attachments', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let bob: TestUser
  let deviceId: string
  let conversationId: string

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerDeviceRoutes(app, db)
    registerConversationRoutes(app, db)
    registerChatRoutes(app, db)
    registerAttachmentRoutes(app, db)
    await app.ready()
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
    const device = await inject(app, {
      method: 'POST',
      url: '/api/devices',
      user: alice,
      payload: { name: 'laptop', kind: 'local' },
    })
    expect(device.status).toBe(200)
    deviceId = String((device.body as Record<string, unknown>).id ?? '')
    const conversation = await inject(app, {
      method: 'POST',
      url: '/api/conversations',
      user: alice,
      payload: { deviceId, harness: 'mock' },
    })
    expect(conversation.status).toBe(200)
    conversationId = String((conversation.body as Record<string, unknown>).id ?? '')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  async function upload(
    user: TestUser,
    convId: string,
    payload: Record<string, unknown>,
  ): Promise<ApiResponse> {
    return inject(app, {
      method: 'POST',
      url: `/api/conversations/${convId}/attachments`,
      user,
      payload,
    })
  }

  it('uploads an image, lists metadata only, and downloads the bytes', async () => {
    const created = await upload(alice, conversationId, {
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: TINY_PNG_BASE64,
    })
    expect(created.status).toBe(200)
    const attachment = created.body.attachment as Record<string, unknown>
    expect(attachment.filename).toBe('shot.png')
    expect(attachment.mimeType).toBe('image/png')
    expect(attachment.sizeBytes).toBeGreaterThan(0)
    expect(created.body.attachment).not.toHaveProperty('dataBase64')

    const list = await inject(app, {
      method: 'GET',
      url: `/api/conversations/${conversationId}/attachments`,
      user: alice,
    })
    expect(list.status).toBe(200)
    expect((list.body.attachments as unknown[])).toHaveLength(1)

    const download = await inject(app, {
      method: 'GET',
      url: `/api/conversations/${conversationId}/attachments/${String(attachment.id ?? '')}`,
      user: alice,
    })
    expect(download.status).toBe(200)
    const downloaded = download.body.attachment as Record<string, unknown>
    expect(downloaded.dataBase64).toBe(TINY_PNG_BASE64)
  })

  it('takes any file as what its content is, up to the size limit', async () => {
    const badType = await upload(alice, conversationId, {
      filename: 'run.exe',
      mimeType: 'application/x-msdownload',
      dataBase64: TINY_TEXT_BASE64,
    })
    expect(badType.status).toBe(200)
    expect((badType.body.attachment as Record<string, unknown>).mimeType).toBe('text/plain')

    const mismatched = await upload(alice, conversationId, {
      filename: 'not-a-png.png',
      mimeType: 'image/png',
      dataBase64: TINY_TEXT_BASE64,
    })
    expect(mismatched.status).toBe(200)
    expect((mismatched.body.attachment as Record<string, unknown>).mimeType).toBe('text/plain')

    const oversize = await upload(alice, conversationId, {
      filename: 'big.bin',
      mimeType: 'text/plain',
      dataBase64: Buffer.alloc(20 * 1024 * 1024 + 1, 'a').toString('base64'),
    })
    expect(oversize.status).toBe(400)

    // Text files may be larger than the old 5 MB; a larger picture is a file, not an image block.
    const large = await upload(alice, conversationId, {
      filename: 'large.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.alloc(8 * 1024 * 1024, 'a').toString('base64'),
    })
    expect(large.status).toBe(200)
    const picture = Buffer.alloc(5 * 1024 * 1024 + 1)
    Buffer.from(TINY_PNG_BASE64, 'base64').copy(picture)
    const largePicture = await upload(alice, conversationId, {
      filename: 'large.png',
      mimeType: 'image/png',
      dataBase64: picture.toString('base64'),
    })
    expect(largePicture.status).toBe(200)
    expect((largePicture.body.attachment as Record<string, unknown>).mimeType).toBe('application/octet-stream')

    const traversal = await upload(alice, conversationId, {
      filename: '../../etc/passwd',
      mimeType: 'text/plain',
      dataBase64: TINY_TEXT_BASE64,
    })
    expect(traversal.status).toBe(200)
    expect((traversal.body.attachment as Record<string, unknown>).filename).toBe('passwd')
  })

  it('is tenancy-scoped: foreign conversations and anonymous callers are 404/401', async () => {
    const foreign = await upload(bob, conversationId, {
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: TINY_PNG_BASE64,
    })
    expect(foreign.status).toBe(404)
    const missing = await upload(alice, 'no-such-conversation', {
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: TINY_PNG_BASE64,
    })
    expect(missing.status).toBe(404)
    const anonymous = await inject(app, {
      method: 'POST',
      url: `/api/conversations/${conversationId}/attachments`,
      payload: { filename: 'shot.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 },
    })
    expect(anonymous.status).toBe(401)
  })

  it('carries attachments into the stored user message on prompt', async () => {
    const image = await upload(alice, conversationId, {
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: TINY_PNG_BASE64,
    })
    const text = await upload(alice, conversationId, {
      filename: 'notes.txt',
      mimeType: 'text/plain',
      dataBase64: TINY_TEXT_BASE64,
    })
    const imageId = String((image.body.attachment as Record<string, unknown>).id ?? '')
    const textId = String((text.body.attachment as Record<string, unknown>).id ?? '')

    const prompt = await inject(app, {
      method: 'POST',
      url: `/api/conversations/${conversationId}/prompt`,
      user: alice,
      payload: { text: 'What is in these files?', attachmentIds: [imageId, textId] },
    })
    expect(prompt.status).toBe(202)

    const messages = await inject(app, {
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      user: alice,
    })
    expect(messages.status).toBe(200)
    const rows = messages.body as unknown as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.role).toBe('user')
    expect(rows[0]?.content).toBe('What is in these files?')
    const attached = rows[0]?.attachments as Array<Record<string, unknown>> | undefined
    expect(attached?.map((entry) => entry.filename).sort()).toEqual(['notes.txt', 'shot.png'])
    expect(attached?.[0]).not.toHaveProperty('dataBase64')

    // A referenced attachment cannot be deleted (it is part of the transcript).
    const del = await inject(app, {
      method: 'DELETE',
      url: `/api/conversations/${conversationId}/attachments/${imageId}`,
      user: alice,
    })
    expect(del.status).toBe(400)
  })

  it('allows an attachments-only prompt and rejects unknown attachment ids with nothing stored', async () => {
    const image = await upload(alice, conversationId, {
      filename: 'shot.png',
      mimeType: 'image/png',
      dataBase64: TINY_PNG_BASE64,
    })
    const imageId = String((image.body.attachment as Record<string, unknown>).id ?? '')

    const prompt = await inject(app, {
      method: 'POST',
      url: `/api/conversations/${conversationId}/prompt`,
      user: alice,
      payload: { text: '', attachmentIds: [imageId] },
    })
    expect(prompt.status).toBe(202)

    const messages = await inject(app, {
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      user: alice,
    })
    const rows = messages.body as unknown as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.content).toBe('')

    // A second conversation: the first one's mock run is still active (it
    // waits for its permission answer), so a second prompt there would be a
    // 409 for the wrong reason.
    const second = await inject(app, {
      method: 'POST',
      url: '/api/conversations',
      user: alice,
      payload: { deviceId, harness: 'mock' },
    })
    expect(second.status).toBe(200)
    const secondId = String((second.body as Record<string, unknown>).id ?? '')

    const bad = await inject(app, {
      method: 'POST',
      url: `/api/conversations/${secondId}/prompt`,
      user: alice,
      payload: { text: 'hello', attachmentIds: ['no-such-attachment'] },
    })
    expect(bad.status).toBe(404)

    // The failed prompt stored no message.
    const secondMessages = await inject(app, {
      method: 'GET',
      url: `/api/conversations/${secondId}/messages`,
      user: alice,
    })
    expect(secondMessages.body as unknown as unknown[]).toHaveLength(0)

    // A prompt with no text and no attachments is still a 400.
    const empty = await inject(app, {
      method: 'POST',
      url: `/api/conversations/${secondId}/prompt`,
      user: alice,
      payload: { text: '   ' },
    })
    expect(empty.status).toBe(400)

    // More than ten attachments on one prompt is a 400.
    const tooMany = await inject(app, {
      method: 'POST',
      url: `/api/conversations/${secondId}/prompt`,
      user: alice,
      payload: { text: 'hi', attachmentIds: [...'abcdefghijk'] },
    })
    expect(tooMany.status).toBe(400)
  })

  it('uploads a PDF, and keeps non-PDF bytes declared as PDF as text', async () => {
    const pdf = await upload(alice, conversationId, {
      filename: 'doc.pdf',
      mimeType: 'application/pdf',
      dataBase64: makePdf([['Hello PDF world']]).toString('base64'),
    })
    expect(pdf.status).toBe(200)
    expect((pdf.body.attachment as Record<string, unknown>).mimeType).toBe('application/pdf')
    expect(pdf.body.attachment).not.toHaveProperty('dataBase64')

    const notPdf = await upload(alice, conversationId, {
      filename: 'fake.pdf',
      mimeType: 'application/pdf',
      dataBase64: TINY_TEXT_BASE64,
    })
    expect(notPdf.status).toBe(200)
    expect((notPdf.body.attachment as Record<string, unknown>).mimeType).toBe('text/plain')
  })

  it('sends a PDF prompt and rejects an unreadable PDF with nothing stored', async () => {
    const pdf = await upload(alice, conversationId, {
      filename: 'doc.pdf',
      mimeType: 'application/pdf',
      dataBase64: makePdf([['Hello PDF world']]).toString('base64'),
    })
    const pdfId = String((pdf.body.attachment as Record<string, unknown>).id ?? '')
    const prompt = await inject(app, {
      method: 'POST',
      url: `/api/conversations/${conversationId}/prompt`,
      user: alice,
      payload: { text: 'What does this say?', attachmentIds: [pdfId] },
    })
    expect(prompt.status).toBe(202)

    const messages = await inject(app, {
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      user: alice,
    })
    const rows = messages.body as unknown as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    const attached = rows[0]?.attachments as Array<Record<string, unknown>> | undefined
    expect(attached?.map((entry) => entry.filename)).toEqual(['doc.pdf'])

    // A second conversation: the first one's mock run is still active (it
    // waits for its permission answer), so the failing prompt goes here.
    const second = await inject(app, {
      method: 'POST',
      url: '/api/conversations',
      user: alice,
      payload: { deviceId, harness: 'mock' },
    })
    expect(second.status).toBe(200)
    const secondId = String((second.body as Record<string, unknown>).id ?? '')

    // Starts with %PDF, so the upload passes the magic check — but the body
    // is garbage, so extraction at prompt time fails with a clear error.
    const corrupt = await upload(alice, secondId, {
      filename: 'broken.pdf',
      mimeType: 'application/pdf',
      dataBase64: Buffer.from('%PDF-1.4\nnot a real pdf at all', 'utf8').toString('base64'),
    })
    expect(corrupt.status).toBe(200)
    const corruptId = String((corrupt.body.attachment as Record<string, unknown>).id ?? '')
    const badPrompt = await inject(app, {
      method: 'POST',
      url: `/api/conversations/${secondId}/prompt`,
      user: alice,
      payload: { text: 'What does this say?', attachmentIds: [corruptId] },
    })
    expect(badPrompt.status).toBe(400)
    expect(String((badPrompt.body as Record<string, unknown>).error ?? '')).toContain('broken.pdf')

    // The failed prompt stored no message.
    const secondMessages = await inject(app, {
      method: 'GET',
      url: `/api/conversations/${secondId}/messages`,
      user: alice,
    })
    expect(secondMessages.body as unknown as unknown[]).toHaveLength(0)
  })

  it('deletes an unreferenced attachment', async () => {
    const created = await upload(alice, conversationId, {
      filename: 'notes.txt',
      mimeType: 'text/plain',
      dataBase64: TINY_TEXT_BASE64,
    })
    const id = String((created.body.attachment as Record<string, unknown>).id ?? '')
    const del = await inject(app, {
      method: 'DELETE',
      url: `/api/conversations/${conversationId}/attachments/${id}`,
      user: alice,
    })
    expect(del.status).toBe(200)
    const again = await inject(app, {
      method: 'GET',
      url: `/api/conversations/${conversationId}/attachments/${id}`,
      user: alice,
    })
    expect(again.status).toBe(404)
  })
})
