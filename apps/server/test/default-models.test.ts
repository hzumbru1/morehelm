/**
 * Default models: an organization default, each person's own on top of it,
 * and the computer's default when neither is offered there.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DeviceProviders } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const CLAUDE = 'anthropic/claude-test'
const GPT = 'openai/gpt-test'
const GONE = 'lmstudio/not-here'

let db: Db
let app: FastifyInstance
let computer: http.Server
let offline = false
let savedKey: string | undefined

async function call(method: 'GET' | 'POST' | 'PUT', url: string, cookie = '', payload?: object) {
  const res = await app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) })
  return { status: res.statusCode, body: res.json(), headers: res.headers }
}

const cookieOf = (headers: Record<string, unknown>) =>
  String([headers['set-cookie']].flat()[0]).split(';')[0]!

async function addComputer(cookie: string): Promise<string> {
  const { port } = computer.address() as AddressInfo
  const res = await call('POST', '/api/devices', cookie, {
    name: 'mini',
    kind: 'open-terminal',
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'token',
  })
  return res.body.id
}

async function newChat(cookie: string, deviceId: string, extra: object = {}) {
  return call('POST', '/api/conversations', cookie, { deviceId, harness: 'opencode', ...extra })
}

let owner: string
let alice: string
let ownerPc: string
let alicePc: string

beforeEach(async () => {
  savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = '52'.repeat(32)
  resetRateLimits()
  offline = false
  computer = http.createServer((req, res) => {
    const found = req.url?.startsWith('/agents') && !offline
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        agents: [
          {
            id: 'opencode',
            name: 'OpenCode',
            available: true,
            models: [
              { id: CLAUDE, name: 'Claude Test' },
              { id: GPT, name: 'GPT Test' },
            ],
          },
        ],
      }),
    )
  })
  await new Promise<void>((resolve) => computer.listen(0, '127.0.0.1', resolve))
  db = await createTestDb()
  app = await buildApp(db)
  const password = 'password1234'
  const registered = await call('POST', '/api/auth/register', '', {
    email: 'owner@example.com',
    name: 'Owner',
    password,
  })
  owner = cookieOf(registered.headers)
  await call('POST', '/api/members', owner, {
    email: 'alice@example.com',
    name: 'Alice',
    password,
    role: 'member',
  })
  const login = await call('POST', '/api/auth/login', '', { email: 'alice@example.com', password })
  alice = cookieOf(login.headers)
  ownerPc = await addComputer(owner)
  alicePc = await addComputer(alice)
})

afterEach(async () => {
  await app.close()
  await db.close()
  await new Promise((resolve) => computer.close(resolve))
  if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
})

const chatDefault = async (cookie: string, deviceId: string) =>
  ((await call('GET', `/api/devices/${deviceId}/providers`, cookie)).body as DeviceProviders).chatDefault

describe('default models', () => {
  it('starts with none, and new chats keep the computer default', async () => {
    expect((await call('GET', '/api/default-model', alice)).body).toEqual({ org: null, user: null })
    expect(await chatDefault(alice, alicePc)).toEqual({ model: null, source: 'computer', missing: [] })
    expect((await newChat(alice, alicePc)).body.model).toBeUndefined()
  })

  it('uses the organization default for everyone, and your own on top of it', async () => {
    expect((await call('PUT', '/api/org/default-model', owner, { model: CLAUDE })).body).toEqual({
      org: CLAUDE,
      user: null,
    })
    expect((await newChat(owner, ownerPc)).body.model).toBe(CLAUDE)
    expect((await newChat(alice, alicePc)).body.model).toBe(CLAUDE)

    expect((await call('PUT', '/api/default-model', alice, { model: GPT })).body).toEqual({
      org: CLAUDE,
      user: GPT,
    })
    expect(await chatDefault(alice, alicePc)).toEqual({ model: GPT, source: 'user', missing: [] })
    expect((await newChat(alice, alicePc)).body.model).toBe(GPT)
    expect((await newChat(owner, ownerPc)).body.model).toBe(CLAUDE)

    await call('PUT', '/api/default-model', alice, { model: null })
    expect((await newChat(alice, alicePc)).body.model).toBe(CLAUDE)
  })

  it('keeps the model picked for a chat', async () => {
    await call('PUT', '/api/org/default-model', owner, { model: CLAUDE })
    expect((await newChat(alice, alicePc, { model: GPT })).body.model).toBe(GPT)
  })

  it('skips a default the computer does not offer, and says which', async () => {
    await call('PUT', '/api/org/default-model', owner, { model: CLAUDE })
    await call('PUT', '/api/default-model', alice, { model: GONE })
    expect(await chatDefault(alice, alicePc)).toEqual({
      model: CLAUDE,
      source: 'org',
      missing: [{ model: GONE, source: 'user' }],
    })
    expect((await newChat(alice, alicePc)).body.model).toBe(CLAUDE)

    await call('PUT', '/api/org/default-model', owner, { model: GONE })
    expect((await newChat(owner, ownerPc)).body.model).toBeUndefined()
  })

  it('never uses a default the workspace rules do not allow', async () => {
    await call('PUT', '/api/default-model', alice, { model: GPT })
    const saved = await call('PUT', '/api/org/governance', owner, { allowedModels: [CLAUDE] })
    expect(saved.status).toBe(200)
    expect((await newChat(alice, alicePc)).body.model).toBe(CLAUDE)
    expect(await chatDefault(alice, alicePc)).toMatchObject({ model: null, source: 'computer' })
  })

  it('applies to temporary chats too', async () => {
    await call('PUT', '/api/default-model', alice, { model: GPT })
    const res = await call('POST', '/api/ephemeral/conversations', alice, {
      deviceId: alicePc,
      harness: 'opencode',
    })
    expect(res.status).toBe(200)
    expect(JSON.stringify(res.body)).toContain(GPT)
  })

  it('does not call a default missing when the computer could not be asked', async () => {
    await call('PUT', '/api/default-model', alice, { model: GPT })
    offline = true
    expect(await chatDefault(alice, alicePc)).toEqual({ model: null, source: 'computer', missing: [] })
  })

  it('lets only owners and admins set the organization default, and checks the value', async () => {
    expect((await call('PUT', '/api/org/default-model', alice, { model: GPT })).status).toBe(403)
    expect((await call('PUT', '/api/default-model', alice, { model: 'no-provider' })).status).toBe(400)
    expect((await call('PUT', '/api/default-model', alice, {})).status).toBe(400)
    expect((await call('GET', '/api/default-model')).status).toBe(401)
    await call('PUT', '/api/org/default-model', owner, { model: GPT })
    const rows = await db.all<{ metadata_json: string }>(
      `SELECT metadata_json FROM audit_events WHERE action = 'org.default_model_update'`,
    )
    expect(rows.map((row) => JSON.parse(row.metadata_json))).toEqual([{ model: GPT }])
  })
})
