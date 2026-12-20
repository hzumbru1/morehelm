/**
 * Per-org OIDC/SSO defaults (Settings → SSO), restricted to owners/admins of
 * the org.
 *
 *   GET /api/org/oidc   → `{ settings: { orgId, issuer, defaultRole,
 *                       groupRoleMapping, updatedAt } }`
 *   PUT /api/org/oidc   partial update, same envelope. `null` clears a field
 *                       (deployment fallback applies again); an omitted field
 *                       keeps its stored value.
 *
 * The org always comes from the session, never from the request, so one org
 * can never read or change another org's SSO defaults. `401` anonymous, `403`
 * for a plain member, `400` for an invalid payload. A successful change is
 * audited as `org.oidc_update` with the changed field names only — values,
 * and therefore IdP group names, never appear.
 *
 * What these settings do is in src/org-oidc.ts: the recorded issuer guards
 * which IdP may join the org, the default role and the group→role mapping
 * decide the role SSO-provisioned members get. The deployment still has one
 * IdP configuration (Settings → Instance); these are per-org provisioning
 * defaults, not a second IdP.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { enforceAdminReauthRateLimit, requireFreshReauthentication } from '../fresh-reauth.js'
import {
  changedOrgOidcFields,
  loadOrgOidcSettings,
  saveOrgOidcSettings,
  type OrgOidcSettingsPatch,
} from '../org-oidc.js'
import {
  BadRequestError,
  ForbiddenError,
  HttpError,
  requireSession,
  sendError,
} from '../tenancy.js'

/** Path of the per-org OIDC endpoints. */
export const ORG_OIDC_PATH = '/api/org/oidc'

export function registerOrgOidcRoutes(app: FastifyInstance, db: Db): void {
  app.get(ORG_OIDC_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgManager(session.role)
      const settings = await loadOrgOidcSettings(db, session.org.id)
      return reply.send({ settings })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put(ORG_OIDC_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgManager(session.role)
      if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
      const body =
        request.body !== null && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {}
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })
      const patch = readOrgOidcPatch(request.body)
      let settings: Awaited<ReturnType<typeof saveOrgOidcSettings>>
      try {
        settings = await saveOrgOidcSettings(db, session.org.id, patch)
      } catch (err) {
        // Validation failures from org-oidc.ts are plain Errors; render them
        // as `400` without leaking internals.
        if (err instanceof Error && !(err instanceof HttpError)) {
          throw new BadRequestError(err.message)
        }
        throw err
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgOidcUpdate,
        targetType: 'org',
        targetId: session.org.id,
        metadata: { changed: changedOrgOidcFields(patch) },
        ip: clientIp(request),
      })

      return reply.send({ settings })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/** Owners and admins manage the org's SSO defaults; members cannot. */
function requireOrgManager(role: string): void {
  if (role !== 'owner' && role !== 'admin') {
    throw new ForbiddenError('org SSO defaults can only be managed by owners and admins')
  }
}

/**
 * Shape the request body into a patch, keeping only the known keys. Value
 * validation lives in org-oidc.ts; anything that is not a JSON object is
 * rejected here. Unknown keys are ignored so a newer client cannot break an
 * older server.
 */
function readOrgOidcPatch(body: unknown): OrgOidcSettingsPatch {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('the org OIDC body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  const patch: OrgOidcSettingsPatch = {}
  if ('issuer' in record) patch.issuer = record.issuer as OrgOidcSettingsPatch['issuer']
  if ('defaultRole' in record) {
    patch.defaultRole = record.defaultRole as OrgOidcSettingsPatch['defaultRole']
  }
  if ('groupRoleMapping' in record) {
    patch.groupRoleMapping = record.groupRoleMapping as OrgOidcSettingsPatch['groupRoleMapping']
  }
  return patch
}
