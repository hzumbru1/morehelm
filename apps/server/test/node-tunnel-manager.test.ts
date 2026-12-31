import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { createNodeTunnelManager } from '../src/device/node-tunnel-manager.js'
import {
  NODE_TUNNEL_CHUNK_RAW_BYTES,
  NODE_TUNNEL_CLOSE_PAUSED,
  NODE_TUNNEL_CLOSE_REPLACED,
  NODE_TUNNEL_CLOSE_REVOKED,
  parseHubToNodeFrame,
  type HubToNodeFrame,
  type NodeToHubFrame,
} from '../src/device/node-tunnel-protocol.js'
import { OpenTerminalRequestError } from '../src/device/open-terminal.js'

interface SocketPair {
  serverWs: WebSocket
  clientWs: WebSocket
  close: () => Promise<void>
}

async function createSocketPair(): Promise<SocketPair> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => wss.once('listening', resolve))
  const address = wss.address()
  if (!address || typeof address === 'string') throw new Error('expected TCP address')
  const serverPromise = new Promise<WebSocket>((resolve) => wss.once('connection', resolve))
  const clientWs = new WebSocket(`ws://127.0.0.1:${address.port}`)
  await new Promise<void>((resolve, reject) => {
    clientWs.once('open', resolve)
    clientWs.once('error', reject)
  })
  const serverWs = await serverPromise
  return {
    serverWs,
    clientWs,
    close: async () => {
      try {
        clientWs.terminate()
      } catch {}
      try {
        serverWs.terminate()
      } catch {}
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    },
  }
}

function sendFrame(ws: WebSocket, frame: NodeToHubFrame): void {
  ws.send(JSON.stringify(frame))
}

