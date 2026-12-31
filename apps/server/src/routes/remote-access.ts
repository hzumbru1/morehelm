/**
 * Instance-admin Zero-Client Remote Access routes (Wave 1 PR A):
 *
 *   GET  /api/admin/remote-access        (instance-admin)
 *   PUT  /api/admin/remote-access        (instance-admin + fresh-reauth + MFA/SSO gate)
 *   POST /api/admin/remote-access/start  (instance-admin + fresh-reauth + MFA/SSO gate)
 *   POST /api/admin/remote-access/stop   (instance-admin + fresh-reauth)
 *
 * Security invariants:
 * - Cloudflare tunnel tokens are write-only, sealed with AES-256-GCM v2 AAD,
 *   never returned in API responses, and never written to audit metadata.
 * - Enabling any public ingress mode requires real instance OIDC SSO (issuer +
 *   clientId) OR verified TOTP 2FA on the acting admin account, unless
 *   `allowWithoutMfa: true` is explicitly acknowledged.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { SessionUser } from '@morehelm/shared'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { enforceAdminReauthRateLimit, requireFreshReauthentication } from '../fresh-reauth.js'
import { scrubRemoteAccessMessage, type RemoteAccessManager } from '../remote-access.js'
import {
  SettingsValidationError,
  loadInstanceSettings,
  loadRemoteAccessConfig,
  requireInstanceAdmin,
  saveRemoteAccessConfig,
  type RemoteAccessConfigPatch,
  type RemoteAccessMode,
} from '../settings.js'
import { BadRequestError, ConflictError, sendError } from '../tenancy.js'
import { getUserTotpRow } from '../totp.js'

export const ADMIN_REMOTE_ACCESS_PATH = '/api/admin/remote-access'
export const ADMIN_REMOTE_ACCESS_START_PATH = '/api/admin/remote-access/start'
export const ADMIN_REMOTE_ACCESS_STOP_PATH = '/api/admin/remote-access/stop'

const VALID_MODES = new Set<RemoteAccessMode>([
  'none',
  'cloudflare_named',
  'cloudflare_quick',
  'tailscale_funnel',
])

const PUBLIC_EXPOSURE_MFA_ERROR =
  'Enabling public remote access requires OIDC SSO or TOTP 2FA on your admin account (or pass allowWithoutMfa: true to explicitly acknowledge exposing password-only login).'

function readObjectBody(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new SettingsValidationError('the request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

function readOptionalObjectBody(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {}
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new SettingsValidationError('the request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

function parseRemoteAccessPatch(body: Record<string, unknown>): RemoteAccessConfigPatch {
  const patch: RemoteAccessConfigPatch = {}
  if ('mode' in body && body.mode !== undefined) {
    if (typeof body.mode !== 'string' || !VALID_MODES.has(body.mode as RemoteAccessMode)) {
      throw new SettingsValidationError(
        'mode must be one of: none, cloudflare_named, cloudflare_quick, tailscale_funnel',
      )
    }
    patch.mode = body.mode as RemoteAccessMode
  }
  if ('publicUrl' in body && body.publicUrl !== undefined) {
    if (body.publicUrl !== null && typeof body.publicUrl !== 'string') {
      throw new SettingsValidationError('publicUrl must be a string or null')
    }
    patch.publicUrl = body.publicUrl
  }
  if ('enabled' in body && body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      throw new SettingsValidationError('enabled must be a boolean')
    }
    patch.enabled = body.enabled
  }
  if ('allowWithoutMfa' in body && body.allowWithoutMfa !== undefined) {
    if (typeof body.allowWithoutMfa !== 'boolean') {
      throw new SettingsValidationError('allowWithoutMfa must be a boolean')
    }
    patch.allowWithoutMfa = body.allowWithoutMfa
  }
  if ('cloudflareToken' in body && body.cloudflareToken !== undefined) {
    if (body.cloudflareToken !== null && typeof body.cloudflareToken !== 'string') {
      throw new SettingsValidationError('cloudflareToken must be a string or null')
    }
    patch.cloudflareToken = body.cloudflareToken
  }
  return patch
}

async function computeMfaOrSsoReady(db: Db, session: SessionUser): Promise<boolean> {
  const [instanceSettings, totpRow] = await Promise.all([
    loadInstanceSettings(db),
    getUserTotpRow(db, session.user.id),
  ])
  const instanceOidcReady = Boolean(
    instanceSettings.oidc.issuer?.trim() && instanceSettings.oidc.clientId?.trim(),
  )
  const adminTotpReady = Boolean(totpRow && totpRow.enabled !== 0)
  return instanceOidcReady || adminTotpReady
}

export function registerRemoteAccessRoutes(
  app: FastifyInstance,
  db: Db,
  manager: RemoteAccessManager,
): void {
  app.get(ADMIN_REMOTE_ACCESS_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      const mfaOrSsoReady = await computeMfaOrSsoReady(db, session)
      const status = await manager.getStatus(mfaOrSsoReady)
      return reply.header('cache-control', 'no-store').send(status)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put(ADMIN_REMOTE_ACCESS_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
      const body = readObjectBody(request.body)
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })

      const patch = parseRemoteAccessPatch(body)
      const existing = await loadRemoteAccessConfig(db)
      const nextMode: RemoteAccessMode = patch.mode ?? existing.config.mode
      const nextEnabled: boolean =
        patch.enabled !== undefined ? patch.enabled : nextMode === 'none' ? false : existing.config.enabled
      const nextAllowWithoutMfa: boolean =
        patch.allowWithoutMfa !== undefined
          ? patch.allowWithoutMfa
          : Boolean(existing.config.allowWithoutMfa)
      const nextPublicUrl =
        patch.publicUrl !== undefined
          ? patch.publicUrl?.trim() || undefined
          : existing.config.publicUrl
      const nextHasToken =
        patch.cloudflareToken === null
          ? false
          : typeof patch.cloudflareToken === 'string' && patch.cloudflareToken.trim().length > 0
            ? true
            : existing.hasCloudflareToken

      const mfaOrSsoReady = await computeMfaOrSsoReady(db, session)
      if (nextEnabled && nextMode !== 'none') {
        if (!mfaOrSsoReady && !nextAllowWithoutMfa) {
          throw new ConflictError(PUBLIC_EXPOSURE_MFA_ERROR)
        }
        if (nextMode === 'cloudflare_named') {
          if (!nextPublicUrl) {
            throw new BadRequestError(
              'A valid https:// publicUrl is required when enabling Cloudflare Named Tunnel.',
            )
          }
          if (!nextHasToken) {
            throw new BadRequestError(
              'A Cloudflare tunnel token is required when enabling Cloudflare Named Tunnel.',
            )
          }
        }
      }

      const saved = await saveRemoteAccessConfig(db, {
        ...patch,
        ...(nextMode === 'none' ? { enabled: false } : {}),
      })

      if (saved.config.enabled && saved.config.mode !== 'none') {
        try {
          await manager.applyConfigAndStart()
        } catch (startErr) {
          await saveRemoteAccessConfig(db, { enabled: false }).catch(() => undefined)
          const safeError = scrubRemoteAccessMessage(
            startErr instanceof Error ? startErr.message : 'Failed to start remote access tunnel.',
          )
          await writeAudit(db, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.remoteAccessUpdate,
            targetType: 'instance_settings',
            metadata: {
              outcome: 'failed',
              mode: saved.config.mode,
              enabled: false,
              configuredPublicUrl: saved.config.publicUrl ?? null,
              hasCloudflareToken: saved.hasCloudflareToken,
              allowWithoutMfa: Boolean(saved.config.allowWithoutMfa),
              tokenUpdated:
                typeof patch.cloudflareToken === 'string' &&
                patch.cloudflareToken.trim().length > 0,
              tokenCleared: patch.cloudflareToken === null,
              error: safeError,
            },
            ip: clientIp(request),
          }).catch(() => undefined)
          throw startErr
        }
      } else {
        await manager.stop()
      }

      const status = await manager.getStatus(mfaOrSsoReady)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.remoteAccessUpdate,
        targetType: 'instance_settings',
        metadata: {
          mode: saved.config.mode,
          enabled: saved.config.enabled,
          configuredPublicUrl: saved.config.publicUrl ?? null,
          hasCloudflareToken: saved.hasCloudflareToken,
          allowWithoutMfa: Boolean(saved.config.allowWithoutMfa),
          tokenUpdated:
            typeof patch.cloudflareToken === 'string' && patch.cloudflareToken.trim().length > 0,
          tokenCleared: patch.cloudflareToken === null,
          state: status.state,
        },
        ip: clientIp(request),
      })

      return reply.header('cache-control', 'no-store').send(status)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(ADMIN_REMOTE_ACCESS_START_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
      const body = readOptionalObjectBody(request.body)
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })

      const stored = await loadRemoteAccessConfig(db)
      if (stored.config.mode === 'none') {
        throw new BadRequestError('Configure a remote access mode before starting.')
      }
      const mfaOrSsoReady = await computeMfaOrSsoReady(db, session)
      if (!mfaOrSsoReady && !stored.config.allowWithoutMfa) {
        throw new ConflictError(PUBLIC_EXPOSURE_MFA_ERROR)
      }

      if (!stored.config.enabled) {
        await saveRemoteAccessConfig(db, { enabled: true })
      }
      try {
        await manager.start()
      } catch (startErr) {
        await saveRemoteAccessConfig(db, { enabled: false }).catch(() => undefined)
        const safeError = scrubRemoteAccessMessage(
          startErr instanceof Error ? startErr.message : 'Failed to start remote access tunnel.',
        )
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.remoteAccessStart,
          targetType: 'instance_settings',
          metadata: {
            outcome: 'failed',
            mode: stored.config.mode,
            enabled: false,
            error: safeError,
          },
          ip: clientIp(request),
        }).catch(() => undefined)
        throw startErr
      }
      const status = await manager.getStatus(mfaOrSsoReady)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.remoteAccessStart,
        targetType: 'instance_settings',
        metadata: {
          mode: status.mode,
          state: status.state,
          livePublicUrl: status.livePublicUrl,
        },
        ip: clientIp(request),
      })

      return reply.header('cache-control', 'no-store').send(status)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(ADMIN_REMOTE_ACCESS_STOP_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
      const body = readOptionalObjectBody(request.body)
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })

      await saveRemoteAccessConfig(db, { enabled: false })
      await manager.stop()
      const mfaOrSsoReady = await computeMfaOrSsoReady(db, session)
      const status = await manager.getStatus(mfaOrSsoReady)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.remoteAccessStop,
        targetType: 'instance_settings',
        metadata: {
          mode: status.mode,
          state: status.state,
        },
        ip: clientIp(request),
      })

      return reply.header('cache-control', 'no-store').send(status)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
