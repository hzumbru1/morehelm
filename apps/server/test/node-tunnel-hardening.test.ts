/**
 * Outbound-tunnel security & lifecycle regressions: credential rotation races,
 * per-stream resource bounds, and remote agent teardown ordering.
 */
import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { RemoteAcpProcess } from '../src/acp/remote.js'
import { createAcpSessionPool } from '../src/acp/session-pool.js'
import type { AcpSession } from '../src/acp/acp.js'
import { buildApp } from '../src/app.js'
import { createDb, type Db } from '../src/db.js'
import { createNodeTunnelManager, type NodeTunnelManager } from '../src/device/node-tunnel-manager.js'
import {
  NODE_TUNNEL_CHUNK_RAW_BYTES,
  NODE_TUNNEL_CLOSE_PAUSED,
  NODE_TUNNEL_CLOSE_REVOKED,
  formatTunnelBaseUrl,
  parseHubToNodeFrame,
  type NodeToHubFrame,
} from '../src/device/node-tunnel-protocol.js'
import { TUNNEL_DRAIN_BUDGET_MS } from '../src/device/tunnel-drain.js'
import { registerLiveWorkShutdown } from '../src/live-work-shutdown.js'
import { offboardLiveMemberWork } from '../src/member-cleanup.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { NODE_TUNNEL_PATH } from '../src/routes/node-tunnel.js'

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  resetRateLimits()
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function tunneledHub() {
  const db = await createDb(':memory:')
  const nodeTunnels = createNodeTunnelManager()
  const acpSessionPool = createAcpSessionPool<AcpSession>()
  const app = buildApp(db, { nodeTunnels, acpSessionPool, updatesDir: null, enforceLegalAcceptance: false })
  const addr = await app.listen({ host: '127.0.0.1', port: 0 })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await app.close()
    await db.close()
  }
  cleanups.push(close)
  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'owner-tunnel@example.com', password: 'password12345', name: 'Owner' },
  })
  const cookie = [reg.headers['set-cookie']].flat().map((c) => String(c).split(';')[0]).join('; ')
  const { user, org } = reg.json() as { user: { id: string }; org: { id: string } }
  const mint = await app.inject({ method: 'POST', url: '/api/devices/pairing-codes', headers: { cookie }, payload: {} })
  const claim = await app.inject({
    method: 'POST',
    url: '/api/pair/claim',
    payload: { code: (mint.json() as { code: string }).code, name: 'Workstation', transport: 'tunnel' },
  })
  const { deviceId, tunnelToken } = claim.json() as { deviceId: string; tunnelToken: string }
  const call = (method: 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
    app.inject({ method, url: `/api/devices/${deviceId}${path}`, headers: { cookie }, ...(payload ? { payload } : {}) })

  const dial = async (token: string) => {
    const ws = new WebSocket(`${addr.replace(/^http/, 'ws')}${NODE_TUNNEL_PATH}`, {
      headers: { 'x-morehelm-device-id': deviceId, authorization: `Bearer ${token}` },
    })
    cleanups.push(async () => ws.terminate())
    const state: { closeCode: number | null } = { closeCode: null }
    ws.on('close', (code) => (state.closeCode = code))
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    return { ws, state }
  }

  /** Connect a fake node that hosts one pooled agent session and logs deletes/closes in order. */
  const connectWithAgent = async (answerDelete = true) => {
    const { ws, state } = await dial(tunnelToken)
    const events: string[] = []
    const send = (frame: NodeToHubFrame) => ws.send(JSON.stringify(frame))
    ws.on('message', (raw) => {
      const frame = parseHubToNodeFrame(raw.toString())
      if (!frame) return
      if (frame.type === 'ws_open') return send({ type: 'ws_opened', id: frame.id })
      if (frame.type !== 'http_req_head') return
      const isDelete = frame.method === 'DELETE' && frame.path.startsWith('/agents/sessions/')
      if (isDelete) events.push('agent-delete')
      if (isDelete && !answerDelete) return
      const body = frame.method === 'POST' ? { id: 'sess-1', agent: 'opencode', cwd: '/', running: true } : {}
      setTimeout(() => {
        send({ type: 'http_res_head', id: frame.id, status: 200, headers: { 'content-type': 'application/json' } })
        send({ type: 'http_res_chunk', id: frame.id, dataBase64: Buffer.from(JSON.stringify(body)).toString('base64') })
        send({ type: 'http_res_end', id: frame.id })
        if (isDelete) events.push('agent-delete-answered')
      }, 50)
    })
    ws.on('close', () => events.push('tunnel-closed'))
    await until(() => nodeTunnels.isConnected(deviceId))
    const proc = await RemoteAcpProcess.connect({
      config: { baseUrl: formatTunnelBaseUrl(deviceId), token: '', transport: 'tunnel', deviceId },
      owner: org.id,
      chat: 'conv-1',
      requestId: 'req-1',
    })
    await acpSessionPool.release(
      { orgId: org.id, userId: user.id, conversationId: 'conv-1', deviceId, configFingerprint: 'f' },
      {
        sessionId: 'sess-1',
        pid: null,
        isAlive: () => true,
        onDead: () => () => undefined,
        dispose: async () => proc.kill('SIGTERM'),
      } as unknown as AcpSession,
    )
    return { events, state }
  }
  return { db, app, nodeTunnels, deviceId, tunnelToken, orgId: org.id, userId: user.id, call, dial, connectWithAgent, close }
}

