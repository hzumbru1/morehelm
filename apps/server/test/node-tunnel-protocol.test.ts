import { describe, expect, it } from 'vitest'
import {
  NODE_TUNNEL_CHUNK_RAW_BYTES,
  NODE_TUNNEL_CLOSE_PAUSED,
  NODE_TUNNEL_CLOSE_REPLACED,
  NODE_TUNNEL_CLOSE_REVOKED,
  NODE_TUNNEL_MAX_INFLIGHT_HTTP,
  NODE_TUNNEL_MAX_OPEN_WS,
  NODE_TUNNEL_MAX_WS_MESSAGE_BYTES,
  NODE_TUNNEL_MAX_WS_PAYLOAD_BYTES,
  NODE_TUNNEL_PROTOCOL_VERSION,
  chunkBuffer,
  generateTunnelSecret,
  hashTunnelSecret,
  isAllowedCallbackProxyPath,
  isSafeRelativeTunnelPath,
  parseHubToNodeFrame,
  parseNodeToHubFrame,
  verifyTunnelSecret,
} from '../src/device/node-tunnel-protocol.js'

describe('node-tunnel-protocol', () => {
  it('exports protocol bounds and distinct close codes', () => {
    expect(NODE_TUNNEL_PROTOCOL_VERSION).toBe(2)
    expect(NODE_TUNNEL_MAX_WS_PAYLOAD_BYTES).toBe(2 * 1024 * 1024)
    expect(NODE_TUNNEL_CHUNK_RAW_BYTES).toBe(256 * 1024)
    expect(NODE_TUNNEL_MAX_WS_MESSAGE_BYTES).toBe(16 * 1024 * 1024)
    expect(NODE_TUNNEL_MAX_INFLIGHT_HTTP).toBe(64)
    expect(NODE_TUNNEL_MAX_OPEN_WS).toBe(32)
    expect(NODE_TUNNEL_CLOSE_REPLACED).toBe(4001)
    expect(NODE_TUNNEL_CLOSE_REVOKED).toBe(4003)
    expect(NODE_TUNNEL_CLOSE_PAUSED).toBe(4004)
  })

  it('parses valid node->hub frames and rejects malformed frames', () => {
    expect(
      parseNodeToHubFrame(
        JSON.stringify({
          type: 'hello',
          version: 1,
          platform: 'win32',
          hostname: 'workstation',
          callbackProxyPort: 54321,
        }),
      ),
    ).toEqual({
      type: 'hello',
      version: 1,
      platform: 'win32',
      hostname: 'workstation',
      callbackProxyPort: 54321,
    })

    // Privileged/out-of-range callbackProxyPort is dropped instead of trusted.
    expect(
      parseNodeToHubFrame(
        JSON.stringify({
          type: 'hello',
          version: 1,
          platform: 'darwin',
          hostname: 'mac',
          callbackProxyPort: 80,
        }),
      ),
    ).toEqual({
      type: 'hello',
      version: 1,
      platform: 'darwin',
      hostname: 'mac',
    })

    expect(parseNodeToHubFrame(JSON.stringify({ type: 'ping', ts: 123 }))).toEqual({
      type: 'ping',
      ts: 123,
    })
    expect(parseNodeToHubFrame(JSON.stringify({ type: 'pong', ts: 456 }))).toEqual({
      type: 'pong',
      ts: 456,
    })
    expect(
      parseNodeToHubFrame(
        JSON.stringify({
          type: 'http_res_head',
          id: 'req-1',
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    ).toEqual({
      type: 'http_res_head',
      id: 'req-1',
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    expect(
      parseNodeToHubFrame(
        JSON.stringify({ type: 'http_res_chunk', id: 'req-1', dataBase64: 'YWJj' }),
      ),
    ).toEqual({ type: 'http_res_chunk', id: 'req-1', dataBase64: 'YWJj' })
    expect(parseNodeToHubFrame(JSON.stringify({ type: 'http_res_end', id: 'req-1' }))).toEqual({
      type: 'http_res_end',
      id: 'req-1',
    })
    expect(
      parseNodeToHubFrame(
        JSON.stringify({
          type: 'http_res_err',
          id: 'req-1',
          code: 'ECONNREFUSED',
          message: 'refused',
        }),
      ),
    ).toEqual({
      type: 'http_res_err',
      id: 'req-1',
      code: 'ECONNREFUSED',
      message: 'refused',
    })
    expect(
      parseNodeToHubFrame(
        JSON.stringify({ type: 'ws_data', id: 'ws-1', binary: true, data: 'AA==', fin: false }),
      ),
    ).toEqual({ type: 'ws_data', id: 'ws-1', binary: true, data: 'AA==', fin: false })
    expect(
      parseNodeToHubFrame(
        JSON.stringify({ type: 'ws_close', id: 'ws-1', code: 1000, reason: 'done' }),
      ),
    ).toEqual({ type: 'ws_close', id: 'ws-1', code: 1000, reason: 'done' })

    expect(parseNodeToHubFrame('not json')).toBeNull()
    expect(parseNodeToHubFrame(JSON.stringify({ type: 'hello', version: 2 }))).toEqual({
      type: 'hello',
      version: 2,
    })
    expect(parseNodeToHubFrame(JSON.stringify({ type: 'hello', version: 99 }))).toBeNull()
    expect(parseNodeToHubFrame(JSON.stringify({ type: 'unknown' }))).toBeNull()
    expect(parseNodeToHubFrame(JSON.stringify({ type: 'http_res_head', id: '', status: 999 }))).toBeNull()
    // Review #1: 1xx statuses throw RangeError in undici Response(); invalid header names/non-Latin1 values throw TypeError.
    expect(
      parseNodeToHubFrame(JSON.stringify({ type: 'http_res_head', id: 'req-101', status: 101, headers: {} })),
    ).toBeNull()
    expect(
      parseNodeToHubFrame(
        JSON.stringify({
          type: 'http_res_head',
          id: 'req-hdr',
          status: 200,
          headers: {
            'content-type': 'application/json',
            ':pseudo': 'bad',
            'bad name': 'bad',
            'x-latin1': 'café',
            'x-nonlatin1': '日本語',
            'x-emoji': '🚀',
          },
        }),
      ),
    ).toEqual({
      type: 'http_res_head',
      id: 'req-hdr',
      status: 200,
      headers: { 'content-type': 'application/json', 'x-latin1': 'café' },
    })
  })

  it('parses valid hub->node frames and rejects unsafe paths', () => {
    expect(
      parseHubToNodeFrame(
        JSON.stringify({
          type: 'http_req_head',
          id: 'req-2',
          method: 'POST',
          path: '/files/write',
          headers: { 'content-type': 'application/json' },
          hasBody: true,
        }),
      ),
    ).toEqual({
      type: 'http_req_head',
      id: 'req-2',
      method: 'POST',
      path: '/files/write',
      headers: { 'content-type': 'application/json' },
      hasBody: true,
    })
    expect(
      parseHubToNodeFrame(
        JSON.stringify({
          type: 'http_req_head',
          id: 'req-bad',
          method: 'GET',
          path: 'http://169.254.169.254/latest',
          headers: {},
          hasBody: false,
        }),
      ),
    ).toBeNull()
    expect(
      parseHubToNodeFrame(
        JSON.stringify({
          type: 'ws_open',
          id: 'ws-2',
          path: '/api/terminals/abc',
          headers: {},
        }),
      ),
    ).toEqual({
      type: 'ws_open',
      id: 'ws-2',
      path: '/api/terminals/abc',
      headers: {},
    })
  })

  it('validates safe relative tunnel paths and strict CF Access callback allowlist', () => {
    expect(isSafeRelativeTunnelPath('/agents')).toBe(true)
    expect(isSafeRelativeTunnelPath('/files/read?path=%2Ftmp%2Fa.txt')).toBe(true)
    expect(isSafeRelativeTunnelPath('')).toBe(false)
    expect(isSafeRelativeTunnelPath('agents')).toBe(false)
    expect(isSafeRelativeTunnelPath('http://evil.example/x')).toBe(false)
    expect(isSafeRelativeTunnelPath('//evil.example/x')).toBe(false)
    expect(isSafeRelativeTunnelPath('/../etc/passwd')).toBe(false)
    expect(isSafeRelativeTunnelPath('/files/../../etc/passwd')).toBe(false)
    expect(isSafeRelativeTunnelPath('/agents\r\nX-Injected: 1')).toBe(false)
    expect(isSafeRelativeTunnelPath('/agents\0x')).toBe(false)

    expect(isAllowedCallbackProxyPath('/api/computer-use/mcp')).toBe(true)
    expect(isAllowedCallbackProxyPath('/api/agent-browser/mcp')).toBe(true)
    expect(isAllowedCallbackProxyPath('/api/web-search/mcp')).toBe(true)
    expect(isAllowedCallbackProxyPath('/api/cad/mcp')).toBe(true)
    expect(isAllowedCallbackProxyPath('/api/browser-bridge/mcp')).toBe(true)
    expect(isAllowedCallbackProxyPath('/api/connectors/mcp')).toBe(true)
    expect(isAllowedCallbackProxyPath('/api/shared-models/my-model/v1/models')).toBe(true)
    expect(isAllowedCallbackProxyPath('/api/shared-models/my-model/v1/chat/completions')).toBe(true)
    expect(isAllowedCallbackProxyPath('/api/shared-models/my-model/v1/responses')).toBe(true)

    expect(isAllowedCallbackProxyPath('/api/shared-models')).toBe(false)
    expect(isAllowedCallbackProxyPath('/api/shared-models/my-model')).toBe(false)
    expect(isAllowedCallbackProxyPath('/api/shared-models/my-model/discover')).toBe(false)
    expect(isAllowedCallbackProxyPath('/api/shared-models/proxy/my-model/v1/chat/completions')).toBe(false)
    expect(isAllowedCallbackProxyPath('/api/admin/remote-access')).toBe(false)
    expect(isAllowedCallbackProxyPath('/api/auth/login')).toBe(false)
    expect(isAllowedCallbackProxyPath('/api/devices')).toBe(false)
    expect(isAllowedCallbackProxyPath('/api/connectors/mcp/../admin')).toBe(false)
    expect(isAllowedCallbackProxyPath('/api/connectors/mcp%2f..%2fadmin')).toBe(false)
    expect(isAllowedCallbackProxyPath('/api/shared-models/my-model/v1/../../admin')).toBe(false)
  })

  it('chunks large buffers into <= 256 KiB slices and verifies hashed secrets in constant time', () => {
    const raw = Buffer.alloc(600 * 1024, 0xab)
    const chunks = chunkBuffer(raw)
    expect(chunks.length).toBe(3)
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(NODE_TUNNEL_CHUNK_RAW_BYTES)
    }
    expect(Buffer.concat(chunks).equals(raw)).toBe(true)

    const { token, hash } = generateTunnelSecret()
    expect(token.length).toBeGreaterThanOrEqual(40)
    expect(hash).toMatch(/^[a-f0-9]{64}$/)
    expect(hashTunnelSecret(token)).toBe(hash)
    expect(verifyTunnelSecret(token, hash)).toBe(true)
    expect(verifyTunnelSecret(token + 'x', hash)).toBe(false)
    expect(verifyTunnelSecret(token, 'not-hex')).toBe(false)
  })
})
