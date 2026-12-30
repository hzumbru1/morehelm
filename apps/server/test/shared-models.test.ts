import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createDb, migrate, newId, nowIso, type Db } from '../src/db.js'
import { createSharedModelProxyRegistry } from '../src/shared-models.js'
import { attachSharedModelForRun } from '../src/routes/chat.js'
import { resetRateLimits } from '../src/rate-limit.js'

const TEST_SECRET_KEY = randomBytes(32).toString('hex')

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : []
  const pair = list.find((c) => c.startsWith('wb_session='))
  if (!pair) throw new Error('missing wb_session cookie')
  return pair.split(';')[0] ?? ''
}

describe('org-shared models, workspace groups, and hub proxy (schema v54)', () => {
  let db: Db
  let prevKey: string | undefined

  beforeEach(async () => {
    resetRateLimits()
    prevKey = process.env.INSTANCE_SECRET_KEY
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    db = await createDb(':memory:')
    await migrate(db)
  })

  afterEach(async () => {
    if (prevKey === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevKey
    await db.close()
  })

  async function seedUsersAndDevices(app: ReturnType<typeof buildApp>) {
    const ownerRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'owner@example.com',
        password: 'Password123!',
        name: 'Owner User',
        orgName: 'Acme Workspace',
      },
    })
    expect(ownerRes.statusCode).toBe(200)
    const ownerCookie = sessionCookie(ownerRes)
    const ownerBody = ownerRes.json() as {
      user: { id: string }
      org: { id: string }
    }

    const addAlice = await app.inject({
      method: 'POST',
      url: '/api/members',
      headers: { cookie: ownerCookie },
      payload: {
        email: 'alice@example.com',
        name: 'Alice Eng',
        password: 'Password123!',
        role: 'member',
      },
    })
    expect(addAlice.statusCode).toBe(200)
    const aliceId = (addAlice.json() as { userId: string }).userId

    const addBob = await app.inject({
      method: 'POST',
      url: '/api/members',
      headers: { cookie: ownerCookie },
      payload: {
        email: 'bob@example.com',
        name: 'Bob Sales',
        password: 'Password123!',
        role: 'member',
      },
    })
    expect(addBob.statusCode).toBe(200)
    const bobId = (addBob.json() as { userId: string }).userId

    const aliceLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: 'Password123!' },
    })
    const aliceCookie = sessionCookie(aliceLogin)

    const bobLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'bob@example.com', password: 'Password123!' },
    })
    const bobCookie = sessionCookie(bobLogin)

    // Register remote open-terminal devices for Alice and Bob (no local models on either).
    const aliceDevRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: aliceCookie },
      payload: {
        name: 'Alice Laptop',
        kind: 'open-terminal',
        baseUrl: 'http://127.0.0.1:19991',
        token: 'dev-token-alice',
      },
    })
    expect([200, 201]).toContain(aliceDevRes.statusCode)
    const aliceDeviceId = (aliceDevRes.json() as { id: string }).id

    const bobDevRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: bobCookie },
      payload: {
        name: 'Bob Laptop',
        kind: 'open-terminal',
        baseUrl: 'http://127.0.0.1:19992',
        token: 'dev-token-bob',
      },
    })
    expect([200, 201]).toContain(bobDevRes.statusCode)
    const bobDeviceId = (bobDevRes.json() as { id: string }).id

    return {
      orgId: ownerBody.org.id,
      ownerId: ownerBody.user.id,
      ownerCookie,
      aliceId,
      aliceCookie,
      aliceDeviceId,
      bobId,
      bobCookie,
      bobDeviceId,
    }
  }

  it('enforces admin RBAC, seals upstream keys, and scopes public vs group models across devices', async () => {
    const app = buildApp(db)
    const ctx = await seedUsersAndDevices(app)

    // Non-admin cannot create shared models or workspace groups.
    const deniedModel = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/unsloth',
      headers: { cookie: ctx.aliceCookie },
      payload: {
        name: 'Unsloth',
        kind: 'unsloth',
        baseUrl: 'http://127.0.0.1:8888',
        models: ['qwen3-coder'],
        visibility: 'all',
      },
    })
    expect(deniedModel.statusCode).toBe(403)

    const deniedGroup = await app.inject({
      method: 'POST',
      url: '/api/org/groups',
      headers: { cookie: ctx.aliceCookie },
      payload: { displayName: 'Engineering' },
    })
    expect(deniedGroup.statusCode).toBe(403)

    // IMDS URL is rejected on save.
    const imdsRes = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/bad',
      headers: { cookie: ctx.ownerCookie },
      payload: {
        name: 'Bad',
        kind: 'custom',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
        models: ['x'],
        visibility: 'all',
      },
    })
    expect(imdsRes.statusCode).toBe(400)

    // Owner creates an Engineering workspace group with Alice only.
    const createGroupRes = await app.inject({
      method: 'POST',
      url: '/api/org/groups',
      headers: { cookie: ctx.ownerCookie },
      payload: { displayName: 'Engineering', memberUserIds: [ctx.aliceId] },
    })
    expect(createGroupRes.statusCode).toBe(201)
    const engGroup = (createGroupRes.json() as { group: { id: string; memberUserIds: string[] } })
      .group
    expect(engGroup.memberUserIds).toEqual([ctx.aliceId])

    // Save 1 public shared model (all members) and 1 group-scoped shared model (Engineering only).
    const pubRes = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/hub-unsloth',
      headers: { cookie: ctx.ownerCookie },
      payload: {
        name: 'Mac Mini Unsloth',
        kind: 'unsloth',
        baseUrl: 'http://127.0.0.1:8888',
        models: ['unsloth/qwen3-32b'],
        apiKey: 'super-secret-upstream-key',
        visibility: 'all',
        enabled: true,
      },
    })
    expect(pubRes.statusCode).toBe(200)
    const pubJson = pubRes.json() as { model: { hasApiKey: boolean; baseUrl: string } }
    expect(pubJson.model.hasApiKey).toBe(true)
    expect(JSON.stringify(pubJson)).not.toContain('super-secret-upstream-key')

    const grpRes = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/eng-coder',
      headers: { cookie: ctx.ownerCookie },
      payload: {
        name: 'Eng GPU vLLM',
        kind: 'vllm',
        baseUrl: 'http://127.0.0.1:8000',
        models: ['deepseek-coder-v3'],
        visibility: 'groups',
        allowedGroupIds: [engGroup.id],
        enabled: true,
      },
    })
    expect(grpRes.statusCode).toBe(200)

    // Non-admin list: Alice sees both (with baseUrl redacted), Bob sees only the public model.
    const aliceList = await app.inject({
      method: 'GET',
      url: '/api/shared-models',
      headers: { cookie: ctx.aliceCookie },
    })
    expect(aliceList.statusCode).toBe(200)
    const aliceModels = (aliceList.json() as { models: Array<{ slug: string; baseUrl: string }> })
      .models
    expect(aliceModels.map((m) => m.slug).sort()).toEqual(['eng-coder', 'hub-unsloth'])
    expect(aliceModels.every((m) => m.baseUrl === '')).toBe(true)

    const bobList = await app.inject({
      method: 'GET',
      url: '/api/shared-models',
      headers: { cookie: ctx.bobCookie },
    })
    expect(bobList.statusCode).toBe(200)
    const bobModels = (bobList.json() as { models: Array<{ slug: string }> }).models
    expect(bobModels.map((m) => m.slug)).toEqual(['hub-unsloth'])

    // Device providers endpoint on remote devices merges authorized shared models!
    const aliceProvidersRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${ctx.aliceDeviceId}/providers`,
      headers: { cookie: ctx.aliceCookie },
    })
    expect(aliceProvidersRes.statusCode).toBe(200)
    const aliceProviders = (
      aliceProvidersRes.json() as { providers: Array<{ id: string; models: Array<{ id: string }> }> }
    ).providers
    expect(aliceProviders.map((p) => p.id).sort()).toEqual([
      'shared-eng-coder',
      'shared-hub-unsloth',
    ])
    expect(
      aliceProviders.find((p) => p.id === 'shared-hub-unsloth')?.models.map((m) => m.id),
    ).toEqual(['shared-hub-unsloth/unsloth/qwen3-32b'])

    const bobProvidersRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${ctx.bobDeviceId}/providers`,
      headers: { cookie: ctx.bobCookie },
    })
    expect(bobProvidersRes.statusCode).toBe(200)
    const bobProviders = (bobProvidersRes.json() as { providers: Array<{ id: string }> }).providers
    expect(bobProviders.map((p) => p.id)).toEqual(['shared-hub-unsloth'])

    // Bob cannot run the group-scoped shared model in chat (403 before run starts).
    const bobConv = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: ctx.bobCookie },
      payload: {
        deviceId: ctx.bobDeviceId,
        harness: 'mock',
        model: 'shared-eng-coder/deepseek-coder-v3',
      },
    })
    expect([200, 201]).toContain(bobConv.statusCode)
    const bobConvId = (bobConv.json() as { id: string }).id
    const bobPrompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${bobConvId}/prompt`,
      headers: { cookie: ctx.bobCookie },
      payload: { text: 'hello', queueIfOffline: false },
    })
    expect(bobPrompt.statusCode).toBe(403)

    // Verify audit events never contain the raw upstream key.
    const auditRows = await db.all<{ metadata_json: string | null }>(
      'SELECT metadata_json FROM audit_events WHERE org_id = $1',
      [ctx.orgId],
    )
    expect(JSON.stringify(auditRows)).not.toContain('super-secret-upstream-key')

    // SCIM-managed group cannot be edited or deleted via manual group routes (409).
    const scimGroupId = newId()
    const now = nowIso()
    await db.run(
      `INSERT INTO scim_groups (id, org_id, display_name, external_id, mapped_role, created_at, updated_at)
       VALUES ($1, $2, 'Entra-Admins', 'ext-123', 'admin', $3, $4)`,
      [scimGroupId, ctx.orgId, now, now],
    )
    const editScimRes = await app.inject({
      method: 'PUT',
      url: `/api/org/groups/${scimGroupId}/members`,
      headers: { cookie: ctx.ownerCookie },
      payload: { memberUserIds: [ctx.bobId] },
    })
    expect(editScimRes.statusCode).toBe(409)
    const deleteScimRes = await app.inject({
      method: 'DELETE',
      url: `/api/org/groups/${scimGroupId}`,
      headers: { cookie: ctx.ownerCookie },
    })
    expect(deleteScimRes.statusCode).toBe(409)

    await app.close()
  })

  it('lists a shared model once when the computer also reports it from an earlier run', async () => {
    // The hub writes the shared entry into the computer's config for a run, so the agent lists it too.
    const terminal = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      const models = ['shared-hub-unsloth/qwen', 'shared-removed/old', 'ollama/llama3'].map((id) => ({ id }))
      res.end(JSON.stringify({ agents: [{ id: 'opencode', name: 'OpenCode', available: true, models }] }))
    })
    await new Promise<void>((resolve) => terminal.listen(0, '127.0.0.1', resolve))
    const { port } = terminal.address() as { port: number }
    const app = buildApp(db)
    const ctx = await seedUsersAndDevices(app)
    await db.run('UPDATE devices SET config_json = REPLACE(config_json, $1, $2)', ['19991', String(port)])
    await app.inject({
      method: 'PUT',
      url: '/api/shared-models/hub-unsloth',
      headers: { cookie: ctx.ownerCookie },
      payload: {
        name: 'Unsloth',
        kind: 'unsloth',
        baseUrl: 'http://127.0.0.1:8888',
        models: ['qwen'],
        visibility: 'all',
      },
    })
    const res = await app.inject({
      method: 'GET',
      url: `/api/devices/${ctx.aliceDeviceId}/providers`,
      headers: { cookie: ctx.aliceCookie },
    })
    const ids = (res.json() as { providers: Array<{ models: Array<{ id: string }> }> }).providers
      .flatMap((p) => p.models)
      .map((m) => m.id)
    expect(ids.sort()).toEqual(['ollama/llama3', 'shared-hub-unsloth/qwen'])
    await app.close()
    terminal.close()
  })

  it('proxies OpenAI requests with sealed upstream keys, strips enable_tools, and revokes live on group removal', async () => {
    const registry = createSharedModelProxyRegistry()
    const seenUpstream: Array<{
      url: string
      method: string
      auth: string | null
      body: Record<string, unknown> | null
    }> = []

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const headers = new Headers(init?.headers)
      const bodyText =
        init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : typeof init?.body === 'string'
            ? init.body
            : null
      seenUpstream.push({
        url,
        method: init?.method ?? 'GET',
        auth: headers.get('authorization'),
        body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null,
      })
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'qwen3-coder', object: 'model' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"hello from hub proxy"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }

    const app = buildApp(db, {
      sharedModelProxy: registry,
      sharedModelFetchFn: fakeFetch,
      mcpDnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    })
    const ctx = await seedUsersAndDevices(app)

    const groupRes = await app.inject({
      method: 'POST',
      url: '/api/org/groups',
      headers: { cookie: ctx.ownerCookie },
      payload: { displayName: 'ML Team', memberUserIds: [ctx.aliceId] },
    })
    const groupId = (groupRes.json() as { group: { id: string } }).group.id

    await app.inject({
      method: 'PUT',
      url: '/api/shared-models/ml-box',
      headers: { cookie: ctx.ownerCookie },
      payload: {
        name: 'ML Box',
        kind: 'unsloth',
        baseUrl: 'http://127.0.0.1:8888',
        models: ['qwen3-coder'],
        apiKey: 'upstream-bearer-secret-42',
        visibility: 'groups',
        allowedGroupIds: [groupId],
        enabled: true,
      },
    })

    // Issue a run-scoped grant for Alice.
    const grant = registry.issueGrant({
      orgId: ctx.orgId,
      userId: ctx.aliceId,
      conversationId: 'conv_1',
      runId: 'run_1',
      slug: 'ml-box',
      modelId: 'qwen3-coder',
    })

    // Missing or wrong bearer -> 401.
    const noAuth = await app.inject({
      method: 'GET',
      url: '/api/shared-models/ml-box/v1/models',
    })
    expect(noAuth.statusCode).toBe(401)

    // Valid grant -> proxies /v1/models with sealed upstream key (never the grant token).
    const modelsRes = await app.inject({
      method: 'GET',
      url: '/api/shared-models/ml-box/v1/models',
      headers: { authorization: `Bearer ${grant.token}` },
    })
    expect(modelsRes.statusCode).toBe(200)
    expect(seenUpstream[0]?.auth).toBe('Bearer upstream-bearer-secret-42')
    expect(seenUpstream[0]?.auth).not.toContain(grant.token)

    // Unlisted model -> refused with 403.
    const badModel = await app.inject({
      method: 'POST',
      url: '/api/shared-models/ml-box/v1/chat/completions',
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { model: 'unlisted-model', messages: [{ role: 'user', content: 'hi' }] },
    })
    expect(badModel.statusCode).toBe(403)

    // Listed model -> proxies SSE stream and strips enable_tools.
    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/shared-models/ml-box/v1/chat/completions',
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        model: 'qwen3-coder',
        stream: true,
        enable_tools: true,
        messages: [{ role: 'user', content: 'hi' }],
      },
    })
    expect(chatRes.statusCode).toBe(200)
    expect(chatRes.headers['content-type']).toContain('text/event-stream')
    expect(chatRes.body).toContain('hello from hub proxy')
    const chatPost = seenUpstream.find((entry) => entry.method === 'POST')
    expect(chatPost).toBeDefined()
    expect(chatPost?.body?.enable_tools).toBeUndefined()

    // Removing Alice from ML Team immediately revokes her active grant!
    const removeFromGroup = await app.inject({
      method: 'PUT',
      url: `/api/org/groups/${groupId}/members`,
      headers: { cookie: ctx.ownerCookie },
      payload: { memberUserIds: [] },
    })
    expect(removeFromGroup.statusCode).toBe(200)

    const afterRemoval = await app.inject({
      method: 'POST',
      url: '/api/shared-models/ml-box/v1/chat/completions',
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { model: 'qwen3-coder', messages: [{ role: 'user', content: 'still works?' }] },
    })
    expect(afterRemoval.statusCode).toBe(401)

    await app.close()
  })

  it('attaches hub proxy config to local opencode runs without leaking upstream API key and probes live /v1/models', async () => {
    // Spin up a real ephemeral loopback server to test both live discovery & live pinned streaming.
    let seenAuthHeader: string | undefined
    const upstream = http.createServer((req, res) => {
      seenAuthHeader = req.headers.authorization
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'unsloth-live-model', object: 'model', context_length: 549_120 }],
          }),
        )
        return
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"id":"1","choices":[{"delta":{"content":"live streamed"}}]}\n\n')
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()))
    const addr = upstream.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    try {
      const registry = createSharedModelProxyRegistry()
      const app = buildApp(db, { sharedModelProxy: registry })
      const ctx = await seedUsersAndDevices(app)

      await app.inject({
        method: 'PUT',
        url: '/api/shared-models/live-unsloth',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Live Unsloth',
          kind: 'custom',
          baseUrl: `http://127.0.0.1:${port}`,
          models: [],
          apiKey: 'live-secret-token',
          visibility: 'all',
          enabled: true,
        },
      })

      // Discover models live and verify persistence into models_json.
      const discoverRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/live-unsloth/discover',
        headers: { cookie: ctx.ownerCookie },
        payload: { save: true },
      })
      expect(discoverRes.statusCode).toBe(200)
      expect((discoverRes.json() as { models: string[] }).models).toEqual(['unsloth-live-model'])
      expect(seenAuthHeader).toBe('Bearer live-secret-token')

      // attachSharedModelForRun injects proxy URL + short-lived grant into OPENCODE_CONFIG_CONTENT, never the upstream key.
      const attached = await attachSharedModelForRun(db, {
        orgId: ctx.orgId,
        userId: ctx.aliceId,
        conversationId: 'conv_live',
        runId: 'run_live',
        harness: 'opencode',
        effectiveModel: 'shared-live-unsloth/unsloth-live-model',
        harnessOptions: { extraEnv: {} },
        registry,
        hubOrigin: 'https://hub.example.ts.net',
      })
      expect(attached).not.toBeNull()
      const cfgRaw = attached!.harnessOptions.extraEnv?.OPENCODE_CONFIG_CONTENT ?? ''
      expect(cfgRaw).not.toContain('live-secret-token')
      const cfg = JSON.parse(cfgRaw) as {
        providers: Record<string, { settings: { baseURL: string; apiKey: string }; models: unknown }>
      }
      const entry = cfg.providers['shared-live-unsloth']
      expect(entry?.models).toEqual({ 'unsloth-live-model': { limit: { context: 549_120 } } })
      expect(attached!.harnessOptions.contextSizes).toEqual({
        'shared-live-unsloth/unsloth-live-model': 549_120,
      })
      expect(entry?.settings.baseURL).toBe(
        'https://hub.example.ts.net/api/shared-models/live-unsloth/v1',
      )
      expect(entry?.settings.apiKey).toBeTruthy()

      // Live pinned streaming through real HTTP proxy (no fetchFn mock!)
      const streamRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/live-unsloth/v1/chat/completions',
        headers: { authorization: `Bearer ${entry!.settings.apiKey}` },
        payload: { model: 'unsloth-live-model', stream: true, messages: [] },
      })
      expect(streamRes.statusCode).toBe(200)
      expect(streamRes.body).toContain('live streamed')
      expect(seenAuthHeader).toBe('Bearer live-secret-token')

      // Revoking ends access immediately.
      attached!.revoke()
      const revokedRes = await app.inject({
        method: 'GET',
        url: '/api/shared-models/live-unsloth/v1/models',
        headers: { authorization: `Bearer ${entry!.settings.apiKey}` },
      })
      expect(revokedRes.statusCode).toBe(401)

      await app.close()
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  })
})