/** Run `action` once, right after the nth query matching `pattern` has read its rows. */
function afterNthRead(db: Db, pattern: RegExp, n: number, action: () => Promise<unknown>): void {
  const original = db.get.bind(db) as (sql: string, params?: unknown[]) => Promise<unknown>
  let seen = 0
  ;(db as unknown as { get: typeof original }).get = async (sql, params) => {
    const row = await original(sql, params)
    if (pattern.test(sql) && ++seen === n) await action()
    return row
  }
}

const TUNNEL_AUTH_READ = /SELECT id, org_id, owner_user_id, disconnected_at, kind, config_json/

describe('tunnel credential rotation', () => {
  it('never registers a socket whose token was rotated out while it was being admitted', async () => {
    const hub = await tunneledHub()
    let rotated = 0
    afterNthRead(hub.db, TUNNEL_AUTH_READ, 2, async () => {
      rotated = (await hub.call('POST', '/rotate-tunnel-token')).statusCode
    })
    const { state } = await hub.dial(hub.tunnelToken)
    await until(() => state.closeCode !== null)
    expect(rotated).toBe(200)
    expect(hub.nodeTunnels.isConnected(hub.deviceId)).toBe(false)
  })

  it('a rename that overlaps a token rotation keeps the new token valid', async () => {
    const hub = await tunneledHub()
    const run = hub.db.run.bind(hub.db) as (sql: string, params?: unknown[]) => Promise<number>
    let newToken = ''
    ;(hub.db as unknown as { run: typeof run }).run = async (sql, params) => {
      if (!newToken && /UPDATE devices\s+SET name/.test(sql)) {
        newToken = 'pending'
        newToken = ((await hub.call('POST', '/rotate-tunnel-token')).json() as { tunnelToken: string }).tunnelToken
      }
      return run(sql, params)
    }
    expect((await hub.call('PATCH', '', { name: 'Renamed' })).statusCode).toBe(200)
    await hub.dial(newToken)
    await until(() => hub.nodeTunnels.isConnected(hub.deviceId))
    await expect(hub.dial(hub.tunnelToken)).rejects.toThrow(/401/)
  })

  it('rejects a connection edit with 409 when the stored connection changed underneath it', async () => {
    const hub = await tunneledHub()
    await hub.db.run('UPDATE devices SET config_json = $1 WHERE id = $2', [
      JSON.stringify({ baseUrl: 'http://127.0.0.1:18080', token: '' }),
      hub.deviceId,
    ])
    const run = hub.db.run.bind(hub.db) as (sql: string, params?: unknown[]) => Promise<number>
    let migrated = false
    ;(hub.db as unknown as { run: typeof run }).run = async (sql, params) => {
      if (!migrated && /UPDATE devices\s+SET name/.test(sql)) {
        migrated = true
        await hub.call('POST', '/enable-tunnel')
      }
      return run(sql, params)
    }
    const res = await hub.call('PATCH', '', { baseUrl: 'http://127.0.0.1:18081' })
    expect(migrated).toBe(true)
    expect(res.statusCode).toBe(409)
    const row = await hub.db.get<{ config_json: string }>('SELECT config_json FROM devices WHERE id = $1', [hub.deviceId])
    expect(row?.config_json).toContain('"transport":"tunnel"')
  })
})

