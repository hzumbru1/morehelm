import { afterEach, describe, expect, it } from 'vitest'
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
import { NODE_TUNNEL_PATH } from '../src/routes/node-tunnel.js'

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
      { baseUrl: `tunnel://${claimed.deviceId}`, token: '', transport: 'tunnel', deviceId: claimed.deviceId },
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
    expect(nodeTunnels.isConnected(deviceId)).toBe(true)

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
})
