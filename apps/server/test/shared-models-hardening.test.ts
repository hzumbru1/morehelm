import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createDb, migrate, type Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createSharedModelProxyRegistry } from '../src/shared-models.js'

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

describe('shared model proxy hardening (#17 disconnect abort, #18 4 MiB limit, #19 key hygiene)', () => {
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

  async function seedOwner(app: ReturnType<typeof buildApp>) {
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
    return { orgId: org.id, userId: user.id, ownerCookie }
  }

  it('#17 aborts upstream LLM streaming immediately when the downstream client disconnects', async () => {
    let resolveUpstreamClosed!: () => void
    const upstreamClosed = new Promise<void>((resolve) => {
      resolveUpstreamClosed = resolve
    })
    let upstreamChunkTimer: ReturnType<typeof setInterval> | undefined

    const upstream = await startServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        req.resume()
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"chunk-1"}}]}\n\n')
        upstreamChunkTimer = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.write('data: {"choices":[{"delta":{"content":"tick"}}]}\n\n')
          }
        }, 50)
        res.on('close', () => {
          clearInterval(upstreamChunkTimer)
          resolveUpstreamClosed()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    const registry = createSharedModelProxyRegistry()
    const app = buildApp(db, { sharedModelProxy: registry })

    try {
      const ctx = await seedOwner(app)
      const putRes = await app.inject({
        method: 'PUT',
        url: '/api/shared-models/stream-box',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Stream Box',
          kind: 'custom',
          baseUrl: `http://127.0.0.1:${upstream.port}`,
          models: ['qwen3'],
          visibility: 'all',
          enabled: true,
        },
      })
      expect(putRes.statusCode).toBe(200)

      const grant = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_abort',
        runId: 'run_abort',
        slug: 'stream-box',
        modelId: 'qwen3',
      })

      await app.listen({ host: '127.0.0.1', port: 0 })
      const addr = app.server.address()
      const hubPort = typeof addr === 'object' && addr ? addr.port : 0

      // Connect a real HTTP client, read the first SSE chunk, then drop the TCP socket mid-stream.
      await new Promise<void>((resolve, reject) => {
        const body = JSON.stringify({
          model: 'qwen3',
          stream: true,
          messages: [{ role: 'user', content: 'write a novel' }],
        })
        const clientReq = http.request(
          {
            host: '127.0.0.1',
            port: hubPort,
            method: 'POST',
            path: '/api/shared-models/stream-box/v1/chat/completions',
            headers: {
              authorization: `Bearer ${grant.token}`,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            },
          },
          (clientRes) => {
            expect(clientRes.statusCode).toBe(200)
            clientRes.once('data', () => {
              // Simulate client cancelling / dropping connection mid-stream.
              clientReq.destroy()
              clientRes.destroy()
              resolve()
            })
          },
        )
        clientReq.on('error', (err) => {
          // Expected when destroying our own socket.
          if ((err as { code?: string }).code !== 'ECONNRESET') reject(err)
        })
        clientReq.end(body)
      })

      // Upstream server socket MUST close promptly (< 1.5s) instead of waiting for the 10-minute stream timeout!
      const closedQuickly = await Promise.race([
        upstreamClosed.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
      ])
      expect(closedQuickly).toBe(true)
    } finally {
      clearInterval(upstreamChunkTimer)
      upstream.server.closeAllConnections()
      await app.close()
      await upstream.close()
    }
  })

  it('#17 also aborts upstream request when the client disconnects before the first response byte (prefill)', async () => {
    let resolveUpstreamClosed!: () => void
    const upstreamClosed = new Promise<void>((resolve) => {
      resolveUpstreamClosed = resolve
    })
    let resolveUpstreamArrived!: () => void
    const upstreamArrived = new Promise<void>((resolve) => {
      resolveUpstreamArrived = resolve
    })

    const upstream = await startServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        req.resume()
        resolveUpstreamArrived()
        // Hold response open without sending headers to simulate slow LLM prefill.
        res.on('close', () => resolveUpstreamClosed())
        return
      }
      res.writeHead(404)
      res.end()
    })

    const registry = createSharedModelProxyRegistry()
    const app = buildApp(db, { sharedModelProxy: registry })

    try {
      const ctx = await seedOwner(app)
      await app.inject({
        method: 'PUT',
        url: '/api/shared-models/prefill-box',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Prefill Box',
          kind: 'custom',
          baseUrl: `http://127.0.0.1:${upstream.port}`,
          models: ['qwen3'],
          visibility: 'all',
          enabled: true,
        },
      })
      const grant = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_prefill',
        runId: 'run_prefill',
        slug: 'prefill-box',
        modelId: 'qwen3',
      })

      await app.listen({ host: '127.0.0.1', port: 0 })
      const addr = app.server.address()
      const hubPort = typeof addr === 'object' && addr ? addr.port : 0

      const body = JSON.stringify({ model: 'qwen3', stream: true, messages: [] })
      const clientReq = http.request({
        host: '127.0.0.1',
        port: hubPort,
        method: 'POST',
        path: '/api/shared-models/prefill-box/v1/chat/completions',
        headers: {
          authorization: `Bearer ${grant.token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      })
      clientReq.on('error', () => {})
      clientReq.end(body)

      await upstreamArrived
      clientReq.destroy()

      const closedQuickly = await Promise.race([
        upstreamClosed.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
      ])
      expect(closedQuickly).toBe(true)
    } finally {
      upstream.server.closeAllConnections()
      await app.close()
      await upstream.close()
    }
  })

  it('#18 accepts 1.5 MiB proxy POST bodies up to 4 MiB and still rejects payloads over 4 MiB with 413', async () => {
    const receivedBytes: number[] = []
    const upstream = await startServer((req, res) => {
      let bytes = 0
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length
      })
      req.on('end', () => {
        receivedBytes.push(bytes)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, bytes }))
      })
    })

    const registry = createSharedModelProxyRegistry()
    const app = buildApp(db, { sharedModelProxy: registry })

    try {
      const ctx = await seedOwner(app)
      const putRes = await app.inject({
        method: 'PUT',
        url: '/api/shared-models/big-ctx',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Big Context Box',
          kind: 'custom',
          baseUrl: `http://127.0.0.1:${upstream.port}`,
          models: ['qwen3'],
          visibility: 'all',
          enabled: true,
        },
      })
      expect(putRes.statusCode).toBe(200)

      const grant = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_big',
        runId: 'run_big',
        slug: 'big-ctx',
        modelId: 'qwen3',
      })

      // 1.5 MiB payload (exceeds Fastify's default 1 MiB bodyLimit, within 4 MiB MAX_PROXY_REQUEST_BYTES)
      const mediumText = 'a'.repeat(1_500_000)

      const chatRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/big-ctx/v1/chat/completions',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'qwen3', messages: [{ role: 'user', content: mediumText }] },
      })
      expect(chatRes.statusCode).toBe(200)
      expect(receivedBytes[0]).toBeGreaterThan(1_500_000)

      const responsesRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/big-ctx/v1/responses',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'qwen3', input: mediumText },
      })
      expect(responsesRes.statusCode).toBe(200)
      expect(receivedBytes[1]).toBeGreaterThan(1_500_000)

      // > 4 MiB payload must still be rejected with 413 on both endpoints
      const oversizedText = 'b'.repeat(4 * 1024 * 1024 + 64 * 1024)
      const chatTooBig = await app.inject({
        method: 'POST',
        url: '/api/shared-models/big-ctx/v1/chat/completions',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'qwen3', messages: [{ role: 'user', content: oversizedText }] },
      })
      expect(chatTooBig.statusCode).toBe(413)

      const responsesTooBig = await app.inject({
        method: 'POST',
        url: '/api/shared-models/big-ctx/v1/responses',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { model: 'qwen3', input: oversizedText },
      })
      expect(responsesTooBig.statusCode).toBe(413)
    } finally {
      await app.close()
      await upstream.close()
    }
  })

  it('#19 clears stored write-only API key when baseUrl or kind changes unless resupplied, while preserving it on metadata edits', async () => {
    const authByHost: Record<string, Array<string | undefined>> = { hostA: [], hostB: [] }
    const hostA = await startServer((req, res) => {
      authByHost.hostA!.push(req.headers.authorization)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen3', object: 'model' }] }))
    })
    const hostB = await startServer((req, res) => {
      authByHost.hostB!.push(req.headers.authorization)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen3', object: 'model' }] }))
    })

    const registry = createSharedModelProxyRegistry()
    const app = buildApp(db, { sharedModelProxy: registry })

    try {
      const ctx = await seedOwner(app)

      // 1) Create shared model pointing at hostA with a secret API key
      const createRes = await app.inject({
        method: 'PUT',
        url: '/api/shared-models/key-hygiene',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Host A Box',
          kind: 'custom',
          baseUrl: `http://127.0.0.1:${hostA.port}`,
          models: ['qwen3'],
          apiKey: 'secret-host-a-key',
          visibility: 'all',
          enabled: true,
        },
      })
      expect(createRes.statusCode).toBe(200)
      expect((createRes.json() as { model: { hasApiKey: boolean } }).model.hasApiKey).toBe(true)

      // 2) Metadata-only edit (same baseUrl & kind, apiKey omitted) MUST keep the stored key
      const metaEditRes = await app.inject({
        method: 'PUT',
        url: '/api/shared-models/key-hygiene',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Host A Renamed',
          kind: 'custom',
          baseUrl: `http://127.0.0.1:${hostA.port}`,
          models: ['qwen3', 'qwen3-mini'],
          visibility: 'all',
          enabled: true,
        },
      })
      expect(metaEditRes.statusCode).toBe(200)
      expect((metaEditRes.json() as { model: { hasApiKey: boolean } }).model.hasApiKey).toBe(true)

      const grantA = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_a',
        runId: 'run_a',
        slug: 'key-hygiene',
        modelId: 'qwen3',
      })
      const proxyA = await app.inject({
        method: 'GET',
        url: '/api/shared-models/key-hygiene/v1/models',
        headers: { authorization: `Bearer ${grantA.token}` },
      })
      expect(proxyA.statusCode).toBe(200)
      expect(authByHost.hostA).toEqual(['Bearer secret-host-a-key'])

      // 3) Changing baseUrl to hostB WITHOUT resupplying apiKey MUST clear the stored key so hostB NEVER receives hostA's secret!
      const moveHostRes = await app.inject({
        method: 'PUT',
        url: '/api/shared-models/key-hygiene',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Host B Box',
          kind: 'custom',
          baseUrl: `http://127.0.0.1:${hostB.port}`,
          models: ['qwen3'],
          visibility: 'all',
          enabled: true,
        },
      })
      expect(moveHostRes.statusCode).toBe(200)
      expect((moveHostRes.json() as { model: { hasApiKey: boolean } }).model.hasApiKey).toBe(false)

      const grantB = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.userId,
        conversationId: 'conv_b',
        runId: 'run_b',
        slug: 'key-hygiene',
        modelId: 'qwen3',
      })
      const proxyB = await app.inject({
        method: 'GET',
        url: '/api/shared-models/key-hygiene/v1/models',
        headers: { authorization: `Bearer ${grantB.token}` },
      })
      expect(proxyB.statusCode).toBe(200)
      expect(authByHost.hostB).toEqual([undefined])

      // 4) Resupplying a new apiKey on the same PUT sets the new key cleanly
      const setNewKeyRes = await app.inject({
        method: 'PUT',
        url: '/api/shared-models/key-hygiene',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Host B Keyed',
          kind: 'vllm',
          baseUrl: `http://127.0.0.1:${hostB.port}`,
          models: ['qwen3'],
          apiKey: 'secret-host-b-key',
          visibility: 'all',
          enabled: true,
        },
      })
      expect(setNewKeyRes.statusCode).toBe(200)
      expect((setNewKeyRes.json() as { model: { hasApiKey: boolean } }).model.hasApiKey).toBe(true)

      // 5) Changing kind WITHOUT resupplying apiKey ALSO clears the stored key
      const changeKindRes = await app.inject({
        method: 'PUT',
        url: '/api/shared-models/key-hygiene',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Host B Ollama',
          kind: 'ollama',
          baseUrl: `http://127.0.0.1:${hostB.port}`,
          models: ['qwen3'],
          visibility: 'all',
          enabled: true,
        },
      })
      expect(changeKindRes.statusCode).toBe(200)
      expect((changeKindRes.json() as { model: { hasApiKey: boolean } }).model.hasApiKey).toBe(false)
    } finally {
      await app.close()
      await hostA.close()
      await hostB.close()
    }
  })
})
