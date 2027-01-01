/** Virtual multiplexed WebSocket handle carried over a node's outbound tunnel. */
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import {
  NODE_TUNNEL_CHUNK_RAW_BYTES,
  NODE_TUNNEL_MAX_WS_MESSAGE_BYTES,
  chunkBuffer,
  type HubToNodeFrame,
} from './node-tunnel-protocol.js'

const MAX_STREAM_OUTBOUND_BUFFERED_BYTES = 4 * 1024 * 1024
/** Nodes send 256 KiB fragments, so a full 16 MiB message needs 64; this only stops byte-sized floods. */
const MAX_FRAGMENTS_PER_MESSAGE = 4_096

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

export class VirtualTunnelWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  private readonly rxChunks: Buffer[] = []
  private rxBytes = 0
  private rxBinary = false
  /** Bytes this stream has queued that have not left the shared tunnel socket yet. */
  private queuedBytes = 0
  /**
   * Events held until the opener, which resumes in a microtask, has attached its
   * listeners: a node may send data or a close in the same tick as `ws_opened`.
   */
  private held: Array<() => void> | null = []

  constructor(
    private readonly streamId: string,
    private readonly sendToTunnel: (frame: HubToNodeFrame, onFlushed?: () => void) => boolean,
    private readonly onClosed: (id: string) => void,
  ) {
    super()
    setImmediate(() => {
      const held = this.held ?? []
      this.held = null
      for (const deliver of held) deliver()
    })
  }

  get bufferedAmount(): number {
    return this.queuedBytes
  }

  send(data: string | Buffer | ArrayBuffer | ArrayBufferView, cb?: (err?: Error) => void): void {
    if (this.readyState !== WebSocket.OPEN) {
      cb?.(new Error('tunnel stream is not open'))
      return
    }
    if (this.queuedBytes > MAX_STREAM_OUTBOUND_BUFFERED_BYTES) {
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
        const ok = this.sendData(true, slices[i]!.toString('base64'), i === slices.length - 1)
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
      const ok = this.sendData(false, textSlices[i]!, i === textSlices.length - 1)
      if (!ok) {
        this.handleRemoteClose(1006, 'tunnel disconnected')
        cb?.(new Error('tunnel disconnected'))
        return
      }
    }
    cb?.()
  }

  private sendData(binary: boolean, data: string, fin: boolean): boolean {
    const bytes = Buffer.byteLength(data)
    this.queuedBytes += bytes
    return this.sendToTunnel({ type: 'ws_data', id: this.streamId, binary, data, fin }, () => {
      this.queuedBytes -= bytes
    })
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
    // An empty fragment carries nothing; retaining it would grow memory without moving rxBytes.
    if (data.length === 0 && !fin) return
    if (this.rxChunks.length === 0) this.rxBinary = binary
    const piece = binary ? Buffer.from(data, 'base64') : Buffer.from(data, 'utf8')
    this.rxBytes += piece.length
    if (this.rxBytes > NODE_TUNNEL_MAX_WS_MESSAGE_BYTES || this.rxChunks.length >= MAX_FRAGMENTS_PER_MESSAGE) {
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
    this.deliver('message', full, this.rxBinary)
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
    this.deliver('close', code, Buffer.from(reason, 'utf8'))
  }

  private deliver(event: 'message' | 'close', ...args: unknown[]): void {
    if (this.held) this.held.push(() => this.emit(event, ...args))
    else this.emit(event, ...args)
  }
}
