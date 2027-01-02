/**
 * Declared helpers and fingerprinted exceptions for the SQL guard.
 *
 * An exception here is a claim a reviewer can check, not a mute button. Each
 * one names the file, the function, the table and a hash of the normalized
 * SQL (preserving string literals so changing a literal like `'project'` or
 * `'running'` invalidates the fingerprint). Where safety lives in a
 * comparison after the load, `mustContain` names that comparison and is
 * checked strictly inside the scoped function — never against the whole file.
 *
 * Post-check helpers (`findConversationRow`, `requireConversationRow`,
 * `getRichArtifactRow`, `requireRichArtifactRow`, `loadOrgDevice`,
 * `loadWorkspaceRow`) have every non-gated call site checked via
 * `POST_CHECK_CALLERS` with per-caller `mustContain` assertions.
 *
 * The categories are the honest shapes unscoped reads and writes take in this
 * codebase: maintenance sweeps, admin aggregates/summaries, pre-auth lookups,
 * existence-or-lock checks, closed-list dynamic queries, org-wide-by-design
 * queries, derived-row reloads, and post-check loaders/mutators.
 */
import type { AuthorizedParentHelper, PostCheckCaller, PostCheckHelper } from './sql.js'

export type SqlExceptionCategory =
  | 'post-check'
  | 'maintenance'
  | 'admin-aggregate'
  | 'admin-summary'
  | 'existence-or-lock'
  | 'closed-list-dynamic'
  | 'org-wide-by-design'
  | 'pre-auth-lookup'
  | 'derived-row'

export interface SqlException {
  file: string
  functionName: string
  table: string
  fingerprint: string
  category: SqlExceptionCategory
  reason: string
  /** Source text that must exist inside the scoped enclosing function. */
  mustContain?: string
}

/**
 * Helpers handed a parent id. They can't prove ownership themselves, so
 * the guard checks their call sites instead: a gated row, another declared
 * helper passing its own parent through, or a named caller below.
 */
export const AUTHORIZED_PARENT_HELPERS: readonly AuthorizedParentHelper[] = [
  { file: 'routes/conversations.ts', name: 'listMessageRows', parameter: 'conversationId', parentTable: 'conversations', note: 'Messages for a conversation the caller already reached.' },
  { file: 'routes/conversations.ts', name: 'listConversationShareUserIds', parameter: 'conversationId', parentTable: 'conversations', note: 'Share list for the creator\'s own conversation.' },
  { file: 'routes/conversations.ts', name: 'planMessageTruncation', parameter: 'conversationId', parentTable: 'conversations', note: 'Truncation plan inside a creator-only write.' },
  { file: 'routes/conversations.ts', name: 'applyMessageTruncation', parameter: 'conversationId', parentTable: 'conversations', note: 'The same creator-only write, in its transaction.' },
  { file: 'routes/conversations.ts', name: 'materializeLegacyChainIfNeeded', parameter: 'conversationId', parentTable: 'conversations', note: 'Materializes parent_message_id links for a conversation already approved by a creator/run gate.' },
  { file: 'offline-queue.ts', name: 'listQueuedPrompts', parameter: 'conversationId', parentTable: 'conversations', note: 'Queued prompts in a visible conversation.' },
  { file: 'offline-queue.ts', name: 'findQueuedPrompt', parameter: 'conversationId', parentTable: 'conversations', note: 'One queued prompt; the cancel route checks the entry itself.' },
  { file: 'checkpoints.ts', name: 'listConversationCheckpoints', parameter: 'conversationId', parentTable: 'conversations', note: 'Checkpoints and their files for a visible conversation.' },
  { file: 'rich-artifacts.ts', name: 'getRichArtifactDetail', parameter: 'artifactId', parentTable: 'rich_artifacts', note: 'Versions for an artifact a gate already approved, or one just created.' },
  { file: 'routes/attachments.ts', name: 'loadAttachmentRow', parameter: 'conversationId', parentTable: 'conversations', note: 'One attachment inside a visible conversation.' },
  { file: 'routes/projects.ts', name: 'loadProjectAttachmentRows', parameter: 'projectId', parentTable: 'projects', note: 'Project files for a project in the caller\'s org.' },
  { file: 'routes/projects.ts', name: 'loadProjectImageAttachmentRows', parameter: 'projectId', parentTable: 'projects', note: 'Image-only project files for a project in the caller\'s org.' },
  { file: 'routes/projects.ts', name: 'loadProjectAttachmentMetadataRows', parameter: 'projectId', parentTable: 'projects', note: 'Project file metadata, same boundary.' },
  { file: 'routes/projects.ts', name: 'loadProjectAttachmentRow', parameter: 'projectId', parentTable: 'projects', note: 'One project file, same boundary.' },
  { file: 'project-rag.ts', name: 'indexProjectAttachment', parameter: 'input', parentTable: 'projects', note: 'Chunk indexing for an attachment inside an org project.' },
  { file: 'project-rag.ts', name: 'deleteProjectAttachmentChunks', parameter: 'projectId', parentTable: 'projects', note: 'Delete indexed RAG chunks for one attachment in an org project.' },
  { file: 'project-rag.ts', name: 'deleteProjectChunks', parameter: 'projectId', parentTable: 'projects', note: 'Delete indexed RAG chunks when deleting an org project.' },
  { file: 'project-rag.ts', name: 'ensureProjectAttachmentsIndexed', parameter: 'projectId', parentTable: 'projects', note: 'Lazy-index legacy project attachments for an org project.' },
  { file: 'project-rag.ts', name: 'retrieveProjectRagContext', parameter: 'input', parentTable: 'projects', note: 'Hybrid RAG search over indexed chunks for an org project.' },
  { file: 'routes/prompts.ts', name: 'requireProjectPromptRow', parameter: 'projectId', parentTable: 'projects', note: 'A prompt shared through an org project.' },
  { file: 'routes/prompts.ts', name: 'assertProjectPromptNameFree', parameter: 'projectId', parentTable: 'projects', note: 'Name collision inside that project.' },
  { file: 'local-providers.ts', name: 'loadDeviceLocalProviders', parameter: 'deviceId', parentTable: 'devices', note: 'Endpoints on a device the gate approved.' },
  { file: 'routes/local-providers.ts', name: 'loadRow', parameter: 'deviceId', parentTable: 'devices', note: 'One endpoint on that device.' },
  { file: 'routes/mcp.ts', name: 'deviceMcpStatuses', parameter: 'deviceId', parentTable: 'devices', note: 'Delivery state for that device.' },
  { file: 'routes/providers.ts', name: 'deviceCredentialStatuses', parameter: 'deviceId', parentTable: 'devices', note: 'Credential delivery state for that device.' },
  { file: 'conversation-cold-archive.ts', name: 'thawConversation', parameter: 'conversationId', parentTable: 'conversations', note: 'Thawing a conversation a gate, a work hold or the reconciler named.' },
  { file: 'checkpoints.ts', name: 'performRewindInner', parameter: 'input', parentTable: 'conversations', note: 'Rewind inside the work hold, for the creator\'s conversation.' },
  { file: 'checkpoints.ts', name: 'performRewind', parameter: 'input', parentTable: 'conversations', note: 'The creator-only rewind entry point.' },
  { file: 'conversation-cold-archive.ts', name: 'acquireConversationWorkHold', parameter: 'conversationId', parentTable: 'conversations', note: 'Holding a conversation its caller already reached.' },
  { file: 'conversation-cold-archive.ts', name: 'withConversationWorkHold', parameter: 'conversationId', parentTable: 'conversations', note: 'The same hold, scoped to a callback.' },
  { file: 'local-providers.ts', name: 'loadLocalProviderConfigContent', parameter: 'deviceId', parentTable: 'devices', note: 'Local endpoints for a run on the owner\'s device.' },
  { file: 'routes/attachments.ts', name: 'loadPromptAttachments', parameter: 'conversationId', parentTable: 'conversations', note: 'Attachments a prompt named, inside its conversation.' },
  { file: 'routes/conversations.ts', name: 'thawLoadedConversation', parameter: 'row', parentTable: 'conversations', note: 'A row a visibility or creator check already approved.' },
  { file: 'rich-artifacts.ts', name: 'appendRichArtifactVersion', parameter: 'artifactId', parentTable: 'rich_artifacts', note: 'Appending to an artifact the owned-artifact gate approved.' },
  { file: 'routes/providers.ts', name: 'withLocalProviders', parameter: 'deviceId', parentTable: 'devices', note: 'Discovery decoration for a gated device.' },
  { file: 'routes/providers.ts', name: 'withCredentialStatuses', parameter: 'body', parentTable: 'devices', note: 'The same discovery body, carrying that device id.' },
]

/** Callers that can't show a gate, each with the reason it doesn't need one. */
export const DECLARED_HELPER_CALLERS: ReadonlyMap<string, string> = new Map([
  [
    'research.ts:reconcileResearchRuns',
    'The restart reconciler thawing a conversation its own research row points at; maintenance, returning nothing to a caller.',
  ],
  [
    'routes/conversations.ts:findVisibleConversationRow',
    'This is the visibility gate itself: the row came from the creator-or-sharee query directly above the call.',
  ],
  [
    'routes/conversations.ts:requireCreatorConversationRow',
    'Permission first, thaw second — the creator comparison sits immediately above the call.',
  ],
  [
    'routes/offline-queue.ts:DELETE /api/conversations/:id/queued-prompts/:queueId',
    'Cancelling a stuck prompt deliberately loads the conversation by org, because an admin may cancel an entry in a conversation they cannot read; the entry itself is checked next.',
  ],
])

/**
 * Post-check helpers (and their wrappers) that load a row by org+id and rely
 * on callers to enforce ownership/visibility before returning anything.
 * Every non-gated call site is verified by `checkPostCheckCallSites`.
 */
export const POST_CHECK_HELPERS: readonly PostCheckHelper[] = [
  { file: 'routes/conversations.ts', name: 'findConversationRow', table: 'conversations', idParameter: 'conversationId', note: 'Org-scoped conversation load; callers must enforce creator/visibility.' },
  { file: 'routes/conversations.ts', name: 'requireConversationRow', table: 'conversations', idParameter: 'conversationId', note: 'NotFoundError wrapper around findConversationRow.' },
  { file: 'rich-artifacts.ts', name: 'getRichArtifactRow', table: 'rich_artifacts', idParameter: 'artifactId', note: 'Org-scoped artifact load; callers must enforce isArtifactVisible or creator.' },
  { file: 'routes/artifacts.ts', name: 'requireRichArtifactRow', table: 'rich_artifacts', idParameter: 'id', note: 'NotFoundError wrapper around getRichArtifactRow.' },
  { file: 'routes/devices.ts', name: 'loadOrgDevice', table: 'devices', idParameter: 'deviceId', note: 'Org-scoped device load for management paths (edit/delete/disconnect).' },
  { file: 'routes/provision.ts', name: 'loadWorkspaceRow', table: 'workspaces', idParameter: 'workspaceId', note: 'Org-scoped workspace load for lifecycle/deprovision routes.' },
]

/**
 * Non-gated call sites of `POST_CHECK_HELPERS`, each proving its post-check
 * inside the calling function's own source.
 */
