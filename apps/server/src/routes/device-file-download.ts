import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { AUDIT_ACTIONS } from '../audit.js'
import type { Db } from '../db.js'
import { loadDeviceForUse, writeDeviceUseAudit } from '../device-access.js'
import {
  isOpenTerminalDirectory,
  MAX_BINARY_FILE_CONTENT_BYTES,
  OpenTerminalRequestError,
  parseOpenTerminalConfig,
  readOpenTerminalBinaryFile,
} from '../device/open-terminal.js'
import { HttpError, requireSession } from '../tenancy.js'

export interface DeviceFileDownloadDeps {
  readPathQuery: (request: FastifyRequest, opts: { required: true }) => string
  sendDeviceProxyError: (reply: FastifyReply, err: unknown, label: string) => unknown
}

/**
 * Build a safe `Content-Disposition: attachment` header value from a remote
 * file path, stripping directory segments, quotes, backslashes, and control
 * characters so header injection is impossible.
 */
export function buildAttachmentDisposition(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/g, '')
  const rawBase = normalized.split('/').pop() ?? ''
  const cleaned = rawBase.replace(/[\r\n\0\x01-\x1f\x7f]/g, '').trim()
  const safeName = cleaned.length > 0 && cleaned !== '.' && cleaned !== '..' ? cleaned : 'download'
  const asciiFallback = safeName
    .replace(/["\\]/g, '_')
    .replace(/[^\x20-\x7e]/g, '_')
  const encodedUtf8 = encodeURIComponent(safeName).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`
}

/**
 * `GET /api/devices/:id/files/download?path=...` — streams raw file bytes
 * (including binary files like `.3mf`, `.stl`, `.zip`, `.pdf`) from a paired
 * `open-terminal` device (Direct or Outbound Tunnel) as a browser download.
 */
export function registerDeviceFileDownloadRoute(
  app: FastifyInstance,
  db: Db,
  deps: DeviceFileDownloadDeps,
): void {
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/devices/:id/files/download',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const deviceId = request.params.id
        if (typeof deviceId !== 'string' || deviceId.length === 0) {
          throw new HttpError(400, 'device id is required')
        }
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'read')
        if (device.kind !== 'open-terminal') {
          throw new HttpError(400, 'device does not support files: only open-terminal devices do')
        }
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) throw new HttpError(400, 'device has no baseUrl configured')
        const path = deps.readPathQuery(request, { required: true })
        try {
          const bytes = await readOpenTerminalBinaryFile(
            config,
            path,
            MAX_BINARY_FILE_CONTENT_BYTES,
          )
          await writeDeviceUseAudit(db, {
            orgId: device.org_id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.deviceFileRead,
            deviceId: device.id,
            ownerUserId: device.owner_user_id,
            request,
            metadata: { path, download: true, bytes: bytes.length },
          })
          return reply
            .header('Content-Type', 'application/octet-stream')
            .header('Content-Disposition', buildAttachmentDisposition(path))
            .header('X-Content-Type-Options', 'nosniff')
            .header('Cache-Control', 'private, no-store')
            .send(bytes)
        } catch (err) {
          if (err instanceof OpenTerminalRequestError && err.kind === 'not_found') {
            if (await isOpenTerminalDirectory(config, path)) {
              throw new HttpError(400, 'path is a directory')
            }
          }
          throw err
        }
      } catch (err) {
        return deps.sendDeviceProxyError(reply, err, 'file download')
      }
    },
  )
}
