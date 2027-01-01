import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createDb, migrate, type Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  classifySharedModelUpstreamError,
  createSharedModelFailureTracker,
  createSharedModelProxyRegistry,
  unslothModelEntryMatches,
} from '../src/shared-models.js'

const TEST_SECRET_KEY = randomBytes(32).toString('hex')

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : []
  const pair = list.find((c) => c.startsWith('wb_session='))
  if (!pair) throw new Error('missing wb_session cookie')
  return pair.split(';')[0] ?? ''
}

async function startServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    server,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function getClosedLoopbackPort(): Promise<number> {
  const srv = await startServer((_req, res) => {
    res.writeHead(200)
    res.end()
  })
  const port = srv.port
  await srv.close()
  return port
}

describe('shared model proxy: Unsloth ejected-model guard & retry-storm protection', () => {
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

  async function seedOwnerAndModel(
    app: ReturnType<typeof buildApp>,
    opts: { slug: string; name: string; kind: 'unsloth' | 'custom'; baseUrl: string; models: string[] },
  ) {
    const ownerRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'owner@example.com',
        password: 'Password123!',
        name: 'Alice Owner',
        orgName: 'Acme Workspace',
      },
    })
    expect(ownerRes.statusCode).toBe(200)
    const ownerCookie = sessionCookie(ownerRes)
    const { user, org } = ownerRes.json() as { user: { id: string }; org: { id: string } }

    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/shared-models/${opts.slug}`,
      headers: { cookie: ownerCookie },
      payload: {
        name: opts.name,
        kind: opts.kind,
        baseUrl: opts.baseUrl,
        models: opts.models,
        apiKey: 'studio-secret-token',
        visibility: 'all',
        enabled: true,
      },
    })
    expect(putRes.statusCode).toBe(200)
    return { orgId: org.id, userId: user.id, ownerCookie }
  }

  it('blocks POST /chat/completions and /responses when Unsloth model is ejected without triggering auto-load', async () => {
    let postCount = 0
    const seenAuth: Array<string | undefined> = []
    const upstream = await startServer((req, res) => {
      seenAuth.push(req.headers.authorization)
      if (req.method === 'GET' && req.url === '/api/inference/loaded-models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [] }))
        return
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'unsloth/qwen3-32b',
                object: 'model',
                loaded: false,
                status: { value: 'unloaded' },
              },
            ],
          }),
        )
        return
      }
      if (req.method === 'POST') {
        postCount += 1
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [] }))
    })

    try {
      const registry = createSharedModelProxyRegistry()
      const app = buildApp(db, { sharedModelProxy: registry })
      const ctx = await seedOwnerAndModel(app, {
        slug: 'studio-ejected',
        name: 'Mac Studio Unsloth',
        kind: 'unsloth',
        baseUrl: `http://127.0.0.1:${upstream.port}`,
        models: ['unsloth/qwen3-32b'],
      })
      const grant = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_eject',
        runId: 'run_eject',
        slug: 'studio-ejected',
        modelId: 'unsloth/qwen3-32b',
      })

      const chatRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/studio-ejected/v1/chat/completions',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'unsloth/qwen3-32b', messages: [{ role: 'user', content: 'hi' }] },
      })
      expect(chatRes.statusCode).toBe(400)
      const chatBody = chatRes.json() as { error: { message: string; type: string; code: string } }
      expect(chatBody.error.type).toBe('invalid_request_error')
      expect(chatBody.error.code).toBe('model_not_loaded')
      expect(chatBody.error.message).toMatch(/No model is currently loaded in Unsloth Studio/i)

      const respRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/studio-ejected/v1/responses',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'unsloth/qwen3-32b', input: 'hi' },
      })
      expect(respRes.statusCode).toBe(400)
      expect((respRes.json() as { error: { code: string } }).error.code).toBe('model_not_loaded')

      // Crucial: zero POST requests ever reached Unsloth Studio, so llama-server cannot respawn!
      expect(postCount).toBe(0)
      expect(seenAuth.every((a) => a === 'Bearer studio-secret-token')).toBe(true)

      await app.close()
    } finally {
      await upstream.close()
    }
  })

  it('blocks unloaded local model when a different model is loaded, yet allows loaded models and connected cloud models', async () => {
    const seenPaths: string[] = []
    const upstream = await startServer((req, res) => {
      seenPaths.push(`${req.method} ${req.url}`)
      if (req.method === 'GET' && req.url === '/api/inference/loaded-models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'unsloth/gemma-3-27b', quant: 'Q4_K_M', loaded: true }],
          }),
        )
        return
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'unsloth/gemma-3-27b', loaded: true, status: { value: 'loaded' } },
              { id: 'unsloth/qwen3-32b', loaded: false, status: { value: 'unloaded' } },
              // Connected cloud model forwarded through Studio has no `loaded` flag
              { id: 'openai/gpt-4o', object: 'model' },
            ],
          }),
        )
        return
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
        return
      }
      res.writeHead(404)
      res.end()
    })

    try {
      const registry = createSharedModelProxyRegistry()
      const app = buildApp(db, { sharedModelProxy: registry })
      const ctx = await seedOwnerAndModel(app, {
        slug: 'studio-multi',
        name: 'Mac Studio Unsloth',
        kind: 'unsloth',
        baseUrl: `http://127.0.0.1:${upstream.port}`,
        models: ['unsloth/gemma-3-27b', 'unsloth/gemma-3-27b:Q4_K_M', 'unsloth/qwen3-32b', 'openai/gpt-4o'],
      })
      const grant = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_multi',
        runId: 'run_multi',
        slug: 'studio-multi',
        modelId: 'unsloth/gemma-3-27b',
      })

      // 1) Loaded local model succeeds on fast path without hitting /v1/models
      const loadedRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/studio-multi/v1/chat/completions',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'unsloth/gemma-3-27b:Q4_K_M', stream: true, messages: [] },
      })
      expect(loadedRes.statusCode).toBe(200)
      expect(seenPaths).toEqual([
        'GET /api/inference/loaded-models',
        'POST /v1/chat/completions',
      ])

      // 2) Unloaded local model is refused (400) without sending POST
      seenPaths.length = 0
      const unloadedRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/studio-multi/v1/chat/completions',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'unsloth/qwen3-32b', messages: [] },
      })
      expect(unloadedRes.statusCode).toBe(400)
      expect((unloadedRes.json() as { error: { code: string } }).error.code).toBe('model_not_loaded')
      expect(seenPaths).not.toContain('POST /v1/chat/completions')

      // 3) Forwarded connected model (no `loaded` flag) still succeeds
      const cloudRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/studio-multi/v1/chat/completions',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'openai/gpt-4o', stream: true, messages: [] },
      })
      expect(cloudRes.statusCode).toBe(200)

      await app.close()
    } finally {
      await upstream.close()
    }
  })

  it('falls back to GET /v1/models when /api/inference/loaded-models returns 404', async () => {
    let modelsPayload: unknown = { object: 'list', data: [] }
    let postHits = 0
    const upstream = await startServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/inference/loaded-models') {
        res.writeHead(404)
        res.end('not found')
        return
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(modelsPayload))
        return
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        postHits += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'ok' }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    try {
      const registry = createSharedModelProxyRegistry()
      const app = buildApp(db, { sharedModelProxy: registry })
      const ctx = await seedOwnerAndModel(app, {
        slug: 'studio-legacy',
        name: 'Legacy Unsloth',
        kind: 'unsloth',
        baseUrl: `http://127.0.0.1:${upstream.port}`,
        models: ['qwen3-coder'],
      })
      const grant = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_leg',
        runId: 'run_leg',
        slug: 'studio-legacy',
        modelId: 'qwen3-coder',
      })

      // Empty data: [] -> refused with 400
      const emptyRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/studio-legacy/v1/chat/completions',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'qwen3-coder', messages: [] },
      })
      expect(emptyRes.statusCode).toBe(400)
      expect(postHits).toBe(0)

      // Model loaded -> allowed
      modelsPayload = {
        object: 'list',
        data: [{ id: 'qwen3-coder', loaded: true, status: { value: 'loaded' } }],
      }
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/studio-legacy/v1/chat/completions',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'qwen3-coder', messages: [] },
      })
      expect(okRes.statusCode).toBe(200)
      expect(postHits).toBe(1)

      await app.close()
    } finally {
      await upstream.close()
    }
  })

  it('returns non-retryable 400 immediately on ECONNREFUSED to stop 10x 502 retry storms', async () => {
    const deadPort = await getClosedLoopbackPort()
    const registry = createSharedModelProxyRegistry()
    const app = buildApp(db, { sharedModelProxy: registry })

    const ownerRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'owner@example.com',
        password: 'Password123!',
        name: 'Alice Owner',
        orgName: 'Acme Workspace',
      },
    })
    const ownerCookie = sessionCookie(ownerRes)
    const { user, org } = ownerRes.json() as { user: { id: string }; org: { id: string } }

    for (const ep of [
      { slug: 'dead-unsloth', name: 'Studio Dead', kind: 'unsloth' as const },
      { slug: 'dead-custom', name: 'Local Box', kind: 'custom' as const },
    ]) {
      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/shared-models/${ep.slug}`,
        headers: { cookie: ownerCookie },
        payload: {
          name: ep.name,
          kind: ep.kind,
          baseUrl: `http://127.0.0.1:${deadPort}`,
          models: ['qwen3'],
          visibility: 'all',
          enabled: true,
        },
      })
      expect(putRes.statusCode).toBe(200)

      const grant = registry.issueGrant({
        orgId: org.id,
        userId: user.id,
        conversationId: `conv_${ep.slug}`,
        runId: `run_${ep.slug}`,
        slug: ep.slug,
        modelId: 'qwen3',
      })

      const res = await app.inject({
        method: 'POST',
        url: `/api/shared-models/${ep.slug}/v1/chat/completions`,
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'qwen3', messages: [{ role: 'user', content: 'ping' }] },
      })
      expect(res.statusCode).toBe(400)
      const body = res.json() as { error: { message: string; type: string; code: string } }
      expect(body.error.type).toBe('invalid_request_error')
      expect(body.error.code).toBe('model_unavailable')
      expect(body.error.message).toBe(
        `Shared model server "${ep.name}" is unreachable or stopped. Start it or load a model, then try again.`,
      )
    }

    await app.close()
  })

  it('circuit-breaks consecutive upstream 502/503 responses after 1 retry and resets on 200', async () => {
    let upstreamStatus = 503
    const upstream = await startServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        res.writeHead(upstreamStatus, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify(
            upstreamStatus === 200
              ? { id: 'recovered', choices: [] }
              : { error: { message: 'backend unavailable' } },
          ),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    try {
      const registry = createSharedModelProxyRegistry()
      const app = buildApp(db, { sharedModelProxy: registry })
      const ctx = await seedOwnerAndModel(app, {
        slug: 'flaky-box',
        name: 'GPU Node',
        kind: 'custom',
        baseUrl: `http://127.0.0.1:${upstream.port}`,
        models: ['qwen3'],
      })
      const grant1 = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_flaky',
        runId: 'run_1',
        slug: 'flaky-box',
        modelId: 'qwen3',
      })
      const grant2 = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_flaky',
        runId: 'run_2',
        slug: 'flaky-box',
        modelId: 'qwen3',
      })

      // Attempt 1 on run_1: 1 transient retry allowed (forwards 503)
      const first = await app.inject({
        method: 'POST',
        url: '/api/shared-models/flaky-box/v1/chat/completions',
        headers: { authorization: `Bearer ${grant1.token}` },
        payload: { model: 'qwen3', messages: [] },
      })
      expect(first.statusCode).toBe(503)

      // Attempt 2 on run_1: consecutive 503 trips breaker -> non-retryable 400!
      const second = await app.inject({
        method: 'POST',
        url: '/api/shared-models/flaky-box/v1/chat/completions',
        headers: { authorization: `Bearer ${grant1.token}` },
        payload: { model: 'qwen3', messages: [] },
      })
      expect(second.statusCode).toBe(400)
      const secondBody = second.json() as { error: { type: string; code: string; message: string } }
      expect(secondBody.error.type).toBe('invalid_request_error')
      expect(secondBody.error.code).toBe('model_unavailable')
      expect(secondBody.error.message).toContain('GPU Node')

      // Separate run_2 still gets its fresh 1st attempt cleanly
      const otherRunFirst = await app.inject({
        method: 'POST',
        url: '/api/shared-models/flaky-box/v1/chat/completions',
        headers: { authorization: `Bearer ${grant2.token}` },
        payload: { model: 'qwen3', messages: [] },
      })
      expect(otherRunFirst.statusCode).toBe(503)

      // Recovery on run_1 resets consecutive failure counter
      upstreamStatus = 200
      const recovered = await app.inject({
        method: 'POST',
        url: '/api/shared-models/flaky-box/v1/chat/completions',
        headers: { authorization: `Bearer ${grant1.token}` },
        payload: { model: 'qwen3', messages: [] },
      })
      expect(recovered.statusCode).toBe(200)

      // Next single 502 gets 1 retry again before tripping
      upstreamStatus = 502
      const afterReset1 = await app.inject({
        method: 'POST',
        url: '/api/shared-models/flaky-box/v1/chat/completions',
        headers: { authorization: `Bearer ${grant1.token}` },
        payload: { model: 'qwen3', messages: [] },
      })
      expect(afterReset1.statusCode).toBe(502)

      const afterReset2 = await app.inject({
        method: 'POST',
        url: '/api/shared-models/flaky-box/v1/chat/completions',
        headers: { authorization: `Bearer ${grant1.token}` },
        payload: { model: 'qwen3', messages: [] },
      })
      expect(afterReset2.statusCode).toBe(400)
      expect((afterReset2.json() as { error: { code: string } }).error.code).toBe('model_unavailable')

      await app.close()
    } finally {
      await upstream.close()
    }
  })

  it('refuses upstream 3xx redirects with 502 during both Unsloth preflight and chat proxy', async () => {
    const upstream = await startServer((_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
    })
    try {
      const registry = createSharedModelProxyRegistry()
      const app = buildApp(db, { sharedModelProxy: registry })
      const ctx = await seedOwnerAndModel(app, {
        slug: 'redirect-studio',
        name: 'Redirecting Studio',
        kind: 'unsloth',
        baseUrl: `http://127.0.0.1:${upstream.port}`,
        models: ['qwen3'],
      })
      const grant = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_redir',
        runId: 'run_redir',
        slug: 'redirect-studio',
        modelId: 'qwen3',
      })

      const res = await app.inject({
        method: 'POST',
        url: '/api/shared-models/redirect-studio/v1/chat/completions',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'qwen3', messages: [] },
      })
      expect(res.statusCode).toBe(502)
      expect((res.json() as { error: { message: string } }).error.message).toMatch(/redirect/i)

      await app.close()
    } finally {
      await upstream.close()
    }
  })

  it('bounds failure tracker by TTL and maxEntries and classifies nested error causes accurately', () => {
    let clock = 1_000
    const tracker = createSharedModelFailureTracker({
      windowMs: 10_000,
      maxEntries: 2,
      now: () => clock,
    })
    expect(tracker.recordFailure('r1', 'o1', 's1')).toBe(1)
    expect(tracker.recordFailure('r1', 'o1', 's1')).toBe(2)
    // TTL expiration resets the consecutive count
    clock += 11_000
    expect(tracker.recordFailure('r1', 'o1', 's1')).toBe(1)
    // Bounded eviction caps entries
    expect(tracker.recordFailure('r2', 'o1', 's1')).toBe(1)
    expect(tracker.recordFailure('r3', 'o1', 's2')).toBe(1)
    // clearEndpoint drops s1 entries while keeping s2
    tracker.clearEndpoint('o1', 's1')
    expect(tracker.recordFailure('r2', 'o1', 's1')).toBe(1)
    expect(tracker.recordFailure('r3', 'o1', 's2')).toBe(2)

    // Quant pin & Ollama tag matching
    expect(unslothModelEntryMatches({ id: 'unsloth/gemma-3', quant: 'Q4_K_M' }, 'unsloth/gemma-3:Q4_K_M')).toBe(true)
    expect(unslothModelEntryMatches({ id: 'unsloth/gemma-3', quant: 'Q4_K_M' }, 'unsloth/gemma-3:Q8_0')).toBe(false)
    expect(unslothModelEntryMatches({ id: 'ollama/qwen3:32b' }, 'ollama/qwen3:8b')).toBe(false)

    // Error classification (including nested undici cause)
    const nestedRefused = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8888'), { code: 'ECONNREFUSED' }),
    })
    expect(classifySharedModelUpstreamError(nestedRefused)).toBe('immediate_unreachable')
    expect(
      classifySharedModelUpstreamError(Object.assign(new Error('connect timed out'), { code: 'MOREHELM_CONNECT_TIMEOUT' })),
    ).toBe('immediate_unreachable')
    expect(
      classifySharedModelUpstreamError(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })),
    ).toBe('retryable_transport')
    expect(classifySharedModelUpstreamError(new Error('unexpected JSON'))).toBe('other')
  })

  it('breaks the connection when a direct model server dies mid-reply', async () => {
    const upstream = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: half\n\n')
      setTimeout(() => res.destroy(), 50)
    })
    const registry = createSharedModelProxyRegistry()
    const app = buildApp(db, { sharedModelProxy: registry })
    try {
      const { orgId, userId } = await seedOwnerAndModel(app, {
        slug: 'crashy',
        name: 'Crashy',
        kind: 'custom',
        baseUrl: `http://127.0.0.1:${upstream.port}`,
        models: ['m1'],
      })
      const grant = registry.issueGrant({
        orgId,
        userId,
        conversationId: 'conv_crash',
        runId: 'run_crash',
        slug: 'crashy',
        modelId: 'm1',
      })
      const origin = await app.listen({ host: '127.0.0.1', port: 0 })
      const res = await fetch(`${origin}/api/shared-models/crashy/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [] }),
      })
      expect(res.status).toBe(200)
      await expect(res.text()).rejects.toThrow()
    } finally {
      await app.close()
      await upstream.close()
    }
  })
})
