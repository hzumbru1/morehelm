/**
 * Pinned-DNS streaming transport for the hub-terminated shared model proxy
 * (extracted from routes/shared-models.ts so the route file stays small).
 */
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import type { FastifyReply, FastifyRequest } from 'fastify'
import {
  mapTunnelRequestError,
  type SharedModelTunnelClient,
  type TunnelProxyTarget,
} from '../shared-models-tunnel.js'
import {
  SsrfBlockedError,
  SsrfRedirectError,
  isOutboundConnectFailure,
  outboundConnectAttemptMs,
  outboundConnectTimeoutError,
  type ResolvedAddress,
  type ValidatedOutboundUrl,
} from '../ssrf.js'

export const MAX_PROXY_RESPONSE_BYTES = 32 * 1024 * 1024

export class SharedModelCircuitTrippedError extends Error {
  constructor() {
    super('shared model upstream circuit tripped')
    this.name = 'SharedModelCircuitTrippedError'
  }
}

export class SharedModelUpstreamStatusError extends Error {
  constructor(readonly status: number) {
    super(`shared model upstream answered HTTP ${status}`)
    this.name = 'SharedModelUpstreamStatusError'
  }
}

export const ALLOWED_UPSTREAM_RESPONSE_HEADERS = new Set([
  'content-type',
  'x-request-id',
  'openai-version',
  'openai-processing-ms',
])

/**
 * Stream an outbound HTTP(S) request directly to `reply.raw` with DNS pinning,
 * `agent: false`, 3xx redirect refusal, byte cap, and disconnect propagation.
 */
