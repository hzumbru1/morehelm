/**
 * Org Governance Pack routes (schema v35):
 *
 *   GET  /api/org/governance                  (any org member; admin fields hidden from members)
 *   PUT  /api/org/governance                  (owners/admins only)
 *   POST /api/org/governance/archive-retention  (owners/admins only)
 *   GET  /api/org/governance/sso-readiness    (owners/admins only, #36)
 *   GET  /api/org/governance/siem-delivery    (owners/admins only; outbox depth, drops, last failure)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  readSessionToken,
  requireSession,
  sendError,
} from '../tenancy.js'
import { hashSessionToken } from '../auth.js'
import {
  ssoBlockedMessage,
  ssoReadiness,
  type SsoBlockedMember,
} from '../sso-readiness.js'
import { InstanceSecretKeyMissingError } from '../settings.js'
import { loadOidcConfig } from '../oidc.js'
import { loadOrgOidcSettings } from '../org-oidc.js'
import { revokeComputerUseGrantsForOrg } from '../computer-use.js'
import { validateOutboundUrl } from '../ssrf.js'
import {
  MAX_MANDATORY_INSTRUCTIONS_LENGTH,
  MAX_RETENTION_DAYS,
  MAX_SIEM_URL_LENGTH,
  getOrgGovernancePolicy,
  getOrgGovernanceRow,
  getSiemDeliveryStats,
  invalidateSiemConfigCache,
  archiveInactiveConversations,
  kickSiemDelivery,
  rowToOrgGovernance,
  sealSiemSecret,
} from '../org-governance.js'
import type { RunRegistry } from '../runs.js'
import type { AcpSessionPool } from '../acp/session-pool.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isAdminRole(role: string): boolean {
  return role === 'owner' || role === 'admin'
}

/**
 * The policy would brick somebody (#36). Carries the whole list beside
 * the message, which trims long ones, so the panel can show everyone.
 */
class SsoBlockedError extends ConflictError {
  constructor(readonly blockedMembers: SsoBlockedMember[]) {
    super(ssoBlockedMessage(blockedMembers))
    this.name = 'SsoBlockedError'
  }
}

async function parseWebhookUrl(value: unknown): Promise<string | null> {
  if (value === null || value === '') return null
  if (typeof value !== 'string') throw new BadRequestError('siemWebhookUrl must be an http(s) URL')
  const trimmed = value.trim()
  if (!trimmed) return null
  const allowPrivate = process.env.MOREHELM_SIEM_ALLOW_PRIVATE === '1'
  await validateOutboundUrl(trimmed, {
    allowPrivate,
    requireHttps: !allowPrivate,
    maxLength: MAX_SIEM_URL_LENGTH,
    label: 'siemWebhookUrl',
    resolveDns: true,
    failOnDnsError: false,
  })
  return trimmed
}

export interface OrgGovernanceRouteDeps {
  /** Live run registry so manual retention archival skips active/reserved runs. */
  runs?: RunRegistry
  /** Warm ACP session pool disposed when org governance policy changes. */
  acpSessionPool?: AcpSessionPool
}

