/**
 * Secret-free Environment & Security Diagnostics route (`GET /api/org/diagnostics`).
 *
 * Restricted to workspace owners, workspace admins, and instance admins (`401`
 * anonymous, `403` plain member who is not an instance admin).
 *
 * Scope isolation (NEW-30):
 * - Instance admins receive `scope: 'instance'` with global host posture
 *   (`nodeVersion`, `databaseDriver`, `posture`) and host-level checks
 *   (`instance_secret_key`, `https_posture`, `local_terminal`) plus workspace metrics.
 * - Workspace-only owners/admins receive `scope: 'workspace'` with org-scoped
 *   metrics and workspace checks only — host runtime/topology details and global
 *   deployment flags are omitted.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { DiagnosticCheckItem, OrgDiagnosticsReport } from '@morehelm/shared'
import type { Db } from '../db.js'
import { SCHEMA_VERSION, isPostgresUrl, nowIso, resolveDatabaseUrl } from '../db.js'
import { resolveAppVersion } from '../app-version.js'
import { isLocalTerminalEnabled } from '../device/local.js'
import { getOrgGovernancePolicy } from '../org-governance.js'
import { getEffectivePublicUrl } from '../public-url.js'
import { loadInstanceSettings, resolveInstanceSecretKey } from '../settings.js'
import {
  probeTailscaleHttps,
  tailscaleDiagnosticCheckItem,
  type TailscaleCommandRunner,
} from '../tailscale-diagnostics.js'
import { resolveTlsConfig } from '../tls.js'
import { ForbiddenError, requireSession, sendError } from '../tenancy.js'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

/**
 * The report before the advisor prompt is built from it. This deliberately
 * derives from the shared `OrgDiagnosticsReport` instead of restating its
 * fields: the route once kept its own scoped copy while the shared type
 * still required host fields a workspace admin never receives, so a new
 * consumer would have typechecked cleanly and crashed at runtime (#76).
 */
type DiagnosticsBase = Omit<OrgDiagnosticsReport, 'aiAdvisorPrompt'>

type HostPosture = NonNullable<OrgDiagnosticsReport['posture']>

function classifyPublicUrl(raw: string | undefined): HostPosture['publicUrlProtocol'] {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return 'unset'
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') return 'https'
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(host)) return 'http-loopback'
    return 'http-non-loopback'
  } catch {
    return 'http-non-loopback'
  }
}

function buildAiAdvisorPrompt(report: DiagnosticsBase): string {
  const compact = JSON.stringify(report, null, 2)
  return [
    'You are acting as a security & DevOps advisor for my self-hosted MoreHelm deployment.',
    'Below is a secret-free diagnostic snapshot exported from my MoreHelm workspace (`GET /api/org/diagnostics`).',
    '',
    'Please analyze it and give me:',
    '1. Prioritized security findings (Critical / High / Medium / Low) based on the posture & checks.',
    '2. Exact, safe step-by-step remediation commands or Settings UI changes (referencing `docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md` and `docs/guides/` where helpful).',
    '3. Any operational risks (database persistence, HTTPS/TLS, SSO/SCIM/2FA coverage, governance guardrails, MCP/skill hygiene).',
    '4. Never ask me to paste private keys, `INSTANCE_SECRET_KEY`, passwords, or SCIM bearer tokens.',
    '',
    '```json',
    compact,
    '```',
  ].join('\n')
}

export interface DiagnosticsRouteDeps {
  tailscaleRunner?: TailscaleCommandRunner
}

