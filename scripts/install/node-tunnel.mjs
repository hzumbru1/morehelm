#!/usr/bin/env node
/**
 * MoreHelm zero-dependency outbound reverse-tunnel client (Node 24+ ESM).
 *
 * Connects outbound over TLS/WebSocket to `wss://<hub>/api/nodes/tunnel` using
 * Node's built-in `WebSocket` and `fetch`, multiplexing HTTP requests and
 * WebSocket streams strictly to local `127.0.0.1:<openTerminalPort>` while
 * keeping `open-terminal.key` strictly local to the workstation.
 *
 * When `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are configured, also
 * runs an allowlisted loopback-only HTTP callback forwarder (`127.0.0.1:0`) so
 * agents on the workstation can call back to a Cloudflare Access-protected hub
 * with zero public Access bypass rules.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

/**
 * v2 adds the loopback model channel (`http_req_head.targetPort`), hello
 * `clientVersion` / `capabilities` / `previousDisconnect`. Hubs accept v1 and v2.
 */
export const PROTOCOL_VERSION = 2
export const CLIENT_VERSION = '2.0.0'
export const CLIENT_CAPABILITIES = ['loopback-model']
/** Local model servers the hub may reach through the tunnel (llama.cpp/vLLM/LM Studio/Ollama/etc.). */
export const LOOPBACK_MODEL_PORTS = Object.freeze([8080, 8888, 11434, 1234, 8000])
const LOOPBACK_MODEL_PORT_SET = new Set(LOOPBACK_MODEL_PORTS)

function resolveLoopbackModelOrigin(port) {
  switch (port) {
    case 8080:
      return 'http://127.0.0.1:8080'
    case 8888:
      return 'http://127.0.0.1:8888'
    case 11434:
      return 'http://127.0.0.1:11434'
    case 1234:
      return 'http://127.0.0.1:1234'
    case 8000:
      return 'http://127.0.0.1:8000'
    default:
      return null
  }
}
const LOOPBACK_MODEL_EXACT_PATHS = new Set([
  '/api/tags',
  '/api/show',
  '/api/capabilities',
  '/api/inference/loaded-models',
])
const LOOPBACK_MODEL_METHODS = new Set(['GET', 'POST', 'HEAD'])
export const DEFAULT_BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10000, 30000])
export const DEFAULT_PAUSED_BACKOFF_MS = Object.freeze([30000, 60000])
export const CHUNK_RAW_BYTES = 256 * 1024
export const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024
export const MAX_INFLIGHT_HTTP = 64
export const MAX_OPEN_WS = 32
export const MAX_HTTP_REQ_BODY_BYTES = 26 * 1024 * 1024
export const MAX_CALLBACK_REQ_BODY_BYTES = 8 * 1024 * 1024
export const MAX_STREAM_OUTBOUND_BUFFERED_BYTES = 4 * 1024 * 1024

export const CLOSE_REPLACED = 4001
export const CLOSE_REVOKED = 4003
export const CLOSE_PAUSED = 4004

const ALLOWED_CALLBACK_EXACT_PATHS = new Set([
  '/api/computer-use/mcp',
  '/api/agent-browser/mcp',
  '/api/web-search/mcp',
  '/api/cad/mcp',
  '/api/browser-bridge/mcp',
  '/api/connectors/mcp',
])
const SHARED_MODEL_CALLBACK_RE =
  /^\/api\/shared-models\/[A-Za-z0-9._-]{1,64}\/v1\/(?:models|chat\/completions|responses)$/
const AUTH_REWRITE_PREFIXES = ['/api/terminals/', '/desktop/stream', '/agents/sessions/']
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/
const HOP_BY_HOP_REQ = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'proxy-authorization',
  'content-length',
  'authorization',
])
const HOP_BY_HOP_RES = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'upgrade',
])
const HOP_BY_HOP_CALLBACK_REQ = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'content-length',
  'cf-access-client-id',
  'cf-access-client-secret',
])

function isLoopbackOrTailnetHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true
  if (h.endsWith('.ts.net')) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (ipv4) {
    const a = Number(ipv4[1])
    const b = Number(ipv4[2])
    const c = Number(ipv4[3])
    const d = Number(ipv4[4])
    if (a <= 255 && b <= 255 && c <= 255 && d <= 255) {
      if (a === 127) return true
      // Tailscale CGNAT range 100.64.0.0/10
      if (a === 100 && b >= 64 && b <= 127) return true
    }
  }
  return false
}

/** Convert MOREHELM_HUB_URL to wss://.../api/nodes/tunnel (refusing insecure ws:// on public hosts). */
export function resolveTunnelWsUrl(hubUrl, options = {}) {
  const raw = String(hubUrl ?? '').trim()
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`Invalid MOREHELM_HUB_URL: ${raw}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`MOREHELM_HUB_URL must use http:// or https:// (got ${parsed.protocol})`)
  }
  if (
    parsed.protocol === 'http:' &&
    !options.allowInsecureWs &&
    !isLoopbackOrTailnetHost(parsed.hostname)
  ) {
    throw new Error(
      `Refusing insecure ws:// tunnel to public host "${parsed.hostname}"; use https:// (or set MOREHELM_ALLOW_INSECURE_TUNNEL_WS=1 for local dev)`,
    )
  }
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  const basePath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = `${basePath}/api/nodes/tunnel`
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString()
}

function safeClientCloseCode(code) {
  return typeof code === 'number' && (code === 1000 || (code >= 3000 && code <= 4999)) ? code : 1000
}