describe('member holds and removals', () => {
  it('keeps tunnels up for a recovery hold and drops them on removal', async () => {
    const disconnectNodeTunnelsForUser = vi.fn()
    await offboardLiveMemberWork({ disconnectNodeTunnelsForUser }, 'org-1', 'user-1', 'recovery')
    expect(disconnectNodeTunnelsForUser).not.toHaveBeenCalled()
    await offboardLiveMemberWork({ disconnectNodeTunnelsForUser }, 'org-1', 'user-1')
    expect(disconnectNodeTunnelsForUser).toHaveBeenCalledWith('org-1', 'user-1')
  })
})

describe('remote agent teardown happens before the tunnel closes', () => {
  const ordered = ['agent-delete', 'agent-delete-answered', 'tunnel-closed']

  it.each([
    ['device delete', 'DELETE', '', NODE_TUNNEL_CLOSE_REVOKED],
    ['device disconnect', 'POST', '/disconnect', NODE_TUNNEL_CLOSE_PAUSED],
    ['token rotation', 'POST', '/rotate-tunnel-token', NODE_TUNNEL_CLOSE_REVOKED],
  ] as const)('%s', async (_label, method, path, closeCode) => {
    const hub = await tunneledHub()
    const node = await hub.connectWithAgent()
    expect((await hub.call(method, path)).statusCode).toBe(200)
    await until(() => node.state.closeCode !== null)
    expect(node.events).toEqual(ordered)
    expect(node.state.closeCode).toBe(closeCode)
  })

  it('hub shutdown', async () => {
    const hub = await tunneledHub()
    const node = await hub.connectWithAgent()
    await hub.close()
    await until(() => node.state.closeCode !== null)
    expect(node.events).toEqual(ordered)
  })

  it('hub shutdown waits for a run that is slow to stop without failing', async () => {
    const app = Fastify({ pluginTimeout: 300 })
    const order: string[] = []
    registerLiveWorkShutdown(
      app,
      { closeAllConnections: () => order.push('tunnels closed') } as unknown as NodeTunnelManager,
      {
        stopSchedulers: () => order.push('schedulers stopped'),
        cancelRuns: () =>
          new Promise((resolve) =>
            setTimeout(() => {
              order.push('run stopped')
              resolve({ cancelled: 1, settled: 1 })
            }, 600),
          ),
        disposeSessions: async () => order.push('sessions disposed'),
      },
      100,
    )
    await app.ready()
    await app.close()
    expect(order).toEqual(['schedulers stopped', 'tunnels closed', 'run stopped', 'sessions disposed'])
  })

  it('still closes the tunnel within the budget when the agent never answers', async () => {
    const hub = await tunneledHub()
    const node = await hub.connectWithAgent(false)
    const startedAt = Date.now()
    expect((await hub.call('DELETE', '')).statusCode).toBe(200)
    await until(() => node.state.closeCode !== null)
    expect(node.events).toEqual(['agent-delete', 'tunnel-closed'])
    expect(Date.now() - startedAt).toBeLessThan(TUNNEL_DRAIN_BUDGET_MS + 1_500)
  })
})

