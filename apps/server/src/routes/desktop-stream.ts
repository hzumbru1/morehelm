/**
 * Live desktop stream proxy (Scope A).
 *
 * `GET /api/devices/:id/desktop/stream` upgrades to a WebSocket and bridges the
 * browser viewer to a configured `open-terminal` device's live desktop:
 *
 *   viewer ──JSON input──▶ MoreHelm ──JSON input──▶ device `/desktop/stream`
 *   viewer ◀──binary JPEG regions── MoreHelm ◀──binary regions── device
 *
 * Open Terminal protocol (`open_terminal/desktop/native.py` + `frames.py`):
 *   - The client opens the socket and sends `{"type":"auth","token":…}` first;
 *     the device then pushes binary region packets — six big-endian uint16
 *     `[screenW, screenH, left, top, regionW, regionH]` followed by JPEG bytes
 *     (seven uint16 for H.264 video packets, which the viewer does not decode).
 *   - Client input is JSON: `mouse`, `key`, `paste`, `release` and `frameAck`
 *     (`{type:"frameAck", window, h264}`).
 *
 * The proxy relays upstream binary packets unchanged and forwards client JSON
 * input upstream. Every `frameAck` is rewritten to `h264: false`, which is how
 * the viewer forces JPEG-only regions. The device token only ever appears in
 * the upstream auth frame: never in a URL, an error message or a log line.
 *
 * Authorization matches the other device proxies and runs in `preValidation`,
 * so 401 (no session), 404 (unknown/foreign device) and 400 (local or
 * unconfigured device) are answered *before* the socket is upgraded. The same
 * checks then run on actions (5s cache) and periodically without a cache;
 * absolute session expiry is always enforced. Logout, membership removal or
 * device deletion closes both sides with a policy-violation close.
 *
 * NOTE: register this after `@fastify/websocket` — the plugin must have
 * installed its upgrade/route hooks before `{ websocket: true }` routes exist.
 */
import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import WebSocket from 'ws'
import type { Db } from '../db.js'
import {
  HttpError,
  UnauthorizedError,
  readSessionToken,
  requireSession,
} from '../tenancy.js'
import { AUDIT_ACTIONS } from '../audit.js'
import {
  loadDeviceForUse,
  writeDeviceUseAudit,
  type DeviceAccessRow,
} from '../device-access.js'
import type { OpenTerminalConfig } from '../device/open-terminal.js'
import { connectOpenTerminalDesktopStream, parseOpenTerminalConfig } from '../device/open-terminal.js'
import type {} from '@fastify/websocket'

/** Path of the live desktop stream proxy. */
export const DESKTOP_STREAM_PATH = '/api/devices/:id/desktop/stream'

/**
 * Stop relaying frames once the viewer socket already has this many bytes
 * queued. Dropping frames is the right backpressure response for a live view:
 * the viewer acknowledges frames, so the device simply keeps sending newer
 * ones instead of the server buffering an unbounded backlog.
 */
export const DESKTOP_STREAM_MAX_BUFFERED_BYTES = 8 * 1024 * 1024

/** Error text sent to the viewer when the device cannot be streamed. */
export const DESKTOP_STREAM_UNAVAILABLE = 'open-terminal desktop stream unavailable'

/** Max wait for the upstream WebSocket to connect and accept the auth frame. */
export const DESKTOP_STREAM_CONNECT_TIMEOUT_MS = 8_000

/** Max wait after upstream opens before the first binary JPEG frame must arrive. */
export const DESKTOP_STREAM_FIRST_FRAME_TIMEOUT_MS = 10_000

/** Actionable error sent to the viewer when upstream never sends a first frame. */
export const DESKTOP_STREAM_FIRST_FRAME_TIMEOUT_MESSAGE =
  'Live desktop stream timed out waiting for frames from this computer (check Open Terminal desktop capture / permissions or switch to Screenshots).'

const MAX_UPSTREAM_ERROR_LENGTH = 240
const WS_OPEN = WebSocket.OPEN
const CLOSE_NORMAL = 1000
const CLOSE_POLICY_VIOLATION = 1008
const CLOSE_UPSTREAM_FAILED = 1011
const REAUTH_CACHE_MS = 5_000
const AUTH_REVOKED_REASON = 'desktop stream session expired or revoked'

export interface DesktopStreamRouteOptions {
  connectTimeoutMs?: number
  firstFrameTimeoutMs?: number
}

interface DesktopStreamAuthorization {
  config: OpenTerminalConfig
  device: DeviceAccessRow
  userId: string
  orgId: string
  /** Absolute database session expiry, not a sliding WebSocket timeout. */
  expiresAtMs: number
}

type Reauthorize = () => Promise<boolean>