function truncateUtf8Bytes(str, maxBytes = 123) {
  const buf = Buffer.from(String(str ?? ''), 'utf8')
  if (buf.length <= maxBytes) return buf.toString('utf8')
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

function safeCloseWs(sock, code = 1000, reason = '') {
  if (!sock) return
  try {
    sock.close(safeClientCloseCode(code), truncateUtf8Bytes(reason, 123))
  } catch {
    // Already closing or closed.
  }
}

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/
const FORBIDDEN_PROP_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

function copySafeForwardHeaders(rawHeaders, skipSet) {
  const extraSkip = new Set()
  const connHeader = rawHeaders?.connection ?? rawHeaders?.Connection
  if (typeof connHeader === 'string') {
    for (const part of connHeader.split(',')) {
      const name = part.trim().toLowerCase()
      if (name) extraSkip.add(name)
    }
  }
  const entries = []
  for (const [k, v] of Object.entries(rawHeaders ?? {})) {
    const lk = k.toLowerCase()
    if (
      v === undefined ||
      !HTTP_HEADER_NAME_RE.test(lk) ||
      FORBIDDEN_PROP_NAMES.has(lk) ||
      skipSet.has(lk) ||
      extraSkip.has(lk) ||
      lk.startsWith('sec-websocket-')
    ) {
      continue
    }
    entries.push([lk, Array.isArray(v) ? v.join(', ') : String(v)])
  }
  return entries
}

/** Strict relative path check for local Open Terminal forwarding (no scheme/host/traversal/controls). */
export function isSafeLocalPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 128 * 1024) {
    return false
  }
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) return false
  if (/[\x00-\x1f\x7f\\]/.test(rawPath)) return false
  const pathname = rawPath.split('?')[0] ?? ''
  if (pathname.split('/').some((seg) => seg === '..')) return false
  try {
    const decoded = decodeURIComponent(pathname)
    if (decoded.includes('\\') || decoded.split('/').some((seg) => seg === '..')) return false
  } catch {
    return false
  }
  return true
}

/**
 * Strict allowlist for the loopback model channel: port in LOOPBACK_MODEL_PORTS,
 * method GET/POST/HEAD, and path `/v1/...` (query allowed) or exactly
 * one of LOOPBACK_MODEL_EXACT_PATHS. Encoded dots/separators are refused.
 */
export function isAllowedLoopbackModelRequest(port, rawPath, method = 'GET') {
  if (!Number.isInteger(port) || !LOOPBACK_MODEL_PORT_SET.has(port)) return false
  if (!LOOPBACK_MODEL_METHODS.has(String(method ?? '').toUpperCase())) return false
  if (!isSafeLocalPath(rawPath) || rawPath.length > 8192) return false
  const q = rawPath.indexOf('?')
  const pathname = q === -1 ? rawPath : rawPath.slice(0, q)
  if (/%(?:2e|2f|5c|00)/i.test(pathname)) return false
  if (pathname.split('/').some((seg) => seg === '.' || seg === '..')) return false
  if (LOOPBACK_MODEL_EXACT_PATHS.has(pathname)) return q === -1
  return pathname.startsWith('/v1/') && pathname.length > 4
}

/**
 * Call a local model server. Not `fetch`: that gives up after 300 s without headers,
 * and a slow machine can take longer to read a long prompt. The hub sets the deadline
 * and cancels through `signal`.
 */
function requestLocalModel(url, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method,
        // The hub is told nothing about compression, so none may be used.
        headers: { ...Object.fromEntries(headers), 'accept-encoding': 'identity' },
        agent: false,
        signal,
      },
      (res) => {
        const resHeaders = new Headers()
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) resHeaders.set(name, Array.isArray(value) ? value.join(', ') : value)
        }
        resolve({ status: res.statusCode, headers: resHeaders, body: Readable.toWeb(res) })
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

/** Parse `MOREHELM_TUNNEL_BACKOFF_MS`-style comma lists (50 ms .. 10 min each); fallback when invalid. */
export function parseBackoffList(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return [...fallback]
  const vals = raw.split(',').map((s) => Number(s.trim()))
  if (vals.length === 0 || vals.some((v) => !Number.isInteger(v) || v < 50 || v > 600_000)) return [...fallback]
  return vals
}

function tokenFingerprint(token) {
  return createHash('sha256').update(String(token ?? ''), 'utf8').digest('hex').slice(0, 16)
}

/** Where the permanent-revoke marker lives: MOREHELM_TUNNEL_REVOKED_FILE or `tunnel.revoked` beside tunnel.key. */
export function resolveRevokedMarkerPath(vars, tunnelKeyFile) {
  const explicit = String(vars?.MOREHELM_TUNNEL_REVOKED_FILE ?? '').trim()
  if (explicit) return explicit
  return tunnelKeyFile ? path.join(path.dirname(tunnelKeyFile), 'tunnel.revoked') : ''
}

/**
 * Supervisors (launcher loop, windows-task.ps1) stop restarting the client while
 * this marker exists; the installer deletes it when it writes fresh credentials.
 */
