/**
 * Desktop pane routes: org-scoped proxy to an `open-terminal` device's desktop.
 * Contract (Scope A):
 *
 *   GET  /api/devices/:id/desktop/status      -> JSON (Open Terminal `/desktop`)
 *   GET  /api/devices/:id/desktop/screenshot  -> image/png bytes
 *   POST /api/devices/:id/desktop/actions     -> image/png bytes
 *
 * The status JSON is the device's own payload (`width`, `height`, `transport`,
 * `platform`, `mode`, `audio`, `cursor`, `clipboard`, …) passed through
 * unchanged. Screenshot/action responses are the raw PNG the device returns;
 * the action body (`{actions:[…]}`) is forwarded as-is after a shape check.
 *
 * Authorization matches every other device proxy: session cookie, org
 * ownership, then device kind/settings. Failures: 401 no session, 404 unknown
 * or foreign device, 400 local/unconfigured device (or a malformed action
 * body; an upstream 400 is forwarded as 400), 502 unreachable/rejected
 * token/upstream failure. The device token is never echoed back.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { HttpError, requireSession, sendError } from '../tenancy.js'
import { AUDIT_ACTIONS } from '../audit.js'
import {
  loadDeviceForUse,
  writeCoalescedDeviceReadAudit,
  writeDeviceUseAudit,
  type DeviceAccessRow,
} from '../device-access.js'
import type { OpenTerminalConfig } from '../device/open-terminal.js'
import {
  OpenTerminalRequestError,
  captureOpenTerminalDesktopScreenshot,
  getOpenTerminalDesktopStatus,
  parseOpenTerminalConfig,
  runOpenTerminalDesktopActions,
} from '../device/open-terminal.js'

/** Path of the desktop status proxy. */
export const DESKTOP_STATUS_PATH = '/api/devices/:id/desktop/status'
/** Path of the desktop screenshot proxy. */
export const DESKTOP_SCREENSHOT_PATH = '/api/devices/:id/desktop/screenshot'
/** Path of the desktop action proxy. */
export const DESKTOP_ACTIONS_PATH = '/api/devices/:id/desktop/actions'

/** Resolved desktop device: connection settings plus audit identity. */
interface DesktopDevice {
  config: OpenTerminalConfig
  device: DeviceAccessRow
  userId: string
}

export function registerDesktopRoutes(app: FastifyInstance, db: Db): void {
  app.get<{ Params: { id: string } }>(DESKTOP_STATUS_PATH, async (request, reply) => {
    try {
      const desktop = await requireDesktopDevice(db, request)
      const status = await getOpenTerminalDesktopStatus(desktop.config)
      // Status is a read of someone's machine too (#72), but the pane
      // polls it, so identical polls fold into one row per window
      // instead of flooding the log. Screenshots and actions below
      // keep their own row every time.
      await writeCoalescedDeviceReadAudit(db, {
        orgId: desktop.device.org_id,
        actorUserId: desktop.userId,
        action: AUDIT_ACTIONS.deviceDesktopAccess,
        deviceId: desktop.device.id,
        ownerUserId: desktop.device.owner_user_id,
        request,
        coalesceKey: 'status',
        metadata: { surface: 'status' },
      })
      return reply.send(status)
    } catch (err) {
      return sendDesktopError(reply, err, 'desktop status')
    }
  })

  app.get<{ Params: { id: string } }>(DESKTOP_SCREENSHOT_PATH, async (request, reply) => {
    try {
      const desktop = await requireDesktopDevice(db, request)
      const image = await captureOpenTerminalDesktopScreenshot(desktop.config)
      await writeDeviceUseAudit(db, {
        orgId: desktop.device.org_id,
        actorUserId: desktop.userId,
        action: AUDIT_ACTIONS.deviceDesktopAccess,
        deviceId: desktop.device.id,
        ownerUserId: desktop.device.owner_user_id,
        request,
        metadata: { surface: 'screenshot' },
      })
      return sendImage(reply, image)
    } catch (err) {
      return sendDesktopError(reply, err, 'desktop screenshot')
    }
  })

  app.post<{ Params: { id: string } }>(DESKTOP_ACTIONS_PATH, async (request, reply) => {
    try {
      const desktop = await requireDesktopDevice(db, request)
      const image = await runOpenTerminalDesktopActions(desktop.config, request.body)
      await writeDeviceUseAudit(db, {
        orgId: desktop.device.org_id,
        actorUserId: desktop.userId,
        action: AUDIT_ACTIONS.deviceDesktopAccess,
        deviceId: desktop.device.id,
        ownerUserId: desktop.device.owner_user_id,
        request,
        metadata: { surface: 'actions' },
      })
      return sendImage(reply, image)
    } catch (err) {
      return sendDesktopError(reply, err, 'desktop action')
    }
  })
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Session + owner-scoped device lookup for the desktop proxy (the
 * device-use gate: another member's device is a 404, a disconnected
 * device a 409).
 * Throws 401 (no session), 404 (unknown/foreign/not-yours device), 409
 * (disconnected), 400 (not an open-terminal device, or missing
 * connection settings). Every route here is audit-logged: status
 * polls coalesce into one row per window (#72), while screenshots
 * and actions each get their own.
 */
async function requireDesktopDevice(db: Db, request: FastifyRequest): Promise<DesktopDevice> {
  const session = await requireSession(db, request)
  const deviceId = readDeviceId(request)
  const row = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
  if (row.kind !== 'open-terminal') {
    throw new HttpError(400, 'device does not support desktop panes: only open-terminal devices do')
  }
  const config = parseOpenTerminalConfig(row.config_json)
  if (!config) throw new HttpError(400, 'device has no baseUrl configured')
  return { config, device: row, userId: session.user.id }
}

function readDeviceId(request: FastifyRequest): string {
  const raw = (request.params as { id?: unknown } | undefined)?.id
  if (typeof raw !== 'string' || raw.length === 0) throw new HttpError(400, 'device id is required')
  return raw
}

/** Send a PNG body untouched, without letting a proxy cache a screen capture. */
function sendImage(reply: FastifyReply, image: Buffer): FastifyReply {
  return reply
    .code(200)
    .header('content-type', 'image/png')
    .header('cache-control', 'no-store')
    .send(image)
}

/** Map tenancy/adapter failures onto the documented desktop-pane statuses. */
function sendDesktopError(reply: FastifyReply, err: unknown, action: string): void {
  if (err instanceof HttpError) {
    sendError(reply, err)
    return
  }
  if (err instanceof OpenTerminalRequestError) {
    if (err.kind === 'bad_request') {
      void reply.code(400).send({ error: err.message })
      return
    }
    if (err.kind === 'too_large') {
      void reply.code(413).send({ error: err.message })
      return
    }
    void reply.code(502).send({ error: `open-terminal ${action} failed: ${err.message}` })
    return
  }
  sendError(reply, err)
}
