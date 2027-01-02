/**
 * Allowlist, validation, and per-device telemetry helpers for the tunneled
 * loopback model channel (`nodeTunnels.fetch(..., { targetPort, stream })`).
 */
import type { DeviceTunnelTelemetry } from '@morehelm/shared'
import type WebSocket from 'ws'

export interface TunnelFetchOptions {
  method?: string
  headers?: Record<string, string>
  body?: string | Uint8Array | Buffer
  timeoutMs?: number
  signal?: AbortSignal
  discardResponseBody?: boolean
  maxResponseBytes?: number | ((contentType: string) => number | 'discard')
  /** Forward to an allowlisted loopback model-server port (8080/8888/11434/1234/8000) instead of Open Terminal. */
  targetPort?: number
  /** Stream the response body incrementally via ReadableStream (for SSE model completions). */
  stream?: boolean
  /** Hub-supplied Bearer secret forwarded ONLY for `targetPort` requests (never injects open-terminal.key). */
  upstreamBearer?: string
}

export interface NodeTunnelConnectionSummary {
  connected: boolean
  connectedAt: string
  platform: string | null
  hostname: string | null
  protocolVersion: number
  clientVersion: string | null
  supportsLoopbackModels: boolean
  hasCallbackProxy: boolean
}

export interface NodeTunnelMetrics {
  connected: number
  connectCount: number
  reconnectCount: number
  disconnectCount: number
}

export interface NodeTunnelManager {
  registerConnection(
    deviceId: string,
    orgId: string,
    ownerUserId: string,
    socket: WebSocket,
  ): { generation: number }
  /**
   * Changes whenever a disconnect or drain runs, even with nothing connected.
   * Read it before authorizing a pending socket and again right before
   * {@link registerConnection}: a different value means the check may be stale.
   */
  admissionEpoch(): number
  isConnected(deviceId: string): boolean
  getCallbackProxyPort(deviceId: string): number | null
  getConnectionSummary(deviceId: string): NodeTunnelConnectionSummary | null
  getDeviceTelemetry(deviceId: string): DeviceTunnelTelemetry | null
  getMetrics(): NodeTunnelMetrics
  fetch(deviceId: string, pathname: string, options?: TunnelFetchOptions): Promise<Response>
  openWebSocket(
    deviceId: string,
    path: string,
    options: { what: string; timeoutMs: number; headers?: Record<string, string> },
  ): Promise<WebSocket>
  disconnectDevice(deviceId: string, closeCode?: number, reason?: string): boolean
  disconnectUser(orgId: string, userId: string, closeCode?: number, reason?: string): number
  closeAllConnections(closeCode?: number, reason?: string): void
  disposeAll(closeCode?: number, reason?: string): void
}

/**
 * Local model-server ports reachable over the tunnel loopback model channel:
 * llama.cpp / Basalt (8080, 8888), Ollama (11434), LM Studio (1234), vLLM (8000).
 */
export const NODE_TUNNEL_LOOPBACK_MODEL_PORTS = [8080, 8888, 11434, 1234, 8000] as const

export type LoopbackModelPort = (typeof NODE_TUNNEL_LOOPBACK_MODEL_PORTS)[number]

/** Exact message surfaced when a device still runs a v1 tunnel client. */
export const NODE_TUNNEL_OUTDATED_MESSAGE =
  "Update this computer's MoreHelm tunnel: re-run the installer command"

const LOOPBACK_MODEL_PORT_SET = new Set<number>(NODE_TUNNEL_LOOPBACK_MODEL_PORTS)
const LOOPBACK_MODEL_EXACT_PATHS = new Set([
  '/api/tags',
  '/api/show',
  '/api/capabilities',
  '/api/inference/loaded-models',
])
const LOOPBACK_MODEL_METHODS = new Set(['GET', 'POST', 'HEAD'])

export function isLoopbackModelPort(port: unknown): port is LoopbackModelPort {
  return typeof port === 'number' && Number.isInteger(port) && LOOPBACK_MODEL_PORT_SET.has(port)
}

export function isAllowedLoopbackModelMethod(method: string): boolean {
  return LOOPBACK_MODEL_METHODS.has(method.toUpperCase())
}

/**
 * Strict path allowlist for the loopback model channel:
 * - `/v1/...` (query string permitted)
 * - exactly one of LOOPBACK_MODEL_EXACT_PATHS (no query string)
 * Rejects scheme/host, `//`, `\`, control chars, `.` / `..`, and percent-encoded
 * dots/slashes/NUL (`%2e`, `%2f`, `%5c`, `%00`).
 */
export function isAllowedLoopbackModelPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 8192) return false
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) return false
  if (/[\x00-\x1f\x7f\\]/.test(rawPath)) return false
  const q = rawPath.indexOf('?')
  const pathname = q === -1 ? rawPath : rawPath.slice(0, q)
  if (/%(?:2e|2f|5c|00)/i.test(pathname)) return false
  if (pathname.split('/').some((seg) => seg === '.' || seg === '..')) return false
  try {
    const decoded = decodeURIComponent(pathname)
    if (decoded.includes('\\') || decoded.split('/').some((seg) => seg === '.' || seg === '..')) {
      return false
    }
  } catch {
    return false
  }
  if (LOOPBACK_MODEL_EXACT_PATHS.has(pathname)) return q === -1
  return pathname.startsWith('/v1/') && pathname.length > 4
}