export function writeRevokedMarker(markerPath, reason, token) {
  if (!markerPath) return false
  try {
    const body = JSON.stringify({ reason, at: new Date().toISOString(), keyFingerprint: tokenFingerprint(token) })
    fs.writeFileSync(markerPath, `${body}\n`, { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

/**
 * `none` (no marker), `revoked` (marker matches the current key, or is unreadable),
 * or `cleared` (the key changed since the revoke, so the stale marker was removed).
 */
export function checkRevokedMarker(markerPath, token) {
  if (!markerPath || !fs.existsSync(markerPath)) return 'none'
  let parsed = null
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
  } catch {
    return 'revoked'
  }
  if (parsed && typeof parsed.keyFingerprint === 'string' && parsed.keyFingerprint !== tokenFingerprint(token)) {
    try {
      fs.unlinkSync(markerPath)
    } catch {
      return 'revoked'
    }
    return 'cleared'
  }
  return 'revoked'
}

/** Where the single-instance PID lock lives: MOREHELM_TUNNEL_PID_FILE or `node-tunnel.pid` beside tunnel.key. */
export function resolvePidLockPath(vars, tunnelKeyFile) {
  const explicit = String(vars?.MOREHELM_TUNNEL_PID_FILE ?? '').trim()
  if (explicit) return explicit
  return tunnelKeyFile ? path.join(path.dirname(tunnelKeyFile), 'node-tunnel.pid') : ''
}

function readPidLock(lockPath) {
  if (!lockPath || !fs.existsSync(lockPath)) return null
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim()
    if (!raw) return null
    if (/^\d+$/.test(raw)) return { pid: Number(raw) }
    const parsed = JSON.parse(raw)
    if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) return parsed
  } catch {
    return null
  }
  return null
}

function isProcessAlive(pid, killFn) {
  try {
    killFn(pid, 0)
    return true
  } catch (err) {
    return Boolean(err && err.code === 'EPERM')
  }
}

/** True only when `pid` is visibly running this script; unknown counts as no. */
export function isTunnelProcess(pid) {
  const id = String(Number(pid))
  try {
    if (process.platform === 'linux') return fs.readFileSync(`/proc/${id}/cmdline`, 'utf8').includes('node-tunnel')
    const [file, args] =
      process.platform === 'win32'
        ? ['powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${id}").CommandLine`]]
        : ['ps', ['-p', id, '-o', 'command=']]
    return execFileSync(file, args, { encoding: 'utf8', timeout: 5000 }).includes('node-tunnel')
  } catch {
    return false
  }
}

/**
 * Ensures only one `node-tunnel.mjs` instance runs for a given credential directory.
 * If an older instance is still alive, sends SIGTERM (and SIGKILL after `waitMs`)
 * before recording our PID, preventing duplicate-process reconnect loops.
 */
export async function acquireTunnelPidLock(
  lockPath,
  {
    currentPid = process.pid,
    deviceId = '',
    kill = process.kill.bind(process),
    isTunnel = isTunnelProcess,
    waitMs = 1500,
    pollMs = 50,
    log = (msg) => process.stderr.write(`[node-tunnel] ${msg}\n`),
  } = {},
) {
  if (!lockPath) return { lockPath: '', replacedPid: null, release: () => {} }
  let replacedPid = null
  const existing = readPidLock(lockPath)
  if (existing && existing.pid > 0 && existing.pid !== currentPid && isProcessAlive(existing.pid, kill) && isTunnel(existing.pid)) {
    replacedPid = existing.pid
    try {
      kill(existing.pid, 'SIGTERM')
    } catch {
      // Already exited or not permitted.
    }
    const deadline = Date.now() + Math.max(0, waitMs)
    while (Date.now() < deadline && isProcessAlive(existing.pid, kill)) {
      await new Promise((r) => setTimeout(r, Math.max(5, pollMs)))
    }
    if (isProcessAlive(existing.pid, kill)) {
      try {
        kill(existing.pid, 'SIGKILL')
      } catch {
        // Best-effort.
      }
    }
    log(`replaced previous tunnel instance (pid ${existing.pid})`)
  }
  const body = `${JSON.stringify({ pid: currentPid, deviceId, startedAt: new Date().toISOString() })}\n`
  const tmpPath = `${lockPath}.${currentPid}.tmp`
  try {
    fs.writeFileSync(tmpPath, body, { mode: 0o600 })
    fs.renameSync(tmpPath, lockPath)
  } catch {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup errors.
    }
    try {
      fs.writeFileSync(lockPath, body, { mode: 0o600 })
    } catch {
      // Best-effort lockfile write.
    }
  }
  let released = false
  const release = () => {
    if (released) return
    released = true
    const cur = readPidLock(lockPath)
    if (cur && cur.pid === currentPid) {
      try {
        fs.unlinkSync(lockPath)
      } catch {
        // Ignore missing/locked file on exit.
      }
    }
  }
  return { lockPath, replacedPid, release }
}

/** Strict allowlist for loopback Cloudflare Access agent callback forwarding. */
export function isAllowedCallbackPath(rawPath) {
  if (!isSafeLocalPath(rawPath)) return false
  const pathname = rawPath.split('?')[0] ?? ''
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return false
  }
  if (decoded.startsWith('//') || decoded.includes('\\')) return false
  if (decoded.split('/').some((seg) => seg === '..' || seg === '.')) return false
  if (ALLOWED_CALLBACK_EXACT_PATHS.has(decoded)) return true
  return SHARED_MODEL_CALLBACK_RE.test(decoded)
}

/**
 * Substitute local open-terminal.key into empty-token first-frame auth messages
 * across all three Open Terminal WebSocket surfaces (/api/terminals/, /desktop/stream,
 * /agents/sessions/) while preserving extra fields such as `cursor`.
 */
export function rewriteTerminalAuthFrame(wsPath, text, localKey) {
  if (!localKey || typeof text !== 'string' || typeof wsPath !== 'string') return text
  const pathname = wsPath.split('?')[0] ?? ''
  const matches = AUTH_REWRITE_PREFIXES.some((p) =>
    p.endsWith('/') ? pathname.startsWith(p) : pathname === p || pathname.startsWith(`${p}/`),
  )
  if (!matches) return text
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return text
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.type !== 'auth' ||
    parsed.token !== ''
  ) {
    return text
  }
  return JSON.stringify({ ...parsed, token: localKey })
}

/** Parse a KEY=VALUE env file safely without executing shell commands. */
export function parseTunnelEnvFile(content) {
  const entries = []
  if (typeof content !== 'string') return {}
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    if (!ENV_KEY_RE.test(key)) continue
    let val = line.slice(eqIdx + 1).trim()
    if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      // Decode POSIX/PowerShell single-quoted escapes ('\'') written by install.sh / install.ps1.
      val = val.slice(1, -1).replace(/'\\''/g, "'")
    } else if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1).replace(/\\(["\\])/g, '$1')
    }
    entries.push([key, val])
  }
  return Object.fromEntries(entries)
}

/** Split UTF-8 text into byte-bounded chunks without splitting multibyte code points. */
export function chunkUtf8Text(text, maxBytes = CHUNK_RAW_BYTES) {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return [text]
  const out = []
  let offset = 0
  while (offset < buf.length) {
    let end = Math.min(offset + maxBytes, buf.length)
    if (end < buf.length) {
      while (end > offset && (buf[end] & 0xc0) === 0x80) end -= 1
    }
    if (end === offset) end = Math.min(offset + maxBytes, buf.length)
    out.push(buf.subarray(offset, end).toString('utf8'))
    offset = end
  }
  return out
}

