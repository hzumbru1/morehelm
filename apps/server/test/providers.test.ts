/**
 * Providers/Models tests: per-device provider/model discovery (local ACP
 * probe + remote `GET /agents`), sealed provider credentials, and the
 * per-conversation model field — over Fastify inject against the real app,
 * with a minimal fake Open Terminal HTTP server for the remote path.
 *
 * Run from `apps/server`:
 *   npx vitest run test/providers.test.ts
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type {
  Conversation,
  Device,
  DeviceCredentialDelivery,
  DeviceLocalProvider,
  DeviceLocalProviders,
  DeviceProviders,
  LocalProviderProbe,
  McpDelivery,
  McpServer,
  ProviderCredential,
  SessionUser,
} from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { providerCredentialAad } from '../src/providers.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import {
  INSTANCE_SECRET_KEY_ENV,
  decryptInstanceSecret,
  resolveInstanceSecretKey,
} from '../src/settings.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const FAKE_TOKEN = 'fake-device-token'
const TEST_INSTANCE_SECRET_KEY = '52'.repeat(32)

let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined
let savedAcpCommand: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  savedAcpCommand = process.env.ACP_COMMAND
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
})

afterEach(() => {
  if (savedInstanceSecretKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedInstanceSecretKey
  if (savedAllowRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = savedAllowRegistration
  if (savedAcpCommand === undefined) delete process.env.ACP_COMMAND
  else process.env.ACP_COMMAND = savedAcpCommand
})

/* ------------------------------------------------------------------------- */
/* Fake Open Terminal HTTP server (agent discovery only)                     */
/* ------------------------------------------------------------------------- */

interface FakeDiscoveryServer {
  baseUrl: string
  /** Discovery requests received, in order (for scope assertions). */
  requests: { provider: string | null; owner: string | null; authorized: boolean }[]
  /** Virtual device files, keyed by absolute path. */
  files: Map<string, string>
  /** File writes received, in order. */
  writes: { path: string; content: string }[]
  close(): Promise<void>
}

/** Fake device home, as `GET /files/list?directory=.` reports it. */
const FAKE_HOME = '/fake-home'

/** Resolve a files-API path the way the fake Open Terminal does. */
function fakeFilePath(raw: string): string {
  if (raw.startsWith('/')) return raw
  return `${FAKE_HOME}/${raw}`
}

