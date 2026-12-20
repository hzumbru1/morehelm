/**
 * ChatGPT subscription support tests: detection of a device's OpenCode
 * "Sign in with ChatGPT" login from `opencode auth list --format json`
 * (structural only — integration ids and connection methods, never labels
 * or credential material), the subscription labelling of the OpenAI
 * provider in discovery, and the hands-off pins: hub credential delivery
 * only ever touches the device's `opencode.json`, never an auth store.
 *
 * The local path runs against the fake ACP agent fixture, extended to
 * answer the derived `auth list` invocation with a canned file
 * (`--auth-list-file=<path>`). The fixture auth lists are structural
 * fixtures with dummy values, mirroring the real OpenCode v2.4.5 output
 * shape verified against the installed CLI.
 *
 * Run from `apps/server`:
 *   npx vitest run test/chatgpt-subscription.test.ts
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Device, DeviceProviders, SessionUser } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  authListArgv,
  chatGptSubscriptionStatus,
  parseOpencodeAuthList,
} from '../src/acp/auth-list.js'
import { resolveAcpCommand } from '../src/acp/acp.js'
import { mergeProviderApiKey } from '../src/device/credentials.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const FAKE_TOKEN = 'fake-token'
const TEST_INSTANCE_SECRET_KEY = '52'.repeat(32)
/** Canary account label: detection must never surface it anywhere. */
const CANARY_LABEL = 'canary-account@example.com'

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
/* App + user helpers (mirroring providers.test.ts)                          */
/* ------------------------------------------------------------------------- */

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