function chunkBuffer(buf, chunkSize = CHUNK_RAW_BYTES) {
  if (buf.length === 0) return [Buffer.alloc(0)]
  const out = []
  for (let i = 0; i < buf.length; i += chunkSize) {
    out.push(buf.subarray(i, Math.min(i + chunkSize, buf.length)))
  }
  return out
}

function readStreamBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        req.resume()
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(chunks.length > 0 ? Buffer.concat(chunks) : null)
    })
    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

/**
 * Start a loopback-only HTTP forwarder (`127.0.0.1:0`) that injects
 * `CF-Access-Client-Id` / `CF-Access-Client-Secret` ONLY for allowlisted
 * MoreHelm agent callback routes.
 */
export async function startCallbackProxy({
  hubUrl,
  cfAccessClientId,
  cfAccessClientSecret,
  maxBodyBytes = MAX_CALLBACK_REQ_BODY_BYTES,
}) {
  const baseHub = new URL(hubUrl)
  const basePath = baseHub.pathname.replace(/\/+$/, '')

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url ?? ''
    if (!isAllowedCallbackPath(rawUrl)) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'callback path not allowed' }))
      return
    }
    const ac = new AbortController()
    let nodeStream = null
    const onClose = () => {
      if (!res.writableEnded) {
        ac.abort()
        nodeStream?.destroy()
      }
    }
    res.once('close', onClose)
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const hasBody = method !== 'GET' && method !== 'HEAD'
      const bodyBuf = hasBody ? await readStreamBody(req, maxBodyBytes) : null
      const target = new URL(`${basePath}${rawUrl}`, baseHub.origin)
      const fwdHeaders = new Headers(copySafeForwardHeaders(req.headers, HOP_BY_HOP_CALLBACK_REQ))
      fwdHeaders.set('cf-access-client-id', cfAccessClientId)
      fwdHeaders.set('cf-access-client-secret', cfAccessClientSecret)

      const upstream = await fetch(target.toString(), {
        method,
        headers: fwdHeaders,
        body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
        redirect: 'manual',
        signal: ac.signal,
      })
      if (res.destroyed || res.writableEnded) {
        void upstream.body?.cancel().catch(() => {})
        return
      }
      const outHeaderEntries = []
      upstream.headers.forEach((val, key) => {
        const lk = key.toLowerCase()
        if (!HOP_BY_HOP_RES.has(lk) && !FORBIDDEN_PROP_NAMES.has(lk)) outHeaderEntries.push([key, val])
      })
      res.writeHead(upstream.status, Object.fromEntries(outHeaderEntries))
      if (
        !upstream.body ||
        method === 'HEAD' ||
        upstream.status === 204 ||
        upstream.status === 205 ||
        upstream.status === 304
      ) {
        res.off('close', onClose)
        res.end()
        return
      }
      nodeStream = Readable.fromWeb(upstream.body)
      res.once('finish', () => res.off('close', onClose))
      nodeStream.on('error', () => {
        if (!res.writableEnded && !res.destroyed) res.end()
      })
      nodeStream.pipe(res)
    } catch (err) {
      res.off('close', onClose)
      if (res.writableEnded || res.destroyed) return
      if (res.headersSent) {
        res.destroy()
        return
      }
      const status = err && typeof err === 'object' && err.statusCode === 413 ? 413 : 502
      const errHeaders =
        status === 413
          ? { 'content-type': 'application/json', connection: 'close' }
          : { 'content-type': 'application/json' }
      res.writeHead(status, errHeaders)
      res.end(JSON.stringify({ error: status === 413 ? 'payload too large' : 'upstream callback failed' }))
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    server.close()
    throw new Error('Failed to bind loopback callback proxy')
  }
  return {
    port: addr.port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

function jitter(ms) {
  const factor = 0.8 + Math.random() * 0.4
  return Math.max(10, Math.round(ms * factor))
}

function toHttpProbeUrl(wsUrl) {
  const u = new URL(wsUrl)
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
  return u.toString()
}

/**
 * Create a self-reconnecting outbound reverse-tunnel client.
 * Returns `{ start(), stop(), getCallbackProxyPort(), isConnected() }`.
 */
export function createNodeTunnelClient(config) {
  const wsUrl = resolveTunnelWsUrl(config.hubUrl, { allowInsecureWs: Boolean(config.allowInsecureWs) })
  const httpProbeUrl = toHttpProbeUrl(wsUrl)
  const deviceId = String(config.deviceId ?? '').trim()
  const tunnelToken = String(config.tunnelToken ?? '').trim()
  if (!deviceId || !tunnelToken) {
    throw new Error('MOREHELM_DEVICE_ID and tunnelToken are required')
  }
  const openTerminalPort = Number(config.openTerminalPort ?? 18080)
  if (!Number.isInteger(openTerminalPort) || openTerminalPort < 1 || openTerminalPort > 65535) {
    throw new Error(`Invalid openTerminalPort: ${String(config.openTerminalPort)}`)
  }
  const openTerminalKeyFile = String(config.openTerminalKeyFile ?? '').trim()
  const tunnelKeyFile = String(config.tunnelKeyFile ?? '').trim()
  let openTerminalKey = String(config.openTerminalKey ?? '').trim()
  let activeTunnelToken = tunnelToken
  const cfId = String(config.cfAccessClientId ?? '').trim()
  const cfSec = String(config.cfAccessClientSecret ?? '').trim()
  const backoffSteps = config.backoffMs ?? [1000, 2000, 5000, 10000, 30000]
  const pausedRange = config.pausedBackoffRangeMs ?? [30000, 60000]
  const watchdogMs = config.watchdogMs ?? 45_000
  const maxConsecutive401 = config.maxConsecutive401 ?? 5
  const log = config.logger ?? ((msg) => process.stderr.write(`[node-tunnel] ${msg}\n`))

  const refreshSecretsFromDisk = () => {
    if (tunnelKeyFile) {
      const fresh = readSecretFile(tunnelKeyFile)
      if (fresh) activeTunnelToken = fresh
    }
    if (openTerminalKeyFile) {
      const freshOt = readSecretFile(openTerminalKeyFile)
      if (freshOt) openTerminalKey = freshOt
    }
  }

  let stopped = false
  let connected = false
  let sessionGen = 0
  let ws = null
  let callbackProxy = null
  let reconnectTimer = null
  let watchdogTimer = null
  let attempt = 0
  let consecutive401 = 0
  let lastActivityAt = 0

  const inflightHttp = new Map() // id -> { controller, head, chunks, totalBytes, dispatched }
  const openWsStreams = new Map() // id -> { localWs, path, firstTextHandled, rxChunks, rxBytes, rxBinary }

  const buildHubHeaders = () => {
    const h = {
      Authorization: `Bearer ${activeTunnelToken}`,
      'X-MoreHelm-Device-Id': deviceId,
    }
    if (cfId && cfSec) {
      h['CF-Access-Client-Id'] = cfId
      h['CF-Access-Client-Secret'] = cfSec
    }
    return h
  }

  const sendHub = (frame) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  const cleanupSessionResources = () => {
    if (watchdogTimer) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    for (const entry of inflightHttp.values()) {
      entry.controller?.abort()
    }
    inflightHttp.clear()
    for (const stream of openWsStreams.values()) {
      safeCloseWs(stream.localWs, 1000, 'tunnel closed')
    }
    openWsStreams.clear()
  }

  const executeLocalHttp = async (id, head, bodyBuf) => {
    const entry = inflightHttp.get(id)
    if (!entry) return
    const controller = entry.controller
    const isLoopbackModel = head.targetPort !== undefined
    if (isLoopbackModel && !isAllowedLoopbackModelRequest(head.targetPort, head.path, head.method)) {
      inflightHttp.delete(id)
      sendHub({
        type: 'http_res_err',
        id,
        code: 'BAD_PATH',
        message: 'loopback model request port, method, or path is not allowed',
      })
      return
    }
    const targetOrigin = isLoopbackModel
      ? resolveLoopbackModelOrigin(head.targetPort)
      : `http://127.0.0.1:${openTerminalPort}`
    if (!targetOrigin) {
      inflightHttp.delete(id)
      sendHub({ type: 'http_res_err', id, code: 'BAD_PATH', message: 'loopback model port is not allowed' })
      return
    }
    try {
      const headers = new Headers(copySafeForwardHeaders(head.headers, HOP_BY_HOP_REQ))
      if (isLoopbackModel) {
        if (
          typeof head.upstreamBearer === 'string' &&
          head.upstreamBearer.length > 0 &&
          head.upstreamBearer.length <= 4096 &&
          !/[\x00-\x1f\x7f]/.test(head.upstreamBearer)
        ) {
          headers.set('authorization', `Bearer ${head.upstreamBearer}`)
        }
      } else if (openTerminalKey) {
        headers.set('authorization', `Bearer ${openTerminalKey}`)
      }

      const body = bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined
      const url = `${targetOrigin}${head.path}`
      const init = { method: head.method, headers, body, signal: controller.signal }
      const res = isLoopbackModel
        ? await requestLocalModel(url, init)
        : await fetch(url, { ...init, redirect: 'manual' })
      if (controller.signal.aborted) return

      const resHeaderEntries = []
      res.headers.forEach((v, k) => {
        const lk = k.toLowerCase()
        if (!HOP_BY_HOP_RES.has(lk) && !FORBIDDEN_PROP_NAMES.has(lk)) resHeaderEntries.push([lk, v])
      })
      if (!sendHub({ type: 'http_res_head', id, status: res.status, headers: Object.fromEntries(resHeaderEntries) })) return

      if (res.body && head.method !== 'HEAD' && res.status !== 204 && res.status !== 205 && res.status !== 304) {
        const reader = res.body.getReader()
        try {
          while (!controller.signal.aborted) {
            const { done, value } = await reader.read()
            if (done) break
            const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            for (const slice of chunkBuffer(buf, CHUNK_RAW_BYTES)) {
              while (
                !controller.signal.aborted &&
                ws &&
                ws.readyState === WebSocket.OPEN &&
                ws.bufferedAmount > MAX_STREAM_OUTBOUND_BUFFERED_BYTES
              ) {
                await new Promise((r) => setTimeout(r, 20))
              }
              if (controller.signal.aborted) break
              if (!sendHub({ type: 'http_res_chunk', id, dataBase64: slice.toString('base64') })) {
                controller.abort()
                return
              }
            }
          }
        } finally {
          reader.releaseLock()
        }
      }
      if (!controller.signal.aborted) {
        sendHub({ type: 'http_res_end', id })
      }
    } catch (err) {
      if (controller.signal.aborted) return
      const causeCode = err?.cause?.code ?? err?.code ?? ''
      const code =
        causeCode === 'ECONNREFUSED'
          ? 'ECONNREFUSED'
          : err?.name === 'TimeoutError'
            ? 'TIMEOUT'
            : 'UPSTREAM'
      sendHub({
        type: 'http_res_err',
        id,
        code,
        message: String(
          err?.message ?? (isLoopbackModel ? 'local model server request failed' : 'local open-terminal request failed'),
        ).slice(0, 500),
      })
    } finally {
      inflightHttp.delete(id)
    }
  }

  const handleWsOpen = (frame) => {
    if (!isSafeLocalPath(frame.path)) {
      sendHub({ type: 'ws_open_err', id: frame.id, status: 400, message: 'invalid ws path' })
      return
    }
    if (openWsStreams.size >= MAX_OPEN_WS) {
      sendHub({ type: 'ws_open_err', id: frame.id, status: 503, message: 'too many open streams' })
      return
    }
    const localHeaderEntries = copySafeForwardHeaders(frame.headers, HOP_BY_HOP_REQ)
    if (openTerminalKey) localHeaderEntries.push(['Authorization', `Bearer ${openTerminalKey}`])
    const localHeaders = Object.fromEntries(localHeaderEntries)

    const localWs = new WebSocket(`ws://127.0.0.1:${openTerminalPort}${frame.path}`, {
      headers: localHeaders,
    })
    localWs.binaryType = 'arraybuffer'
    const stream = {
      localWs,
      path: frame.path,
      opened: false,
      firstTextHandled: false,
      rxChunks: [],
      rxBytes: 0,
      rxBinary: false,
    }
    openWsStreams.set(frame.id, stream)

    localWs.addEventListener('open', () => {
      stream.opened = true
      sendHub({ type: 'ws_opened', id: frame.id })
    })
    localWs.addEventListener('message', (ev) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      if (ws.bufferedAmount > MAX_STREAM_OUTBOUND_BUFFERED_BYTES) {
        openWsStreams.delete(frame.id)
        safeCloseWs(localWs, 1000, 'tunnel backpressure')
        sendHub({ type: 'ws_close', id: frame.id, code: 1013, reason: 'tunnel backpressure' })
        return
      }
      if (typeof ev.data === 'string') {
        const slices = chunkUtf8Text(ev.data, CHUNK_RAW_BYTES)
        for (let i = 0; i < slices.length; i += 1) {
          sendHub({
            type: 'ws_data',
            id: frame.id,
            binary: false,
            data: slices[i],
            fin: i === slices.length - 1,
          })
        }
      } else {
        const buf =
          ev.data instanceof ArrayBuffer
            ? Buffer.from(ev.data)
            : ArrayBuffer.isView(ev.data)
              ? Buffer.from(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
              : Buffer.from(String(ev.data), 'utf8')
        const slices = chunkBuffer(buf, CHUNK_RAW_BYTES)
        for (let i = 0; i < slices.length; i += 1) {
          sendHub({
            type: 'ws_data',
            id: frame.id,
            binary: true,
            data: slices[i].toString('base64'),
            fin: i === slices.length - 1,
          })
        }
      }
    })
    localWs.addEventListener('error', () => {
      if (!stream.opened) {
        openWsStreams.delete(frame.id)
        sendHub({ type: 'ws_open_err', id: frame.id, message: 'local websocket connection failed' })
      }
    })
    localWs.addEventListener('close', (ev) => {
      const existed = openWsStreams.delete(frame.id)
      if (!stream.opened) {
        if (existed) {
          sendHub({ type: 'ws_open_err', id: frame.id, message: 'local websocket closed before open' })
        }
        return
      }
      sendHub({
        type: 'ws_close',
        id: frame.id,
        code: typeof ev.code === 'number' ? ev.code : 1000,
        reason: typeof ev.reason === 'string' ? ev.reason.slice(0, 123) : '',
      })
    })
  }

  const handleHubFrame = (frame) => {
    lastActivityAt = Date.now()
    switch (frame.type) {
      case 'ping':
        sendHub({ type: 'pong', ts: frame.ts })
        return
      case 'pong':
        return
      case 'http_req_head': {
        if (frame.targetPort !== undefined) {
          if (!isAllowedLoopbackModelRequest(frame.targetPort, frame.path, frame.method)) {
            sendHub({
              type: 'http_res_err',
              id: frame.id,
              code: 'BAD_PATH',
              message: 'loopback model request port, method, or path is not allowed',
            })
            return
          }
        } else if (!isSafeLocalPath(frame.path)) {
          sendHub({ type: 'http_res_err', id: frame.id, code: 'BAD_PATH', message: 'invalid request path' })
          return
        }
        if (inflightHttp.size >= MAX_INFLIGHT_HTTP) {
          sendHub({ type: 'http_res_err', id: frame.id, code: 'UPSTREAM', message: 'too many concurrent requests' })
          return
        }
        const entry = {
          controller: new AbortController(),
          head: frame,
          chunks: [],
          totalBytes: 0,
          dispatched: !frame.hasBody,
        }
        inflightHttp.set(frame.id, entry)
        if (!frame.hasBody) {
          void executeLocalHttp(frame.id, frame, null)
        }
        return
      }
      case 'http_req_chunk': {
        const entry = inflightHttp.get(frame.id)
        if (!entry || entry.dispatched) return
        const piece = Buffer.from(frame.dataBase64, 'base64')
        entry.totalBytes += piece.length
        if (entry.totalBytes > MAX_HTTP_REQ_BODY_BYTES) {
          inflightHttp.delete(frame.id)
          sendHub({ type: 'http_res_err', id: frame.id, code: 'UPSTREAM', message: 'request body too large' })
          return
        }
        entry.chunks.push(piece)
        return
      }
      case 'http_req_end': {
        const entry = inflightHttp.get(frame.id)
        if (!entry || entry.dispatched) return
        entry.dispatched = true
        const bodyBuf = entry.chunks.length > 0 ? Buffer.concat(entry.chunks) : null
        entry.chunks.length = 0
        void executeLocalHttp(frame.id, entry.head, bodyBuf)
        return
      }
      case 'http_cancel': {
        const entry = inflightHttp.get(frame.id)
        if (entry) {
          entry.controller.abort()
          inflightHttp.delete(frame.id)
        }
        return
      }
      case 'ws_open':
        handleWsOpen(frame)
        return
      case 'ws_data': {
        const stream = openWsStreams.get(frame.id)
        if (!stream || stream.localWs.readyState !== WebSocket.OPEN) return
        const piece = frame.binary ? Buffer.from(frame.data, 'base64') : Buffer.from(frame.data, 'utf8')
        if (stream.rxChunks.length === 0) stream.rxBinary = Boolean(frame.binary)
        stream.rxBytes += piece.length
        if (stream.rxBytes > MAX_WS_MESSAGE_BYTES) {
          openWsStreams.delete(frame.id)
          safeCloseWs(stream.localWs, 1000, 'message too big')
          sendHub({ type: 'ws_close', id: frame.id, code: 1009, reason: 'message too big' })
          return
        }
        stream.rxChunks.push(piece)
        if (!frame.fin) return
        const full = stream.rxChunks.length === 1 ? stream.rxChunks[0] : Buffer.concat(stream.rxChunks)
        stream.rxChunks.length = 0
        stream.rxBytes = 0
        if (stream.localWs.bufferedAmount > MAX_STREAM_OUTBOUND_BUFFERED_BYTES) {
          openWsStreams.delete(frame.id)
          safeCloseWs(stream.localWs, 1000, 'local backpressure')
          sendHub({ type: 'ws_close', id: frame.id, code: 1013, reason: 'local backpressure' })
          return
        }
        try {
          if (stream.rxBinary) {
            stream.localWs.send(full)
          } else {
            let text = full.toString('utf8')
            if (!stream.firstTextHandled) {
              stream.firstTextHandled = true
              text = rewriteTerminalAuthFrame(stream.path, text, openTerminalKey)
            }
            stream.localWs.send(text)
          }
        } catch {
          openWsStreams.delete(frame.id)
          safeCloseWs(stream.localWs, 1000, 'local send failed')
          sendHub({ type: 'ws_close', id: frame.id, code: 1011, reason: 'local send failed' })
        }
        return
      }
      case 'ws_close': {
        const stream = openWsStreams.get(frame.id)
        if (!stream) return
        openWsStreams.delete(frame.id)
        safeCloseWs(stream.localWs, frame.code, frame.reason)
        return
      }
    }
  }

  const probeHandshakeFailureStatus = async () => {
    try {
      const res = await fetch(httpProbeUrl, {
        method: 'GET',
        headers: buildHubHeaders(),
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      })
      return res.status
    } catch {
      return 0
    }
  }

  const scheduleReconnect = (delayMs, myGen) => {
    if (stopped || myGen !== sessionGen) return
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connectOnce(myGen)
    }, delayMs)
  }

  const handlePermanentRevoke = async (reason) => {
    stopped = true
    connected = false
    cleanupSessionResources()
    if (callbackProxy) {
      await callbackProxy.close().catch(() => {})
      callbackProxy = null
    }
    config.onStateChange?.('revoked', reason)
    config.onPermanentRevoke?.(reason)
  }

  const connectOnce = (myGen) => {
    if (stopped || myGen !== sessionGen) return
    refreshSecretsFromDisk()
    let opened = false
    let abandoned = false
    const socket = new WebSocket(wsUrl, { headers: buildHubHeaders() })
    socket.binaryType = 'arraybuffer'
    ws = socket

    socket.addEventListener('open', () => {
      if (stopped || abandoned || myGen !== sessionGen || ws !== socket) {
        safeCloseWs(socket, 1000, 'stopped')
        return
      }
      opened = true
      connected = true
      attempt = 0
      consecutive401 = 0
      lastActivityAt = Date.now()
      const hello = {
        type: 'hello',
        version: PROTOCOL_VERSION,
        clientVersion: CLIENT_VERSION,
        capabilities: [...CLIENT_CAPABILITIES],
        platform: process.platform,
        hostname: os.hostname().slice(0, 128),
      }
      if (callbackProxy) hello.callbackProxyPort = callbackProxy.port
      sendHub(hello)
      config.onStateChange?.('connected')

      if (watchdogTimer) clearInterval(watchdogTimer)
      const checkMs = Math.max(50, Math.floor(watchdogMs / 3))
      watchdogTimer = setInterval(() => {
        if (abandoned || ws !== socket || socket.readyState !== WebSocket.OPEN) return
        const idle = Date.now() - lastActivityAt
        if (idle > watchdogMs) {
          abandoned = true
          ws = null
          connected = false
          log(`tunnel silent for ${idle}ms; reconnecting`)
          cleanupSessionResources()
          safeCloseWs(socket, 1000, 'watchdog timeout')
          const base = backoffSteps[Math.min(attempt, backoffSteps.length - 1)] ?? 30_000
          attempt += 1
          config.onStateChange?.('reconnecting')
          scheduleReconnect(jitter(base), myGen)
          return
        }
        sendHub({ type: 'ping', ts: Date.now() })
      }, checkMs)
      watchdogTimer.unref?.()
    })

    socket.addEventListener('message', (ev) => {
      if (abandoned || myGen !== sessionGen) return
      const text =
        typeof ev.data === 'string'
          ? ev.data
          : ev.data instanceof ArrayBuffer
            ? Buffer.from(ev.data).toString('utf8')
            : ArrayBuffer.isView(ev.data)
              ? Buffer.from(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength).toString('utf8')
              : Buffer.from(String(ev.data), 'utf8').toString('utf8')
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        return
      }
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        handleHubFrame(parsed)
      }
    })

    socket.addEventListener('error', () => {
      // Close event handles reconnect/probe cleanly.
    })

    socket.addEventListener('close', (ev) => {
      if (abandoned || myGen !== sessionGen) return
      if (ws === socket) ws = null
      connected = false
      cleanupSessionResources()
      if (stopped) return

      const code = typeof ev.code === 'number' ? ev.code : 1006
      if (code === CLOSE_REVOKED) {
        log('tunnel revoked (4003); exiting cleanly')
        void handlePermanentRevoke('close_4003')
        return
      }
      if (code === CLOSE_PAUSED) {
        const [minMs, maxMs] = pausedRange
        const delay = minMs + Math.round(Math.random() * Math.max(0, maxMs - minMs))
        config.onStateChange?.('paused')
        scheduleReconnect(delay, myGen)
        return
      }
      if (!opened) {
        void (async () => {
          const status = await probeHandshakeFailureStatus()
          if (stopped || myGen !== sessionGen) return
          if (status === 401) {
            consecutive401 += 1
            log(`tunnel handshake returned 401 (${consecutive401}/${maxConsecutive401})`)
            if (consecutive401 >= maxConsecutive401) {
              await handlePermanentRevoke('unauthorized_401')
              return
            }
            const [minMs, maxMs] = pausedRange
            scheduleReconnect(minMs + Math.round(Math.random() * Math.max(0, maxMs - minMs)), myGen)
            return
          }
          consecutive401 = 0
          const base = backoffSteps[Math.min(attempt, backoffSteps.length - 1)] ?? 30_000
          attempt += 1
          config.onStateChange?.('reconnecting')
          scheduleReconnect(jitter(base), myGen)
        })()
        return
      }
      const base = backoffSteps[Math.min(attempt, backoffSteps.length - 1)] ?? 30_000
      attempt += 1
      config.onStateChange?.('reconnecting')
      scheduleReconnect(jitter(base), myGen)
    })
  }

  return {
    async start() {
      stopped = false
      sessionGen += 1
      const myGen = sessionGen
      if (cfId && cfSec && !callbackProxy) {
        callbackProxy = await startCallbackProxy({
          hubUrl: config.hubUrl,
          cfAccessClientId: cfId,
          cfAccessClientSecret: cfSec,
        })
      }
      connectOnce(myGen)
    },
    async stop() {
      stopped = true
      sessionGen += 1
      connected = false
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      cleanupSessionResources()
      if (ws) {
        const cur = ws
        ws = null
        safeCloseWs(cur, 1000, 'client shutdown')
      }
      if (callbackProxy) {
        await callbackProxy.close().catch(() => {})
        callbackProxy = null
      }
    },
    getCallbackProxyPort: () => callbackProxy?.port ?? null,
    isConnected: () => connected,
  }
}

