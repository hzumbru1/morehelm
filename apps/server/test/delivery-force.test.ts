/**
 * K-b tests (docs/providers-models.md, "Forcing delivery past drift"
 * and "Version tolerance").
 *
 * Hub-wins force: when a delivered config entry drifts on the device
 * (the device user edits it in place), plain delivery AND removal both
 * refuse — the delivery record could never be cleared. The force
 * override lets an owner/admin overwrite or remove the drifted entry
 * anyway; the delivery row is then rewritten/cleared so the drift
 * state is honest afterwards, and the audit event records the force.
 * Force never relaxes the shape guards: a config the hub cannot parse
 * still refuses (422 at the routes, a thrown config error in the merge
 * functions), because force reconciles drift — it does not rewrite a
 * file the hub cannot model.
 *
 * Version tolerance: ACP discovery used to hard-fail a device's whole
 * provider/model list when the agent's protocol version differed from
 * the hub's, while the run path merely recorded the version and
 * proceeded. Discovery now warns and continues, surfacing the warning
 * on the discovery result.
 *
 * Run from `apps/server`:
 *   npx vitest run test/delivery-force.test.ts
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device } from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerProviderRoutes } from '../src/routes/providers.js'
import { registerMcpRoutes } from '../src/routes/mcp.js'
import { registerLocalProviderRoutes } from '../src/routes/local-providers.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  DeviceCredentialConfigError,
  mergeProviderApiKey,
  removeProviderApiKey,
} from '../src/device/credentials.js'
import { deliveryFingerprint } from '../src/device/delivery-fingerprint.js'
import {
  DeviceMcpConfigError,
  mergeMcpServer,
  removeMcpServer,
  mcpServerHash,
  type McpServerConfig,
} from '../src/device/mcp.js'
import {
  DeviceLocalProviderConfigError,
  mergeLocalProvider,
  removeLocalProvider,
  localProviderHash,
} from '../src/device/local-providers.js'
import { localProviderConfigEntry } from '../src/local-providers.js'
import { discoverLocalModels } from '../src/acp/discover.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const TEST_INSTANCE_SECRET_KEY = '63'.repeat(32)
const FAKE_TOKEN = 'fake-ot-token'
const FAKE_HOME = '/fake-home'
const CONFIG_PATH = `${FAKE_HOME}/.config/opencode/opencode.json`

let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
})

afterEach(() => {
  if (savedInstanceSecretKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedInstanceSecretKey
  if (savedAllowRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = savedAllowRegistration
})

/* ------------------------------------------------------------------ */
/* Merge-level force semantics                                         */
/* ------------------------------------------------------------------ */