export function registerDiagnosticsRoutes(
  app: FastifyInstance,
  db: Db,
  deps: DiagnosticsRouteDeps = {},
): void {
  app.get('/api/org/diagnostics', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const isOrgAdmin = session.role === 'owner' || session.role === 'admin'
      const isInstanceAdmin = session.instanceAdmin === true
      if (!isOrgAdmin && !isInstanceAdmin) {
        throw new ForbiddenError(
          'only workspace owners, admins, and instance admins can view environment diagnostics',
        )
      }

      const orgId = session.org.id
      const [
        memberCounts,
        totpCount,
        scimTokenCount,
        scimGroupCount,
        deviceCounts,
        mcpCount,
        skillCount,
        pluginCount,
        governance,
      ] = await Promise.all([
        db.get<{ total: number | string; owners: number | string }>(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN role = 'owner' THEN 1 ELSE 0 END) AS owners
             FROM memberships WHERE org_id = $1`,
          [orgId],
        ),
        db.get<{ count: number | string }>(
          `SELECT COUNT(*) AS count
             FROM user_totp t
             JOIN memberships m ON m.user_id = t.user_id
            WHERE m.org_id = $1 AND t.enabled <> 0`,
          [orgId],
        ),
        db.get<{ count: number | string }>(
          `SELECT COUNT(*) AS count FROM scim_tokens WHERE org_id = $1 AND revoked_at IS NULL`,
          [orgId],
        ),
        db.get<{ count: number | string }>(
          `SELECT COUNT(*) AS count FROM scim_groups WHERE org_id = $1`,
          [orgId],
        ),
        db.get<{ total: number | string; local_count: number | string; ot_count: number | string }>(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN kind = 'local' THEN 1 ELSE 0 END) AS local_count,
                  SUM(CASE WHEN kind = 'open-terminal' THEN 1 ELSE 0 END) AS ot_count
             FROM devices WHERE org_id = $1`,
          [orgId],
        ),
        db.get<{ count: number | string }>(
          `SELECT COUNT(*) AS count FROM mcp_servers WHERE org_id = $1`,
          [orgId],
        ),
        db.get<{ count: number | string }>(
          `SELECT COUNT(*) AS count FROM org_skills WHERE org_id = $1`,
          [orgId],
        ),
        db.get<{ count: number | string }>(
          `SELECT COUNT(*) AS count FROM org_plugins WHERE org_id = $1`,
          [orgId],
        ),
        getOrgGovernancePolicy(db, orgId, { includeAdminFields: true }),
      ])

      const memberCount = Number(memberCounts?.total ?? 0)
      const ownerCount = Number(memberCounts?.owners ?? 0)
      const totpEnabledMemberCount = Number(totpCount?.count ?? 0)
      const activeScimTokenCount = Number(scimTokenCount?.count ?? 0)
      const scimGroupCountNum = Number(scimGroupCount?.count ?? 0)

      const checks: DiagnosticCheckItem[] = []
      let hostFields: Pick<DiagnosticsBase, 'nodeVersion' | 'databaseDriver' | 'posture'> = {}
      let oidcConfigured = false

      if (isInstanceAdmin) {
        const oidcEffective = await loadInstanceSettings(db, process.env)
        const instanceSecretKeyValid = resolveInstanceSecretKey(process.env) !== null
        const publicUrlProtocol = classifyPublicUrl(getEffectivePublicUrl(process.env))
        const localTerminalDisabled = !isLocalTerminalEnabled(process.env)
        const tlsEnabled = resolveTlsConfig(process.env).enabled
        oidcConfigured = Boolean(oidcEffective.oidc.issuer && oidcEffective.oidc.clientId)
        const updatesFeedConfigured = Boolean(process.env.MOREHELM_UPDATES_DIR?.trim())
        const dbUrl = resolveDatabaseUrl()
        const databaseDriver: 'postgres' | 'pglite' = isPostgresUrl(dbUrl) ? 'postgres' : 'pglite'

        hostFields = {
          nodeVersion: process.versions.node,
          databaseDriver,
          posture: {
            instanceSecretKeyValid,
            publicUrlProtocol,
            localTerminalDisabled,
            tlsEnabled,
            oidcConfigured,
            updatesFeedConfigured,
          },
        }

        if (!instanceSecretKeyValid) {
          checks.push({
            id: 'instance_secret_key',
            severity: 'critical',
            title: 'INSTANCE_SECRET_KEY is missing or invalid',
            detail:
              'Provider API keys, per-user MCP credentials, OIDC secrets, SIEM secrets, and TOTP 2FA cannot be encrypted at rest.',
            remediation:
              'Generate a 32-byte key with `openssl rand -hex 32` and set INSTANCE_SECRET_KEY in your environment.',
          })
        } else {
          checks.push({
            id: 'instance_secret_key',
            severity: 'ok',
            title: 'Encryption key configured',
            detail: 'INSTANCE_SECRET_KEY is valid (32-byte AES-256-GCM sealing active).',
          })
        }

        if (publicUrlProtocol === 'http-non-loopback') {
          checks.push({
            id: 'https_posture',
            severity: 'critical',
            title: 'PUBLIC_URL uses plain HTTP on a non-loopback host',
            detail: 'Session cookies and credentials could be exposed without TLS.',
            remediation:
              'Front the hub with HTTPS (Tailscale Serve, HexOS Anywhere, Cloudflare Tunnel, reverse proxy, or built-in TLS) and update PUBLIC_URL to https://…',
          })
        } else if (publicUrlProtocol === 'https') {
          checks.push({
            id: 'https_posture',
            severity: 'ok',
            title: 'HTTPS public origin configured',
            detail: 'PUBLIC_URL uses HTTPS so session cookies carry the Secure attribute.',
          })
        } else {
          checks.push({
            id: 'https_posture',
            severity: 'warn',
            title: 'Local loopback HTTP origin',
            detail:
              'Suitable for single-machine local testing; switch PUBLIC_URL to https:// before exposing remotely.',
          })
        }

        if (!localTerminalDisabled) {
          checks.push({
            id: 'local_terminal',
            severity: 'warn',
            title: 'Control-plane local terminal is enabled',
            detail: 'MOREHELM_ALLOW_LOCAL_TERMINAL=1 exposes the hub host shell to workspace users.',
            remediation:
              'Set MOREHELM_ALLOW_LOCAL_TERMINAL=0 for multiuser hubs and connect workstations via Open Terminal instead.',
          })
        } else {
          checks.push({
            id: 'local_terminal',
            severity: 'ok',
            title: 'Control-plane shell isolated',
            detail: 'MOREHELM_ALLOW_LOCAL_TERMINAL is disabled.',
          })
        }

        const tailscaleDiag = await probeTailscaleHttps({
          env: process.env,
          runner: deps.tailscaleRunner,
        })
        checks.push(tailscaleDiagnosticCheckItem(tailscaleDiag, publicUrlProtocol))
      }

      if (isInstanceAdmin) {
        if (!oidcConfigured && totpEnabledMemberCount === 0) {
          checks.push({
            id: 'mfa_sso',
            severity: 'warn',
            title: 'Neither OIDC SSO nor TOTP 2FA is active yet',
            detail: 'All workspace sign-ins currently rely on passwords alone.',
            remediation:
              'Configure OIDC SSO in Settings → Instance (plus SCIM 2.0 in Workspace → SCIM 2.0) or enable TOTP 2FA in Account.',
          })
        } else {
          checks.push({
            id: 'mfa_sso',
            severity: 'ok',
            title: 'Strong authentication active',
            detail: oidcConfigured
              ? `OIDC SSO is configured${governance.requireSsoLogin ? ' (SSO-only enforced)' : ''}; ${totpEnabledMemberCount} member(s) have TOTP 2FA enabled.`
              : `${totpEnabledMemberCount} of ${memberCount} member(s) have TOTP 2FA enabled.`,
          })
        }
      } else {
        if (!governance.requireSsoLogin && totpEnabledMemberCount === 0) {
          checks.push({
            id: 'mfa_sso',
            severity: 'warn',
            title: 'No workspace members have TOTP 2FA enabled yet',
            detail: 'Password logins in this workspace are not protected by TOTP 2FA or SSO-only enforcement.',
            remediation:
              'Encourage members to enable TOTP 2FA in Account or enable Require SSO Login under Workspace → Governance.',
          })
        } else {
          checks.push({
            id: 'mfa_sso',
            severity: 'ok',
            title: 'Workspace strong authentication active',
            detail: governance.requireSsoLogin
              ? `SSO-only login is enforced; ${totpEnabledMemberCount} of ${memberCount} member(s) have TOTP 2FA enabled.`
              : `${totpEnabledMemberCount} of ${memberCount} member(s) have TOTP 2FA enabled.`,
          })
        }
      }

      if (!governance.siemWebhookUrl && !governance.conversationRetentionDays) {
        checks.push({
          id: 'governance_compliance',
          severity: 'warn',
          title: 'No conversation retention window or SIEM webhook configured',
          detail: 'Conversations are kept indefinitely and audit events are stored locally only.',
          remediation:
            'Configure retention days and/or a signed SIEM webhook in Settings → Workspace → Governance.',
        })
      } else {
        checks.push({
          id: 'governance_compliance',
          severity: 'ok',
          title: 'Governance retention / SIEM configured',
          detail: `Retention: ${governance.conversationRetentionDays ? `${governance.conversationRetentionDays} days` : 'unlimited'}; SIEM webhook: ${governance.siemWebhookUrl ? 'enabled' : 'off'}.`,
        })
      }

      const baseReport: DiagnosticsBase = {
        scope: isInstanceAdmin ? 'instance' : 'workspace',
        generatedAt: nowIso(),
        appVersion: resolveAppVersion(),
        schemaVersion: SCHEMA_VERSION,
        ...hostFields,
        workspace: {
          memberCount,
          ownerCount,
          totpEnabledMemberCount,
          activeScimTokenCount,
          scimGroupCount: scimGroupCountNum,
          deviceCount: Number(deviceCounts?.total ?? 0),
          localDeviceCount: Number(deviceCounts?.local_count ?? 0),
          openTerminalDeviceCount: Number(deviceCounts?.ot_count ?? 0),
          mcpServerCount: Number(mcpCount?.count ?? 0),
          orgSkillCount: Number(skillCount?.count ?? 0),
          orgPluginCount: Number(pluginCount?.count ?? 0),
          governance: {
            hasMandatoryInstructions: governance.mandatoryInstructions.length > 0,
            allowComputerUse: governance.allowComputerUse,
            allowEphemeralChats: governance.allowEphemeralChats,
            allowOrgArtifactLinks: governance.allowOrgArtifactLinks,
            requireSsoLogin: governance.requireSsoLogin,
            hasAllowedModels: governance.allowedModels !== null && governance.allowedModels.length > 0,
            hasPerUserQuota: governance.perUserMonthlyTokenLimit !== null,
            conversationRetentionDays: governance.conversationRetentionDays,
            siemConfigured: governance.siemWebhookUrl !== null,
          },
        },
        checks,
      }

      const report: OrgDiagnosticsReport = {
        ...baseReport,
        aiAdvisorPrompt: buildAiAdvisorPrompt(baseReport),
      }
      return reply.send(report)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