function readSecretFile(filePath) {
  if (!filePath) return ''
  try {
    return fs.readFileSync(filePath, 'utf8').trim()
  } catch {
    return ''
  }
}

async function runCli() {
  const envFile = process.env.MOREHELM_TUNNEL_ENV_FILE
  const fileVars = envFile && fs.existsSync(envFile) ? parseTunnelEnvFile(fs.readFileSync(envFile, 'utf8')) : {}
  const merged = { ...fileVars, ...process.env }

  const hubUrl = merged.MOREHELM_HUB_URL ?? ''
  const deviceId = merged.MOREHELM_DEVICE_ID ?? ''
  const tunnelKeyFile = merged.MOREHELM_TUNNEL_KEY_FILE ?? ''
  const tunnelToken = readSecretFile(tunnelKeyFile)
  if (!hubUrl || !deviceId || !tunnelToken) {
    process.stderr.write(
      '[node-tunnel] Missing MOREHELM_HUB_URL, MOREHELM_DEVICE_ID, or readable MOREHELM_TUNNEL_KEY_FILE.\n',
    )
    process.exit(2)
  }
  const openTerminalPort = Number(merged.MOREHELM_OPEN_TERMINAL_PORT || 18080)
  if (!Number.isInteger(openTerminalPort) || openTerminalPort < 1 || openTerminalPort > 65535) {
    process.stderr.write(`[node-tunnel] Invalid MOREHELM_OPEN_TERMINAL_PORT: ${merged.MOREHELM_OPEN_TERMINAL_PORT}\n`)
    process.exit(2)
  }
  const openTerminalKeyFile = merged.MOREHELM_OPEN_TERMINAL_KEY_FILE ?? ''
  const openTerminalKey = readSecretFile(openTerminalKeyFile)
  if (openTerminalKeyFile && !openTerminalKey) {
    process.stderr.write(
      `[node-tunnel] Warning: MOREHELM_OPEN_TERMINAL_KEY_FILE (${openTerminalKeyFile}) is missing or empty; local Open Terminal requests may return 401 until created.\n`,
    )
  }

  const revokedMarkerPath = resolveRevokedMarkerPath(merged, tunnelKeyFile)
  const markerState = checkRevokedMarker(revokedMarkerPath, tunnelToken)
  if (markerState === 'revoked') {
    process.stderr.write(
      `[node-tunnel] Revoked marker present (${revokedMarkerPath}); re-run the installer with a fresh tunnel key. Exiting 0.\n`,
    )
    process.exit(0)
  }
  if (markerState === 'cleared') {
    process.stderr.write('[node-tunnel] Cleared stale revoked marker after tunnel key update.\n')
  }

  const backoffMs = parseBackoffList(merged.MOREHELM_TUNNEL_BACKOFF_MS, DEFAULT_BACKOFF_MS)
  const parsedPaused = parseBackoffList(merged.MOREHELM_TUNNEL_PAUSED_BACKOFF_MS, DEFAULT_PAUSED_BACKOFF_MS)
  const pausedBackoffRangeMs =
    parsedPaused.length === 1 ? [parsedPaused[0], parsedPaused[0]] : [parsedPaused[0], parsedPaused[1]]
  const rawWatchdog = Number(merged.MOREHELM_TUNNEL_WATCHDOG_MS)
  const watchdogMs =
    Number.isInteger(rawWatchdog) && rawWatchdog >= 500 && rawWatchdog <= 600_000 ? rawWatchdog : 45_000

  // Keep the standalone CLI process alive across transient WS closes/probes
  // until explicit shutdown (SIGTERM/SIGINT) or permanent revocation (4003).
  const cliKeepalive = setInterval(() => {}, 60_000)

  const pidLock = await acquireTunnelPidLock(resolvePidLockPath(merged, tunnelKeyFile), { deviceId })
  process.on('exit', () => pidLock.release())

  const client = createNodeTunnelClient({
    hubUrl,
    deviceId,
    tunnelToken,
    tunnelKeyFile,
    openTerminalPort,
    openTerminalKey,
    openTerminalKeyFile,
    cfAccessClientId: merged.CF_ACCESS_CLIENT_ID ?? '',
    cfAccessClientSecret: merged.CF_ACCESS_CLIENT_SECRET ?? '',
    allowInsecureWs: merged.MOREHELM_ALLOW_INSECURE_TUNNEL_WS === '1',
    backoffMs,
    pausedBackoffRangeMs,
    watchdogMs,
    onPermanentRevoke: (reason) => {
      clearInterval(cliKeepalive)
      pidLock.release()
      writeRevokedMarker(revokedMarkerPath, reason, readSecretFile(tunnelKeyFile) || tunnelToken)
      process.stderr.write(`[node-tunnel] Permanently revoked (${reason}); exiting 0.\n`)
      process.exit(0)
    },
  })

  const shutdown = async () => {
    clearInterval(cliKeepalive)
    pidLock.release()
    await client.stop()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
  await client.start()
}

function canonicalPath(p) {
  let resolved
  try {
    resolved = fs.realpathSync(p)
  } catch {
    resolved = path.resolve(p)
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

const isDirectExec =
  Boolean(process.argv[1]) &&
  canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))
if (isDirectExec) {
  void runCli().catch((err) => {
    process.stderr.write(`[node-tunnel] Fatal: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
}