describe('NodeTunnelManager', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) await fn()
    }
  })

  it('multiplexes chunked HTTP requests and responses, enforcing maxResponseBytes and offline errors', async () => {
    const manager = createNodeTunnelManager()
    cleanups.push(async () => manager.disposeAll())

    // Offline device fails unreachable immediately.
    await expect(
      manager.fetch('dev-missing', '/agents', { method: 'GET', timeoutMs: 2000 }),
    ).rejects.toMatchObject({ name: 'OpenTerminalRequestError', unreachable: true })

    const pair = await createSocketPair()
    cleanups.push(pair.close)
    manager.registerConnection('dev-1', 'org-1', 'user-1', pair.serverWs)
    expect(manager.isConnected('dev-1')).toBe(true)

    const seenCancel: string[] = []
    const receivedBodies = new Map<string, Buffer[]>()

    pair.clientWs.on('message', (raw) => {
      const frame = parseHubToNodeFrame(raw.toString('utf8'))
      if (!frame) return
      if (frame.type === 'http_req_head') {
        receivedBodies.set(frame.id, [])
        if (!frame.hasBody) {
          if (frame.path === '/huge') {
            sendFrame(pair.clientWs, {
              type: 'http_res_head',
              id: frame.id,
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
            })
            sendFrame(pair.clientWs, {
              type: 'http_res_chunk',
              id: frame.id,
              dataBase64: Buffer.alloc(4096, 0x41).toString('base64'),
            })
          } else if (frame.path === '/huge-error') {
            sendFrame(pair.clientWs, {
              type: 'http_res_head',
              id: frame.id,
              status: 401,
              headers: { 'content-type': 'text/plain' },
            })
            sendFrame(pair.clientWs, {
              type: 'http_res_chunk',
              id: frame.id,
              dataBase64: Buffer.alloc(100_000, 0x45).toString('base64'),
            })
          }
        }
      } else if (frame.type === 'http_req_chunk') {
        receivedBodies.get(frame.id)?.push(Buffer.from(frame.dataBase64, 'base64'))
      } else if (frame.type === 'http_req_end') {
        const body = Buffer.concat(receivedBodies.get(frame.id) ?? [])
        sendFrame(pair.clientWs, {
          type: 'http_res_head',
          id: frame.id,
          status: 201,
          headers: { 'content-type': 'application/octet-stream', 'x-echo-len': String(body.length) },
        })
        // Reply in two chunks.
        sendFrame(pair.clientWs, {
          type: 'http_res_chunk',
          id: frame.id,
          dataBase64: body.subarray(0, NODE_TUNNEL_CHUNK_RAW_BYTES).toString('base64'),
        })
        sendFrame(pair.clientWs, {
          type: 'http_res_chunk',
          id: frame.id,
          dataBase64: body.subarray(NODE_TUNNEL_CHUNK_RAW_BYTES).toString('base64'),
        })
        sendFrame(pair.clientWs, { type: 'http_res_end', id: frame.id })
      } else if (frame.type === 'http_cancel') {
        seenCancel.push(frame.id)
      }
    })

    // 600 KiB POST body must chunk into 3 http_req_chunk frames and round-trip cleanly.
    const upload = Buffer.alloc(600 * 1024, 0x5a)
    const res = await manager.fetch('dev-1', '/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: upload,
      maxResponseBytes: 1024 * 1024,
      timeoutMs: 5000,
    })
    expect(res.status).toBe(201)
    expect(res.headers.get('x-echo-len')).toBe(String(upload.length))
    const echoed = Buffer.from(await res.arrayBuffer())
    expect(echoed.equals(upload)).toBe(true)

    // Oversized 2xx response sends http_cancel and throws OpenTerminalRequestError('too_large').
    await expect(
      manager.fetch('dev-1', '/huge', { method: 'GET', maxResponseBytes: 1024, timeoutMs: 5000 }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OpenTerminalRequestError && err.kind === 'too_large',
    )
    await new Promise((r) => setTimeout(r, 25))
    expect(seenCancel.length).toBe(1)

    // Oversized non-2xx error page returns empty Response with status intact (matches open-terminal.ts).
    const errRes = await manager.fetch('dev-1', '/huge-error', {
      method: 'GET',
      maxResponseBytes: 1024,
      timeoutMs: 5000,
    })
    expect(errRes.status).toBe(401)
    expect((await errRes.text()).length).toBe(0)
  })

  it('multiplexes fragmented WebSocket streams (text + >256 KiB binary) without 1009 teardown', async () => {
    const manager = createNodeTunnelManager()
    cleanups.push(async () => manager.disposeAll())

    const pair = await createSocketPair()
    cleanups.push(pair.close)
    manager.registerConnection('dev-ws', 'org-1', 'user-1', pair.serverWs)

    const rxBuffers = new Map<string, Buffer[]>()
    let outgoingFragments = 0

    pair.clientWs.on('message', (raw) => {
      const frame = parseHubToNodeFrame(raw.toString('utf8'))
      if (!frame) return
      if (frame.type === 'ws_open') {
        sendFrame(pair.clientWs, { type: 'ws_opened', id: frame.id })
      } else if (frame.type === 'ws_data') {
        outgoingFragments += 1
        const buf = frame.binary ? Buffer.from(frame.data, 'base64') : Buffer.from(frame.data, 'utf8')
        const list = rxBuffers.get(frame.id) ?? []
        list.push(buf)
        rxBuffers.set(frame.id, list)
        if (frame.fin) {
          const full = Buffer.concat(list)
          rxBuffers.delete(frame.id)
          // Echo back in two fragments.
          const half = Math.floor(full.length / 2)
          sendFrame(pair.clientWs, {
            type: 'ws_data',
            id: frame.id,
            binary: frame.binary,
            data: frame.binary ? full.subarray(0, half).toString('base64') : full.subarray(0, half).toString('utf8'),
            fin: false,
          })
          sendFrame(pair.clientWs, {
            type: 'ws_data',
            id: frame.id,
            binary: frame.binary,
            data: frame.binary ? full.subarray(half).toString('base64') : full.subarray(half).toString('utf8'),
            fin: true,
          })
        }
      }
    })

    const vws = await manager.openWebSocket('dev-ws', '/desktop/stream', {
      what: 'desktop stream',
      timeoutMs: 3000,
    })

    const bigFrame = Buffer.alloc(600 * 1024, 0x3c)
    const received = new Promise<{ data: Buffer; isBinary: boolean }>((resolve) => {
      vws.once('message', (data, isBinary) => {
        resolve({ data: Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer), isBinary })
      })
    })
    vws.send(bigFrame)
    const msg = await received
    expect(msg.isBinary).toBe(true)
    expect(msg.data.equals(bigFrame)).toBe(true)
    expect(outgoingFragments).toBe(3)
    vws.close(1000, 'done')
  })

  it('prevents stale-socket close from evicting a newer reconnect and tracks hello callbackProxyPort', async () => {
    const manager = createNodeTunnelManager()
    cleanups.push(async () => manager.disposeAll())

    const pairA = await createSocketPair()
    const pairB = await createSocketPair()
    cleanups.push(pairA.close, pairB.close)

    const closeACode = new Promise<number>((resolve) => {
      pairA.clientWs.once('close', (code) => resolve(code))
    })

    const { generation: genA } = manager.registerConnection('dev-race', 'org-1', 'user-1', pairA.serverWs)
    const { generation: genB } = manager.registerConnection('dev-race', 'org-1', 'user-1', pairB.serverWs)
    expect(genB).toBeGreaterThan(genA)
    expect(await closeACode).toBe(NODE_TUNNEL_CLOSE_REPLACED)

    // Allow any close callbacks on A to drain; B must stay live.
    await new Promise((r) => setTimeout(r, 30))
    expect(manager.isConnected('dev-race')).toBe(true)

    sendFrame(pairB.clientWs, {
      type: 'hello',
      version: 1,
      platform: 'win32',
      hostname: 'workstation',
      callbackProxyPort: 54321,
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(manager.getCallbackProxyPort('dev-race')).toBe(54321)
    expect(manager.getConnectionSummary('dev-race')).toMatchObject({
      connected: true,
      platform: 'win32',
      hostname: 'workstation',
      hasCallbackProxy: true,
    })

    // disconnectDevice with 4004 vs disconnectUser with 4003.
    const closeBCode = new Promise<number>((resolve) => {
      pairB.clientWs.once('close', (code) => resolve(code))
    })
    expect(manager.disconnectDevice('dev-race', NODE_TUNNEL_CLOSE_PAUSED, 'paused')).toBe(true)
    expect(await closeBCode).toBe(NODE_TUNNEL_CLOSE_PAUSED)
    expect(manager.isConnected('dev-race')).toBe(false)

    const pairC = await createSocketPair()
    cleanups.push(pairC.close)
    const closeCCode = new Promise<number>((resolve) => {
      pairC.clientWs.once('close', (code) => resolve(code))
    })
    manager.registerConnection('dev-race', 'org-1', 'user-1', pairC.serverWs)
    expect(manager.disconnectUser('org-1', 'user-1', NODE_TUNNEL_CLOSE_REVOKED, 'offboarded')).toBe(1)
    expect(await closeCCode).toBe(NODE_TUNNEL_CLOSE_REVOKED)
    expect(manager.isConnected('dev-race')).toBe(false)
  })

  it('preserves multibyte UTF-8 text across 256 KiB WS boundaries, handles 205/Buffer[], and supports abort/timeout/ws_open_err/16 MiB cap', async () => {
    const manager = createNodeTunnelManager()
    cleanups.push(async () => manager.disposeAll())

    const pair = await createSocketPair()
    cleanups.push(pair.close)
    manager.registerConnection('dev-edge', 'org-1', 'user-1', pair.serverWs)

    // Invalid callbackProxyPort in hello must be ignored.
    sendFrame(pair.clientWs, { type: 'hello', version: 1, callbackProxyPort: 80 })
    await new Promise((r) => setTimeout(r, 20))
    expect(manager.getCallbackProxyPort('dev-edge')).toBeNull()

    const rxText = new Map<string, string[]>()
    const cancels: string[] = []
    pair.clientWs.on('message', (raw) => {
      const frame = parseHubToNodeFrame(raw.toString('utf8'))
      if (!frame) return
      if (frame.type === 'http_req_head') {
        if (frame.path === '/reset-205') {
          sendFrame(pair.clientWs, { type: 'http_res_head', id: frame.id, status: 205, headers: {} })
          sendFrame(pair.clientWs, {
            type: 'http_res_chunk',
            id: frame.id,
            dataBase64: Buffer.from('ignored', 'utf8').toString('base64'),
          })
          sendFrame(pair.clientWs, { type: 'http_res_end', id: frame.id })
        }
        // /hang intentionally never responds so AbortSignal and timeoutMs fire.
      } else if (frame.type === 'http_cancel') {
        cancels.push(frame.id)
      } else if (frame.type === 'ws_open') {
        if (frame.path === '/fail-open') {
          sendFrame(pair.clientWs, { type: 'ws_open_err', id: frame.id, status: 403, message: 'denied' })
        } else {
          sendFrame(pair.clientWs, { type: 'ws_opened', id: frame.id })
        }
      } else if (frame.type === 'ws_data' && !frame.binary) {
        const list = rxText.get(frame.id) ?? []
        list.push(frame.data)
        rxText.set(frame.id, list)
        if (frame.fin) {
          const full = list.join('')
          rxText.delete(frame.id)
          if (full === 'trigger-16m-overflow') {
            // Stream 17 MiB in 256 KiB chunks to exceed 16 MiB message cap on this virtual stream only.
            const bigChunk = Buffer.alloc(NODE_TUNNEL_CHUNK_RAW_BYTES, 0x42).toString('base64')
            for (let i = 0; i < 68; i += 1) {
              sendFrame(pair.clientWs, {
                type: 'ws_data',
                id: frame.id,
                binary: true,
                data: bigChunk,
                fin: i === 67,
              })
            }
          } else {
            sendFrame(pair.clientWs, { type: 'ws_data', id: frame.id, binary: false, data: full, fin: true })
          }
        }
      }
    })

    // Review #1: status 205 with body must NOT throw TypeError in Response() or crash the hub.
    const res205 = await manager.fetch('dev-edge', '/reset-205', { timeoutMs: 2000 })
    expect(res205.status).toBe(205)
    expect(await res205.text()).toBe('')

    // Review #9: Buffer[] frame delivered on serverWs parses without throwing.
    const pongPromise = new Promise<string>((resolve) =>
      pair.clientWs.once('message', (raw) => resolve(raw.toString('utf8'))),
    )
    pair.serverWs.emit('message', [Buffer.from('{"type":"ping",'), Buffer.from('"ts":99}')], false)
    expect(JSON.parse(await pongPromise)).toEqual({ type: 'pong', ts: 99 })

    // Review #3: 4-byte UTF-8 emojis straddling the 256 KiB WS text chunk boundary must NOT become U+FFFD.
    const vws = await manager.openWebSocket('dev-edge', '/agents/sessions/s1/connect', {
      what: 'acp session',
      timeoutMs: 2000,
    })
    const unicodePayload = 'a'.repeat(NODE_TUNNEL_CHUNK_RAW_BYTES - 2) + '🚀🔥日本語—end'
    const echoedText = new Promise<string>((resolve) => {
      vws.once('message', (data) => resolve(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)))
    })
    vws.send(unicodePayload)
    const gotText = await echoedText
    expect(gotText).toBe(unicodePayload)
    expect(gotText.includes('\uFFFD')).toBe(false)

    // 16 MiB virtual WS message overflow closes ONLY the virtual stream, leaving tunnel connected.
    const vwsClosed = new Promise<number>((resolve) => vws.once('close', (code) => resolve(code)))
    vws.send('trigger-16m-overflow')
    expect(await vwsClosed).toBe(1009)
    expect(manager.isConnected('dev-edge')).toBe(true)

    // ws_open_err rejects openWebSocket cleanly.
    await expect(
      manager.openWebSocket('dev-edge', '/fail-open', { what: 'bad ws', timeoutMs: 2000 }),
    ).rejects.toMatchObject({ name: 'OpenTerminalRequestError' })

    // AbortSignal and timeoutMs both emit http_cancel and reject unreachable.
    const ac = new AbortController()
    const abortP = manager.fetch('dev-edge', '/hang', { signal: ac.signal, timeoutMs: 5000 })
    setTimeout(() => ac.abort(), 15)
    await expect(abortP).rejects.toMatchObject({ name: 'OpenTerminalRequestError', unreachable: true })

    await expect(manager.fetch('dev-edge', '/hang', { timeoutMs: 40 })).rejects.toMatchObject({
      name: 'OpenTerminalRequestError',
      unreachable: true,
    })
    await new Promise((r) => setTimeout(r, 25))
    expect(cancels.length).toBe(2)

    // Review #9: sendFrame failure mid-upload rejects promptly instead of hanging until timeoutMs.
    const origSend = pair.serverWs.send.bind(pair.serverWs)
    let sendCount = 0
    ;(pair.serverWs as unknown as { send: typeof origSend }).send = ((data: unknown, ...rest: unknown[]) => {
      sendCount += 1
      if (sendCount === 2) throw new Error('simulated mid-upload drop')
      return (origSend as (...a: unknown[]) => void)(data, ...rest)
    }) as typeof origSend
    const start = Date.now()
    await expect(
      manager.fetch('dev-edge', '/upload-drop', {
        method: 'POST',
        body: Buffer.alloc(600 * 1024, 0x33),
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ name: 'OpenTerminalRequestError', unreachable: true })
    expect(Date.now() - start).toBeLessThan(2000)
  })
})
