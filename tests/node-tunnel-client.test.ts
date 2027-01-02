import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import wsPkg from '../node_modules/ws/index.js'
const { WebSocketServer } = wsPkg
import {
  chunkUtf8Text,
  createNodeTunnelClient,
  isAllowedCallbackPath,
  isAllowedLoopbackModelRequest,
  isSafeLocalPath,
  parseTunnelEnvFile,
  resolveTunnelWsUrl,
  rewriteTerminalAuthFrame,
  startCallbackProxy,
} from '../scripts/install/node-tunnel.mjs'

describe('node-tunnel.mjs pure helpers & callback proxy', () => {
  it('resolveTunnelWsUrl enforces wss:// for public hosts and permits ws:// for loopback/tailnet or explicit opt-in', () => {
    assert.equal(
      resolveTunnelWsUrl('https://hub.example.com'),
      'wss://hub.example.com/api/nodes/tunnel',
    )
    assert.equal(
      resolveTunnelWsUrl('https://hub.example.com/subpath/'),
      'wss://hub.example.com/subpath/api/nodes/tunnel',
    )
    assert.equal(
      resolveTunnelWsUrl('http://127.0.0.1:8787'),
      'ws://127.0.0.1:8787/api/nodes/tunnel',
    )
    assert.equal(
      resolveTunnelWsUrl('http://localhost:8787'),
      'ws://localhost:8787/api/nodes/tunnel',
    )
    assert.equal(
      resolveTunnelWsUrl('http://100.64.0.1:8787'),
      'ws://100.64.0.1:8787/api/nodes/tunnel',
    )
    assert.equal(
      resolveTunnelWsUrl('http://my-hub.example.ts.net:8787'),
      'ws://my-hub.example.ts.net:8787/api/nodes/tunnel',
    )

    assert.throws(
      () => resolveTunnelWsUrl('http://hub.example.com'),
      /https|insecure|TLS/i,
    )
    assert.equal(
      resolveTunnelWsUrl('http://hub.example.com', { allowInsecureWs: true }),
      'ws://hub.example.com/api/nodes/tunnel',
    )
    assert.throws(() => resolveTunnelWsUrl('ftp://hub.example.com'), /http/i)
  })

  it('isSafeLocalPath accepts relative Open Terminal paths and rejects traversal/scheme/CRLF', () => {
    assert.equal(isSafeLocalPath('/agents'), true)
    assert.equal(isSafeLocalPath('/files/read?path=%2Ftmp%2Fa.txt'), true)
    assert.equal(isSafeLocalPath('/api/terminals/abc-123'), true)

    assert.equal(isSafeLocalPath(''), false)
    assert.equal(isSafeLocalPath('agents'), false)
    assert.equal(isSafeLocalPath('http://169.254.169.254/latest'), false)
    assert.equal(isSafeLocalPath('//evil.example/x'), false)
    assert.equal(isSafeLocalPath('/../etc/passwd'), false)
    assert.equal(isSafeLocalPath('/files/../../etc/passwd'), false)
    assert.equal(isSafeLocalPath('/files/%2e%2e/etc/passwd'), false)
    assert.equal(isSafeLocalPath('/agents\r\nX-Evil: 1'), false)
    assert.equal(isSafeLocalPath('/agents\0null'), false)
    assert.equal(isSafeLocalPath('/files\\evil'), false)
    // Review #6: tab and C0/DEL control chars must be rejected so WHATWG URL normalization cannot turn /\t/evil into //evil.
    assert.equal(isSafeLocalPath('/\t/evil.example'), false)
    assert.equal(isSafeLocalPath('/agents\x1ftest'), false)
    assert.equal(isSafeLocalPath('/agents\x7ftest'), false)
  })

  it('isAllowedLoopbackModelRequest allows only the 5 model ports, GET/POST/HEAD, and /v1/* or Ollama metadata paths', () => {
    for (const port of [8080, 8888, 11434, 1234, 8000]) {
      assert.equal(isAllowedLoopbackModelRequest(port, '/v1/chat/completions', 'POST'), true)
      assert.equal(isAllowedLoopbackModelRequest(port, '/v1/models', 'GET'), true)
      assert.equal(isAllowedLoopbackModelRequest(port, '/api/tags', 'GET'), true)
      assert.equal(isAllowedLoopbackModelRequest(port, '/api/show', 'POST'), true)
      assert.equal(isAllowedLoopbackModelRequest(port, '/api/capabilities', 'GET'), true)
      assert.equal(isAllowedLoopbackModelRequest(port, '/api/inference/loaded-models', 'GET'), true)
    }
    for (const badPort of [80, 443, 3000, 18080, 65535, 0, -1]) {
      assert.equal(isAllowedLoopbackModelRequest(badPort, '/v1/models', 'GET'), false)
    }
    for (const badPath of ['/', '/v1', '/v1/', '/v1/../admin', '/v1/%2e%2e/admin', '/api/tags?q=1', '/api/delete', '/health', '//evil.com/v1/models']) {
      assert.equal(isAllowedLoopbackModelRequest(8080, badPath, 'GET'), false)
    }
    assert.equal(isAllowedLoopbackModelRequest(8080, '/v1/models', 'DELETE'), false)
    assert.equal(isAllowedLoopbackModelRequest(8080, '/v1/models', 'PUT'), false)
  })

  it('isAllowedCallbackPath strictly allows only the 6 MCP endpoints and shared-model v1 proxy routes', () => {
    assert.equal(isAllowedCallbackPath('/api/computer-use/mcp'), true)
    assert.equal(isAllowedCallbackPath('/api/agent-browser/mcp'), true)
    assert.equal(isAllowedCallbackPath('/api/web-search/mcp'), true)
    assert.equal(isAllowedCallbackPath('/api/cad/mcp'), true)
    assert.equal(isAllowedCallbackPath('/api/browser-bridge/mcp'), true)
    assert.equal(isAllowedCallbackPath('/api/connectors/mcp'), true)
    assert.equal(isAllowedCallbackPath('/api/shared-models/corp-llm/v1/models'), true)
    assert.equal(isAllowedCallbackPath('/api/shared-models/corp-llm/v1/chat/completions'), true)
    assert.equal(isAllowedCallbackPath('/api/shared-models/corp-llm/v1/responses?stream=true'), true)

    assert.equal(isAllowedCallbackPath('/api/admin/remote-access'), false)
    assert.equal(isAllowedCallbackPath('/api/auth/login'), false)
    assert.equal(isAllowedCallbackPath('/api/devices'), false)
    assert.equal(isAllowedCallbackPath('/api/shared-models'), false)
    assert.equal(isAllowedCallbackPath('/api/shared-models/corp-llm'), false)
    assert.equal(isAllowedCallbackPath('/api/shared-models/corp-llm/discover'), false)
    assert.equal(isAllowedCallbackPath('/api/shared-models/proxy/corp-llm/v1/chat/completions'), false)
    assert.equal(isAllowedCallbackPath('/api/connectors/mcp/../admin'), false)
    assert.equal(isAllowedCallbackPath('/api/connectors/mcp%2f..%2fadmin'), false)
  })

  it('rewriteTerminalAuthFrame injects local key on /api/terminals/, /desktop/stream, and /agents/sessions/ preserving cursor', () => {
    const localKey = 'local-open-terminal-secret-key'

    assert.equal(
      rewriteTerminalAuthFrame('/api/terminals/term-1', JSON.stringify({ type: 'auth', token: '' }), localKey),
      JSON.stringify({ type: 'auth', token: localKey }),
    )
    assert.equal(
      rewriteTerminalAuthFrame('/desktop/stream', JSON.stringify({ type: 'auth', token: '' }), localKey),
      JSON.stringify({ type: 'auth', token: localKey }),
    )
    const acpOut = rewriteTerminalAuthFrame(
      '/agents/sessions/sess-1/connect',
      JSON.stringify({ type: 'auth', token: '', cursor: 42 }),
      localKey,
    )
    assert.deepEqual(JSON.parse(acpOut), { type: 'auth', token: localKey, cursor: 42 })

    // Non-empty tokens, non-auth frames, unrelated paths, and invalid JSON remain untouched.
    const existing = JSON.stringify({ type: 'auth', token: 'already-set' })
    assert.equal(rewriteTerminalAuthFrame('/api/terminals/term-1', existing, localKey), existing)

    const inputMsg = JSON.stringify({ type: 'input', data: 'ls\n' })
    assert.equal(rewriteTerminalAuthFrame('/api/terminals/term-1', inputMsg, localKey), inputMsg)

    const emptyAuth = JSON.stringify({ type: 'auth', token: '' })
    assert.equal(rewriteTerminalAuthFrame('/other/ws', emptyAuth, localKey), emptyAuth)
    assert.equal(rewriteTerminalAuthFrame('/api/terminals/term-1', 'not-json', localKey), 'not-json')
  })

  it('parseTunnelEnvFile parses KEY=VALUE and quoted lines safely without executing code', () => {
    const parsed = parseTunnelEnvFile([
      '# comment line',
      '',
      'MOREHELM_HUB_URL=https://hub.example.com',
      'export MOREHELM_DEVICE_ID="dev-abc-123"',
      "CF_ACCESS_CLIENT_ID='cid-12345.access'",
      'CF_ACCESS_CLIENT_SECRET="csec-super=secret+val"',
      'INVALID LINE WITHOUT EQUALS',
      '$(rm -rf /)=ignored',
    ].join('\n'))

    assert.equal(parsed.MOREHELM_HUB_URL, 'https://hub.example.com')
    assert.equal(parsed.MOREHELM_DEVICE_ID, 'dev-abc-123')
    assert.equal(parsed.CF_ACCESS_CLIENT_ID, 'cid-12345.access')
    assert.equal(parsed.CF_ACCESS_CLIENT_SECRET, 'csec-super=secret+val')
    assert.equal(parsed['$(rm -rf /)'], undefined)

    // Review #6: single-quoted shell escapes ('\'') written by install.sh / install.ps1 decode cleanly.
    const quoted = parseTunnelEnvFile([
      "MOREHELM_TUNNEL_KEY_FILE='/Users/o'\\''brien/.morehelm/tunnel.key'",
      "CF_ACCESS_CLIENT_SECRET='sec'\\''ret'",
      'MOREHELM_HUB_URL="https://hub.example.com/\\"quoted\\""',
    ].join('\n'))
    assert.equal(quoted.MOREHELM_TUNNEL_KEY_FILE, "/Users/o'brien/.morehelm/tunnel.key")
    assert.equal(quoted.CF_ACCESS_CLIENT_SECRET, "sec'ret")
    assert.equal(quoted.MOREHELM_HUB_URL, 'https://hub.example.com/"quoted"')
  })

  it('chunkUtf8Text splits multibyte UTF-8 text cleanly without U+FFFD corruption', () => {
    const input = 'a'.repeat(14) + '🚀🔥日本語—end'
    const chunks = chunkUtf8Text(input, 16)
    assert.ok(chunks.length >= 2)
    for (const c of chunks) {
      assert.ok(Buffer.byteLength(c, 'utf8') <= 16)
      assert.equal(c.includes('\uFFFD'), false)
    }
    assert.equal(chunks.join(''), input)
  })

  it('startCallbackProxy forwards allowlisted paths with CF-Access headers, streams SSE, and blocks non-allowlisted paths with 403', async () => {
    const upstreamSeen: Array<{ url: string; cfId: string | undefined; cfSec: string | undefined; auth: string | undefined }> = []
    const upstream = http.createServer((req, res) => {
      upstreamSeen.push({
        url: req.url ?? '',
        cfId: req.headers['cf-access-client-id'] as string | undefined,
        cfSec: req.headers['cf-access-client-secret'] as string | undefined,
        auth: req.headers['authorization'] as string | undefined,
      })
      if (req.url === '/api/shared-models/demo/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"delta":"hi"}\n\n')
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upAddr = upstream.address()
    assert.ok(upAddr && typeof upAddr !== 'string')

    const proxy = await startCallbackProxy({
      hubUrl: `http://127.0.0.1:${upAddr.port}`,
      cfAccessClientId: 'id-abc.access',
      cfAccessClientSecret: 'secret-xyz',
    })
    try {
      assert.ok(proxy.port >= 1024 && proxy.port <= 65535)

      // Allowlisted MCP callback reaches upstream with CF-Access headers + agent Bearer preserved.
      const okRes = await fetch(`http://127.0.0.1:${proxy.port}/api/computer-use/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer run-grant-1' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      assert.equal(okRes.status, 200)
      assert.deepEqual(await okRes.json(), { ok: true })
      assert.equal(upstreamSeen.length, 1)
      assert.equal(upstreamSeen[0]?.cfId, 'id-abc.access')
      assert.equal(upstreamSeen[0]?.cfSec, 'secret-xyz')
      assert.equal(upstreamSeen[0]?.auth, 'Bearer run-grant-1')

      // Allowlisted shared-model SSE endpoint streams cleanly.
      const sseRes = await fetch(`http://127.0.0.1:${proxy.port}/api/shared-models/demo/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer run-grant-2' },
        body: JSON.stringify({ model: 'm1', stream: true }),
      })
      assert.equal(sseRes.status, 200)
      assert.match(await sseRes.text(), /\[DONE\]/)

      // Disallowed admin/auth/discover routes are rejected 403 locally and NEVER reach upstream.
      const denied1 = await fetch(`http://127.0.0.1:${proxy.port}/api/admin/remote-access`)
      assert.equal(denied1.status, 403)
      const denied2 = await fetch(`http://127.0.0.1:${proxy.port}/api/shared-models/demo/discover`, {
        method: 'POST',
      })
      assert.equal(denied2.status, 403)
      assert.equal(upstreamSeen.length, 2)
    } finally {
      await proxy.close()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  })

  it('startCallbackProxy aborts upstream on mid-SSE client disconnect, resolves close() with active SSE, and rejects oversize bodies (413)', async () => {
    let upstreamAborted = false
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"chunk":1}\n\n')
      req.on('close', () => {
        upstreamAborted = true
      })
      // Intentionally keep stream open indefinitely.
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upAddr = upstream.address()
    assert.ok(upAddr && typeof upAddr !== 'string')

    const proxy = await startCallbackProxy({
      hubUrl: `http://127.0.0.1:${upAddr.port}`,
      cfAccessClientId: 'id.access',
      cfAccessClientSecret: 'sec',
      maxBodyBytes: 64,
    })
    try {
      // Review #8: oversize request body returns 413 cleanly.
      const bigRes = await fetch(`http://127.0.0.1:${proxy.port}/api/computer-use/mcp`, {
        method: 'POST',
        body: 'x'.repeat(256),
      })
      assert.equal(bigRes.status, 413)

      // Review #2: destroying client mid-SSE aborts the upstream request promptly.
      const req1 = http.request({
        host: '127.0.0.1',
        port: proxy.port,
        path: '/api/shared-models/demo/v1/chat/completions',
        method: 'POST',
      })
      req1.end('{}')
      await new Promise<void>((resolve, reject) => {
        req1.on('response', (res1) => {
          res1.once('data', () => {
            req1.destroy()
            resolve()
          })
        })
        req1.on('error', reject)
      })
      const deadline = Date.now() + 1000
      while (!upstreamAborted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(upstreamAborted, true, 'expected upstream SSE request to abort when client disconnects')

      // Review #3: proxy.close() resolves promptly even while an SSE stream is actively open.
      const req2 = http.request({
        host: '127.0.0.1',
        port: proxy.port,
        path: '/api/shared-models/demo/v1/chat/completions',
        method: 'POST',
      })
      req2.on('error', () => {})
      req2.end('{}')
      await new Promise<void>((resolve) => {
        req2.on('response', (res2) => {
          res2.once('data', () => resolve())
        })
      })
      const closeStart = Date.now()
      await Promise.race([
        proxy.close(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('proxy.close() hung on active SSE')), 1000)),
      ])
      assert.ok(Date.now() - closeStart < 1000)
      req2.destroy()
    } finally {
      await proxy.close().catch(() => {})
      upstream.closeAllConnections?.()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  })

  it('createNodeTunnelClient validates port, strips sec-websocket-*, closes local WS on 1006/multibyte reason & 4004, and reconnects on watchdog timeout', async () => {
    // Review #10: invalid openTerminalPort throws synchronously.
    assert.throws(
      () =>
        createNodeTunnelClient({
          hubUrl: 'http://127.0.0.1:8787',
          deviceId: 'dev-1',
          tunnelToken: 'tok-1',
          openTerminalPort: Number.NaN,
        }),
      /openTerminalPort/i,
    )
    assert.throws(
      () =>
        createNodeTunnelClient({
          hubUrl: 'http://127.0.0.1:8787',
          deviceId: 'dev-1',
          tunnelToken: 'tok-1',
          openTerminalPort: 70000,
        }),
      /openTerminalPort/i,
    )

    // Mock local Open Terminal WS server tracking connections and close events.
    const localSrv = http.createServer()
    const localWss = new WebSocketServer({ server: localSrv })
    let localClosedCount = 0
    localWss.on('connection', (lws) => {
      lws.on('close', () => {
        localClosedCount += 1
      })
    })
    await new Promise<void>((resolve) => localSrv.listen(0, '127.0.0.1', resolve))
    const localPort = (localSrv.address() as { port: number }).port

    // Mock Hub WS server controlling frames and testing watchdog silence.
    const hubSrv = http.createServer()
    const hubWss = new WebSocketServer({ server: hubSrv })
    let hubConnCount = 0
    let activeHubWs: InstanceType<typeof WebSocketServer>['clients'] extends Set<infer T> ? T | null : never = null
    const hubReceived: Array<Record<string, unknown>> = []
    hubWss.on('connection', (hws) => {
      hubConnCount += 1
      activeHubWs = hws
      hws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
        hubReceived.push(msg)
        // Intentionally do NOT reply to `ping` so the watchdog triggers!
      })
    })
    await new Promise<void>((resolve) => hubSrv.listen(0, '127.0.0.1', resolve))
    const hubPort = (hubSrv.address() as { port: number }).port

    const client = createNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${hubPort}`,
      deviceId: 'dev-unit-1',
      tunnelToken: 'tok-unit-1',
      openTerminalPort: localPort,
      openTerminalKey: 'local-k',
      backoffMs: [25],
      pausedBackoffRangeMs: [25, 35],
      watchdogMs: 250,
      logger: () => {},
    })
    try {
      await client.start()
      const wait = async (fn: () => boolean, ms = 1500) => {
        const end = Date.now() + ms
        while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 15))
        assert.equal(fn(), true, 'wait timed out')
      }
      await wait(() => hubConnCount === 1 && hubReceived.some((m) => m.type === 'hello'))

      // Review #6: ws_open carrying injected sec-websocket-key still connects cleanly!
      activeHubWs!.send(
        JSON.stringify({
          type: 'ws_open',
          id: 's-1',
          path: '/api/terminals/t1',
          headers: { 'sec-websocket-key': 'injected-bad-key', 'x-custom': 'ok' },
        }),
      )
      await wait(() => hubReceived.some((m) => m.type === 'ws_opened' && m.id === 's-1'))

      // Review #1: Hub ws_close with invalid WHATWG code 1006 AND >123 UTF-8 byte reason MUST still close localWs!
      activeHubWs!.send(
        JSON.stringify({
          type: 'ws_close',
          id: 's-1',
          code: 1006,
          reason: 'é'.repeat(80),
        }),
      )
      await wait(() => localClosedCount === 1)

      // Open a second local WS, then have Hub close tunnel with 4004 -> cleanupSessionResources MUST close localWs!
      activeHubWs!.send(JSON.stringify({ type: 'ws_open', id: 's-2', path: '/api/terminals/t2' }))
      await wait(() => hubReceived.some((m) => m.type === 'ws_opened' && m.id === 's-2'))
      activeHubWs!.close(4004, 'paused')
      await wait(() => localClosedCount === 2)

      // Client reconnects after 4004 pause -> connection #2 opens, then silent Hub triggers watchdog -> connection #3!
      await wait(() => hubConnCount >= 2)
      await wait(() => hubConnCount >= 3, 2000)
    } finally {
      await client.stop()
      for (const c of hubWss.clients) c.terminate()
      for (const c of localWss.clients) c.terminate()
      await new Promise<void>((resolve) => hubWss.close(() => resolve()))
      await new Promise<void>((resolve) => localWss.close(() => resolve()))
      await new Promise<void>((resolve) => hubSrv.close(() => resolve()))
      await new Promise<void>((resolve) => localSrv.close(() => resolve()))
    }
  })

  it('a model server that is slow to start answering is not cut off by the fetch header timeout', async (t) => {
    // Node's own fetch gives up after 300 s without headers, while the hub waits
    // 10 minutes for a model. Shorten fetch's limit so the test doesn't take as long.
    // Where `.1` is only a Dispatcher1Wrapper (Node 26), the Agent fetch uses
    // sits at `.2`. Elsewhere `.1` is the Agent, even if `.2` also exists.
    const dispatcherV1 = Symbol.for('undici.globalDispatcher.1')
    const dispatcherV2 = Symbol.for('undici.globalDispatcher.2')
    await fetch('data:,')
    type Dispatcher = { constructor: new (arg: unknown) => never }
    const globals = globalThis as unknown as Record<symbol, Dispatcher>
    const originalV1 = globals[dispatcherV1]!
    const originalV2 = globals[dispatcherV2]
    const wrapped = originalV1.constructor.name === 'Dispatcher1Wrapper'
    const short = { headersTimeout: 300, bodyTimeout: 300 }
    if (wrapped) {
      const agent = new originalV2!.constructor(short)
      globals[dispatcherV2] = agent
      globals[dispatcherV1] = new originalV1.constructor(agent)
    } else {
      globals[dispatcherV1] = new originalV1.constructor(short)
    }

    const seen: Array<{ url?: string; auth?: string; body: string }> = []
    const model = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        seen.push({ url: req.url, auth: req.headers.authorization, body })
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end('data: finally\n\n')
        }, 2500)
      })
    })
    let port = 0
    for (const candidate of [1234, 8888, 11434, 8000, 8080]) {
      const ok = await new Promise<boolean>((resolve) => {
        model.once('error', () => resolve(false))
        model.listen(candidate, '127.0.0.1', () => resolve(true))
      })
      if (ok) {
        port = candidate
        break
      }
    }
    await assert.rejects(fetch(`http://127.0.0.1:${port}/probe`), 'fetch must now give up early')
    seen.length = 0

    const hubSrv = http.createServer()
    const hubWss = new WebSocketServer({ server: hubSrv })
    const frames: Array<Record<string, unknown>> = []
    hubWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
        frames.push(msg)
        if (msg.type !== 'hello') return
        ws.send(
          JSON.stringify({
            type: 'http_req_head', id: 'm-1', method: 'POST', path: '/v1/chat/completions',
            headers: { 'content-type': 'application/json' }, hasBody: true,
            targetPort: port, upstreamBearer: 'model-key',
          }),
        )
        ws.send(JSON.stringify({ type: 'http_req_chunk', id: 'm-1', dataBase64: Buffer.from('{"a":1}').toString('base64') }))
        ws.send(JSON.stringify({ type: 'http_req_end', id: 'm-1' }))
      })
    })
    await new Promise<void>((resolve) => hubSrv.listen(0, '127.0.0.1', resolve))
    const client = createNodeTunnelClient({
      hubUrl: `http://127.0.0.1:${(hubSrv.address() as { port: number }).port}`,
      deviceId: 'dev-slow',
      tunnelToken: 'tok-slow',
      openTerminalPort: 18080,
      logger: () => {},
    })
    try {
      if (!port) return t.skip('every model port is in use on this machine')
      await client.start()
      const done = () => frames.find((f) => f.type === 'http_res_end' || f.type === 'http_res_err')
      const end = Date.now() + 8000
      while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 25))
      assert.equal(done()?.type, 'http_res_end', JSON.stringify(done()))
      assert.deepEqual(seen, [{ url: '/v1/chat/completions', auth: 'Bearer model-key', body: '{"a":1}' }])
      const text = frames
        .filter((f) => f.type === 'http_res_chunk')
        .map((f) => Buffer.from(String(f.dataBase64), 'base64').toString('utf8'))
        .join('')
      assert.equal(text, 'data: finally\n\n')
    } finally {
      globals[dispatcherV1] = originalV1
      if (wrapped) globals[dispatcherV2] = originalV2!
      await client.stop()
      for (const c of hubWss.clients) c.terminate()
      hubWss.close()
      hubSrv.close()
      model.close()
    }
  })
})