export function registerDesktopStreamRoutes(
  app: FastifyInstance,
  db: Db,
  options: DesktopStreamRouteOptions = {},
): void {
  const connectTimeoutMs = options.connectTimeoutMs ?? DESKTOP_STREAM_CONNECT_TIMEOUT_MS
  const firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? DESKTOP_STREAM_FIRST_FRAME_TIMEOUT_MS

  app.get<{ Params: { id: string } }>(
    DESKTOP_STREAM_PATH,
    {
      websocket: true,
      // Authenticate/authorize before the handshake completes.
      preValidation: async (request) => {
        await requireDesktopStreamDevice(db, request)
      },
    },
    async (socket, request) => {
      let authorization: DesktopStreamAuthorization
      try {
        authorization = await requireDesktopStreamAuthorization(db, request)
      } catch {
        // The preValidation pass succeeded seconds ago; logout/removal or a
        // deleted device since then can only be reported on the open socket.
        closeSocket(socket, CLOSE_UPSTREAM_FAILED, DESKTOP_STREAM_UNAVAILABLE)
        return
      }
      // Device-use audit: one event per desktop stream opened.
      void writeDeviceUseAudit(db, {
        orgId: authorization.orgId,
        actorUserId: authorization.userId,
        action: AUDIT_ACTIONS.deviceDesktopAccess,
        deviceId: authorization.device.id,
        ownerUserId: authorization.device.owner_user_id,
        request,
        metadata: { surface: 'stream' },
      })
      attachDesktopStream(socket, db, request, authorization, {
        connectTimeoutMs,
        firstFrameTimeoutMs,
      })
    },
  )
}

/* ------------------------------------------------------------------------- */
/* Relay                                                                     */
/* ------------------------------------------------------------------------- */

/**
 * Bridge one viewer socket to one upstream desktop stream.
 *
 * Either side closing ends both; input arriving before the upstream socket is
 * open is dropped (the viewer retries its first frame as a `frameAck`, and a
 * short-lived open window is not worth buffering input for).
 */
function attachDesktopStream(
  socket: WebSocket,
  db: Db,
  request: FastifyRequest,
  authorization: DesktopStreamAuthorization,
  timeouts: { connectTimeoutMs: number; firstFrameTimeoutMs: number },
): void {
  let upstream: WebSocket | null = null
  let finished = false
  let receivedFirstFrame = false
  let errorSent = false
  let firstFrameTimer: ReturnType<typeof setTimeout> | null = null

  const clearFirstFrameTimer = (): void => {
    if (firstFrameTimer) {
      clearTimeout(firstFrameTimer)
      firstFrameTimer = null
    }
  }

  const finish = (code: number, reason: string): void => {
    if (finished) return
    finished = true
    clearFirstFrameTimer()
    closeSocket(upstream, code, reason)
    closeSocket(socket, code, reason)
  }

  const failWithMessage = (message: string, closeReason: string): void => {
    if (finished) return
    if (!errorSent) {
      errorSent = true
      sendJson(socket, { type: 'error', message })
    }
    finish(CLOSE_UPSTREAM_FAILED, closeReason)
  }

  const reauthorize = createReauthorization(
    db,
    request,
    socket,
    authorization.expiresAtMs,
    () => finish(CLOSE_POLICY_VIOLATION, AUTH_REVOKED_REASON),
  )

  let actions = Promise.resolve()
  socket.on('message', (raw, isBinary) => {
    actions = actions
      .then(async () => {
        if (finished || !(await reauthorize()) || finished) return
        // The viewer protocol only ever sends JSON text; binary input is not
        // part of it (keystrokes are `key`/`paste` frames).
        if (isBinary) return
        if (!upstream || upstream.readyState !== WS_OPEN) return
        const frame = normaliseDesktopInput(rawToString(raw))
        if (!frame) return
        try {
          upstream.send(frame)
        } catch {
          // The device socket went away between readyState and send.
        }
      })
      .catch(() => undefined)
  })

  socket.on('close', () => finish(CLOSE_NORMAL, 'viewer closed'))
  socket.on('error', () => finish(CLOSE_NORMAL, 'viewer closed'))

  connectOpenTerminalDesktopStream(authorization.config, {
    timeoutMs: timeouts.connectTimeoutMs,
  })
    .then((opened) => {
      if (finished) {
        closeSocket(opened, CLOSE_NORMAL, 'viewer closed')
        return
      }
      upstream = opened

      firstFrameTimer = setTimeout(() => {
        if (finished || receivedFirstFrame) return
        failWithMessage(
          DESKTOP_STREAM_FIRST_FRAME_TIMEOUT_MESSAGE,
          'desktop stream first frame timeout',
        )
      }, timeouts.firstFrameTimeoutMs)
      firstFrameTimer.unref?.()

      opened.on('message', (raw, isBinary) => {
        if (finished || socket.readyState !== WS_OPEN) return
        if (!isBinary) {
          const upstreamError = extractUpstreamDesktopError(
            rawToString(raw),
            authorization.config.token,
          )
          if (upstreamError) {
            failWithMessage(upstreamError, 'upstream desktop error')
          }
          return
        }
        if (!receivedFirstFrame) {
          receivedFirstFrame = true
          clearFirstFrameTimer()
        }
        if (socket.bufferedAmount > DESKTOP_STREAM_MAX_BUFFERED_BYTES) return
        try {
          socket.send(bufferFromRaw(raw), { binary: true })
        } catch {
          // The viewer socket went away mid-send; its close handler cleans up.
        }
      })
      opened.on('close', (code, reasonRaw) => {
        if (finished) return
        if (code === CLOSE_NORMAL) {
          finish(CLOSE_NORMAL, DESKTOP_STREAM_UNAVAILABLE)
          return
        }
        const reasonText = rawToString(reasonRaw).trim()
        if (!receivedFirstFrame && reasonText) {
          const safeReason = sanitizeDesktopStreamError(reasonText, authorization.config.token)
          if (safeReason) {
            failWithMessage(safeReason, DESKTOP_STREAM_UNAVAILABLE)
            return
          }
        }
        finish(CLOSE_UPSTREAM_FAILED, DESKTOP_STREAM_UNAVAILABLE)
      })
      opened.on('error', () => finish(CLOSE_UPSTREAM_FAILED, DESKTOP_STREAM_UNAVAILABLE))
    })
    .catch(() => {
      if (finished) return
      // After the upgrade only a frame can explain the failure; never include
      // the device token or the upstream URL credentials (there are none).
      failWithMessage(DESKTOP_STREAM_UNAVAILABLE, DESKTOP_STREAM_UNAVAILABLE)
    })
}