export async function streamPinnedUpstreamResponse(input: {
  validated: ValidatedOutboundUrl
  method: 'GET' | 'POST'
  headers: Record<string, string>
  bodyBuf?: Buffer
  timeoutMs: number
  request: FastifyRequest
  reply: FastifyReply
  onUpstreamStatus?: (status: number) => 'continue' | 'trip_unavailable'
}): Promise<void> {
  const { validated, method, headers, bodyBuf, timeoutMs, request, reply, onUpstreamStatus } = input
  const { url, host } = validated
  const isHttps = url.protocol === 'https:'
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null

  for (const [index, pinned] of validated.addresses.entries()) {
    const remainingMs = deadline - Date.now()
    if (index > 0 && remainingMs <= 0) break
    const progress = { connected: false, sawResponse: false }
    try {
      await streamAttempt(pinned, progress, {
        remainingMs: Math.max(1, remainingMs),
        addressesLeft: validated.addresses.length - index,
      })
      return
    } catch (err) {
      lastError = err
      if (
        progress.connected ||
        progress.sawResponse ||
        !isOutboundConnectFailure(err) ||
        Date.now() >= deadline
      ) {
        throw err
      }
    }
  }
  throw lastError ?? new SsrfBlockedError('upstream shared model endpoint could not connect')

  async function streamAttempt(
    pinned: ResolvedAddress,
    progress: { connected: boolean; sawResponse: boolean },
    attempt: { remainingMs: number; addressesLeft: number },
  ): Promise<void> {
    const pinnedLookup: http.RequestOptions['lookup'] = (_hostname, lookupOpts, callback) => {
      const cb = typeof lookupOpts === 'function' ? lookupOpts : callback
      if (lookupOpts && typeof lookupOpts === 'object' && 'all' in lookupOpts && lookupOpts.all) {
        ;(cb as unknown as (err: null, addrs: ResolvedAddress[]) => void)(null, [pinned])
      } else {
        ;(cb as unknown as (err: null, address: string, family: number) => void)(
          null,
          pinned.address,
          pinned.family,
        )
      }
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let connectTimer: ReturnType<typeof setTimeout> | undefined
      let clientClosed = false
      let upstreamRes: http.IncomingMessage | null = null

      const finish = (err?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(connectTimer)
        reply.raw.off('close', onClientDisconnect)
        request.raw.off('aborted', onClientDisconnect)
        if (err) reject(err)
        else resolve()
      }

      if (reply.raw.destroyed || request.raw.aborted) {
        clientClosed = true
        finish()
        return
      }

      const reqHeaders: Record<string, string> = {
        ...headers,
        host: url.host,
      }
      if (bodyBuf !== undefined) {
        reqHeaders['content-length'] = String(bodyBuf.length)
      }

      const reqOptions: https.RequestOptions = {
        protocol: url.protocol,
        hostname: host,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        lookup: pinnedLookup,
        agent: false,
        ...(isHttps && isIP(host) === 0 ? { servername: host } : {}),
      }

      const requester = isHttps ? https.request : http.request
      const req = requester(reqOptions, (res) => {
        upstreamRes = res
        progress.sawResponse = true
        if (clientClosed || reply.raw.destroyed || request.raw.aborted) {
          res.destroy()
          req.destroy()
          finish()
          return
        }
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) {
          const location = typeof res.headers.location === 'string' ? res.headers.location : null
          res.destroy()
          req.destroy()
          finish(new SsrfRedirectError(status, location))
          return
        }
        if (status < 200 || status > 599) {
          res.destroy()
          req.destroy()
          finish(new Error(`upstream model server returned invalid HTTP status ${status}`))
          return
        }
        if (onUpstreamStatus?.(status) === 'trip_unavailable') {
          res.destroy()
          req.destroy()
          finish(new SharedModelCircuitTrippedError())
          return
        }
        const outHeaders: Record<string, string> = {
          'cache-control': 'no-store',
        }
        for (const [k, v] of Object.entries(res.headers)) {
          const lower = k.toLowerCase()
          if (!ALLOWED_UPSTREAM_RESPONSE_HEADERS.has(lower)) continue
          if (typeof v === 'string') outHeaders[lower] = v
          else if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'string') {
            outHeaders[lower] = v.join(', ')
          }
        }
        if (!outHeaders['content-type']) {
          outHeaders['content-type'] = 'application/json; charset=utf-8'
        }
        if (outHeaders['content-type'].toLowerCase().includes('text/event-stream')) {
          outHeaders['x-accel-buffering'] = 'no'
        }

        reply.hijack()
        reply.raw.writeHead(status, outHeaders)
        let bytes = 0
        res.on('data', (chunk: Buffer) => {
          if (clientClosed || reply.raw.destroyed) {
            res.destroy()
            req.destroy()
            finish()
            return
          }
          bytes += chunk.length
          if (bytes > MAX_PROXY_RESPONSE_BYTES) {
            res.destroy()
            req.destroy()
            if (!reply.raw.writableEnded) reply.raw.destroy()
            finish()
            return
          }
          if (!reply.raw.writableEnded) {
            reply.raw.write(chunk)
          }
        })
        res.on('end', () => {
          if (!reply.raw.writableEnded) reply.raw.end()
          finish()
        })
        res.on('error', (err) => {
          // Ending the response normally would pass a cut-off reply off as a complete one.
          if (!reply.raw.writableEnded) reply.raw.destroy()
          finish(clientClosed ? undefined : err)
        })
      })

      const onClientDisconnect = () => {
        if (reply.raw.writableFinished) return
        clientClosed = true
        upstreamRes?.destroy()
        req.destroy()
        finish()
      }
      reply.raw.on('close', onClientDisconnect)
      request.raw.on('aborted', onClientDisconnect)

      timer = setTimeout(() => {
        req.destroy(new Error(`shared model request timed out after ${timeoutMs}ms`))
      }, attempt.remainingMs)
      timer.unref?.()

      const connectMs = outboundConnectAttemptMs(attempt.remainingMs, attempt.addressesLeft)
      if (connectMs !== null) {
        connectTimer = setTimeout(() => {
          req.destroy(outboundConnectTimeoutError())
        }, connectMs)
        connectTimer.unref?.()
      }

      req.on('socket', (sock) => {
        const connected = () => {
          progress.connected = true
          clearTimeout(connectTimer)
        }
        if (!sock.connecting && !sock.destroyed) connected()
        else {
          sock.once('connect', connected)
          sock.once('secureConnect', connected)
        }
      })

      req.on('error', (err) => {
        if (progress.sawResponse) {
          if (!reply.raw.writableEnded) reply.raw.destroy()
          finish()
        } else {
          finish(err)
        }
      })

      if (bodyBuf !== undefined) req.write(bodyBuf)
      req.end()
    })
  }
}

