/**
 * Hub-owned per-browser loopback HTTP/1.1 forward, `CONNECT`, and `Upgrade`
 * (WebSocket) egress proxy with single-DNS IP pinning for the built-in Agent
 * Browser.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1:0` (ephemeral loopback port per Chrome launch).
 * - Validates EVERY plain HTTP request, HTTP `Upgrade` (`ws://`), and `CONNECT`
 *   tunnel (`https://`, `wss://`, and Chromium `ws://` tunnels) through
 *   `validateAgentBrowserUrl` BEFORE dialing upstream.
 * - Resolves DNS ONCE inside `validateAgentBrowserUrl` and connects directly
 *   to the validated numeric IP literal (`net.connect({ host: addr.address,
 *   port, family: addr.family })`) — eliminating DNS rebinding TOCTOU races.
 * - Never follows HTTP `3xx` redirects (returns them verbatim so Chrome sends
 *   the redirected URL back through this proxy for fresh validation).
 * - Blocks loopback self-recursion to the proxy's own port even when
 *   `allowLocalhostPreview` is enabled.
 * - Tracks all open client & upstream sockets and destroys them immediately on
 *   `close()`.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net, { isIP, type AddressInfo } from 'node:net'
import type { DnsLookupFn, ResolvedAddress } from '../ssrf.js'
import { validateAgentBrowserUrl } from './url-guard.js'

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const SOCKET_IDLE_TIMEOUT_MS = 5 * 60_000

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

export type PinnedSocketDialFn = (
  address: string,
  port: number,
  family: 4 | 6,
) => net.Socket

export interface AgentBrowserEgressProxyOptions {
  /** Allow explicit `localhost` / `127.0.0.1` / `[::1]` dev previews. Default: false. */
  allowLocalhostPreview?: boolean
  /** Custom DNS resolver (primarily for deterministic SSRF/pinning tests). */
  lookup?: DnsLookupFn
  /** Optional notification callback invoked whenever a request/tunnel is blocked. */
  onBlocked?: (target: string, reason: string) => void
  /** TCP connect timeout per upstream attempt. Default: 10s. */
  connectTimeoutMs?: number
  /**
   * Optional low-level socket dialer for deterministic offline pinning tests.
   * Always receives an already-validated numeric IP literal + port + family.
   */
  dial?: PinnedSocketDialFn
}

export interface AgentBrowserEgressProxy {
  readonly port: number
  readonly proxyUrl: string
  close(): Promise<void>
}

interface ResolvedProxyTarget {
  url: URL
  port: number
  addresses: ResolvedAddress[]
}

function hasCrLf(value: string): boolean {
  return value.includes('\r') || value.includes('\n')
}

function isLoopbackLiteral(ip: string): boolean {
  const lower = ip.toLowerCase()
  return lower === '::1' || lower === '127.0.0.1' || lower.startsWith('127.') || lower === '::ffff:127.0.0.1'
}

function parsePort(raw: string, fallback: number): number | null {
  if (!raw) return fallback
  if (!/^\d{1,5}$/.test(raw)) return null
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null
  return num
}

/**
 * Parse a `CONNECT` authority (`host:port` or `[ipv6]:port`) strictly,
 * rejecting paths, userinfo, whitespace, or invalid ports.
 */
function parseConnectAuthority(rawAuthority: string): { hostHeader: string; port: number } | null {
  const trimmed = rawAuthority.trim()
  if (!trimmed || hasCrLf(trimmed)) return null
  if (
    trimmed.includes('/') ||
    trimmed.includes('@') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    /\s/.test(trimmed)
  ) {
    return null
  }
  let hostPart = ''
  let portPart = ''
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx <= 1 || trimmed[closeIdx + 1] !== ':') return null
    hostPart = trimmed.slice(0, closeIdx + 1)
    portPart = trimmed.slice(closeIdx + 2)
  } else {
    const colonIdx = trimmed.lastIndexOf(':')
    if (colonIdx <= 0) return null
    hostPart = trimmed.slice(0, colonIdx)
    portPart = trimmed.slice(colonIdx + 1)
    if (hostPart.includes(':')) return null
  }
  const port = parsePort(portPart, 0)
  if (!port) return null
  return { hostHeader: `${hostPart}:${port}`, port }
}

