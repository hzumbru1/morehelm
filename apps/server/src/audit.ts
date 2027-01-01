/**
 * Audit log: append-only, org-scoped security/business events.
 *
 * `audit_events` rows (see db.ts) record *who* did *what* to *which target* in
 * an org: auth register/login/logout/OIDC login, device creation/update/deletion,
 * conversation creation, and chat prompts. `writeAudit` is best-effort: a failed
 * audit write is logged and swallowed so it can never fail the user-facing request.
 *
 * `metadata_json` holds a small JSON object with context (email, harness, device
 * kind, ...); secrets are never written. Queries for the log (`GET /api/audit`
 * and `GET /api/audit/export.csv`) always filter on `org_id` — the tenancy
 * boundary — and are restricted to owners/admins by the routes in
 * routes/audit.ts.
 *
 * Retention: {@link pruneAudit} deletes rows older than a configured number of
 * days. It is exposed here so the startup call can live in the integration
 * entry point (`src/index.ts`), which resolves the effective window from the
 * stored instance setting (see `resolveEffectiveAuditRetentionDays` in
 * settings.ts) before falling back to `AUDIT_RETENTION_DAYS`;
 * `AUDIT_RETENTION_DAYS=0` (the default) keeps every row.
 */
import type { FastifyRequest } from 'fastify'
import type { Db } from './db.js'
import { deliverAuditToSiem, scheduleSiemAfterCommit, serializeAuditWrite } from './org-governance.js'
import { isRootDb, newId, nowIso, withTransactionOrJoin } from './db.js'