function waitForDrainOrClose(reply: FastifyReply, signal: AbortSignal): Promise<void> {
  if (signal.aborted || reply.raw.destroyed || reply.raw.writableEnded) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    const done = () => {
      reply.raw.off('drain', done)
      reply.raw.off('close', done)
      signal.removeEventListener('abort', done)
      resolve()
    }
    reply.raw.once('drain', done)
    reply.raw.once('close', done)
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * Stream a tunneled loopback model request to `reply.raw` with abort
 * propagation on client disconnect, 3xx redirect refusal, response-header
 * allowlist, backpressure, and 32 MiB response cap.
 */
export async function streamTunneledUpstreamResponse(input: {
  tunnelClient: SharedModelTunnelClient
  target: TunnelProxyTarget
  method: 'GET' | 'POST'
  pathname: string
  headers: Record<string, string>
  bodyBuf?: Buffer
  apiKey: string | null
  timeoutMs: number
  request: FastifyRequest
  reply: FastifyReply
  onUpstreamStatus?: (status: number) => 'continue' | 'trip_unavailable'
}): Promise<void> {
  const {
    tunnelClient,
    target,
    method,
    pathname,
    headers,
    bodyBuf,
    apiKey,
    timeoutMs,
    request,
    reply,
    onUpstreamStatus,
  } = input

  if (reply.raw.destroyed || request.raw.aborted) return

  const controller = new AbortController()
  let clientClosed = false
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null

  const onClientDisconnect = () => {
    if (reply.raw.writableFinished) return
    clientClosed = true
    controller.abort()
    void activeReader?.cancel().catch(() => {})
  }
  reply.raw.on('close', onClientDisconnect)
  request.raw.on('aborted', onClientDisconnect)

  try {
    // Never forward authorization in headers; tunnel uses upstreamBearer for targetPort.
    const cleanHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'authorization') continue
      cleanHeaders[k] = v
    }

    let res: Response
    try {
      res = await tunnelClient.fetch(target.deviceId, pathname, {
        method,
        headers: cleanHeaders,
        ...(bodyBuf ? { body: bodyBuf } : {}),
        targetPort: target.targetPort,
        stream: true,
        timeoutMs,
        signal: controller.signal,
        ...(apiKey ? { upstreamBearer: apiKey } : {}),
      })
    } catch (err) {
      if (clientClosed) return
      mapTunnelRequestError(err, target, tunnelClient)
    }

    if (clientClosed || reply.raw.destroyed || request.raw.aborted) {
      void res.body?.cancel().catch(() => {})
      return
    }

    const status = res.status
    if (status >= 300 && status < 400) {
      const location = res.headers.get('location')
      void res.body?.cancel().catch(() => {})
      throw new SsrfRedirectError(status, location)
    }
    if (status < 200 || status > 599) {
      void res.body?.cancel().catch(() => {})
      throw new Error(`upstream model server returned invalid HTTP status ${status}`)
    }
    if (onUpstreamStatus?.(status) === 'trip_unavailable') {
      void res.body?.cancel().catch(() => {})
      throw new SharedModelCircuitTrippedError()
    }

    const outHeaders: Record<string, string> = {
      'cache-control': 'no-store',
    }
    res.headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (ALLOWED_UPSTREAM_RESPONSE_HEADERS.has(lower)) {
        outHeaders[lower] = value
      }
    })
    if (!outHeaders['content-type']) {
      outHeaders['content-type'] = 'application/json; charset=utf-8'
    }
    if (outHeaders['content-type'].toLowerCase().includes('text/event-stream')) {
      outHeaders['x-accel-buffering'] = 'no'
    }

    reply.hijack()
    reply.raw.writeHead(status, outHeaders)

    if (!res.body) {
      if (!reply.raw.writableEnded) reply.raw.end()
      return
    }

    const reader = res.body.getReader()
    activeReader = reader
    let totalBytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (clientClosed || reply.raw.destroyed) {
          void reader.cancel().catch(() => {})
          break
        }
        if (!value || value.byteLength === 0) continue
        totalBytes += value.byteLength
        if (totalBytes > MAX_PROXY_RESPONSE_BYTES) {
          controller.abort()
          void reader.cancel().catch(() => {})
          reply.raw.destroy()
          break
        }
        if (!reply.raw.writableEnded) {
          const ok = reply.raw.write(value)
          if (!ok) {
            await waitForDrainOrClose(reply, controller.signal)
          }
        }
      }
      if (!reply.raw.writableEnded) reply.raw.end()
    } catch (err) {
      // Ending the response normally would pass a cut-off reply off as a complete one.
      reply.raw.destroy()
      if (!clientClosed) throw err
    } finally {
      activeReader = null
      reader.releaseLock()
    }
  } finally {
    reply.raw.off('close', onClientDisconnect)
    request.raw.off('aborted', onClientDisconnect)
  }
}