async function buildOverseeker(): Promise<{ db: Db; app: FastifyInstance }> {
  const db = await createTestDb()
  const app = await buildApp(db)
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

/**
 * ACP_COMMAND for the fixture agent with a canned `auth list` answer: the
 * JSON is written to a temp file the fixture reads when the hub derives
 * the `auth list` invocation from the ACP command.
 */
async function fixtureCommandWithAuthList(authList: unknown): Promise<{
  command: string
  cleanup: () => Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'overseeker-auth-list-'))
  const file = join(dir, 'auth-list.json')
  await writeFile(file, JSON.stringify(authList), 'utf8')
  return {
    command: `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)} --auth-list-file=${quoteArg(file)}`,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

/** The real v2.4.5 `auth list --format json` shape for one integration. */
function authListEntry(id: string, connections: { label: string; method: string }[]): unknown {
  return {
    id,
    name: id,
    connections: connections.map((connection, index) => ({
      type: 'credential',
      id: `cred_${index}`,
      label: connection.label,
      method: connection.method,
    })),
  }
}

const OAUTH_FIRST = [
  authListEntry('openai', [
    { label: CANARY_LABEL, method: 'oauth' },
    { label: 'API key', method: 'key' },
  ]),
]
const KEY_FIRST = [
  authListEntry('openai', [
    { label: 'API key', method: 'key' },
    { label: CANARY_LABEL, method: 'oauth' },
  ]),
]
const EXTERNAL_FIRST = [
  authListEntry('openai', [
    { label: 'External credential', method: 'external' },
    { label: CANARY_LABEL, method: 'oauth' },
  ]),
]

async function localProviders(
  app: FastifyInstance,
  user: TestUser,
  deviceId: string,
): Promise<{ status: number; body: DeviceProviders; raw: string }> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/devices/${deviceId}/providers`,
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as DeviceProviders, raw: res.body }
}

/* ------------------------------------------------------------------------- */
/* Parser + status derivation (pure)                                         */
/* ------------------------------------------------------------------------- */

describe('opencode auth list parsing', () => {
  it('keeps only integration ids and connection methods, in listed order', () => {
    const parsed = parseOpencodeAuthList(JSON.stringify(OAUTH_FIRST))
    expect(parsed).toEqual([{ id: 'openai', methods: ['oauth', 'key'] }])
    // The account label (an email) is structural noise for detection and
    // must be dropped, never carried into hub state or responses.
    expect(JSON.stringify(parsed)).not.toContain(CANARY_LABEL)
    expect(JSON.stringify(parsed)).not.toContain('cred_0')
  })

  it('treats the first listed connection as the active one', () => {
    const status = chatGptSubscriptionStatus(parseOpencodeAuthList(JSON.stringify(KEY_FIRST)))
    expect(status).toEqual({
      connected: true,
      active: false,
      deviceApiKey: true,
      activeKind: 'api-key',
    })
    const oauthStatus = chatGptSubscriptionStatus(
      parseOpencodeAuthList(JSON.stringify(OAUTH_FIRST)),
    )
    expect(oauthStatus).toEqual({
      connected: true,
      active: true,
      deviceApiKey: true,
      activeKind: 'chatgpt-subscription',
    })
  })

  it('reports no sign-in when the openai integration is absent or key-only', () => {
    expect(chatGptSubscriptionStatus([])).toEqual({
      connected: false,
      active: false,
      deviceApiKey: false,
      activeKind: null,
    })
    const keyOnly = parseOpencodeAuthList(
      JSON.stringify([authListEntry('openai', [{ label: 'API key', method: 'key' }])]),
    )
    expect(chatGptSubscriptionStatus(keyOnly)).toEqual({
      connected: false,
      active: false,
      deviceApiKey: true,
      activeKind: 'api-key',
    })
  })

  it('names an external active connection as external, not as an API key (Q-S5)', () => {
    const status = chatGptSubscriptionStatus(
      parseOpencodeAuthList(JSON.stringify(EXTERNAL_FIRST)),
    )
    expect(status).toEqual({
      connected: true,
      active: false,
      deviceApiKey: false,
      activeKind: 'external',
    })
  })

  it('returns an empty list for malformed output instead of throwing', () => {
    expect(parseOpencodeAuthList('not json')).toEqual([])
    expect(parseOpencodeAuthList('{"id":"openai"}')).toEqual([])
    expect(parseOpencodeAuthList('[{"name":"OpenAI","connections":"nope"}]')).toEqual([])
    expect(
      parseOpencodeAuthList(
        JSON.stringify([authListEntry('openai', [{ label: 'x', method: 'carrier-pigeon' }])]),
      ),
    ).toEqual([{ id: 'openai', methods: [] }])
  })

  it('derives the auth-list argv from the ACP command', () => {
    expect(authListArgv(resolveAcpCommand({ command: 'opencode acp' }))).toEqual([
      'opencode',
      'auth',
      'list',
      '--format',
      'json',
      '--standalone',
    ])
    const fixtureArgv = authListArgv(
      resolveAcpCommand({
        command: '"/usr/bin/node" "/x/fake-acp-agent.mjs" --auth-list-file="/tmp/a.json"',
      }),
    )
    expect(fixtureArgv.slice(0, 2)).toEqual(['/usr/bin/node', '/x/fake-acp-agent.mjs'])
    expect(fixtureArgv).toContain('--auth-list-file=/tmp/a.json')
    expect(fixtureArgv.slice(-5)).toEqual(['auth', 'list', '--format', 'json', '--standalone'])
  })
})

/* ------------------------------------------------------------------------- */
/* Discovery labelling (local device, fixture agent + canned auth list)      */
/* ------------------------------------------------------------------------- */

describe('chatgpt subscription discovery labelling', () => {
  it('labels the openai provider as the ChatGPT subscription when the sign-in is active', async () => {
    const fixture = await fixtureCommandWithAuthList(OAUTH_FIRST)
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'sub-active@example.com', 'Sub')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const { status, body, raw } = await localProviders(app, user, device.id)
      expect(status).toBe(200)
      expect(body.chatgpt).toEqual({
        connected: true,
        active: true,
        deviceApiKey: true,
        activeKind: 'chatgpt-subscription',
      })
      const openai = body.providers.find((provider) => provider.id === 'openai')
      expect(openai?.name).toBe('OpenAI (ChatGPT subscription)')
      expect(openai?.auth).toEqual({
        kinds: ['chatgpt-subscription', 'api-key'],
        active: 'chatgpt-subscription',
      })
      expect(openai?.models.map((model) => model.id)).toEqual(['openai/gpt-test'])
      // The account label from the device's auth listing never reaches the API.
      expect(raw).not.toContain(CANARY_LABEL)
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })

  it('surfaces a dormant sign-in instead of conflating it with the active API key', async () => {
    const fixture = await fixtureCommandWithAuthList(KEY_FIRST)
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'sub-dormant@example.com', 'Dormant')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const { body } = await localProviders(app, user, device.id)
      expect(body.chatgpt).toEqual({
        connected: true,
        active: false,
        deviceApiKey: true,
        activeKind: 'api-key',
      })
      const openai = body.providers.find((provider) => provider.id === 'openai')
      // The API-key login is what runs would use, so the provider keeps its
      // plain name; the subscription is reported, not silently merged in.
      expect(openai?.name).toBe('OpenAI')
      expect(openai?.auth).toEqual({
        kinds: ['api-key', 'chatgpt-subscription'],
        active: 'api-key',
      })
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })

  it('reports no sign-in when the device has none', async () => {
    const fixture = await fixtureCommandWithAuthList([])
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'sub-none@example.com', 'None')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const { body } = await localProviders(app, user, device.id)
      expect(body.chatgpt).toEqual({
        connected: false,
        active: false,
        deviceApiKey: false,
        activeKind: null,
      })
      const openai = body.providers.find((provider) => provider.id === 'openai')
      expect(openai?.name).toBe('OpenAI')
      expect(openai?.auth).toBeUndefined()
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })

  it('reports could-not-check (not "no sign-in") when every auth-list entry is unrecognizable (C7)', async () => {
    // A non-empty listing in a shape this build cannot read — a
    // future OpenCode changed the format, say. Collapsing it to an
    // empty list used to state a definitive "not connected" the hub
    // never actually established.
    const fixture = await fixtureCommandWithAuthList([{ name: 'OpenAI', connections: 'nope' }])
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'sub-malformed@example.com', 'Malformed')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const { body } = await localProviders(app, user, device.id)
      // The route's could-not-check contract: no chatgpt field at
      // all — never a fabricated { connected: false }.
      expect(body.chatgpt).toBeUndefined()
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })

  it('still reads the recognizable entries of a mixed auth list (C7)', async () => {
    const fixture = await fixtureCommandWithAuthList([
      { name: 'OpenAI', connections: 'nope' },
      authListEntry('openai', [{ label: CANARY_LABEL, method: 'oauth' }]),
    ])
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'sub-mixed@example.com', 'Mixed')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const { body } = await localProviders(app, user, device.id)
      expect(body.chatgpt?.connected).toBe(true)
      expect(body.chatgpt?.active).toBe(true)
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })

  it('keeps the subscription label when the org also stores an OpenAI API key', async () => {
    const fixture = await fixtureCommandWithAuthList([
      authListEntry('openai', [{ label: CANARY_LABEL, method: 'oauth' }]),
    ])
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'sub-hubkey@example.com', 'HubKey')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const stored = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/openai',
        headers: { cookie: user.cookie },
        payload: { secret: 'sk-hub-stored-dummy' },
      })
      expect(stored.statusCode).toBe(200)
      const { body, raw } = await localProviders(app, user, device.id)
      // A hub-stored key is injected into local probes, but it must not
      // relabel or shadow the device's active ChatGPT sign-in.
      expect(body.chatgpt).toEqual({
        connected: true,
        active: true,
        deviceApiKey: false,
        activeKind: 'chatgpt-subscription',
      })
      const openai = body.providers.find((provider) => provider.id === 'openai')
      expect(openai?.name).toBe('OpenAI (ChatGPT subscription)')
      expect(raw).not.toContain('sk-hub-stored-dummy')
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })

  it('omits the chatgpt state when detection cannot run at all', async () => {
    process.env.ACP_COMMAND = 'definitely-not-a-binary-xyz'
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'sub-unknown@example.com', 'Unknown')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const { status, body } = await localProviders(app, user, device.id)
      expect(status).toBe(200)
      expect(body.error).toMatch(/not installed/i)
      // "Could not check" is reported as absence of the field, never as a
      // false "not connected".
      expect(body.chatgpt).toBeUndefined()
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('reports an external active connection as external in the row auth state (Q-S5)', async () => {
    const fixture = await fixtureCommandWithAuthList(EXTERNAL_FIRST)
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'sub-external@example.com', 'External')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const { body } = await localProviders(app, user, device.id)
      expect(body.chatgpt).toEqual({
        connected: true,
        active: false,
        deviceApiKey: false,
        activeKind: 'external',
      })
      const openai = body.providers.find((provider) => provider.id === 'openai')
      expect(openai?.name).toBe('OpenAI')
      expect(openai?.auth).toEqual({
        kinds: ['external', 'chatgpt-subscription'],
        active: 'external',
      })
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })

  it('does not claim plan models are in use when a configured endpoint replaces the openai row (Q-S4)', async () => {
    const fixture = await fixtureCommandWithAuthList(OAUTH_FIRST)
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'sub-endpoint@example.com', 'Endpoint')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const put = await app.inject({
        method: 'PUT',
        url: `/api/devices/${device.id}/local-providers/openai`,
        headers: { cookie: user.cookie },
        payload: {
          kind: 'custom',
          baseUrl: 'http://127.0.0.1:9/v1',
          models: ['openai/endpoint-model'],
        },
      })
      expect(put.statusCode).toBe(200)
      const { body } = await localProviders(app, user, device.id)
      const openai = body.providers.find((provider) => provider.id === 'openai')
      // The displayed row is the configured endpoint: no subscription
      // label and no inherited auth state.
      expect(openai?.name).not.toContain('ChatGPT')
      expect(openai?.auth).toBeUndefined()
      // The sign-in still exists and is still the device's active login
      // (activeKind), but the status must not claim plan models are in
      // use above rows that are the endpoint's, API-billed models.
      expect(body.chatgpt).toEqual({
        connected: true,
        active: false,
        deviceApiKey: true,
        activeKind: 'chatgpt-subscription',
      })
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })
})

/* ------------------------------------------------------------------------- */
/* Hands-off pins                                                            */
/* ------------------------------------------------------------------------- */

describe('hands-off: delivery never touches a device auth store', () => {
  it('mergeProviderApiKey writes only provider.<id>.apiKey and preserves the rest', () => {
    const config = JSON.stringify({
      warming: { duration: '10 minutes' },
      provider: {
        openai: { models: { 'gpt-test': {} } },
        anthropic: { apiKey: 'device-own-key' },
      },
    })
    const merged = mergeProviderApiKey(config, 'openai', 'sk-delivered-dummy', null)
    expect(merged.status).toBe('merged')
    const parsed = JSON.parse(merged.json ?? '{}') as Record<string, any>
    expect(parsed.warming).toEqual({ duration: '10 minutes' })
    expect(parsed.provider?.anthropic?.apiKey).toBe('device-own-key')
    expect(parsed.provider?.openai?.apiKey).toBe('sk-delivered-dummy')
    expect(parsed.provider?.openai?.models).toEqual({ 'gpt-test': {} })
    // The merge has no concept of an auth store: nothing auth-shaped appears.
    expect(merged.json).not.toContain('oauth')
    expect(merged.json).not.toContain('refresh')
  })
})

/* ------------------------------------------------------------------------- */
/* Fake Open Terminal with full request-path logging                         */
/* ------------------------------------------------------------------------- */

interface FakeDevice {
  baseUrl: string
  files: Map<string, string>
  /** Every files-API path the hub requested (reads and writes), in order. */
  filePaths: string[]
  close(): Promise<void>
}

const FAKE_HOME = '/fake-home'
const CONFIG_PATH = `${FAKE_HOME}/.config/opencode/opencode.json`

async function startFakeDevice(): Promise<FakeDevice> {
  const files = new Map<string, string>()
  const filePaths: string[] = []
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { detail: 'fake upstream failure' })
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
      const target = fakeFilePath(url.searchParams.get('path') ?? '')
      filePaths.push(target)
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
      const target = fakeFilePath(typeof body.path === 'string' ? body.path : '')
      filePaths.push(target)
      files.set(target, typeof body.content === 'string' ? body.content : '')
      sendJson(res, 200, { path: target, size: 1, created: true })
      return
    }
    if (req.method === 'GET' && url.pathname === '/agents') {
      sendJson(res, 200, {
        protocol_version: 1,
        agents: [
          {
            id: 'opencode',
            name: 'OpenCode',
            models: [{ id: 'openai/gpt-test', name: 'OpenAI / GPT Test' }],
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
    filePaths,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

function fakeFilePath(raw: string): string {
  if (raw.startsWith('/')) return raw
  return `${FAKE_HOME}/${raw}`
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

describe('hands-off: delivering an openai key reads and writes only opencode.json', () => {
  let fake: FakeDevice

  beforeAll(async () => {
    fake = await startFakeDevice()
  })

  afterAll(async () => {
    await fake.close()
  })

  beforeEach(() => {
    fake.files.clear()
    fake.filePaths.length = 0
  })

  it('delivers into the config file only; no auth-store path is ever requested', async () => {
    const { db, app } = await buildOverseeker()
    try {
      const user = await registerUser(app, 'hands-off@example.com', 'HandsOff')
      const device = await addDevice(app, user, {
        name: 'mini',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      fake.files.set(
        CONFIG_PATH,
        JSON.stringify({ warming: { duration: '5 minutes' }, provider: { anthropic: {} } }),
      )
      const stored = await app.inject({
        method: 'PUT',
        url: '/api/providers/credentials/openai',
        headers: { cookie: user.cookie },
        payload: { secret: 'sk-delivered-dummy' },
      })
      expect(stored.statusCode).toBe(200)
      const res = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/providers/credentials/openai/deliver`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      // Every file the hub touched on the device is the OpenCode config —
      // never an auth store (`auth.json`, `opencode.db`, the data dir).
      expect(fake.filePaths.length).toBeGreaterThan(0)
      for (const path of fake.filePaths) {
        expect(path).toBe(CONFIG_PATH)
        expect(path).not.toMatch(/auth|opencode\.db/)
      }
      const config = JSON.parse(fake.files.get(CONFIG_PATH) ?? '{}') as Record<string, any>
      expect(config.provider?.openai?.apiKey).toBe('sk-delivered-dummy')
      expect(config.provider?.anthropic).toEqual({})
      expect(config.warming).toEqual({ duration: '5 minutes' })
      // Remote discovery carries no chatgpt detection state: the hub cannot
      // inspect a remote device's sign-ins and must not pretend otherwise.
      const listed = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(listed.statusCode).toBe(200)
      expect((listed.json() as DeviceProviders).chatgpt).toBeUndefined()
    } finally {
      await app.close()
      await db.close()
    }
  })
})
