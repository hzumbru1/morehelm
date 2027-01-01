/**
 * Tests for the tunneled loopback model channel (`targetPort` + `stream` +
 * `upstreamBearer`), v1 outdated-client rejection, and honest per-device
 * tunnel telemetry in `NodeTunnelManager`.
 */
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { createNodeTunnelManager } from '../src/device/node-tunnel-manager.js'
import {
  NODE_TUNNEL_LOOPBACK_MODEL_PORTS,
  NODE_TUNNEL_OUTDATED_MESSAGE,
  isAllowedLoopbackModelMethod,
  isAllowedLoopbackModelPath,
  isLoopbackModelPort,
} from '../src/device/node-tunnel-loopback.js'
import { OpenTerminalRequestError } from '../src/device/open-terminal.js'

const NODE_TUNNEL_SCRIPT = resolve(import.meta.dirname, '../../../scripts/install/node-tunnel.mjs')

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  bufferedAmount = 0
  sent: Array<Record<string, unknown>> = []
  closedWith: { code: number; reason: string } | null = null

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }
  ping(): void {}
  close(code = 1000, reason = ''): void {
    this.closedWith = { code, reason }
    this.readyState = WebSocket.CLOSED
    this.emit('close', code, Buffer.from(reason, 'utf8'))
  }
  terminate(): void {
    this.readyState = WebSocket.CLOSED
    this.emit('close', 1006, Buffer.from('terminated', 'utf8'))
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

describe('tunneled loopback model channel & telemetry', () => {
  it('enforces strict port, method, and path allowlists on the hub', () => {
    for (const port of NODE_TUNNEL_LOOPBACK_MODEL_PORTS) {
      expect(isLoopbackModelPort(port)).toBe(true)
    }
    for (const okPath of ['/v1/chat/completions', '/v1/models', '/api/tags', '/api/show', '/api/capabilities', '/api/inference/loaded-models']) {
      expect(isAllowedLoopbackModelPath(okPath)).toBe(true)
    }

    // Disallowed ports
    for (const badPort of [80, 443, 3000, 18080, 65535, 0, -1]) {
      expect(isLoopbackModelPort(badPort)).toBe(false)
    }

    // Disallowed paths & traversal escapes
    for (const badPath of [
      '/',
      '/v1',
      '/v1/',
      '/v1/../admin',
      '/v1/%2e%2e/admin',
      '/v1/%2fadmin',
      '/api/tags?foo=bar',
      '/api/delete',
      '/api/pull',
      '/health',
      '//evil.com/v1/models',
      '/v1/models\r\nX-Injected: 1',
    ]) {
      expect(isAllowedLoopbackModelPath(badPath)).toBe(false)
    }

    // Disallowed HTTP methods
    expect(isAllowedLoopbackModelMethod('GET')).toBe(true)
    expect(isAllowedLoopbackModelMethod('POST')).toBe(true)
    expect(isAllowedLoopbackModelMethod('HEAD')).toBe(true)
    expect(isAllowedLoopbackModelMethod('DELETE')).toBe(false)
    expect(isAllowedLoopbackModelMethod('PUT')).toBe(false)
  })

  it('rejects v1 tunnel clients with 426 TUNNEL_OUTDATED and exact update message', async () => {
    const manager = createNodeTunnelManager()
    cleanups.push(() => manager.disposeAll())

    const sock = new FakeSocket()
    manager.registerConnection('dev-v1', 'org-1', 'user-1', sock as unknown as WebSocket)
    sock.emit(
      'message',
      JSON.stringify({ type: 'hello', version: 1, platform: 'win32', hostname: 'old-box' }),
    )

    const summary = manager.getConnectionSummary('dev-v1')
    expect(summary?.protocolVersion).toBe(1)
    expect(summary?.supportsLoopbackModels).toBe(false)

    await expect(
      manager.fetch('dev-v1', '/v1/models', { targetPort: 11434 }),
    ).rejects.toMatchObject({
      kind: 'upstream',
      upstreamStatus: 426,
      causeCode: 'TUNNEL_OUTDATED',
      message: NODE_TUNNEL_OUTDATED_MESSAGE,
    })
  })

  it('streams SSE chunks incrementally over the tunnel and sends http_cancel on abort', async () => {
    const manager = createNodeTunnelManager()
    cleanups.push(() => manager.disposeAll())

    const sock = new FakeSocket()
    manager.registerConnection('dev-v2', 'org-1', 'user-1', sock as unknown as WebSocket)
    sock.emit(
      'message',
      JSON.stringify({
        type: 'hello',
        version: 2,
        clientVersion: '2.0.0',
        capabilities: ['loopback-model'],
        platform: 'linux',
        hostname: 'gpu-node',
      }),
    )

    const ac = new AbortController()
    const fetchPromise = manager.fetch('dev-v2', '/v1/chat/completions', {
      method: 'POST',
      targetPort: 8080,
      stream: true,
      upstreamBearer: 'basalt-key-123',
      headers: { 'content-type': 'application/json', authorization: 'Bearer should-be-stripped' },
      body: JSON.stringify({ model: 'qwen', stream: true }),
      signal: ac.signal,
    })

    const head = sock.sent.find((f) => f.type === 'http_req_head') as Record<string, unknown>
    expect(head).toBeDefined()
    expect(head.targetPort).toBe(8080)
    expect(head.upstreamBearer).toBe('basalt-key-123')
    expect((head.headers as Record<string, string>).authorization).toBeUndefined()

    const reqId = String(head.id)
    sock.emit(
      'message',
      JSON.stringify({
        type: 'http_res_head',
        id: reqId,
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    )

    const res = await fetchPromise
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()

    // Chunk 1 arrives immediately before http_res_end!
    sock.emit(
      'message',
      JSON.stringify({
        type: 'http_res_chunk',
        id: reqId,
        dataBase64: Buffer.from('data: {"delta":"hi"}\n\n').toString('base64'),
      }),
    )
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(Buffer.from(first.value!).toString('utf8')).toBe('data: {"delta":"hi"}\n\n')

    // Abort mid-stream -> hub sends http_cancel to node.
    ac.abort()
    expect(sock.sent.some((f) => f.type === 'http_cancel' && f.id === reqId)).toBe(true)
    await expect(reader.read()).rejects.toThrow()
  })

  it('tracks honest per-device telemetry across connect, heartbeat, and disconnect', () => {
    const manager = createNodeTunnelManager()
    cleanups.push(() => manager.disposeAll())

    const sock = new FakeSocket()
    manager.registerConnection('dev-tel', 'org-1', 'user-1', sock as unknown as WebSocket)
    sock.emit(
      'message',
      JSON.stringify({
        type: 'hello',
        version: 2,
        clientVersion: '2.0.0',
        capabilities: ['loopback-model'],
        platform: 'win32',
        hostname: 'workstation',
      }),
    )

    const live = manager.getDeviceTelemetry('dev-tel')
    expect(live?.connected).toBe(true)
    expect(live?.platform).toBe('win32')
    expect(live?.clientVersion).toBe('2.0.0')
    expect(live?.supportsLoopbackModels).toBe(true)
    expect(live?.lastConnectedAt).toBeTruthy()
    expect(live?.lastHeartbeatAt).toBeTruthy()
    expect(live?.lastDisconnectedAt).toBeNull()

    sock.close(1001, 'shutdown')
    const after = manager.getDeviceTelemetry('dev-tel')
    expect(after?.connected).toBe(false)
    expect(after?.lastDisconnectCode).toBe(1001)
    expect(after?.lastDisconnectReason).toBe('shutdown')
    expect(after?.lastDisconnectedAt).toBeTruthy()
  })

  it('end-to-end: node client forwards loopback model request without open-terminal key and with upstreamBearer', async () => {
    // Bind the first free allowlisted model port.
    let modelServer: http.Server | null = null
    let boundPort = 0
    const seenHeaders: Array<http.IncomingHttpHeaders> = []
    for (const candidate of NODE_TUNNEL_LOOPBACK_MODEL_PORTS) {
      const srv = http.createServer((req, res) => {
        seenHeaders.push(req.headers)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: chunk-1\n\n')
        res.end('data: [DONE]\n\n')
      })
      const ok = await new Promise<boolean>((resolveBind) => {
        srv.once('error', () => resolveBind(false))
        srv.listen(candidate, '127.0.0.1', () => resolveBind(true))
      })
      if (ok) {
        modelServer = srv
        boundPort = candidate
        break
      }
    }
    if (!modelServer) return // all 5 ports in use in environment
    cleanups.push(
      () => new Promise<void>((res) => modelServer!.close(() => res())),
    )

    const manager = createNodeTunnelManager()
    cleanups.push(() => manager.disposeAll())

    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/api/nodes/tunnel' })
    cleanups.push(() => new Promise<void>((res) => wss.close(() => res())))
    await new Promise<void>((resolveListen, rejectListen) => {
      wss.once('listening', () => resolveListen())
      wss.once('error', rejectListen)
    })
    wss.on('connection', (ws) => {
      manager.registerConnection('dev-e2e', 'org-1', 'user-1', ws)
    })
    const hubPort = (wss.address() as { port: number }).port

    const dir = mkdtempSync(join(tmpdir(), 'mh-loopback-e2e-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const tunnelKeyFile = join(dir, 'tunnel.key')
    const otKeyFile = join(dir, 'open-terminal.key')
    writeFileSync(tunnelKeyFile, 'tok-e2e-1234567890123456\n', 'utf8')
    writeFileSync(otKeyFile, 'SUPER_SECRET_OPEN_TERMINAL_KEY\n', 'utf8')

    const child = spawn(process.execPath, [NODE_TUNNEL_SCRIPT], {
      env: {
        PATH: process.env.PATH ?? '',
        SystemRoot: process.env.SystemRoot ?? '',
        MOREHELM_HUB_URL: `http://127.0.0.1:${hubPort}`,
        MOREHELM_DEVICE_ID: 'dev-e2e',
        MOREHELM_OPEN_TERMINAL_PORT: '18080',
        MOREHELM_TUNNEL_KEY_FILE: tunnelKeyFile,
        MOREHELM_OPEN_TERMINAL_KEY_FILE: otKeyFile,
        MOREHELM_ALLOW_INSECURE_TUNNEL_WS: '1',
      },
      stdio: 'ignore',
    })
    cleanups.push(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // already exited
      }
    })

    const deadline = Date.now() + 8000
    while (Date.now() < deadline && !manager.getConnectionSummary('dev-e2e')?.supportsLoopbackModels) {
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(manager.getConnectionSummary('dev-e2e')?.supportsLoopbackModels).toBe(true)

    // Request without upstreamBearer -> must NOT carry openTerminalKey.
    const res1 = await manager.fetch('dev-e2e', '/v1/models', {
      targetPort: boundPort,
      stream: true,
    })
    expect(await res1.text()).toContain('data: chunk-1')
    expect(seenHeaders[0]?.authorization).toBeUndefined()

    // Request with upstreamBearer -> carries ONLY upstreamBearer.
    const res2 = await manager.fetch('dev-e2e', '/v1/chat/completions', {
      method: 'POST',
      targetPort: boundPort,
      stream: true,
      upstreamBearer: 'model-secret-xyz',
      body: '{}',
    })
    expect(await res2.text()).toContain('[DONE]')
    expect(seenHeaders[1]?.authorization).toBe('Bearer model-secret-xyz')

    // Rejects upstreamBearer without targetPort.
    await expect(
      manager.fetch('dev-e2e', '/health', { upstreamBearer: 'nope' }),
    ).rejects.toBeInstanceOf(OpenTerminalRequestError)
  })

  it('rejects cleanly if http_res_end arrives before http_res_head on a streaming request', async () => {
    const manager = createNodeTunnelManager()
    cleanups.push(() => manager.disposeAll())

    const sock = new FakeSocket()
    manager.registerConnection('dev-premature', 'org-1', 'user-1', sock as unknown as WebSocket)
    sock.emit(
      'message',
      JSON.stringify({
        type: 'hello',
        version: 2,
        clientVersion: '2.0.0',
        capabilities: ['loopback-model'],
      }),
    )

    const p = manager.fetch('dev-premature', '/v1/models', { targetPort: 8080, stream: true })
    const head = sock.sent.find((f) => f.type === 'http_req_head') as Record<string, unknown>
    sock.emit('message', JSON.stringify({ type: 'http_res_end', id: String(head.id) }))

    await expect(p).rejects.toMatchObject({
      kind: 'upstream',
      upstreamStatus: 502,
    })
  })
})