export function registerOrgGovernanceRoutes(
  app: FastifyInstance,
  db: Db,
  deps: OrgGovernanceRouteDeps = {},
): void {
  app.get('/api/org/governance', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const policy = await getOrgGovernancePolicy(db, session.org.id, {
        includeAdminFields: isAdminRole(session.role),
      })
      return reply.send(policy)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // Delivery health is admin-only like the webhook URL itself: the
  // depth and failure codes describe the org's security plumbing,
  // and a member has no collector to fix.
  app.get('/api/org/governance/siem-delivery', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isAdminRole(session.role)) {
        throw new ForbiddenError('only workspace owners and admins can see SIEM delivery health')
      }
      return reply.send(await getSiemDeliveryStats(db, session.org.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/org/governance', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isAdminRole(session.role)) {
        throw new ForbiddenError('only workspace owners and admins can change governance policies')
      }
      const body = asRecord(request.body)
      const existing = await getOrgGovernanceRow(db, session.org.id)
      const current = rowToOrgGovernance(existing, { includeAdminFields: true })

      const mandatoryInstructions =
        typeof body.mandatoryInstructions === 'string'
          ? body.mandatoryInstructions.trim()
          : current.mandatoryInstructions
      if (mandatoryInstructions.length > MAX_MANDATORY_INSTRUCTIONS_LENGTH) {
        throw new BadRequestError(
          `mandatoryInstructions must be ${MAX_MANDATORY_INSTRUCTIONS_LENGTH} chars or fewer`,
        )
      }

      const allowComputerUse =
        typeof body.allowComputerUse === 'boolean' ? body.allowComputerUse : current.allowComputerUse
      const allowEphemeralChats =
        typeof body.allowEphemeralChats === 'boolean'
          ? body.allowEphemeralChats
          : current.allowEphemeralChats
      const allowOrgArtifactLinks =
        typeof body.allowOrgArtifactLinks === 'boolean'
          ? body.allowOrgArtifactLinks
          : current.allowOrgArtifactLinks
      const requireSsoLogin =
        typeof body.requireSsoLogin === 'boolean' ? body.requireSsoLogin : current.requireSsoLogin
      const requireSandboxedDevices =
        typeof body.requireSandboxedDevices === 'boolean'
          ? body.requireSandboxedDevices
          : current.requireSandboxedDevices
      const allowAutoApproveUnsandboxed =
        typeof body.allowAutoApproveUnsandboxed === 'boolean'
          ? body.allowAutoApproveUnsandboxed
          : current.allowAutoApproveUnsandboxed
      // The SSO transition is checked inside the write transaction
      // below, under the org lock, not here (#36).

      let allowedModelsJson = existing?.allowed_models_json ?? null
      if (Object.prototype.hasOwnProperty.call(body, 'allowedModels')) {
        if (body.allowedModels === null) {
          allowedModelsJson = null
        } else if (Array.isArray(body.allowedModels) && body.allowedModels.length <= 200) {
          const clean = body.allowedModels
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
          allowedModelsJson = clean.length > 0 ? JSON.stringify(Array.from(new Set(clean))) : null
        } else {
          throw new BadRequestError('allowedModels must be an array of model ids or null')
        }
      }

      let blockedModelsJson = existing?.blocked_models_json ?? null
      if (Object.prototype.hasOwnProperty.call(body, 'blockedModels')) {
        if (body.blockedModels === null) {
          blockedModelsJson = null
        } else if (Array.isArray(body.blockedModels) && body.blockedModels.length <= 200) {
          const clean = body.blockedModels
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
          blockedModelsJson = clean.length > 0 ? JSON.stringify(Array.from(new Set(clean))) : null
        } else {
          throw new BadRequestError('blockedModels must be an array of model ids or patterns, or null')
        }
      }

      let perUserLimit: number | null = current.perUserMonthlyTokenLimit
      if (Object.prototype.hasOwnProperty.call(body, 'perUserMonthlyTokenLimit')) {
        if (body.perUserMonthlyTokenLimit === null || body.perUserMonthlyTokenLimit === '') {
          perUserLimit = null
        } else if (
          typeof body.perUserMonthlyTokenLimit === 'number' &&
          Number.isInteger(body.perUserMonthlyTokenLimit) &&
          body.perUserMonthlyTokenLimit > 0
        ) {
          perUserLimit = body.perUserMonthlyTokenLimit
        } else {
          throw new BadRequestError('perUserMonthlyTokenLimit must be a positive integer or null')
        }
      }

      let retentionDays: number | null = current.conversationRetentionDays
      if (Object.prototype.hasOwnProperty.call(body, 'conversationRetentionDays')) {
        if (body.conversationRetentionDays === null || body.conversationRetentionDays === '') {
          retentionDays = null
        } else if (
          typeof body.conversationRetentionDays === 'number' &&
          Number.isInteger(body.conversationRetentionDays) &&
          body.conversationRetentionDays >= 1 &&
          body.conversationRetentionDays <= MAX_RETENTION_DAYS
        ) {
          retentionDays = body.conversationRetentionDays
        } else {
          throw new BadRequestError(
            `conversationRetentionDays must be an integer between 1 and ${MAX_RETENTION_DAYS}, or null`,
          )
        }
      }

      const siemWebhookUrl = Object.prototype.hasOwnProperty.call(body, 'siemWebhookUrl')
        ? await parseWebhookUrl(body.siemWebhookUrl)
        : (existing?.siem_webhook_url ?? null)

      let siemSecretCiphertext = existing?.siem_webhook_secret_ciphertext ?? null
      if (Object.prototype.hasOwnProperty.call(body, 'siemWebhookSecret')) {
        if (body.siemWebhookSecret === null || body.siemWebhookSecret === '') {
          siemSecretCiphertext = null
        } else if (typeof body.siemWebhookSecret === 'string') {
          if (body.siemWebhookSecret.length > 512) {
            throw new BadRequestError('siemWebhookSecret must be 512 chars or fewer')
          }
          siemSecretCiphertext = sealSiemSecret(body.siemWebhookSecret)
        } else {
          throw new BadRequestError('siemWebhookSecret must be a string or null')
        }
      }

      const now = nowIso()
      // One transaction under the org row lock, the same lock invite
      // acceptance and member removal take (#36). Without it the SSO
      // check and the write are two moments: an invite accepted in
      // between adds a password member nobody checked, and the policy
      // then bricks them on arrival. The stored policy is re-read in
      // here too, so "is this a transition?" can't rest on a snapshot
      // another admin has since changed.
      const ssoTransition = await withTransaction(db, async (tx) => {
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
        // The caller's manager seat, re-read under the lock: the session
        // snapshot predates the webhook DNS lookup, and a demotion that
        // landed in that span must not still save governance policy.
        const caller = await tx.get<{ role: string }>(
          'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2 FOR UPDATE',
          [session.org.id, session.user.id],
        )
        if (!caller || !isAdminRole(caller.role)) {
          throw new ForbiddenError(
            'only workspace owners and admins can change governance policies',
          )
        }
        const stored = await getOrgGovernanceRow(tx, session.org.id)
        const wasRequired = stored?.require_sso_login === 1
        let sessionsRevoked = 0
        let currentSessionRevoked = false

        if (requireSsoLogin) {
          const oidcConfig = await loadOidcConfig(tx)
          if (!oidcConfig && !wasRequired) {
            throw new BadRequestError(
              'cannot require SSO login until OIDC/SSO is configured and enabled for this workspace',
            )
          }
          const orgOidc = oidcConfig ? await loadOrgOidcSettings(tx, session.org.id) : null
          const issuerMismatch = Boolean(
            oidcConfig && orgOidc?.issuer && orgOidc.issuer !== oidcConfig.issuer,
          )
          if (issuerMismatch && !wasRequired) {
            throw new BadRequestError(
              'cannot require SSO login while the workspace OIDC issuer does not match the active deployment OIDC configuration',
            )
          }
          // The sweep runs on every save while the policy is on, not
          // only on the transition. An org that required SSO before
          // v42 never makes that transition again, so its pre-v42
          // sessions -- NULL method, spared by getSessionUser because
          // one may be an unlinked member's only way to the link flow
          // -- had no way to be revoked at all: re-saving the policy,
          // the obvious admin action and the one the comments promised
          // would work, did nothing.
          //
          // Members with no SSO path keep their sessions here, which
          // is what makes sweeping on a re-save safe rather than a
          // bricking. On the transition there can't be any, because
          // the save is refused while the list is non-empty; on a
          // re-save the list may hold people who arrived since, and
          // their old cookie is still how they reach Account settings
          // to link an identity. Everyone who does have a path loses
          // the sessions the policy forbids, pre-v42 rows included.
          // With no usable OIDC config the hub can't tell the two
          // groups apart, so it sweeps nothing: those cookies may be
          // the only way anybody gets in.
          if (oidcConfig && !issuerMismatch) {
            // Nobody gets bricked by a checkbox. Members with no SSO path
            // are named, and the save doesn't happen at all — including
            // the unrelated fields in the same form, because half a save
            // is harder to reason about than a refused one.
            const readiness = await ssoReadiness(tx, session.org.id, oidcConfig)
            if (!wasRequired && readiness.blockedMembers.length > 0) {
              throw new SsoBlockedError(readiness.blockedMembers)
            }
            const blockedIds = readiness.blockedMembers.map((member) => member.userId)

            // The admin's own password session isn't special — the panel
            // warns about it first, and the reply says when it happened
            // so the browser can send them to the SSO sign-in instead of
            // leaving them in an app whose every call now fails.
            const ownToken = readSessionToken(request)
            const own = ownToken
              ? await tx.get<{ auth_method: string | null }>(
                  'SELECT auth_method FROM sessions WHERE token_hash = $1',
                  [hashSessionToken(ownToken)],
                )
              : undefined
            currentSessionRevoked =
              own !== undefined &&
              own.auth_method !== 'oidc' &&
              !blockedIds.includes(session.user.id)
            sessionsRevoked = await tx.run(
              `DELETE FROM sessions
                WHERE auth_method IS DISTINCT FROM 'oidc'
                  AND user_id IN (SELECT user_id FROM memberships WHERE org_id = $1)
                  ${blockedIds.length > 0 ? 'AND NOT (user_id = ANY($2))' : ''}`,
              blockedIds.length > 0 ? [session.org.id, blockedIds] : [session.org.id],
            )
          }
        }

        await tx.run(
          `INSERT INTO org_governance_policies
             (org_id, mandatory_instructions, allow_computer_use, allow_ephemeral_chats,
              allow_org_artifact_links, require_sso_login, require_sandboxed_devices,
              allow_auto_approve_unsandboxed, allowed_models_json, blocked_models_json,
              per_user_monthly_token_limit, conversation_retention_days,
              siem_webhook_url, siem_webhook_secret_ciphertext, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (org_id) DO UPDATE
             SET mandatory_instructions = EXCLUDED.mandatory_instructions,
                 allow_computer_use = EXCLUDED.allow_computer_use,
                 allow_ephemeral_chats = EXCLUDED.allow_ephemeral_chats,
                 allow_org_artifact_links = EXCLUDED.allow_org_artifact_links,
                 require_sso_login = EXCLUDED.require_sso_login,
                 require_sandboxed_devices = EXCLUDED.require_sandboxed_devices,
                 allow_auto_approve_unsandboxed = EXCLUDED.allow_auto_approve_unsandboxed,
                 allowed_models_json = EXCLUDED.allowed_models_json,
                 blocked_models_json = EXCLUDED.blocked_models_json,
                 per_user_monthly_token_limit = EXCLUDED.per_user_monthly_token_limit,
                 conversation_retention_days = EXCLUDED.conversation_retention_days,
                 siem_webhook_url = EXCLUDED.siem_webhook_url,
                 siem_webhook_secret_ciphertext = EXCLUDED.siem_webhook_secret_ciphertext,
                 updated_at = EXCLUDED.updated_at`,
          [
            session.org.id,
            mandatoryInstructions,
            allowComputerUse ? 1 : 0,
            allowEphemeralChats ? 1 : 0,
            allowOrgArtifactLinks ? 1 : 0,
            requireSsoLogin ? 1 : 0,
            requireSandboxedDevices ? 1 : 0,
            allowAutoApproveUnsandboxed ? 1 : 0,
            allowedModelsJson,
            blockedModelsJson,
            perUserLimit,
            retentionDays,
            siemWebhookUrl,
            siemSecretCiphertext,
            now,
          ],
        )
        return { sessionsRevoked, currentSessionRevoked }
      })

      invalidateSiemConfigCache(session.org.id)
      // Retry the backlog now that the config changed: a repointed or
      // cleared webhook should drop (and count) its old backlog right
      // away, and a repaired signing secret shouldn't wait out a
      // backoff that was measuring the old configuration.
      kickSiemDelivery(db, session.org.id)
      if (!allowComputerUse) {
        revokeComputerUseGrantsForOrg(session.org.id)
      }
      await deps.acpSessionPool?.disposeForOrg(session.org.id)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgGovernanceUpdate,
        targetType: 'org',
        targetId: session.org.id,
        metadata: {
          hasMandatoryInstructions: mandatoryInstructions.length > 0,
          allowComputerUse,
          allowEphemeralChats,
          allowOrgArtifactLinks,
          requireSsoLogin,
          requireSandboxedDevices,
          allowAutoApproveUnsandboxed,
          perUserMonthlyTokenLimit: perUserLimit,
          conversationRetentionDays: retentionDays,
          siemConfigured: siemWebhookUrl !== null,
          ...(ssoTransition.sessionsRevoked > 0
            ? { ssoSessionsRevoked: ssoTransition.sessionsRevoked }
            : {}),
        },
        ip: clientIp(request),
      })

      const updated = await getOrgGovernancePolicy(db, session.org.id, { includeAdminFields: true })
      return reply.send({
        ...updated,
        ssoSessionsRevoked: ssoTransition.sessionsRevoked,
        currentSessionRevoked: ssoTransition.currentSessionRevoked,
      })
    } catch (err) {
      if (err instanceof SsoBlockedError) {
        return reply.code(409).send({
          error: err.message,
          code: 'sso_unlinked_members',
          blockedMembers: err.blockedMembers,
        })
      }
      if (err instanceof InstanceSecretKeyMissingError) {
        return reply.code(503).send({ error: err.message })
      }
      return sendError(reply, err)
    }
  })

  /**
   * What ticking "Require SSO" would do, before anyone ticks it (#36):
   * who has no way in, how many password invites would stop working,
   * and how many live sessions the save would revoke. The panel shows
   * this beside the checkbox, so the refusal on save is never the
   * first an admin hears of it. Owners/admins only — it names members
   * and how they sign in.
   */
  app.get('/api/org/governance/sso-readiness', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isAdminRole(session.role)) {
        throw new ForbiddenError('only workspace owners and admins can view SSO readiness')
      }
      const policy = await getOrgGovernancePolicy(db, session.org.id)
      const oidcConfig = await loadOidcConfig(db)
      if (!oidcConfig) {
        return reply.send({
          configured: false,
          requireSsoLogin: policy.requireSsoLogin,
          blockedMembers: [],
          pendingPasswordInvites: 0,
          sessionsToRevoke: 0,
        })
      }
      const readiness = await ssoReadiness(db, session.org.id, oidcConfig)
      return reply.send({
        configured: true,
        requireSsoLogin: policy.requireSsoLogin,
        ...readiness,
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    '/api/org/governance/archive-retention',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (!isAdminRole(session.role)) {
          throw new ForbiddenError('only workspace owners and admins can run retention archival')
        }
        const archivedConversations = await archiveInactiveConversations(db, session.org.id, {
          runs: deps.runs,
        })
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.orgRetentionArchive,
          targetType: 'org',
          targetId: session.org.id,
          metadata: { archivedConversations },
          ip: clientIp(request),
        })
        return reply.send({ ok: true, archivedConversations })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}
