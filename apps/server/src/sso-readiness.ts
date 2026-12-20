/**
 * Who would lose their way in if a workspace required SSO (#36).
 *
 * "Has no linked identity" isn't the right question, because two
 * kinds of unlinked member sign in through the provider perfectly
 * well. A SCIM-provisioned account carries the SSO-only marker and no
 * identity at all, and its first verified-email sign-in binds it
 * (oidc.ts). A password account on a deployment that opted into
 * OIDC_ALLOW_EMAIL_LINK binds the same way. Blocking either would
 * make the policy unusable for exactly the orgs it exists for.
 *
 * So this reports the members with no path at all:
 *
 *   - a password account with no identity from the current issuer,
 *     on a deployment that won't link by email. Their way in is the
 *     authenticated link flow in Account settings, while their
 *     password still works.
 *   - an SSO-only account already bound to a different issuer.
 *     oidc.ts refuses to add another issuer to such an account by
 *     email, and it has no password, so only an administrator
 *     sorting out the identity rows can help.
 *
 * The governance route refuses to enable the policy while this list
 * is non-empty. Recovery from the old behaviour meant deployment
 * config or database edits, one member at a time as their cookies
 * expired, and no admin should be able to walk into that by ticking
 * a checkbox.
 */
import type { Role } from '@overseeker/shared'
import { SSO_ONLY_PASSWORD_HASH } from './auth.js'
import type { Db } from './db.js'
import { loadOidcConfig, type OidcConfig } from './oidc.js'

export interface SsoBlockedMember {
  userId: string
  email: string
  name: string
  role: Role
  /**
   * `unlinked_password` — they can fix it themselves by linking SSO
   * in Account settings. `other_issuer` — they can't, and an
   * administrator has to look at their identity binding.
   */
  reason: 'unlinked_password' | 'other_issuer'
}

export interface SsoReadiness {
  /** Members who'd have no way to sign in. Non-empty blocks the policy. */
  blockedMembers: SsoBlockedMember[]
  /** Unexpired password invites, which stop being acceptable while the policy is on. */
  pendingPasswordInvites: number
  /** Live sessions the policy would revoke: password-minted, plus rows predating schema v42. */
  sessionsToRevoke: number
}

interface MemberRow {
  user_id: string
  email: string
  name: string
  role: Role
  password_hash: string
  linked_to_issuer: boolean
  identity_count: number | string
}

export async function ssoReadiness(
  db: Db,
  orgId: string,
  config: OidcConfig,
): Promise<SsoReadiness> {
  const members = await db.all<MemberRow>(
    `SELECT u.id AS user_id, u.email, u.name, m.role, u.password_hash,
            EXISTS (
              SELECT 1 FROM oidc_identities i
               WHERE i.user_id = u.id AND i.issuer = $2
            ) AS linked_to_issuer,
            (SELECT COUNT(*) FROM oidc_identities i WHERE i.user_id = u.id) AS identity_count
       FROM memberships m
       JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1
      ORDER BY LOWER(u.email) ASC`,
    [orgId, config.issuer],
  )

  const blockedMembers: SsoBlockedMember[] = []
  for (const member of members) {
    if (Boolean(member.linked_to_issuer)) continue
    const base = {
      userId: member.user_id,
      email: member.email,
      name: member.name,
      role: member.role,
    }
    if (member.password_hash === SSO_ONLY_PASSWORD_HASH) {
      // No identity anywhere is the SCIM-provisioned shape, and the
      // first verified sign-in binds it. An identity from somewhere
      // else is a dead end oidc.ts won't widen by email.
      if (Number(member.identity_count) > 0) {
        blockedMembers.push({ ...base, reason: 'other_issuer' })
      }
      continue
    }
    if (config.allowEmailLink && Number(member.identity_count) === 0) continue
    blockedMembers.push({ ...base, reason: 'unlinked_password' })
  }

  const invites = await db.get<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM org_invites
      WHERE org_id = $1 AND used_at IS NULL AND expires_at > $2`,
    [orgId, new Date().toISOString()],
  )
  const sessions = await db.get<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM sessions s
      JOIN memberships m ON m.user_id = s.user_id AND m.org_id = $1
      WHERE s.auth_method IS DISTINCT FROM 'oidc' AND s.expires_at > $2`,
    [orgId, new Date().toISOString()],
  )
  return {
    blockedMembers,
    pendingPasswordInvites: Number(invites?.count ?? 0),
    sessionsToRevoke: Number(sessions?.count ?? 0),
  }
}

/**
 * The refusal an admin reads when the policy would brick someone.
 * It names the people, because "3 members aren't ready" leaves the
 * admin with no idea who to go and ask, and it says what each kind
 * of member needs. Long lists are trimmed here; the structured
 * `blockedMembers` beside it always carries everyone.
 */
export function ssoBlockedMessage(blocked: readonly SsoBlockedMember[]): string {
  const names = blocked.slice(0, 10).map((m) => m.email)
  const rest = blocked.length - names.length
  const who = rest > 0 ? `${names.join(', ')} and ${rest} more` : names.join(', ')
  const needsAdmin = blocked.some((m) => m.reason === 'other_issuer')
  return (
    `cannot require SSO login yet: ${blocked.length} member${blocked.length === 1 ? '' : 's'} ` +
    `would have no way to sign in (${who}). ` +
    'Members with a password can link their identity provider account in Account settings ' +
    'while their password still works.' +
    (needsAdmin
      ? ' An account already bound to a different issuer needs an administrator to sort out its identity binding first.'
      : '')
  )
}

/**
 * Would putting this existing account into this org brick it? The
 * policy check on save only sees current members, so the doors that
 * add a member afterwards have to ask the same question — SCIM
 * reactivating a password account into an SSO-only workspace would
 * otherwise produce a member who can neither sign in nor reach the
 * link flow, and nobody would hear about it until they tried.
 *
 * False when the org doesn't require SSO, and false when SSO isn't
 * configured at all: that org's policy is already unsatisfiable for
 * everyone, and refusing provisioning on top of it helps nobody.
 */
export async function ssoPathBlockedForUser(
  db: Db,
  orgId: string,
  userId: string,
): Promise<boolean> {
  const policy = await db.get<{ require_sso_login: number }>(
    'SELECT require_sso_login FROM org_governance_policies WHERE org_id = $1',
    [orgId],
  )
  if (policy?.require_sso_login !== 1) return false
  const config = await loadOidcConfig(db)
  if (!config) return false
  const user = await db.get<{
    password_hash: string
    linked_to_issuer: boolean
    identity_count: number | string
  }>(
    `SELECT u.password_hash,
            EXISTS (
              SELECT 1 FROM oidc_identities i WHERE i.user_id = u.id AND i.issuer = $2
            ) AS linked_to_issuer,
            (SELECT COUNT(*) FROM oidc_identities i WHERE i.user_id = u.id) AS identity_count
       FROM users u WHERE u.id = $1`,
    [userId, config.issuer],
  )
  if (!user || Boolean(user.linked_to_issuer)) return false
  if (user.password_hash === SSO_ONLY_PASSWORD_HASH) return Number(user.identity_count) > 0
  return !config.allowEmailLink || Number(user.identity_count) > 0
}