describe('merge force semantics', () => {
  it('credentials: force overwrites a device-owned key; without force it refuses; bad shape still throws', () => {
    const theirs = JSON.stringify({ provider: { anthropic: { apiKey: 'their-key' } } })
    expect(mergeProviderApiKey(theirs, 'anthropic', 'hub-key', null)).toEqual({
      status: 'already-present',
      json: null,
    })
    const forced = mergeProviderApiKey(theirs, 'anthropic', 'hub-key', null, { force: true })
    expect(forced.status).toBe('merged')
    expect(forced.overrode).toBe(true)
    const config = JSON.parse(forced.json ?? '{}') as { provider: { anthropic: { apiKey: string } } }
    expect(config.provider.anthropic.apiKey).toBe('hub-key')

    // Rotation (hash matches the delivered key) is not an override.
    const delivered = JSON.stringify({ provider: { anthropic: { apiKey: 'old-hub-key' } } })
    const rotated = mergeProviderApiKey(delivered, 'anthropic', 'hub-key', deliveryFingerprint('old-hub-key'), {
      force: true,
    })
    expect(rotated.status).toBe('merged')
    expect(rotated.overrode).toBeUndefined()

    // Force never relaxes the shape guards.
    expect(() => mergeProviderApiKey('{not json', 'anthropic', 'k', null, { force: true })).toThrow(
      DeviceCredentialConfigError,
    )
    expect(() =>
      mergeProviderApiKey(JSON.stringify({ provider: 'nope' }), 'anthropic', 'k', null, {
        force: true,
      }),
    ).toThrow(DeviceCredentialConfigError)
  })

  it('credentials: forced removal deletes a changed key', () => {
    const changed = JSON.stringify({ provider: { anthropic: { apiKey: 'replaced' } } })
    const hash = deliveryFingerprint('delivered-key')
    expect(removeProviderApiKey(changed, 'anthropic', hash).status).toBe('changed')
    const forced = removeProviderApiKey(changed, 'anthropic', hash, { force: true })
    expect(forced.status).toBe('removed')
    expect(forced.overrode).toBe(true)
    expect(JSON.parse(forced.json ?? '{}')).toEqual({})
  })

  it('mcp: force replaces a drifted entry and removes a deprecated direct entry', () => {
    const hub: McpServerConfig = { type: 'local', command: ['npx', 'hub-server'] }
    const drifted = JSON.stringify({
      mcp: { servers: { files: { type: 'local', command: ['their-server'] } } },
    })
    expect(mergeMcpServer(drifted, 'files', hub, mcpServerHash(hub)).status).toBe('already-present')
    const forced = mergeMcpServer(drifted, 'files', hub, mcpServerHash(hub), { force: true })
    expect(forced.status).toBe('merged')
    expect(forced.overrode).toBe(true)
    expect(
      (JSON.parse(forced.json ?? '{}') as { mcp: { servers: { files: unknown } } }).mcp.servers.files,
    ).toEqual(hub)

    // A deprecated direct mcp.<name> entry blocks delivery; force
    // removes it so the delivered servers entry is the one in effect.
    const direct = JSON.stringify({ mcp: { files: { type: 'local', command: ['old-server'] } } })
    expect(mergeMcpServer(direct, 'files', hub, null).status).toBe('already-present')
    const forcedDirect = mergeMcpServer(direct, 'files', hub, null, { force: true })
    expect(forcedDirect.status).toBe('merged')
    const parsed = JSON.parse(forcedDirect.json ?? '{}') as {
      mcp: { files?: unknown; servers: { files: unknown } }
    }
    expect(parsed.mcp.files).toBeUndefined()
    expect(parsed.mcp.servers.files).toEqual(hub)

    // Forced removal of a changed entry.
    const changed = JSON.stringify({
      mcp: { servers: { files: { type: 'local', command: ['replaced'] } } },
    })
    expect(removeMcpServer(changed, 'files', mcpServerHash(hub)).status).toBe('changed')
    const removed = removeMcpServer(changed, 'files', mcpServerHash(hub), { force: true })
    expect(removed.status).toBe('removed')
    expect(removed.overrode).toBe(true)

    expect(() => mergeMcpServer('{nope', 'files', hub, null, { force: true })).toThrow(
      DeviceMcpConfigError,
    )
  })

  it('local providers: force replaces a drifted entry and removes a legacy provider.<id> entry', () => {
    const entry = localProviderConfigEntry('ollama', 'ollama', 'http://gpu:11434', [])
    const drifted = JSON.stringify({
      providers: { ollama: { settings: { baseURL: 'http://theirs:9999/v1' } } },
    })
    expect(mergeLocalProvider(drifted, 'ollama', entry, null).status).toBe('already-present')
    const forced = mergeLocalProvider(drifted, 'ollama', entry, null, { force: true })
    expect(forced.status).toBe('merged')
    expect(forced.overrode).toBe(true)
    expect(
      (JSON.parse(forced.json ?? '{}') as { providers: { ollama: unknown } }).providers.ollama,
    ).toEqual(entry)

    const legacy = JSON.stringify({
      provider: { ollama: { settings: { baseURL: 'http://legacy:1/v1' } } },
    })
    expect(mergeLocalProvider(legacy, 'ollama', entry, null).status).toBe('already-present')
    const forcedLegacy = mergeLocalProvider(legacy, 'ollama', entry, null, { force: true })
    expect(forcedLegacy.status).toBe('merged')
    const parsed = JSON.parse(forcedLegacy.json ?? '{}') as {
      provider?: unknown
      providers: { ollama: unknown }
    }
    expect(parsed.provider).toBeUndefined()
    expect(parsed.providers.ollama).toEqual(entry)

    const changed = JSON.stringify({
      providers: { ollama: { settings: { baseURL: 'http://changed:2/v1' } } },
    })
    expect(removeLocalProvider(changed, 'ollama', localProviderHash(entry)).status).toBe('changed')
    const removed = removeLocalProvider(changed, 'ollama', localProviderHash(entry), {
      force: true,
    })
    expect(removed.status).toBe('removed')
    expect(removed.overrode).toBe(true)

    expect(() => mergeLocalProvider('{nope', 'ollama', entry, null, { force: true })).toThrow(
      DeviceLocalProviderConfigError,
    )
  })
})

/* ------------------------------------------------------------------ */
/* Route-level force flows against a fake Open Terminal                */
/* ------------------------------------------------------------------ */

interface FakeDevice {
  baseUrl: string
  files: Map<string, string>
  close(): Promise<void>
}

