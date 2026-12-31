import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  chunkUtf8Text,
  isAllowedCallbackPath,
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
})
