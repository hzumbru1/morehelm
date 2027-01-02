/**
 * Shared org-member offboarding cleanup helper (#30, NEW-35).
 *
 * Called inside the membership-removal transaction by `DELETE /api/members/:userId`
 * (and wired into SCIM deprovisioning in Wave 2) so manual removal and SCIM
 * offboarding enforce identical org-scoped cleanup.
 *
 * Multi-org safety invariant:
 * - Every statement inside {@link cleanupOrgMemberData} predicates on BOTH
 *   `org_id` and the user column (`user_id` / `created_by` / `shared_with_user_id`),
 *   so removing a user from Org A never touches their data in Org B.
 * - Global user tables (`users`, `user_totp`, `oidc_identities`, `legal_acceptances`,
 *   `push_subscriptions`, `notification_preferences`, `instance_admins`) are
 *   deliberately untouched.
 * - `scim_user_links` gets an inactive row rather than being deleted, and
 *   one is created when the member never had a link at all (#67), so SCIM
 *   re-provisioning (#8) can distinguish somebody who used to belong to
 *   this org from an unrelated user in another one. Only updating an
 *   existing link meant a person removed by hand before SCIM ever saw
 *   them got a 409 from the IdP's first POST, and every POST after it,
 *   with no way for an admin to clear it.
 * - {@link revokeSessionsIfNoRemainingMemberships} revokes all sessions only
 *   when the user has no remaining membership in any org.
 *
 * Bearer authority the removed member minted does not outlive them (#55):
 * unused org invites they created are deleted, and SCIM tokens they created
 * are revoked. A SCIM token is deliberately treated as delegated personal
 * authority, not a permanent org credential — its plaintext was shown to
 * the creator once, so a departed admin may still hold a copy that can
 * provision and deprovision people. The cost is explicit: if that admin set
 * up the IdP integration, provisioning stops until a remaining owner/admin
 * mints a replacement token and updates the IdP. Audit metadata carries the
 * revoked-token count so that breakage is discoverable, never silent.
 *
 * The member's own devices in the org are disconnected and their sealed
 * device credentials are deleted (#56), and {@link offboardLiveMemberWork}
 * cancels in-process work once the removal transaction has committed.
 */
import { drainThenDisconnect } from './device/tunnel-drain.js'
import type { Db } from './db.js'
import { nowIso } from './db.js'
import { AUDIT_ACTIONS, writeAuditOrThrow } from './audit.js'
import { destroyUserSessions } from './auth.js'
import { revokeComputerUseGrantsForUser } from './computer-use.js'
import { revokeConnectorGrantsForUser } from './connector-mcp-proxy.js'
import { revokeSharedModelGrantsForUser } from './shared-models.js'
import { revokeBrowserBridgeForUser } from './browser-bridge.js'
import { revokeCadMcpGrantsForUser } from './cad-mcp.js'
import type { BrowserTabCloseFn } from './device-grants.js'
import { createNotification } from './notifications.js'
import {
  closeOpenTerminalBrowserSession,
  parseOpenTerminalConfig,
} from './device/open-terminal.js'
import type { MemberWorkCancelReason, RunRegistry } from './runs.js'
import type { AcpSessionPool } from './acp/session-pool.js'
import { deleteOidcTotpChallenges } from './totp.js'
import { clearPlanUsageForUser } from './plan-usage.js'

/** An ended active grant on a device owned by a removed member, for post-commit teardown. */
export interface EndedOwnedDeviceGrantTarget {
  deviceId: string
  granteeUserId: string
}

/** Open browser session captured before wiping `devices.config_json` during offboarding. */
export interface CapturedOpenBrowserSession {
  id: string
  deviceId: string
  kind: string
  configJson: string | null
  sessionId: string
  sessionKey: string
}