async function startFakeDiscoveryServer(): Promise<FakeDiscoveryServer> {
  const requests: FakeDiscoveryServer['requests'] = []
  const files = new Map<string, string>()
  const writes: FakeDiscoveryServer['writes'] = []
  const server = createServer((req, res) => {
    void handleDiscovery(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { detail: 'fake upstream failure' })
    })
  })

  async function handleDiscovery(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const authorized = req.headers.authorization === `Bearer ${FAKE_TOKEN}`
    if (req.method === 'GET' && url.pathname === '/files/list') {
      if (!authorized) {
        sendJson(res, 401, { detail: 'Invalid API key' })
        return
      }
      sendJson(res, 200, { dir: FAKE_HOME, writable: true, entries: [] })
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/read') {
      if (!authorized) {
        sendJson(res, 401, { detail: 'Invalid API key' })
        return
      }
      const target = fakeFilePath(url.searchParams.get('path') ?? '')
      const content = files.get(target)
      if (content === undefined) {
        sendJson(res, 404, { detail: 'Not Found' })
        return
      }
      sendJson(res, 200, { path: target, content })
      return
    }
    if (req.method === 'POST' && url.pathname === '/files/write') {
      if (!authorized) {
        sendJson(res, 401, { detail: 'Invalid API key' })
        return
      }
      const body = await readJsonBody(req)
      const target = fakeFilePath(typeof body.path === 'string' ? body.path : '')
      const content = typeof body.content === 'string' ? body.content : ''
      const created = !files.has(target)
      files.set(target, content)
      writes.push({ path: target, content })
      sendJson(res, 200, { path: target, size: content.length, created })
      return
    }
    if (req.method !== 'GET' || url.pathname !== '/agents') {
      sendJson(res, 404, { detail: 'Not Found' })
      return
    }
    requests.push({
      provider: url.searchParams.get('provider'),
      owner: headerValue(req.headers['x-user-id']),
      authorized,
    })
    if (!authorized) {
      sendJson(res, 401, { detail: 'Invalid API key' })
      return
    }
    sendJson(res, 200, {
      protocol_version: 1,
      agents: [
        {
          id: 'opencode',
          name: 'OpenCode',
          models: [
            { id: 'anthropic/claude-test', name: 'Anthropic / Claude Test' },
            { id: 'openai/gpt-test', name: 'OpenAI / GPT Test' },
          ],
          available: true,
        },
      ],
    })
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    files,
    writes,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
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

function headerValue(value: string | string[] | undefined): string | null {
  return Array.isArray(value) ? (value[0] ?? null) : (value ?? null)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/* ------------------------------------------------------------------------- */
/* App + user helpers                                                        */
/* ------------------------------------------------------------------------- */

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

async function buildOverseeker(): Promise<{ db: Db; app: FastifyInstance }> {
  const db = await createTestDb()
  const app = await buildApp(db, {
    // Remote MCP delivery revalidates DNS fail-closed (#44); tests resolve
    // every hostname to one public address instead of touching real DNS.
    mcpDnsLookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
  })
  return { db, app }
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
    payload: { email, password: 'password1234', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUser
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function loginUser(app: FastifyInstance, email: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password1234' },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUser
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function addMember(
  app: FastifyInstance,
  owner: TestUser,
  email: string,
  role: 'admin' | 'member' = 'member',
): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/members',
    headers: { cookie: owner.cookie },
    payload: { email, name: email.split('@')[0], password: 'password1234', role },
  })
  expect(res.statusCode).toBe(200)
}

async function addDevice(
  app: FastifyInstance,
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

/** Quote one argv element so the fake-agent command line round-trips. */
function quoteArg(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function fixtureCommand(): string {
  return `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)}`
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                     */
/* ------------------------------------------------------------------------- */

describe('provider/model discovery', () => {
  let fake: FakeDiscoveryServer

  beforeAll(async () => {
    fake = await startFakeDiscoveryServer()
  })

  afterAll(async () => {
    await fake.close()
  })

  it('lists the local hub models from the ACP probe, with the default', async () => {
    process.env.ACP_COMMAND = fixtureCommand()
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'local@example.com', 'Local')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      expect(body.deviceId).toBe(device.id)
      expect(body.defaultModel).toBe('anthropic/claude-test')
      expect(body.error).toBeUndefined()
      const anthropic = body.providers.find((provider) => provider.id === 'anthropic')
      expect(anthropic?.available).toBe(true)
      expect(anthropic?.models.map((model) => model.id)).toEqual(['anthropic/claude-test'])
      expect(anthropic?.models[0]?.name).toBe('Anthropic / Claude Test')
      const openai = body.providers.find((provider) => provider.id === 'openai')
      expect(openai?.models.map((model) => model.id)).toEqual(['openai/gpt-test'])
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('reports a discovery error instead of failing when the agent is missing', async () => {
    process.env.ACP_COMMAND = 'definitely-not-a-binary-xyz'
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'missing@example.com', 'Missing')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      expect(body.providers).toEqual([])
      expect(body.defaultModel).toBeNull()
      expect(body.error).toMatch(/not installed/i)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('lists a remote device models through its GET /agents discovery', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'remote@example.com', 'Remote')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const requestsBefore = fake.requests.length
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      expect(body.deviceId).toBe(device.id)
      // Open Terminal discovery does not report the current model.
      expect(body.defaultModel).toBeNull()
      expect(body.providers).toHaveLength(1)
      expect(body.providers[0]?.id).toBe('opencode')
      expect(body.providers[0]?.available).toBe(true)
      expect(body.providers[0]?.models.map((model) => model.id)).toEqual([
        'anthropic/claude-test',
        'openai/gpt-test',
      ])
      // The discovery call carried the device token and the org scope.
      expect(fake.requests.length).toBe(requestsBefore + 1)
      expect(fake.requests[requestsBefore]?.provider).toBe('opencode')
      expect(fake.requests[requestsBefore]?.owner).toBe(user.orgId)
      expect(fake.requests[requestsBefore]?.authorized).toBe(true)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('reports a discovery error instead of failing when the remote device cannot be reached', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'down@example.com', 'Down')
      const device = await addDevice(app, user, {
        name: 'gone',
        kind: 'open-terminal',
        baseUrl: 'http://127.0.0.1:1',
        token: FAKE_TOKEN,
      })
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      expect(body.providers).toEqual([])
      expect(body.defaultModel).toBeNull()
      expect(typeof body.error).toBe('string')
      expect(body.error?.length).toBeGreaterThan(0)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('answers 404 for an unknown or foreign device', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'owner@example.com', 'Owner')
      const other = await registerUser(app, 'other@example.com', 'Other')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const missing = await app.inject({
        method: 'GET',
        url: '/api/devices/does-not-exist/providers',
        headers: { cookie: user.cookie },
      })
      expect(missing.statusCode).toBe(404)
      const foreign = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: other.cookie },
      })
      expect(foreign.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('provider credentials', () => {
  it('stores a credential sealed and never returns it', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'cred@example.com', 'Cred')
      const put = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: user.cookie },
        payload: { secret: 'sk-ant-test-123' },
      })
      expect(put.statusCode).toBe(200)
      expect(put.body).not.toContain('sk-ant-test-123')
      const view = put.json() as ProviderCredential
      expect(view).toEqual({
        provider: 'anthropic',
        envVar: 'ANTHROPIC_API_KEY',
        hasCredential: true,
        updatedAt: expect.any(String),
      })

      const list = await app.inject({
        method: 'GET',
        url: '/api/providers/credentials',
        headers: { cookie: user.cookie },
      })
      expect(list.statusCode).toBe(200)
      expect(list.json()).toHaveLength(1)
      expect(list.body).not.toContain('sk-ant-test-123')

      // The stored row holds ciphertext, never the plaintext.
      const rows = await db.all<{ secret_ciphertext: string }>(
        'SELECT secret_ciphertext FROM provider_credentials WHERE org_id = $1 AND provider = $2',
        [user.orgId, 'anthropic'],
      )
      expect(rows).toHaveLength(1)
      expect(rows[0]?.secret_ciphertext).not.toContain('sk-ant-test-123')
      const key = resolveInstanceSecretKey()
      expect(key).not.toBeNull()
      // Since C10 the stored ciphertext is AAD-bound to this row (org,
      // provider, env var): it opens with the row's AAD, and the unbound
      // decrypt refuses it — a transplanted ciphertext must not open.
      const ciphertext = rows[0]?.secret_ciphertext ?? ''
      expect(() => decryptInstanceSecret(ciphertext, key!)).toThrow()
      expect(
        decryptInstanceSecret(
          ciphertext,
          key!,
          providerCredentialAad({
            orgId: user.orgId,
            provider: 'anthropic',
            envVar: 'ANTHROPIC_API_KEY',
          }),
        ),
      ).toBe('sk-ant-test-123')

      // Replacing keeps one row and the new secret wins.
      const replaced = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: user.cookie },
        payload: { secret: 'sk-ant-test-456', envVar: 'ANTHROPIC_API_KEY' },
      })
      expect(replaced.statusCode).toBe(200)
      const rowsAfter = await db.all<{ secret_ciphertext: string }>(
        'SELECT secret_ciphertext FROM provider_credentials WHERE org_id = $1 AND provider = $2',
        [user.orgId, 'anthropic'],
      )
      expect(rowsAfter).toHaveLength(1)
      expect(
        decryptInstanceSecret(
          rowsAfter[0]?.secret_ciphertext ?? '',
          key!,
          providerCredentialAad({
            orgId: user.orgId,
            provider: 'anthropic',
            envVar: 'ANTHROPIC_API_KEY',
          }),
        ),
      ).toBe('sk-ant-test-456')

      const deleted = await app.inject({
        method: 'DELETE',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: user.cookie },
      })
      expect(deleted.statusCode).toBe(200)
      const listAfter = await app.inject({
        method: 'GET',
        url: '/api/providers/credentials',
        headers: { cookie: user.cookie },
      })
      expect(listAfter.json()).toEqual([])
      const deletedAgain = await app.inject({
        method: 'DELETE',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: user.cookie },
      })
      expect(deletedAgain.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('refuses credential writes from members and invalid payloads', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const owner = await registerUser(app, 'boss@example.com', 'Boss')
      await addMember(app, owner, 'member@example.com', 'member')
      const member = await loginUser(app, 'member@example.com')

      // Members may read the list but not write.
      const memberList = await app.inject({
        method: 'GET',
        url: '/api/providers/credentials',
        headers: { cookie: member.cookie },
      })
      expect(memberList.statusCode).toBe(200)
      const memberPut = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: member.cookie },
        payload: { secret: 'sk-ant-x' },
      })
      expect(memberPut.statusCode).toBe(403)
      const memberDelete = await app.inject({
        method: 'DELETE',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: member.cookie },
      })
      expect(memberDelete.statusCode).toBe(403)

      const badProvider = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/Anthropic!',
        headers: { cookie: owner.cookie },
        payload: { secret: 'sk-ant-x' },
      })
      expect(badProvider.statusCode).toBe(400)
      const noSecret = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: owner.cookie },
        payload: {},
      })
      expect(noSecret.statusCode).toBe(400)
      const badEnvVar = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: owner.cookie },
        payload: { secret: 'sk-ant-x', envVar: 'not-an-env-var' },
      })
      expect(badEnvVar.statusCode).toBe(400)
      const customEnvVar = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/custom-provider',
        headers: { cookie: owner.cookie },
        payload: { secret: 'custom-key', envVar: 'CUSTOM_API_KEY' },
      })
      expect(customEnvVar.statusCode).toBe(200)
      expect((customEnvVar.json() as ProviderCredential).envVar).toBe('CUSTOM_API_KEY')
      const defaultEnvVar = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/unknown-provider',
        headers: { cookie: owner.cookie },
        payload: { secret: 'custom-key' },
      })
      expect(defaultEnvVar.statusCode).toBe(200)
      expect((defaultEnvVar.json() as ProviderCredential).envVar).toBe('UNKNOWN_PROVIDER_API_KEY')
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('answers 503 and writes nothing without INSTANCE_SECRET_KEY', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'nokey@example.com', 'NoKey')
      delete process.env[INSTANCE_SECRET_KEY_ENV]
      const put = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/anthropic',
        headers: { cookie: user.cookie },
        payload: { secret: 'sk-ant-x' },
      })
      expect(put.statusCode).toBe(503)
      const rows = await db.all(
        'SELECT * FROM provider_credentials WHERE org_id = $1',
        [user.orgId],
      )
      expect(rows).toHaveLength(0)
    } finally {
      process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
      await app.close()
      await db.close()
    }
  })
})

