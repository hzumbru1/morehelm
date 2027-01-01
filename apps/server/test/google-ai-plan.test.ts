/**
 * Google AI Ultra (via OpenCode) structural detection & labeling tests:
 * - Local `opencode auth list --format json` structural detection (no labels/secrets)
 * - Discovery-based detection when `google-ai-plan/*` models are advertised (local & remote)
 * - `google-ai-plan` provider row display-name normalization to "Google AI Ultra"
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device, DeviceProviders, SessionUser } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  googleAiPlanStatus,
  labelGoogleAiPlanProviders,
  parseOpencodeAuthList,
} from '../src/acp/auth-list.js'
import { groupModels } from '../src/acp/discover.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const FAKE_TOKEN = 'fake-token'
const TEST_INSTANCE_SECRET_KEY = '53'.repeat(32)
const CANARY_LABEL = 'ultra-canary@example.com'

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

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

async function buildMoreHelm(): Promise<{ db: Db; app: FastifyInstance }> {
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

function quoteArg(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

async function fixtureCommandWithAuthList(authList: unknown): Promise<{
  command: string
  cleanup: () => Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'morehelm-google-ai-plan-'))
  const file = join(dir, 'auth-list.json')
  await writeFile(file, JSON.stringify(authList), 'utf8')
  return {
    command: `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)} --auth-list-file=${quoteArg(file)}`,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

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

async function startFakeOpenTerminal(models: { id: string; name: string }[]): Promise<{
  baseUrl: string
  close: () => Promise<void>
}> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'Invalid API key' }))
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/agents') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          protocol_version: 1,
          agents: [{ id: 'opencode', name: 'OpenCode', models, available: true }],
        }),
      )
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ detail: 'Not Found' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('googleAiPlanStatus and provider labeling (pure)', () => {
  it('detects sign-in structurally from auth listing and drops account labels', () => {
    const parsed = parseOpencodeAuthList(
      JSON.stringify([authListEntry('google-ai-plan', [{ label: CANARY_LABEL, method: 'oauth' }])]),
    )
    expect(parsed).toEqual([{ id: 'google-ai-plan', methods: ['oauth'] }])
    expect(JSON.stringify(parsed)).not.toContain(CANARY_LABEL)
    expect(googleAiPlanStatus(parsed, [])).toEqual({ signedIn: true, models: 0 })
  })

  it('reports not signed in when local auth listing is empty and no plan models exist', () => {
    expect(googleAiPlanStatus([], [])).toEqual({ signedIn: false, models: 0 })
  })

  it('returns undefined when auth listing is unavailable and no plan models exist', () => {
    expect(googleAiPlanStatus(null, [])).toBeUndefined()
  })

  it('treats discovered google-ai-plan/* models as signed in even without an auth listing', () => {
    const status = googleAiPlanStatus(null, [
      {
        id: 'opencode',
        name: 'OpenCode',
        available: true,
        models: [
          { id: 'google-ai-plan/gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'google-ai-plan/gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { id: 'google-ai-plan/gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'anthropic/claude-test', name: 'Claude Test' },
        ],
      },
    ])
    expect(status).toEqual({ signedIn: true, models: 2 })
  })

  it('labels google-ai-plan provider rows as Google AI Ultra', () => {
    const grouped = groupModels([
      { value: 'google-ai-plan/gemini-4-hydrogen', name: 'google-ai-plan / Gemini 4 Hydrogen' },
    ])
    expect(grouped[0]?.id).toBe('google-ai-plan')
    expect(grouped[0]?.name).toBe('Google AI Ultra')

    const labeled = labelGoogleAiPlanProviders([
      { id: 'google-ai-plan', name: 'google-ai-plan', available: true, models: [] },
    ])
    expect(labeled[0]?.name).toBe('Google AI Ultra')
  })
})

describe('GET /api/devices/:deviceId/providers googleAiPlan detection', () => {
  it('detects local google-ai-plan OAuth sign-in without leaking account labels', async () => {
    const fixture = await fixtureCommandWithAuthList([
      authListEntry('google-ai-plan', [{ label: CANARY_LABEL, method: 'oauth' }]),
    ])
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'ultra-local@example.com', 'Ultra')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      expect(body.googleAiPlan).toEqual({ signedIn: true, models: 0 })
      expect(res.body).not.toContain(CANARY_LABEL)
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })

  it('reports signedIn: false on local device when auth listing has no google-ai-plan entry', async () => {
    const fixture = await fixtureCommandWithAuthList([])
    process.env.ACP_COMMAND = fixture.command
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'ultra-empty@example.com', 'UltraEmpty')
      const device = await addDevice(app, user, { name: 'hub', kind: 'local' })
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      expect(body.googleAiPlan).toEqual({ signedIn: false, models: 0 })
    } finally {
      await app.close()
      await db.close()
      await fixture.cleanup()
    }
  })

  it('detects remote google-ai-plan sign-in from discovered google-ai-plan/* models', async () => {
    const fake = await startFakeOpenTerminal([
      { id: 'google-ai-plan/gemini-4-neon', name: 'Google AI Ultra / Gemini 4 Neon' },
      { id: 'google-ai-plan/gemini-3.5-flash-lite', name: 'Google AI Ultra / Gemini 3.5 Flash Lite' },
    ])
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'ultra-remote@example.com', 'UltraRemote')
      const device = await addDevice(app, user, {
        name: 'workstation',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      expect(body.googleAiPlan).toEqual({ signedIn: true, models: 2 })
    } finally {
      await app.close()
      await db.close()
      await fake.close()
    }
  })

  it('omits googleAiPlan on remote devices with no google-ai-plan/* models', async () => {
    const fake = await startFakeOpenTerminal([{ id: 'openai/gpt-test', name: 'OpenAI / GPT Test' }])
    const { db, app } = await buildMoreHelm()
    try {
      const user = await registerUser(app, 'ultra-remote-none@example.com', 'UltraRemoteNone')
      const device = await addDevice(app, user, {
        name: 'workstation',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: FAKE_TOKEN,
      })
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as DeviceProviders
      expect(body.googleAiPlan).toBeUndefined()
    } finally {
      await app.close()
      await db.close()
      await fake.close()
    }
  })
})