/**
 * Redact tokens/secrets, strip control characters, and bound length on any
 * error message relayed from an upstream Open Terminal desktop stream.
 */
export function sanitizeDesktopStreamError(raw: string, secretToken?: string): string {
  let text = typeof raw === 'string' ? raw : ''
  const maxScan = Math.max(4096, (secretToken?.length ?? 0) + 512)
  if (text.length > maxScan) {
    text = text.slice(0, maxScan)
  }
  if (secretToken && secretToken.length > 0) {
    text = text.split(secretToken).join('[redacted]')
  }
  text = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\bBearer [A-Za-z0-9._~+/=-]{6,256}/gi, 'Bearer [redacted]')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{10,200}|gh[pousr]_[A-Za-z0-9]{10,200}|xox[baprs]-[A-Za-z0-9-]{10,200})/g,
      '[redacted]',
    )
    .replace(/\b(token|api[_-]?key|password|secret)=[^\s&;,"']{1,256}/gi, '$1=[redacted]')
    .trim()
  if (!text) return ''
  return text.length > MAX_UPSTREAM_ERROR_LENGTH
    ? `${text.slice(0, MAX_UPSTREAM_ERROR_LENGTH - 1)}…`
    : text
}

/**
 * Parse a JSON text frame sent by an upstream Open Terminal desktop stream and
 * return a sanitized error string when the frame reports an error (or `null`
 * for benign protocol replies / malformed JSON).
 */
export function extractUpstreamDesktopError(
  rawText: string,
  secretToken?: string,
): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null

  let candidate = ''
  if (parsed.type === 'error') {
    if (typeof parsed.message === 'string') candidate = parsed.message
    else if (typeof parsed.detail === 'string') candidate = parsed.detail
    else if (typeof parsed.error === 'string') candidate = parsed.error
    else candidate = DESKTOP_STREAM_UNAVAILABLE
  } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
    candidate = parsed.error
  } else if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
    candidate = parsed.detail
  } else {
    return null
  }

  return sanitizeDesktopStreamError(candidate, secretToken) || DESKTOP_STREAM_UNAVAILABLE
}

/**
 * Cache successful checks for at most 5s, but never past the absolute session
 * expiry. The interval deliberately clears the cache to detect revocation on
 * idle viewers too; an invalid check closes both viewer and upstream sockets.
 */
