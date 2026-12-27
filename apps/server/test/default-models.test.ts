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
import { nowIso, type Db } from '../src/db.js'
import { chooseChatDefault } from '../src/default-models.js'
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
let hanging = false
let asked = 0
let agentBroken = false
let savedKey: string | undefined

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, cookie = '', payload?: object) {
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

const SHARED = 'shared-team/big'

/** A model shared with everyone in the workspace. */
async function shareModel() {
  const org = await db.get<{ id: string }>('SELECT id FROM orgs LIMIT 1')
  await db.run(
    `INSERT INTO org_shared_models (id, org_id, slug, name, kind, base_url, models_json, visibility, allowed_group_ids_json, enabled, created_at, updated_at)
     VALUES ('s1', $1, 'team', 'Team', 'custom', 'http://100.64.0.1:8000/v1', '["big"]', 'all', '[]', 1, $2, $2)`,
    [org!.id, nowIso()],
  )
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
  hanging = false
  asked = 0
  agentBroken = false
  computer = http.createServer((req, res) => {
    if (req.url?.startsWith('/agents')) {
      asked += 1
      if (hanging) return
    }
    const found = req.url?.startsWith('/agents') && !offline
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        agents: [
          {
            id: 'opencode',
            name: 'OpenCode',
            available: !agentBroken,
            ...(agentBroken ? { error: 'timed out' } : {}),
            models: agentBroken
              ? []
              : [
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
  computer.closeAllConnections()
  await new Promise((resolve) => computer.close(resolve))
  if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
})

const chatDefault = async (cookie: string, deviceId: string) =>
  ((await call('GET', `/api/devices/${deviceId}/providers`, cookie)).body as DeviceProviders).chatDefault

describe('default models', () => {
  it('starts with none, and new chats keep the computer default', async () => {
    expect((await call('GET', '/api/default-model', alice)).body).toEqual({
      org: null,
      user: null,
      allowedModels: null,
      shared: [],
    })
    expect(await chatDefault(alice, alicePc)).toEqual({ model: null, source: 'computer', missing: [] })
    expect((await newChat(alice, alicePc)).body.model).toBeUndefined()
  })

  it('uses the organization default for everyone, and your own on top of it', async () => {
    expect((await call('PUT', '/api/org/default-model', owner, { model: CLAUDE })).body).toMatchObject({
      org: CLAUDE,
      user: null,
    })
    expect((await newChat(owner, ownerPc)).body.model).toBe(CLAUDE)
    expect((await newChat(alice, alicePc)).body.model).toBe(CLAUDE)

    expect((await call('PUT', '/api/default-model', alice, { model: GPT })).body).toMatchObject({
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
      missing: [{ model: GONE, source: 'user', reason: 'unavailable' }],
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
    expect(await chatDefault(alice, alicePc)).toEqual({
      model: CLAUDE,
      source: 'rules',
      missing: [{ model: GPT, source: 'user', reason: 'not-allowed' }],
    })
  })

  it('refuses to save a default the workspace rules do not allow', async () => {
    await call('PUT', '/api/org/governance', owner, { allowedModels: [CLAUDE] })
    for (const [url, cookie] of [
      ['/api/default-model', alice],
      ['/api/org/default-model', owner],
    ] as const) {
      const refused = await call('PUT', url, cookie, { model: GPT })
      expect(refused.status).toBe(403)
      expect(refused.body.error).toMatch(/not on this workspace’s list of allowed models/)
      expect((await call('PUT', url, cookie, { model: CLAUDE })).status).toBe(200)
      expect((await call('PUT', url, cookie, { model: null })).status).toBe(200)
    }
    expect((await call('GET', '/api/default-model', alice)).body).toMatchObject({
      org: null,
      user: null,
      allowedModels: [CLAUDE],
    })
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

  it('keeps the default when the computer could not be asked', async () => {
    await shareModel()
    await call('PUT', '/api/org/default-model', owner, { model: SHARED })
    await call('PUT', '/api/default-model', alice, { model: GPT })
    // The health check is remembered, so creation still thinks the computer is on.
    await newChat(alice, alicePc, { model: CLAUDE })
    offline = true
    expect(await chatDefault(alice, alicePc)).toEqual({ model: GPT, source: 'user', missing: [] })
    expect((await newChat(alice, alicePc)).body.model).toBe(GPT)
  })

  it('does not wait long for a computer that went to sleep', async () => {
    await call('PUT', '/api/default-model', alice, { model: GPT })
    await newChat(alice, alicePc, { model: CLAUDE })
    hanging = true
    const started = Date.now()
    expect((await newChat(alice, alicePc)).body.model).toBe(GPT)
    expect(Date.now() - started).toBeLessThan(6_000)
  }, 15_000)

  it('uses a shared default without asking the computer', async () => {
    await shareModel()
    await call('PUT', '/api/org/default-model', owner, { model: SHARED })
    expect((await call('GET', '/api/default-model', alice)).body.shared).toMatchObject([
      { name: 'Team (Shared)', models: [{ id: SHARED }] },
    ])
    await newChat(alice, alicePc, { model: CLAUDE })
    const before = asked
    expect((await newChat(alice, alicePc)).body.model).toBe(SHARED)
    expect(asked).toBe(before)
  })

  it('passes over a default whose model server is down', async () => {
    await call('PUT', '/api/org/default-model', owner, { model: CLAUDE })
    await call('PUT', '/api/default-model', alice, { model: GPT })
    const { org_id: orgId, user_id: userId } = (await db.get<{ org_id: string; user_id: string }>(
      'SELECT org_id, user_id FROM memberships WHERE default_model = $1',
      [GPT],
    ))!
    const providers = [
      { id: 'openai', name: 'Down', available: false, models: [{ id: GPT, name: 'GPT' }] },
      { id: 'anthropic', name: 'Up', available: true, models: [{ id: CLAUDE, name: 'Claude' }] },
    ]
    expect(await chooseChatDefault(db, orgId, userId, { providers })).toEqual({
      model: CLAUDE,
      source: 'org',
      missing: [{ model: GPT, source: 'user', reason: 'unavailable' }],
    })
  })

  it('saves the default with a new scheduled task, unless it runs in an existing chat', async () => {
    await call('PUT', '/api/default-model', alice, { model: GPT })
    const task = { name: 'Daily', prompt: 'Hi', deviceId: alicePc, cron: '0 9 * * *', timezone: 'UTC' }
    const created = await call('POST', '/api/scheduled-tasks', alice, task)
    expect(created.body.model).toBe(GPT)
    expect((await call('POST', '/api/scheduled-tasks', alice, { ...task, model: null })).body.model).toBe(GPT)
    expect((await call('POST', '/api/scheduled-tasks', alice, { ...task, model: CLAUDE })).body.model).toBe(CLAUDE)
    const chat = await newChat(alice, alicePc)
    const bound = await call('POST', '/api/scheduled-tasks', alice, { ...task, conversationId: chat.body.id })
    expect(bound.status).toBe(200)
    expect(bound.body.model ?? null).toBeNull()

    await call('PUT', '/api/default-model', alice, { model: CLAUDE })
    const edited = await call('PATCH', `/api/scheduled-tasks/${created.body.id}`, alice, { name: 'Later' })
    expect(edited.body.model).toBe(GPT)
  })

  it('keeps the default for a task when the agent on the computer has a problem', async () => {
    await call('PUT', '/api/org/default-model', owner, { model: CLAUDE })
    await call('PUT', '/api/default-model', alice, { model: GPT })
    agentBroken = true
    expect(await chatDefault(alice, alicePc)).toEqual({ model: GPT, source: 'user', missing: [] })
    const task = { name: 'Daily', prompt: 'Hi', deviceId: alicePc, cron: '0 9 * * *', timezone: 'UTC' }
    expect((await call('POST', '/api/scheduled-tasks', alice, task)).body.model).toBe(GPT)
  })

  it('shows the first allowed model when nobody set a default, as that is what a chat gets', async () => {
    await call('PUT', '/api/org/governance', owner, { allowedModels: [GPT] })
    expect(await chatDefault(alice, alicePc)).toEqual({ model: GPT, source: 'rules', missing: [] })
    expect((await newChat(alice, alicePc)).body.model).toBe(GPT)
  })

  it('does not fix the first allowed model in a task, so it follows the rules', async () => {
    await call('PUT', '/api/default-model', alice, { model: GPT })
    await call('PUT', '/api/org/governance', owner, { allowedModels: [CLAUDE] })
    const task = { name: 'Daily', prompt: 'Hi', deviceId: alicePc, cron: '0 9 * * *', timezone: 'UTC' }
    const created = await call('POST', '/api/scheduled-tasks', alice, task)
    expect(created.status).toBe(200)
    expect(created.body.model ?? null).toBeNull()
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
