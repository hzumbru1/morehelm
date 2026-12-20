/**
 * Instance settings API (Settings → Instance), restricted to the instance
 * admin — the deployment operator seat, not an org role.
 *
 *   GET /api/admin/settings
 *     → `{ settings: { oidc: { issuer, clientId, clientSecretSet, redirectUri,
 *       scopes, defaultOrgSlug, autoProvision, role }, ssoEnabled,
 *       email: { preset, host, port, username, passwordSet, tls, from,
 *       source, configured }, auditRetentionDays, openchamberImage,
 *       openTerminalImage, updatedAt } }`, where `oidc.clientSecretSet` says
 *       whether an effective client secret exists (sealed in the DB or
 *       supplied by `OIDC_CLIENT_SECRET`) and `email` describes the effective
 *       email provider (saved UI config, `SMTP_URL`/`SMTP_FROM` env, or none).
 *       Neither secret is ever returned.
 *
 *   PUT /api/admin/settings
 *     Partial update, same response envelope (the merged view). Only the fields
 *     in the body change; `null`/`''` clears a stored override so the
 *     env/default applies again. `oidc.clientSecret` is write-only: a non-empty
 *     value seals a new secret with AES-256-GCM, an omitted/empty value keeps
 *     the stored one, and `null` deletes the stored ciphertext. Supplying a new
 *     secret without a valid `INSTANCE_SECRET_KEY` is a `503` and nothing is
 *     written (see settings.ts). `email` follows the same rules for its
 *     `password` (see `EmailSettingsPatch`); `email: null` clears the whole
 *     stored provider.
 *
 *   POST /api/admin/settings/email/test
 *     Body `{ to }`: sends a test email through the effective provider and
 *     answers `{ ok: true, source }` (`source` is `settings` or `env`), or
 *     `409` when no provider is configured and `502` when the send fails
 *     (the error names the host/port and the server's reply, never a secret).
 *
 * `401` for anonymous requests, `403` for any signed-in account that is not the
 * instance admin, `400` for an invalid payload. A successful change appends one
 * `settings.update` audit event scoped to the actor's org; its metadata lists
 * the changed field names only — values, and therefore secrets, never appear.
 * A test send appends one `settings.email_test` event with the provider source
 * and outcome only (never the recipient address).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { createMailer } from '../mailer.js'
import {
  changedSettingsFields,
  isEmailAddress,
  loadInstanceSettings,
  requireInstanceAdmin,
  saveInstanceSettings,
  SettingsValidationError,
  type InstanceSettingsPatch,
} from '../settings.js'
import { ConflictError, HttpError, sendError } from '../tenancy.js'
import { enforceAdminReauthRateLimit, requireFreshReauthentication } from '../fresh-reauth.js'

/** Path of the instance-settings endpoints. */
export const ADMIN_SETTINGS_PATH = '/api/admin/settings'

/** Path of the send-a-test-email endpoint. */
export const ADMIN_EMAIL_TEST_PATH = '/api/admin/settings/email/test'

export function registerSettingsRoutes(app: FastifyInstance, db: Db): void {
  app.get(ADMIN_SETTINGS_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await requireInstanceAdmin(db, request)
      const settings = await loadInstanceSettings(db)
      return reply.send({ settings })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put(ADMIN_SETTINGS_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      const patch = readSettingsPatch(request.body)
      if (
        patch.email !== undefined ||
        patch.oidc !== undefined ||
        patch.openchamberImage !== undefined ||
        patch.openTerminalImage !== undefined
      ) {
        // Security-critical instance settings — email provider (recovery and
        // invite links), OIDC/SSO identity provider config, and container
        // images executed on the host — all require fresh re-authentication
        // (#68) so a hijacked long-lived session cannot repoint authentication,
        // email delivery, or host workloads. Non-sensitive settings such as
        // `auditRetentionDays` stay session-only. Credentials ride beside the
        // patch and are never saved or logged.
        if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
        const body = request.body as Record<string, unknown>
        await requireFreshReauthentication(db, request, session.user.id, {
          password: body.password,
          totpCode: body.totpCode,
        })
      }
      const settings = await saveInstanceSettings(db, patch)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.settingsUpdate,
        targetType: 'instance_settings',
        metadata: {
          changed: changedSettingsFields(patch),
          oidcEnabled: Boolean(settings.oidc.issuer && settings.oidc.clientId),
          oidcClientSecretSet: settings.oidc.clientSecretSet,
          emailConfigured: settings.email.configured,
          emailSource: settings.email.source,
        },
        ip: clientIp(request),
      })

      return reply.send({ settings })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(ADMIN_EMAIL_TEST_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      const to = readTestEmailRecipient(request.body)

      const mailer = await createMailer(db)
      if (!mailer.configured) {
        throw new ConflictError(
          'no email provider is configured; save one in Settings → Instance → Email, or set SMTP_URL/SMTP_FROM',
        )
      }

      try {
        await mailer.sendEmail({
          to,
          subject: 'Overseeker test email',
          text: [
            'This is a test email from your Overseeker server.',
            '',
            'If you received it, the email provider is configured correctly and',
            'invitations will be sent by email (the copy/share link stays',
            'available as a fallback).',
          ].join('\n'),
        })
      } catch (err) {
        // The send failure names the host/port and the server reply only —
        // never a secret — and is plain enough for the admin to act on.
        const reason = err instanceof Error ? err.message : 'unknown error'
        throw new HttpError(502, `could not send the test email: ${reason}`)
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.emailTest,
        targetType: 'instance_settings',
        metadata: { emailSource: mailer.source, ok: true },
        ip: clientIp(request),
      })

      return reply.send({ ok: true, source: mailer.source })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/**
 * Shape the request body into a patch, keeping only the known top-level keys.
 *
 * Field-level validation (URLs, roles, day counts, …) lives in settings.ts and
 * throws {@link SettingsValidationError} (400) before anything is written;
 * anything that is not a JSON object is rejected here. Unknown keys are ignored
 * so a newer client cannot break an older server.
 */
function readSettingsPatch(body: unknown): InstanceSettingsPatch {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new SettingsValidationError('the settings body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  const patch: InstanceSettingsPatch = {}
  if ('oidc' in record) patch.oidc = record.oidc as InstanceSettingsPatch['oidc']
  if ('email' in record) patch.email = record.email as InstanceSettingsPatch['email']
  if ('auditRetentionDays' in record) {
    patch.auditRetentionDays = record.auditRetentionDays as number | null
  }
  if ('openchamberImage' in record) {
    patch.openchamberImage = record.openchamberImage as string | null
  }
  if ('openTerminalImage' in record) {
    patch.openTerminalImage = record.openTerminalImage as string | null
  }
  return patch
}

/** The test-email recipient: a single plausible address, nothing else. */
function readTestEmailRecipient(body: unknown): string {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new SettingsValidationError('the test email body must be a JSON object')
  }
  const to = (body as Record<string, unknown>).to
  if (typeof to !== 'string' || !isEmailAddress(to.trim())) {
    throw new SettingsValidationError('to must be an email address')
  }
  return to.trim()
}