/** Socket stub whose writes stay queued until `flush()` is called. */
function stalledSocket() {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const queue: Array<{ bytes: number; cb?: (err?: Error) => void }> = []
  const sent: string[] = []
  return {
    readyState: WebSocket.OPEN as number,
    sent,
    get bufferedAmount() {
      return queue.reduce((sum, q) => sum + q.bytes, 0)
    },
    send(data: string, cb?: (err?: Error) => void) {
      sent.push(data)
      queue.push({ bytes: data.length, cb })
    },
    flush() {
      for (const q of queue.splice(0)) q.cb?.()
    },
    on(event: string, fn: (...args: unknown[]) => void) {
      handlers.set(event, fn)
    },
    receive(frame: NodeToHubFrame) {
      handlers.get('message')?.(JSON.stringify(frame))
    },
    ping() {},
    close() {},
    terminate() {},
  }
}

describe('per-stream resource bounds', () => {
  async function openStream() {
    const manager = createNodeTunnelManager()
    cleanups.push(async () => manager.disposeAll())
    const sock = stalledSocket()
    manager.registerConnection('dev', 'org', 'user', sock as unknown as WebSocket)
    const opening = manager.openWebSocket('dev', '/terminal', { what: 'terminal', timeoutMs: 1_000 })
    const { id } = JSON.parse(sock.sent.at(-1)!) as { id: string }
    sock.receive({ type: 'ws_opened', id })
    return { manager, sock, id, stream: await opening }
  }

  it('an upload stuck on the shared socket does not close an unrelated terminal, and is paced', async () => {
    const { manager, sock, stream } = await openStream()
    const body = Buffer.alloc(6 * 1024 * 1024, 1)
    const upload = manager.fetch('dev', '/upload', { method: 'POST', body, timeoutMs: 5_000 })
    upload.catch(() => undefined)
    await new Promise((r) => setTimeout(r, 20))
    expect(sock.bufferedAmount).toBeLessThan(4 * NODE_TUNNEL_CHUNK_RAW_BYTES)
    stream.send('ls\n')
    expect(stream.readyState).toBe(WebSocket.OPEN)

    // Draining the socket lets the whole body through, in order.
    const isEnd = () => sock.sent.some((s) => s.includes('"http_req_end"'))
    while (!isEnd()) {
      sock.flush()
      await new Promise((r) => setImmediate(r))
    }
    const chunks = sock.sent.map((s) => JSON.parse(s)).filter((f) => f.type === 'http_req_chunk')
    expect(Buffer.concat(chunks.map((c) => Buffer.from(c.dataBase64, 'base64'))).equals(body)).toBe(true)
  })

  it('still terminates a stream whose own unsent data exceeds the limit', async () => {
    const { stream } = await openStream()
    stream.send(Buffer.alloc(5 * 1024 * 1024))
    stream.send('x')
    expect(stream.readyState).toBe(WebSocket.CLOSED)
  })

  it('does not retain empty fragments and bounds the fragment count', async () => {
    const { sock, id, stream } = await openStream()
    const messages: string[] = []
    stream.on('message', (data) => messages.push(data.toString()))
    await new Promise((r) => setImmediate(r))
    for (let i = 0; i < 20_000; i += 1) sock.receive({ type: 'ws_data', id, binary: true, data: '', fin: false })
    expect(stream.readyState).toBe(WebSocket.OPEN)
    sock.receive({ type: 'ws_data', id, binary: false, data: 'he', fin: false })
    sock.receive({ type: 'ws_data', id, binary: false, data: 'y', fin: true })
    expect(messages).toEqual(['hey'])

    for (let i = 0; i < 20_000; i += 1) sock.receive({ type: 'ws_data', id, binary: false, data: 'a', fin: false })
    expect(stream.readyState).toBe(WebSocket.CLOSED)
  })
})
