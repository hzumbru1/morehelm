import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createDb, migrate, newId, nowIso, SCHEMA_VERSION, type Db } from '../src/db.js'
import { OpenTerminalRequestError } from '../src/device/open-terminal.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createSharedModelProxyRegistry } from '../src/shared-models.js'
import type {
  SharedModelTunnelClient,
  SharedModelTunnelFetchOptions,
} from '../src/shared-models-tunnel.js'

const TEST_SECRET_KEY = randomBytes(32).toString('hex')

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : []
  const pair = list.find((c) => c.startsWith('wb_session='))
  if (!pair) throw new Error('missing wb_session cookie')
  return pair.split(';')[0] ?? ''
}

describe('device-bound & tunneled org-shared models (schema v74)', () => {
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

  async function seedWorkspace(app: ReturnType<typeof buildApp>) {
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
    const { user: owner, org } = ownerRes.json() as {
      user: { id: string }
      org: { id: string }
    }

    const addAdmin = await app.inject({
      method: 'POST',
      url: '/api/members',
      headers: { cookie: ownerCookie },
      payload: {
        email: 'admin@example.com',
        name: 'Bob Admin',
        password: 'Password123!',
        role: 'admin',
      },
    })
    expect(addAdmin.statusCode).toBe(200)
    const adminId = (addAdmin.json() as { userId: string }).userId

    const adminLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'admin@example.com', password: 'Password123!' },
    })
    expect(adminLogin.statusCode).toBe(200)
    const adminCookie = sessionCookie(adminLogin)

    const addMember = await app.inject({
      method: 'POST',
      url: '/api/members',
      headers: { cookie: ownerCookie },
      payload: {
        email: 'member@example.com',
        name: 'Cara Member',
        password: 'Password123!',
        role: 'member',
      },
    })
    expect(addMember.statusCode).toBe(200)
    const memberId = (addMember.json() as { userId: string }).userId

    const memberLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'member@example.com', password: 'Password123!' },
    })
    expect(memberLogin.statusCode).toBe(200)
    const memberCookie = sessionCookie(memberLogin)

    return {
      orgId: org.id,
      ownerId: owner.id,
      ownerCookie,
      adminId,
      adminCookie,
      memberId,
      memberCookie,
    }
  }

  async function insertTunnelDevice(
    orgId: string,
    ownerUserId: string,
    name = 'Workstation-01',
    disconnectedAt: string | null = null,
  ): Promise<string> {
    const id = newId()
    await db.run(
      `INSERT INTO devices (
         id, org_id, owner_user_id, name, kind, status,
         capabilities_json, config_json, disconnected_at, created_at
       ) VALUES ($1, $2, $3, $4, 'open-terminal', 'online', '{}', $5, $6, $7)`,
      [
        id,
        orgId,
        ownerUserId,
        name,
        JSON.stringify({
          transport: 'tunnel',
          baseUrl: `tunnel://${id}`,
          tunnelSecretHash: 'a'.repeat(64),
        }),
        disconnectedAt,
        nowIso(),
      ],
    )
    return id
  }

  it('enforces device-owner authorization on create and edit, hides raw URL, and enforces port allowlist', async () => {
    let connected = true
    const fakeTunnel: SharedModelTunnelClient = {
      isConnected: () => connected,
      fetch: async () => new Response('{}', { status: 200 }),
    }
    const app = buildApp(db, { sharedModelTunnelClient: fakeTunnel })
    const ctx = await seedWorkspace(app)
    const yogaId = await insertTunnelDevice(ctx.orgId, ctx.ownerId, 'Workstation-01')

    // Non-owner admin cannot create a share bound to Alice's device.
    const nonOwnerCreate = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/basalt-yoga',
      headers: { cookie: ctx.adminCookie },
      payload: {
        name: 'Basalt (On Workstation-01)',
        kind: 'custom',
        sourceDeviceId: yogaId,
        sourcePort: 8080,
        models: ['qwen3-30b'],
        visibility: 'all',
        enabled: true,
      },
    })
    expect(nonOwnerCreate.statusCode).toBe(403)

    // Disallowed ports are refused.
    for (const badPort of [22, 80, 3000, 8081, 65535]) {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/shared-models/basalt-yoga',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Basalt',
          kind: 'custom',
          sourceDeviceId: yogaId,
          sourcePort: badPort,
          models: ['qwen3-30b'],
          visibility: 'all',
        },
      })
      expect(res.statusCode).toBe(400)
    }

    // Missing sourcePort with sourceDeviceId is refused.
    const missingPort = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/basalt-yoga',
      headers: { cookie: ctx.ownerCookie },
      payload: {
        name: 'Basalt',
        kind: 'custom',
        sourceDeviceId: yogaId,
        models: ['qwen3-30b'],
        visibility: 'all',
      },
    })
    expect(missingPort.statusCode).toBe(400)

    // Owner creates the device-bound share on port 8080.
    const created = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/basalt-yoga',
      headers: { cookie: ctx.ownerCookie },
      payload: {
        name: 'Basalt (On Workstation-01)',
        kind: 'custom',
        sourceDeviceId: yogaId,
        sourcePort: 8080,
        models: ['qwen3-30b'],
        apiKey: 'secret-basalt-key',
        visibility: 'all',
        enabled: true,
      },
    })
    expect(created.statusCode).toBe(200)
    const createdModel = (created.json() as { model: Record<string, unknown> }).model
    expect(createdModel.baseUrl).toBe('')
    expect(createdModel.hasApiKey).toBe(true)
    expect(createdModel.sourceDevice).toEqual({
      deviceId: yogaId,
      deviceName: 'Workstation-01',
      port: 8080,
      transport: 'tunnel',
      online: true,
      disconnected: false,
    })

    // Non-owner admin cannot edit Alice's device-bound share (nor strip its device binding).
    const nonOwnerEdit = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/basalt-yoga',
      headers: { cookie: ctx.adminCookie },
      payload: {
        name: 'Hijacked',
        kind: 'custom',
        baseUrl: 'http://127.0.0.1:8080',
        models: ['qwen3-30b'],
        visibility: 'all',
      },
    })
    expect(nonOwnerEdit.statusCode).toBe(403)

    // Member sees hosting metadata without raw 127.0.0.1 URL, and live offline status.
    connected = false
    const listAsMember = await app.inject({
      method: 'GET',
      url: '/api/shared-models',
      headers: { cookie: ctx.memberCookie },
    })
    expect(listAsMember.statusCode).toBe(200)
    const listed = (listAsMember.json() as { models: Array<Record<string, unknown>> }).models
    expect(listed).toHaveLength(1)
    expect(listed[0]?.baseUrl).toBe('')
    expect(listed[0]?.sourceDevice).toEqual({
      deviceId: yogaId,
      deviceName: 'Workstation-01',
      port: 8080,
      transport: 'tunnel',
      online: false,
      disconnected: false,
    })

    // Migration idempotency check: re-running migrate preserves schema v74 columns.
    expect(SCHEMA_VERSION).toBe('75')
    await migrate(db)
    const row = await db.get<{ source_device_id: string; source_port: number }>(
      'SELECT source_device_id, source_port FROM org_shared_models WHERE org_id = $1 AND slug = $2',
      [ctx.orgId, 'basalt-yoga'],
    )
    expect(row).toEqual({ source_device_id: yogaId, source_port: 8080 })
  })

  it('streams SSE responses through nodeTunnels.fetch with upstreamBearer and aborts on client disconnect', async () => {
    const capturedCalls: Array<{
      deviceId: string
      pathname: string
      options: SharedModelTunnelFetchOptions
    }> = []
    let resolveAborted!: () => void
    const abortedPromise = new Promise<void>((resolve) => {
      resolveAborted = resolve
    })
    let chunkTimer: ReturnType<typeof setInterval> | undefined

    const fakeTunnel: SharedModelTunnelClient = {
      isConnected: () => true,
      fetch: async (deviceId, pathname, options) => {
        capturedCalls.push({ deviceId, pathname, options })
        if (pathname === '/v1/models') {
          return new Response(
            JSON.stringify({ data: [{ id: 'qwen3-30b' }, { id: 'llama-3.3' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const encoder = new TextEncoder()
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'))
            chunkTimer = setInterval(() => {
              try {
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"..."}}]}\n\n'))
              } catch {
                clearInterval(chunkTimer)
              }
            }, 40)
            options.signal?.addEventListener(
              'abort',
              () => {
                clearInterval(chunkTimer)
                try {
                  controller.close()
                } catch {
                  // already closed
                }
                resolveAborted()
              },
              { once: true },
            )
          },
          cancel() {
            clearInterval(chunkTimer)
            resolveAborted()
          },
        })
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    }

    const registry = createSharedModelProxyRegistry()
    const app = buildApp(db, { sharedModelProxy: registry, sharedModelTunnelClient: fakeTunnel })

    try {
      const ctx = await seedWorkspace(app)
      const yogaId = await insertTunnelDevice(ctx.orgId, ctx.ownerId, 'Workstation-01')

      const putRes = await app.inject({
        method: 'PUT',
        url: '/api/shared-models/basalt-yoga',
        headers: { cookie: ctx.ownerCookie },
        payload: {
          name: 'Basalt (On Workstation-01)',
          kind: 'custom',
          sourceDeviceId: yogaId,
          sourcePort: 8080,
          apiKey: 'secret-basalt-key',
          models: [],
          visibility: 'all',
          enabled: true,
        },
      })
      expect(putRes.statusCode).toBe(200)

      // Discover models through tunnel.
      const discoverRes = await app.inject({
        method: 'POST',
        url: '/api/shared-models/basalt-yoga/discover',
        headers: { cookie: ctx.ownerCookie },
        payload: { save: true },
      })
      expect(discoverRes.statusCode).toBe(200)
      expect((discoverRes.json() as { models: string[] }).models).toEqual(['llama-3.3', 'qwen3-30b'])
      expect(capturedCalls[0]?.options.targetPort).toBe(8080)
      expect(capturedCalls[0]?.options.upstreamBearer).toBe('secret-basalt-key')

      // Stream chat completions over real HTTP socket and drop mid-stream.
      const grant = registry.issueGrant({
        orgId: ctx.orgId,
        userId: ctx.memberId,
        conversationId: 'conv_tunnel_sse',
        runId: 'run_tunnel_sse',
        slug: 'basalt-yoga',
        modelId: 'qwen3-30b',
      })

      await app.listen({ host: '127.0.0.1', port: 0 })
      const addr = app.server.address()
      const hubPort = typeof addr === 'object' && addr ? addr.port : 0

      let firstChunk = ''
      await new Promise<void>((resolve, reject) => {
        const body = JSON.stringify({
          model: 'qwen3-30b',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        })
        const req = http.request(
          {
            host: '127.0.0.1',
            port: hubPort,
            method: 'POST',
            path: '/api/shared-models/basalt-yoga/v1/chat/completions',
            headers: {
              authorization: `Bearer ${grant.token}`,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            },
          },
          (res) => {
            expect(res.statusCode).toBe(200)
            expect(res.headers['x-accel-buffering']).toBe('no')
            res.once('data', (chunk: Buffer) => {
              firstChunk = chunk.toString('utf8')
              req.destroy()
              resolve()
            })
          },
        )
        req.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code === 'ECONNRESET') resolve()
          else reject(err)
        })
        req.write(body)
        req.end()
      })

      expect(firstChunk).toContain('hello')
      await Promise.race([
        abortedPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('tunnel fetch signal was not aborted on disconnect')), 3000),
        ),
      ])

      const streamCall = capturedCalls[1]
      expect(streamCall?.deviceId).toBe(yogaId)
      expect(streamCall?.pathname).toBe('/v1/chat/completions')
      expect(streamCall?.options.targetPort).toBe(8080)
      expect(streamCall?.options.stream).toBe(true)
      expect(streamCall?.options.upstreamBearer).toBe('secret-basalt-key')
      expect(streamCall?.options.headers?.authorization).toBeUndefined()
      expect(streamCall?.options.signal?.aborted).toBe(true)
    } finally {
      clearInterval(chunkTimer)
      await app.close()
    }
  })

  it('returns clear 503 when source device tunnel is offline, disconnected, or tunnel client is outdated', async () => {
    let connected = false
    let throwOutdated = false
    const fakeTunnel: SharedModelTunnelClient = {
      isConnected: () => connected,
      fetch: async () => {
        if (throwOutdated) {
          throw new OpenTerminalRequestError(
            'upstream',
            "Update this computer's MoreHelm tunnel: re-run the installer command",
            426,
            true,
            'TUNNEL_OUTDATED',
          )
        }
        return new Response('{}', { status: 200 })
      },
    }

    const registry = createSharedModelProxyRegistry()
    const app = buildApp(db, { sharedModelProxy: registry, sharedModelTunnelClient: fakeTunnel })
    const ctx = await seedWorkspace(app)
    const yogaId = await insertTunnelDevice(ctx.orgId, ctx.ownerId, 'Workstation-01')

    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/basalt-yoga',
      headers: { cookie: ctx.ownerCookie },
      payload: {
        name: 'Basalt (On Workstation-01)',
        kind: 'custom',
        sourceDeviceId: yogaId,
        sourcePort: 8080,
        models: ['qwen3-30b'],
        visibility: 'all',
      },
    })
    expect(putRes.statusCode).toBe(200)

    const grant = registry.issueGrant({
      orgId: ctx.orgId,
      userId: ctx.memberId,
      conversationId: 'conv_offline',
      runId: 'run_offline',
      slug: 'basalt-yoga',
      modelId: 'qwen3-30b',
    })

    // 1. Tunnel disconnected -> 503 source_device_offline
    const offlineRes = await app.inject({
      method: 'POST',
      url: '/api/shared-models/basalt-yoga/v1/chat/completions',
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { model: 'qwen3-30b', messages: [{ role: 'user', content: 'ping' }] },
    })
    expect(offlineRes.statusCode).toBe(503)
    expect(offlineRes.json()).toMatchObject({
      error: {
        code: 'source_device_offline',
        message: expect.stringContaining('Workstation-01'),
      },
    })

    // 2. Tunnel connected but client protocol outdated -> 503 with verbatim upgrade message
    connected = true
    throwOutdated = true
    const outdatedRes = await app.inject({
      method: 'POST',
      url: '/api/shared-models/basalt-yoga/v1/chat/completions',
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { model: 'qwen3-30b', messages: [{ role: 'user', content: 'ping' }] },
    })
    expect(outdatedRes.statusCode).toBe(503)
    expect(outdatedRes.json()).toMatchObject({
      error: {
        code: 'tunnel_outdated',
        message: "Update this computer's MoreHelm tunnel: re-run the installer command",
      },
    })

    // 3. Device severed (disconnected_at set) -> 503 source_device_offline
    throwOutdated = false
    await db.run('UPDATE devices SET disconnected_at = $1 WHERE id = $2', [nowIso(), yogaId])
    const severedRes = await app.inject({
      method: 'POST',
      url: '/api/shared-models/basalt-yoga/v1/chat/completions',
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { model: 'qwen3-30b', messages: [{ role: 'user', content: 'ping' }] },
    })
    expect(severedRes.statusCode).toBe(503)
    expect(severedRes.json()).toMatchObject({
      error: {
        code: 'source_device_offline',
        message: expect.stringContaining('disconnected'),
      },
    })
  })

  async function shareTunneledModel(
    app: ReturnType<typeof buildApp>,
    registry: ReturnType<typeof createSharedModelProxyRegistry>,
    kind: 'unsloth' | 'custom',
  ) {
    const ctx = await seedWorkspace(app)
    const sourceDeviceId = await insertTunnelDevice(ctx.orgId, ctx.ownerId)
    const put = await app.inject({
      method: 'PUT',
      url: '/api/shared-models/studio',
      headers: { cookie: ctx.ownerCookie },
      payload: {
        name: 'Studio',
        kind,
        sourceDeviceId,
        sourcePort: 8888,
        apiKey: 'studio-key',
        models: ['qwen3-32b'],
        visibility: 'all',
        enabled: true,
      },
    })
    expect(put.statusCode).toBe(200)
    return registry.issueGrant({
      orgId: ctx.orgId,
      userId: ctx.memberId,
      conversationId: 'conv_studio',
      runId: 'run_studio',
      slug: 'studio',
      modelId: 'qwen3-32b',
    })
  }

  const chatBody = { model: 'qwen3-32b', messages: [{ role: 'user', content: 'hi' }] }

  it.each(['current', 'older'] as const)(
    'never reloads an ejected Unsloth model through a tunnel (%s node client)',
    async (client) => {
      let loaded = false
      const calls: string[] = []
      const fakeTunnel: SharedModelTunnelClient = {
        isConnected: () => true,
        fetch: async (_deviceId, pathname, options) => {
          calls.push(`${options.method ?? 'GET'} ${pathname}`)
          expect(options.upstreamBearer).toBe('studio-key')
          if (pathname === '/api/inference/loaded-models') {
            // A node that has not been updated refuses a path it does not know.
            if (client === 'older') {
              throw new OpenTerminalRequestError('bad_request', 'not allowed', undefined, false, 'BAD_PATH')
            }
            return Response.json({ data: loaded ? [{ id: 'qwen3-32b' }] : [] })
          }
          if (pathname === '/v1/models') return Response.json({ data: [{ id: 'qwen3-32b', loaded }] })
          return Response.json({ choices: [] })
        },
      }
      const registry = createSharedModelProxyRegistry()
      const app = buildApp(db, { sharedModelProxy: registry, sharedModelTunnelClient: fakeTunnel })
      try {
        const grant = await shareTunneledModel(app, registry, 'unsloth')
        const ask = () =>
          app.inject({
            method: 'POST',
            url: '/api/shared-models/studio/v1/chat/completions',
            headers: { authorization: `Bearer ${grant.token}` },
            payload: chatBody,
          })

        const ejected = await ask()
        expect(ejected.statusCode).toBe(400)
        expect(calls.filter((c) => c.startsWith('POST'))).toEqual([])

        loaded = true
        expect((await ask()).statusCode).toBe(200)
        expect(calls.filter((c) => c.startsWith('POST'))).toEqual(['POST /v1/chat/completions'])
      } finally {
        await app.close()
      }
    },
  )

  it('breaks the connection when the model server dies mid-reply, so a cut reply never looks complete', async () => {
    const fakeTunnel: SharedModelTunnelClient = {
      isConnected: () => true,
      fetch: async () => {
        let sent = false
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (!sent) {
                sent = true
                controller.enqueue(new TextEncoder().encode('data: half\n\n'))
                return
              }
              await new Promise((r) => setTimeout(r, 50))
              controller.error(new Error('model server crashed'))
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      },
    }
    const registry = createSharedModelProxyRegistry()
    const app = buildApp(db, { sharedModelProxy: registry, sharedModelTunnelClient: fakeTunnel })
    try {
      const grant = await shareTunneledModel(app, registry, 'custom')
      const origin = await app.listen({ host: '127.0.0.1', port: 0 })
      const res = await fetch(`${origin}/api/shared-models/studio/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(chatBody),
      })
      expect(res.status).toBe(200)
      await expect(res.text()).rejects.toThrow()
    } finally {
      await app.close()
    }
  })
})