/** Counts from {@link cleanupOrgMemberData}, for the removal audit row. */
export interface MemberCleanupSummary {
  /** Unused org invites the removed member created, now deleted (#55). */
  invitesRevoked: number
  /** Live SCIM tokens the removed member created, now revoked (#55). */
  scimTokensRevoked: number
  /** Live Chrome extension pairing tokens for the removed member, now revoked. */
  browserExtensionTokensRevoked: number
  /** Projects the member owned, now managed by workspace owners and admins. */
  projectsReleased: number
  /** Devices the member owns in the org, now disconnected with no stored connection config (#56). */
  devicesDisconnected: number
  /** Sealed local-provider API keys on those devices, now deleted (#56). */
  localProviderKeysCleared: number
  /** Ended active grants on devices owned by the removed member, for post-commit live-work teardown. */
  endedOwnedDeviceGrants?: EndedOwnedDeviceGrantTarget[]
  /** Open browser sessions captured before wiping `devices.config_json`, for post-commit best-effort close. */
  openBrowserSessions?: CapturedOpenBrowserSession[]
}

/**
 * Remove a member's org-scoped membership, credentials, memories, instructions,
 * private prompts, group memberships, conversation and project shares, unclaimed pairing codes, and
 * disable/fail their org-scoped background tasks/queued prompts. Unused
 * invites and SCIM tokens they created are revoked (#55); devices they own
 * in the org are disconnected with their sealed Open Terminal and
 * local-provider credentials deleted (#56).
 */