async function startFakeDevice(): Promise<FakeDevice> {
  const files = new Map<string, string>()
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { detail: 'fake failure' })
    })
  })
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const authorized = req.headers.authorization === `Bearer ${FAKE_TOKEN}`
    if (!authorized) {
      sendJson(res, 401, { detail: 'Invalid API key' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/list') {
      sendJson(res, 200, { dir: FAKE_HOME, writable: true, entries: [] })
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/read') {
      const target = url.searchParams.get('path') ?? ''
      const content = files.get(target)
      if (content === undefined) {
        sendJson(res, 404, { detail: 'Not Found' })
        return
      }
      sendJson(res, 200, { path: target, content })
      return
    }
    if (req.method === 'POST' && url.pathname === '/files/write') {
      const body = await readJsonBody(req)
      const target = typeof body.path === 'string' ? body.path : ''
      const content = typeof body.content === 'string' ? body.content : ''
      files.set(target, content)
      sendJson(res, 200, { path: target, size: content.length, created: true })
      return
    }
    if (req.method === 'GET' && url.pathname === '/agents') {
      sendJson(res, 200, {
        protocol_version: 1,
        agents: [
          {
            id: 'opencode',
            name: 'OpenCode',
            models: [{ id: 'anthropic/claude-test', name: 'Anthropic / Claude Test' }],
            available: true,
          },
        ],
      })
      return
    }
    sendJson(res, 404, { detail: 'Not Found' })
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    files,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerProviderRoutes(app, db)
  registerMcpRoutes(app, db)
  registerLocalProviderRoutes(app, db)
  await app.ready()
  return app
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function addOtDevice(app: FastifyInstance, user: TestUser, baseUrl: string): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name: 'mini', kind: 'open-terminal', baseUrl, token: FAKE_TOKEN },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function forcedAuditCount(db: Db, action: string): Promise<number> {
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM audit_events WHERE action = $1 AND metadata_json LIKE '%"forced":true%'`,
    [action],
  )
  return Number(row?.n ?? 0)
}

describe('delivery force flows (routes)', () => {
  let db: Db
  let fake: FakeDevice
  beforeEach(async () => {
    db = await createTestDb()
    fake = await startFakeDevice()
  })
  afterEach(async () => {
    await fake.close()
    await db.close()
  })

  function deviceConfig(): Record<string, unknown> {
    return JSON.parse(fake.files.get(CONFIG_PATH) ?? '{}') as Record<string, unknown>
  }

  it('credentials: drift → 409 → force delivers and clears the drift; changed key → 409 → force removal unsticks the record', async () => {
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'force@example.com', 'Force')
      const device = await addOtDevice(app, user, fake.baseUrl)
      const put = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: user.cookie },
        payload: { secret: 'hub-key-1' },
      })
      expect(put.statusCode).toBe(200)

      const deliver = (force = false) =>
        app.inject({
          method: 'POST',
          url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver${force ? '?force=true' : ''}`,
          headers: { cookie: user.cookie },
        })
      const undeliver = (force = false) =>
        app.inject({
          method: 'DELETE',
          url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver${force ? '?force=true' : ''}`,
          headers: { cookie: user.cookie },
        })

      expect((await deliver()).statusCode).toBe(200)

      // The device user replaces the delivered key in place (drift).
      const drifted = deviceConfig() as { provider: { anthropic: { apiKey: string } } }
      drifted.provider.anthropic.apiKey = 'their-replacement'
      fake.files.set(CONFIG_PATH, JSON.stringify(drifted))

      // Plain re-delivery and removal both refuse now — the lockout.
      expect((await deliver()).statusCode).toBe(409)
      expect((await undeliver()).statusCode).toBe(409)

      // Force delivery: hub wins, and the delivery row now hashes the
      // hub key again (drift cleared — a following plain removal works).
      expect((await deliver(true)).statusCode).toBe(200)
      expect(
        (deviceConfig() as { provider: { anthropic: { apiKey: string } } }).provider.anthropic
          .apiKey,
      ).toBe('hub-key-1')
      expect(await forcedAuditCount(db, 'provider.credential.deliver')).toBe(1)

      // Drift again, then force removal deletes their key and clears
      // the record (a second removal is a 404 — nothing delivered).
      const drifted2 = deviceConfig() as { provider: { anthropic: { apiKey: string } } }
      drifted2.provider.anthropic.apiKey = 'their-second'
      fake.files.set(CONFIG_PATH, JSON.stringify(drifted2))
      const forcedRemoval = await undeliver(true)
      expect(forcedRemoval.statusCode).toBe(200)
      expect((forcedRemoval.json() as { removed: boolean }).removed).toBe(true)
      expect(
        (deviceConfig() as { provider?: unknown }).provider,
      ).toBeUndefined()
      expect(await forcedAuditCount(db, 'provider.credential.undeliver')).toBe(1)
      expect((await undeliver()).statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('mcp: a deprecated direct entry refuses, force delivery replaces it; drifted entry force-removes', async () => {
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'mcpforce@example.com', 'McpForce')
      const device = await addOtDevice(app, user, fake.baseUrl)
      const put = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/files',
        headers: { cookie: user.cookie },
        payload: { type: 'local', command: ['npx', 'hub-server'] },
      })
      expect(put.statusCode).toBe(200)

      // The device already has a deprecated direct mcp.files entry.
      fake.files.set(
        CONFIG_PATH,
        JSON.stringify({ mcp: { files: { type: 'local', command: ['old-server'] } } }),
      )
      const deliver = (force = false) =>
        app.inject({
          method: 'POST',
          url: `/api/devices/${device.id}/mcp/files/deliver${force ? '?force=true' : ''}`,
          headers: { cookie: user.cookie },
        })
      expect((await deliver()).statusCode).toBe(409)
      expect((await deliver(true)).statusCode).toBe(200)
      const config = deviceConfig() as {
        mcp: { files?: unknown; servers: { files: { command: string[] } } }
      }
      expect(config.mcp.files).toBeUndefined()
      expect(config.mcp.servers.files.command).toEqual(['npx', 'hub-server'])
      expect(await forcedAuditCount(db, 'mcp.server.deliver')).toBe(1)

      // Drift the delivered entry; plain removal refuses, force works.
      config.mcp.servers.files.command = ['tampered']
      fake.files.set(CONFIG_PATH, JSON.stringify(config))
      const undeliver = (force = false) =>
        app.inject({
          method: 'DELETE',
          url: `/api/devices/${device.id}/mcp/files/deliver${force ? '?force=true' : ''}`,
          headers: { cookie: user.cookie },
        })
      expect((await undeliver()).statusCode).toBe(409)
      expect((await undeliver(true)).statusCode).toBe(200)
      expect(await forcedAuditCount(db, 'mcp.server.undeliver')).toBe(1)
    } finally {
      await app.close()
    }
  })

  it('local providers: a legacy entry refuses, force delivery replaces it', async () => {
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'lpforce@example.com', 'LpForce')
      const device = await addOtDevice(app, user, fake.baseUrl)
      const put = await app.inject({
        method: 'PUT',
        url: `/api/devices/${device.id}/local-providers/ollama`,
        headers: { cookie: user.cookie },
        payload: { kind: 'ollama', baseUrl: 'http://gpu:11434' },
      })
      expect(put.statusCode).toBe(200)

      fake.files.set(
        CONFIG_PATH,
        JSON.stringify({ provider: { ollama: { settings: { baseURL: 'http://legacy:1/v1' } } } }),
      )
      const deliver = (force = false) =>
        app.inject({
          method: 'POST',
          url: `/api/devices/${device.id}/local-providers/ollama/deliver${force ? '?force=true' : ''}`,
          headers: { cookie: user.cookie },
        })
      expect((await deliver()).statusCode).toBe(409)
      expect((await deliver(true)).statusCode).toBe(200)
      const config = deviceConfig() as {
        provider?: unknown
        providers: { ollama: { settings: { baseURL: string } } }
      }
      expect(config.provider).toBeUndefined()
      expect(config.providers.ollama.settings.baseURL).toBe('http://gpu:11434/v1')
      expect(await forcedAuditCount(db, 'local.provider.deliver')).toBe(1)
    } finally {
      await app.close()
    }
  })

  it('force never writes over a config the hub cannot parse (422, file untouched)', async () => {
    const app = await buildApp(db)
    try {
      const user = await registerUser(app, 'badcfg@example.com', 'BadCfg')
      const device = await addOtDevice(app, user, fake.baseUrl)
      const put = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: user.cookie },
        payload: { secret: 'hub-key-1' },
      })
      expect(put.statusCode).toBe(200)
      fake.files.set(CONFIG_PATH, '{not json')
      const res = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver?force=true`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(422)
      expect(fake.files.get(CONFIG_PATH)).toBe('{not json')
    } finally {
      await app.close()
    }
  })
})

/* ------------------------------------------------------------------ */
/* ACP discovery version tolerance                                     */
/* ------------------------------------------------------------------ */

function quoteArg(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

describe('ACP discovery version tolerance', () => {
  it('discovers providers with no warning when the agent speaks the hub version', async () => {
    const result = await discoverLocalModels({
      command: `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)}`,
      timeoutMs: 15_000,
    })
    expect(result.providers.length).toBeGreaterThan(0)
    expect(result.warnings).toBeUndefined()
  })

  it('warns and continues when the agent speaks a different ACP version', async () => {
    const result = await discoverLocalModels({
      command: `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)}`,
      extraEnv: { FAKE_ACP_PROTOCOL_VERSION: '99' },
      timeoutMs: 15_000,
    })
    // Discovery still produced the catalog (the pre-fix code threw
    // "agent requires an unsupported ACP version" and listed nothing).
    expect(result.providers.length).toBeGreaterThan(0)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings?.[0]).toContain('99')
    expect(result.warnings?.[0]).toContain('protocol')
  })
})