/** Audit actions written by the app (free-form strings are also accepted). */
export const AUDIT_ACTIONS = {
  sessionRevoke: 'auth.session_revoke',
  sessionsRevokeOthers: 'auth.sessions_revoke_others',
  register: 'auth.register',
  login: 'auth.login',
  loginFailed: 'auth.login_failed',
  logout: 'auth.logout',
  oidcLogin: 'auth.oidc_login',
  oidcLink: 'auth.oidc_link',
  memberCreate: 'member.create',
  memberRole: 'member.role',
  memberRemove: 'member.remove',
  memberTotpReset: 'member.totp_reset',
  memberRecoveryComplete: 'member.recovery_complete',
  memberInviteCreate: 'member.invite_create',
  memberInviteRevoke: 'member.invite_revoke',
  memberInviteAccept: 'member.invite_accept',
  instanceAdminGrant: 'instance_admin.grant',
  instanceAdminRevoke: 'instance_admin.revoke',
  instanceAdminTransfer: 'instance_admin.transfer',
  orgOidcUpdate: 'org.oidc_update',
  orgDeviceRegistrationUpdate: 'org.device_registration_update',
  orgDefaultModelUpdate: 'org.default_model_update',
  deviceCreate: 'device.create',
  deviceUpdate: 'device.update',
  deviceDelete: 'device.delete',
  deviceDisconnect: 'device.disconnect',
  deviceReconnect: 'device.reconnect',
  deviceTerminalOpen: 'device.terminal_open',
  deviceFileList: 'device.file_list',
  deviceDirectoryList: 'device.directory_list',
  deviceGitStatus: 'device.git_status',
  deviceGitDiff: 'device.git_diff',
  deviceFileRead: 'device.file_read',
  deviceFileWrite: 'device.file_write',
  deviceGitCommit: 'device.git_commit',
  deviceGitBranch: 'device.git_branch',
  deviceGitPull: 'device.git_pull',
  deviceGitPrStatus: 'device.git_pr_status',
  chatCommitMessage: 'chat.commit_message',
  deviceGitPrCreate: 'device.git_pr_create',
  devicePreviewPortsList: 'device.preview_ports_list',
  devicePreviewPortStop: 'device.preview_port_stop',
  worktreeSetupUpdate: 'conversation.worktree_setup_update',
  deviceBrowserStart: 'device.browser_start',
  deviceDesktopAccess: 'device.desktop_access',
  deviceComputerUseApprovalRequested: 'device.computer_use_approval_requested',
  deviceComputerUseApprovalResolved: 'device.computer_use_approval_resolved',
  desktopSignin: 'auth.desktop_signin',
  devicePairingMint: 'device.pairing_mint',
  devicePairingClaim: 'device.pairing_claim',
  deviceEnrollmentKeyCreate: 'device.enrollment_key_create',
  deviceEnrollmentKeyRevoke: 'device.enrollment_key_revoke',
  deviceTunnelConnect: 'device.tunnel.connect',
  deviceTunnelEnable: 'device.tunnel.enable',
  deviceTunnelRotate: 'device.tunnel.rotate',
  deviceGrantCreate: 'device.grant.create',
  deviceGrantUpdate: 'device.grant.update',
  deviceGrantRevoke: 'device.grant.revoke',
  deviceGrantExpire: 'device.grant.expire',
  deviceGrantRequestCreate: 'device.grant_request.create',
  deviceGrantRequestResolve: 'device.grant_request.resolve',
  deviceRequestableUpdate: 'device.requestable.update',
  deviceSandboxUpdate: 'device.sandbox_update',
  workspaceCreate: 'workspace.create',
  workspaceUpdate: 'workspace.update',
  workspaceDelete: 'workspace.delete',
  workspaceOpen: 'workspace.open',
  workspaceProvision: 'workspace.provision',
  workspaceStart: 'workspace.start',
  workspaceStop: 'workspace.stop',
  workspaceRestart: 'workspace.restart',
  workspaceDeprovision: 'workspace.deprovision',
  conversationShare: 'conversation.share',
  conversationUnshare: 'conversation.unshare',
  conversationFork: 'conversation.fork',
  conversationExport: 'conversation.export',
  conversationMessageTruncate: 'conversation.message_truncate',
  conversationMessageBranch: 'conversation.message_branch',
  conversationBranchSelect: 'conversation.branch_select',
  conversationMessageHidden: 'conversation.message_hidden',
  conversationCreate: 'conversation.create',
  conversationUpdate: 'conversation.update',
  conversationPin: 'conversation.pin',
  conversationUnpin: 'conversation.unpin',
  conversationArchive: 'conversation.archive',
  conversationRestore: 'conversation.restore',
  conversationDelete: 'conversation.delete',
  projectCreate: 'project.create',
  projectUpdate: 'project.update',
  projectDelete: 'project.delete',
  projectShare: 'project.share',
  providerCredentialSet: 'provider.credential.set',
  providerCredentialDelete: 'provider.credential.delete',
  providerCredentialDeliver: 'provider.credential.deliver',
  providerCredentialUndeliver: 'provider.credential.undeliver',
  mcpServerSet: 'mcp.server.set',
  mcpServerDelete: 'mcp.server.delete',
  mcpServerDevicePermitsUpdate: 'mcp.server.device_permits.update',
  mcpServerBundleUpload: 'mcp.server.bundle.upload',
  mcpServerBundleDelete: 'mcp.server.bundle.delete',
  mcpServerDeliver: 'mcp.server.deliver',
  mcpServerUndeliver: 'mcp.server.undeliver',
  mcpDeviceSync: 'mcp.device.sync',
  mcpServerCheck: 'mcp.server.check',
  mcpUserCredentialSet: 'mcp.user_credential.set',
  mcpUserCredentialDelete: 'mcp.user_credential.delete',
  orgSkillSet: 'org.skill.set',
  orgSkillDelete: 'org.skill.delete',
  orgSkillImport: 'org.skill.import',
  orgSkillDeviceSync: 'org.skill.device_sync',
  orgPluginSet: 'org.plugin.set',
  orgPluginDelete: 'org.plugin.delete',
  orgGovernanceUpdate: 'org.governance.update',
  // Retention used to delete; since #74 it cold-archives. The old
  // action string stays in history, and new passes audit under their
  // own name so the log never claims a deletion that didn't happen.
  orgRetentionArchive: 'org.retention.archive',
  legalTermsAccept: 'legal.terms_accept',
  scimTokenCreate: 'scim.token.create',
  scimTokenRevoke: 'scim.token.revoke',
  scimUserProvision: 'scim.user.provision',
  scimUserUpdate: 'scim.user.update',
  scimUserDeprovision: 'scim.user.deprovision',
  scimGroupCreate: 'scim.group.create',
  scimGroupUpdate: 'scim.group.update',
  scimGroupDelete: 'scim.group.delete',
  totpEnable: 'auth.totp_enable',
  totpDisable: 'auth.totp_disable',
  totpDisableFailed: 'account.totp_disable_failed',
  localProviderSet: 'local.provider.set',
  localProviderDelete: 'local.provider.delete',
  localProviderDeliver: 'local.provider.deliver',
  localProviderUndeliver: 'local.provider.undeliver',
  localProviderScan: 'local.provider.scan',
  sharedModelSet: 'shared_model.set',
  sharedModelDelete: 'shared_model.delete',
  orgGroupCreate: 'org.group.create',
  orgGroupUpdate: 'org.group.update',
  orgGroupDelete: 'org.group.delete',
  activepiecesConfigSet: 'activepieces.config.set',
  activepiecesConnectionSet: 'activepieces.connection.set',
  activepiecesConnectionDelete: 'activepieces.connection.delete',
  activepiecesConnectionProbe: 'activepieces.connection.probe',
  oauthConnectorAppUpsert: 'oauth_connector.app.upsert',
  oauthConnectorDcrRegister: 'oauth_connector.dcr_register',
  oauthConnectorAppDelete: 'oauth_connector.app.delete',
  oauthConnectorConnect: 'oauth_connector.connect',
  oauthConnectorDisconnect: 'oauth_connector.disconnect',
  webSearchSettingsSet: 'web_search.settings.set',
  webSearchQuery: 'web_search.query',
  chatPrompt: 'chat.prompt',
  chatPromptQueued: 'chat.prompt_queued',
  chatPromptQueueCancel: 'chat.prompt_queue_cancel',
  chatPromptQueueEdit: 'chat.prompt_queue_edit',
  chatPromptQueueReorder: 'chat.prompt_queue_reorder',
  chatPromptQueueSteer: 'chat.prompt_queue_steer',
  chatPromptQueueHold: 'chat.prompt_queue_hold',
  toolAutoApproved: 'chat.tool_auto_approved',
  checkpointRewind: 'checkpoint.rewind',
  checkpointUndo: 'checkpoint.undo',
  savedPromptCreate: 'saved_prompt.create',
  savedPromptUpdate: 'saved_prompt.update',
  savedPromptDelete: 'saved_prompt.delete',
  memoryCreate: 'memory.create',
  memoryUpdate: 'memory.update',
  memoryDelete: 'memory.delete',
  memoryClear: 'memory.clear',
  memorySettingsUpdate: 'memory.settings_update',
  userInstructionsUpdate: 'user.instructions_update',
  artifactCreate: 'artifact.create',
  artifactUpdate: 'artifact.update',
  artifactDelete: 'artifact.delete',
  artifactPublish: 'artifact.publish',
  artifactUnpublish: 'artifact.unpublish',
  artifactSharedRead: 'artifact.shared_read',
  artifactCollabToggle: 'artifact.collab_toggle',
  artifactCollabAiEdit: 'artifact.collab_ai_edit',
  artifactCommentCreate: 'artifact.comment_create',
  artifactCommentUpdate: 'artifact.comment_update',
  artifactCommentDelete: 'artifact.comment_delete',
  artifactCommentAskAi: 'artifact.comment_ask_ai',
  artifactCommentApplyAi: 'artifact.comment_apply_ai',
  scheduledTaskCreate: 'scheduled_task.create',
  scheduledTaskUpdate: 'scheduled_task.update',
  scheduledTaskDelete: 'scheduled_task.delete',
  scheduledTaskFire: 'scheduled_task.fire',
  webhookCreate: 'scheduled_task.webhook_create',
  webhookDelete: 'scheduled_task.webhook_delete',
  webhookRefused: 'scheduled_task.webhook_refused',
  apiTokenCreate: 'api_token.create',
  apiTokenRevoke: 'api_token.revoke',
  apiTokenList: 'api_token.list_chats',
  apiTokenRead: 'api_token.read_chat',
  apiTokenChatStart: 'api_token.chat_start',
  apiTokenMessage: 'api_token.message',
  researchStart: 'research.start',
  researchCancel: 'research.cancel',
  researchDelete: 'research.delete',
  quotaSet: 'quota.set',
  quotaMemberSet: 'quota.member_set',
  connectorToolCall: 'connector.tool_call',
  connectorApprovalRequested: 'connector.approval_requested',
  connectorApprovalResolved: 'connector.approval_resolved',
  browserBridgeTokenCreate: 'browser_bridge.token.create',
  browserBridgeTokenRevoke: 'browser_bridge.token.revoke',
  browserBridgeToolCall: 'browser_bridge.tool_call',
  browserBridgeApprovalRequested: 'browser_bridge.approval_requested',
  browserBridgeApprovalResolved: 'browser_bridge.approval_resolved',
  auditExport: 'audit.export',
  settingsUpdate: 'settings.update',
  emailTest: 'settings.email_test',
  remoteAccessUpdate: 'remote_access.update',
  remoteAccessStart: 'remote_access.start',
  remoteAccessStop: 'remote_access.stop',
  systemImagePull: 'system.image_pull',
  systemUpdate: 'system.update',
  systemUpgradeCheck: 'system.upgrade_check',
  systemRestart: 'system.restart',
  backupDownload: 'backup.download',
  backupRestore: 'backup.restore',
  backupRestoreFailed: 'backup.restore_failed',
  backupReauthFailed: 'backup.reauth_failed',
} as const