/** Validate an optional hub-supplied Bearer secret for a loopback model server. */
export function isValidUpstreamBearer(token: unknown): token is string {
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    token.length <= 4096 &&
    !/[\x00-\x1f\x7f]/.test(token)
  )
}

export interface StoredDeviceTunnelTelemetry {
  lastConnectedAt: string | null
  lastDisconnectedAt: string | null
  lastDisconnectCode: number | null
  lastDisconnectReason: string | null
  lastHeartbeatAt: string | null
  platform: string | null
  hostname: string | null
  protocolVersion: number | null
  clientVersion: string | null
  capabilities: string[]
}

export function createEmptyTunnelTelemetry(): StoredDeviceTunnelTelemetry {
  return {
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    lastDisconnectCode: null,
    lastDisconnectReason: null,
    lastHeartbeatAt: null,
    platform: null,
    hostname: null,
    protocolVersion: null,
    clientVersion: null,
    capabilities: [],
  }
}

export function toPublicTunnelTelemetry(
  connected: boolean,
  stored: StoredDeviceTunnelTelemetry,
): DeviceTunnelTelemetry {
  return {
    connected,
    lastConnectedAt: stored.lastConnectedAt,
    lastDisconnectedAt: stored.lastDisconnectedAt,
    lastDisconnectCode: stored.lastDisconnectCode,
    lastDisconnectReason: stored.lastDisconnectReason,
    lastHeartbeatAt: stored.lastHeartbeatAt,
    platform: stored.platform,
    hostname: stored.hostname,
    protocolVersion: stored.protocolVersion,
    clientVersion: stored.clientVersion,
    supportsLoopbackModels:
      (stored.protocolVersion ?? 1) >= 2 && stored.capabilities.includes('loopback-model'),
  }
}

export class NodeTunnelTelemetryStore {
  private readonly byDevice = new Map<string, StoredDeviceTunnelTelemetry>()
  private connectCount = 0
  private reconnectCount = 0
  private disconnectCount = 0

  private getOrCreate(deviceId: string): StoredDeviceTunnelTelemetry {
    let rec = this.byDevice.get(deviceId)
    if (!rec) {
      rec = createEmptyTunnelTelemetry()
      this.byDevice.set(deviceId, rec)
    }
    return rec
  }

  recordConnect(deviceId: string, connectedAt: string): void {
    const isReconnect = this.byDevice.has(deviceId)
    this.connectCount += 1
    if (isReconnect) this.reconnectCount += 1
    const rec = this.getOrCreate(deviceId)
    rec.lastConnectedAt = connectedAt
  }

  recordActivity(
    deviceId: string,
    update: {
      lastHeartbeatAt: string | null
      platform: string | null
      hostname: string | null
      protocolVersion: number
      clientVersion: string | null
      capabilities: string[]
    },
  ): void {
    const rec = this.getOrCreate(deviceId)
    if (update.lastHeartbeatAt) rec.lastHeartbeatAt = update.lastHeartbeatAt
    if (update.platform) rec.platform = update.platform
    if (update.hostname) rec.hostname = update.hostname
    rec.protocolVersion = update.protocolVersion
    if (update.clientVersion) rec.clientVersion = update.clientVersion
    if (update.capabilities.length > 0 || update.protocolVersion >= 2) {
      rec.capabilities = [...update.capabilities]
    }
  }

  recordDisconnect(deviceId: string, code: number, reason: string): void {
    this.disconnectCount += 1
    const rec = this.getOrCreate(deviceId)
    rec.lastDisconnectedAt = new Date().toISOString()
    rec.lastDisconnectCode = code
    rec.lastDisconnectReason = reason.slice(0, 256)
  }

  getCounters(): { connectCount: number; reconnectCount: number; disconnectCount: number } {
    return {
      connectCount: this.connectCount,
      reconnectCount: this.reconnectCount,
      disconnectCount: this.disconnectCount,
    }
  }

  get(deviceId: string, connected: boolean): DeviceTunnelTelemetry | null {
    const rec = this.byDevice.get(deviceId)
    return rec ? toPublicTunnelTelemetry(connected, rec) : null
  }
}

export function validateLoopbackFetchTarget(
  pathname: string,
  method: string,
  targetPort: number | undefined,
  upstreamBearer: string | undefined,
  conn: { protocolVersion: number; capabilities: string[] },
): { kind: 'bad_request' | 'upstream'; message: string; status?: number; causeCode?: string } | null {
  if (targetPort === undefined) {
    if (upstreamBearer !== undefined) {
      return { kind: 'bad_request', message: 'upstreamBearer is only allowed with targetPort' }
    }
    return null
  }
  if (!isLoopbackModelPort(targetPort)) {
    return { kind: 'bad_request', message: `loopback model port ${String(targetPort)} is not allowed` }
  }
  if (!isAllowedLoopbackModelMethod(method)) {
    return { kind: 'bad_request', message: `HTTP method ${method} is not allowed on loopback model channel` }
  }
  if (!isAllowedLoopbackModelPath(pathname)) {
    return { kind: 'bad_request', message: 'loopback model request path is not allowed' }
  }
  if (upstreamBearer !== undefined && !isValidUpstreamBearer(upstreamBearer)) {
    return { kind: 'bad_request', message: 'invalid upstreamBearer value' }
  }
  if (conn.protocolVersion < 2 || !conn.capabilities.includes('loopback-model')) {
    return {
      kind: 'upstream',
      message: NODE_TUNNEL_OUTDATED_MESSAGE,
      status: 426,
      causeCode: 'TUNNEL_OUTDATED',
    }
  }
  return null
}
