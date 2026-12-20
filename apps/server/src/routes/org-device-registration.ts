/**
 * Per-org device-registration policy (Settings → People), restricted to
 * owners/admins of the org.
 *
 *   GET /api/org/device-registration → `{ settings: { orgId, roles,
 *                                      updatedAt } }`
 *   PUT /api/org/device-registration   full replacement of the role
 *                                      list, same envelope.
 *
 * The org always comes from the session, never from the request. `401`
 * anonymous, `403` for a plain member (the manager-gate convention the
 * org OIDC routes use), `400` for an invalid role list — including one
 * that drops `owner`, which validation always refuses. A successful
 * change is audited as `org.device_registration_update` with the
 * resulting roles.
 *
 * What the setting governs is in src/org-device-settings.ts: creating
 * devices and minting pairing codes. Nothing else reads it.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  loadDeviceRegistrationSettings,
  saveDeviceRegistrationSettings,
} from '../org-device-settings.js'
import {
  BadRequestError,
  ForbiddenError,
  HttpError,
  requireSession,
  sendError,
} from '../tenancy.js'

/** Path of the per-org device-registration endpoints. */
export const ORG_DEVICE_REGISTRATION_PATH = '/api/org/device-registration'

export function registerOrgDeviceRegistrationRoutes(app: FastifyInstance, db: Db): void {
  app.get(ORG_DEVICE_REGISTRATION_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgManager(session.role)
      const settings = await loadDeviceRegistrationSettings(db, session.org.id)
      return reply.send({ settings })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put(ORG_DEVICE_REGISTRATION_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgManager(session.role)
      const roles = readRoles(request.body)
      let settings: Awaited<ReturnType<typeof saveDeviceRegistrationSettings>>
      try {
        settings = await saveDeviceRegistrationSettings(db, session.org.id, roles)
      } catch (err) {
        // Validation failures from org-device-settings.ts are plain
        // Errors; render them as `400` without leaking internals.
        if (err instanceof Error && !(err instanceof HttpError)) {
          throw new BadRequestError(err.message)
        }
        throw err
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgDeviceRegistrationUpdate,
        targetType: 'org',
        targetId: session.org.id,
        metadata: { roles: settings.roles },
        ip: clientIp(request),
      })

      return reply.send({ settings })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/** Owners and admins manage the org's device-registration policy; members cannot. */
function requireOrgManager(role: string): void {
  if (role !== 'owner' && role !== 'admin') {
    throw new ForbiddenError('device registration settings can only be managed by owners and admins')
  }
}

/** Pull the `roles` list out of the request body (validated by the module). */
function readRoles(body: unknown): unknown {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('the device registration body must be a JSON object')
  }
  return (body as Record<string, unknown>).roles
}