/** One event to append to the audit log. */
export interface AuditEventInput {
  /** Org the event belongs to; required (the log is org-scoped). */
  orgId: string
  /** User who caused the event, when one is known (null for failed logins). */
  actorUserId?: string | null
  /** Dotted action name, e.g. `auth.login` (see AUDIT_ACTIONS). */
  action: string
  /** Kind of the target row, e.g. `user`, `device`, `conversation`. */
  targetType?: string | null
  /** Id of the target row. */
  targetId?: string | null
  /** Small JSON object with context; must be JSON-serialisable. */
  metadata?: Record<string, unknown> | null
  /** Client IP as resolved by Fastify (`request.ip`). */
  ip?: string | null
}

/** An audit row as exposed by `GET /api/audit` (camelCase, actor joined in). */
export interface AuditEvent {
  id: string
  orgId: string
  actorUserId: string | null
  actorEmail: string | null
  actorName: string | null
  action: string
  targetType: string | null
  targetId: string | null
  metadata: Record<string, unknown> | null
  ip: string | null
  createdAt: string
}

/** Raw `audit_events` row, optionally joined against `users` for the actor. */
export interface AuditRow {
  id: string
  org_id: string
  actor_user_id: string | null
  action: string
  target_type: string | null
  target_id: string | null
  metadata_json: string | null
  ip: string | null
  created_at: string
  actor_email?: string | null
  actor_name?: string | null
}

