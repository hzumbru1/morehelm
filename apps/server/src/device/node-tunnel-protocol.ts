/**
 * Multiplexed outbound reverse-tunnel protocol (v1) shared by Hub and Node.
 *
 * All payloads stay strictly chunked (<= 256 KiB raw per frame) underneath the
 * 2 MiB WebSocket frame limit so large .mcpb uploads, 4K Live Desktop frames,
 * and large ACP outputs never trigger WebSocket 1009 tunnel teardowns.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  isAllowedLoopbackModelMethod,
  isAllowedLoopbackModelPath,
  isLoopbackModelPort,
  isValidUpstreamBearer,
} from './node-tunnel-loopback.js'

export const NODE_TUNNEL_PROTOCOL_VERSION = 2
export const NODE_TUNNEL_MIN_PROTOCOL_VERSION = 1
export const NODE_TUNNEL_MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024
export const NODE_TUNNEL_CHUNK_RAW_BYTES = 256 * 1024
export const NODE_TUNNEL_MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024
export const NODE_TUNNEL_MAX_INFLIGHT_HTTP = 64
export const NODE_TUNNEL_MAX_OPEN_WS = 32

/** Superseded by a newer live tunnel connection for the same deviceId. */
export const NODE_TUNNEL_CLOSE_REPLACED = 4001
/** Permanently revoked (device deleted, token rotated, or owner offboarded). */
export const NODE_TUNNEL_CLOSE_REVOKED = 4003
/** Temporarily paused (device disconnected in UI or owner must accept terms). */
export const NODE_TUNNEL_CLOSE_PAUSED = 4004

/** Strict `tunnel://<deviceId>` URI scheme stored in devices.config_json. */
export const TUNNEL_BASE_URL_RE = /^tunnel:\/\/([A-Za-z0-9_-]{8,64})$/

/** Exact allowlist of hub callback paths permitted through a node's CF Access forwarder. */
export const NODE_TUNNEL_CALLBACK_PATH_PREFIXES = [
  '/api/computer-use/mcp',
  '/api/agent-browser/mcp',
  '/api/web-search/mcp',
  '/api/cad/mcp',
  '/api/browser-bridge/mcp',
  '/api/connectors/mcp',
] as const

const SHARED_MODEL_CALLBACK_PATH_RE =
  /^\/api\/shared-models\/[A-Za-z0-9._-]{1,64}\/v1\/(?:models|chat\/completions|responses)$/
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/
const HTTP_HEADER_VALUE_LATIN1_RE = /^[\t\x20-\x7e\x80-\xff]*$/

const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
const ALLOWED_HTTP_ERR_CODES = new Set(['ECONNREFUSED', 'TIMEOUT', 'BAD_PATH', 'UPSTREAM'])
const SHA256_HEX_RE = /^[a-f0-9]{64}$/

export type TunnelHttpErrorCode = 'ECONNREFUSED' | 'TIMEOUT' | 'BAD_PATH' | 'UPSTREAM'

export type HubToNodeFrame =
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number }
  | {
      type: 'http_req_head'
      id: string
      method: string
      path: string
      headers: Record<string, string>
      hasBody: boolean
      targetPort?: number
      upstreamBearer?: string
    }
  | { type: 'http_req_chunk'; id: string; dataBase64: string }
  | { type: 'http_req_end'; id: string }
  | { type: 'http_cancel'; id: string }
  | { type: 'ws_open'; id: string; path: string; headers?: Record<string, string> }
  | { type: 'ws_data'; id: string; binary: boolean; data: string; fin: boolean }
  | { type: 'ws_close'; id: string; code: number; reason: string }

export type NodeToHubFrame =
  | {
      type: 'hello'
      version: 1 | 2
      platform?: string
      hostname?: string
      callbackProxyPort?: number
      clientVersion?: string
      capabilities?: string[]
    }
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number }
  | { type: 'http_res_head'; id: string; status: number; headers: Record<string, string> }
  | { type: 'http_res_chunk'; id: string; dataBase64: string }
  | { type: 'http_res_end'; id: string }
  | { type: 'http_res_err'; id: string; code: TunnelHttpErrorCode; message: string }
  | { type: 'ws_opened'; id: string }
  | { type: 'ws_open_err'; id: string; status?: number; message: string }
  | { type: 'ws_data'; id: string; binary: boolean; data: string; fin: boolean }
  | { type: 'ws_close'; id: string; code: number; reason: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asNonEmptyId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null
}

function asStringHeaders(value: unknown): Record<string, string> | null {
  if (value === undefined) return {}
  if (!isRecord(value)) return null
  const out: Record<string, string> = {}
  let count = 0
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') continue
    const key = k.trim().toLowerCase()
    if (!key || key.length > 128 || !HTTP_HEADER_NAME_RE.test(key)) continue
    if (!HTTP_HEADER_VALUE_LATIN1_RE.test(v)) continue
    out[key] = v
    count += 1
    if (count >= 128) break
  }
  return out
}

export function extractTunnelDeviceId(baseUrl: string): string | null {
  const match = TUNNEL_BASE_URL_RE.exec(baseUrl)
  return match?.[1] ?? null
}