describe('conversation model', () => {
  it('stores a model at creation, changes it with PATCH, and clears it', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'model@example.com', 'Model')
      const other = await registerUser(app, 'model-other@example.com', 'ModelOther')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })

      const created = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: user.cookie },
        payload: { deviceId: device.id, harness: 'opencode', model: 'openai/gpt-test' },
      })
      expect(created.statusCode).toBe(200)
      const conversation = created.json() as Conversation
      expect(conversation.model).toBe('openai/gpt-test')

      const badModel = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: user.cookie },
        payload: { deviceId: device.id, harness: 'opencode', model: 'not-a-model' },
      })
      expect(badModel.statusCode).toBe(400)

      const patched = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: user.cookie },
        payload: { model: 'anthropic/claude-test' },
      })
      expect(patched.statusCode).toBe(200)
      expect((patched.json() as Conversation).model).toBe('anthropic/claude-test')

      const cleared = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: user.cookie },
        payload: { model: null },
      })
      expect(cleared.statusCode).toBe(200)
      expect((cleared.json() as Conversation).model).toBeUndefined()

      const noModel = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: user.cookie },
        payload: {},
      })
      expect(noModel.statusCode).toBe(400)

      const foreign = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: other.cookie },
        payload: { model: 'openai/gpt-test' },
      })
      expect(foreign.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('remote credential delivery', () => {
  let fake: FakeDiscoveryServer

  beforeAll(async () => {
    fake = await startFakeDiscoveryServer()
  })

  afterAll(async () => {
    await fake.close()
  })

  beforeEach(() => {
    fake.files.clear()
    fake.writes.length = 0
    fake.requests.length = 0
  })

  const CONFIG_PATH = `${FAKE_HOME}/.config/opencode/opencode.json`
  const HUB_KEY = 'sk-ant-hub-deliver-123'

  async function storeKey(app: FastifyInstance, user: TestUser, secret: string): Promise<void> {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/providers/credentials/anthropic',
      headers: { cookie: user.cookie },
      payload: { secret },
    })
    expect(res.statusCode).toBe(200)
  }

  async function remoteDevice(app: FastifyInstance, user: TestUser): Promise<Device> {
    return addDevice(app, user, {
      name: 'mini',
      kind: 'open-terminal',
      baseUrl: fake.baseUrl,
      token: FAKE_TOKEN,
    })
  }

  function deliveredConfig(): Record<string, any> {
    const raw = fake.files.get(CONFIG_PATH)
    expect(raw).toBeDefined()
    return JSON.parse(raw ?? '{}') as Record<string, any>
  }

  it('delivers the stored key into the device config and reports it in discovery', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'deliver@example.com', 'Deliver')
      const device = await remoteDevice(app, user)
      await storeKey(app, user, HUB_KEY)

      const res = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      expect(res.body).not.toContain(HUB_KEY)
      const delivered = res.json() as DeviceCredentialDelivery
      expect(delivered).toEqual({
        deviceId: device.id,
        provider: 'anthropic',
        envVar: 'ANTHROPIC_API_KEY',
        deliveredAt: expect.any(String),
      })

      // The device config now holds the hub key, merged under its provider.
      expect(deliveredConfig().provider?.anthropic?.apiKey).toBe(HUB_KEY)
      expect(fake.writes).toHaveLength(1)
      expect(fake.writes[0]?.path).toBe(CONFIG_PATH)

      // Discovery reports the delivery; the secret never appears in it.
      const listed = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.body).not.toContain(HUB_KEY)
      const body = listed.json() as DeviceProviders
      const anthropic = (body.credentials ?? []).find((row) => row.provider === 'anthropic')
      expect(anthropic).toMatchObject({ hubStored: true, delivered: true, deviceModels: 1 })
      expect(typeof anthropic?.deliveredAt).toBe('string')
      const openai = (body.credentials ?? []).find((row) => row.provider === 'openai')
      expect(openai).toMatchObject({ hubStored: false, delivered: false, deviceModels: 1 })
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('refuses to overwrite a key the device user configured', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'ownkey@example.com', 'OwnKey')
      const device = await remoteDevice(app, user)
      await storeKey(app, user, HUB_KEY)
      fake.files.set(
        CONFIG_PATH,
        JSON.stringify({ provider: { anthropic: { apiKey: 'sk-ant-device-own' } } }),
      )

      const res = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(409)
      expect(fake.writes).toHaveLength(0)
      expect(deliveredConfig().provider?.anthropic?.apiKey).toBe('sk-ant-device-own')
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('removes a delivered key and prunes the provider entry', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'remove@example.com', 'Remove')
      const device = await remoteDevice(app, user)
      await storeKey(app, user, HUB_KEY)
      fake.files.set(CONFIG_PATH, JSON.stringify({ warming: { duration: '10 minutes' } }))

      const delivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(delivered.statusCode).toBe(200)
      // Unrelated config survives the merge.
      expect(deliveredConfig().warming).toEqual({ duration: '10 minutes' })

      const removed = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(removed.statusCode).toBe(200)
      expect(removed.json()).toMatchObject({ ok: true, provider: 'anthropic', removed: true })
      expect(deliveredConfig().provider).toBeUndefined()
      expect(deliveredConfig().warming).toEqual({ duration: '10 minutes' })

      const again = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(again.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('refuses removal when the on-device key changed since delivery', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'changed@example.com', 'Changed')
      const device = await remoteDevice(app, user)
      await storeKey(app, user, HUB_KEY)

      const delivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(delivered.statusCode).toBe(200)
      // The device user replaces the key with their own afterwards.
      fake.files.set(
        CONFIG_PATH,
        JSON.stringify({ provider: { anthropic: { apiKey: 'sk-ant-device-new' } } }),
      )

      const removed = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(removed.statusCode).toBe(409)
      expect(deliveredConfig().provider?.anthropic?.apiKey).toBe('sk-ant-device-new')
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('rotates a delivered key when the hub key is replaced', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'rotate@example.com', 'Rotate')
      const device = await remoteDevice(app, user)
      await storeKey(app, user, HUB_KEY)

      const first = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(first.statusCode).toBe(200)
      await storeKey(app, user, 'sk-ant-hub-deliver-456')

      const second = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(second.statusCode).toBe(200)
      expect(deliveredConfig().provider?.anthropic?.apiKey).toBe('sk-ant-hub-deliver-456')
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('enforces tenancy, roles and device kind on deliver/remove', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const owner = await registerUser(app, 'owner@example.com', 'Owner')
      await addMember(app, owner, 'member@example.com', 'member')
      const member = await loginUser(app, 'member@example.com')
      const other = await registerUser(app, 'other@example.com', 'Other')
      const device = await remoteDevice(app, owner)
      const local = await addDevice(app, owner, { name: 'hub', kind: 'local' })

      // No stored key yet.
      const noKey = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: owner.cookie },
      })
      expect(noKey.statusCode).toBe(404)

      await storeKey(app, owner, HUB_KEY)

      const memberDeliver = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: member.cookie },
      })
      expect(memberDeliver.statusCode).toBe(403)

      const foreign = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: other.cookie },
      })
      expect(foreign.statusCode).toBe(404)

      const localDevice = await app.inject({
        method: 'POST',
        url: `/api/devices/${local.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: owner.cookie },
      })
      expect(localDevice.statusCode).toBe(400)

      const missing = await app.inject({
        method: 'POST',
        url: '/api/devices/does-not-exist/providers/credentials/anthropic/deliver',
        headers: { cookie: owner.cookie },
      })
      expect(missing.statusCode).toBe(404)

      const removeMissing = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/providers/credentials/anthropic/deliver`,
        headers: { cookie: owner.cookie },
      })
      expect(removeMissing.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('mcp connector management', () => {
  let fake: FakeDiscoveryServer

  beforeAll(async () => {
    fake = await startFakeDiscoveryServer()
  })

  afterAll(async () => {
    await fake.close()
  })

  beforeEach(() => {
    fake.files.clear()
    fake.writes.length = 0
    fake.requests.length = 0
  })

  const CONFIG_PATH = `${FAKE_HOME}/.config/opencode/opencode.json`
  const LOCAL_SECRET = 'tok-local-secret-1'
  const REMOTE_SECRET = 'Bearer tok-remote-secret-2'

  async function createLocalServer(
    app: FastifyInstance,
    user: TestUser,
    name = 'files',
  ): Promise<McpServer> {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/mcp/servers/${name}`,
      headers: { cookie: user.cookie },
      payload: {
        type: 'local',
        command: ['npx', '-y', '@example/mcp-server'],
        environment: { API_TOKEN: LOCAL_SECRET },
      },
    })
    expect(res.statusCode).toBe(200)
    return res.json() as McpServer
  }

  async function createRemoteServer(
    app: FastifyInstance,
    user: TestUser,
    name = 'remote',
  ): Promise<McpServer> {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/mcp/servers/${name}`,
      headers: { cookie: user.cookie },
      payload: {
        type: 'remote',
        url: 'https://example.com/mcp',
        headers: { Authorization: REMOTE_SECRET },
      },
    })
    expect(res.statusCode).toBe(200)
    return res.json() as McpServer
  }

  async function mcpDevice(app: FastifyInstance, user: TestUser): Promise<Device> {
    return addDevice(app, user, {
      name: 'mini',
      kind: 'open-terminal',
      baseUrl: fake.baseUrl,
      token: FAKE_TOKEN,
    })
  }

  function deliveredConfig(): Record<string, any> {
    const raw = fake.files.get(CONFIG_PATH)
    expect(raw).toBeDefined()
    return JSON.parse(raw ?? '{}') as Record<string, any>
  }

  it('creates and lists definitions without ever returning secrets', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'mcp-list@example.com', 'McpList')
      const local = await createLocalServer(app, user)
      expect(local).toMatchObject({
        name: 'files',
        type: 'local',
        command: ['npx', '-y', '@example/mcp-server'],
        url: null,
        enabled: true,
        hasEnvironment: true,
        hasHeaders: false,
      })
      const remote = await createRemoteServer(app, user)
      expect(remote).toMatchObject({
        name: 'remote',
        type: 'remote',
        command: null,
        url: 'https://example.com/mcp',
        hasEnvironment: false,
        hasHeaders: true,
      })

      const listed = await app.inject({
        method: 'GET',
        url: '/api/mcp/servers',
        headers: { cookie: user.cookie },
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.body).not.toContain(LOCAL_SECRET)
      expect(listed.body).not.toContain(REMOTE_SECRET)
      const rows = listed.json() as McpServer[]
      expect(rows.map((row) => row.name)).toEqual(['files', 'remote'])
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('delivers a local server into the device config and reports it', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'mcp-deliver@example.com', 'McpDeliver')
      const device = await mcpDevice(app, user)
      await createLocalServer(app, user)

      const res = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      expect(res.body).not.toContain(LOCAL_SECRET)
      const delivered = res.json() as McpDelivery
      expect(delivered).toEqual({
        deviceId: device.id,
        name: 'files',
        enabled: true,
        deliveredAt: expect.any(String),
      })

      // The device config holds the server under mcp.servers, enabled (no
      // `disabled` key), with its environment.
      expect(deliveredConfig().mcp?.servers?.files).toEqual({
        type: 'local',
        command: ['npx', '-y', '@example/mcp-server'],
        environment: { API_TOKEN: LOCAL_SECRET },
      })
      expect(fake.writes).toHaveLength(1)
      expect(fake.writes[0]?.path).toBe(CONFIG_PATH)

      const status = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/mcp`,
        headers: { cookie: user.cookie },
      })
      expect(status.statusCode).toBe(200)
      expect(status.body).not.toContain(LOCAL_SECRET)
      const rows = (status.json() as { servers: Record<string, unknown>[] }).servers
      expect(rows).toEqual([
        {
          name: 'files',
          type: 'local',
          enabled: true,
          delivered: true,
          // Delivering by hand is also choosing it for this device, so a
          // later sync won't reconcile it straight back off (#45).
          selected: true,
          deliveredEnabled: true,
          deliveredAt: expect.any(String),
        },
      ])
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('disabling takes the delivered entry and its secrets off the device (#45)', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'mcp-disable@example.com', 'McpDisable')
      const device = await mcpDevice(app, user)
      await createRemoteServer(app, user)

      const first = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/mcp/remote/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(first.statusCode).toBe(200)
      expect(deliveredConfig().mcp?.servers?.remote).toEqual({
        type: 'remote',
        url: 'https://example.com/mcp',
        headers: { Authorization: REMOTE_SECRET },
      })

      const toggled = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/remote',
        headers: { cookie: user.cookie },
        payload: { enabled: false },
      })
      expect(toggled.statusCode).toBe(200)
      expect((toggled.json() as McpServer).enabled).toBe(false)
      expect(toggled.json().deviceStrip).toEqual({ removed: [device.id], pending: [] })
      // The entry is gone, not flagged. Re-delivering it as
      // `disabled: true` was the old documented flow, and it left
      // REMOTE_SECRET sitting in this file.
      expect(deliveredConfig().mcp?.servers?.remote).toBeUndefined()
      expect(fake.files.get(CONFIG_PATH)).not.toContain(REMOTE_SECRET)

      const second = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/mcp/remote/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(second.statusCode).toBe(409)
      expect(fake.files.get(CONFIG_PATH)).not.toContain(REMOTE_SECRET)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('refuses to overwrite a device-owned server entry', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'mcp-own@example.com', 'McpOwn')
      const device = await mcpDevice(app, user)
      await createLocalServer(app, user)
      fake.files.set(
        CONFIG_PATH,
        JSON.stringify({ mcp: { servers: { files: { type: 'local', command: ['their-server'] } } } }),
      )

      const res = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(409)
      expect(fake.writes).toHaveLength(0)
      expect(deliveredConfig().mcp?.servers?.files).toEqual({
        type: 'local',
        command: ['their-server'],
      })
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('removes a delivered server and prunes mcp', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'mcp-remove@example.com', 'McpRemove')
      const device = await mcpDevice(app, user)
      await createLocalServer(app, user)
      fake.files.set(CONFIG_PATH, JSON.stringify({ warming: { duration: '10 minutes' } }))

      const delivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(delivered.statusCode).toBe(200)
      expect(deliveredConfig().warming).toEqual({ duration: '10 minutes' })

      const removed = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(removed.statusCode).toBe(200)
      expect(removed.json()).toMatchObject({ ok: true, name: 'files', removed: true })
      expect(deliveredConfig().mcp).toBeUndefined()
      expect(deliveredConfig().warming).toEqual({ duration: '10 minutes' })

      const again = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(again.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('refuses removal when the on-device entry changed since delivery', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'mcp-changed@example.com', 'McpChanged')
      const device = await mcpDevice(app, user)
      await createLocalServer(app, user)

      const delivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(delivered.statusCode).toBe(200)
      fake.files.set(
        CONFIG_PATH,
        JSON.stringify({ mcp: { servers: { files: { type: 'local', command: ['replaced-by-user'] } } } }),
      )

      const removed = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(removed.statusCode).toBe(409)
      expect(deliveredConfig().mcp?.servers?.files).toEqual({
        type: 'local',
        command: ['replaced-by-user'],
      })
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('enforces tenancy, roles and device kind, and validates input', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const owner = await registerUser(app, 'mcp-owner@example.com', 'McpOwner')
      await addMember(app, owner, 'mcp-member@example.com', 'member')
      const member = await loginUser(app, 'mcp-member@example.com')
      const other = await registerUser(app, 'mcp-other@example.com', 'McpOther')
      const device = await mcpDevice(app, owner)
      const local = await addDevice(app, owner, { name: 'hub', kind: 'local' })

      const memberCreate = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/files',
        headers: { cookie: member.cookie },
        payload: { type: 'local', command: ['npx', 'x'] },
      })
      expect(memberCreate.statusCode).toBe(403)

      const badName = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/Bad_Name',
        headers: { cookie: owner.cookie },
        payload: { type: 'local', command: ['npx', 'x'] },
      })
      expect(badName.statusCode).toBe(400)

      const noCommand = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/files',
        headers: { cookie: owner.cookie },
        payload: { type: 'local' },
      })
      expect(noCommand.statusCode).toBe(400)

      const badUrl = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/remote',
        headers: { cookie: owner.cookie },
        payload: { type: 'remote', url: 'ftp://example.com/mcp' },
      })
      expect(badUrl.statusCode).toBe(400)

      await createLocalServer(app, owner)

      const foreignStatus = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/mcp`,
        headers: { cookie: other.cookie },
      })
      expect(foreignStatus.statusCode).toBe(404)

      const memberDeliver = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: member.cookie },
      })
      expect(memberDeliver.statusCode).toBe(403)

      const localDevice = await app.inject({
        method: 'POST',
        url: `/api/devices/${local.id}/mcp/files/deliver`,
        headers: { cookie: owner.cookie },
      })
      expect(localDevice.statusCode).toBe(400)

      const missing = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/mcp/nope/deliver`,
        headers: { cookie: owner.cookie },
      })
      expect(missing.statusCode).toBe(404)

      // Deleting the definition strips a reachable device right away (#45/#48).
      const delivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: owner.cookie },
      })
      expect(delivered.statusCode).toBe(200)
      const deleted = await app.inject({
        method: 'DELETE',
        url: '/api/mcp/servers/files',
        headers: { cookie: owner.cookie },
      })
      expect(deleted.statusCode).toBe(200)
      const status = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/mcp`,
        headers: { cookie: owner.cookie },
      })
      expect(deleted.json().deviceStrip).toEqual({ removed: [device.id], pending: [] })
      expect(status.statusCode).toBe(200)
      expect((status.json() as { servers: Record<string, unknown>[] }).servers).toEqual([])
      expect(fake.files.get(CONFIG_PATH)).not.toContain(LOCAL_SECRET)
      // Nothing stands to remove any more, and the route says so instead
      // of reporting a removal that didn't happen. A device the hub
      // couldn't reach keeps its stale row and its Remove — that path is
      // covered in test/mcp-device-reconcile.test.ts.
      const undeliver = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/mcp/files/deliver`,
        headers: { cookie: owner.cookie },
      })
      expect(undeliver.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('local providers', () => {
  let fake: FakeDiscoveryServer
  let ollama: { baseUrl: string; close(): Promise<void> }

  beforeAll(async () => {
    fake = await startFakeDiscoveryServer()
    ollama = await startFakeOllama()
  })

  afterAll(async () => {
    await fake.close()
    await ollama.close()
  })

  beforeEach(() => {
    fake.files.clear()
    fake.writes.length = 0
    fake.requests.length = 0
  })

  const CONFIG_PATH = `${FAKE_HOME}/.config/opencode/opencode.json`

  async function remoteDevice(app: FastifyInstance, user: TestUser): Promise<Device> {
    return addDevice(app, user, {
      name: 'mini',
      kind: 'open-terminal',
      baseUrl: fake.baseUrl,
token: FAKE_TOKEN,
    })
  }

  async function putProvider(
    app: FastifyInstance,
    user: TestUser,
    deviceId: string,
    provider: string,
    payload: Record<string, unknown>,
  ) {
    return app.inject({
      method: 'PUT',
      url: `/api/devices/${deviceId}/local-providers/${provider}`,
      headers: { cookie: user.cookie },
      payload,
    })
  }

  function deliveredConfig(): Record<string, any> {
    const raw = fake.files.get(CONFIG_PATH)
    expect(raw).toBeDefined()
    return JSON.parse(raw ?? '{}') as Record<string, any>
  }

  it('configures, lists, updates and deletes a local endpoint', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-crud@example.com', 'LpCrud')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })

      const created = await putProvider(app, user, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434/',
      })
      expect(created.statusCode).toBe(200)
      const row = created.json() as DeviceLocalProvider
      expect(row).toMatchObject({
        deviceId: device.id,
        provider: 'ollama',
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        models: [],
        delivered: false,
        deliveredStale: false,
        defaultBaseUrl: 'http://127.0.0.1:11434',
      })

      const listed = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/local-providers`,
        headers: { cookie: user.cookie },
      })
      expect(listed.statusCode).toBe(200)
      expect((listed.json() as DeviceLocalProviders).providers).toHaveLength(1)

      const updated = await putProvider(app, user, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://gpu-host:11434',
      })
      expect(updated.statusCode).toBe(200)
      expect((updated.json() as DeviceLocalProvider).baseUrl).toBe('http://gpu-host:11434')

      const deleted = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/local-providers/ollama`,
        headers: { cookie: user.cookie },
      })
      expect(deleted.statusCode).toBe(200)
      expect(deleted.json()).toMatchObject({ ok: true })

      const gone = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/local-providers/ollama`,
        headers: { cookie: user.cookie },
      })
      expect(gone.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('rejects invalid endpoint payloads', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-bad@example.com', 'LpBad')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })

      const cases: [string, Record<string, unknown>][] = [
        ['bad kind', { kind: 'anthropic', baseUrl: 'http://127.0.0.1:11434' }],
        ['non-http URL', { kind: 'ollama', baseUrl: 'ftp://host:21' }],
        ['URL with credentials', { kind: 'ollama', baseUrl: 'http://user:pass@host:11434' }],
        ['built-in id as custom', { kind: 'custom', baseUrl: 'http://127.0.0.1:8080', models: ['m'] }],
        ['models for a built-in kind', { kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', models: ['m'] }],
        ['bad model ids', { kind: 'custom', baseUrl: 'http://127.0.0.1:8080', models: ['has space'] }],
      ]
      for (const [label, payload] of cases) {
        const provider = payload.kind === 'custom' ? 'ollama' : 'ollama'
        const res = await putProvider(app, user, device.id, provider, payload)
        expect(res.statusCode, label).toBe(400)
      }
      // Provider id must match the built-in kind.
      const mismatch = await putProvider(app, user, device.id, 'lmstudio', {
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
      })
      expect(mismatch.statusCode).toBe(400)
      // Provider ids are lowercase ids.
      const badId = await putProvider(app, user, device.id, 'my_provider', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:8080',
        models: ['m'],
      })
      expect(badId.statusCode).toBe(400)
      // A custom endpoint with a free id and models is fine.
      const custom = await putProvider(app, user, device.id, 'llamacpp', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:8080',
        models: ['qwen3-coder', 'llama-3.1-8b'],
      })
      expect(custom.statusCode).toBe(200)
      expect((custom.json() as DeviceLocalProvider).models).toEqual([
        'qwen3-coder',
        'llama-3.1-8b',
      ])
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('enforces tenancy and per-user device ownership', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const owner = await registerUser(app, 'lp-owner@example.com', 'LpOwner')
      const other = await registerUser(app, 'lp-other@example.com', 'LpOther')
      await addMember(app, owner, 'lp-member@example.com', 'member')
      const member = await loginUser(app, 'lp-member@example.com')
      const device = await addDevice(app, owner, { name: 'hub', kind: 'local' })
      await putProvider(app, owner, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
      })

      // Per-user device isolation: the device is the owner's alone, so a
      // plain member cannot even read its local providers (404).
      const memberList = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/local-providers`,
        headers: { cookie: member.cookie },
      })
      expect(memberList.statusCode).toBe(404)

      const memberPut = await putProvider(app, member, device.id, 'lmstudio', {
        kind: 'lmstudio',
        baseUrl: 'http://127.0.0.1:1234',
      })
      expect(memberPut.statusCode).toBe(403)
      const memberDelete = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/local-providers/ollama`,
        headers: { cookie: member.cookie },
      })
      expect(memberDelete.statusCode).toBe(403)

      const missing = await app.inject({
        method: 'GET',
        url: '/api/devices/does-not-exist/local-providers',
        headers: { cookie: owner.cookie },
      })
      expect(missing.statusCode).toBe(404)
      const foreign = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/local-providers`,
        headers: { cookie: other.cookie },
      })
      expect(foreign.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('delivers an endpoint to a remote device, flags staleness, and removes it guarded', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-deliver@example.com', 'LpDeliver')
      const device = await remoteDevice(app, user)
      await putProvider(app, user, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
      })

      const delivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/local-providers/ollama/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(delivered.statusCode).toBe(200)
      expect(delivered.json()).toMatchObject({ deviceId: device.id, provider: 'ollama' })
      expect(deliveredConfig().providers?.ollama).toEqual({
        settings: { baseURL: 'http://127.0.0.1:11434/v1' },
      })
      expect(fake.writes).toHaveLength(1)
      expect(fake.writes[0]?.path).toBe(CONFIG_PATH)

      const listed = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/local-providers`,
        headers: { cookie: user.cookie },
      })
      expect((listed.json() as DeviceLocalProviders).providers[0]).toMatchObject({
        delivered: true,
        deliveredStale: false,
      })

      // The row cannot be deleted while a delivery stands.
      const deleteWhileDelivered = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/local-providers/ollama`,
        headers: { cookie: user.cookie },
      })
      expect(deleteWhileDelivered.statusCode).toBe(409)

      // Reconfiguring the endpoint makes the delivery stale until re-delivered.
      await putProvider(app, user, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://gpu-host:11434',
      })
      const stale = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/local-providers`,
        headers: { cookie: user.cookie },
      })
      expect((stale.json() as DeviceLocalProviders).providers[0]).toMatchObject({
        delivered: true,
        deliveredStale: true,
      })
      const redelivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/local-providers/ollama/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(redelivered.statusCode).toBe(200)
      expect(deliveredConfig().providers?.ollama).toEqual({
        settings: { baseURL: 'http://gpu-host:11434/v1' },
      })

      const removed = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/local-providers/ollama/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(removed.statusCode).toBe(200)
      expect(removed.json()).toMatchObject({ ok: true, removed: true })
      expect(deliveredConfig().providers).toBeUndefined()

      const removedAgain = await app.inject({
        method: 'DELETE',
        url: `/api/devices/${device.id}/local-providers/ollama/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(removedAgain.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('refuses delivery when the device holds its own endpoint', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-owned@example.com', 'LpOwned')
      const device = await remoteDevice(app, user)
      await putProvider(app, user, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
      })
      fake.files.set(
        CONFIG_PATH,
        JSON.stringify({ providers: { ollama: { settings: { baseURL: 'http://other-host:11434/v1' } } } }),
      )

      const res = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/local-providers/ollama/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(409)
      expect(fake.writes).toHaveLength(0)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('refuses delivery and discovery on the wrong device kind', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-kinds@example.com', 'LpKinds')
      const local = await addDevice(app, user, { name: 'hub', kind: 'local' })
      await putProvider(app, user, local.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
      })
      const deliverLocal = await app.inject({
        method: 'POST',
        url: `/api/devices/${local.id}/local-providers/ollama/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(deliverLocal.statusCode).toBe(400)

      const remote = await remoteDevice(app, user)
      await putProvider(app, user, remote.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
      })
      const discoverRemote = await app.inject({
        method: 'POST',
        url: `/api/devices/${remote.id}/local-providers/ollama/discover`,
        headers: { cookie: user.cookie },
      })
      expect(discoverRemote.statusCode).toBe(400)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('discovers a local endpoint on demand and reports a down one', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-discover@example.com', 'LpDiscover')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      await putProvider(app, user, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: ollama.baseUrl,
      })

      const found = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/local-providers/ollama/discover`,
        headers: { cookie: user.cookie },
      })
      expect(found.statusCode).toBe(200)
      const probe = found.json() as LocalProviderProbe
      expect(probe.models).toEqual([{ id: 'ollama/qwen3:8b', name: 'Ollama / qwen3:8b', vision: false, quantization: 'Q4_K_M' }])
      expect(probe.error).toBeUndefined()

      await putProvider(app, user, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:1',
      })
      const down = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/local-providers/ollama/discover`,
        headers: { cookie: user.cookie },
      })
      expect(down.statusCode).toBe(200)
      const failed = down.json() as LocalProviderProbe
      expect(failed.models).toEqual([])
      expect(failed.error).toMatch(/unreachable/)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('merges a configured local endpoint into provider discovery', async () => {
    process.env.ACP_COMMAND = fixtureCommand()
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-merge@example.com', 'LpMerge')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      await putProvider(app, user, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: ollama.baseUrl,
      })

      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      const found = body.providers.find((provider) => provider.id === 'ollama')
      expect(found?.available).toBe(true)
      expect(found?.models.map((model) => model.id)).toEqual(['ollama/qwen3:8b'])
      // The agent's own providers are still there.
      expect(body.providers.some((provider) => provider.id === 'anthropic')).toBe(true)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('reports an unreachable configured endpoint as unavailable in discovery', async () => {
    process.env.ACP_COMMAND = fixtureCommand()
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-down@example.com', 'LpDown')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      await putProvider(app, user, device.id, 'ollama', {
        kind: 'ollama',
        baseUrl: 'http://127.0.0.1:1',
      })

      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      const found = body.providers.find((provider) => provider.id === 'ollama')
      expect(found?.available).toBe(false)
      expect(found?.error).toMatch(/unreachable/)
      expect(found?.models).toEqual([])
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('accepts a multi-slash local model at conversation creation', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-model@example.com', 'LpModel')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const created = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: user.cookie },
        payload: { deviceId: device.id, harness: 'opencode', model: 'lmstudio/qwen/qwen4-35b-a3b' },
      })
      expect(created.statusCode).toBe(200)
      expect((created.json() as Conversation).model).toBe('lmstudio/qwen/qwen4-35b-a3b')
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('stores an endpoint API key sealed and never returns it; blank keeps, null clears', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-key@example.com', 'LpKey')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })

      const created = await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:18500/v1',
        models: ['qwen4-35b-a3b'],
        apiKey: 'route-test-key',
      })
      expect(created.statusCode).toBe(200)
      expect((created.json() as DeviceLocalProvider).hasApiKey).toBe(true)
      expect(created.payload).not.toContain('route-test-key')

      // At rest the key is ciphertext, and it decrypts back under the
      // instance key — the only place the plaintext exists.
      const stored = await db.get<{ api_key_ciphertext: string | null }>(
        'SELECT api_key_ciphertext FROM device_local_providers WHERE org_id = $1 AND device_id = $2 AND provider = $3',
        [user.orgId, device.id, 'authapi'],
      )
      expect(stored?.api_key_ciphertext).toBeTruthy()
      expect(stored?.api_key_ciphertext).not.toContain('route-test-key')
      const key = resolveInstanceSecretKey()
      expect(key).not.toBeNull()
      expect(decryptInstanceSecret(stored?.api_key_ciphertext ?? '', key as Buffer)).toBe(
        'route-test-key',
      )

      const listed = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/local-providers`,
        headers: { cookie: user.cookie },
      })
      expect(listed.statusCode).toBe(200)
      expect((listed.json() as DeviceLocalProviders).providers[0]?.hasApiKey).toBe(true)
      expect(listed.payload).not.toContain('route-test-key')

      // Omitting apiKey keeps the stored key (the form's blank field).
      const kept = await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:18501/v1',
        models: ['qwen4-35b-a3b'],
      })
      expect((kept.json() as DeviceLocalProvider).hasApiKey).toBe(true)

      // An empty string clears it, and so does an explicit null.
      const cleared = await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:18501/v1',
        models: ['qwen4-35b-a3b'],
        apiKey: '',
      })
      expect((cleared.json() as DeviceLocalProvider).hasApiKey).toBe(false)
      const reset = await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:18501/v1',
        models: ['qwen4-35b-a3b'],
        apiKey: 'route-test-key',
      })
      expect((reset.json() as DeviceLocalProvider).hasApiKey).toBe(true)
      const nulled = await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:18501/v1',
        models: ['qwen4-35b-a3b'],
        apiKey: null,
      })
      expect((nulled.json() as DeviceLocalProvider).hasApiKey).toBe(false)

      // A non-string key is a 400.
      const bad = await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:18501/v1',
        models: ['qwen4-35b-a3b'],
        apiKey: 42,
      })
      expect(bad.statusCode).toBe(400)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('refuses to store an endpoint API key without INSTANCE_SECRET_KEY (503)', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-keyless@example.com', 'LpKeyless')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      delete process.env[INSTANCE_SECRET_KEY_ENV]
      const res = await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:18500/v1',
        models: ['m1'],
        apiKey: 'route-test-key',
      })
      expect(res.statusCode).toBe(503)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('probes an auth-requiring endpoint with its stored key on discover and in discovery', async () => {
    process.env.ACP_COMMAND = fixtureCommand()
    const guarded = await startFakeAuthEndpoint('discover-test-key')
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-auth@example.com', 'LpAuth')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: guarded.baseUrl,
        models: ['auth-model-1'],
      })

      // No key stored: the endpoint 401s and the probe reports it.
      const denied = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/local-providers/authapi/discover`,
        headers: { cookie: user.cookie },
      })
      expect(denied.statusCode).toBe(200)
      const deniedProbe = denied.json() as LocalProviderProbe
      expect(deniedProbe.models).toEqual([])
      expect(deniedProbe.error).toMatch(/HTTP 401/)

      const deniedDiscovery = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      const deniedFound = (deniedDiscovery.json() as DeviceProviders).providers.find(
        (provider) => provider.id === 'authapi',
      )
      expect(deniedFound?.available).toBe(false)
      expect(deniedFound?.error).toMatch(/HTTP 401/)

      // With the key stored, both the on-demand probe and merged
      // discovery reach the endpoint.
      await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: guarded.baseUrl,
        models: ['auth-model-1'],
        apiKey: 'discover-test-key',
      })
      const found = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/local-providers/authapi/discover`,
        headers: { cookie: user.cookie },
      })
      expect(found.statusCode).toBe(200)
      const probe = found.json() as LocalProviderProbe
      expect(probe.error).toBeUndefined()
      expect(probe.models).toEqual([
        { id: 'authapi/auth-model-1', name: 'authapi / auth-model-1' },
      ])

      const discovery = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      const merged = (discovery.json() as DeviceProviders).providers.find(
        (provider) => provider.id === 'authapi',
      )
      expect(merged?.available).toBe(true)
      expect(merged?.models.map((model) => model.id)).toEqual(['authapi/auth-model-1'])
    } finally {
      await app.close()
      await db.close()
      await guarded.close()
    }
  })

  it('delivers the API key inside the endpoint entry; a key-only change goes stale', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'lp-deliver-key@example.com', 'LpDeliverKey')
      const device = await remoteDevice(app, user)
      await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:18500/v1',
        models: ['qwen4-35b-a3b'],
        apiKey: 'deliver-test-key',
      })

      const delivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/local-providers/authapi/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(delivered.statusCode).toBe(200)
      expect(deliveredConfig().providers?.authapi).toEqual({
        name: 'authapi',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:18500/v1', apiKey: 'deliver-test-key' },
        models: { 'qwen4-35b-a3b': {} },
      })

      // Changing only the key leaves the on-device entry behind: stale.
      await putProvider(app, user, device.id, 'authapi', {
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:18500/v1',
        models: ['qwen4-35b-a3b'],
        apiKey: 'deliver-test-key-2',
      })
      const stale = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/local-providers`,
        headers: { cookie: user.cookie },
      })
      expect((stale.json() as DeviceLocalProviders).providers[0]).toMatchObject({
        delivered: true,
        deliveredStale: true,
        hasApiKey: true,
      })

      const redelivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/local-providers/authapi/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(redelivered.statusCode).toBe(200)
      expect(deliveredConfig().providers?.authapi?.settings?.apiKey).toBe('deliver-test-key-2')
    } finally {
      await app.close()
      await db.close()
    }
  })
})