/** Longest stored IP string (IPv6 with a port fits comfortably). */
const MAX_IP_LENGTH = 100

/**
 * Append one audit event. Best-effort: never throws, so callers can record an
 * event without risking the request they are serving. A missing org id is a
 * programming error and is only logged.
 */
export function writeAudit(db: Db, event: AuditEventInput): Promise<boolean> {
  // Synchronous claim: order is call order, not config-load luck.
  return serializeAuditWrite(typeof event.orgId==='string'?event.orgId.trim():'', () => writeAuditInner(db, event))
}
async function writeAuditInner(db: Db, event: AuditEventInput): Promise<boolean> {
  try {
    const orgId = typeof event.orgId === 'string' ? event.orgId.trim() : ''
    const action = typeof event.action === 'string' ? event.action.trim() : ''
    if (!orgId || !action) {
      console.error('[audit] refusing to write an event without orgId/action')
      return false
    }
    const id = newId()
    const actorUserId = blankToNull(event.actorUserId)
    const targetType = blankToNull(event.targetType)
    const targetId = blankToNull(event.targetId)
    const metadataJson = serializeMetadata(event.metadata)
    const ip = normalizeIp(event.ip)
    const createdAt = nowIso()
    let queued = false
    await withTransactionOrJoin(db, async (tx) => {
    await tx.run(
      `INSERT INTO audit_events
         (id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, orgId, actorUserId, action, targetType, targetId, metadataJson, ip, createdAt],
    )
    await tx.run('SAVEPOINT siem_enqueue').catch(()=>0)
    queued = await deliverAuditToSiem(tx, {
      id,
      orgId,
      actorUserId,
      action,
      targetType,
      targetId,
      metadataJson,
      ip,
      createdAt,
    })
    if (!queued) await tx.run('ROLLBACK TO SAVEPOINT siem_enqueue').catch(()=>0)
    })
    // Drain only after commit, and only with root handle; a caller
    // transaction's row drains on next event/resume rather than via
    // a dead tx dispatcher.
    if (queued && isRootDb(db)) scheduleSiemAfterCommit(db, orgId)
    return true
  } catch (err) {
    // Best-effort by contract: the request must not fail because audit did.
    console.error('[audit] failed to write audit event:', err)
    return false
  }
}

/**
 * Append one audit event directly inside the caller's transaction, throwing on
 * any failure so the surrounding transaction rolls back (used for device grant
 * mutations where an unaudited write must never commit).
 */
export async function writeAuditOrThrow(tx: Db, event: AuditEventInput): Promise<void> {
  const orgId = typeof event.orgId === 'string' ? event.orgId.trim() : ''
  const action = typeof event.action === 'string' ? event.action.trim() : ''
  if (!orgId || !action) {
    throw new Error('audit event requires orgId and action')
  }
  const id = newId()
  const actorUserId = blankToNull(event.actorUserId)
  const targetType = blankToNull(event.targetType)
  const targetId = blankToNull(event.targetId)
  const metadataJson = serializeMetadata(event.metadata)
  const ip = normalizeIp(event.ip)
  const createdAt = nowIso()
  await tx.run(
    `INSERT INTO audit_events
       (id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, orgId, actorUserId, action, targetType, targetId, metadataJson, ip, createdAt],
  )
  await tx.run('SAVEPOINT siem_enqueue').catch(() => 0)
  const queued = await deliverAuditToSiem(tx, {
    id,
    orgId,
    actorUserId,
    action,
    targetType,
    targetId,
    metadataJson,
    ip,
    createdAt,
  })
  if (!queued) await tx.run('ROLLBACK TO SAVEPOINT siem_enqueue').catch(() => 0)
}

/** Map a raw audit row (with optional actor join) onto the API shape. */
export function rowToAuditEvent(row: AuditRow): AuditEvent {
  return {
    id: row.id,
    orgId: row.org_id,
    actorUserId: row.actor_user_id ?? null,
    actorEmail: row.actor_email ?? null,
    actorName: row.actor_name ?? null,
    action: row.action,
    targetType: row.target_type ?? null,
    targetId: row.target_id ?? null,
    metadata: parseMetadata(row.metadata_json),
    ip: row.ip ?? null,
    createdAt: row.created_at,
  }
}

/** Client IP for audit rows; null when Fastify could not resolve one. */
export function clientIp(request: FastifyRequest): string | null {
  const ip = typeof request.ip === 'string' ? request.ip.trim() : ''
  return ip.length > 0 ? ip.slice(0, MAX_IP_LENGTH) : null
}

function blankToNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** JSON-encode metadata; unserialisable values are dropped, not thrown. */
function serializeMetadata(metadata: Record<string, unknown> | null | undefined): string | null {
  if (metadata === null || metadata === undefined) return null
  try {
    const json = JSON.stringify(metadata)
    return json && json !== 'null' ? json : null
  } catch (err) {
    console.error('[audit] dropping unserialisable metadata:', err)
    return null
  }
}

function parseMetadata(json: string | null): Record<string, unknown> | null {
  if (!json) return null
  try {
    const parsed: unknown = JSON.parse(json)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

function normalizeIp(ip: string | null | undefined): string | null {
  if (typeof ip !== 'string') return null
  const trimmed = ip.trim()
  return trimmed.length > 0 ? trimmed.slice(0, MAX_IP_LENGTH) : null
}

/* ------------------------------------------------------------------------- */
/* Retention                                                                 */
/* ------------------------------------------------------------------------- */

/** Environment variable controlling audit retention, in whole days. */
export const AUDIT_RETENTION_DAYS_ENV = 'AUDIT_RETENTION_DAYS'

/** Default retention: `0` = keep rows forever (retention disabled). */
export const DEFAULT_AUDIT_RETENTION_DAYS = 0

/** Milliseconds in one day, for cutoff arithmetic. */
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Resolve the retention window from `AUDIT_RETENTION_DAYS`.
 *
 * A missing, empty, non-numeric or negative value disables retention (returns
 * `0`), so a typo can never start deleting the whole log. `0` disables pruning.
 */
export function resolveAuditRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[AUDIT_RETENTION_DAYS_ENV]?.trim()
  if (!raw) return DEFAULT_AUDIT_RETENTION_DAYS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_AUDIT_RETENTION_DAYS
  return parsed
}

/**
 * Delete audit rows older than `retentionDays` days.
 *
 * `retentionDays <= 0` is a no-op (retention disabled — the default). The
 * cutoff is `now - retentionDays * 24h` compared against the ISO-8601
 * `created_at` text column, which sorts chronologically. The delete is
 * **best-effort** like `writeAudit`: a database failure is logged and reported
 * as `0` so a retention pass can never take the server down at startup.
 *
 * Returns the number of deleted rows.
 */
export async function pruneAudit(
  db: Db,
  retentionDays: number = resolveAuditRetentionDays(),
): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0
  const days = Math.floor(retentionDays)
  if (days <= 0) return 0
  const cutoff = new Date(Date.now() - days * DAY_MS).toISOString()
  try {
    return await db.run('DELETE FROM audit_events WHERE created_at < $1', [cutoff])
  } catch (err) {
    console.error('[audit] failed to prune audit events:', err)
    return 0
  }
}

/* ------------------------------------------------------------------------- */
/* Scheduled retention                                                       */
/* ------------------------------------------------------------------------- */

/** Environment variable controlling the scheduled prune interval, in ms. */
export const AUDIT_RETENTION_INTERVAL_MS_ENV = 'AUDIT_RETENTION_INTERVAL_MS'

/** Default scheduled prune interval: once a day. */
export const DEFAULT_AUDIT_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000

/** Options for {@link startAuditRetentionScheduler}. */
export interface AuditRetentionSchedulerOptions {
  /**
   * Prune interval in milliseconds (default: 24 h, or
   * `AUDIT_RETENTION_INTERVAL_MS`). `<= 0` disables the scheduler (the stop
   * function is still returned, and is a no-op).
   */
  intervalMs?: number
  /**
   * How the retention window is resolved for each run (default:
   * `resolveEffectiveAuditRetentionDays` from settings.ts, so a Settings →
   * Instance change applies without a restart). Injected in tests so the
   * scheduler does not need the settings module.
   */
  resolveRetentionDays?: () => Promise<number>
  /**
   * Called after every run that had retention enabled, with the pruned count
   * and the window applied. Default: an `[audit]` console line.
   */
  onPrune?: (deleted: number, retentionDays: number) => void
  /** Environment read for `AUDIT_RETENTION_INTERVAL_MS` (default: `process.env`). */
  env?: NodeJS.ProcessEnv
}

/**
 * Start the scheduled audit-retention prune (see docs/admin-settings.md).
 *
 * The boot-time prune in `src/index.ts` still runs once at startup; this
 * timer enforces retention continuously while the server runs, resolving the
 * effective window fresh on every tick so a saved Settings → Instance change
 * applies without a restart. A run never overlaps itself: while a prune is in
 * flight the next tick is skipped (the timer keeps firing, so a slow prune
 * delays rather than piles up runs). `pruneAudit` is best-effort, so a failed
 * run is logged and the schedule continues.
 *
 * The interval is `unref`d, so the timer alone never keeps the process alive.
 * Returns a stop function (idempotent) for graceful shutdown. Start this only
 * from the production entry point (`src/index.ts`): test apps built with
 * `buildApp` must not start a timer per app instance.
 */
export function startAuditRetentionScheduler(
  db: Db,
  options: AuditRetentionSchedulerOptions = {},
): () => void {
  const intervalMs = resolveRetentionIntervalMs(options)
  if (intervalMs <= 0) return () => undefined

  const resolveRetentionDays =
    options.resolveRetentionDays ?? (() => import('./settings.js').then((m) => m.resolveEffectiveAuditRetentionDays(db)))
  const onPrune =
    options.onPrune ??
    ((deleted: number, retentionDays: number) => {
      console.info(
        `[audit] scheduled retention pruned ${deleted} audit event(s) older than ${retentionDays} day(s)`,
      )
    })

  let running = false
  let stopped = false
  const timer = setInterval(() => {
    if (stopped || running) return
    running = true
    void (async () => {
      try {
        const retentionDays = await resolveRetentionDays()
        if (Number.isFinite(retentionDays) && retentionDays > 0) {
          const deleted = await pruneAudit(db, retentionDays)
          onPrune(deleted, Math.floor(retentionDays))
        }
      } catch (err) {
        console.error('[audit] scheduled retention pass failed:', err)
      } finally {
        running = false
      }
    })()
  }, intervalMs)
  // A bare timer must not keep `tsx`/tests alive after the server closes.
  if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
    ;(timer as unknown as { unref: () => void }).unref()
  }

  return () => {
    stopped = true
    clearInterval(timer)
  }
}

/** Resolve the scheduler interval: explicit option, then env, then 24 h. */
export function resolveRetentionIntervalMs(
  options: Pick<AuditRetentionSchedulerOptions, 'intervalMs' | 'env'> = {},
): number {
  if (typeof options.intervalMs === 'number' && Number.isFinite(options.intervalMs)) {
    return Math.floor(options.intervalMs)
  }
  const raw = (options.env ?? process.env)[AUDIT_RETENTION_INTERVAL_MS_ENV]?.trim()
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return parsed
  }
  return DEFAULT_AUDIT_RETENTION_INTERVAL_MS
}
