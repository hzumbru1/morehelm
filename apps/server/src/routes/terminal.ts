/**
 * Terminal routes: WebSocket bridge between the browser and a device terminal.
 * Contract: docs/mvp-spec.md "Terminal".
 *
 * `GET /api/terminals/:deviceId` upgrades to a WebSocket. The session cookie,
 * org membership and per-user device ownership are checked before the upgrade
 * and then revalidated periodically and on client actions. A deleted/expired
 * session, a removed membership, a device that is not the caller's, or an
 * admin disconnect therefore revokes an already-open socket too (within the
 * reauthorization cache window).
 *
 * Device kinds:
 *   - `local`: a node-pty shell on this server (src/device/local.ts), disabled
 *     unless OVERSEEKER_ALLOW_LOCAL_TERMINAL=1 on a trusted single-user hub.
 *   - `open-terminal`: a shell on a remote Open Terminal server, driven over
 *     its REST + WebSocket API (src/device/open-terminal.ts). A device that has
 *     no `baseUrl` configured still answers the original spec error
 *     `open-terminal adapter not implemented`.
 *
 * NOTE: register this after `@fastify/websocket` — the plugin must have
 * installed its upgrade/route hooks before `{ websocket: true }` routes exist.
 */
import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { WebSocket } from 'ws'
import type { TerminalClientFrame, TerminalServerFrame } from '@overseeker/shared'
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
import type { OpenTerminalConfig, TerminalHandle } from '../device/open-terminal.js'
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  OPEN_TERMINAL_NOT_IMPLEMENTED,
  openOpenTerminalTerminal,
  parseOpenTerminalConfig,
} from '../device/open-terminal.js'
import { openLocalTerminal } from '../device/local.js'
import type {} from '@fastify/websocket'

export const TERMINAL_PATH = '/api/terminals/:deviceId'

/** Device row fields the terminal bridge cares about (the access row). */
type DeviceLookup = DeviceAccessRow

interface TerminalAuthorization {
  device: DeviceLookup
  userId: string
  orgId: string
  /** Absolute database session expiry, not a sliding WebSocket timeout. */
  expiresAtMs: number
}

type Reauthorize = () => Promise<boolean>

const WS_OPEN = 1
const LOCAL_KIND = 'local'
const CLOSE_POLICY_VIOLATION = 1008
const REAUTH_CACHE_MS = 5_000
const AUTH_REVOKED_MESSAGE = 'terminal session expired or revoked'

export function registerTerminalRoutes(app: FastifyInstance, db: Db): void {
  app.get<{ Params: { deviceId: string } }>(
    TERMINAL_PATH,
    {
      websocket: true,
      // Authenticate/authorize before the handshake completes.
      preValidation: async (request) => {
        await requireDevice(db, request)
      },
    },
    async (socket, request) => {
      let authorization: TerminalAuthorization
      try {
        authorization = await requireTerminalAuthorization(db, request)
      } catch {
        // preValidation succeeded, but logout/removal can win this race.
        sendFrame(socket, { type: 'error', message: AUTH_REVOKED_MESSAGE })
        socket.close(CLOSE_POLICY_VIOLATION, AUTH_REVOKED_MESSAGE)
        return
      }

      const reauthorize = createReauthorization(db, request, socket, authorization.expiresAtMs)
      const device = authorization.device
      // Device-use audit: exactly one event per terminal session opened;
      // the periodic reauthorizations below do not re-audit.
      void writeDeviceUseAudit(db, {
        orgId: authorization.orgId,
        actorUserId: authorization.userId,
        action: AUDIT_ACTIONS.deviceTerminalOpen,
        deviceId: device.id,
        ownerUserId: device.owner_user_id,
        request,
        metadata: { kind: device.kind },
      })
      if (device.kind === LOCAL_KIND) {
        attachLocalTerminal(socket, reauthorize)
        return
      }

      const config = parseOpenTerminalConfig(device.config_json)
      if (!config) {
        sendFrame(socket, { type: 'error', message: OPEN_TERMINAL_NOT_IMPLEMENTED })
        socket.close()
        return
      }
      attachOpenTerminalTerminal(socket, device, config, reauthorize, authorization.userId)
    },
  )
}