/** Minimal OpenAI-compatible endpoint that requires a Bearer key. */
async function startFakeAuthEndpoint(
  apiKey: string,
): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      sendJson(res, 401, { error: { message: 'invalid api key' } })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, { data: [{ id: 'auth-model-1', object: 'model' }] })
      return
    }
    sendJson(res, 404, { error: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
/** Minimal fake Ollama for the local-provider route tests. */
async function startFakeOllama(): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/api/tags') {
        sendJson(res, 200, {
          models: [
            {
              name: 'qwen3:8b',
              model: 'qwen3:8b',
              modified_at: '2026-01-01T00:00:00Z',
              size: 1000000,
              digest: 'sha256:abc',
              details: {
                format: 'gguf',
                family: 'qwen3',
                families: ['qwen3'],
                parameter_size: '8B',
                quantization_level: 'Q4_K_M',
              },
            },
          ],
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/show') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        sendJson(res, 200, {
          capabilities: body['model'] === 'qwen3:8b' ? ['completion', 'tools'] : [],
          details: {
            parent_model: '',
            format: 'gguf',
            family: 'qwen3',
            families: ['qwen3'],
            parameter_size: '8B',
            quantization_level: 'Q4_K_M',
          },
          model_info: { 'general.architecture': 'qwen3' },
        })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'fake failure' })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
