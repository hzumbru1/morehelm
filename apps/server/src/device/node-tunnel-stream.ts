/**
 * Virtual multiplexed WebSocket handle and frame dispatcher carried over a
 * node's outbound tunnel. Keeps `node-tunnel-manager.ts` focused on connection
 * registry, heartbeat, and outbound dispatch cleanly under the 600-line budget.
 */
import { EventEmitter } from 'node:events'
import WebSocket, { type RawData } from 'ws'
import { OpenTerminalRequestError } from './open-terminal.js'
import {
  NODE_TUNNEL_CHUNK_RAW_BYTES,
  NODE_TUNNEL_MAX_WS_MESSAGE_BYTES,
  NODE_TUNNEL_MAX_WS_PAYLOAD_BYTES,
  chunkBuffer,
  type HubToNodeFrame,
  type NodeToHubFrame,
} from './node-tunnel-protocol.js'

const MAX_STREAM_OUTBOUND_BUFFERED_BYTES = 4 * 1024 * 1024
const MAX_ERROR_RESPONSE_BYTES = 64 * 1024

export function decodeWsRawMessage(raw: RawData): string | null {
  const byteLen =
    typeof raw === 'string'
      ? Buffer.byteLength(raw, 'utf8')
      : Buffer.isBuffer(raw)
        ? raw.length
        : raw instanceof ArrayBuffer
          ? raw.byteLength
          : Array.isArray(raw)
            ? raw.reduce((sum, b) => sum + b.length, 0)
            : 0
  if (byteLen > NODE_TUNNEL_MAX_WS_PAYLOAD_BYTES) return null
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8')
  return Buffer.from(raw).toString('utf8')
}

export function chunkUtf8Text(
  text: string,
  maxBytes: number = NODE_TUNNEL_CHUNK_RAW_BYTES,
): string[] {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return [text]
  const out: string[] = []
  let offset = 0
  while (offset < buf.length) {
    let end = Math.min(offset + maxBytes, buf.length)
    if (end < buf.length) {
      // Step back over UTF-8 continuation bytes (10xxxxxx) so every chunk ends on a code-point boundary.
      while (end > offset && (buf[end]! & 0xc0) === 0x80) end -= 1
    }
    if (end === offset) end = Math.min(offset + maxBytes, buf.length)
    out.push(buf.subarray(offset, end).toString('utf8'))
    offset = end
  }
  return out
}

export interface PendingHttpRequest {
  id: string
  status: number | null
  headers: Record<string, string>
  chunks: Buffer[]
  totalBytes: number
  limitBytes: number | 'discard'
  discardResponseBody: boolean
  maxResponseBytes: number | ((contentType: string) => number | 'discard')
  settled: boolean
  timer: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
  resolve: (res: Response) => void
  reject: (err: Error) => void
}

export interface PendingWsOpen {
  id: string
  what: string
  settled: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: (ws: WebSocket) => void
  reject: (err: Error) => void
}

export interface TunnelConnectionState {
  deviceId: string
  orgId: string
  ownerUserId: string
  generation: number
  socket: WebSocket
  connectedAt: string
  lastActivityAt: number
  platform: string | null
  hostname: string | null
  callbackProxyPort: number | null
  httpRequests: Map<string, PendingHttpRequest>
  wsOpens: Map<string, PendingWsOpen>
  wsStreams: Map<string, VirtualTunnelWebSocket>
}

