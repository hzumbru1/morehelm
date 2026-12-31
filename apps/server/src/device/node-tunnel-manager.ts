/**
 * Hub-side connection registry and multiplexed HTTP/WebSocket dispatcher for
 * outbound reverse-tunnel nodes (`GET /api/nodes/tunnel`).
 *
 * Each connected device gets a monotonic generation token so a rapid reconnect
 * atomically replaces an older zombie socket without the old socket's `close`
 * callback evicting the newer live tunnel.
 */
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { OpenTerminalRequestError } from './open-terminal.js'
import {
  NODE_TUNNEL_CHUNK_RAW_BYTES,
  NODE_TUNNEL_CLOSE_REPLACED,
  NODE_TUNNEL_MAX_INFLIGHT_HTTP,
  NODE_TUNNEL_MAX_OPEN_WS,
  chunkBuffer,
  isSafeRelativeTunnelPath,
  parseNodeToHubFrame,
  type HubToNodeFrame,
} from './node-tunnel-protocol.js'
import {
  decodeWsRawMessage,
  dispatchNodeToHubFrame,
  type PendingHttpRequest,
  type TunnelConnectionState,
} from './node-tunnel-stream.js'

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000
const MAX_HTTP_REQ_BODY_BYTES = 26 * 1024 * 1024

const activeManagers = new Set<NodeTunnelManager>()

export function findConnectedNodeTunnelManager(deviceId: string): NodeTunnelManager | null {
  for (const manager of activeManagers) {
    if (manager.isConnected(deviceId)) return manager
  }
  return null
}

export function isAnyNodeTunnelConnected(deviceId: string): boolean {
  return findConnectedNodeTunnelManager(deviceId) !== null
}

export function resolveAgentCallbackOrigin(
  hubOrigin: string | undefined,
  remoteConfig: { transport?: 'direct' | 'tunnel'; deviceId?: string } | undefined,
  nodeTunnels?: NodeTunnelManager,
): { origin: string | undefined; viaTunnelCallbackProxy: boolean } {
  if (remoteConfig?.transport === 'tunnel' && remoteConfig.deviceId) {
    const manager = nodeTunnels ?? findConnectedNodeTunnelManager(remoteConfig.deviceId)
    const port = manager?.getCallbackProxyPort(remoteConfig.deviceId) ?? null
    if (port !== null) {
      return { origin: `http://127.0.0.1:${port}`, viaTunnelCallbackProxy: true }
    }
  }
  return { origin: hubOrigin, viaTunnelCallbackProxy: false }
}

export function fetchViaNodeTunnel(
  deviceId: string,
  pathname: string,
  query: Record<string, string> | undefined,
  options: TunnelFetchOptions,
): Promise<Response> {
  const tunnelUrl = new URL(pathname, 'http://tunnel.local/')
  for (const [name, value] of Object.entries(query ?? {})) tunnelUrl.searchParams.set(name, value)
  const manager = findConnectedNodeTunnelManager(deviceId)
  if (!manager) {
    return Promise.reject(
      new OpenTerminalRequestError(
        'upstream',
        'open-terminal is unreachable: device tunnel is offline',
        undefined,
        true,
        'ECONNREFUSED',
      ),
    )
  }
  return manager.fetch(deviceId, `${tunnelUrl.pathname}${tunnelUrl.search}`, options)
}

export function openWebSocketViaNodeTunnel(
  deviceId: string,
  wsUrl: string,
  options: { what: string; timeoutMs: number; headers?: Record<string, string> },
): Promise<WebSocket> {
  const parsedWs = new URL(wsUrl)
  const manager = findConnectedNodeTunnelManager(deviceId)
  if (!manager) {
    return Promise.reject(
      new OpenTerminalRequestError(
        'upstream',
        `open-terminal is unreachable: device tunnel is offline (${options.what})`,
        undefined,
        true,
        'ECONNREFUSED',
      ),
    )
  }
  return manager.openWebSocket(deviceId, `${parsedWs.pathname}${parsedWs.search}`, options)
}

export interface TunnelFetchOptions {
  method?: string
  headers?: Record<string, string>
  body?: string | Uint8Array | Buffer
  timeoutMs?: number
  signal?: AbortSignal
  discardResponseBody?: boolean
  maxResponseBytes?: number | ((contentType: string) => number | 'discard')
}

export interface NodeTunnelConnectionSummary {
  connected: boolean
  connectedAt: string
  platform: string | null
  hostname: string | null
  hasCallbackProxy: boolean
}

