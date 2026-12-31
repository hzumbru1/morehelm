import http from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { buildApp } from '../src/app.js'
import { createDb } from '../src/db.js'
import { createNodeTunnelManager } from '../src/device/node-tunnel-manager.js'
import { NODE_TUNNEL_CHUNK_RAW_BYTES } from '../src/device/node-tunnel-protocol.js'
import { OpenTerminalRequestError } from '../src/device/open-terminal.js'
import { resetRateLimits } from '../src/rate-limit.js'

interface NodeTunnelClientHandle {
  start(): Promise<void>
  stop(): Promise<void>
  getCallbackProxyPort(): number | null
  isConnected(): boolean
}

type CreateNodeTunnelClientFn = (opts: Record<string, unknown>) => NodeTunnelClientHandle

async function loadNodeTunnelClient(): Promise<CreateNodeTunnelClientFn> {
  const modUrl = new URL('../../../scripts/install/node-tunnel.mjs', import.meta.url).href
  const mod = (await import(modUrl)) as { createNodeTunnelClient: CreateNodeTunnelClientFn }
  return mod.createNodeTunnelClient
}

async function registerAndLogin(app: ReturnType<typeof buildApp>, email: string, name: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const setCookie = res.headers['set-cookie']
  const cookie = Array.isArray(setCookie)
    ? setCookie.map((c) => c.split(';')[0]).join('; ')
    : String(setCookie ?? '').split(';')[0]
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { cookie, userId: body.user.id, orgId: body.org.id }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`waitFor timed out after ${timeoutMs} ms`)
}

/**
 * Mock Cloudflare Access reverse proxy sitting in front of the real MoreHelm Hub.
 * Requires valid CF-Access-Client-Id / CF-Access-Client-Secret on BOTH HTTP callbacks
 * and WebSocket upgrades to `/api/nodes/tunnel`, returning 403 otherwise.
 */