export class VirtualTunnelWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  private readonly rxChunks: Buffer[] = []
  private rxBytes = 0
  private rxBinary = false

  constructor(
    private readonly streamId: string,
    private readonly sendToTunnel: (frame: HubToNodeFrame) => boolean,
    private readonly getTunnelBufferedAmount: () => number,
    private readonly onClosed: (id: string) => void,
  ) {
    super()
  }

  get bufferedAmount(): number {
    return this.getTunnelBufferedAmount()
  }

  send(data: string | Buffer | ArrayBuffer | ArrayBufferView, cb?: (err?: Error) => void): void {
    if (this.readyState !== WebSocket.OPEN) {
      cb?.(new Error('tunnel stream is not open'))
      return
    }
    if (this.getTunnelBufferedAmount() > MAX_STREAM_OUTBOUND_BUFFERED_BYTES) {
      this.terminate()
      cb?.(new Error('tunnel stream backpressure limit exceeded'))
      return
    }
    const isBinary = typeof data !== 'string'
    if (isBinary) {
      const rawBuf = Buffer.isBuffer(data)
        ? data
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : Buffer.from(data)
      const slices =
        rawBuf.length === 0 ? [Buffer.alloc(0)] : chunkBuffer(rawBuf, NODE_TUNNEL_CHUNK_RAW_BYTES)
      for (let i = 0; i < slices.length; i += 1) {
        const ok = this.sendToTunnel({
          type: 'ws_data',
          id: this.streamId,
          binary: true,
          data: slices[i]!.toString('base64'),
          fin: i === slices.length - 1,
        })
        if (!ok) {
          this.handleRemoteClose(1006, 'tunnel disconnected')
          cb?.(new Error('tunnel disconnected'))
          return
        }
      }
      cb?.()
      return
    }
    const textSlices = chunkUtf8Text(data, NODE_TUNNEL_CHUNK_RAW_BYTES)
    for (let i = 0; i < textSlices.length; i += 1) {
      const ok = this.sendToTunnel({
        type: 'ws_data',
        id: this.streamId,
        binary: false,
        data: textSlices[i]!,
        fin: i === textSlices.length - 1,
      })
      if (!ok) {
        this.handleRemoteClose(1006, 'tunnel disconnected')
        cb?.(new Error('tunnel disconnected'))
        return
      }
    }
    cb?.()
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState !== WebSocket.OPEN && this.readyState !== WebSocket.CONNECTING) return
    this.readyState = WebSocket.CLOSING
    this.sendToTunnel({
      type: 'ws_close',
      id: this.streamId,
      code,
      reason: String(reason).slice(0, 123),
    })
    this.finishClose(code, String(reason))
  }

  terminate(): void {
    if (this.readyState === WebSocket.CLOSED) return
    this.sendToTunnel({ type: 'ws_close', id: this.streamId, code: 1006, reason: 'terminated' })
    this.finishClose(1006, 'terminated')
  }

  handleRemoteData(binary: boolean, data: string, fin: boolean): void {
    if (this.readyState !== WebSocket.OPEN) return
    if (this.rxChunks.length === 0) this.rxBinary = binary
    const piece = binary ? Buffer.from(data, 'base64') : Buffer.from(data, 'utf8')
    this.rxBytes += piece.length
    if (this.rxBytes > NODE_TUNNEL_MAX_WS_MESSAGE_BYTES) {
      this.rxChunks.length = 0
      this.rxBytes = 0
      this.close(1009, 'stream message too large')
      return
    }
    this.rxChunks.push(piece)
    if (!fin) return
    const full = this.rxChunks.length === 1 ? this.rxChunks[0]! : Buffer.concat(this.rxChunks)
    this.rxChunks.length = 0
    this.rxBytes = 0
    this.emit('message', full, this.rxBinary)
  }

  handleRemoteClose(code: number, reason: string): void {
    this.finishClose(code, reason)
  }

  private finishClose(code: number, reason: string): void {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    this.rxChunks.length = 0
    this.rxBytes = 0
    this.onClosed(this.streamId)
    this.emit('close', code, Buffer.from(reason, 'utf8'))
  }
}

