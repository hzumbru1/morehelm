/**
 * Browser pane routes: org-scoped proxy to an `open-terminal` device's browser
 * tabs. Contract (Scope A, docs/mvp-spec.md "Devices" for the device rules):
 *
 *   POST   /api/devices/:id/browser/sessions
 *          body `{url?}` -> 200 `{id, viewUrl, title?}`
 *   DELETE /api/devices/:id/browser/sessions/:sessionId
 *          -> 200 `{ok: true}`
 *
 * `viewUrl` is the Open Terminal capability URL for the tab,
 * `<device baseUrl>/browser/view/<id>/<token>/`; the per-tab token only ever
 * exists inside that URL and is never returned as its own field. The iframe
 * therefore loads the device directly (the device must be reachable from the
 * browser, e.g. over the user's tailnet) — the MoreHelm server is not a
 * generic HTTP relay for proxied pages.
 *
 * `viewUrl` is a view *prefix*, not an HTML page: Open Terminal serves proxied
 * pages (and rewrites their assets) under
 * `<viewUrl>frame/<scheme>/<url-encoded host><path><query>`, and serves
 * `runtime.js`/the WebSocket relays beneath the same prefix (see
 * `open_terminal/browser/router.py` in Open Terminal 0.18.x). A pane that shows
 * a specific page appends that `frame/...` suffix to the returned prefix.
 *
 * Authorization is the same as every other device proxy: session cookie, org
 * ownership of the device, then the device kind/settings. Failures:
 *   401 no/invalid session, 404 unknown or foreign device,
 *   400 local device or an `open-terminal` device without a usable baseUrl,
 *   502 the Open Terminal device is unreachable/rejected the token/failed.
 * The device token is never echoed in a response or error body.
 */
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { HttpError, requireSession, sendError } from '../tenancy.js'
import { AUDIT_ACTIONS } from '../audit.js'
import { loadActiveDeviceGrant, loadDeviceForUse, writeDeviceUseAudit } from '../device-access.js'
import { retryPendingBrowserSessionCloses } from '../device-grants.js'
import type { OpenTerminalConfig } from '../device/open-terminal.js'
import {
  MAX_BROWSER_URL_LENGTH,
  OpenTerminalRequestError,
  closeOpenTerminalBrowserSession,
  createOpenTerminalBrowserSession,
  openTerminalBrowserViewUrl,
  parseOpenTerminalConfig,
} from '../device/open-terminal.js'

/** Base path of the browser-session proxy. */
export const BROWSER_SESSIONS_PATH = '/api/devices/:id/browser/sessions'

/** Resolved device connection plus the identity used to scope its tabs. */
interface BrowserDevice {
  config: OpenTerminalConfig
  deviceId: string
  userId: string
  orgId: string
  ownerUserId: string | null
}

