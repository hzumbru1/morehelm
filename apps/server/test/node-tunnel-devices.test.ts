import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { buildApp } from '../src/app.js'
import { createDb } from '../src/db.js'
import {
  createNodeTunnelManager,
  resolveAgentCallbackOrigin,
} from '../src/device/node-tunnel-manager.js'
import {
  NODE_TUNNEL_CLOSE_PAUSED,
  NODE_TUNNEL_CLOSE_REVOKED,
  parseHubToNodeFrame,
} from '../src/device/node-tunnel-protocol.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { attachSharedModelForRun } from '../src/routes/chat.js'
import { NODE_TUNNEL_PATH } from '../src/routes/node-tunnel.js'
import { createSharedModelProxyRegistry } from '../src/shared-models.js'

async function registerAndLogin(app: ReturnType<typeof buildApp>, email: string, name: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const setCookie = res.headers['set-cookie']
  const cookieHeader = Array.isArray(setCookie) ? setCookie.map((c) => c.split(';')[0]).join('; ') : String(setCookie ?? '').split(';')[0]
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { cookie: cookieHeader, userId: body.user.id, orgId: body.org.id }
}

describe('Outbound reverse-tunnel devices: pairing, migration, rotation, health, callbacks', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    resetRateLimits()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('claims a tunneled pairing code, rejects manual tunnel:// spoofing, serves health over tunnel, and blocks legacy browser pane', async () => {
    const db = await createDb(':memory:')
    const nodeTunnels = createNodeTunnelManager()
    const app = buildApp(db, { nodeTunnels, updatesDir: null, enforceLegalAcceptance: false })
    const addr = await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(async () => {
      await app.close()
      await db.close()
    })

    const alice = await registerAndLogin(app, 'alice-tunnel@example.com', 'Alice')

    // Review Focus #4: manual tunnel:// URL on POST /api/devices MUST be rejected with 400.
    const spoofCreate = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: {
        name: 'Spoofed',
        kind: 'open-terminal',
        baseUrl: 'tunnel://fake-device-123456',
        token: 'secret-token-value',
      },
    })
    expect(spoofCreate.statusCode).toBe(400)

    // Mint pairing code and claim with transport: 'tunnel'.
    const mintRes = await app.inject({
      method: 'POST',
      url: '/api/devices/pairing-codes',
      headers: { cookie: alice.cookie },
      payload: {},
    })
    expect(mintRes.statusCode).toBe(200)
    const { code } = mintRes.json() as { code: string }

    const claimRes = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: { code, name: 'Workstation', transport: 'tunnel' },
    })
    expect(claimRes.statusCode).toBe(200)
    const claimed = claimRes.json() as { ok: boolean; deviceId: string; tunnelToken: string }
    expect(claimed.ok).toBe(true)
    expect(claimed.deviceId).toBeTruthy()
    expect(claimed.tunnelToken.length).toBeGreaterThanOrEqual(40)

    // Stored config holds only tunnelSecretHash, never plaintext tunnelToken.
    const rawRow = await db.get<{ config_json: string }>('SELECT config_json FROM devices WHERE id = $1', [
      claimed.deviceId,
    ])
    expect(rawRow?.config_json).toContain('"transport":"tunnel"')
    expect(rawRow?.config_json).toContain('"tunnelSecretHash"')
    expect(rawRow?.config_json).not.toContain(claimed.tunnelToken)

    // GET /api/devices exposes transport: 'tunnel' and tunnelConnected: false before connect.
    const listBefore = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
    })
    const listedBefore = (listBefore.json() as Array<Record<string, unknown>>).find(
      (d) => d.id === claimed.deviceId,
    )
    expect(listedBefore).toMatchObject({ transport: 'tunnel', tunnelConnected: false })

    // PATCH /api/devices/:id rejects changing baseUrl/token on a tunneled device, while allowing rename.
    const patchBad = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${claimed.deviceId}`,
      headers: { cookie: alice.cookie },
      payload: { baseUrl: 'http://100.64.0.1:18080' },
    })
    expect(patchBad.statusCode).toBe(400)

    const patchRename = await app.inject({
      method: 'PATCH',
      url: `/api/devices/${claimed.deviceId}`,
      headers: { cookie: alice.cookie },
      payload: { name: 'Renamed Workstation' },
    })
    expect(patchRename.statusCode).toBe(200)

    // Legacy remote Browser Pane returns a clear 400 pointing to built-in Agent Browser.
    const browserRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${claimed.deviceId}/browser/sessions`,
      headers: { cookie: alice.cookie },
      payload: { url: 'https://example.com' },
    })
    expect(browserRes.statusCode).toBe(400)
    expect(browserRes.body).toMatch(/Agent Browser/i)

    // Connect node over WS /api/nodes/tunnel and answer GET /agents over tunnel.
    const ws = new WebSocket(`${addr.replace(/^http/, 'ws')}${NODE_TUNNEL_PATH}`, {
      headers: {
        'x-morehelm-device-id': claimed.deviceId,
        authorization: `Bearer ${claimed.tunnelToken}`,
      },
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    cleanups.push(async () => ws.terminate())

    ws.send(
      JSON.stringify({
        type: 'hello',
        version: 1,
        platform: 'win32',
        hostname: 'workstation',
        callbackProxyPort: 55123,
      }),
    )
    ws.on('message', (raw) => {
      const frame = parseHubToNodeFrame(raw.toString('utf8'))
      if (!frame || frame.type !== 'http_req_head') return
      const payload = JSON.stringify({
        agents: [{ id: 'opencode', name: 'OpenCode', available: true, models: [{ id: 'demo/m1', name: 'M1' }] }],
      })
      ws.send(
        JSON.stringify({
          type: 'http_res_head',
          id: frame.id,
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      ws.send(
        JSON.stringify({
          type: 'http_res_chunk',
          id: frame.id,
          dataBase64: Buffer.from(payload, 'utf8').toString('base64'),
        }),
      )
      ws.send(JSON.stringify({ type: 'http_res_end', id: frame.id }))
    })
    await new Promise((r) => setTimeout(r, 25))

    // Callback origin helper routes through the advertised loopback callback proxy port.
    const callback = resolveAgentCallbackOrigin(
      'https://ai.example.com',
      { transport: 'tunnel', deviceId: claimed.deviceId },
      nodeTunnels,
    )
    expect(callback).toEqual({ origin: 'http://127.0.0.1:55123', viaTunnelCallbackProxy: true })

    // Live health probe routes over the tunnel cleanly!
    const healthRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${claimed.deviceId}/health?fresh=1`,
      headers: { cookie: alice.cookie },
    })
    expect(healthRes.statusCode).toBe(200)
    expect(healthRes.json()).toMatchObject({ reachable: true })

    // Disconnect closes live tunnel with 4004 (paused, recoverable on Reconnect).
    const pausedClose = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)))
    const discRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${claimed.deviceId}/disconnect`,
      headers: { cookie: alice.cookie },
    })
    expect(discRes.statusCode).toBe(200)
    expect(await pausedClose).toBe(NODE_TUNNEL_CLOSE_PAUSED)
  })

  it('migrates an existing Direct device to Tunnel in place and rotates tunnel tokens with 4003 close', async () => {
    const db = await createDb(':memory:')
    const nodeTunnels = createNodeTunnelManager()
    const app = buildApp(db, { nodeTunnels, updatesDir: null, enforceLegalAcceptance: false })
    const addr = await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(async () => {
      await app.close()
      await db.close()
    })

    const alice = await registerAndLogin(app, 'alice-migrate@example.com', 'Alice')

    // Create an ordinary Direct device first.
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: {
        name: 'Desktop PC',
        kind: 'open-terminal',
        baseUrl: 'http://100.64.0.1:18080',
        token: 'old-open-terminal-key-1234',
      },
    })
    expect(createRes.statusCode).toBe(200)
    const deviceId = (createRes.json() as { id: string }).id

    // Switch to Tunnel in place preserving the exact deviceId.
    const migrateRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/enable-tunnel`,
      headers: { cookie: alice.cookie },
    })
    expect(migrateRes.statusCode).toBe(200)
    const migrated = migrateRes.json() as { ok: boolean; deviceId: string; tunnelToken: string }
    expect(migrated.ok).toBe(true)
    expect(migrated.deviceId).toBe(deviceId)
    expect(migrated.tunnelToken.length).toBeGreaterThanOrEqual(40)

    // Connect with the newly issued token.
    const ws1 = new WebSocket(`${addr.replace(/^http/, 'ws')}${NODE_TUNNEL_PATH}`, {
      headers: {
        'x-morehelm-device-id': deviceId,
        authorization: `Bearer ${migrated.tunnelToken}`,
      },
    })
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', resolve)
      ws1.once('error', reject)
    })
    cleanups.push(async () => ws1.terminate())

    // Rotate token -> drops ws1 with 4003 (revoked), rejects old token, accepts new token.
    const close1 = new Promise<number>((resolve) => ws1.once('close', (code) => resolve(code)))
    const rotRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/rotate-tunnel-token`,
      headers: { cookie: alice.cookie },
    })
    expect(rotRes.statusCode).toBe(200)
    const rotated = rotRes.json() as { ok: boolean; tunnelToken: string }
    expect(rotated.tunnelToken).not.toBe(migrated.tunnelToken)
    expect(await close1).toBe(NODE_TUNNEL_CLOSE_REVOKED)

    // Old token fails with 401.
    const oldAttempt = await new Promise<number>((resolve) => {
      const wsOld = new WebSocket(`${addr.replace(/^http/, 'ws')}${NODE_TUNNEL_PATH}`, {
        headers: {
          'x-morehelm-device-id': deviceId,
          authorization: `Bearer ${migrated.tunnelToken}`,
        },
      })
      wsOld.once('unexpected-response', (_q, res) => {
        const status = res.statusCode ?? 0
        res.destroy()
        resolve(status)
      })
      wsOld.once('error', () => {})
    })
    expect(oldAttempt).toBe(401)

    // New token connects cleanly.
    const ws2 = new WebSocket(`${addr.replace(/^http/, 'ws')}${NODE_TUNNEL_PATH}`, {
      headers: {
        'x-morehelm-device-id': deviceId,
        authorization: `Bearer ${rotated.tunnelToken}`,
      },
    })
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', resolve)
      ws2.once('error', reject)
    })
    cleanups.push(async () => ws2.terminate())
    await vi.waitFor(() => expect(nodeTunnels.isConnected(deviceId)).toBe(true), { timeout: 5_000 })

    // Deleting the device drops ws2 with 4003.
    const close2 = new Promise<number>((resolve) => ws2.once('close', (code) => resolve(code)))
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${deviceId}`,
      headers: { cookie: alice.cookie },
    })
    expect(delRes.statusCode).toBe(200)
    expect(await close2).toBe(NODE_TUNNEL_CLOSE_REVOKED)
  })

  it('rewrites shared-model callbacks for all callers, isolates tunnelConnected across apps, enforces 5/5m rotation limit, and guards ownership/PATCH', async () => {
    const dbA = await createDb(':memory:')
    const nodeTunnelsA = createNodeTunnelManager()
    const appA = buildApp(dbA, { nodeTunnels: nodeTunnelsA, updatesDir: null, enforceLegalAcceptance: false })
    const addrA = await appA.listen({ host: '127.0.0.1', port: 0 })

    const dbB = await createDb(':memory:')
    const nodeTunnelsB = createNodeTunnelManager()
    const appB = buildApp(dbB, { nodeTunnels: nodeTunnelsB, updatesDir: null, enforceLegalAcceptance: false })
    await appB.ready()

    cleanups.push(async () => {
      await appA.close()
      await appB.close()
      await dbA.close()
      await dbB.close()
    })

    const aliceA = await registerAndLogin(appA, 'alice-iso@example.com', 'Alice')
    const aliceB = await registerAndLogin(appB, 'alice-iso-b@example.com', 'AliceB')

    // Create a Direct device on appA, verify PATCH with tunnel:// is rejected 400.
    const directRes = await appA.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: aliceA.cookie },
      payload: {
        name: 'Direct Box',
        kind: 'open-terminal',
        baseUrl: 'http://100.64.0.1:18080',
        token: 'direct-token-value-1234',
      },
    })
    const devId = (directRes.json() as { id: string }).id
    const spoofPatch = await appA.inject({
      method: 'PATCH',
      url: `/api/devices/${devId}`,
      headers: { cookie: aliceA.cookie },
      payload: { baseUrl: 'tunnel://spoofed-device-1234' },
    })
    expect(spoofPatch.statusCode).toBe(400)

    // Add a second member (org admin) in appA and prove they get 404 on enable-tunnel & rotate-tunnel-token.
    const inviteRes = await appA.inject({
      method: 'POST',
      url: '/api/members',
      headers: { cookie: aliceA.cookie },
      payload: { email: 'bob-admin@example.com', password: 'password12345', name: 'Bob', role: 'admin' },
    })
    expect(inviteRes.statusCode).toBe(200)
    const bobLogin = await appA.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'bob-admin@example.com', password: 'password12345' },
    })
    const bobSet = bobLogin.headers['set-cookie']
    const bobCookie = Array.isArray(bobSet) ? bobSet.map((c) => c.split(';')[0]).join('; ') : String(bobSet ?? '').split(';')[0]

    const bobMigrate = await appA.inject({
      method: 'POST',
      url: `/api/devices/${devId}/enable-tunnel`,
      headers: { cookie: bobCookie },
    })
    expect(bobMigrate.statusCode).toBe(404)

    // Alice migrates devId to tunnel on appA.
    const mig = await appA.inject({
      method: 'POST',
      url: `/api/devices/${devId}/enable-tunnel`,
      headers: { cookie: aliceA.cookie },
    })
    expect(mig.statusCode).toBe(200)
    const { tunnelToken } = mig.json() as { tunnelToken: string }

    // Seed an identical deviceId tunneled row into appB (independent hub instance).
    const now = new Date().toISOString()
    await dbB.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'Same ID On B', 'open-terminal', 'unknown', '{}', $4, $5)`,
      [
        devId,
        aliceB.orgId,
        aliceB.userId,
        JSON.stringify({ transport: 'tunnel', baseUrl: `tunnel://${devId}`, tunnelSecretHash: 'a'.repeat(64) }),
        now,
      ],
    )

    // Connect tunnel ONLY on appA with callbackProxyPort 55222.
    const wsA = new WebSocket(`${addrA.replace(/^http/, 'ws')}${NODE_TUNNEL_PATH}`, {
      headers: { 'x-morehelm-device-id': devId, authorization: `Bearer ${tunnelToken}` },
    })
    await new Promise<void>((resolve, reject) => {
      wsA.once('open', resolve)
      wsA.once('error', reject)
    })
    cleanups.push(async () => wsA.terminate())
    wsA.send(JSON.stringify({ type: 'hello', version: 1, callbackProxyPort: 55222 }))
    await new Promise((r) => setTimeout(r, 30))

    // Review #8: appA reports tunnelConnected: true while appB MUST report tunnelConnected: false!
    const listA = (
      await appA.inject({ method: 'GET', url: '/api/devices', headers: { cookie: aliceA.cookie } })
    ).json() as Array<Record<string, unknown>>
    const listB = (
      await appB.inject({ method: 'GET', url: '/api/devices', headers: { cookie: aliceB.cookie } })
    ).json() as Array<Record<string, unknown>>
    expect(listA.find((d) => d.id === devId)?.tunnelConnected).toBe(true)
    expect(listB.find((d) => d.id === devId)?.tunnelConnected).toBe(false)

    // Review #4: attachSharedModelForRun rewrites hubOrigin via tunnel callback proxy even when called
    // without skipRemoteLoopbackGuard or nodeTunnels (like ephemeral, commit-message, artifact-collab).
    const deliveredChunks: Buffer[] = []
    const deliveredBodies: string[] = []
    wsA.on('message', (raw) => {
      const frame = parseHubToNodeFrame(raw.toString('utf8'))
      if (!frame) return
      if (frame.type === 'http_req_head') {
        deliveredChunks.length = 0
        if (!frame.hasBody) {
          if (frame.path.startsWith('/files/list')) {
            const listJson = JSON.stringify({ dir: '/home/alice', entries: [] })
            wsA.send(JSON.stringify({ type: 'http_res_head', id: frame.id, status: 200, headers: { 'content-type': 'application/json' } }))
            wsA.send(JSON.stringify({ type: 'http_res_chunk', id: frame.id, dataBase64: Buffer.from(listJson).toString('base64') }))
            wsA.send(JSON.stringify({ type: 'http_res_end', id: frame.id }))
          } else {
            wsA.send(JSON.stringify({ type: 'http_res_head', id: frame.id, status: 404, headers: {} }))
            wsA.send(JSON.stringify({ type: 'http_res_end', id: frame.id }))
          }
        }
      } else if (frame.type === 'http_req_chunk') {
        deliveredChunks.push(Buffer.from(frame.dataBase64, 'base64'))
      } else if (frame.type === 'http_req_end') {
        deliveredBodies.push(Buffer.concat(deliveredChunks).toString('utf8'))
        wsA.send(JSON.stringify({ type: 'http_res_head', id: frame.id, status: 200, headers: { 'content-type': 'application/json' } }))
        wsA.send(JSON.stringify({ type: 'http_res_chunk', id: frame.id, dataBase64: Buffer.from('{}').toString('base64') }))
        wsA.send(JSON.stringify({ type: 'http_res_end', id: frame.id }))
      }
    })
    await dbA.run(
      `INSERT INTO org_shared_models (id, org_id, slug, name, kind, base_url, models_json, visibility, enabled, created_at, updated_at)
       VALUES ('sm-1', $1, 'corp-llm', 'Corp LLM', 'custom', 'https://llm.example.com/v1', '["m1"]', 'all', 1, $2, $2)`,
      [aliceA.orgId, now],
    )
    const registry = createSharedModelProxyRegistry()
    const attached = await attachSharedModelForRun(dbA, {
      orgId: aliceA.orgId,
      userId: aliceA.userId,
      conversationId: 'conv-1',
      runId: 'run-1',
      harness: 'opencode',
      effectiveModel: 'shared-corp-llm/m1',
      harnessOptions: {
        remote: {
          config: {
            baseUrl: `tunnel://${devId}`,
            token: '',
            transport: 'tunnel',
            deviceId: devId,
          },
          owner: aliceA.userId,
          chat: 'conv-1',
          requestId: 'req-1',
        },
      },
      registry,
      hubOrigin: 'http://127.0.0.1:8787',
    })
    expect(attached).not.toBeNull()
    expect(deliveredBodies.some((b) => b.includes('http://127.0.0.1:55222/api/shared-models/corp-llm/v1'))).toBe(true)
    attached?.revoke()

    // Review #7: rotate-tunnel-token enforces 5 attempts per 5 minutes (6th returns 429).
    resetRateLimits()
    let okRotates = 0
    let throttledRotates = 0
    for (let i = 0; i < 6; i += 1) {
      const r = await appA.inject({
        method: 'POST',
        url: `/api/devices/${devId}/rotate-tunnel-token`,
        headers: { cookie: aliceA.cookie },
      })
      if (r.statusCode === 200) okRotates += 1
      if (r.statusCode === 429) throttledRotates += 1
    }
    expect(okRotates).toBe(5)
    expect(throttledRotates).toBe(1)
  })
})
