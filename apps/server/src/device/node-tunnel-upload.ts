/** Paced request-body upload over a tunnel shared with interactive streams. */
import {
  NODE_TUNNEL_CHUNK_RAW_BYTES,
  chunkBuffer,
  type HubToNodeFrame,
} from './node-tunnel-protocol.js'

/**
 * Send `body` one chunk at a time, waiting for each to leave the hub's socket
 * buffer, so a large upload cannot monopolize the tunnel or hold a second copy
 * of itself in memory. Returns false when the tunnel is gone.
 */
export async function pumpRequestBody(
  id: string,
  body: Buffer,
  isActive: () => boolean,
  send: (frame: HubToNodeFrame, onFlushed?: () => void) => boolean,
): Promise<boolean> {
  for (const chunk of chunkBuffer(body, NODE_TUNNEL_CHUNK_RAW_BYTES)) {
    if (!isActive()) {
      // Answered, aborted or timed out mid-upload: let the node drop the partial body.
      send({ type: 'http_cancel', id })
      return true
    }
    let sent = true
    await new Promise<void>((resolve) => {
      sent = send({ type: 'http_req_chunk', id, dataBase64: chunk.toString('base64') }, resolve)
      if (!sent) resolve()
    })
    if (!sent) return false
  }
  return send({ type: isActive() ? 'http_req_end' : 'http_cancel', id })
}