export function registerBrowserRoutes(app: FastifyInstance, db: Db): void {
  app.post<{ Params: { id: string } }>(BROWSER_SESSIONS_PATH, async (request, reply) => {
    try {
      const device = await requireBrowserDevice(db, request)
      if (device.config.transport === 'tunnel') {
        throw new HttpError(
          400,
          'Tunneled devices use the built-in Hub Agent Browser instead of the legacy direct browser pane.',
        )
      }
      const url = readOptionalUrl(request.body)
      const sessionKey = browserSessionKey(device)
      const activeGrant =
        device.ownerUserId !== device.userId
          ? await loadActiveDeviceGrant(db, device.orgId, device.userId, device.deviceId)
          : null
      const session = await createOpenTerminalBrowserSession(device.config, {
        url,
        sessionKey,
      })
      const trackingId = randomUUID()
      const createdAt = new Date().toISOString()
      // Always track the tab before re-checking the grant so a failed close on
      // a mid-create revocation still leaves a pending row for retries (#78).
      await db.run(
        `INSERT INTO device_grant_browser_sessions
           (id, org_id, device_id, user_id, grant_id, session_id, session_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          trackingId,
          device.orgId,
          device.deviceId,
          device.userId,
          activeGrant?.id ?? null,
          session.id,
          sessionKey,
          createdAt,
        ],
      )
      if (device.ownerUserId !== device.userId) {
        const stillActive = await loadActiveDeviceGrant(db, device.orgId, device.userId, device.deviceId)
        if (!stillActive || !activeGrant || stillActive.id !== activeGrant.id) {
          const closeAt = new Date().toISOString()
          await db.run(
            `UPDATE device_grant_browser_sessions
                SET close_requested_at = COALESCE(close_requested_at, $1)
              WHERE id = $2`,
            [closeAt, trackingId],
          )
          try {
            await closeOpenTerminalBrowserSession(device.config, {
              sessionId: session.id,
              sessionKey,
            })
            await db.run(
              `UPDATE device_grant_browser_sessions
                  SET closed_at = $1, last_error = NULL
                WHERE id = $2`,
              [new Date().toISOString(), trackingId],
            )
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            await db.run(
              `UPDATE device_grant_browser_sessions
                  SET last_error = $1
                WHERE id = $2`,
              [msg.slice(0, 500), trackingId],
            )
          }
          throw new HttpError(404, 'device not found')
        }
      }
      void retryPendingBrowserSessionCloses(db, device.deviceId).catch(() => {})
      await writeDeviceUseAudit(db, {
        orgId: device.orgId,
        actorUserId: device.userId,
        action: AUDIT_ACTIONS.deviceBrowserStart,
        deviceId: device.deviceId,
        ownerUserId: device.ownerUserId,
        request,
        metadata: { url: url ?? null },
      })

      const body: { id: string; viewUrl: string; title?: string } = {
        id: session.id,
        viewUrl: openTerminalBrowserViewUrl(device.config.baseUrl, session),
      }
      const title = session.title.trim()
      if (title) body.title = title
      return reply.send(body)
    } catch (err) {
      return sendBrowserError(reply, err, 'browser session create')
    }
  })

  app.delete<{ Params: { id: string; sessionId: string } }>(
    `${BROWSER_SESSIONS_PATH}/:sessionId`,
    async (request, reply) => {
      try {
        const device = await requireBrowserDevice(db, request)
        const sessionId = readSessionId(request)
        const sessionKey = browserSessionKey(device)
        // Deleting an already-closed tab is a no-op, so the pane can always
        // clear its state without special-casing a stale session id.
        await closeOpenTerminalBrowserSession(device.config, {
          sessionId,
          sessionKey,
        })
        await db.run(
          `UPDATE device_grant_browser_sessions
              SET closed_at = $1, last_error = NULL
            WHERE org_id = $2
              AND device_id = $3
              AND user_id = $4
              AND session_id = $5
              AND closed_at IS NULL`,
          [new Date().toISOString(), device.orgId, device.deviceId, device.userId, sessionId],
        )
        void retryPendingBrowserSessionCloses(db, device.deviceId).catch(() => {})
        return reply.send({ ok: true })
      } catch (err) {
        return sendBrowserError(reply, err, 'browser session close')
      }
    },
  )
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Session + owner-scoped device lookup for the browser proxy (the
 * device-use gate: another member's device is a 404, a disconnected
 * device a 409).
 * Throws 401 (no session), 404 (unknown/foreign/not-yours device), 409
 * (disconnected), 400 (not an open-terminal device, or missing
 * connection settings).
 */
async function requireBrowserDevice(db: Db, request: FastifyRequest): Promise<BrowserDevice> {
  const session = await requireSession(db, request)
  const deviceId = readDeviceId(request)
  const row = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
  if (row.kind !== 'open-terminal') {
    throw new HttpError(400, 'device does not support browser panes: only open-terminal devices do')
  }
  const config = parseOpenTerminalConfig(row.config_json)
  if (!config) throw new HttpError(400, 'device has no baseUrl configured')
  return {
    config,
    deviceId: row.id,
    userId: session.user.id,
    orgId: session.org.id,
    ownerUserId: row.owner_user_id,
  }
}

/**
 * Open Terminal scopes browser tabs to its `x-session-id` ("chat") header.
 * One tab scope per device+user keeps two MoreHelm users of the same device
 * from seeing or closing each other's tabs.
 */
function browserSessionKey(device: BrowserDevice): string {
  return `morehelm-browser-${device.deviceId}-${device.userId}`
}

function readDeviceId(request: FastifyRequest): string {
  const raw = (request.params as { id?: unknown } | undefined)?.id
  if (typeof raw !== 'string' || raw.length === 0) throw new HttpError(400, 'device id is required')
  return raw
}

function readSessionId(request: FastifyRequest): string {
  const raw = (request.params as { sessionId?: unknown } | undefined)?.sessionId
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new HttpError(400, 'browser session id is required')
  }
  return raw
}

/** Optional `url` of the create body; blank/absent opens a blank tab. */
function readOptionalUrl(body: unknown): string | undefined {
  if (body === null || body === undefined) return undefined
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'body must be a JSON object')
  }
  const raw = (body as Record<string, unknown>).url
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new HttpError(400, 'url must be a string')
  const url = raw.trim()
  if (url.length === 0) return undefined
  if (url.length > MAX_BROWSER_URL_LENGTH) {
    throw new HttpError(400, `url must be ${MAX_BROWSER_URL_LENGTH} characters or fewer`)
  }
  return url
}

/** Map tenancy/adapter failures onto the documented browser-pane statuses. */
function sendBrowserError(reply: FastifyReply, err: unknown, action: string): void {
  if (err instanceof HttpError) {
    sendError(reply, err)
    return
  }
  if (err instanceof OpenTerminalRequestError) {
    if (err.kind === 'bad_request') {
      void reply.code(400).send({ error: err.message })
      return
    }
    void reply.code(502).send({ error: `open-terminal ${action} failed: ${err.message}` })
    return
  }
  sendError(reply, err)
}