export function formatTunnelBaseUrl(deviceId: string): string {
  return `tunnel://${deviceId}`
}

/** Strict relative path check for local Open Terminal forwarding (no scheme/host/traversal/CRLF). */
export function isSafeRelativeTunnelPath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 128 * 1024) return false
  if (!path.startsWith('/') || path.startsWith('//')) return false
  if (/[\r\n\0\\]/.test(path)) return false
  const pathname = path.split('?')[0] ?? ''
  const segments = pathname.split('/')
  if (segments.some((seg) => seg === '..')) return false
  try {
    const decoded = decodeURIComponent(pathname)
    if (decoded.includes('\\') || decoded.split('/').some((seg) => seg === '..')) return false
  } catch {
    return false
  }
  return true
}

/** Strict allowlist for loopback Cloudflare Access agent callback forwarding. */
export function isAllowedCallbackProxyPath(rawPath: string): boolean {
  if (!isSafeRelativeTunnelPath(rawPath)) return false
  const pathname = rawPath.split('?')[0] ?? ''
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return false
  }
  if (decoded.startsWith('//') || decoded.includes('\\')) return false
  if (decoded.split('/').some((seg) => seg === '..' || seg === '.')) return false
  if (SHARED_MODEL_CALLBACK_PATH_RE.test(decoded)) return true
  for (const prefix of NODE_TUNNEL_CALLBACK_PATH_PREFIXES) {
    if (decoded === prefix) return true
  }
  return false
}

export function parseNodeToHubFrame(raw: string): NodeToHubFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return null

  switch (parsed.type) {
    case 'hello': {
      if (parsed.version !== 1 && parsed.version !== NODE_TUNNEL_PROTOCOL_VERSION) return null
      const frame: Extract<NodeToHubFrame, { type: 'hello' }> = {
        type: 'hello',
        version: parsed.version as 1 | 2,
      }
      if (typeof parsed.platform === 'string' && parsed.platform.length <= 32) {
        frame.platform = parsed.platform
      }
      if (typeof parsed.hostname === 'string' && parsed.hostname.length <= 128) {
        frame.hostname = parsed.hostname
      }
      if (
        typeof parsed.callbackProxyPort === 'number' &&
        Number.isInteger(parsed.callbackProxyPort) &&
        parsed.callbackProxyPort >= 1024 &&
        parsed.callbackProxyPort <= 65535
      ) {
        frame.callbackProxyPort = parsed.callbackProxyPort
      }
      if (typeof parsed.clientVersion === 'string' && parsed.clientVersion.length > 0 && parsed.clientVersion.length <= 64) {
        frame.clientVersion = parsed.clientVersion
      }
      if (Array.isArray(parsed.capabilities)) {
        const caps: string[] = []
        for (const item of parsed.capabilities) {
          if (typeof item === 'string' && item.length > 0 && item.length <= 64) {
            caps.push(item)
            if (caps.length >= 16) break
          }
        }
        frame.capabilities = caps
      }
      return frame
    }
    case 'ping':
    case 'pong': {
      if (typeof parsed.ts !== 'number' || !Number.isFinite(parsed.ts)) return null
      return { type: parsed.type, ts: parsed.ts }
    }
    case 'http_res_head': {
      const id = asNonEmptyId(parsed.id)
      const headers = asStringHeaders(parsed.headers)
      if (
        !id ||
        !headers ||
        typeof parsed.status !== 'number' ||
        !Number.isInteger(parsed.status) ||
        parsed.status < 200 ||
        parsed.status > 599
      ) {
        return null
      }
      return { type: 'http_res_head', id, status: parsed.status, headers }
    }
    case 'http_res_chunk': {
      const id = asNonEmptyId(parsed.id)
      if (!id || typeof parsed.dataBase64 !== 'string') return null
      return { type: 'http_res_chunk', id, dataBase64: parsed.dataBase64 }
    }
    case 'http_res_end': {
      const id = asNonEmptyId(parsed.id)
      return id ? { type: 'http_res_end', id } : null
    }
    case 'http_res_err': {
      const id = asNonEmptyId(parsed.id)
      if (
        !id ||
        typeof parsed.code !== 'string' ||
        !ALLOWED_HTTP_ERR_CODES.has(parsed.code) ||
        typeof parsed.message !== 'string'
      ) {
        return null
      }
      return {
        type: 'http_res_err',
        id,
        code: parsed.code as TunnelHttpErrorCode,
        message: parsed.message.slice(0, 1000),
      }
    }
    case 'ws_opened': {
      const id = asNonEmptyId(parsed.id)
      return id ? { type: 'ws_opened', id } : null
    }
    case 'ws_open_err': {
      const id = asNonEmptyId(parsed.id)
      if (!id || typeof parsed.message !== 'string') return null
      const frame: Extract<NodeToHubFrame, { type: 'ws_open_err' }> = {
        type: 'ws_open_err',
        id,
        message: parsed.message.slice(0, 1000),
      }
      if (
        typeof parsed.status === 'number' &&
        Number.isInteger(parsed.status) &&
        parsed.status >= 100 &&
        parsed.status <= 599
      ) {
        frame.status = parsed.status
      }
      return frame
    }
    case 'ws_data': {
      const id = asNonEmptyId(parsed.id)
      if (
        !id ||
        typeof parsed.binary !== 'boolean' ||
        typeof parsed.data !== 'string' ||
        typeof parsed.fin !== 'boolean'
      ) {
        return null
      }
      return { type: 'ws_data', id, binary: parsed.binary, data: parsed.data, fin: parsed.fin }
    }
    case 'ws_close': {
      const id = asNonEmptyId(parsed.id)
      if (!id || typeof parsed.code !== 'number' || !Number.isInteger(parsed.code)) return null
      const reason = typeof parsed.reason === 'string' ? parsed.reason.slice(0, 256) : ''
      return { type: 'ws_close', id, code: parsed.code, reason }
    }
    default:
      return null
  }
}