export const POST_CHECK_CALLERS: readonly PostCheckCaller[] = [
  // routes/conversations.ts
  { file: 'routes/conversations.ts', functionName: 'requireCreatorConversationRow', helper: 'findConversationRow', reason: 'Creator-only gate: refuses unless row.user_id matches the authenticated user.', mustContain: 'row.user_id === userId' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', helper: 'requireConversationRow', reason: 'Deletion checks creator-or-admin immediately after loading the row.', mustContain: 'row.user_id === session.user.id' },

  // routes/research.ts
  { file: 'routes/research.ts', functionName: 'POST /api/research', helper: 'findConversationRow', reason: 'Re-reads the conversation this route just created for the caller via createConversation.', mustContain: 'createConversation' },

  // routes/offline-queue.ts & offline-queue.ts
  { file: 'routes/offline-queue.ts', functionName: 'DELETE /api/conversations/:id/queued-prompts/:queueId', helper: 'requireConversationRow', reason: 'Admin-or-owner queue cancellation loads the conversation by org and checks ownership on the queued entry next.', mustContain: 'findQueuedPrompt' },
  { file: 'offline-queue.ts', functionName: 'recordExpiryVisibility', helper: 'findConversationRow', reason: 'Background queue expiry records a system visibility note on the expired prompt\'s own conversation.', mustContain: 'row.conversation_id' },
  { file: 'offline-queue.ts', functionName: 'drainQueuedPrompts', helper: 'findConversationRow', reason: 'Background queue drain loads the queued prompt\'s conversation and re-checks membership and device ownership before running.', mustContain: 'checkHealth' },

  // scheduled-tasks.ts & routes/scheduled-tasks.ts
  { file: 'scheduled-tasks.ts', functionName: 'fireScheduledTask', helper: 'findConversationRow', reason: 'Scheduled fire loads the task owner\'s bound or newly created conversation and verifies user_id.', mustContain: 'task.user_id' },
  { file: 'routes/scheduled-tasks.ts', functionName: 'parseTaskInput', helper: 'findConversationRow', reason: 'Verifies the caller owns the bound conversation before attaching a scheduled task.', mustContain: 'conversation.user_id !== userId' },

  // routes/artifacts.ts
  { file: 'routes/artifacts.ts', functionName: 'requireVisibleArtifactRow', helper: 'requireRichArtifactRow', reason: 'Visibility gate: refuses unless isArtifactVisible approves the row for the session.', mustContain: 'isArtifactVisible' },
  { file: 'routes/artifacts.ts', functionName: 'requireOwnedArtifactRow', helper: 'requireRichArtifactRow', reason: 'Creator-only gate: requires row.created_by === session.user.id before allowing edits.', mustContain: 'row.created_by === session.user.id' },

  // routes/devices.ts
  { file: 'routes/devices.ts', functionName: 'PATCH /api/devices/:id', helper: 'loadOrgDevice', reason: 'Device edit is owner-only; non-owners (including admins) get 404.', mustContain: 'row.owner_user_id !== session.user.id' },
  { file: 'routes/devices.ts', functionName: 'DELETE /api/devices/:id', helper: 'loadOrgDevice', reason: 'Device delete is owner-only; non-owners (including admins) get 404.', mustContain: 'row.owner_user_id !== session.user.id' },
  { file: 'routes/devices.ts', functionName: 'POST /api/devices/:id/disconnect', helper: 'loadOrgDevice', reason: 'Disconnect is allowed only for the device owner or an org admin/owner.', mustContain: 'row.owner_user_id === session.user.id' },

  // routes/provision.ts
  { file: 'routes/provision.ts', functionName: 'POST /api/workspaces/:id/${action}', helper: 'loadWorkspaceRow', reason: 'Lifecycle action checks canManageLifecycle(session.role, row, session.user.id) before acting.', mustContain: 'canManageLifecycle' },
  { file: 'routes/provision.ts', functionName: 'POST /api/workspaces/:id/deprovision', helper: 'loadWorkspaceRow', reason: 'Deprovision requires an org owner or admin before loading the workspace row.', mustContain: 'workspaces can only be deprovisioned by owners and admins' },
]

export const SQL_EXCEPTIONS: readonly SqlException[] = [
  // outside automation (docs/automation.md)
  { file: 'auth.ts', functionName: 'revokeUserApiTokens', table: 'api_tokens', fingerprint: 'af0c799a53', category: 'maintenance', reason: 'Ends every token of an account on a credential change; callers pass the account being changed.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'api_tokens', fingerprint: '2e6e1eff47', category: 'maintenance', reason: 'Offboarding one member of one org, inside the removal transaction.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'scheduled_tasks', fingerprint: '202803ab47', category: 'maintenance', reason: 'Offboarding one member of one org, inside the removal transaction.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'task_webhooks', fingerprint: '202803ab47', category: 'maintenance', reason: 'Offboarding one member of one org, inside the removal transaction.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'plan_usage_snapshots', fingerprint: '1c2d7e294e', category: 'maintenance', reason: 'Offboarding deletes persisted plan usage snapshots for the removed member in this org, inside the removal transaction.' },
  { file: 'history-handover.ts', functionName: 'clearHandoffWatermarks', table: 'conversation_handoff_watermarks', fingerprint: '85dfa9d48d', category: 'maintenance', reason: 'Clears per-harness handoff watermarks scoped by conversation_id and org_id on conversation deletion or rewind.', mustContain: 'AND org_id =' },
  { file: 'routes/outside-access.ts', functionName: 'callTool', table: 'devices', fingerprint: '4e08d97f63', category: 'post-check', reason: 'Lists the org\'s device ids, then keeps only those loadDeviceForUse passes for the token owner.' },
  { file: 'routes/task-webhooks.ts', functionName: 'authenticateDelivery', table: 'task_webhooks', fingerprint: '9bfaa8adb9', category: 'post-check', reason: 'The webhook gate: returns the row only when the caller proves that task\'s sealed secret.' },
  { file: 'routes/task-webhooks.ts', functionName: 'authenticateDelivery', table: 'scheduled_tasks', fingerprint: '9bfaa8adb9', category: 'post-check', reason: 'The webhook gate: returns the row only when the caller proves that task\'s sealed secret.' },
  // account-recovery.ts
  { file: 'account-recovery.ts', functionName: 'hasPendingRecovery', table: 'account_recoveries', fingerprint: '44b8317da9', category: 'pre-auth-lookup', reason: 'Pre-auth sign-in and session creation check whether a user has an active admin recovery hold; returns a boolean only.' },
  { file: 'account-recovery.ts', functionName: 'createSessionIfNoPendingRecovery', table: 'users', fingerprint: '31abf777a4', category: 'pre-auth-lookup', reason: 'Pre-auth session creation locks the user row under FOR UPDATE to guard against concurrent recovery holds.' },
  { file: 'account-recovery.ts', functionName: 'insertRecovery', table: 'account_recoveries', fingerprint: 'a75cd187da', category: 'maintenance', reason: 'Admin-initiated account recovery captures any superseded recovery hold row before replacing it so rollback can restore it.' },
  { file: 'account-recovery.ts', functionName: 'insertRecovery', table: 'account_recoveries', fingerprint: '56a1c8f37a', category: 'maintenance', reason: 'Admin-initiated account recovery replaces any previous recovery hold for the target user inside a transaction.' },
  { file: 'account-recovery.ts', functionName: 'insertRecovery', table: 'users', fingerprint: '7676c5b9b2', category: 'maintenance', reason: 'Admin-initiated account recovery clears the target user\'s password hash so the recovery flow controls re-entry.' },
  { file: 'account-recovery.ts', functionName: 'rollbackUndeliveredRecovery', table: 'users', fingerprint: '31abf777a4', category: 'maintenance', reason: 'Locks the target user row under FOR UPDATE while rolling back an undelivered recovery hold.' },
  { file: 'account-recovery.ts', functionName: 'rollbackUndeliveredRecovery', table: 'account_recoveries', fingerprint: '4569261e1b', category: 'maintenance', reason: 'Rolls back the recovery row just created if the recovery email could not be delivered (scoped by id and user_id).' },
  { file: 'account-recovery.ts', functionName: 'rollbackUndeliveredRecovery', table: 'users', fingerprint: 'a97505df82', category: 'maintenance', reason: 'Restores the target user\'s password hash if the recovery email could not be delivered.' },

  // interrupted-runs.ts
  { file: 'interrupted-runs.ts', functionName: 'saveOpenRun', table: 'open_runs', fingerprint: 'bc8c56cad1', category: 'maintenance', reason: 'The run writes its own row; the values come from the live run state, never from a request.' },
  { file: 'interrupted-runs.ts', functionName: 'deleteOpenRun', table: 'open_runs', fingerprint: '9224769d19', category: 'maintenance', reason: 'The run removes its own row, or recovery removes the row it claimed; ids come from that row or the live run.' },
  { file: 'interrupted-runs.ts', functionName: 'recoverInterruptedRuns', table: 'open_runs', fingerprint: 'cac8ac6842', category: 'maintenance', reason: 'Hub-wide sweep for replies whose writer died; each is written back only into its own user\'s conversation.' },
  { file: 'interrupted-runs.ts', functionName: 'recoverInterruptedRuns', table: 'open_runs', fingerprint: '4ebe1784d9', category: 'maintenance', reason: 'Claims one row the sweep just read, so two processes cannot both settle it.' },

  // app.ts
  { file: 'app.ts', functionName: 'GET /api/usage', table: 'usage_events', fingerprint: 'a31a10fd04', category: 'org-wide-by-design', reason: 'Org usage totals are deliberately visible to members so a quota makes sense; narrowing to a conversation first requires that conversation to be visible to the caller.', mustContain: 'requireVisibleConversationRow' },

  // audit.ts
  { file: 'audit.ts', functionName: 'pruneAudit', table: 'audit_events', fingerprint: 'f177f89fda', category: 'maintenance', reason: 'Instance-wide retention sweep deleting audit events older than the configured retention cutoff.' },

  // auth.ts
  { file: 'auth.ts', functionName: 'provisionSsoUser', table: 'orgs', fingerprint: '9d5a014293', category: 'pre-auth-lookup', reason: 'SSO provisioning has no session yet: the issuer just proved an identity, and the slug names which org it may join.' },
  { file: 'auth.ts', functionName: 'provisionSsoUser', table: 'orgs', fingerprint: 'c93aadef43', category: 'pre-auth-lookup', reason: 'SSO provisioning has no session yet: the issuer just proved an identity, and the slug names which org it may join.' },
  { file: 'auth.ts', functionName: 'findUserByEmail', table: 'users', fingerprint: '060f7013e5', category: 'pre-auth-lookup', reason: 'Sign-in starts from an email address. The password check, not this lookup, is what earns a session.' },
  { file: 'auth.ts', functionName: 'uniqueOrgSlug', table: 'orgs', fingerprint: '2630dbd092', category: 'existence-or-lock', reason: 'Slug uniqueness is instance-wide by definition, and only existence comes back.' },
  { file: 'auth.ts', functionName: 'totpEpochCurrent', table: 'user_totp', fingerprint: 'db98f5da7e', category: 'pre-auth-lookup', reason: 'Pre-auth TOTP challenge verifies the user\'s TOTP epoch before issuing a session.' },
  { file: 'auth.ts', functionName: 'ssoRequiredForUser', table: 'memberships', fingerprint: '45e23639de', category: 'pre-auth-lookup', reason: 'Pre-auth password login checks whether any org the user belongs to enforces SSO-only sign-in.' },
  { file: 'auth.ts', functionName: 'ssoRequiredForUser', table: 'org_governance_policies', fingerprint: '45e23639de', category: 'pre-auth-lookup', reason: 'Pre-auth password login checks whether any org the user belongs to enforces SSO-only sign-in.' },
  { file: 'auth.ts', functionName: 'createSessionIfPasswordCurrent', table: 'users', fingerprint: '55c7172111', category: 'pre-auth-lookup', reason: 'Pre-auth password login re-verifies the user\'s password hash under FOR UPDATE before creating a session.' },
  { file: 'auth.ts', functionName: 'createSessionIfPasswordCurrent', table: 'account_recoveries', fingerprint: '44b8317da9', category: 'pre-auth-lookup', reason: 'Pre-auth password login refuses session creation if a pending recovery hold exists.' },
  { file: 'auth.ts', functionName: 'primarySessionUser', table: 'instance_admins', fingerprint: '24b537f61b', category: 'pre-auth-lookup', reason: 'Session hydration loads the authenticated user\'s primary org, admin flags, synced appearance, and workspace-existence indicator after credential or token verification.' },
  { file: 'auth.ts', functionName: 'primarySessionUser', table: 'workspaces', fingerprint: '24b537f61b', category: 'pre-auth-lookup', reason: 'Session hydration checks EXISTS(workspaces) for the user\'s primary org (boolean only) to decide whether to show the legacy Workspaces nav entry.' },
  { file: 'auth.ts', functionName: 'primarySessionUser', table: 'users', fingerprint: '24b537f61b', category: 'pre-auth-lookup', reason: 'Session hydration loads the authenticated user\'s primary org, admin flags, synced appearance, and workspace-existence indicator after credential or token verification.' },
  { file: 'auth.ts', functionName: 'primarySessionUser', table: 'memberships', fingerprint: '24b537f61b', category: 'pre-auth-lookup', reason: 'Session hydration loads the authenticated user\'s primary org, admin flags, synced appearance, and workspace-existence indicator after credential or token verification.' },
  { file: 'auth.ts', functionName: 'primarySessionUser', table: 'orgs', fingerprint: '24b537f61b', category: 'pre-auth-lookup', reason: 'Session hydration loads the authenticated user\'s primary org, admin flags, synced appearance, and workspace-existence indicator after credential or token verification.' },
  { file: 'auth.ts', functionName: 'primaryOrgIdForUser', table: 'memberships', fingerprint: '6e4dd71e57', category: 'pre-auth-lookup', reason: 'Pre-auth sign-in resolves the user\'s primary org id for audit logging.' },
  { file: 'auth.ts', functionName: 'destroyUserSessions', table: 'sessions', fingerprint: '67d810bec5', category: 'maintenance', reason: 'Revokes all sessions for the target user on password change, recovery, SCIM email change, or offboarding.' },
  { file: 'auth.ts', functionName: 'setUserPassword', table: 'users', fingerprint: '7676c5b9b2', category: 'maintenance', reason: 'Updates the password hash for the authenticated or recovering user identified by the caller.' },

  // backup.ts
  { file: 'backup.ts', functionName: 'exportBackup', table: 'pairing_codes', fingerprint: '128e0c7e10', category: 'closed-list-dynamic', reason: 'Backup walks the tables describeSchema reports, minus the transient list, behind instance-admin fresh re-authentication. Pairing codes travel only when claimed.' },
  { file: 'backup.ts', functionName: 'exportBackup', table: '__closed_list__', fingerprint: '128e0c7e10', category: 'closed-list-dynamic', reason: 'Backup walks the tables describeSchema reports, minus the transient list, behind instance-admin fresh re-authentication. Pairing codes travel only when claimed.' },
  { file: 'backup.ts', functionName: 'restoreBackup', table: '__closed_list__', fingerprint: '8c898d1b9e', category: 'closed-list-dynamic', reason: 'Backup restore clears tables from describeSchema behind instance-admin fresh re-authentication before re-importing.' },
  { file: 'backup.ts', functionName: 'restoreBackup', table: 'device_grants', fingerprint: '1059b0d2e9', category: 'maintenance', reason: 'Backup restore ends all active device grants behind instance-admin fresh re-authentication so restoring an older backup cannot resurrect revoked grants.' },

  // checkpoints.ts
  { file: 'checkpoints.ts', functionName: 'saveCheckpointEntries', table: 'checkpoint_files', fingerprint: '7af1c66501', category: 'maintenance', reason: 'Removes stale checkpoint file rows for a checkpoint just created or updated during a turn.' },
  { file: 'checkpoints.ts', functionName: 'saveCheckpointEntries', table: 'checkpoints', fingerprint: '00434a957f', category: 'maintenance', reason: 'Updates metadata for a checkpoint owned by the run\'s conversation inside the turn checkpoint transaction.' },

  // conversation-cold-archive.ts
  { file: 'conversation-cold-archive.ts', functionName: 'coldArchiveConversation', table: '__closed_list__', fingerprint: '14a2b3bd74', category: 'maintenance', reason: 'Retention archival runs for the org, not for a caller, and returns counts rather than conversation content.' },
  { file: 'conversation-cold-archive.ts', functionName: 'coldArchiveConversation', table: '__closed_list__', fingerprint: 'acdc033a28', category: 'maintenance', reason: 'Retention archival deletes archived hot rows for the conversation inside the cold-archive transaction.' },

  // db.ts
  { file: 'db.ts', functionName: 'applyMigration', table: 'projects', fingerprint: '75a64d298b', category: 'maintenance', reason: 'The v63 upgrade shares every existing project with its own workspace; nothing reaches a caller.' },
  { file: 'db.ts', functionName: 'reconcileCaseDuplicateScimGroups', table: 'scim_groups', fingerprint: '7460b40ec6', category: 'maintenance', reason: 'A startup migration merging colliding SCIM groups across the instance; nothing reaches a caller.' },
  { file: 'db.ts', functionName: 'reconcileCaseDuplicateScimGroups', table: 'scim_group_members', fingerprint: '940cfe5fc4', category: 'maintenance', reason: 'A startup migration merging colliding SCIM groups across the instance; nothing reaches a caller.' },
  { file: 'db.ts', functionName: 'reconcileCaseDuplicateScimGroups', table: 'scim_group_members', fingerprint: 'fbc03e9821', category: 'maintenance', reason: 'A startup migration deleting duplicate SCIM group member rows while merging colliding groups.' },
  { file: 'db.ts', functionName: 'reconcileCaseDuplicateScimGroups', table: 'scim_groups', fingerprint: 'e3122e1c57', category: 'maintenance', reason: 'A startup migration deleting losing duplicate SCIM group rows during merge.' },
  { file: 'db.ts', functionName: 'reconcileCaseDuplicateScimGroups', table: 'scim_groups', fingerprint: '9fc17355df', category: 'maintenance', reason: 'A startup migration updating surviving SCIM group metadata during merge.' },
  { file: 'db.ts', functionName: 'reconcileDuplicateDeviceGrantsAndRequests', table: 'device_grants', fingerprint: '7655f5ae4e', category: 'maintenance', reason: 'A startup migration ending older duplicate active device grants before creating idx_device_grants_unique_active.' },
  { file: 'db.ts', functionName: 'reconcileDuplicateDeviceGrantsAndRequests', table: 'device_grant_requests', fingerprint: '291efce37e', category: 'maintenance', reason: 'A startup migration cancelling older duplicate pending device grant requests before creating idx_device_grant_requests_unique_pending.' },
  { file: 'device/delivery-fingerprint.ts', functionName: 'upgradeDeliveryFingerprints', table: 'device_provider_credentials', fingerprint: 'b47eb46ffc', category: 'maintenance', reason: 'A startup repair finding the plain hashes older versions stored; the hashes stay inside the migration.' },
  { file: 'device/delivery-fingerprint.ts', functionName: 'upgradeDeliveryFingerprints', table: 'device_provider_credentials', fingerprint: '9ba9305617', category: 'maintenance', reason: 'A startup repair replacing one plain hash with its keyed form, wherever it is stored.' },
  { file: 'device/delivery-fingerprint.ts', functionName: 'upgradeDeliveryFingerprints', table: 'device_mcp_servers', fingerprint: '13c2ab1faa', category: 'maintenance', reason: 'A startup repair finding the plain hashes older versions stored; the hashes stay inside the migration.' },
  { file: 'device/delivery-fingerprint.ts', functionName: 'upgradeDeliveryFingerprints', table: 'device_mcp_servers', fingerprint: '8e5044aa33', category: 'maintenance', reason: 'A startup repair replacing one plain hash with its keyed form, wherever it is stored.' },
  { file: 'device/delivery-fingerprint.ts', functionName: 'upgradeDeliveryFingerprints', table: 'device_local_providers', fingerprint: 'b86c801d0d', category: 'maintenance', reason: 'A startup repair finding the plain hashes older versions stored; the hashes stay inside the migration.' },
  { file: 'device/delivery-fingerprint.ts', functionName: 'upgradeDeliveryFingerprints', table: 'device_local_providers', fingerprint: '9be83e9cb9', category: 'maintenance', reason: 'A startup repair replacing one plain hash with its keyed form, wherever it is stored.' },
  { file: 'db.ts', functionName: 'repairOverlongArtifactTitles', table: 'rich_artifacts', fingerprint: '77457139d4', category: 'maintenance', reason: 'A startup repair truncating overlong titles; ids and titles stay inside the migration.' },
  { file: 'db.ts', functionName: 'repairLegacyRowsV42', table: 'rich_artifacts', fingerprint: '62fe29c733', category: 'maintenance', reason: 'A startup repair expiring legacy share links that never got an expiry.' },
  { file: 'db.ts', functionName: 'repairLegacyRowsV42', table: 'devices', fingerprint: '6adba59f34', category: 'maintenance', reason: 'A startup v42 migration repairing legacy device MCP server rows across the instance.' },
  { file: 'db.ts', functionName: 'repairLegacyRowsV42', table: 'user_mcp_credentials', fingerprint: '6adba59f34', category: 'maintenance', reason: 'A startup v42 migration repairing legacy device MCP server rows across the instance.' },
  { file: 'db.ts', functionName: 'repairLegacyRowsV42', table: 'device_mcp_servers', fingerprint: '6adba59f34', category: 'maintenance', reason: 'A startup v42 migration repairing legacy device MCP server rows across the instance.' },
  { file: 'db.ts', functionName: 'repairLegacyRowsV42', table: 'user_memories', fingerprint: '78d07ce23b', category: 'maintenance', reason: 'A startup v42 migration normalizing legacy user memory rows across the instance.' },
  { file: 'db.ts', functionName: 'repairLegacyRowsV42', table: 'user_memories', fingerprint: 'b220c1cecd', category: 'maintenance', reason: 'A startup v42 migration removing duplicate legacy user memory rows across the instance.' },
  { file: 'db.ts', functionName: 'flagUnchosenMcpDeliveries', table: 'device_mcp_servers', fingerprint: '4ac1c42f35', category: 'maintenance', reason: 'A startup pass flagging deliveries nobody chose, across every org, returning only a count.' },
  { file: 'db.ts', functionName: 'flagUnchosenMcpDeliveries', table: 'devices', fingerprint: '4ac1c42f35', category: 'maintenance', reason: 'A startup pass flagging deliveries nobody chose, across every org, returning only a count.' },
  { file: 'db.ts', functionName: 'flagUnchosenMcpDeliveries', table: 'device_mcp_selections', fingerprint: 'def394fc4a', category: 'maintenance', reason: 'A startup pass flagging deliveries nobody chose, across every org, returning only a count.' },
  { file: 'db.ts', functionName: 'flagUnchosenMcpDeliveries', table: 'mcp_servers', fingerprint: '797b954f84', category: 'maintenance', reason: 'A startup pass flagging deliveries nobody chose, across every org, returning only a count.' },

  // handoff-tokens.ts
  { file: 'handoff-tokens.ts', functionName: 'consumeHandoffToken', table: 'workspace_handoff_tokens', fingerprint: 'a7b2e5d06a', category: 'maintenance', reason: 'Opportunistic cleanup deleting expired single-use handoff JTIs after verifying a token.' },

  // device-access.ts
  { file: 'device-access.ts', functionName: 'loadActiveDeviceGrant', table: 'device_grants', fingerprint: '8931fed743', category: 'post-check', reason: 'The delegated grant gate: requires matching org_id, grantee_user_id, active membership, non-null device owner, ended_at IS NULL, and expires_at > now.' },
  { file: 'device-access.ts', functionName: 'loadActiveDeviceGrant', table: 'devices', fingerprint: '8931fed743', category: 'post-check', reason: 'Joins devices inside loadActiveDeviceGrant to require d.owner_user_id IS NOT NULL and same org_id.' },
  { file: 'device-access.ts', functionName: 'loadDeviceForUse', table: 'devices', fingerprint: 'c683165ada', category: 'post-check', reason: 'This IS the device-use gate (owner path or active grant via loadActiveDeviceGrant); callers receive 404 without either and 403 for read grant requesting full.' },
  { file: 'device-access.ts', functionName: 'assertLocalDeviceAllowed', table: 'instance_admins', fingerprint: '6e1068ebd9', category: 'existence-or-lock', reason: 'Hub-host execution gate checks whether the device owner holds an instance-admin seat; returns boolean only.' },

  // device-grants.ts
  { file: 'device-grants.ts', functionName: 'retryPendingBrowserSessionCloses', table: 'device_grant_browser_sessions', fingerprint: 'f4b77d87d0', category: 'maintenance', reason: 'Background/post-commit retry closing pending browser tabs whose grant ended.' },
  { file: 'device-grants.ts', functionName: 'retryPendingBrowserSessionCloses', table: 'devices', fingerprint: 'f4b77d87d0', category: 'maintenance', reason: 'Reads device connection config to close pending browser tabs whose grant ended.' },
  { file: 'device-grants.ts', functionName: 'retryPendingBrowserSessionCloses', table: 'device_grant_browser_sessions', fingerprint: 'cd80f4cd7b', category: 'maintenance', reason: 'Background/post-commit retry closing pending browser tabs for a specific device.' },
  { file: 'device-grants.ts', functionName: 'retryPendingBrowserSessionCloses', table: 'devices', fingerprint: 'cd80f4cd7b', category: 'maintenance', reason: 'Reads device connection config to close pending browser tabs for a specific device.' },
  { file: 'device-grants.ts', functionName: 'retryPendingBrowserSessionCloses', table: 'device_grant_browser_sessions', fingerprint: '21ca172280', category: 'maintenance', reason: 'Marks a pending browser tab close completed after the device confirms closure.' },
  { file: 'device-grants.ts', functionName: 'retryPendingBrowserSessionCloses', table: 'device_grant_browser_sessions', fingerprint: 'f9c2d02318', category: 'maintenance', reason: 'Records last_error on a pending browser tab close to retry later.' },
  { file: 'device-grants.ts', functionName: 'sweepExpiredDeviceGrants', table: 'device_grants', fingerprint: '0692d2b990', category: 'maintenance', reason: 'Periodic expiry sweeper selects active grants past expires_at and ends them via endDeviceGrant.' },

  // project-access.ts: the one query that decides who may reach a project.
  { file: 'project-access.ts', functionName: 'loadProjectAccess', table: 'projects', fingerprint: 'd5bb656651', category: 'org-wide-by-design', reason: 'The access decision itself: joins the membership of $1 to projects and their shares, and returns only ids and levels for that person.', mustContain: 'm.user_id = $1' },
  { file: 'project-access.ts', functionName: 'loadProjectAccess', table: 'memberships', fingerprint: 'd5bb656651', category: 'org-wide-by-design', reason: 'The access decision itself: joins the membership of $1 to projects and their shares, and returns only ids and levels for that person.', mustContain: 'm.user_id = $1' },
  { file: 'project-access.ts', functionName: 'loadProjectAccess', table: 'project_shares', fingerprint: 'd5bb656651', category: 'org-wide-by-design', reason: 'The access decision itself: joins the membership of $1 to projects and their shares, and returns only ids and levels for that person.', mustContain: 'm.user_id = $1' },
  { file: 'project-access.ts', functionName: 'loadProjectAccess', table: 'scim_group_members', fingerprint: 'd5bb656651', category: 'org-wide-by-design', reason: 'The access decision itself: joins the membership of $1 to projects and their shares, and returns only ids and levels for that person.', mustContain: 'm.user_id = $1' },

  // member-cleanup.ts
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'project_shares', fingerprint: 'fd37befe29', category: 'maintenance', reason: 'Offboarding deletes the project shares of the removed member in this org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'assistants', fingerprint: '1774a3ac9e', category: 'maintenance', reason: 'Offboarding deletes personal assistants (is_org_shared = 0) owned by the removed member in this org while keeping org-shared templates.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'device_grants', fingerprint: '784bb3051f', category: 'maintenance', reason: 'Offboarding selects active grants held by or on devices owned by the removed member so each ended grant is audited.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'device_grant_browser_sessions', fingerprint: '38df3a66ef', category: 'maintenance', reason: 'Offboarding captures open browser sessions held by or on devices owned by the removed member before wiping devices.config_json.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: '38df3a66ef', category: 'maintenance', reason: 'Offboarding joins device kind and config_json for open browser sessions held by or on the removed member\'s devices before wiping config_json.' },
  { file: 'member-cleanup.ts', functionName: 'teardownOffboardedOwnedDeviceWork', table: 'device_grant_browser_sessions', fingerprint: '44ad258077', category: 'maintenance', reason: 'Post-commit offboarding marks captured browser sessions closed after best-effort close.' },
  { file: 'member-cleanup.ts', functionName: 'teardownOffboardedOwnedDeviceWork', table: 'device_grant_browser_sessions', fingerprint: 'adb6171363', category: 'maintenance', reason: 'Post-commit offboarding records last_error when best-effort browser session close fails.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: '784bb3051f', category: 'maintenance', reason: 'Offboarding joins device owner_user_id when selecting active grants to end and audit.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'device_grants', fingerprint: '73cd29a724', category: 'maintenance', reason: 'Offboarding ends active grants held by the removed member in this org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: 'f66fbebdd2', category: 'maintenance', reason: 'Offboarding finds devices owned by the removed member so grants on them are ended.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'device_grants', fingerprint: 'f66fbebdd2', category: 'maintenance', reason: 'Offboarding ends active grants on devices owned by the removed member.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: 'dad2486287', category: 'maintenance', reason: 'Offboarding finds devices owned by the removed member so grantees\' scheduled tasks on them are disabled.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'scheduled_tasks', fingerprint: 'dad2486287', category: 'maintenance', reason: 'Offboarding disables scheduled tasks on devices owned by the removed member.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: '900601fdd8', category: 'maintenance', reason: 'Offboarding finds devices owned by the removed member so grantees\' queued prompts on them are failed.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'queued_prompts', fingerprint: '900601fdd8', category: 'maintenance', reason: 'Offboarding fails queued prompts on devices owned by the removed member.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: 'cdff9f6140', category: 'maintenance', reason: 'Offboarding finds devices owned by the removed member so pending access requests on them are cancelled.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'device_grant_requests', fingerprint: 'cdff9f6140', category: 'maintenance', reason: 'Offboarding cancels pending access requests made by the removed member or targeting their devices.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: 'ffd3b92ce4', category: 'maintenance', reason: 'Offboarding queues browser-session closes for devices owned by the removed member.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'user_activepieces_connections', fingerprint: '0fd8532543', category: 'maintenance', reason: 'Offboarding deletes the departed member\'s Activepieces connection and sealed MCP token.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'device_grant_browser_sessions', fingerprint: 'ffd3b92ce4', category: 'maintenance', reason: 'Offboarding queues close_requested_at on open browser sessions held by or on devices owned by the removed member.' },

  // routes/browser.ts
  { file: 'routes/browser.ts', functionName: 'DELETE ${BROWSER_SESSIONS_PATH}/:sessionId', table: 'device_grant_browser_sessions', fingerprint: 'ca2773c456', category: 'derived-row', reason: 'Marks the browser session closed after requireBrowserDevice authorized the caller for the device.' },

  // routes/device-grants.ts
  { file: 'routes/device-grants.ts', functionName: 'GET /api/devices/sharing', table: 'device_grants', fingerprint: '7e90860ddc', category: 'derived-row', reason: 'Loads active grants only for deviceIds already loaded with owner_user_id = session.user.id.' },
  { file: 'routes/device-grants.ts', functionName: 'GET /api/devices/sharing', table: 'users', fingerprint: '7e90860ddc', category: 'derived-row', reason: 'Joins display names/emails for grantees and grantors of the owner\'s own device grants.' },
  { file: 'routes/device-grants.ts', functionName: 'GET /api/devices/sharing', table: 'device_grant_requests', fingerprint: '64741207de', category: 'derived-row', reason: 'Loads pending requests only for deviceIds already loaded with owner_user_id = session.user.id.' },
  { file: 'routes/device-grants.ts', functionName: 'GET /api/devices/sharing', table: 'devices', fingerprint: '64741207de', category: 'derived-row', reason: 'Joins device name for pending requests on the owner\'s own deviceIds.' },
  { file: 'routes/device-grants.ts', functionName: 'GET /api/devices/sharing', table: 'users', fingerprint: '64741207de', category: 'derived-row', reason: 'Joins requester display name/email for pending requests on the owner\'s own devices.' },
  { file: 'routes/device-grants.ts', functionName: 'POST /api/devices/:id/grants', table: 'device_grants', fingerprint: 'e20d6e4a67', category: 'derived-row', reason: 'Reloads the grant row just created inside the owner-gated route.' },
  { file: 'routes/device-grants.ts', functionName: 'POST /api/devices/:id/grants', table: 'users', fingerprint: 'e20d6e4a67', category: 'derived-row', reason: 'Joins display names/emails for the grant row just created.' },
  { file: 'routes/device-grants.ts', functionName: 'POST /api/devices/:id/grant-requests', table: 'devices', fingerprint: 'd70765d46e', category: 'post-check', reason: 'Checks requestable = 1 or org owner/admin role immediately after loading device.', mustContain: 'device.requestable !== 1' },
  { file: 'routes/device-grants.ts', functionName: 'POST /api/devices/:id/grant-requests', table: 'device_grant_requests', fingerprint: '7b889e7bb0', category: 'derived-row', reason: 'Reloads the grant request row just created by the requester.' },
  { file: 'routes/device-grants.ts', functionName: 'POST /api/devices/:id/grant-requests', table: 'devices', fingerprint: '7b889e7bb0', category: 'derived-row', reason: 'Joins device name on the grant request row just created.' },
  { file: 'routes/device-grants.ts', functionName: 'POST /api/devices/:id/grant-requests', table: 'users', fingerprint: '7b889e7bb0', category: 'derived-row', reason: 'Joins requester display name/email on the grant request row just created.' },
  { file: 'routes/device-grants.ts', functionName: 'POST /api/devices/:id/grant-requests/:requestId/resolve', table: 'device_grants', fingerprint: 'e20d6e4a67', category: 'derived-row', reason: 'Reloads the grant row just created inside the owner-gated resolve route.' },
  { file: 'routes/device-grants.ts', functionName: 'POST /api/devices/:id/grant-requests/:requestId/resolve', table: 'users', fingerprint: 'e20d6e4a67', category: 'derived-row', reason: 'Joins display names/emails for the grant row just created inside the owner-gated resolve route.' },
  { file: 'routes/device-grants.ts', functionName: 'PATCH /api/devices/:id/grants/:grantId', table: 'device_grants', fingerprint: 'e20d6e4a67', category: 'derived-row', reason: 'Reloads the updated or downgraded grant row inside the owner-gated PATCH route.' },
  { file: 'routes/device-grants.ts', functionName: 'PATCH /api/devices/:id/grants/:grantId', table: 'users', fingerprint: 'e20d6e4a67', category: 'derived-row', reason: 'Joins display names/emails for the updated or downgraded grant row inside the owner-gated PATCH route.' },

  // routes/ephemeral.ts
  { file: 'routes/ephemeral.ts', functionName: 'POST /api/ephemeral/conversations', table: 'device_grants', fingerprint: '9456522bec', category: 'post-check', reason: 'Post-await re-check accepts owner OR active full grant with membership before parking an ephemeral session in memory.' },
  { file: 'routes/ephemeral.ts', functionName: 'POST /api/ephemeral/conversations', table: 'devices', fingerprint: '9456522bec', category: 'post-check', reason: 'Post-await re-check accepts owner OR active full grant with membership before parking an ephemeral session in memory.' },

  // mcp.ts
  { file: 'mcp.ts', functionName: 'suspendMcpServerConsents', table: 'conversations', fingerprint: 'ce4cee6053', category: 'maintenance', reason: 'Disabling a server suspends its consent in every conversation and device selection in the org; the admin gets counts, not other people\'s chats.' },
  { file: 'mcp.ts', functionName: 'suspendMcpServerConsents', table: 'device_mcp_selections', fingerprint: 'b308d94904', category: 'maintenance', reason: 'Disabling a server suspends its consent in every conversation and device selection in the org; the admin gets counts, not other people\'s chats.' },
  { file: 'mcp.ts', functionName: 'resolveEffectiveMcpDefinitionsDetailed', table: 'mcp_servers', fingerprint: 'b520d71073', category: 'org-wide-by-design', reason: 'Resolves effective org MCP server definitions (including hosting_mode, sandbox_mode, device_scope, and joined bundle sha256) for an authenticated user or background run owner.' },
  { file: 'mcp.ts', functionName: 'resolveEffectiveMcpDefinitionsDetailed', table: 'mcp_server_bundles', fingerprint: 'b520d71073', category: 'org-wide-by-design', reason: 'Joins non-secret bundle sha256 to bind target hashes when resolving effective org MCP server definitions.' },
  { file: 'mcp.ts', functionName: 'resolveEffectiveMcpDefinitionsDetailed', table: 'user_mcp_credentials', fingerprint: '08be1de81b', category: 'derived-row', reason: 'Loads per-user MCP credentials for the authenticated caller or the device owner during reconcile/run start.' },
  { file: 'hosted-mcp-runner.ts', functionName: 'resolveReadyHubHostedMcpServers', table: 'mcp_servers', fingerprint: 'accc86d9c1', category: 'org-wide-by-design', reason: 'Resolves enabled hub-hosted org MCP server definitions for an authenticated user or verified connector grant owner.' },
  { file: 'hosted-mcp-runner.ts', functionName: 'resolveReadyHubHostedMcpServers', table: 'mcp_server_bundles', fingerprint: 'accc86d9c1', category: 'org-wide-by-design', reason: 'Joins non-secret bundle sha256 when resolving enabled hub-hosted org MCP server definitions.' },
  { file: 'hosted-mcp-runner.ts', functionName: 'resolveReadyHubHostedMcpServers', table: 'user_mcp_credentials', fingerprint: '08be1de81b', category: 'derived-row', reason: 'Loads per-user MCP credentials strictly for (orgId, userId) of the authenticated caller or verified connector grant owner.' },
  { file: 'hosted-mcp-runner.ts', functionName: 'resolveReadyHubHostedMcpServers', table: 'mcp_server_bundles', fingerprint: '2372f525d4', category: 'org-wide-by-design', reason: 'Loads the org-scoped .mcpb archive bytes for a ready hub-hosted MCP server in the caller\'s org.' },
  { file: 'mcp.ts', functionName: 'maybeUpgradeOrgMcpServerAad', table: 'mcp_servers', fingerprint: 'b0feb650d1', category: 'maintenance', reason: 'Background envelope re-encryption upgrading legacy org MCP server AAD binding in place.' },
  { file: 'mcp.ts', functionName: 'maybeUpgradeUserMcpCredentialAad', table: 'user_mcp_credentials', fingerprint: 'fd1a40f4fa', category: 'maintenance', reason: 'Background envelope re-encryption upgrading legacy per-user MCP credential AAD binding in place.' },

  // member-cleanup.ts
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'memberships', fingerprint: '83fd2af115', category: 'maintenance', reason: 'Admin/SCIM member offboarding cleans up the target member\'s rows in that org; nothing is returned to a caller.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'account_recoveries', fingerprint: '56a1c8f37a', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s pending account recovery holds.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'conversation_shares', fingerprint: '774744ef85', category: 'maintenance', reason: 'Admin/SCIM offboarding removes the departed member\'s conversation shares in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'pairing_codes', fingerprint: 'e49558b09d', category: 'maintenance', reason: 'Admin/SCIM offboarding removes pairing codes created by the departed member in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: 'b00945f62f', category: 'maintenance', reason: 'Admin/SCIM offboarding removes delivered MCP rows for the departed member\'s devices in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'device_mcp_servers', fingerprint: 'b00945f62f', category: 'maintenance', reason: 'Admin/SCIM offboarding removes delivered MCP rows for the departed member\'s devices in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'user_mcp_credentials', fingerprint: '0c8882c26f', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s personal MCP credentials in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: '0fe5273758', category: 'maintenance', reason: 'Admin/SCIM offboarding marks delivered device-scoped MCP servers stale before deleting the departed member\'s device permits.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'device_mcp_servers', fingerprint: '0fe5273758', category: 'maintenance', reason: 'Admin/SCIM offboarding marks delivered device-scoped MCP servers stale before deleting the departed member\'s device permits.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'mcp_server_device_permits', fingerprint: '0fe5273758', category: 'maintenance', reason: 'Admin/SCIM offboarding matches permitted delivered MCP rows for the departed member\'s devices before deleting permits.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: '0ff52c4c46', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes MCP device permits targeting the departed member\'s devices in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'mcp_server_device_permits', fingerprint: '0ff52c4c46', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes MCP device permits targeting the departed member\'s devices in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'user_memories', fingerprint: '7171ccb136', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s memories in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'memory_summary_versions', fingerprint: '77a1f2fd38', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s rolling memory summary versions in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'user_memory_settings', fingerprint: '4f58b07958', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s memory settings in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'user_instructions', fingerprint: 'a2a3ba923b', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s instructions in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'user_org_skill_settings', fingerprint: 'c5bdac9642', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s skill settings in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'saved_prompts', fingerprint: '711bd48efe', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s private saved prompts in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'scheduled_tasks', fingerprint: '2d87f1c974', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s scheduled tasks in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'queued_prompts', fingerprint: '2a2800225d', category: 'maintenance', reason: 'Admin/SCIM offboarding deletes the departed member\'s queued prompts in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: 'f3e23cae52', category: 'maintenance', reason: 'Admin/SCIM offboarding removes local provider rows for the departed member\'s devices in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'device_local_providers', fingerprint: 'f3e23cae52', category: 'maintenance', reason: 'Admin/SCIM offboarding removes local provider rows for the departed member\'s devices in that org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'devices', fingerprint: '8e14d75c3f', category: 'maintenance', reason: 'Admin/SCIM offboarding disconnects or deletes the departed member\'s devices in that org.' },
  { file: 'member-cleanup.ts', functionName: 'revokeSessionsIfNoRemainingMemberships', table: 'memberships', fingerprint: '74d0025888', category: 'maintenance', reason: 'Admin/SCIM offboarding checks whether the target user still belongs to any org before revoking sessions.' },
  { file: 'member-cleanup.ts', functionName: 'revokeSessionsIfNoRemainingMemberships', table: 'account_recoveries', fingerprint: '56a1c8f37a', category: 'maintenance', reason: 'Admin/SCIM offboarding clears pending recovery holds once the user has no remaining org memberships.' },

  // memories.ts
  { file: 'memories.ts', functionName: 'getMemorySettings', table: 'user_memory_settings', fingerprint: 'f79475fcd9', category: 'derived-row', reason: 'Reads memory settings for the caller-verified user or the run conversation owner inside materializeUserMemories.' },
  { file: 'memories.ts', functionName: 'materializeUserMemories', table: 'conversations', fingerprint: 'f8557084cc', category: 'maintenance', reason: 'Run completion materializing memories for the conversation the run already belonged to.' },
  { file: 'memories.ts', functionName: 'materializeUserMemories', table: 'user_memories', fingerprint: '95bb4a4ad6', category: 'maintenance', reason: 'Run completion deduplicates and supersedes extracted memories for the conversation owner loaded in materializeUserMemories.' },
  { file: 'memories.ts', functionName: 'materializeUserMemories', table: 'user_memories', fingerprint: '0cdf652d04', category: 'maintenance', reason: 'Run completion updates a superseded auto-extracted memory in place scoped by (id, org_id, user_id) for the conversation owner.', mustContain: 'AND org_id = $7 AND user_id = $8' },
  { file: 'memories.ts', functionName: 'materializeUserMemories', table: 'messages', fingerprint: '0f2ae0f1f5', category: 'maintenance', reason: 'Run completion reads earlier replies of the conversation the run already belonged to, so a refused suggestion is not made again.' },

  // routes/pending-slices.ts
  { file: 'routes/pending-slices.ts', functionName: 'GET /api/assistants', table: 'assistants', fingerprint: '2b07397432', category: 'post-check', reason: 'Mixed-owner query returns only assistants owned by session.user.id or marked is_org_shared = 1 in session.org.id.', mustContain: 'owner_user_id = $2 OR is_org_shared = 1' },
  { file: 'routes/pending-slices.ts', functionName: 'GET /api/assistants/:id/export', table: 'assistants', fingerprint: '6bd49547a8', category: 'post-check', reason: 'Mixed-owner export allows only the owner or org members for is_org_shared = 1 rows, stripping private fields via exportAssistantBundle.', mustContain: 'owner_user_id = $3 OR is_org_shared = 1' },

  // notifications.ts
  { file: 'notifications.ts', functionName: 'getNotificationPreferences', table: 'notification_preferences', fingerprint: '50ffbd5fb5', category: 'maintenance', reason: 'Reads a user\'s notification preferences for their own route or when dispatching a background run notification to the run owner.' },
  { file: 'notifications.ts', functionName: 'getNotification', table: 'notifications', fingerprint: '65b107785d', category: 'derived-row', reason: 'Reads a notification for the authenticated user or when pushing a newly created notification to its owner.' },
  { file: 'notifications.ts', functionName: 'resolveApprovalNotifications', table: 'notifications', fingerprint: 'a2042f8b41', category: 'maintenance', reason: 'Resolving approval notifications when the run they point at ends; the conversation came from the run registry.' },
  { file: 'notifications.ts', functionName: 'sendPushToUser', table: 'push_subscriptions', fingerprint: 'fe9b5a39ef', category: 'maintenance', reason: 'Delivers web-push alerts to the target user\'s registered push endpoints when their run or approval event fires.' },
  { file: 'notifications.ts', functionName: 'sendPushToUser', table: 'push_subscriptions', fingerprint: 'cadf2b8ebd', category: 'maintenance', reason: 'Deletes a push subscription endpoint after the push service responds 404/410 Gone.' },
  { file: 'notifications.ts', functionName: 'savePushSubscription', table: 'push_subscriptions', fingerprint: 'fed6990cef', category: 'existence-or-lock', reason: 'A push endpoint is a delivery credential the caller just presented; the lookup stops one endpoint belonging to two accounts.' },
  { file: 'notifications.ts', functionName: 'savePushSubscription', table: 'push_subscriptions', fingerprint: '1b66e31583', category: 'existence-or-lock', reason: 'Upserts a push subscription keyed by the caller\'s presented browser endpoint credential, binding it to the authenticated userId.' },

  // offline-queue.ts
  { file: 'offline-queue.ts', functionName: 'setConversationQueueHold', table: 'conversations', fingerprint: '47fde703a0', category: 'derived-row', reason: 'Sets or clears queue_held on a creator-owned conversation using explicit (id, org_id, user_id) predicates from a gated caller.', mustContain: 'AND org_id = $5 AND user_id = $6' },
  { file: 'offline-queue.ts', functionName: 'expireQueuedPrompts', table: 'queued_prompts', fingerprint: '80a67308bf', category: 'maintenance', reason: 'The queue sweeper expiring stale prompts across the instance.' },
  { file: 'offline-queue.ts', functionName: 'expireQueuedPrompts', table: 'queued_prompts', fingerprint: 'bd428c4f52', category: 'maintenance', reason: 'The queue sweeper expiring stale prompts across the instance.' },
  { file: 'offline-queue.ts', functionName: 'expireQueuedPrompts', table: 'queued_prompts', fingerprint: '03e36e434c', category: 'maintenance', reason: 'The queue sweeper marking expired prompts as failed across the instance.' },
  { file: 'offline-queue.ts', functionName: 'pauseQueuedPrompts', table: 'queued_prompts', fingerprint: 'b5942b2ce3', category: 'maintenance', reason: 'Stopping a run pauses that conversation\'s queue; the id comes from the live run, never from a request.' },
  { file: 'offline-queue.ts', functionName: 'drainQueuedPrompts', table: 'queued_prompts', fingerprint: '9cd1510a10', category: 'maintenance', reason: 'The queue drain delivering prompts as their owners; each prompt re-checks membership and device ownership before it runs.' },
  { file: 'offline-queue.ts', functionName: 'drainQueuedPrompts', table: 'queued_prompts', fingerprint: '8918832916', category: 'maintenance', reason: 'The queue drain delivering prompts as their owners; each prompt re-checks membership and device ownership before it runs.' },
  { file: 'offline-queue.ts', functionName: 'drainQueuedPrompts', table: 'queued_prompts', fingerprint: '0373e0afaf', category: 'maintenance', reason: 'The queue drain updating status/outcome of a prompt row it already claimed and re-checked.' },
  { file: 'offline-queue.ts', functionName: 'drainQueuedPrompts', table: 'queued_prompts', fingerprint: 'e562e1a5d4', category: 'maintenance', reason: 'The queue drain deleting or finalizing a prompt row it already claimed and re-checked.' },
  { file: 'offline-queue.ts', functionName: 'drainQueuedPrompts', table: 'memberships', fingerprint: 'e7b97a7028', category: 'maintenance', reason: 'The queue drain re-verifies the prompt owner\'s org membership before executing.' },
  { file: 'offline-queue.ts', functionName: 'drainQueuedPrompts', table: 'users', fingerprint: 'b7b9987703', category: 'maintenance', reason: 'The queue drain loads the prompt owner\'s email/name for the run actor context.' },
  { file: 'offline-queue.ts', functionName: 'drainQueuedPrompts', table: 'open_runs', fingerprint: 'f56fa84862', category: 'maintenance', reason: 'The queue drain waits while the queued prompt owner\'s own chat has a reply in progress; ids come from the queued row.' },

  // oidc.ts
  { file: 'oidc.ts', functionName: 'saveOidcState', table: 'oidc_states', fingerprint: '5ace4f15a7', category: 'maintenance', reason: 'Opportunistic cleanup deleting expired pre-auth OIDC state rows before inserting a new one.' },
  { file: 'oidc.ts', functionName: 'resolveProvisioningTarget', table: 'orgs', fingerprint: '0fc94fbb6b', category: 'pre-auth-lookup', reason: 'An SSO callback naming its org by slug before any session exists.' },
  { file: 'oidc.ts', functionName: 'linkOidcIdentity', table: 'users', fingerprint: '31abf777a4', category: 'pre-auth-lookup', reason: 'Identity linking matches an issuer and subject the issuer just proved, under lock, for a session that re-authenticated.' },
  { file: 'oidc.ts', functionName: 'linkOidcIdentity', table: 'account_recoveries', fingerprint: '44b8317da9', category: 'pre-auth-lookup', reason: 'Identity linking matches an issuer and subject the issuer just proved, under lock, for a session that re-authenticated.' },
  { file: 'oidc.ts', functionName: 'linkOidcIdentity', table: 'oidc_identities', fingerprint: 'bce857da7e', category: 'pre-auth-lookup', reason: 'Identity linking matches an issuer and subject the issuer just proved, under lock, for a session that re-authenticated.' },
  { file: 'oidc.ts', functionName: 'linkOidcIdentity', table: 'oidc_identities', fingerprint: 'bc222b1035', category: 'pre-auth-lookup', reason: 'Identity linking matches an issuer and subject the issuer just proved, under lock, for a session that re-authenticated.' },
  { file: 'oidc.ts', functionName: 'sessionForOidcIdentity', table: 'oidc_identities', fingerprint: 'bce857da7e', category: 'pre-auth-lookup', reason: 'The issuer proved this subject; the lookup is how a session begins.' },
  { file: 'oidc.ts', functionName: 'existingSsoSession', table: 'oidc_identities', fingerprint: 'bce857da7e', category: 'pre-auth-lookup', reason: 'The issuer proved this subject; these checks decide whether the linked account may sign in.' },
  { file: 'oidc.ts', functionName: 'existingSsoSession', table: 'oidc_identities', fingerprint: 'ec7af1e5a2', category: 'pre-auth-lookup', reason: 'Verifies the linked OIDC identity still belongs to the locked user during SSO callback.' },

  // org-governance.ts
  { file: 'org-governance.ts', functionName: 'archiveInactiveConversations', table: 'conversations', fingerprint: '0572012b9f', category: 'maintenance', reason: 'Retention picking inactive conversations in one org; ids go to the archiver, not to a caller.' },
  { file: 'org-governance.ts', functionName: 'archiveAllOrgsInactiveConversations', table: 'org_governance_policies', fingerprint: '15a676f9ed', category: 'maintenance', reason: 'The retention scheduler asking which orgs configured a window.' },
  { file: 'org-governance.ts', functionName: 'resumeSiemDelivery', table: 'siem_outbox', fingerprint: '746f009f53', category: 'maintenance', reason: 'Startup resuming delivery for orgs with a backlog; only org ids come back.' },
  { file: 'org-governance.ts', functionName: 'loadCachedSiemConfig', table: 'org_governance_policies', fingerprint: 'e081ea8dec', category: 'maintenance', reason: 'Background SIEM worker reads an org\'s SIEM sink configuration to deliver queued audit events.' },
  { file: 'org-governance.ts', functionName: 'recordSiemDrops', table: 'siem_delivery_state', fingerprint: '3b87d434c1', category: 'maintenance', reason: 'Background SIEM worker records dropped-event count for that org.' },
  { file: 'org-governance.ts', functionName: 'recordSiemFailure', table: 'siem_delivery_state', fingerprint: '784a1249d8', category: 'maintenance', reason: 'Background SIEM worker records delivery failure state for that org.' },
  { file: 'org-governance.ts', functionName: 'recordSiemSuccess', table: 'siem_delivery_state', fingerprint: '80c813418f', category: 'maintenance', reason: 'Background SIEM worker records delivery success state for that org.' },
  { file: 'org-governance.ts', functionName: 'drainSiemOutbox', table: 'siem_outbox', fingerprint: '84d8b74e31', category: 'maintenance', reason: 'Background SIEM worker drains pending audit events for one org.' },
  { file: 'org-governance.ts', functionName: 'enqueue', table: 'siem_outbox', fingerprint: 'a1fbc98a65', category: 'maintenance', reason: 'SIEM outbox enqueue checks pending count for the org whose audit event was just written.' },
  { file: 'org-governance.ts', functionName: 'enqueue', table: 'siem_outbox', fingerprint: '52f4e2bd9b', category: 'maintenance', reason: 'SIEM outbox enqueue prunes oldest pending events when the org queue exceeds the cap.' },

  // org-oidc.ts
  { file: 'org-oidc.ts', functionName: 'loadOrgOidcSettings', table: 'org_oidc_settings', fingerprint: '379a6838b0', category: 'pre-auth-lookup', reason: 'Loads per-org OIDC configuration during pre-auth SSO login and admin settings routes.' },

  // research.ts
  { file: 'research.ts', functionName: 'reconcileResearchRuns', table: 'research_runs', fingerprint: 'ec7c8f82e4', category: 'maintenance', reason: 'Repairing runs a restart orphaned, inside one org; callers get their own run back through the owner-scoped route, never this sweep.' },
  { file: 'research.ts', functionName: 'reconcileResearchRuns', table: 'rich_artifacts', fingerprint: 'ae2082a97e', category: 'maintenance', reason: 'Repairing runs a restart orphaned, inside one org; callers get their own run back through the owner-scoped route, never this sweep.' },

  // rich-artifacts.ts
  { file: 'rich-artifacts.ts', functionName: 'getRichArtifactRow', table: 'rich_artifacts', fingerprint: '0fe2e893db', category: 'post-check', reason: 'Post-check helper: every non-gated caller is verified by POST_CHECK_CALLERS to apply isArtifactVisible or creator check.' },
  { file: 'rich-artifacts.ts', functionName: 'getRichArtifactRow', table: 'conversations', fingerprint: '0fe2e893db', category: 'post-check', reason: 'Post-check helper: joined conversation supplies title only; callers enforce isArtifactVisible or creator check.' },
  { file: 'rich-artifacts.ts', functionName: 'getRichArtifactRow', table: 'projects', fingerprint: '0fe2e893db', category: 'post-check', reason: 'Post-check helper: joined org project supplies name only; callers enforce isArtifactVisible or creator check.' },
  { file: 'rich-artifacts.ts', functionName: 'materializeRichArtifacts', table: 'conversations', fingerprint: '3b58bfbd06', category: 'maintenance', reason: 'Run completion materializing artifacts for the conversation the run already belonged to.' },
  { file: 'rich-artifacts.ts', functionName: 'assertModel3dBlobReferencesAllowed', table: 'rich_artifact_versions', fingerprint: '03875714c6', category: 'existence-or-lock', reason: 'Validates that blob IDs referenced by an edited model3d manifest already belonged to prior versions of the caller-authorized artifact or were uploaded by the caller; returns no version content.' },

  // routes/activity.ts
  { file: 'routes/activity.ts', functionName: 'GET /api/activity', table: 'finished_runs', fingerprint: 'a93d0437b2', category: 'maintenance', reason: 'Opportunistic retention prune deleting finished_runs rows older than PRUNE_AFTER_MS on read.' },

  // routes/artifacts.ts
  { file: 'routes/artifacts.ts', functionName: 'GET /api/artifacts', table: 'rich_artifacts', fingerprint: '54f5893777', category: 'post-check', reason: 'Org-scoped list restricts rows to creator, org_editable = 1 workspace artifacts, shared-conversation artifacts, or standalone user artifacts of projects from loadProjectAccess, and redacts private conversation metadata.', mustContain: 'a.org_editable = 1' },
  { file: 'routes/artifacts.ts', functionName: 'GET /api/artifacts', table: 'conversations', fingerprint: '54f5893777', category: 'post-check', reason: 'LEFT JOIN supplies conversation title only; canSeeArtifactConversation redacts private conversation metadata from org_editable teammates.', mustContain: 'canSeeArtifactConversation' },
  { file: 'routes/artifacts.ts', functionName: 'DELETE /api/artifacts/:id', table: 'rich_artifact_versions', fingerprint: '75481e1303', category: 'maintenance', reason: 'After requireOwnedArtifactRow deletes the owned model3d artifact, scans remaining org model3d manifests inside the transaction strictly to garbage-collect unreferenced artifact_blobs; returns nothing to callers.', mustContain: 'requireOwnedArtifactRow' },
  { file: 'routes/artifacts.ts', functionName: 'DELETE /api/artifacts/:id', table: 'rich_artifacts', fingerprint: '75481e1303', category: 'maintenance', reason: 'After requireOwnedArtifactRow deletes the owned model3d artifact, scans remaining org model3d manifests inside the transaction strictly to garbage-collect unreferenced artifact_blobs; returns nothing to callers.', mustContain: 'requireOwnedArtifactRow' },

  // routes/attachments.ts
  { file: 'routes/attachments.ts', functionName: 'DELETE /api/conversations/:id/attachments/:attachmentId', table: 'chat_attachments', fingerprint: '38d903a965', category: 'post-check', reason: 'Deletes the attachment after requireCreatorConversationRow and loadAttachmentRow verify the caller owns the conversation and the attachment belongs to it.', mustContain: 'loadAttachmentRow' },

  // routes/auth.ts
  { file: 'routes/auth.ts', functionName: 'registrationStatus', table: 'users', fingerprint: 'adb3da3035', category: 'existence-or-lock', reason: 'Whether anyone has registered yet, which the first-run page has to know; one existence bit comes back.' },
  { file: 'routes/auth.ts', functionName: 'POST /api/auth/login', table: 'memberships', fingerprint: '45e23639de', category: 'pre-auth-lookup', reason: 'Pre-auth login checks whether the signing-in account belongs to an SSO-only org.' },
  { file: 'routes/auth.ts', functionName: 'POST /api/auth/login', table: 'org_governance_policies', fingerprint: '45e23639de', category: 'pre-auth-lookup', reason: 'Pre-auth login checks whether the signing-in account belongs to an SSO-only org.' },
  { file: 'routes/auth.ts', functionName: 'createOidcTotpChallenge', table: 'oidc_totp_challenges', fingerprint: '2bcbe22df4', category: 'maintenance', reason: 'Opportunistic cleanup deleting expired pre-auth OIDC TOTP challenges before issuing a new one.' },

  // routes/computer-use.ts
  { file: 'routes/computer-use.ts', functionName: 'checkConversation', table: 'conversations', fingerprint: 'b902b40eac', category: 'post-check', reason: 'A computer-use grant names the conversation, and the very next check refuses unless the row still belongs to the grant\'s user and device.', mustContain: 'conversation.user_id !== grant.userId' },

  // routes/conversations.ts
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id/worktree', table: 'conversations', fingerprint: '02de19aef6', category: 'org-wide-by-design', reason: 'Anyone\'s chat on the same computer can be working in the folder about to be removed; only a count of them is returned.', mustContain: 'isInside(other.cwd, tree)' },
  { file: 'routes/conversations.ts', functionName: 'findConversationRow', table: 'conversations', fingerprint: 'a0174604a1', category: 'post-check', reason: 'Post-check helper: every non-gated caller is verified by POST_CHECK_CALLERS to check creator, visibility, or queue entry ownership.' },
  { file: 'routes/conversations.ts', functionName: 'GET /api/conversations', table: 'conversation_shares', fingerprint: 'bf528ff971', category: 'derived-row', reason: 'Shares for conversations the previous query already proved are the caller\'s own, by id list.' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'research_runs', fingerprint: '19881b7b1b', category: 'post-check', reason: 'Deletion first proves creator-or-admin on the loaded row; these are the live-work and lock checks for that one conversation.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'conversations', fingerprint: '48fb4924df', category: 'post-check', reason: 'Deletion first proves creator-or-admin on the loaded row; these are the live-work and lock checks for that one conversation.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'conversation_cold_archives', fingerprint: 'f9fb9bd557', category: 'post-check', reason: 'Cascade delete inside the conversation-delete transaction after proving creator-or-admin on the loaded row.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'checkpoint_files', fingerprint: '2bb2a6f355', category: 'post-check', reason: 'Cascade delete of checkpoint_files inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'checkpoints', fingerprint: '2bb2a6f355', category: 'post-check', reason: 'Cascade delete of checkpoint_files inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'checkpoints', fingerprint: '6c6dfceb3b', category: 'post-check', reason: 'Cascade delete of checkpoints inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'messages', fingerprint: '7984b6d328', category: 'post-check', reason: 'Cascade delete of messages inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'chat_attachments', fingerprint: '9abc4da943', category: 'post-check', reason: 'Cascade delete of chat_attachments inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'queued_prompts', fingerprint: '1f0e3b167d', category: 'post-check', reason: 'Cascade delete of queued_prompts inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'finished_runs', fingerprint: '27c1e03c5f', category: 'post-check', reason: 'Cascade delete of finished_runs inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'open_runs', fingerprint: '81c1907426', category: 'post-check', reason: 'Cascade delete of open_runs inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'notifications', fingerprint: '8ed0615362', category: 'post-check', reason: 'Cascade delete of notifications inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'scheduled_task_runs', fingerprint: '8c6a2f396e', category: 'post-check', reason: 'Unlinks scheduled_task_runs from the deleted conversation after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'scheduled_tasks', fingerprint: '6378937c6b', category: 'post-check', reason: 'Unlinks and disables scheduled_tasks bound to the deleted conversation after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'rich_artifacts', fingerprint: '512e4f60a3', category: 'post-check', reason: 'Unlinks rich_artifacts and revokes share tokens for the deleted conversation after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'research_runs', fingerprint: '282f3fff02', category: 'post-check', reason: 'Cascade delete of research_runs inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'user_memories', fingerprint: '33f5a6a047', category: 'post-check', reason: 'Unlinks user_memories source_conversation_id for the deleted conversation after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'conversation_shares', fingerprint: '27b3666889', category: 'post-check', reason: 'Cascade delete of conversation_shares inside the conversation-delete transaction after proving creator-or-admin.', mustContain: 'row.user_id === session.user.id' },
  { file: 'routes/conversations.ts', functionName: 'DELETE /api/conversations/:id', table: 'conversations', fingerprint: 'ec2b7c211d', category: 'post-check', reason: 'Deletes the conversation row after proving creator-or-admin on the loaded row.', mustContain: 'row.user_id === session.user.id' },

  // routes/devices.ts
  { file: 'routes/devices.ts', functionName: 'GET /api/devices', table: 'device_grants', fingerprint: '57c6848bc3', category: 'admin-summary', reason: 'Loads devices actively shared with the caller via active grants joined to memberships, returned through rowToDeviceSummary.', mustContain: 'rowToDeviceSummary' },
  { file: 'routes/devices.ts', functionName: 'GET /api/devices', table: 'devices', fingerprint: '57c6848bc3', category: 'admin-summary', reason: 'Joins devices actively shared with the caller, returned through rowToDeviceSummary.', mustContain: 'rowToDeviceSummary' },
  { file: 'routes/devices.ts', functionName: 'GET /api/devices', table: 'users', fingerprint: '57c6848bc3', category: 'admin-summary', reason: 'Joins owner display name for devices actively shared with the caller.', mustContain: 'rowToDeviceSummary' },
  { file: 'routes/devices.ts', functionName: 'GET /api/devices', table: 'devices', fingerprint: '3c44dc0e10', category: 'admin-summary', reason: 'Admins see other members\' devices only through rowToDeviceSummary, so the kill switch has something to aim at and nothing to use.', mustContain: 'rowToDeviceSummary' },
  { file: 'routes/devices.ts', functionName: 'GET /api/devices', table: 'users', fingerprint: '3c44dc0e10', category: 'admin-summary', reason: 'Joins owner display name for admin summary rows.', mustContain: 'rowToDeviceSummary' },
  { file: 'routes/devices.ts', functionName: 'GET /api/devices', table: 'devices', fingerprint: 'e53e3df48d', category: 'admin-summary', reason: 'Members see connected requestable = 1 org devices only through rowToDeviceSummary (no config/secrets/URLs) so they can request access (#85).', mustContain: 'rowToDeviceSummary' },
  { file: 'routes/devices.ts', functionName: 'GET /api/devices', table: 'users', fingerprint: 'e53e3df48d', category: 'admin-summary', reason: 'Joins owner display name for connected requestable device summary rows (#85).', mustContain: 'rowToDeviceSummary' },
  { file: 'routes/devices.ts', functionName: 'GET /api/devices/pairing-codes/:id', table: 'pairing_codes', fingerprint: '13eb2c9818', category: 'post-check', reason: 'The next check refuses anyone who neither created the code nor administers the org.', mustContain: 'row.created_by !== session.user.id' },
  { file: 'routes/devices.ts', functionName: 'loadOrgDevice', table: 'devices', fingerprint: '4fc3de9fe1', category: 'post-check', reason: 'Post-check helper: every caller is verified by POST_CHECK_CALLERS to enforce owner-only edit/delete or owner-or-admin disconnect.' },
  { file: 'routes/devices.ts', functionName: 'DELETE /api/devices/:id', table: 'workspaces', fingerprint: 'f2cc3704ee', category: 'post-check', reason: 'Unlinks workspaces pointing at the device just deleted after enforcing row.owner_user_id === session.user.id.', mustContain: 'row.owner_user_id !== session.user.id' },

  // enrollment keys (#161)
  { file: 'account-recovery.ts', functionName: 'insertRecovery', table: 'enrollment_keys', fingerprint: 'e5e2d663c3', category: 'maintenance', reason: 'A recovery revokes every enrollment key the recovered account created, in every org.' },
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'enrollment_keys', fingerprint: '65137c9a57', category: 'maintenance', reason: 'Admin/SCIM offboarding revokes the departed member\'s enrollment keys in that org.' },
  { file: 'routes/enrollment-keys.ts', functionName: 'findEnrollmentGrant', table: 'enrollment_keys', fingerprint: '719bc2f36c', category: 'pre-auth-lookup', reason: 'The claim presents the 256-bit key itself, matched by hash.' },
  { file: 'routes/enrollment-keys.ts', functionName: 'GET /api/devices/enrollment-keys', table: 'enrollment_keys', fingerprint: '42b23c1305', category: 'admin-summary', reason: 'Members get their own keys; only owners and admins see the org\'s, never the key or hash.', mustContain: 'isManager(session.role)' },
  { file: 'routes/enrollment-keys.ts', functionName: 'DELETE /api/devices/enrollment-keys/:id', table: 'enrollment_keys', fingerprint: 'dd8b5a2b0d', category: 'post-check', reason: 'The next check refuses anyone who neither created the key nor manages the org.', mustContain: 'row.created_by !== session.user.id' },
  { file: 'routes/pair-claim.ts', functionName: 'POST PAIRING_CLAIM_PATH', table: 'memberships', fingerprint: 'e7b97a7028', category: 'existence-or-lock', reason: 'Re-verifies at claim time that the credential\'s creator is still a member of its org.' },

  // desktop browser sign-in (#162)
  { file: 'routes/desktop-signin.ts', functionName: 'POST /api/auth/desktop/code', table: 'desktop_signin_codes', fingerprint: '0ced7be593', category: 'maintenance', reason: 'Prunes expired one-time codes for everyone; no row is read or returned.' },

  { file: 'routes/pair-claim.ts', functionName: 'POST PAIRING_CLAIM_PATH', table: 'devices', fingerprint: '91422b3cb5', category: 'existence-or-lock', reason: 'Re-pairing finds and updates only the claim creator\'s own device in its org.' },
  { file: 'routes/pair-claim.ts', functionName: 'POST PAIRING_CLAIM_PATH', table: 'devices', fingerprint: 'fc5f85a207', category: 'existence-or-lock', reason: 'Re-pairing finds and updates only the claim creator\'s own device in its org.' },

  // routes/diagnostics.ts
  { file: 'routes/diagnostics.ts', functionName: 'GET /api/org/diagnostics', table: 'devices', fingerprint: 'dff48c5864', category: 'admin-aggregate', reason: 'Secret-free counts for org or instance admins; no device is named.' },

  // routes/instance-admins.ts
  { file: 'routes/instance-admins.ts', functionName: 'DELETE ${ADMIN_ADMINS_PATH}/:userId', table: 'users', fingerprint: 'f5c4ff7d60', category: 'admin-summary', reason: 'An instance admin naming the account whose seat they are revoking.' },
  { file: 'routes/instance-admins.ts', functionName: 'resolveTargetUser', table: 'users', fingerprint: 'f5c4ff7d60', category: 'admin-summary', reason: 'An instance admin naming the account to grant or revoke, by id or email.' },
  { file: 'routes/instance-admins.ts', functionName: 'resolveTargetUser', table: 'users', fingerprint: '2fd5d81200', category: 'admin-summary', reason: 'An instance admin naming the account to grant or revoke, by id or email.' },

  // routes/mcp.ts
  { file: 'routes/mcp.ts', functionName: 'validateOrgPermitDeviceIds', table: 'devices', fingerprint: 'f73dab58f4', category: 'existence-or-lock', reason: 'Admin permit-assignment check verifying every requested deviceId exists as an open-terminal device in the admin\'s org; returns no device metadata.' },
  { file: 'routes/mcp.ts', functionName: 'loadServerPermittedDeviceIds', table: 'mcp_server_device_permits', fingerprint: 'cebad2db8c', category: 'admin-summary', reason: 'Reads the full permitted device ID list for one org MCP server exclusively inside owner/admin mutation routes (requireMcpManager).' },
  { file: 'routes/mcp.ts', functionName: 'applyMcpDevicePermitsInTx', table: 'mcp_server_device_permits', fingerprint: 'a48fa52dcf', category: 'maintenance', reason: 'Org-admin permit update replaces device permits for one org MCP server inside the org-locked transaction.' },
  { file: 'routes/mcp.ts', functionName: 'applyMcpDevicePermitsInTx', table: 'device_mcp_selections', fingerprint: 'b308d94904', category: 'maintenance', reason: 'Org-admin permit revocation removes the revoked server from unpermitted devices\' MCP selections in that org.' },
  { file: 'routes/mcp.ts', functionName: 'applyMcpDevicePermitsInTx', table: 'device_mcp_servers', fingerprint: '7f8e46bf8f', category: 'maintenance', reason: 'Org-admin permit revocation finds delivered copies on unpermitted devices in that org so they are flagged stale and stripped.' },
  { file: 'routes/mcp.ts', functionName: 'GET /api/mcp/servers', table: 'mcp_server_device_permits', fingerprint: '5348bccbec', category: 'admin-summary', reason: 'Admin branch returns all permitted device IDs in the org; non-admin branch filters strictly to devices owned by session.user.id.', mustContain: 'session.role' },
  { file: 'routes/mcp.ts', functionName: 'GET /api/mcp/permit-devices', table: 'devices', fingerprint: '98e45aa633', category: 'admin-summary', reason: 'Owner/admin-only permit picker lists open-terminal devices in the org without exposing connection config or tokens.', mustContain: 'requireMcpManager' },
  { file: 'routes/mcp.ts', functionName: 'GET /api/mcp/permit-devices', table: 'users', fingerprint: '98e45aa633', category: 'admin-summary', reason: 'Owner/admin-only permit picker joins owner display name and email for org devices.', mustContain: 'requireMcpManager' },
  { file: 'routes/mcp.ts', functionName: 'mcpDeliveryRevokedReason', table: 'user_mcp_credentials', fingerprint: 'b9026f87e8', category: 'post-check', reason: 'Checks whether the device owner\'s MCP credential is still present during device delivery reconciliation.' },
  { file: 'routes/mcp.ts', functionName: 'reconcileDeviceMcpServers', table: 'user_mcp_credentials', fingerprint: '08be1de81b', category: 'post-check', reason: 'Loads the device owner\'s MCP credentials during owner-triggered or run-start device reconciliation.' },
  { file: 'routes/mcp.ts', functionName: 'PUT /api/mcp/servers/:name', table: 'user_mcp_credentials', fingerprint: '46ea9ffc59', category: 'maintenance', reason: 'Org-admin MCP target change invalidates all members\' personal credentials pinned to the old server definition.' },
  { file: 'routes/mcp.ts', functionName: 'PUT /api/mcp/servers/:name/bundle', table: 'user_mcp_credentials', fingerprint: '46ea9ffc59', category: 'maintenance', reason: 'Org-admin .mcpb bundle replacement invalidates all members\' personal credentials pinned to the previous bundle code.' },
  { file: 'routes/mcp.ts', functionName: 'DELETE /api/mcp/servers/:name/bundle', table: 'user_mcp_credentials', fingerprint: '46ea9ffc59', category: 'maintenance', reason: 'Org-admin .mcpb bundle deletion invalidates all members\' personal credentials pinned to the removed bundle.' },
  { file: 'routes/mcp.ts', functionName: 'markMcpDeliveryStale', table: 'device_mcp_servers', fingerprint: '3a658122fe', category: 'maintenance', reason: 'Flags one device\'s MCP delivery row stale during admin revocation or sync failure; returns nothing to callers.' },
  { file: 'routes/mcp.ts', functionName: 'markMcpDeliveriesRevoked', table: 'devices', fingerprint: '9f7a01e67a', category: 'maintenance', reason: 'Marks delivered copies of a changed/disabled org MCP server revoked across the org in the transaction.' },
  { file: 'routes/mcp.ts', functionName: 'markMcpDeliveriesRevoked', table: 'device_mcp_servers', fingerprint: '9f7a01e67a', category: 'maintenance', reason: 'Marks delivered copies of a changed/disabled org MCP server revoked across the org in the transaction.' },
  { file: 'routes/mcp.ts', functionName: 'stripDeliveredMcpServerEverywhere', table: 'device_mcp_servers', fingerprint: 'e135804e01', category: 'maintenance', reason: 'Disabling a server strips its delivered copies from every reachable device in the org, including other members\' — that reach is the point, and the admin gets outcomes rather than device access.' },
  { file: 'routes/mcp.ts', functionName: 'stripDeliveredMcpServerEverywhere', table: 'devices', fingerprint: 'e135804e01', category: 'maintenance', reason: 'Disabling a server strips its delivered copies from every reachable device in the org, including other members\' — that reach is the point, and the admin gets outcomes rather than device access.' },
  { file: 'routes/mcp.ts', functionName: 'stripDeliveredMcpServerEverywhere', table: 'device_mcp_servers', fingerprint: '4c5b4aabd8', category: 'maintenance', reason: 'Deletes legacy local-device MCP delivery rows during org-admin server stripping.' },
  { file: 'routes/mcp.ts', functionName: 'stripDeliveredMcpServerEverywhere', table: 'device_mcp_servers', fingerprint: 'a0dd8e1662', category: 'maintenance', reason: 'Deletes an open-terminal MCP delivery row after confirming removal on the device.' },

  // routes/members.ts
  { file: 'routes/members.ts', functionName: 'issueMemberRecovery', table: 'memberships', fingerprint: 'effc6435ba', category: 'admin-summary', reason: 'An org admin checking whether the member they are recovering belongs anywhere else, before issuing a hold.' },
  { file: 'routes/members.ts', functionName: 'assertRemovableInstanceAdmin', table: 'instance_admins', fingerprint: '85d6f77f51', category: 'existence-or-lock', reason: 'Counting instance admins so the last one can\'t be removed.' },
  { file: 'routes/members.ts', functionName: 'assertRemovableInstanceAdmin', table: 'memberships', fingerprint: '85d6f77f51', category: 'existence-or-lock', reason: 'Counting instance admins so the last one can\'t be removed.' },

  // routes/org-governance.ts
  { file: 'routes/org-governance.ts', functionName: 'PUT /api/org/governance', table: 'sessions', fingerprint: '1a0fe7f1c7', category: 'maintenance', reason: 'Enabling SSO-only login revokes non-OIDC sessions for members of the admin\'s org who are not SSO-blocked.' },

  // routes/org-skills.ts
  { file: 'routes/org-skills.ts', functionName: 'DELETE /api/org/skills/:slug', table: 'devices', fingerprint: '537926a6f4', category: 'maintenance', reason: 'Org-admin skill deletion prunes tracking rows for non-open-terminal devices in that org.', mustContain: 'requireAdminRole' },
  { file: 'routes/org-skills.ts', functionName: 'DELETE /api/org/skills/:slug', table: 'device_org_skills', fingerprint: '537926a6f4', category: 'maintenance', reason: 'Org-admin skill deletion prunes tracking rows for non-open-terminal devices in that org.', mustContain: 'requireAdminRole' },

  // routes/projects.ts
  { file: 'routes/projects.ts', functionName: 'findProjectRow', table: 'chat_attachments', fingerprint: '2649ca6b5a', category: 'org-wide-by-design', reason: 'File count of one project, read only after findProjectAccess allowed it.', mustContain: 'if (!access) return null' },
  { file: 'routes/projects.ts', functionName: 'GET /api/projects', table: 'chat_attachments', fingerprint: 'de46875e27', category: 'org-wide-by-design', reason: 'File counts of the projects loadProjectAccess returned for the caller.', mustContain: 'loadProjectAccess(db, session.user.id)' },
  { file: 'routes/projects.ts', functionName: 'DELETE /api/projects/:id', table: 'conversations', fingerprint: '5e2e7d0139', category: 'org-wide-by-design', reason: 'Deleting an org project unassigns project_id on all conversations in that org project without exposing chat content.' },

  // routes/provision.ts
  { file: 'routes/provision.ts', functionName: 'POST WORKSPACE_PROVISION_SHARED_PATH', table: 'workspaces', fingerprint: 'cc94991c6c', category: 'existence-or-lock', reason: 'Whether the org already has its one shared managed workspace; the route needs an admin first.' },
  { file: 'routes/provision.ts', functionName: 'loadWorkspaceRow', table: 'workspaces', fingerprint: '9aee357c49', category: 'post-check', reason: 'Post-check helper: every caller is verified by POST_CHECK_CALLERS to enforce canManageLifecycle or admin role.' },

  // routes/scim.ts & scim.ts
  { file: 'routes/scim.ts', functionName: 'isInstanceAdmin', table: 'instance_admins', fingerprint: '6e1068ebd9', category: 'existence-or-lock', reason: 'SCIM provisioning checks whether a target user holds an instance-admin seat before deprovisioning; boolean only.' },
  { file: 'routes/scim.ts', functionName: 'fetchScimUserRow', table: 'users', fingerprint: '8daac0306d', category: 'admin-summary', reason: 'SCIM bearer-authenticated read of a target user linked to the token\'s org.' },
  { file: 'routes/scim.ts', functionName: 'applyScimUserUpdate', table: 'users', fingerprint: 'a8f7f7067d', category: 'existence-or-lock', reason: 'A SCIM token checking an email isn\'t already taken by another account; only the collision comes back.' },
  { file: 'routes/scim.ts', functionName: 'applyScimUserUpdate', table: 'users', fingerprint: '6ee24d2977', category: 'admin-summary', reason: 'SCIM bearer-authenticated update reads the target user already verified as linked to the token\'s org.' },
  { file: 'routes/scim.ts', functionName: 'applyScimUserUpdate', table: 'memberships', fingerprint: '6a4d50ad8d', category: 'admin-summary', reason: 'SCIM bearer-authenticated update reads the target user\'s membership in the token\'s org.' },
  { file: 'routes/scim.ts', functionName: 'applyScimUserUpdate', table: 'user_totp', fingerprint: 'a92bf298df', category: 'existence-or-lock', reason: 'SCIM update checks TOTP state for a target user in the token\'s org.' },
  { file: 'routes/scim.ts', functionName: 'applyScimUserUpdate', table: 'users', fingerprint: 'e24dc0e4fd', category: 'admin-summary', reason: 'SCIM bearer-authenticated update writes email/name for a target user already verified as linked to the token\'s org.' },
  { file: 'routes/scim.ts', functionName: 'applyScimUserUpdate', table: 'account_recoveries', fingerprint: '56a1c8f37a', category: 'admin-summary', reason: 'SCIM email change clears pending account recovery holds issued against the old address.' },
  { file: 'routes/scim.ts', functionName: 'GET /api/scim/v2/Users', table: 'users', fingerprint: 'da822fb8bc', category: 'admin-summary', reason: 'SCIM bearer-authenticated user list joined to scim_user_links/memberships in the token\'s org.' },
  { file: 'routes/scim.ts', functionName: 'POST /api/scim/v2/Users', table: 'users', fingerprint: '16d35b8375', category: 'pre-auth-lookup', reason: 'A SCIM token matching a person by email before deciding whether this org may claim them; provenance guards do that deciding.' },
  { file: 'routes/scim.ts', functionName: 'POST /api/scim/v2/Users', table: 'memberships', fingerprint: '6a4d50ad8d', category: 'admin-summary', reason: 'SCIM provisioning checks existing membership in the token\'s org before claiming/linking.' },
  { file: 'routes/scim.ts', functionName: 'PUT /api/scim/v2/Groups/:id', table: 'scim_groups', fingerprint: 'f09d0998ea', category: 'derived-row', reason: 'Re-reading a group the SCIM token just created or updated in its own org, by that row\'s id.' },
  { file: 'routes/scim.ts', functionName: 'PATCH /api/scim/v2/Groups/:id', table: 'scim_groups', fingerprint: 'f09d0998ea', category: 'derived-row', reason: 'Re-reading a group the SCIM token just created or updated in its own org, by that row\'s id.' },
  { file: 'scim.ts', functionName: 'isSoleOrgOwner', table: 'memberships', fingerprint: 'e7b97a7028', category: 'existence-or-lock', reason: 'SCIM deprovisioning guard checks whether the target user is the sole owner of the token\'s org; boolean only.' },
  { file: 'scim.ts', functionName: 'isSoleOrgOwner', table: 'memberships', fingerprint: '98256bb2cf', category: 'existence-or-lock', reason: 'SCIM deprovisioning guard counts org owners to prevent orphaning the org; boolean only.' },

  // routes/system.ts
  { file: 'routes/system.ts', functionName: 'selectManagedWorkspaces', table: 'workspaces', fingerprint: 'dc38683cc1', category: 'maintenance', reason: 'An instance-admin system update recreating managed containers across orgs; external links are never selected.' },

  // routes/workspaces.ts
  { file: 'routes/workspaces.ts', functionName: 'loadOpenableWorkspace', table: 'workspaces', fingerprint: 'fca4b13c8c', category: 'admin-summary', reason: 'The admin branch of a visibility rule whose member branch is owner-or-shared in SQL.', mustContain: 'isOrgAdmin(session.role)' },
  { file: 'routes/workspaces.ts', functionName: 'GET /api/workspaces', table: 'workspaces', fingerprint: '5fb303012d', category: 'admin-summary', reason: 'Admins administer the org registry; the member branch beside it is owner-or-shared in SQL.', mustContain: 'isOrgAdmin(session.role)' },
  { file: 'routes/workspaces.ts', functionName: 'loadWorkspaceForWrite', table: 'workspaces', fingerprint: '9aee357c49', category: 'post-check', reason: 'The next line refuses anyone who neither owns the workspace nor administers the org.', mustContain: 'canWriteWorkspace' },
  { file: 'routes/workspaces.ts', functionName: 'PUT /api/workspaces/:id', table: 'workspaces', fingerprint: '506bcada6d', category: 'post-check', reason: 'Updates the workspace returned by loadWorkspaceForWrite, which enforces owner-or-admin write permission.', mustContain: 'loadWorkspaceForWrite' },
  { file: 'routes/workspaces.ts', functionName: 'DELETE /api/workspaces/:id', table: 'workspaces', fingerprint: 'bb0c66cc46', category: 'post-check', reason: 'Deletes the workspace returned by loadWorkspaceForWrite, which enforces owner-or-admin write permission.', mustContain: 'loadWorkspaceForWrite' },

  // scheduled-tasks.ts
  { file: 'scheduled-tasks.ts', functionName: 'reconcileScheduledTaskRuns', table: 'scheduled_task_runs', fingerprint: 'b807e3b19b', category: 'maintenance', reason: 'Repairing task runs a restart orphaned; history reaches owners only through their own task.' },
  { file: 'scheduled-tasks.ts', functionName: 'reconcileScheduledTaskRuns', table: 'scheduled_task_runs', fingerprint: 'd7e1cd46f1', category: 'maintenance', reason: 'Repairing task runs a restart orphaned; history reaches owners only through their own task.' },
  { file: 'scheduled-tasks.ts', functionName: 'reconcileScheduledTaskRuns', table: 'finished_runs', fingerprint: '40aa404d83', category: 'maintenance', reason: 'Repairing task runs a restart orphaned; history reaches owners only through their own task.' },
  { file: 'scheduled-tasks.ts', functionName: 'completeHistoryRow', table: 'scheduled_tasks', fingerprint: '4c45acee40', category: 'maintenance', reason: 'Scheduler finalizing a task run row updates and reads back the task\'s own history.' },
  { file: 'scheduled-tasks.ts', functionName: 'completeHistoryRow', table: 'scheduled_task_runs', fingerprint: '8d8514b12a', category: 'maintenance', reason: 'Scheduler finalizing a task run row it started earlier.' },
  { file: 'scheduled-tasks.ts', functionName: 'completeHistoryRow', table: 'scheduled_tasks', fingerprint: 'db1ff20ebd', category: 'maintenance', reason: 'Scheduler updating last_run status/timestamp on the scheduled task it just executed.' },
  { file: 'scheduled-tasks.ts', functionName: 'fireDueScheduledTasks', table: 'scheduled_tasks', fingerprint: 'b4afc7293f', category: 'maintenance', reason: 'The scheduler finding due tasks across the instance; each fire runs as the task owner and re-checks membership, device and quota.' },
  { file: 'scheduled-tasks.ts', functionName: 'reloadScheduledTaskForRetry', table: 'scheduled_tasks', fingerprint: '43345a4428', category: 'maintenance', reason: 'Background retry scheduler reloads the task scoped to its recorded org_id and user_id before re-firing.' },
  { file: 'scheduled-tasks.ts', functionName: 'fireScheduledTask', table: 'users', fingerprint: 'b7b9987703', category: 'maintenance', reason: 'Background scheduled task fire looks up the task owner display name for the run actor.' },

  // settings.ts
  { file: 'settings.ts', functionName: 'isInstanceAdmin', table: 'instance_admins', fingerprint: '6e1068ebd9', category: 'existence-or-lock', reason: 'Checks whether a given user id holds an instance-admin seat; returns boolean only.' },
  { file: 'settings.ts', functionName: 'grantInstanceAdmin', table: 'users', fingerprint: 'f9e53a7461', category: 'admin-summary', reason: 'Instance-admin seat grant verifies the target user exists before granting.' },
  { file: 'settings.ts', functionName: 'listInstanceAdminIds', table: 'instance_admins', fingerprint: 'ef173d4e7b', category: 'admin-summary', reason: 'The instance-admin seats, for instance admins and the guards that protect them.' },
  { file: 'settings.ts', functionName: 'listInstanceAdmins', table: 'instance_admins', fingerprint: 'e10709b98c', category: 'admin-summary', reason: 'Instance admins seeing who else holds a seat.' },
  { file: 'settings.ts', functionName: 'listInstanceAdmins', table: 'users', fingerprint: 'e10709b98c', category: 'admin-summary', reason: 'Instance admins seeing who else holds a seat.' },
  { file: 'settings.ts', functionName: 'revokeInstanceAdmin', table: 'instance_admins', fingerprint: '6e1068ebd9', category: 'existence-or-lock', reason: 'Checks whether the target user currently holds an instance-admin seat before revoking.' },
  { file: 'settings.ts', functionName: 'revokeInstanceAdmin', table: 'instance_admins', fingerprint: 'a255d35b77', category: 'existence-or-lock', reason: 'Counting seats so revocation can\'t leave the instance with none.' },
  { file: 'settings.ts', functionName: 'revokeInstanceAdmin', table: 'instance_admins', fingerprint: '2ce0acab74', category: 'admin-summary', reason: 'Instance-admin seat revocation removes the target user\'s seat after verifying another admin remains.' },
  { file: 'settings.ts', functionName: 'transferInstanceAdmin', table: 'users', fingerprint: 'f9e53a7461', category: 'existence-or-lock', reason: 'Existence checks inside an instance-admin transfer.' },
  { file: 'settings.ts', functionName: 'ensureFirstInstanceAdmin', table: 'instance_admins', fingerprint: '9297383a02', category: 'existence-or-lock', reason: 'Whether a first instance admin exists yet, at bootstrap.' },

  // sso-readiness.ts
  { file: 'sso-readiness.ts', functionName: 'ssoPathBlockedForUser', table: 'oidc_identities', fingerprint: 'a03fe85ec3', category: 'admin-summary', reason: 'Org admin SSO-readiness check verifies whether a member has an OIDC identity before enforcing SSO-only.' },
  { file: 'sso-readiness.ts', functionName: 'ssoPathBlockedForUser', table: 'users', fingerprint: 'a03fe85ec3', category: 'admin-summary', reason: 'Org admin SSO-readiness check verifies whether a member has an OIDC identity before enforcing SSO-only.' },

  // totp.ts
  { file: 'totp.ts', functionName: 'getUserTotpRow', table: 'user_totp', fingerprint: '0c0ae89b73', category: 'pre-auth-lookup', reason: 'Reads a user\'s TOTP configuration during pre-auth 2FA verification or authenticated account TOTP management.' },
  { file: 'totp.ts', functionName: 'reserveTotpAttempt', table: 'user_totp_attempts', fingerprint: '5995c452be', category: 'pre-auth-lookup', reason: 'Pre-auth 2FA rate limiter reserves a verification attempt on the signing-in user\'s TOTP attempt counter.' },
  { file: 'totp.ts', functionName: 'clearTotpAttempts', table: 'user_totp_attempts', fingerprint: 'db436f0bfc', category: 'pre-auth-lookup', reason: 'Resets the TOTP attempt counter after successful 2FA verification or account management action.' },
  { file: 'totp.ts', functionName: 'deleteOidcTotpChallenges', table: 'oidc_totp_challenges', fingerprint: '658327bb99', category: 'maintenance', reason: 'Deletes pending OIDC TOTP challenges for a user after email/credential change or offboarding.' },
  { file: 'totp.ts', functionName: 'deleteOidcTotpChallenges', table: 'oidc_totp_challenges', fingerprint: '5feb4ec607', category: 'maintenance', reason: 'Deletes expired OIDC TOTP challenges during challenge cleanup.' },
  { file: 'totp.ts', functionName: 'verifyAndConsumeUserTotp', table: 'user_totp', fingerprint: '934a75aed5', category: 'pre-auth-lookup', reason: 'CAS update consuming a verified TOTP step bound to the current secret_ciphertext during 2FA verification.' },
  { file: 'totp.ts', functionName: 'verifyAndConsumeUserTotp', table: 'user_totp', fingerprint: 'a0d29c923c', category: 'pre-auth-lookup', reason: 'CAS update consuming a single-use recovery code bound to the current secret_ciphertext during 2FA verification.' },

  // usage-quota.ts
  { file: 'usage-quota.ts', functionName: 'sumUsedTokens', table: 'usage_events', fingerprint: '930f267c7d', category: 'admin-aggregate', reason: 'Quota accounting sums the org, because the limit governs the org; a sum is all that comes back.' },

  // usage-summary.ts
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'usage_events', fingerprint: '20ece31215', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'conversations', fingerprint: '20ece31215', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'usage_events', fingerprint: 'a2f2a71e9d', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'conversations', fingerprint: 'a2f2a71e9d', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'usage_events', fingerprint: '88d7c41f33', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'conversations', fingerprint: '88d7c41f33', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'devices', fingerprint: '88d7c41f33', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'usage_events', fingerprint: '15969a906f', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'conversations', fingerprint: '15969a906f', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'users', fingerprint: '15969a906f', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'usage_events', fingerprint: '78bbfb182c', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },
  { file: 'usage-summary.ts', functionName: 'getUsageSummary', table: 'conversations', fingerprint: '78bbfb182c', category: 'admin-aggregate', reason: 'Usage aggregates. The self filter for non-admins is a conditional clause, so the guard rightly judges the weakest shape: an admin seeing org totals, with device and user names only as breakdown labels.', mustContain: 'scope.isOrgAdmin' },

  // member-cleanup.ts, oauth-connectors.ts, routes/pending-slices.ts & web-search.ts (schema v50–v52)
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'oauth_user_connections', fingerprint: 'cce3ee1fcc', category: 'maintenance', reason: 'Offboarding deletes all sealed per-user OAuth connector tokens belonging to the removed member.' },
  { file: 'oauth-connectors.ts', functionName: 'beginOAuthConnectDb', table: 'oauth_pending_states', fingerprint: '3c1813dc53', category: 'maintenance', reason: 'Prunes expired single-use OAuth PKCE state rows before creating a new state.' },
  { file: 'oauth-connectors.ts', functionName: 'consumeOAuthStateDb', table: 'oauth_pending_states', fingerprint: 'b8f4689702', category: 'derived-row', reason: 'Atomically consumes a single-use SHA-256-hashed OAuth state (including app_identity_hash) and verifies org/user match.' },
  { file: 'oauth-connectors.ts', functionName: 'getFreshOAuthAccessToken', table: 'oauth_user_connections', fingerprint: 'afc41a7515', category: 'derived-row', reason: 'Internal helper called with authorized (orgId, appId, userId) to read the caller\'s own sealed OAuth connection.' },
  { file: 'oauth-connectors.ts', functionName: 'getFreshOAuthAccessToken', table: 'oauth_user_connections', fingerprint: 'e43c2f1bf8', category: 'derived-row', reason: 'Internal helper updates the caller\'s own sealed OAuth tokens after refresh.' },
  { file: 'routes/oauth-connectors.ts', functionName: 'PUT /api/oauth-connectors/apps/:id', table: 'oauth_user_connections', fingerprint: '583c336c43', category: 'maintenance', reason: 'Org admin editing identity endpoints/client_id/mcp_url/scopes invalidates all user connections for that app to prevent token harvesting (#107).' },
  { file: 'routes/oauth-connectors.ts', functionName: 'PUT /api/oauth-connectors/apps/:id', table: 'oauth_pending_states', fingerprint: 'e7e8aa85d8', category: 'maintenance', reason: 'Org admin editing identity fields or disabling an OAuth app purges in-flight PKCE states for that app in this org.' },
  { file: 'routes/oauth-connectors.ts', functionName: 'POST /api/oauth-connectors/register-mcp', table: 'oauth_user_connections', fingerprint: '583c336c43', category: 'maintenance', reason: 'Org admin re-registering an existing Remote MCP OAuth app via DCR with changed identity invalidates all user connections for that app in this org.', mustContain: "session.role !== 'owner' && session.role !== 'admin'" },
  { file: 'routes/oauth-connectors.ts', functionName: 'POST /api/oauth-connectors/register-mcp', table: 'oauth_pending_states', fingerprint: 'e7e8aa85d8', category: 'maintenance', reason: 'Org admin re-registering an existing Remote MCP OAuth app via DCR with changed identity purges in-flight PKCE states for that app in this org.', mustContain: "session.role !== 'owner' && session.role !== 'admin'" },
  { file: 'routes/oauth-connectors.ts', functionName: 'DELETE /api/oauth-connectors/apps/:id/connections/:userId', table: 'oauth_user_connections', fingerprint: '9c6e0b7875', category: 'maintenance', reason: 'Org owner/admin disconnect-only endpoint deletes the target member\'s OAuth connection in this org without reading tokens (#114).', mustContain: "session.role !== 'owner' && session.role !== 'admin'" },
  { file: 'routes/pending-slices.ts', functionName: 'POST /api/assistants', table: 'assistants', fingerprint: '07fab71b98', category: 'admin-aggregate', reason: 'Counts org-shared assistants (is_org_shared = 1) in this org behind an org owner/admin gate to enforce the per-org cap.', mustContain: "session.role !== 'owner' && session.role !== 'admin'" },
  { file: 'routes/pending-slices.ts', functionName: 'DELETE /api/assistants/:id', table: 'assistants', fingerprint: '7675fceb82', category: 'admin-summary', reason: 'Org owner/admin branch deletes either the caller\'s own assistant or an org-shared template (is_org_shared = 1) in this org; non-admins run the owner-only branch.', mustContain: "session.role === 'owner' || session.role === 'admin'" },
  { file: 'web-search.ts', functionName: 'checkAndConsumeWebSearchQuotaDb', table: 'web_search_daily_quotas', fingerprint: '2ce13f4395', category: 'maintenance', reason: 'Opportunistically prunes daily web-search quota rows older than 7 days (#119).' },
  { file: 'web-search.ts', functionName: 'checkAndConsumeWebSearchQuotaDb', table: 'web_search_daily_quotas', fingerprint: '34034942c1', category: 'admin-aggregate', reason: 'Atomic org-wide daily web-search ceiling check summing counts for (org_id, day_key) inside a locked transaction (#119).' },

  // schema v53: hub-terminated connector MCP proxy & per-member monthly quotas
  { file: 'activepieces.ts', functionName: 'loadActivepiecesOrgConfig', table: 'activepieces_org_config', fingerprint: 'b29fe0371e', category: 'derived-row', reason: 'Loads org Activepieces config using orgId from an authenticated session or a verified run-scoped connector grant.' },
  { file: 'activepieces.ts', functionName: 'loadUserActivepiecesConnectionRow', table: 'user_activepieces_connections', fingerprint: '259a0700c8', category: 'derived-row', reason: 'Loads the caller\'s own Activepieces connection using (orgId, userId) from an authenticated session or a verified run-scoped connector grant.' },
  { file: 'legal-acceptance.ts', functionName: 'hasAcceptedCurrentTerms', table: 'legal_acceptances', fingerprint: 'a2fc869af4', category: 'existence-or-lock', reason: 'Checks whether the session or run-scoped grant owner has accepted the current terms; returns boolean only.' },
  { file: 'routes/connector-mcp-proxy.ts', functionName: 'loadConnectorOAuthAppRow', table: 'oauth_connector_apps', fingerprint: 'ec64a55311', category: 'derived-row', reason: 'Loads the enabled org OAuth connector app referenced by a verified run-scoped connector grant.' },
  { file: 'routes/connector-mcp-proxy.ts', functionName: 'runLiveConnectorChecks', table: 'memberships', fingerprint: 'e7b97a7028', category: 'existence-or-lock', reason: 'Re-verifies active workspace membership for the verified connector grant owner on every MCP call.' },
  { file: 'routes/connector-mcp-proxy.ts', functionName: 'runLiveConnectorChecks', table: 'conversations', fingerprint: '663dd83f72', category: 'post-check', reason: 'Re-verifies conversation ownership, plan_mode, enabled_connectors_json, and enabled_mcp_servers_json for the verified connector grant.', mustContain: 'grant.userId' },
  { file: 'routes/quota.ts', functionName: 'GET /api/usage/member-quotas', table: 'usage_events', fingerprint: 'd48f5386fc', category: 'admin-aggregate', reason: 'Org owner/admin aggregate summing current-month tokens per member across the admin\'s org.', mustContain: "session.role !== 'owner' && session.role !== 'admin'" },
  { file: 'routes/quota.ts', functionName: 'PUT /api/usage/member-quotas/:userId', table: 'usage_events', fingerprint: '57b3fa1063', category: 'admin-aggregate', reason: 'Org owner/admin aggregate summing current-month tokens for the updated member inside the admin\'s org.', mustContain: "session.role !== 'owner' && session.role !== 'admin'" },

  // schema v54 & v74: org-shared models & hub-terminated OpenAI-compatible proxy (direct + tunneled)
  { file: 'routes/shared-models.ts', functionName: 'authorizeLiveSharedModelProxyRequest', table: 'memberships', fingerprint: 'e7b97a7028', category: 'existence-or-lock', reason: 'Re-verifies active workspace membership for the verified run-scoped shared-model proxy grant owner on every proxy request.' },
  { file: 'routes/shared-models.ts', functionName: 'PUT /api/shared-models/:slug', table: 'org_shared_models', fingerprint: 'bd0f7d2f57', category: 'org-wide-by-design', reason: 'Org owner/admin counts org_shared_models in their org to enforce MAX_SHARED_MODELS_PER_ORG.' },
  { file: 'routes/shared-models.ts', functionName: 'PUT /api/shared-models/:slug', table: 'org_shared_models', fingerprint: '4931aebb9a', category: 'post-check', reason: 'Org owner/admin updates an org_shared_models row after resolveSourceDeviceForSave verifies source_device_id ownership.' },
  { file: 'routes/shared-models.ts', functionName: 'DELETE /api/shared-models/:slug', table: 'org_shared_models', fingerprint: '6532ceb6e0', category: 'org-wide-by-design', reason: 'Org owner/admin deletes an org_shared_models endpoint in their org.' },
  { file: 'routes/shared-models.ts', functionName: 'POST /api/shared-models/:slug/discover', table: 'org_shared_models', fingerprint: '29e44ae6b5', category: 'org-wide-by-design', reason: 'Org owner/admin updates discovered models_json on an org_shared_models endpoint in their org.' },
  { file: 'routes/shared-models.ts', functionName: 'DELETE /api/org/groups/:id', table: 'org_shared_models', fingerprint: 'fe94100c1b', category: 'org-wide-by-design', reason: 'Org owner/admin scrubs a deleted workspace group id from allowed_group_ids_json across the org\'s shared models.' },
  { file: 'shared-models.ts', functionName: 'loadOrgSharedModels', table: 'org_shared_models', fingerprint: 'aec74a0ca1', category: 'org-wide-by-design', reason: 'Loads org_shared_models for the org; callers filter by org-admin role or live group visibility via isUserAuthorizedForSharedModel.' },
  { file: 'shared-models.ts', functionName: 'loadOrgSharedModelBySlug', table: 'org_shared_models', fingerprint: '3278cd91f7', category: 'derived-row', reason: 'Internal helper loading one org-shared model endpoint by (orgId, slug) from an authenticated session or verified run-scoped proxy grant.' },
  { file: 'shared-models.ts', functionName: 'listUserGroupIds', table: 'scim_group_members', fingerprint: 'e40cea51b7', category: 'derived-row', reason: 'Internal helper loading group memberships for an authenticated session user or verified run-scoped proxy grant owner to enforce shared-model visibility.' },
  { file: 'shared-models-tunnel.ts', functionName: 'loadSourceDeviceRow', table: 'devices', fingerprint: 'ff76cdcb72', category: 'post-check', reason: 'Loads one org-scoped source device row for shared-model owner enforcement (owner_user_id === userId on create/edit), live status display, or authorized proxy dispatch.' },

  // schema v55: Chrome extension browser bridge tokens & run-scoped MCP server
  { file: 'member-cleanup.ts', functionName: 'cleanupOrgMemberData', table: 'browser_extension_tokens', fingerprint: '70315e5a01', category: 'maintenance', reason: 'Offboarding revokes all live Chrome extension pairing tokens belonging to the removed member in this org.' },
  { file: 'routes/browser-bridge.ts', functionName: 'runLiveBrowserBridgeChecks', table: 'memberships', fingerprint: 'e7b97a7028', category: 'existence-or-lock', reason: 'Re-verifies active workspace membership for the verified run-scoped Chrome bridge grant owner on every MCP call.' },
  { file: 'routes/browser-bridge.ts', functionName: 'runLiveBrowserBridgeChecks', table: 'conversations', fingerprint: 'dfc0d3f97e', category: 'post-check', reason: 'Re-verifies conversation ownership, plan_mode, archived state, and live browser_bridge opt-in for the verified Chrome bridge grant.', mustContain: 'conversation.user_id !== grant.userId' },
  { file: 'routes/browser-bridge.ts', functionName: 'POST /api/browser-bridge/extension/heartbeat', table: 'browser_extension_tokens', fingerprint: '50e85292e9', category: 'derived-row', reason: 'Updates last_seen_at only on the exact token row authenticated by authenticateBrowserExtensionBearer.', mustContain: 'authenticateBrowserExtensionBearer' },

  // code tools
  { file: 'routes/code-tools.ts', functionName: 'insideWorkspace', table: 'devices', fingerprint: '70d81eca21', category: 'post-check', reason: 'Reads the sandbox folder of the device requireWritableDevice just admitted through loadDeviceForUse, by that row\'s own id and org.', mustContain: 'device.org_id' },

  // built-in Agent Browser run-scoped MCP grant check
  { file: 'routes/agent-browser.ts', functionName: 'runLiveGrantChecks', table: 'memberships', fingerprint: 'e7b97a7028', category: 'existence-or-lock', reason: 'Re-verifies active workspace membership for the verified run-scoped Agent Browser MCP grant owner on every tool call.' },
  { file: 'routes/agent-browser.ts', functionName: 'runLiveGrantChecks', table: 'conversations', fingerprint: '4d6ef4c8d3', category: 'post-check', reason: 'Re-verifies conversation ownership, live plan_mode, and archived_at for the verified run-scoped Agent Browser MCP grant.', mustContain: 'grant.userId' },

  // outbound reverse-tunnel node pre-auth lookup
  { file: 'routes/node-tunnel.ts', functionName: 'verifyTunnelDeviceAccess', table: 'devices', fingerprint: '54b0720c23', category: 'pre-auth-lookup', reason: 'Pre-auth WebSocket handshake and post-upgrade TOCTOU re-check look up the device row by X-MoreHelm-Device-Id solely to verify the presented Bearer tunnel token against stored tunnelSecretHash via constant-time verifyTunnelSecret.', mustContain: 'verifyTunnelSecret(token, stored.hash)' },
]