export interface NodeTunnelManager {
  registerConnection(
    deviceId: string,
    orgId: string,
    ownerUserId: string,
    socket: WebSocket,
  ): { generation: number }
  isConnected(deviceId: string): boolean
  getCallbackProxyPort(deviceId: string): number | null
  getConnectionSummary(deviceId: string): NodeTunnelConnectionSummary | null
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

export function createNodeTunnelManager(options?: {
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
}): NodeTunnelManager {
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  const heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
  const connections = new Map<string, TunnelConnectionState>()
  let nextGeneration = 1

  const sendFrame = (conn: TunnelConnectionState, frame: HubToNodeFrame): boolean => {
    if (conn.socket.readyState !== WebSocket.OPEN) return false
    try {
      conn.socket.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  const teardownConnection = (
    conn: TunnelConnectionState,
    closeCode: number,
    reason: string,
    closeSocket: boolean,
  ): void => {
    if (connections.get(conn.deviceId)?.generation === conn.generation) {
      connections.delete(conn.deviceId)
    }
    const err = new OpenTerminalRequestError(
      'upstream',
      `open-terminal is unreachable: tunnel disconnected (${reason})`,
      undefined,
      true,
      'ECONNRESET',
    )
    for (const pending of conn.httpRequests.values()) {
      if (pending.settled) continue
      pending.settled = true
      clearTimeout(pending.timer)
      pending.cleanupAbort?.()
      pending.reject(err)
    }
    conn.httpRequests.clear()

    for (const opening of conn.wsOpens.values()) {
      if (opening.settled) continue
      opening.settled = true
      clearTimeout(opening.timer)
      opening.reject(err)
    }
    conn.wsOpens.clear()

    for (const stream of [...conn.wsStreams.values()]) {
      stream.handleRemoteClose(1006, reason)
    }
    conn.wsStreams.clear()

    if (closeSocket && conn.socket.readyState !== WebSocket.CLOSED) {
      try {
        conn.socket.close(closeCode, reason.slice(0, 120))
      } catch {
        try {
          conn.socket.terminate()
        } catch {
          // Already closed.
        }
      }
    }
  }

  const heartbeatTimer = setInterval(() => {
    const now = Date.now()
    for (const conn of [...connections.values()]) {
      if (now - conn.lastActivityAt > heartbeatTimeoutMs) {
        teardownConnection(conn, 1001, 'heartbeat timeout', true)
        continue
      }
      sendFrame(conn, { type: 'ping', ts: now })
      try {
        if (conn.socket.readyState === WebSocket.OPEN) conn.socket.ping()
      } catch {
        // Ignore ping errors; close handler cleans up.
      }
    }
  }, heartbeatIntervalMs)
  heartbeatTimer.unref()

  const manager: NodeTunnelManager = {
    registerConnection(deviceId, orgId, ownerUserId, socket) {
      const generation = nextGeneration++
      const existing = connections.get(deviceId)
      const conn: TunnelConnectionState = {
        deviceId,
        orgId,
        ownerUserId,
        generation,
        socket,
        connectedAt: new Date().toISOString(),
        lastActivityAt: Date.now(),
        platform: null,
        hostname: null,
        callbackProxyPort: null,
        httpRequests: new Map(),
        wsOpens: new Map(),
        wsStreams: new Map(),
      }
      connections.set(deviceId, conn)
      if (existing) {
        teardownConnection(existing, NODE_TUNNEL_CLOSE_REPLACED, 'replaced', true)
      }

      socket.on('pong', () => {
        conn.lastActivityAt = Date.now()
      })
      socket.on('message', (raw) => {
        const text = decodeWsRawMessage(raw)
        if (text === null) {
          teardownConnection(conn, 1009, 'frame too large', true)
          return
        }
        try {
          const frame = parseNodeToHubFrame(text)
          if (frame) dispatchNodeToHubFrame(conn, frame, sendFrame)
        } catch {
          teardownConnection(conn, 1002, 'malformed tunnel frame', true)
        }
      })
      socket.on('close', (_code, reason) => {
        const text = reason?.length ? reason.toString('utf8') : 'socket closed'
        teardownConnection(conn, 1000, text, false)
      })
      socket.on('error', (err) => {
        const isTooBig = (err as { code?: string })?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
        // When ws rejects a > maxPayload frame, let ws flush its own 1009 close frame without calling terminate().
        teardownConnection(conn, isTooBig ? 1009 : 1006, isTooBig ? 'frame too large' : 'socket error', !isTooBig)
      })
      return { generation }
    },

    isConnected(deviceId) {
      const conn = connections.get(deviceId)
      return Boolean(conn && conn.socket.readyState === WebSocket.OPEN)
    },

    getCallbackProxyPort(deviceId) {
      const conn = connections.get(deviceId)
      if (!conn || conn.socket.readyState !== WebSocket.OPEN) return null
      return conn.callbackProxyPort
    },

    getConnectionSummary(deviceId) {
      const conn = connections.get(deviceId)
      if (!conn || conn.socket.readyState !== WebSocket.OPEN) return null
      return {
        connected: true,
        connectedAt: conn.connectedAt,
        platform: conn.platform,
        hostname: conn.hostname,
        hasCallbackProxy: conn.callbackProxyPort !== null,
      }
    },

    fetch(deviceId, pathname, fetchOpts = {}) {
      if (fetchOpts.signal?.aborted) {
        return Promise.reject(
          new OpenTerminalRequestError(
            'upstream',
            'open-terminal is unreachable: request aborted',
            undefined,
            true,
          ),
        )
      }
      if (!isSafeRelativeTunnelPath(pathname)) {
        return Promise.reject(
          new OpenTerminalRequestError('bad_request', 'invalid tunnel request path'),
        )
      }
      const conn = connections.get(deviceId)
      if (!conn || conn.socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(
          new OpenTerminalRequestError(
            'upstream',
            'open-terminal is unreachable: device tunnel is offline',
            undefined,
            true,
            'ECONNREFUSED',
          ),
        )
      }
      if (conn.httpRequests.size >= NODE_TUNNEL_MAX_INFLIGHT_HTTP) {
        return Promise.reject(
          new OpenTerminalRequestError(
            'upstream',
            'open-terminal tunnel has too many concurrent requests',
            503,
            false,
          ),
        )
      }

      const bodyBuf =
        fetchOpts.body === undefined
          ? null
          : typeof fetchOpts.body === 'string'
            ? Buffer.from(fetchOpts.body, 'utf8')
            : Buffer.isBuffer(fetchOpts.body)
              ? fetchOpts.body
              : Buffer.from(fetchOpts.body)
      if (bodyBuf && bodyBuf.length > MAX_HTTP_REQ_BODY_BYTES) {
        return Promise.reject(
          new OpenTerminalRequestError(
            'too_large',
            'open-terminal request body exceeds tunnel limit',
            413,
          ),
        )
      }

      const reqId = randomUUID()
      const timeoutMs = fetchOpts.timeoutMs ?? 10_000
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(fetchOpts.headers ?? {})) {
        if (k.toLowerCase() === 'authorization') continue
        headers[k] = v
      }

      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          const entry = conn.httpRequests.get(reqId)
          if (!entry || entry.settled) return
          entry.settled = true
          entry.cleanupAbort?.()
          conn.httpRequests.delete(reqId)
          sendFrame(conn, { type: 'http_cancel', id: reqId })
          reject(
            new OpenTerminalRequestError(
              'upstream',
              `open-terminal is unreachable: tunnel request timed out after ${timeoutMs} ms`,
              undefined,
              true,
              'ETIMEDOUT',
            ),
          )
        }, timeoutMs)

        let cleanupAbort: (() => void) | undefined
        if (fetchOpts.signal) {
          const onAbort = () => {
            const entry = conn.httpRequests.get(reqId)
            if (!entry || entry.settled) return
            entry.settled = true
            clearTimeout(entry.timer)
            conn.httpRequests.delete(reqId)
            sendFrame(conn, { type: 'http_cancel', id: reqId })
            reject(
              new OpenTerminalRequestError(
                'upstream',
                'open-terminal is unreachable: request aborted',
                undefined,
                true,
              ),
            )
          }
          fetchOpts.signal.addEventListener('abort', onAbort, { once: true })
          cleanupAbort = () => fetchOpts.signal?.removeEventListener('abort', onAbort)
        }

        const pending: PendingHttpRequest = {
          id: reqId,
          status: null,
          headers: {},
          chunks: [],
          totalBytes: 0,
          limitBytes: 10 * 1024 * 1024,
          discardResponseBody: Boolean(fetchOpts.discardResponseBody),
          maxResponseBytes: fetchOpts.maxResponseBytes ?? 10 * 1024 * 1024,
          settled: false,
          timer,
          cleanupAbort,
          resolve,
          reject,
        }
        conn.httpRequests.set(reqId, pending)

        const failSend = () => {
          pending.settled = true
          clearTimeout(timer)
          cleanupAbort?.()
          conn.httpRequests.delete(reqId)
          reject(
            new OpenTerminalRequestError(
              'upstream',
              'open-terminal is unreachable: tunnel disconnected',
              undefined,
              true,
              'ECONNRESET',
            ),
          )
        }
        const hasBody = Boolean(bodyBuf && bodyBuf.length > 0)
        if (
          !sendFrame(conn, {
            type: 'http_req_head',
            id: reqId,
            method: (fetchOpts.method ?? 'GET').toUpperCase(),
            path: pathname,
            headers,
            hasBody,
          })
        ) {
          failSend()
          return
        }
        if (hasBody && bodyBuf) {
          for (const chunk of chunkBuffer(bodyBuf, NODE_TUNNEL_CHUNK_RAW_BYTES)) {
            if (
              !sendFrame(conn, {
                type: 'http_req_chunk',
                id: reqId,
                dataBase64: chunk.toString('base64'),
              })
            ) {
              failSend()
              return
            }
          }
          if (!sendFrame(conn, { type: 'http_req_end', id: reqId })) {
            failSend()
            return
          }
        }
      })
    },

    openWebSocket(deviceId, path, wsOpts) {
      if (!isSafeRelativeTunnelPath(path)) {
        return Promise.reject(
          new OpenTerminalRequestError('bad_request', 'invalid tunnel websocket path'),
        )
      }
      const conn = connections.get(deviceId)
      if (!conn || conn.socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(
          new OpenTerminalRequestError(
            'upstream',
            `open-terminal is unreachable: device tunnel is offline (${wsOpts.what})`,
            undefined,
            true,
            'ECONNREFUSED',
          ),
        )
      }
      if (conn.wsStreams.size + conn.wsOpens.size >= NODE_TUNNEL_MAX_OPEN_WS) {
        return Promise.reject(
          new OpenTerminalRequestError('upstream', 'open-terminal tunnel stream limit reached', 503),
        )
      }
      const streamId = randomUUID()
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(wsOpts.headers ?? {})) {
        if (k.toLowerCase() === 'authorization') continue
        headers[k] = v
      }

      return new Promise<WebSocket>((resolve, reject) => {
        const timer = setTimeout(() => {
          const entry = conn.wsOpens.get(streamId)
          if (!entry || entry.settled) return
          entry.settled = true
          conn.wsOpens.delete(streamId)
          sendFrame(conn, { type: 'ws_close', id: streamId, code: 1000, reason: 'open timeout' })
          reject(
            new OpenTerminalRequestError(
              'upstream',
              `open-terminal did not open the ${wsOpts.what} within ${wsOpts.timeoutMs} ms`,
              undefined,
              true,
              'ETIMEDOUT',
            ),
          )
        }, wsOpts.timeoutMs)

        conn.wsOpens.set(streamId, {
          id: streamId,
          what: wsOpts.what,
          settled: false,
          timer,
          resolve,
          reject,
        })
        if (!sendFrame(conn, { type: 'ws_open', id: streamId, path, headers })) {
          clearTimeout(timer)
          conn.wsOpens.delete(streamId)
          reject(
            new OpenTerminalRequestError(
              'upstream',
              `open-terminal is unreachable: tunnel disconnected (${wsOpts.what})`,
              undefined,
              true,
              'ECONNRESET',
            ),
          )
        }
      })
    },

    disconnectDevice(deviceId, closeCode = 1000, reason = 'disconnected') {
      const conn = connections.get(deviceId)
      if (!conn) return false
      teardownConnection(conn, closeCode, reason, true)
      return true
    },

    disconnectUser(orgId, userId, closeCode = 4003, reason = 'member offboarded') {
      let count = 0
      for (const conn of [...connections.values()]) {
        if (conn.orgId === orgId && conn.ownerUserId === userId) {
          teardownConnection(conn, closeCode, reason, true)
          count += 1
        }
      }
      return count
    },

    closeAllConnections(closeCode = 1001, reason = 'backup restore') {
      for (const conn of [...connections.values()]) {
        teardownConnection(conn, closeCode, reason, true)
      }
    },

    disposeAll(closeCode = 1001, reason = 'shutdown') {
      activeManagers.delete(manager)
      clearInterval(heartbeatTimer)
      for (const conn of [...connections.values()]) {
        teardownConnection(conn, closeCode, reason, true)
      }
    },
  }
  activeManagers.add(manager)
  return manager
}