function createReauthorization(
  db: Db,
  request: FastifyRequest,
  socket: WebSocket,
  initialExpiresAtMs: number,
  revokeSocket: () => void,
): Reauthorize {
  let cachedAt = Date.now()
  let expiresAtMs = initialExpiresAtMs
  let revoked = false
  let inFlight: Promise<boolean> | null = null

  const revoke = (): void => {
    if (revoked) return
    revoked = true
    revokeSocket()
  }

  const check = (): Promise<boolean> => {
    if (revoked || socket.readyState !== WS_OPEN) return Promise.resolve(false)
    if (Date.now() >= expiresAtMs) {
      revoke()
      return Promise.resolve(false)
    }
    if (Date.now() - cachedAt < REAUTH_CACHE_MS) return Promise.resolve(true)
    if (inFlight) return inFlight

    inFlight = requireDesktopStreamAuthorization(db, request)
      .then((authorization) => {
        if (revoked || socket.readyState !== WS_OPEN) return false
        expiresAtMs = authorization.expiresAtMs
        cachedAt = Date.now()
        if (Date.now() >= expiresAtMs) {
          revoke()
          return false
        }
        return true
      })
      .catch(() => {
        revoke()
        return false
      })
      .finally(() => {
        inFlight = null
      })
    return inFlight
  }

  const timer = setInterval(() => {
    cachedAt = 0
    void check()
  }, REAUTH_CACHE_MS)
  timer.unref?.()
  socket.once('close', () => {
    revoked = true
    clearInterval(timer)
  })
  return check
}

/**
 * Normalise one viewer input frame into the payload relayed upstream.
 *
 * Returns `null` for malformed (non-object) JSON so a broken viewer frame is
 * dropped instead of reaching the device. A `frameAck` is rebuilt as
 * `{type:"frameAck", window, h264:false}`: `h264:false` is what forces the
 * device to encode JPEG regions, and `window` is clamped to the device's
 * accepted 1..3 range so one bad acknowledgement cannot stall the stream.
 */
export function normaliseDesktopInput(raw: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (parsed.type === 'frameAck') {
    const window =
      typeof parsed.window === 'number' && Number.isFinite(parsed.window)
        ? Math.min(3, Math.max(1, Math.floor(parsed.window)))
        : 1
    return JSON.stringify({ type: 'frameAck', window, h264: false })
  }
  return JSON.stringify(parsed)
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Session + owner-scoped device lookup for the desktop stream (the
 * device-use gate: another member's device is a 404, a disconnected
 * device a 409 — including on reauthorization, which closes a live
 * stream whose device was disconnected or reassigned).
 * Throws 401 (no session), 404 (unknown/foreign/not-yours device), 409
 * (disconnected), 400 (not an open-terminal device, or missing
 * connection settings).
 */
async function requireDesktopStreamDevice(
  db: Db,
  request: FastifyRequest,
): Promise<{ config: OpenTerminalConfig; device: DeviceAccessRow; userId: string; orgId: string }> {
  const session = await requireSession(db, request)
  const deviceId = readDeviceId(request)
  const row = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
  if (row.kind !== 'open-terminal') {
    throw new HttpError(400, 'device does not support desktop panes: only open-terminal devices do')
  }
  const config = parseOpenTerminalConfig(row.config_json)
  if (!config) throw new HttpError(400, 'device has no baseUrl configured')
  return { config, device: row, userId: session.user.id, orgId: session.org.id }
}

async function requireDesktopStreamAuthorization(
  db: Db,
  request: FastifyRequest,
): Promise<DesktopStreamAuthorization> {
  const { config, device, userId, orgId } = await requireDesktopStreamDevice(db, request)
  return { config, device, userId, orgId, expiresAtMs: await requireSessionExpiry(db, request) }
}

/** Read the exact cookie session's absolute expiry after requireSession(). */
async function requireSessionExpiry(db: Db, request: FastifyRequest): Promise<number> {
  const token = readSessionToken(request)
  if (!token) throw new UnauthorizedError()
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const row = await db.get<{ expires_at: string }>(
    'SELECT expires_at FROM sessions WHERE token_hash = $1',
    [tokenHash],
  )
  const expiresAtMs = row ? Date.parse(row.expires_at) : Number.NaN
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) throw new UnauthorizedError()
  return expiresAtMs
}

function readDeviceId(request: FastifyRequest): string {
  const raw = (request.params as { id?: unknown } | undefined)?.id
  if (typeof raw !== 'string' || raw.length === 0) throw new HttpError(400, 'device id is required')
  return raw
}

function closeSocket(socket: WebSocket | null, code: number, reason: string): void {
  if (!socket) return
  if (socket.readyState === WS_OPEN) {
    try {
      socket.close(code, reason)
    } catch {
      // Already closing.
    }
    return
  }
  if (socket.readyState === WebSocket.CONNECTING) {
    try {
      socket.terminate()
    } catch {
      // Already gone.
    }
  }
}

function sendJson(socket: WebSocket, frame: Record<string, unknown>): void {
  if (socket.readyState !== WS_OPEN) return
  try {
    socket.send(JSON.stringify(frame))
  } catch {
    // Socket went away mid-send.
  }
}

function rawToString(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString('utf8')
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8')
  return String(raw)
}

function bufferFromRaw(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[])
  if (raw instanceof ArrayBuffer) return Buffer.from(raw)
  return Buffer.from(String(raw))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