function writeSocketError(socket: net.Socket, status: number, statusText: string, message: string): void {
  if (socket.destroyed || !socket.writable) return
  try {
    socket.end(
      `HTTP/1.1 ${status} ${statusText}\r\n` +
        `Content-Type: text/plain; charset=utf-8\r\n` +
        `Connection: close\r\n\r\n` +
        `${message}\n`,
    )
  } catch {
    socket.destroy()
  }
}

function dialSingleAddress(
  dial: PinnedSocketDialFn,
  addr: ResolvedAddress,
  port: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = dial(addr.address, port, addr.family)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      sock.destroy()
      reject(new Error(`Upstream connect timed out (${port})`))
    }, timeoutMs)
    timer.unref()

    const cleanupListeners = () => {
      clearTimeout(timer)
      sock.removeListener('connect', onConnect)
      sock.removeListener('error', onError)
    }

    const onConnect = () => {
      if (settled) return
      settled = true
      cleanupListeners()
      resolve(sock)
    }

    const onError = (err: Error) => {
      if (settled) return
      settled = true
      cleanupListeners()
      sock.destroy()
      reject(err)
    }

    sock.once('connect', onConnect)
    sock.once('error', onError)
  })
}

async function connectPinned(
  dial: PinnedSocketDialFn,
  addresses: ResolvedAddress[],
  port: number,
  timeoutMs: number,
): Promise<net.Socket> {
  let lastErr: unknown = new Error('No validated upstream addresses available.')
  for (const addr of addresses) {
    if (isIP(addr.address) === 0) {
      lastErr = new Error('Refusing non-IP upstream target.')
      continue
    }
    try {
      return await dialSingleAddress(dial, addr, port, timeoutMs)
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Failed to connect to upstream host.')
}

function filterForwardHeaders(
  req: IncomingMessage,
  targetHostHeader: string,
  preserveUpgrade = false,
): Record<string, string | string[]> {
  const dynamicHopByHop = new Set<string>()
  const connHeader = req.headers.connection
  if (typeof connHeader === 'string') {
    for (const part of connHeader.split(',')) {
      const cleaned = part.trim().toLowerCase()
      if (cleaned) dynamicHopByHop.add(cleaned)
    }
  }

  const out: Record<string, string | string[]> = {}
  for (const [rawKey, rawVal] of Object.entries(req.headers)) {
    if (rawVal === undefined) continue
    const key = rawKey.toLowerCase()
    if (key === 'host') continue
    if (key === 'proxy-connection' || key === 'proxy-authorization') continue
    if (!preserveUpgrade && (HOP_BY_HOP_HEADERS.has(key) || dynamicHopByHop.has(key))) continue
    out[rawKey] = rawVal
  }
  out.host = targetHostHeader
  return out
}

function parseAbsoluteProxyUrl(
  rawUrl: string | undefined,
  allowedSchemes: ReadonlySet<string>,
): URL | null {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed || hasCrLf(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (!allowedSchemes.has(parsed.protocol)) return null
  return parsed
}

/**
 * Start a loopback-only HTTP/1.1 forward, `CONNECT`, and `Upgrade` proxy that
 * enforces `validateAgentBrowserUrl` and connects directly to the pinned IP.
 */
export async function startAgentBrowserEgressProxy(
  options: AgentBrowserEgressProxyOptions = {},
): Promise<AgentBrowserEgressProxy> {
  const allowLocalhostPreview = Boolean(options.allowLocalhostPreview)
  const connectTimeoutMs = Math.max(500, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
  const dial: PinnedSocketDialFn =
    options.dial ?? ((address, port, family) => net.connect({ host: address, port, family }))

  const activeSockets = new Set<net.Socket>()
  let boundPort = 0
  let closed = false

  const trackSocket = (sock: net.Socket) => {
    activeSockets.add(sock)
    sock.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
      sock.destroy()
    })
    sock.on('error', () => {
      sock.destroy()
    })
    sock.on('close', () => {
      activeSockets.delete(sock)
    })
  }

  const resolvePinnedTarget = async (
    candidateUrl: string,
    defaultPort: number,
  ): Promise<ResolvedProxyTarget> => {
    const validated = await validateAgentBrowserUrl(candidateUrl, {
      allowLocalhostPreview,
      ...(options.lookup ? { lookup: options.lookup } : {}),
    })
    const parsed = new URL(validated.url)
    const port = parsePort(parsed.port, defaultPort)
    if (!port) {
      throw new Error('Invalid destination port.')
    }
    if (validated.addresses.length === 0) {
      throw new Error('Unable to resolve destination IP address.')
    }
    // Always block recursion back into this proxy's own loopback listener.
    if (
      boundPort > 0 &&
      port === boundPort &&
      validated.addresses.some((addr) => isLoopbackLiteral(addr.address))
    ) {
      throw new Error('Blocked loopback request targeting the browser egress proxy.')
    }
    return {
      url: parsed,
      port,
      addresses: validated.addresses,
    }
  }

  const notifyBlocked = (target: string, err: unknown) => {
    const reason = err instanceof Error ? err.message : 'Blocked by SSRF policy.'
    try {
      options.onBlocked?.(target, reason)
    } catch {
      /* ignore callback errors */
    }
    return reason
  }

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    if (closed) {
      res.writeHead(503, { 'content-type': 'text/plain', connection: 'close' })
      res.end('Proxy closed\n')
      return
    }
    const parsedInput = parseAbsoluteProxyUrl(req.url, new Set(['http:']))
    if (!parsedInput) {
      notifyBlocked(String(req.url ?? ''), 'Only plain http:// URLs are allowed on forward proxy requests.')
      res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' })
      res.end('Blocked by Agent Browser SSRF policy\n')
      return
    }

    // Pause request stream while validating DNS + dialing pinned upstream IP so
    // POST/PUT bodies are never lost before piping.
    req.pause()

    void (async () => {
      let target: ResolvedProxyTarget
      try {
        target = await resolvePinnedTarget(parsedInput.toString(), 80)
      } catch (err) {
        notifyBlocked(parsedInput.toString(), err)
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' })
          res.end('Blocked by Agent Browser SSRF policy\n')
        }
        return
      }

      if (closed || req.destroyed || res.destroyed) return

      let upstreamSocket: net.Socket
      try {
        upstreamSocket = await connectPinned(dial, target.addresses, target.port, connectTimeoutMs)
      } catch {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' })
          res.end('Bad Gateway\n')
        }
        return
      }

      if (closed || req.destroyed || res.destroyed) {
        upstreamSocket.destroy()
        return
      }
      trackSocket(upstreamSocket)

      const forwardHeaders = filterForwardHeaders(req, target.url.host, false)
      // Omit `agent` so Node calls `createConnection` directly with our already-connected,
      // IP-pinned socket (zero socket pooling, zero second DNS lookup).
      const upstreamReq = http.request(
        {
          method: req.method ?? 'GET',
          path: `${target.url.pathname}${target.url.search}`,
          headers: forwardHeaders,
          createConnection: () => upstreamSocket,
        },
        (upstreamRes) => {
          if (res.destroyed || res.writableEnded) {
            upstreamRes.resume()
            return
          }
          const respHeaders: Record<string, string | string[]> = {}
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            if (v === undefined) continue
            const lower = k.toLowerCase()
            if (lower === 'proxy-connection' || lower === 'keep-alive') continue
            respHeaders[k] = v
          }
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, respHeaders)
          upstreamRes.pipe(res)
        },
      )

      upstreamReq.on('error', () => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' })
          res.end('Bad Gateway\n')
        } else if (!res.destroyed) {
          res.destroy()
        }
      })

      res.on('close', () => {
        if (!res.writableFinished) {
          upstreamReq.destroy()
          upstreamSocket.destroy()
        }
      })

      if (req.readableEnded) {
        upstreamReq.end()
      } else {
        req.pipe(upstreamReq)
      }
    })()
  })

  server.on('connection', (sock) => {
    trackSocket(sock)
  })

  // HTTPS, wss://, and Chromium ws:// tunnels over HTTP CONNECT.
  server.on('connect', (req: IncomingMessage, clientSocket: net.Socket, head: Buffer) => {
    trackSocket(clientSocket)
    if (closed) {
      writeSocketError(clientSocket, 503, 'Service Unavailable', 'Proxy closed')
      return
    }
    const authority = parseConnectAuthority(String(req.url ?? ''))
    if (!authority) {
      notifyBlocked(String(req.url ?? ''), 'Invalid CONNECT target.')
      writeSocketError(clientSocket, 403, 'Forbidden', 'Blocked by Agent Browser SSRF policy')
      return
    }

    const candidateUrl = `https://${authority.hostHeader}/`
    void (async () => {
      let target: ResolvedProxyTarget
      try {
        target = await resolvePinnedTarget(candidateUrl, authority.port)
      } catch (err) {
        notifyBlocked(authority.hostHeader, err)
        writeSocketError(clientSocket, 403, 'Forbidden', 'Blocked by Agent Browser SSRF policy')
        return
      }

      if (closed || clientSocket.destroyed) return

      let upstreamSocket: net.Socket
      try {
        upstreamSocket = await connectPinned(dial, target.addresses, target.port, connectTimeoutMs)
      } catch {
        writeSocketError(clientSocket, 502, 'Bad Gateway', 'Failed to connect to upstream host')
        return
      }

      if (closed || clientSocket.destroyed) {
        upstreamSocket.destroy()
        return
      }
      trackSocket(upstreamSocket)

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length > 0) {
        upstreamSocket.write(head)
      }
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)

      clientSocket.on('close', () => upstreamSocket.destroy())
      upstreamSocket.on('close', () => clientSocket.destroy())
    })()
  })

  // Direct plain-HTTP WebSocket / Upgrade requests sent to the proxy.
  server.on('upgrade', (req: IncomingMessage, clientSocket: net.Socket, head: Buffer) => {
    trackSocket(clientSocket)
    if (closed) {
      writeSocketError(clientSocket, 503, 'Service Unavailable', 'Proxy closed')
      return
    }
    const parsedInput = parseAbsoluteProxyUrl(req.url, new Set(['http:', 'ws:']))
    if (!parsedInput) {
      notifyBlocked(String(req.url ?? ''), 'Invalid Upgrade target URL.')
      writeSocketError(clientSocket, 403, 'Forbidden', 'Blocked by Agent Browser SSRF policy')
      return
    }
    const normalizedHttp =
      parsedInput.protocol === 'ws:'
        ? `http:${parsedInput.toString().slice(3)}`
        : parsedInput.toString()

    void (async () => {
      let target: ResolvedProxyTarget
      try {
        target = await resolvePinnedTarget(normalizedHttp, 80)
      } catch (err) {
        notifyBlocked(parsedInput.toString(), err)
        writeSocketError(clientSocket, 403, 'Forbidden', 'Blocked by Agent Browser SSRF policy')
        return
      }

      if (closed || clientSocket.destroyed) return

      let upstreamSocket: net.Socket
      try {
        upstreamSocket = await connectPinned(dial, target.addresses, target.port, connectTimeoutMs)
      } catch {
        writeSocketError(clientSocket, 502, 'Bad Gateway', 'Failed to connect to upstream host')
        return
      }

      if (closed || clientSocket.destroyed) {
        upstreamSocket.destroy()
        return
      }
      trackSocket(upstreamSocket)

      const method = req.method && !hasCrLf(req.method) ? req.method : 'GET'
      const requestPath = `${target.url.pathname}${target.url.search}`
      const headers = filterForwardHeaders(req, target.url.host, true)
      const headerLines: string[] = [`${method} ${requestPath} HTTP/1.1`]
      for (const [k, v] of Object.entries(headers)) {
        if (hasCrLf(k)) continue
        if (Array.isArray(v)) {
          for (const item of v) {
            if (!hasCrLf(item)) headerLines.push(`${k}: ${item}`)
          }
        } else if (!hasCrLf(v)) {
          headerLines.push(`${k}: ${v}`)
        }
      }
      headerLines.push('', '')
      upstreamSocket.write(headerLines.join('\r\n'))
      if (head && head.length > 0) {
        upstreamSocket.write(head)
      }
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)

      clientSocket.on('close', () => upstreamSocket.destroy())
      upstreamSocket.on('close', () => clientSocket.destroy())
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  boundPort = (server.address() as AddressInfo).port

  return {
    port: boundPort,
    proxyUrl: `http://127.0.0.1:${boundPort}`,
    close: async () => {
      if (closed) return
      closed = true
      for (const sock of [...activeSockets]) {
        try {
          sock.destroy()
        } catch {
          /* ignore */
        }
      }
      activeSockets.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}
