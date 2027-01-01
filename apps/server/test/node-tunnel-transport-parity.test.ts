/** Tunneled requests and streams must behave like the direct Open Terminal transport. */
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { buildApp } from '../src/app.js'
import { createDb } from '../src/db.js'
import { createNodeTunnelManager } from '../src/device/node-tunnel-manager.js'
import {
  NODE_TUNNEL_MAX_WS_PAYLOAD_BYTES,
  formatTunnelBaseUrl,
  type NodeToHubFrame,
} from '../src/device/node-tunnel-protocol.js'
import {
  OpenTerminalRequestError,
  isTransientOpenTerminalError,
  openOpenTerminalTerminal,
} from '../src/device/open-terminal.js'
import { MAX_ARTIFACT_COLLAB_FRAME_BYTES } from '../src/routes/artifact-collab.js'
import { rowToDeviceSummary } from '../src/routes/devices.js'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

/** A registered fake node that answers each hub frame through `onFrame`. */
function fakeNode(onFrame: (frame: Record<string, unknown>, reply: (frame: NodeToHubFrame) => void) => void) {
  const manager = createNodeTunnelManager()
  cleanups.push(async () => manager.disposeAll())
  const handlers = new Map<string, (raw: string) => void>()
  const seen: Array<Record<string, unknown>> = []
  const reply = (frame: NodeToHubFrame) => handlers.get('message')?.(JSON.stringify(frame))
  const sock = {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send(data: string, cb?: () => void) {
      const frame = JSON.parse(data) as Record<string, unknown>
      seen.push(frame)
      cb?.()
      queueMicrotask(() => onFrame(frame, reply))
    },
    on: (event: string, fn: (raw: string) => void) => void handlers.set(event, fn),
    ping() {},
    close() {},
    terminate() {},
  }
  manager.registerConnection('dev', 'org', 'user', sock as unknown as WebSocket)
  return { manager, seen }
}

const head = (id: unknown, status: number, headers: Record<string, string> = {}): NodeToHubFrame => ({
  type: 'http_res_head',
  id: String(id),
  status,
  headers,
})