export async function cleanupOrgMemberData(
  tx: Db,
  orgId: string,
  userId: string,
  now: string = nowIso(),
  actorUserId: string | null = null,
): Promise<MemberCleanupSummary> {
  await tx.run('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [orgId, userId])
  // OIDC TOTP challenges for this org die with the membership (#37);
  // another org's challenge is untouched.
  await deleteOidcTotpChallenges(tx, userId, orgId)
  // A pending admin recovery is a global account hold, not org data, so
  // removing one membership must not lift it: an admin of the issuing org
  // could otherwise reset a multi-org member, remove them here, and hand
  // the account back its ordinary sign-in everywhere else with the forced
  // re-enrollment never done. The hold drops only when no membership
  // remains at all. A hold whose issuing org is gone can't be redeemed
  // (completion needs that membership), so a remaining org's admin issues
  // a fresh recovery, which supersedes it — locked out until then is the
  // safe side, and the login refusal says to ask an administrator.
  const remainingMembership = await tx.get(
    'SELECT 1 AS x FROM memberships WHERE user_id = $1 LIMIT 1',
    [userId],
  )
  if (!remainingMembership) {
    await tx.run('DELETE FROM account_recoveries WHERE user_id = $1', [userId])
  }
  await tx.run('DELETE FROM scim_group_members WHERE org_id = $1 AND user_id = $2', [orgId, userId])
  await tx.run(
    'DELETE FROM conversation_shares WHERE org_id = $1 AND shared_with_user_id = $2',
    [orgId, userId],
  )
  await tx.run('DELETE FROM project_shares WHERE org_id = $1 AND user_id = $2', [orgId, userId])
  // Their projects lose their owner instead of being deleted: chats and
  // shares keep working, and workspace owners and admins manage them now.
  const projectsReleased = await tx.run(
    'UPDATE projects SET owner_user_id = NULL WHERE org_id = $1 AND owner_user_id = $2',
    [orgId, userId],
  )
  await tx.run(
    'DELETE FROM pairing_codes WHERE org_id = $1 AND created_by = $2 AND claimed_at IS NULL',
    [orgId, userId],
  )
  await tx.run(
    'UPDATE enrollment_keys SET revoked_at = $1 WHERE org_id = $2 AND created_by = $3 AND revoked_at IS NULL',
    [now, orgId, userId],
  )
  // Delivered copies of those credentials sit in the member's own
  // device config, and this cleanup is the one credential deletion
  // that can't resync them: the device is severed below and its
  // stored config is deleted (#48/#56). Flag the entries that carry a
  // personal secret stale, with the reason, before the credential
  // rows go -- otherwise a member who rejoins and reconfigures the
  // device gets runs on a secret the hub deleted, with nothing
  // anywhere saying so. The stale retry before the next run (or the
  // reconnect sync) is what strips it.
  await tx.run(
    `UPDATE device_mcp_servers
        SET credentials_stale = 1, credentials_stale_kind = 'revoked',
            credentials_stale_reason = 'the member was removed from the workspace and their personal MCP credentials were deleted while this device was disconnected',
            updated_at = $1
      WHERE org_id = $2
        AND has_personal_credentials = 1
        AND device_id IN (
              SELECT id FROM devices WHERE org_id = $2 AND owner_user_id = $3 AND kind = 'open-terminal'
            )`,
    [now, orgId, userId],
  )
  await tx.run('DELETE FROM user_mcp_credentials WHERE org_id = $1 AND user_id = $2', [
    orgId,
    userId,
  ])
  // Flag delivered copies of device-scoped servers whose permits are about
  // to be deleted (including zero-config servers with has_personal_credentials = 0)
  // so reconnecting a severed device after rejoining strips them cleanly.
  await tx.run(
    `UPDATE device_mcp_servers
        SET credentials_stale = 1, credentials_stale_kind = 'revoked',
            credentials_stale_reason = 'the member was removed from the workspace and their device MCP permits were revoked',
            updated_at = $1
      WHERE org_id = $2
        AND credentials_stale = 0
        AND EXISTS (
              SELECT 1 FROM mcp_server_device_permits p
               WHERE p.org_id = device_mcp_servers.org_id
                 AND p.device_id = device_mcp_servers.device_id
                 AND p.server_name = device_mcp_servers.name
            )
        AND device_id IN (
              SELECT id FROM devices WHERE org_id = $2 AND owner_user_id = $3 AND kind = 'open-terminal'
            )`,
    [now, orgId, userId],
  )
  await tx.run(
    `DELETE FROM mcp_server_device_permits
      WHERE org_id = $1
        AND device_id IN (SELECT id FROM devices WHERE org_id = $1 AND owner_user_id = $2)`,
    [orgId, userId],
  )
  await tx.run('DELETE FROM user_memories WHERE org_id = $1 AND user_id = $2', [orgId, userId])
  await tx.run('DELETE FROM user_memory_settings WHERE org_id = $1 AND user_id = $2', [
    orgId,
    userId,
  ])
  await tx.run('DELETE FROM memory_summary_versions WHERE org_id = $1 AND user_id = $2', [
    orgId,
    userId,
  ])
  await tx.run('DELETE FROM user_instructions WHERE org_id = $1 AND user_id = $2', [orgId, userId])
  await tx.run('DELETE FROM user_org_skill_settings WHERE org_id = $1 AND user_id = $2', [
    orgId,
    userId,
  ])
  await tx.run('DELETE FROM user_monthly_token_quotas WHERE org_id = $1 AND user_id = $2', [
    orgId,
    userId,
  ])
  await tx.run(
    'DELETE FROM saved_prompts WHERE org_id = $1 AND user_id = $2 AND project_id IS NULL',
    [orgId, userId],
  )
  await tx.run(
    'DELETE FROM assistants WHERE org_id = $1 AND owner_user_id = $2 AND is_org_shared = 0',
    [orgId, userId],
  )
  await tx.run(
    `UPDATE scheduled_tasks
        SET enabled = 0, next_run_at = NULL, updated_at = $1
      WHERE org_id = $2 AND user_id = $3 AND enabled = 1`,
    [now, orgId, userId],
  )
  // Outside automation must not outlive the membership, or return with it.
  await tx.run(
    'UPDATE api_tokens SET revoked_at = $1 WHERE org_id = $2 AND user_id = $3 AND revoked_at IS NULL',
    [now, orgId, userId],
  )
  await tx.run(
    `DELETE FROM task_webhooks
      WHERE org_id = $1 AND task_id IN (SELECT id FROM scheduled_tasks WHERE org_id = $1 AND user_id = $2)`,
    [orgId, userId],
  )
  await tx.run(
    `UPDATE queued_prompts
        SET status = 'failed',
            error = 'member removed from organization',
            resolved_at = $1
      WHERE org_id = $2 AND user_id = $3 AND status IN ('queued', 'paused')`,
    [now, orgId, userId],
  )
  await tx.run('DELETE FROM plan_usage_snapshots WHERE org_id = $1 AND user_id = $2', [
    orgId,
    userId,
  ])
  clearPlanUsageForUser(orgId, userId)
  // An inactive link, created if there wasn't one (#67). This is the
  // record that this account used to belong to this org, and it's what
  // lets a later SCIM POST reactivate the same person instead of
  // refusing the email as taken forever. It grants nothing on its own:
  // the membership is gone above, an instance admin still can't be
  // reactivated by a token, and a user who never belonged here has no
  // row, so a token still can't claim another org's account by email.
  // `deleted_at` is left alone on an existing row — SCIM deprovisioning
  // runs this same cleanup and then stamps its own reason.
  //
  // The row says where it came from, because its mere existence used
  // to be the email-rewrite guard's evidence that SCIM provisioned
  // the account. A link this cleanup invented for somebody removed by
  // hand therefore let a token reactivate them and rewrite their
  // login and recovery email to its own address, and email-only
  // recovery did the rest. 'former_member' is a record of belonging,
  // not a claim of ownership, and the guard in routes/scim.ts only
  // accepts 'scim_provisioned'. An existing row keeps its provenance:
  // removing somebody SCIM really did provision doesn't erase that,
  // and removing somebody it didn't can't manufacture it.
  await tx.run(
    `INSERT INTO scim_user_links (org_id, user_id, external_id, active, deleted_at, updated_at, provenance)
     VALUES ($1, $2, NULL, 0, NULL, $3, 'former_member')
     ON CONFLICT (org_id, user_id) DO UPDATE
       SET active = 0, updated_at = EXCLUDED.updated_at`,
    [orgId, userId, now],
  )
  // Delegated bearer authority (#55). Unused invites are deleted outright
  // (used rows stay as history; accept-time checks in invites.ts also refuse
  // an invite whose creator is no longer a manager, which covers an invite
  // minted concurrently with this removal). SCIM tokens keep their row with
  // `revoked_at` set so Settings still shows what was revoked and when —
  // see the module header for why a departed creator's token must not keep
  // working even though the IdP integration then needs a replacement.
  const invitesRevoked = await tx.run(
    'DELETE FROM org_invites WHERE org_id = $1 AND created_by = $2 AND used_at IS NULL',
    [orgId, userId],
  )
  const scimTokensRevoked = await tx.run(
    `UPDATE scim_tokens
        SET revoked_at = $1
      WHERE org_id = $2 AND created_by = $3 AND revoked_at IS NULL`,
    [now, orgId, userId],
  )
  const browserExtensionTokensRevoked = await tx.run(
    `UPDATE browser_extension_tokens
        SET revoked_at = $1
      WHERE org_id = $2 AND user_id = $3 AND revoked_at IS NULL`,
    [now, orgId, userId],
  )

  // Devices (#56): disconnect every device the member owns in this org and
  // delete the whole stored connection config, not just the sealed Open
  // Terminal token inside it. Keeping `baseUrl` with an empty token would
  // read as a deliberately unauthenticated Open Terminal server (see
  // device/open-terminal.ts), so a one-click reconnect after rejoining
  // could restore traffic without anyone re-entering a credential. With no
  // config the device is simply unconfigured: rejoining means consciously
  // re-entering the URL and token. An earlier `disconnected_at` is kept —
  // it records when the device was first severed.
  //
  // Delivered-credential tracking rows (`device_provider_credentials`,
  // `device_mcp_servers`) deliberately stay: they hold only hashes, and
  // they are the record that lets a reconfigured device undeliver copies
  // that were written into its own config. The hub cannot recall those
  // device-side copies while the device is severed, and deleting the
  // tracking rows would only lose the ability to remove them later.
  // Capture open browser sessions (with device kind + config_json) BEFORE
  // wiping devices.config_json = NULL so post-commit offboarding can still
  // send best-effort close requests to Open Terminal.
  const openBrowserSessionRows = await tx.all<{
    id: string
    device_id: string
    kind: string
    config_json: string | null
    session_id: string
    session_key: string
  }>(
    `SELECT s.id, s.device_id, d.kind, d.config_json, s.session_id, s.session_key
       FROM device_grant_browser_sessions s
       JOIN devices d ON d.id = s.device_id AND d.org_id = s.org_id
      WHERE s.org_id = $1
        AND s.closed_at IS NULL
        AND (d.owner_user_id = $2 OR s.user_id = $2)`,
    [orgId, userId],
  )
  const openBrowserSessions: CapturedOpenBrowserSession[] = openBrowserSessionRows.map((r) => ({
    id: r.id,
    deviceId: r.device_id,
    kind: r.kind,
    configJson: r.config_json,
    sessionId: r.session_id,
    sessionKey: r.session_key,
  }))
  const localProviderKeysCleared = await tx.run(
    `UPDATE device_local_providers
        SET api_key_ciphertext = NULL, updated_at = $1
      WHERE org_id = $2
        AND api_key_ciphertext IS NOT NULL
        AND device_id IN (
              SELECT id FROM devices WHERE org_id = $2 AND owner_user_id = $3
            )`,
    [now, orgId, userId],
  )
  const devicesDisconnected = await tx.run(
    `UPDATE devices
        SET disconnected_at = COALESCE(disconnected_at, $1),
            config_json = NULL
      WHERE org_id = $2 AND owner_user_id = $3`,
    [now, orgId, userId],
  )
  // Delegated device access grants (schema v44): end grants held by the
  // departed member, end grants on devices they owned (now disconnected),
  // audit every ended grant (#95), stop grantees' scheduled/queued work on
  // those devices (#96), and cancel pending access requests by the member
  // or targeting their devices (#96).
  const activeGrants = await tx.all<{
    id: string
    device_id: string
    owner_user_id: string | null
    grantee_user_id: string
    level: string
  }>(
    `SELECT g.id, g.device_id, d.owner_user_id, g.grantee_user_id, g.level
       FROM device_grants g
       JOIN devices d ON d.id = g.device_id AND d.org_id = g.org_id
      WHERE g.org_id = $1
        AND g.ended_at IS NULL
        AND (g.grantee_user_id = $2 OR d.owner_user_id = $2)`,
    [orgId, userId],
  )
  if (activeGrants.length > 0) {
    await tx.run(
      `UPDATE device_grants
          SET ended_at = $1,
              updated_at = $1,
              end_reason = 'offboarded',
              ended_by_user_id = $2
        WHERE org_id = $3 AND grantee_user_id = $4 AND ended_at IS NULL`,
      [now, actorUserId, orgId, userId],
    )
    await tx.run(
      `UPDATE device_grants
          SET ended_at = $1,
              updated_at = $1,
              end_reason = 'offboarded',
              ended_by_user_id = $2
        WHERE org_id = $3
          AND ended_at IS NULL
          AND device_id IN (
                SELECT id FROM devices WHERE org_id = $3 AND owner_user_id = $4
              )`,
      [now, actorUserId, orgId, userId],
    )
    for (const grant of activeGrants) {
      await writeAuditOrThrow(tx, {
        orgId,
        actorUserId,
        action: AUDIT_ACTIONS.deviceGrantRevoke,
        targetType: 'device',
        targetId: grant.device_id,
        metadata: {
          deviceId: grant.device_id,
          ownerUserId: grant.owner_user_id,
          grantId: grant.id,
          granteeUserId: grant.grantee_user_id,
          level: grant.level,
          endReason: 'offboarded',
        },
      })
    }
  }
  await tx.run(
    `UPDATE scheduled_tasks
        SET enabled = 0, next_run_at = NULL, updated_at = $1
      WHERE org_id = $2
        AND enabled = 1
        AND device_id IN (
              SELECT id FROM devices WHERE org_id = $2 AND owner_user_id = $3
            )`,
    [now, orgId, userId],
  )
  await tx.run(
    `UPDATE queued_prompts
        SET status = 'failed',
            error = 'device owner removed from organization',
            resolved_at = $1
      WHERE org_id = $2
        AND status IN ('queued', 'paused')
        AND device_id IN (
              SELECT id FROM devices WHERE org_id = $2 AND owner_user_id = $3
            )`,
    [now, orgId, userId],
  )
  await tx.run(
    `UPDATE device_grant_browser_sessions
        SET close_requested_at = COALESCE(close_requested_at, $1)
      WHERE org_id = $2
        AND closed_at IS NULL
        AND (
          user_id = $3
          OR device_id IN (SELECT id FROM devices WHERE org_id = $2 AND owner_user_id = $3)
        )`,
    [now, orgId, userId],
  )
  await tx.run(
    `UPDATE device_grant_requests
        SET status = 'cancelled',
            resolved_at = $1
      WHERE org_id = $2
        AND status = 'pending'
        AND (
          requester_user_id = $3
          OR device_id IN (
                SELECT id FROM devices WHERE org_id = $2 AND owner_user_id = $3
              )
        )`,
    [now, orgId, userId],
  )
  await tx.run(
    `DELETE FROM user_activepieces_connections
      WHERE org_id = $1 AND user_id = $2`,
    [orgId, userId],
  )
  await tx.run(
    `DELETE FROM oauth_user_connections
      WHERE org_id = $1 AND user_id = $2`,
    [orgId, userId],
  )
  const endedOwnedGrantSeen = new Set<string>()
  const endedOwnedDeviceGrants: EndedOwnedDeviceGrantTarget[] = []
  for (const grant of activeGrants) {
    if (grant.owner_user_id !== userId || grant.grantee_user_id === userId) continue
    const key = `${grant.device_id}\u0000${grant.grantee_user_id}`
    if (endedOwnedGrantSeen.has(key)) continue
    endedOwnedGrantSeen.add(key)
    endedOwnedDeviceGrants.push({
      deviceId: grant.device_id,
      granteeUserId: grant.grantee_user_id,
    })
  }
  revokeComputerUseGrantsForUser(orgId, userId)
  revokeBrowserBridgeForUser(orgId, userId)
  revokeCadMcpGrantsForUser(orgId, userId)
  return {
    invitesRevoked,
    scimTokensRevoked,
    browserExtensionTokensRevoked,
    projectsReleased,
    devicesDisconnected,
    localProviderKeysCleared,
    endedOwnedDeviceGrants,
    openBrowserSessions,
  }
}

/* ------------------------------------------------------------------------- */
/* Live-work offboarding (#56)                                               */
/* ------------------------------------------------------------------------- */

/**
 * The ephemeral-session half of live-work offboarding, structurally typed so
 * this module never imports the ephemeral routes (which pull in chat). The
 * handle `registerEphemeralRoutes` returns satisfies it.
 */
export interface EphemeralSessionDisposer {
  /** Cancel runs on and wipe every ephemeral session the user holds in the org; returns how many. */
  disposeSessionsForUser(orgId: string, userId: string): Promise<number>
  /** Cancel runs on and wipe ephemeral sessions the user holds on one device in the org. */
  disposeSessionsForUserOnDevice?(orgId: string, userId: string, deviceId: string): Promise<number>
}

/**
 * In-process work registries a member removal must reach. `buildApp` wires
 * both; a standalone route registration (unit tests) may omit them, in which
 * case there is by construction no live work registered anywhere.
 */
export interface MemberOffboardingDeps {
  runs?: RunRegistry
  ephemeral?: EphemeralSessionDisposer
  /** Warm ACP session pool to dispose immediately on member removal / recovery hold. */
  acpSessionPool?: Pick<AcpSessionPool, 'disposeForUser' | 'disposeForUserOnDevice' | 'disposeForDevice'>
  /** Clears in-memory per-chat permission allowlists for the offboarded/held member. */
  clearUserAllowlists?: (orgId: string, userId: string) => void
  /** Evicts running hub-hosted MCP worker processes owned by the offboarded/held member. */
  evictHostedMcpForUser?: (orgId: string, userId: string) => number | void
  /** Disconnects live outbound reverse-tunnel nodes owned by an offboarded (not held) member. */
  disconnectNodeTunnelsForUser?: (orgId: string, userId: string) => number | void
  /** Cancels pending scheduled-task retry timers owned by the offboarded/held member. */
  cancelScheduledTaskRetriesForUser?: (orgId: string, userId: string) => number | void
  /** Bound on waiting for cancelled runs' device teardown (tests shorten it). */
  cancelGraceMs?: number
  /** Best-effort browser tab closer used post-commit when removing a member. */
  closeBrowserTab?: BrowserTabCloseFn
}

/** Counts from {@link offboardLiveMemberWork}, for the removal audit row. */
export interface LiveWorkOffboardingSummary {
  /** Registered runs cancel was delivered to. */
  runsCancelled: number
  /** Run setups still in pre-registration, marked so they never start a harness. */
  runStartsCancelled: number
  /** Ephemeral sessions wiped (transcript, subscribers, and any live run). */
  ephemeralSessionsDisposed: number
}

/**
 * How long a removal waits for cancelled runs to release their device
 * sessions before answering anyway. The membership is already gone by the
 * time this runs, so the wait only bounds how long the admin (or IdP) waits
 * for confirmation — a wedged agent must not hold the response hostage.
 */
export const MEMBER_OFFBOARDING_CANCEL_GRACE_MS = 5_000

/**
 * Cancel a removed member's in-process work in one org (#56): registered
 * chat runs through the registry's own `cancel()` (the exact closure the
 * chat cancel route uses), run setups that have not registered yet through
 * the registry's start reservations, and ephemeral sessions through the
 * ephemeral routes' disposal path.
 *
 * A recovery hold (#35) runs the same pass with `reason: 'recovery'`:
 * the hold needs the identical reach, but the member is still a member,
 * so their setups must not be told they were removed and their queued
 * prompts must wait rather than fail. Everything else about the pass —
 * ephemeral transcripts included — applies to a hold as much as to a
 * removal, since a compromised account is what the hold is for.
 *
 * Callers MUST run this only after the removal transaction commits.
 * Cancelling first would let a removal that the protections then refuse —
 * a SCIM token pointed at an owner, say — still kill that person's runs.
 * Runs and ephemeral sessions are cancelled concurrently so a stuck run
 * teardown cannot delay wiping a transcript.
 */
export async function offboardLiveMemberWork(
  deps: MemberOffboardingDeps,
  orgId: string,
  userId: string,
  reason: MemberWorkCancelReason = 'offboarded',
): Promise<LiveWorkOffboardingSummary> {
  revokeConnectorGrantsForUser(orgId, userId)
  revokeSharedModelGrantsForUser(orgId, userId)
  deps.clearUserAllowlists?.(orgId, userId)
  deps.evictHostedMcpForUser?.(orgId, userId)
  deps.cancelScheduledTaskRetriesForUser?.(orgId, userId)
  revokeBrowserBridgeForUser(orgId, userId)
  revokeCadMcpGrantsForUser(orgId, userId)
  const stopWork = Promise.all([
    deps.runs
      ? deps.runs.cancelForUser(
          orgId,
          userId,
          deps.cancelGraceMs ?? MEMBER_OFFBOARDING_CANCEL_GRACE_MS,
          reason,
        )
      : Promise.resolve({ cancelled: 0, startsCancelled: 0 }),
    deps.ephemeral ? deps.ephemeral.disposeSessionsForUser(orgId, userId) : Promise.resolve(0),
    deps.acpSessionPool
      ? deps.acpSessionPool.disposeForUser(orgId, userId).catch(() => 0)
      : Promise.resolve(0),
  ])
  if (reason !== 'recovery') {
    // A hold keeps the member's devices connected, and a tunnel closed as
    // revoked never comes back on its own, so only a removal drops tunnels.
    await drainThenDisconnect({
      work: () => stopWork,
      disconnect: () => deps.disconnectNodeTunnelsForUser?.(orgId, userId),
    })
  }
  const [runResult, ephemeralSessionsDisposed] = await stopWork
  return {
    runsCancelled: runResult.cancelled,
    runStartsCancelled: runResult.startsCancelled,
    ephemeralSessionsDisposed,
  }
}

/**
 * Post-commit teardown for grantees and open browser sessions on devices owned
 * by a removed/deprovisioned member. Cancels live runs & disposes ephemeral
 * sessions for each ended `{ deviceId, granteeUserId }` pair, and best-effort
 * closes captured browser sessions (marking `closed_at` on success).
 */
export async function teardownOffboardedOwnedDeviceWork(
  db: Db,
  deps: MemberOffboardingDeps,
  orgId: string,
  cleanup: Pick<MemberCleanupSummary, 'endedOwnedDeviceGrants' | 'openBrowserSessions'>,
): Promise<void> {
  const graceMs = deps.cancelGraceMs ?? MEMBER_OFFBOARDING_CANCEL_GRACE_MS
  const targets = cleanup.endedOwnedDeviceGrants ?? []
  for (const target of targets) {
    if (deps.runs) {
      await deps.runs
        .cancelForUserOnDevice(orgId, target.granteeUserId, target.deviceId, graceMs, 'offboarded')
        .catch(() => {})
    }
    if (deps.ephemeral?.disposeSessionsForUserOnDevice) {
      await deps.ephemeral
        .disposeSessionsForUserOnDevice(orgId, target.granteeUserId, target.deviceId)
        .catch(() => {})
    }
    if (deps.acpSessionPool) {
      await deps.acpSessionPool
        .disposeForUserOnDevice(orgId, target.granteeUserId, target.deviceId)
        .catch(() => 0)
    }
    await createNotification(db, {
      userId: target.granteeUserId,
      orgId,
      type: 'device_grant',
      title: 'Device access ended',
      body: 'Your access to a shared device ended because its owner was removed from the workspace.',
    }).catch(() => {})
  }
  const sessions = cleanup.openBrowserSessions ?? []
  if (sessions.length > 0) {
    const closeTab = deps.closeBrowserTab ?? closeOpenTerminalBrowserSession
    const closedAt = nowIso()
    for (const browserSession of sessions) {
      let closeError: string | null = null
      if (browserSession.kind === 'open-terminal') {
        const config = parseOpenTerminalConfig(browserSession.configJson)
        if (!config) {
          closeError = 'device config cleared on member offboarding'
        } else {
          try {
            await closeTab(config, {
              sessionId: browserSession.sessionId,
              sessionKey: browserSession.sessionKey,
            })
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            closeError = `member offboarded; close failed: ${msg}`.slice(0, 500)
          }
        }
      }
      if (closeError === null) {
        await db
          .run(
            `UPDATE device_grant_browser_sessions SET closed_at = $1, last_error = NULL WHERE id = $2 AND org_id = $3`,
            [closedAt, browserSession.id, orgId],
          )
          .catch(() => {})
      } else {
        await db
          .run(
            `UPDATE device_grant_browser_sessions SET last_error = $1 WHERE id = $2 AND org_id = $3`,
            [closeError, browserSession.id, orgId],
          )
          .catch(() => {})
      }
    }
  }
}

/** Non-zero offboarding counts for an audit row, so a plain removal stays plain. */
export function offboardingAuditCounts(
  ...summaries: Array<MemberCleanupSummary | LiveWorkOffboardingSummary>
): Record<string, number> {
  return Object.fromEntries(
    summaries
      .flatMap((summary) => Object.entries(summary))
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0),
  )
}

/**
 * Destroy all active sessions for `userId` only if they have no remaining
 * membership in any organization (prevents cross-org session DoS on multi-org
 * accounts while preventing stale-session resurrection on sole-org removal).
 */
export async function revokeSessionsIfNoRemainingMemberships(
  db: Db,
  userId: string,
): Promise<boolean> {
  const remaining = await db.get<{ org_id: string }>(
    'SELECT org_id FROM memberships WHERE user_id = $1 LIMIT 1',
    [userId],
  )
  if (remaining) return false
  await destroyUserSessions(db, userId)
  await deleteOidcTotpChallenges(db, userId)
  await db.run('DELETE FROM account_recoveries WHERE user_id = $1', [userId])
  return true
}