export function parseHubToNodeFrame(raw: string): HubToNodeFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return null

  switch (parsed.type) {
    case 'ping':
    case 'pong': {
      if (typeof parsed.ts !== 'number' || !Number.isFinite(parsed.ts)) return null
      return { type: parsed.type, ts: parsed.ts }
    }
    case 'http_req_head': {
      const id = asNonEmptyId(parsed.id)
      const headers = asStringHeaders(parsed.headers)
      if (
        !id ||
        !headers ||
        typeof parsed.method !== 'string' ||
        !ALLOWED_HTTP_METHODS.has(parsed.method.toUpperCase()) ||
        typeof parsed.path !== 'string' ||
        !isSafeRelativeTunnelPath(parsed.path) ||
        typeof parsed.hasBody !== 'boolean'
      ) {
        return null
      }
      const method = parsed.method.toUpperCase()
      const frame: Extract<HubToNodeFrame, { type: 'http_req_head' }> = {
        type: 'http_req_head',
        id,
        method,
        path: parsed.path,
        headers,
        hasBody: parsed.hasBody,
      }
      if (parsed.targetPort !== undefined) {
        if (
          !isLoopbackModelPort(parsed.targetPort) ||
          !isAllowedLoopbackModelMethod(method) ||
          !isAllowedLoopbackModelPath(parsed.path)
        ) {
          return null
        }
        frame.targetPort = parsed.targetPort
      }
      if (parsed.upstreamBearer !== undefined) {
        if (frame.targetPort === undefined || !isValidUpstreamBearer(parsed.upstreamBearer)) {
          return null
        }
        frame.upstreamBearer = parsed.upstreamBearer
      }
      return frame
    }
    case 'http_req_chunk': {
      const id = asNonEmptyId(parsed.id)
      if (!id || typeof parsed.dataBase64 !== 'string') return null
      return { type: 'http_req_chunk', id, dataBase64: parsed.dataBase64 }
    }
    case 'http_req_end':
    case 'http_cancel': {
      const id = asNonEmptyId(parsed.id)
      return id ? { type: parsed.type, id } : null
    }
    case 'ws_open': {
      const id = asNonEmptyId(parsed.id)
      const headers = asStringHeaders(parsed.headers)
      if (
        !id ||
        !headers ||
        typeof parsed.path !== 'string' ||
        !isSafeRelativeTunnelPath(parsed.path)
      ) {
        return null
      }
      return { type: 'ws_open', id, path: parsed.path, headers }
    }
    case 'ws_data': {
      const id = asNonEmptyId(parsed.id)
      if (
        !id ||
        typeof parsed.binary !== 'boolean' ||
        typeof parsed.data !== 'string' ||
        typeof parsed.fin !== 'boolean'
      ) {
        return null
      }
      return { type: 'ws_data', id, binary: parsed.binary, data: parsed.data, fin: parsed.fin }
    }
    case 'ws_close': {
      const id = asNonEmptyId(parsed.id)
      if (!id || typeof parsed.code !== 'number' || !Number.isInteger(parsed.code)) return null
      const reason = typeof parsed.reason === 'string' ? parsed.reason.slice(0, 256) : ''
      return { type: 'ws_close', id, code: parsed.code, reason }
    }
    default:
      return null
  }
}

export function chunkBuffer(buf: Buffer, chunkSize: number = NODE_TUNNEL_CHUNK_RAW_BYTES): Buffer[] {
  if (buf.length === 0) return []
  const chunks: Buffer[] = []
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    chunks.push(buf.subarray(offset, Math.min(buf.length, offset + chunkSize)))
  }
  return chunks
}

export function hashTunnelSecret(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function verifyTunnelSecret(token: string, expectedHashHex: string): boolean {
  if (typeof token !== 'string' || token.length < 16) return false
  if (typeof expectedHashHex !== 'string' || !SHA256_HEX_RE.test(expectedHashHex)) return false
  const actual = Buffer.from(hashTunnelSecret(token), 'hex')
  const expected = Buffer.from(expectedHashHex, 'hex')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

export function generateTunnelSecret(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url')
  return { token, hash: hashTunnelSecret(token) }
}