async function startMockCfAccessProxy(
  targetPort: number,
  expectedId: string,
  expectedSecret: string,
) {
  const seenPaths: string[] = []
  const isAuthorized = (headers: http.IncomingHttpHeaders) =>
    headers['cf-access-client-id'] === expectedId &&
    headers['cf-access-client-secret'] === expectedSecret

  const server = http.createServer((req, res) => {
    seenPaths.push(req.url ?? '')
    if (!isAuthorized(req.headers)) {
      res.writeHead(403, { 'content-type': 'text/plain' })
      res.end('Cloudflare Access denied')
      return
    }
    const proxyReq = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: `127.0.0.1:${targetPort}` },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
        proxyRes.pipe(res)
      },
    )
    proxyReq.on('error', () => {
      if (!res.writableEnded) {
        res.writeHead(502)
        res.end('bad gateway')
      }
    })
    req.pipe(proxyReq)
  })

  server.on('upgrade', (req, clientSocket, head) => {
    seenPaths.push(`UPGRADE ${req.url ?? ''}`)
    if (!isAuthorized(req.headers)) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      clientSocket.destroy()
      return
    }
    const upstream = net.connect(targetPort, '127.0.0.1', () => {
      const rawHeaders: string[] = [`${req.method} ${req.url} HTTP/1.1`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i]!
        const v = req.rawHeaders[i + 1]!
        rawHeaders.push(`${k}: ${k.toLowerCase() === 'host' ? `127.0.0.1:${targetPort}` : v}`)
      }
      upstream.write(`${rawHeaders.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('expected TCP port')
  return {
    port: addr.port,
    seenPaths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/**
 * Mock local Open Terminal HTTP + WS server bound strictly to 127.0.0.1:0.
 * Verifies local `open-terminal.key` on HTTP and on first-frame WS auth across
 * `/api/terminals/`, `/desktop/stream`, and `/agents/sessions/`.
 */
async function startMockLocalOpenTerminal(localKey: string) {
  const receivedAuthFrames: Array<{ path: string; frame: Record<string, unknown> }> = []
  const downloadBlob = Buffer.alloc(1200 * 1024, 0x6b)
  const hugeDesktopFrame = Buffer.alloc(Math.floor(2.5 * 1024 * 1024), 0x7d)

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${localKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'missing local open-terminal key' }))
      return
    }
    const urlPath = (req.url ?? '').split('?')[0]
    if (urlPath === '/agents') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          agents: [{ id: 'opencode', name: 'OpenCode', available: true, models: [{ id: 'demo/m1', name: 'M1' }] }],
        }),
      )
      return
    }
    if (urlPath === '/upload' && req.method === 'POST') {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        res.writeHead(201, { 'content-type': 'application/octet-stream', 'x-received': String(body.length) })
        res.end(body)
      })
      return
    }
    if (urlPath === '/download') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(downloadBlob)
      return
    }
    if (urlPath === '/huge') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(Buffer.alloc(2 * 1024 * 1024, 0x41))
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws, req) => {
    const wsPath = (req.url ?? '').split('?')[0] ?? ''
    let authed = false
    ws.on('message', (raw, isBinary) => {
      if (!authed) {
        if (isBinary) {
          ws.close(4001, 'expected text auth')
          return
        }
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
        receivedAuthFrames.push({ path: wsPath, frame: parsed })
        if (parsed.type !== 'auth' || parsed.token !== localKey) {
          ws.close(4003, 'bad local key')
          return
        }
        authed = true
        if (wsPath === '/api/terminals/t1') {
          ws.send(JSON.stringify({ type: 'ready' }))
        } else if (wsPath === '/desktop/stream') {
          // Immediately push a 2.5 MiB binary desktop frame (> 2 MiB WS frame limit!).
          ws.send(hugeDesktopFrame)
        } else if (wsPath === '/agents/sessions/s1/connect') {
          ws.send(JSON.stringify({ type: 'session_ready', cursor: parsed.cursor }))
        }
        return
      }
      // Echo subsequent binary or text frames verbatim.
      ws.send(isBinary ? raw : raw.toString('utf8'))
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('expected TCP port')
  return {
    port: addr.port,
    downloadBlob,
    hugeDesktopFrame,
    receivedAuthFrames,
    close: async () => {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('Live E2E: Hub <-> CF Access Proxy <-> node-tunnel.mjs <-> local Open Terminal', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    resetRateLimits()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('runs pairing, CF Access proxy, chunked HTTP, >2 MiB WS desktop frames, PTY/ACP auth injection, callback allowlist, pause/reconnect, and revocation', async () => {
    const createNodeTunnelClient = await loadNodeTunnelClient()
    const localKey = 'local-only-open-terminal-key-never-on-hub'
    const cfId = 'cf-service-id.access'
    const cfSecret = 'cf-service-secret-value'

    const localOt = await startMockLocalOpenTerminal(localKey)
    cleanups.push(localOt.close)

    const db = await createDb(':memory:')
    const nodeTunnels = createNodeTunnelManager()
    const app = buildApp(db, { nodeTunnels, updatesDir: null, enforceLegalAcceptance: false })
    const hubAddress = await app.listen({ host: '127.0.0.1', port: 0 })
    const hubPort = Number(new URL(hubAddress).port)
    cleanups.push(async () => {
      await app.close()
      await db.close()
    })

    const cfProxy = await startMockCfAccessProxy(hubPort, cfId, cfSecret)
    cleanups.push(cfProxy.close)

    // Register user & claim tunneled pairing code.
    const alice = await registerAndLogin(app, 'alice-e2e@example.com', 'Alice')
    const mintRes = await app.inject({
      method: 'POST',
      url: '/api/devices/pairing-codes',
      headers: { cookie: alice.cookie },
      payload: {},
    })
    const { code } = mintRes.json() as { code: string }
    const claimRes = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: { code, name: 'E2E PC', transport: 'tunnel' },
    })
    expect(claimRes.statusCode).toBe(200)
    const { deviceId, tunnelToken } = claimRes.json() as { deviceId: string; tunnelToken: string }

    // Boot the real scripts/install/node-tunnel.mjs client pointing through the CF Access proxy.
    let revokedReason: string | null = null
    const client = createNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${cfProxy.port}`,
      deviceId,
      tunnelToken,
      openTerminalPort: localOt.port,
      openTerminalKey: localKey,
      cfAccessClientId: cfId,
      cfAccessClientSecret: cfSecret,
      backoffMs: [30, 50],
      pausedBackoffRangeMs: [40, 60],
      logger: () => {},
      onPermanentRevoke: (reason: string) => {
        revokedReason = reason
      },
    })
    cleanups.push(() => client.stop())
    await client.start()

    await waitFor(() => nodeTunnels.isConnected(deviceId) && nodeTunnels.getCallbackProxyPort(deviceId) !== null)
    const callbackPort = nodeTunnels.getCallbackProxyPort(deviceId)!
    expect(callbackPort).toBe(client.getCallbackProxyPort())

    // 1. Live health probe routes over CF Access -> Hub -> Tunnel -> local Open Terminal with localKey.
    const healthRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/health?fresh=1`,
      headers: { cookie: alice.cookie },
    })
    expect(healthRes.statusCode).toBe(200)
    expect(healthRes.json()).toMatchObject({ reachable: true })

    // 2. Chunked 600 KiB POST upload & chunked 1.2 MiB binary download round-trip intact.
    const uploadBuf = Buffer.alloc(600 * 1024, 0x5c)
    const upRes = await nodeTunnels.fetch(deviceId, '/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: uploadBuf,
      maxResponseBytes: 2 * 1024 * 1024,
      timeoutMs: 10_000,
    })
    expect(upRes.status).toBe(201)
    expect(Buffer.from(await upRes.arrayBuffer()).equals(uploadBuf)).toBe(true)

    const dlRes = await nodeTunnels.fetch(deviceId, '/download', {
      method: 'GET',
      maxResponseBytes: 2 * 1024 * 1024,
      timeoutMs: 10_000,
    })
    expect(dlRes.status).toBe(200)
    expect(Buffer.from(await dlRes.arrayBuffer()).equals(localOt.downloadBlob)).toBe(true)

    // 3. Oversized response triggers http_cancel and OpenTerminalRequestError('too_large') without closing tunnel.
    await expect(
      nodeTunnels.fetch(deviceId, '/huge', { method: 'GET', maxResponseBytes: 1024, timeoutMs: 5000 }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OpenTerminalRequestError && err.kind === 'too_large',
    )
    expect(nodeTunnels.isConnected(deviceId)).toBe(true)

    // 4. PTY WS (/api/terminals/t1) receives injected local key and relays binary I/O.
    const ptyWs = await nodeTunnels.openWebSocket(deviceId, '/api/terminals/t1', {
      what: 'pty',
      timeoutMs: 5000,
    })
    const ptyReady = new Promise<string>((resolve) => {
      ptyWs.once('message', (data) => resolve(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)))
    })
    ptyWs.send(JSON.stringify({ type: 'auth', token: '' }))
    expect(JSON.parse(await ptyReady)).toEqual({ type: 'ready' })

    const ptyEcho = new Promise<Buffer>((resolve) => {
      ptyWs.once('message', (data) => resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)))
    })
    const ptyInput = Buffer.from([0x1b, 0x5b, 0x41, 0x6c, 0x73, 0x0d])
    ptyWs.send(ptyInput)
    expect((await ptyEcho).equals(ptyInput)).toBe(true)
    ptyWs.close(1000, 'done')

    // 5. Live Desktop WS (/desktop/stream) delivers a 2.5 MiB binary frame (> 2 MiB WS limit!) intact
    //    AND preserves multibyte UTF-8 text across 256 KiB boundaries!
    const desktopWs = await nodeTunnels.openWebSocket(deviceId, '/desktop/stream', {
      what: 'desktop stream',
      timeoutMs: 5000,
    })
    const bigDesktopPromise = new Promise<Buffer>((resolve) => {
      desktopWs.once('message', (data) => resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)))
    })
    desktopWs.send(JSON.stringify({ type: 'auth', token: '' }))
    const gotDesktop = await bigDesktopPromise
    expect(gotDesktop.equals(localOt.hugeDesktopFrame)).toBe(true)

    const bigUnicode = 'z'.repeat(NODE_TUNNEL_CHUNK_RAW_BYTES - 2) + '🚀🔥日本語—ok'
    const unicodePromise = new Promise<string>((resolve) => {
      desktopWs.once('message', (data) => resolve(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)))
    })
    desktopWs.send(bigUnicode)
    expect(await unicodePromise).toBe(bigUnicode)
    desktopWs.close(1000, 'done')

    // 6. ACP session WS (/agents/sessions/s1/connect) injects local key while preserving `cursor`.
    const acpWs = await nodeTunnels.openWebSocket(deviceId, '/agents/sessions/s1/connect', {
      what: 'acp session',
      timeoutMs: 5000,
    })
    const acpReady = new Promise<string>((resolve) => {
      acpWs.once('message', (data) => resolve(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)))
    })
    acpWs.send(JSON.stringify({ type: 'auth', token: '', cursor: 7 }))
    expect(JSON.parse(await acpReady)).toEqual({ type: 'session_ready', cursor: 7 })
    acpWs.close(1000, 'done')

    // Verify all 3 WS surfaces received the real localKey (never stored in Hub DB).
    expect(localOt.receivedAuthFrames).toHaveLength(3)
    expect(localOt.receivedAuthFrames.every((x) => x.frame.token === localKey)).toBe(true)

    // 7. Loopback CF Access callback proxy forwards /api/computer-use/mcp through CF Access proxy to Hub,
    //    and rejects /api/admin/remote-access locally with 403 without ever contacting the proxy.
    const seenCountBefore = cfProxy.seenPaths.length
    const mcpRes = await fetch(`http://127.0.0.1:${callbackPort}/api/computer-use/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    // Reached Hub through CF Access (Hub returns 401 missing grant, NOT CF Access 403!).
    expect(mcpRes.status).toBe(401)
    expect(cfProxy.seenPaths.slice(seenCountBefore)).toContain('/api/computer-use/mcp')

    const seenAfterMcp = cfProxy.seenPaths.length
    const blockedRes = await fetch(`http://127.0.0.1:${callbackPort}/api/admin/remote-access`)
    expect(blockedRes.status).toBe(403)
    expect(cfProxy.seenPaths.length).toBe(seenAfterMcp)

    // 8. Disconnect (4004) drops tunnel cleanly, then Reconnect brings node back online automatically!
    const discRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/disconnect`,
      headers: { cookie: alice.cookie },
    })
    expect(discRes.statusCode).toBe(200)
    await waitFor(() => !nodeTunnels.isConnected(deviceId))
    expect(revokedReason).toBeNull()

    const recRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/reconnect`,
      headers: { cookie: alice.cookie },
    })
    expect(recRes.statusCode).toBe(200)
    await waitFor(() => nodeTunnels.isConnected(deviceId))

    // 9. Rotate token (4003) permanently stops the connected client cleanly.
    const rotRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/rotate-tunnel-token`,
      headers: { cookie: alice.cookie },
    })
    expect(rotRes.statusCode).toBe(200)
    await waitFor(() => revokedReason === 'close_4003')
    expect(nodeTunnels.isConnected(deviceId)).toBe(false)

    // 10. Offline token rotation (persistent HTTP 401 probe) stops a reconnecting client cleanly.
    let offlineRevoked: string | null = null
    const staleClient = createNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${cfProxy.port}`,
      deviceId,
      tunnelToken, // old rotated token -> HTTP 401
      openTerminalPort: localOt.port,
      openTerminalKey: localKey,
      cfAccessClientId: cfId,
      cfAccessClientSecret: cfSecret,
      backoffMs: [20],
      pausedBackoffRangeMs: [20, 30],
      maxConsecutive401: 2,
      logger: () => {},
      onPermanentRevoke: (reason: string) => {
        offlineRevoked = reason
      },
    })
    cleanups.push(() => staleClient.stop())
    await staleClient.start()
    await waitFor(() => offlineRevoked === 'unauthorized_401')
  })
})