export function dispatchNodeToHubFrame(
  conn: TunnelConnectionState,
  frame: NodeToHubFrame,
  sendFrame: (c: TunnelConnectionState, f: HubToNodeFrame) => boolean,
): void {
  conn.lastActivityAt = Date.now()
  switch (frame.type) {
    case 'hello':
      conn.platform = frame.platform ?? null
      conn.hostname = frame.hostname ?? null
      conn.callbackProxyPort = frame.callbackProxyPort ?? null
      return
    case 'ping':
      sendFrame(conn, { type: 'pong', ts: frame.ts })
      return
    case 'pong':
      return
    case 'http_res_head': {
      const pending = conn.httpRequests.get(frame.id)
      if (!pending || pending.settled) return
      pending.status = frame.status
      pending.headers = frame.headers
      if (frame.status < 200 || frame.status >= 300) {
        pending.limitBytes = MAX_ERROR_RESPONSE_BYTES
      } else if (pending.discardResponseBody) {
        pending.limitBytes = 'discard'
      } else {
        const ct = frame.headers['content-type'] ?? ''
        pending.limitBytes =
          typeof pending.maxResponseBytes === 'function'
            ? pending.maxResponseBytes(ct)
            : pending.maxResponseBytes
      }
      return
    }
    case 'http_res_chunk': {
      const pending = conn.httpRequests.get(frame.id)
      if (!pending || pending.settled || pending.status === null) return
      if (pending.limitBytes === 'discard') return
      const chunk = Buffer.from(frame.dataBase64, 'base64')
      pending.totalBytes += chunk.length
      if (pending.totalBytes > pending.limitBytes) {
        pending.settled = true
        clearTimeout(pending.timer)
        pending.cleanupAbort?.()
        conn.httpRequests.delete(frame.id)
        sendFrame(conn, { type: 'http_cancel', id: frame.id })
        if (pending.status >= 300 && pending.status <= 599) {
          pending.resolve(new Response(null, { status: pending.status }))
        } else {
          pending.reject(
            new OpenTerminalRequestError(
              'too_large',
              `open-terminal response exceeded ${pending.limitBytes} byte limit`,
              pending.status,
            ),
          )
        }
        return
      }
      pending.chunks.push(chunk)
      return
    }
    case 'http_res_end': {
      const pending = conn.httpRequests.get(frame.id)
      if (!pending || pending.settled) return
      pending.settled = true
      clearTimeout(pending.timer)
      pending.cleanupAbort?.()
      conn.httpRequests.delete(frame.id)
      const status = pending.status ?? 502
      const body =
        pending.limitBytes === 'discard' || status === 204 || status === 205 || status === 304
          ? null
          : Buffer.concat(pending.chunks)
      try {
        pending.resolve(new Response(body, { status, headers: pending.headers }))
      } catch (err) {
        pending.reject(
          new OpenTerminalRequestError(
            'upstream',
            `open-terminal returned an invalid HTTP response: ${err instanceof Error ? err.message : 'invalid response'}`,
            status,
          ),
        )
      }
      return
    }
    case 'http_res_err': {
      const pending = conn.httpRequests.get(frame.id)
      if (!pending || pending.settled) return
      pending.settled = true
      clearTimeout(pending.timer)
      pending.cleanupAbort?.()
      conn.httpRequests.delete(frame.id)
      const unreachable = frame.code === 'ECONNREFUSED' || frame.code === 'TIMEOUT'
      pending.reject(
        new OpenTerminalRequestError(
          frame.code === 'BAD_PATH' ? 'bad_request' : 'upstream',
          `open-terminal is unreachable: ${frame.message}`,
          undefined,
          unreachable,
          frame.code,
        ),
      )
      return
    }
    case 'ws_opened': {
      const opening = conn.wsOpens.get(frame.id)
      if (!opening || opening.settled) return
      opening.settled = true
      clearTimeout(opening.timer)
      conn.wsOpens.delete(frame.id)
      const vws = new VirtualTunnelWebSocket(
        frame.id,
        (f) => sendFrame(conn, f),
        () => conn.socket.bufferedAmount,
        (id) => conn.wsStreams.delete(id),
      )
      conn.wsStreams.set(frame.id, vws)
      opening.resolve(vws as unknown as WebSocket)
      return
    }
    case 'ws_open_err': {
      const opening = conn.wsOpens.get(frame.id)
      if (!opening || opening.settled) return
      opening.settled = true
      clearTimeout(opening.timer)
      conn.wsOpens.delete(frame.id)
      opening.reject(
        new OpenTerminalRequestError(
          'upstream',
          `open-terminal failed to open ${opening.what}: ${frame.message}`,
          frame.status,
          frame.status === undefined,
        ),
      )
      return
    }
    case 'ws_data':
      conn.wsStreams.get(frame.id)?.handleRemoteData(frame.binary, frame.data, frame.fin)
      return
    case 'ws_close':
      conn.wsStreams.get(frame.id)?.handleRemoteClose(frame.code, frame.reason)
      return
  }
}
