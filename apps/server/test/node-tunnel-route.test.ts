import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { buildApp } from '../src/app.js'
import { createDb, type Db } from '../src/db.js'
import { createNodeTunnelManager } from '../src/device/node-tunnel-manager.js'
import {
  NODE_TUNNEL_CLOSE_PAUSED,
  NODE_TUNNEL_CLOSE_REVOKED,
  formatTunnelBaseUrl,
  generateTunnelSecret,
} from '../src/device/node-tunnel-protocol.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { NODE_TUNNEL_PATH } from '../src/routes/node-tunnel.js'

async function seedUserAndDevice(
  db: Db,
  opts: {
    disconnected?: boolean
    kind?: 'open-terminal' | 'local'
    direct?: boolean
    removedMember?: boolean
    acceptedTerms?: boolean
  } = {},
) {
  const now = new Date().toISOString()
  const orgId = 'org-tunnel-test'
  const userId = 'user-tunnel-test'
  const deviceId = 'dev-tunnel-12345678'
  await db.run(
    `INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [orgId, 'Test Org', 'test-org', now],
  )
  await db.run(
    `INSERT INTO users (id, email, password_hash, name, created_at)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [userId, 'alice@example.com', 'hash', 'Alice', now],
  )
  if (!opts.removedMember) {
    await db.run(
      `INSERT INTO memberships (org_id, user_id, role)
       VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING`,
      [orgId, userId],
    )
  }
  const secret = generateTunnelSecret()
  const configJson = opts.direct
    ? JSON.stringify({ baseUrl: 'http://100.64.0.1:18080', token: 'legacy-key' })
    : JSON.stringify({
        transport: 'tunnel',
        baseUrl: formatTunnelBaseUrl(deviceId),
        tunnelSecretHash: secret.hash,
      })
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, disconnected_at, name, kind, status, capabilities_json, config_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'unknown', $7, $8, $9)`,
    [
      deviceId,
      orgId,
      userId,
      opts.disconnected ? now : null,
      'Workstation',
      opts.kind ?? 'open-terminal',
      JSON.stringify({ terminal: true, files: true, browser: true, desktop: true, harnesses: [] }),
      configJson,
      now,
    ],
  )
  return { orgId, userId, deviceId, tunnelToken: secret.token }
}

function connectWs(
  url: string,
  headers?: Record<string, string>,
): Promise<
  | { kind: 'open'; ws: WebSocket }
  | { kind: 'rejected'; statusCode: number }
  | { kind: 'closed'; code: number; reason: string }
> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers })
    let settled = false
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return
      settled = true
      const statusCode = res.statusCode ?? 0
      res.destroy()
      resolve({ kind: 'rejected', statusCode })
    })
    ws.once('open', () => {
      // Wait briefly to see if server immediately closes with 4003/4004.
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve({ kind: 'open', ws })
      }, 40)
      ws.once('close', (code, reason) => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        resolve({ kind: 'closed', code, reason: reason.toString('utf8') })
      })
    })
    ws.once('error', () => {
      // Handled via unexpected-response or close.
    })
  })
}

describe('GET /api/nodes/tunnel', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    resetRateLimits()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('authenticates strictly via headers, accepts hello/ping, and rejects query tokens or wrong secrets', async () => {
    const db = await createDb(':memory:')
    const nodeTunnels = createNodeTunnelManager()
    const app = buildApp(db, { nodeTunnels, updatesDir: null, enforceLegalAcceptance: false })
    const address = await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(async () => {
      await app.close()
      await db.close()
    })
    const wsBase = address.replace(/^http/, 'ws')
    const { deviceId, tunnelToken } = await seedUserAndDevice(db)

    // Missing headers -> 401.
    const noHeaders = await connectWs(`${wsBase}${NODE_TUNNEL_PATH}`)
    expect(noHeaders).toEqual({ kind: 'rejected', statusCode: 401 })

    // Query-string token must NOT authenticate.
    const queryOnly = await connectWs(
      `${wsBase}${NODE_TUNNEL_PATH}?deviceId=${encodeURIComponent(deviceId)}&token=${encodeURIComponent(tunnelToken)}`,
    )
    expect(queryOnly).toEqual({ kind: 'rejected', statusCode: 401 })

    // Wrong token -> 401.
    const badToken = await connectWs(`${wsBase}${NODE_TUNNEL_PATH}`, {
      'x-morehelm-device-id': deviceId,
      authorization: 'Bearer wrong-token-value-1234567890',
    })
    expect(badToken).toEqual({ kind: 'rejected', statusCode: 401 })

    // Valid headers -> opens, registers connection, answers ping with pong.
    const ok = await connectWs(`${wsBase}${NODE_TUNNEL_PATH}`, {
      'x-morehelm-device-id': deviceId,
      authorization: `Bearer ${tunnelToken}`,
    })
    expect(ok).toMatchObject({ kind: 'open' })
    if (ok.kind !== 'open') return
    cleanups.push(async () => {
      ok.ws.terminate()
    })

    expect(nodeTunnels.isConnected(deviceId)).toBe(true)
    ok.ws.send(
      JSON.stringify({
        type: 'hello',
        version: 1,
        platform: 'win32',
        hostname: 'workstation',
        callbackProxyPort: 54321,
      }),
    )
    const pong = new Promise<string>((resolve) => {
      ok.ws.once('message', (raw) => resolve(raw.toString('utf8')))
    })
    ok.ws.send(JSON.stringify({ type: 'ping', ts: 42 }))
    expect(JSON.parse(await pong)).toEqual({ type: 'pong', ts: 42 })
    expect(nodeTunnels.getCallbackProxyPort(deviceId)).toBe(54321)
  })

  it('closes with 4004 when device is disconnected/paused and 4003 when owner is offboarded', async () => {
    // Disconnected device -> 4004 (temporarily paused so UI Reconnect recovers remotely).
    const db1 = await createDb(':memory:')
    const app1 = buildApp(db1, { updatesDir: null, enforceLegalAcceptance: false })
    const addr1 = await app1.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(async () => {
      await app1.close()
      await db1.close()
    })
    const paused = await seedUserAndDevice(db1, { disconnected: true })
    const pausedRes = await connectWs(`${addr1.replace(/^http/, 'ws')}${NODE_TUNNEL_PATH}`, {
      'x-morehelm-device-id': paused.deviceId,
      authorization: `Bearer ${paused.tunnelToken}`,
    })
    expect(pausedRes.kind).toBe('closed')
    if (pausedRes.kind === 'closed') expect(pausedRes.code).toBe(NODE_TUNNEL_CLOSE_PAUSED)

    // Removed member -> 4003 (permanently revoked).
    const db2 = await createDb(':memory:')
    const app2 = buildApp(db2, { updatesDir: null, enforceLegalAcceptance: false })
    const addr2 = await app2.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(async () => {
      await app2.close()
      await db2.close()
    })
    const revoked = await seedUserAndDevice(db2, { removedMember: true })
    const revokedRes = await connectWs(`${addr2.replace(/^http/, 'ws')}${NODE_TUNNEL_PATH}`, {
      'x-morehelm-device-id': revoked.deviceId,
      authorization: `Bearer ${revoked.tunnelToken}`,
    })
    expect(revokedRes.kind).toBe('closed')
    if (revokedRes.kind === 'closed') expect(revokedRes.code).toBe(NODE_TUNNEL_CLOSE_REVOKED)
  })
})