/**
 * Reuse a successful authorization for at most 5s on high-frequency input.
 * The absolute expiry is checked even on a cache hit. A forced timer check
 * bypasses the cache, so an idle socket is closed after logout/member removal
 * without waiting for another input frame.
 */
function createReauthorization(
  db: Db,
  request: FastifyRequest,
  socket: WebSocket,
  initialExpiresAtMs: number,
): Reauthorize {
  let cachedAt = Date.now()
  let expiresAtMs = initialExpiresAtMs
  let revoked = false
  let inFlight: Promise<boolean> | null = null

  const revoke = (): void => {
    if (revoked) return
    revoked = true
    sendFrame(socket, { type: 'error', message: AUTH_REVOKED_MESSAGE })
    try {
      socket.close(CLOSE_POLICY_VIOLATION, AUTH_REVOKED_MESSAGE)
    } catch {
      // Already closed.
    }
  }

  const check = (): Promise<boolean> => {
    if (revoked || socket.readyState !== WS_OPEN) return Promise.resolve(false)
    if (Date.now() >= expiresAtMs) {
      revoke()
      return Promise.resolve(false)
    }
    if (Date.now() - cachedAt < REAUTH_CACHE_MS) return Promise.resolve(true)
    if (inFlight) return inFlight

    inFlight = requireTerminalAuthorization(db, request)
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

/** Bridge the browser socket to a local node-pty shell. */
function attachLocalTerminal(socket: WebSocket, reauthorize: Reauthorize): void {
  let terminal: TerminalHandle
  try {
    terminal = openLocalTerminal()
  } catch (err) {
    sendFrame(socket, { type: 'error', message: errorMessage(err) })
    socket.close()
    return
  }

  terminal.onData((data) => sendFrame(socket, { type: 'output', data }))
  terminal.onExit((code) => {
    sendFrame(socket, { type: 'exit', code })
    socket.close()
  })

  let actions = Promise.resolve()
  socket.on('message', (raw) => {
    // Serialize checks and writes so an older frame cannot run after a later
    // revocation check, and so bursts do not race the 5s cache refresh.
    actions = actions
      .then(async () => {
        if (!(await reauthorize()) || socket.readyState !== WS_OPEN) return
        const frame = parseClientFrame(raw)
        if (!frame) {
          sendFrame(socket, { type: 'error', message: 'invalid terminal frame' })
          return
        }
        applyClientFrame(terminal, frame, () => socket.close())
      })
      .catch(() => undefined)
  })

  socket.on('close', () => terminal.kill())
  socket.on('error', () => terminal.kill())
}

/**
 * Bridge the browser socket to a remote Open Terminal shell.
 *
 * Client actions are serialized while the remote session opens. Each action is
 * authorized both when received and when applied, preserving the old early
 * resize/input behavior without allowing a delayed open to bypass revocation.
 */
function attachOpenTerminalTerminal(
  socket: WebSocket,
  device: DeviceLookup,
  config: OpenTerminalConfig,
  reauthorize: Reauthorize,
  userId: string,
): void {
  let socketClosed = false

  socket.on('close', () => {
    socketClosed = true
    void terminalReady.then((terminal) => terminal?.kill())
  })
  socket.on('error', () => {
    socketClosed = true
    void terminalReady.then((terminal) => terminal?.kill())
  })

  const terminalReady: Promise<TerminalHandle | null> = openOpenTerminalTerminal({
    config,
    // Per-user OT session key, following the browser pane's pattern: two
    // users never share one shell session on the device.
    sessionId: `overseeker-terminal-${device.id}-${userId}`,
    cols: DEFAULT_TERMINAL_COLS,
    rows: DEFAULT_TERMINAL_ROWS,
  })
    .then((handle) => {
      if (socketClosed) {
        handle.kill()
        return null
      }
      handle.onData((data) => sendFrame(socket, { type: 'output', data }))
      handle.onExit((code) => {
        sendFrame(socket, { type: 'exit', code })
        socket.close()
      })
      return handle
    })
    .catch((err: unknown) => {
      if (!socketClosed) {
        sendFrame(socket, { type: 'error', message: errorMessage(err) })
        socket.close()
      }
      return null
    })

  let actions = Promise.resolve()
  socket.on('message', (raw) => {
    actions = actions
      .then(async () => {
        if (!(await reauthorize()) || socketClosed) return
        const frame = parseClientFrame(raw)
        if (!frame) {
          sendFrame(socket, { type: 'error', message: 'invalid terminal frame' })
          return
        }
        const terminal = await terminalReady
        if (!terminal || socketClosed || !(await reauthorize())) return
        applyClientFrame(terminal, frame, () => socket.close())
      })
      .catch(() => undefined)
  })
}

function applyClientFrame(
  terminal: TerminalHandle,
  frame: TerminalClientFrame,
  closeSocket: () => void,
): void {
  switch (frame.type) {
    case 'input':
      terminal.write(frame.data)
      break
    case 'resize':
      terminal.resize(frame.cols, frame.rows)
      break
    case 'close':
      terminal.kill()
      closeSocket()
      break
  }
}

/**
 * Session + owner-scoped device lookup (the device-use gate); throws
 * 401/403/404/409 before the upgrade. A device owned by another member of
 * the org is a 404, a disconnected device a 409 — and because the same
 * check backs the periodic reauthorization, either change also closes an
 * already-open socket.
 */
async function requireDevice(
  db: Db,
  request: FastifyRequest,
): Promise<{ device: DeviceLookup; userId: string; orgId: string }> {
  const session = await requireSession(db, request)
  const deviceId = readDeviceId(request)
  // The device-use gate also carries the full hub-host check (#49):
  // operator opt-in AND instance admin, never the env flag alone — a
  // member's pre-existing local device gets no shell just because the
  // operator enabled the flag for themselves. `openLocalTerminal`
  // re-checks the flag before spawning as defense in depth.
  const row = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
  return { device: row, userId: session.user.id, orgId: session.org.id }
}

async function requireTerminalAuthorization(
  db: Db,
  request: FastifyRequest,
): Promise<TerminalAuthorization> {
  const { device, userId, orgId } = await requireDevice(db, request)
  return { device, userId, orgId, expiresAtMs: await requireSessionExpiry(db, request) }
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
  const raw = (request.params as { deviceId?: unknown } | undefined)?.deviceId
  if (typeof raw !== 'string' || raw.length === 0) throw new HttpError(400, 'deviceId is required')
  return raw
}

function sendFrame(socket: WebSocket, frame: TerminalServerFrame): void {
  if (socket.readyState !== WS_OPEN) return
  try {
    socket.send(JSON.stringify(frame))
  } catch {
    // Socket went away mid-send.
  }
}

function parseClientFrame(raw: unknown): TerminalClientFrame | null {
  let value: unknown
  try {
    value = JSON.parse(rawToString(raw))
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const frame = value as Record<string, unknown>
  switch (frame.type) {
    case 'input':
      return typeof frame.data === 'string' ? { type: 'input', data: frame.data } : null
    case 'resize':
      return typeof frame.cols === 'number' && typeof frame.rows === 'number'
        ? { type: 'resize', cols: frame.cols, rows: frame.rows }
        : null
    case 'close':
      return { type: 'close' }
    default:
      return null
  }
}

function rawToString(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString('utf8')
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8')
  return String(raw)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'failed to open terminal'
}