describe('tunneled HTTP responses', () => {
  const respondWithHead = (status: number, headers: Record<string, string> = {}) =>
    fakeNode((frame, reply) => {
      if (frame.type === 'http_req_head') reply(head(frame.id, status, headers))
    })

  it('resolves a discarded 2xx response at its headers and cancels the body', async () => {
    const { manager, seen } = respondWithHead(200, { 'x-ok': '1' })
    const res = await manager.fetch('dev', '/x', { method: 'GET', timeoutMs: 300, discardResponseBody: true })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-ok')).toBe('1')
    expect(res.body).toBeNull()
    expect(seen.at(-1)?.type).toBe('http_cancel')
  })

  it('rejects a declared length over the limit without waiting for the body', async () => {
    const { manager, seen } = respondWithHead(200, { 'content-length': '999999' })
    await expect(
      manager.fetch('dev', '/x', { method: 'GET', timeoutMs: 300, maxResponseBytes: 1024 }),
    ).rejects.toMatchObject({ kind: 'too_large' })
    expect(seen.at(-1)?.type).toBe('http_cancel')
  })

  it('keeps the status of an error page whose declared length is over the limit', async () => {
    const { manager } = respondWithHead(404, { 'content-length': '999999' })
    const res = await manager.fetch('dev', '/x', { method: 'GET', timeoutMs: 300 })
    expect(res.status).toBe(404)
  })

  it('does not treat the length of a HEAD response as a body', async () => {
    const { manager } = fakeNode((frame, reply) => {
      if (frame.type !== 'http_req_head') return
      reply(head(frame.id, 200, { 'content-length': '999999' }))
      reply({ type: 'http_res_end', id: String(frame.id) })
    })
    const res = await manager.fetch('dev', '/x', { method: 'HEAD', timeoutMs: 300, maxResponseBytes: 1024 })
    expect(res.status).toBe(200)
  })

  it.each([
    ['TIMEOUT', true],
    ['ECONNREFUSED', false],
  ] as const)('classifies a node-side %s as transient=%s', async (code, transient) => {
    const { manager } = fakeNode((frame, reply) => {
      if (frame.type === 'http_req_head') reply({ type: 'http_res_err', id: String(frame.id), code, message: 'failed' })
    })
    const err = await manager.fetch('dev', '/x', { method: 'GET', timeoutMs: 300 }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(OpenTerminalRequestError)
    expect(isTransientOpenTerminalError(err)).toBe(transient)
  })
})

describe('tunneled streams that end immediately', () => {
  it('delivers data and the close that arrive right behind the open', async () => {
    const { manager } = fakeNode((frame, reply) => {
      if (frame.type !== 'ws_open') return
      const id = String(frame.id)
      reply({ type: 'ws_opened', id })
      reply({ type: 'ws_data', id, binary: false, data: 'bye', fin: true })
      reply({ type: 'ws_close', id, code: 1000, reason: 'done' })
    })
    const ws = await manager.openWebSocket('dev', '/t', { what: 'terminal', timeoutMs: 300 })
    const events: string[] = []
    ws.on('message', (data) => events.push(data.toString()))
    ws.on('close', (code) => events.push(`close ${code}`))
    await new Promise((r) => setTimeout(r, 20))
    expect(events).toEqual(['bye', 'close 1000'])
  })

  it('reports the exit once to a listener added after the shell is gone', async () => {
    fakeNode((frame, reply) => {
      const id = String(frame.id)
      if (frame.type === 'http_req_head') {
        reply(head(id, 200, { 'content-type': 'application/json' }))
        reply({ type: 'http_res_chunk', id, dataBase64: Buffer.from('{"id":"t1"}').toString('base64') })
        reply({ type: 'http_res_end', id })
      } else if (frame.type === 'ws_open') {
        reply({ type: 'ws_opened', id })
        reply({ type: 'ws_close', id, code: 1000, reason: 'done' })
      }
    })
    const terminal = await openOpenTerminalTerminal({
      config: { baseUrl: formatTunnelBaseUrl('dev'), token: '', transport: 'tunnel', deviceId: 'dev' },
      sessionId: 's',
      cols: 80,
      rows: 24,
    })
    await new Promise((r) => setTimeout(r, 20))
    const exits: number[] = []
    terminal.onExit((code) => exits.push(code))
    await new Promise((r) => setTimeout(r, 20))
    expect(exits).toEqual([0])
    terminal.kill()
    expect(exits).toEqual([0])
  })
})

describe('hub wiring', () => {
  it('lets a live-artifact frame through that is larger than a tunnel frame', async () => {
    // 1M characters is the artifact limit and a character can take three bytes.
    expect(MAX_ARTIFACT_COLLAB_FRAME_BYTES).toBeGreaterThanOrEqual(3_000_000)
    expect(MAX_ARTIFACT_COLLAB_FRAME_BYTES).toBeGreaterThan(NODE_TUNNEL_MAX_WS_PAYLOAD_BYTES)
    const db = await createDb(':memory:')
    const app = buildApp(db, { updatesDir: null, enforceLegalAcceptance: false })
    cleanups.push(async () => {
      await app.close()
      await db.close()
    })
    await app.ready()
    const server = app as unknown as { websocketServer: { options: { maxPayload: number } } }
    expect(server.websocketServer.options.maxPayload).toBe(MAX_ARTIFACT_COLLAB_FRAME_BYTES)
  })

  it('reports the real transport, and nothing else about the connection, in a redacted summary', () => {
    const summary = rowToDeviceSummary({
      id: 'dev',
      org_id: 'org',
      name: 'Box',
      kind: 'open-terminal',
      status: 'online',
      capabilities_json: '{}',
      created_at: '2026-01-01T00:00:00.000Z',
      config_json: JSON.stringify({
        baseUrl: formatTunnelBaseUrl('00000000-0000-4000-8000-000000000001'),
        transport: 'tunnel',
        tunnelSecretHash: 'a'.repeat(64),
      }),
    } as unknown as Parameters<typeof rowToDeviceSummary>[0])
    expect(summary).toMatchObject({ transport: 'tunnel', tunnelConnected: false })
    for (const key of ['config', 'hasToken', 'tunnelTelemetry']) expect(summary).not.toHaveProperty(key)
  })
})
