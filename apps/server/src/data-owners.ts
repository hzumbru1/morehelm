/**
 * The data-owners register: one declaration for every table in the schema,
 * saying whose data the table holds and who may read it.
 *
 * This file changes no behaviour. It exists so a test can refuse a schema
 * the register doesn't describe, and so the SQL owner-predicate guard has
 * one reviewed place to learn what "scoped" means for each table instead of
 * guessing from column names. Adding a table therefore forces the questions
 * that matter — whose is it, who may read it, how long does it live, and
 * what does offboarding do with it — into the same diff as the table.
 *
 * The scope variants are deliberately a discriminated union rather than a
 * free-form note. A table that inherits its owner through a parent row
 * can't pretend it carries a user column, and a table whose rows genuinely
 * mix owners (a private prompt beside a project prompt, say) has to say so
 * with `mixed` instead of picking whichever half is more convenient.
 *
 * `offboarding.cleanup` marks the tables `member-cleanup.ts` actually
 * touches, including through the helpers it calls. A test reads that file
 * and checks the two lists against each other in both directions, because
 * offboarding is exactly the code people forget when they add a table.
 * `backup` and `cold` get the same treatment against `TRANSIENT_TABLES`
 * in backup.ts and the cold-archive table list.
 */

/** What removing a member from an org does to this table's rows for them. */
export interface Offboarding {
  kind: 'deleted' | 'disabled' | 'revoked' | 'severed' | 'kept'
  /** The exact behaviour, including the cases the kind alone would hide. */
  note: string
  /** True when member-cleanup.ts (or a helper it calls) writes this table. */
  cleanup: boolean
}

interface Common {
  table: string
  /** Who may read these rows, in one sentence a reviewer can argue with. */
  access: string
  /** How long rows live and what deletes them. */
  retention: string
  offboarding: Offboarding
  /** What a NULL owner column means, when the schema allows one. */
  nullOwner?: string
  /**
   * Explanations for identity, scope, or credential columns that are not
   * listed in `columns` (the table's owner columns). Each entry states why
   * the column does not widen ownership or how the credential is protected.
   */
  explainedColumns?: Record<string, string>
  /** Backup treatment; live credentials never travel in an archive. */
  backup: 'exported' | 'transient' | 'claimed-rows-only'
  /** Cold-archive treatment for conversation history. */
  cold: 'hot' | 'archived' | 'legacy-payload-only' | 'archive-store'
}

export type DataOwner =
  | (Common & { scope: 'instance'; columns: Record<string, never> })
  | (Common & { scope: 'user'; columns: { user: string } })
  | (Common & { scope: 'org'; columns: { org: string } })
  | (Common & { scope: 'org-relation'; columns: { org: string; user: string } })
  | (Common & { scope: 'user-in-org'; columns: { org: string; user: string } })
  | (Common & { scope: 'device'; columns: { org: string; device: string } })
  | (Common & {
      scope: 'parent'
      parentTable: string
      columns: { parent: string; org?: string }
    })
  | (Common & { scope: 'mixed'; columns: Record<string, string> })
  | (Common & { scope: 'transient'; columns: Record<string, string> })

type Rest = Omit<Common, 'table' | 'backup' | 'cold'> & Partial<Pick<Common, 'backup' | 'cold'>>

const base = (table: string, rest: Rest): Common => ({ table, backup: 'exported', cold: 'hot', ...rest })
const instance = (t: string, r: Rest): DataOwner => ({ ...base(t, r), scope: 'instance', columns: {} })
const user = (t: string, userColumn: string, r: Rest): DataOwner =>
  ({ ...base(t, r), scope: 'user', columns: { user: userColumn } })
const org = (t: string, orgColumn: string, r: Rest): DataOwner =>
  ({ ...base(t, r), scope: 'org', columns: { org: orgColumn } })
const orgRelation = (t: string, userColumn: string, r: Rest): DataOwner =>
  ({ ...base(t, r), scope: 'org-relation', columns: { org: 'org_id', user: userColumn } })
const userInOrg = (t: string, userColumn: string, r: Rest): DataOwner =>
  ({ ...base(t, r), scope: 'user-in-org', columns: { org: 'org_id', user: userColumn } })
const device = (t: string, r: Rest): DataOwner =>
  ({ ...base(t, r), scope: 'device', columns: { org: 'org_id', device: 'device_id' } })
const parent = (t: string, parentTable: string, parentColumn: string, orgColumn: string | undefined, r: Rest): DataOwner =>
  ({ ...base(t, r), scope: 'parent', parentTable, columns: { parent: parentColumn, ...(orgColumn ? { org: orgColumn } : {}) } })
const mixed = (t: string, columns: Record<string, string>, r: Rest): DataOwner =>
  ({ ...base(t, r), scope: 'mixed', columns })
const transient = (t: string, columns: Record<string, string>, r: Rest): DataOwner =>
  ({ ...base(t, r), scope: 'transient', columns })

const kept = (note: string): Offboarding => ({ kind: 'kept', note, cleanup: false })
const cleaned = (kind: Offboarding['kind'], note: string): Offboarding => ({ kind, note, cleanup: true })

export const DATA_OWNERS: readonly DataOwner[] = [
  // ---- The instance itself -------------------------------------------------
  instance('schema_migrations', {
    access: 'The hub only; no route serves it beyond an instance-admin version fact.',
    retention: 'One row per applied schema version, kept for the life of the database.',
    offboarding: kept('Instance bookkeeping has no member to offboard.'),
  }),
  instance('instance_settings', {
    access: 'Instance admins, through the settings routes; sealed values never leave in plaintext.',
    retention: 'Until an instance admin changes or clears a setting.',
    offboarding: kept('Instance settings outlive any one membership.'),
  }),

  // ---- A person, across every org ------------------------------------------
  user('users', 'id', {
    access: 'The person themselves; org members see roster facts through a membership join, and instance admins see account summaries.',
    retention: 'For the life of the account; removing a membership never deletes the account.',
    offboarding: kept('Global account rows are deliberately untouched, so one org cannot delete a person from another.'),
    explainedColumns: {
      password_hash: 'Salted password hash verified only during sign-in and password changes; never returned in API responses.',
    },
  }),
  user('sessions', 'user_id', {
    access: 'The holder of the session token, matched by its hash; the account owner may list and revoke their own.',
    retention: 'Thirty days, or until logout, revocation, or a password/TOTP change kills it.',
    offboarding: cleaned('revoked', 'All sessions die only when no membership remains anywhere; a multi-org account keeps signing in elsewhere.'),
    backup: 'transient',
    explainedColumns: {
      token_hash: 'SHA-256 hash of the opaque session cookie; transient and excluded from backups.',
    },
  }),
  user('push_subscriptions', 'user_id', {
    access: 'The subscribed user only; endpoints are delivery credentials, not profile facts.',
    retention: 'Until the user unsubscribes or the push service reports the endpoint gone.',
    offboarding: kept('A device subscription belongs to the account, and notifications are org-scoped at send time.'),
  }),
  user('notification_preferences', 'user_id', {
    access: 'The user themselves.',
    retention: 'For the life of the account.',
    offboarding: kept('Preferences are account-level and harmless without a membership.'),
  }),
  user('oidc_identities', 'user_id', {
    access: 'The sign-in path matching an issuer and subject, plus the user seeing their own link status.',
    retention: 'Until the identity is unlinked or the account goes away.',
    offboarding: kept('An external identity links to the account, not to one org membership.'),
  }),
  user('instance_admins', 'user_id', {
    access: 'Instance admins may see the list; everyone else only learns their own standing.',
    retention: 'Until an instance admin revokes or transfers the seat.',
    offboarding: kept('Org removal cannot strip instance administration; that seat has its own guarded routes.'),
  }),
  user('user_totp', 'user_id', {
    access: 'Nobody reads the secret back; the auth path verifies codes against it and admins may only reset it.',
    retention: 'Until the user disables TOTP or an admin recovery clears it.',
    offboarding: kept('Second factors belong to the account, so one org cannot weaken sign-in everywhere else.'),
    explainedColumns: {
      secret_ciphertext: 'AEAD-sealed TOTP seed decrypted only inside the verification path; never returned after enrollment.',
      recovery_hashes_json: 'Hashed single-use backup codes checked on recovery login; plaintext codes are never stored.',
    },
  }),
  user('user_totp_attempts', 'user_id', {
    access: 'The rate limiter only.',
    retention: 'A rolling attempt window, cleared on success.',
    offboarding: kept('Attempt counters are account-level abuse control.'),
    backup: 'transient',
  }),
  user('workspace_handoff_tokens', 'user_id', {
    access: 'The user the one-click workspace handoff was minted for, matched by token id and user.',
    retention: 'Minutes; spent and expired rows are pruned when new ones are minted.',
    offboarding: kept('Rows expire within minutes and redemption re-checks workspace access, so cleanup would add nothing.'),
    backup: 'transient',
  }),

  // ---- An org ---------------------------------------------------------------
  org('orgs', 'id', {
    access: 'Members see the orgs they belong to; the slug also answers pre-auth sign-in questions.',
    retention: 'For the life of the org.',
    offboarding: kept('The org remains when a member leaves it.'),
  }),
  org('projects', 'org_id', {
    access: 'The owner, the people, groups or whole workspace it is shared with, and org owners and admins only when it has no owner; project-access.ts decides.',
    retention: 'Until its owner deletes it (an org owner or admin when it has none), which unlinks rather than deletes chats.',
    offboarding: cleaned('severed', 'owner_user_id becomes NULL, so org owners and admins manage the project; its shares, files and chats stay.'),
    explainedColumns: {
      owner_user_id: 'The person who manages the project. NULL for projects made before v63 and after the owner leaves.',
    },
  }),
  org('provider_credentials', 'org_id', {
    access: 'Nobody reads a secret back; org admins manage the sealed rows and members see only which providers are configured.',
    retention: 'Until an admin deletes the credential.',
    offboarding: kept('Org credentials are not the departing member\'s to take with them.'),
    explainedColumns: {
      secret_ciphertext: 'AEAD-sealed provider API key decrypted only for delivery onto an owned device; never returned to callers.',
    },
  }),
  org('mcp_servers', 'org_id', {
    access: 'Members see the catalogue; only org admins change definitions, and sealed environment values never return.',
    retention: 'Until an admin deletes the server definition.',
    offboarding: kept('Definitions are org property; personal credentials against them live in user_mcp_credentials and do get deleted.'),
    explainedColumns: {
      environment_ciphertext: 'AEAD-sealed org MCP environment variables decrypted only during device delivery; never returned.',
      headers_ciphertext: 'AEAD-sealed org MCP HTTP headers decrypted only during device delivery; never returned.',
    },
  }),
  org('mcp_server_bundles', 'org_id', {
    access: 'Org owners and admins upload or delete validated .mcpb ZIP bundles; members see only non-secret bundle metadata and devices unpack them during permitted delivery.',
    retention: 'Until an admin deletes the bundle or the parent MCP server or org is deleted (ON DELETE CASCADE).',
    offboarding: kept('Uploaded .mcpb bundles belong to org-level MCP server definitions rather than any individual member.'),
  }),
  org('org_quotas', 'org_id', {
    access: 'Members may see the limit that governs them; only org admins set it.',
    retention: 'One row per org, updated in place.',
    offboarding: kept('The quota governs the org, not a person.'),
    nullOwner: 'org_id is the primary key; a NULL monthly_token_limit means no limit, which is a value question rather than an owner question.',
  }),
  org('audit_events', 'org_id', {
    access: 'Org owners and admins, plus the SIEM delivery path; members cannot read the log.',
    retention: 'Forever by default; a configured audit retention window prunes old rows on a schedule.',
    offboarding: cleaned('kept', 'Existing rows are kept; member-cleanup.ts appends device.grant.revoke rows when offboarding ends active grants (#95).'),
    nullOwner: 'actor_user_id is NULL for system and machine actions that no person performed.',
    explainedColumns: {
      actor_user_id: 'Attribution of who performed the audited action; rows belong to the org and are readable only by org admins.',
    },
  }),
  org('org_oidc_settings', 'org_id', {
    access: 'Org admins manage them; the sign-in path reads the issuer it needs.',
    retention: 'Until an admin clears the org SSO configuration.',
    offboarding: kept('SSO configuration belongs to the org.'),
  }),
  org('org_skills', 'org_id', {
    access: 'Members see and use the org skill catalogue; only org admins publish or delete skills.',
    retention: 'Until an admin deletes the skill.',
    offboarding: kept('Published skills are org property even when their author leaves.'),
    explainedColumns: {
      created_by: 'Author attribution only; published skills are org-owned catalogue items.',
    },
  }),
  org('org_plugins', 'org_id', {
    access: 'Members see the plugin catalogue; only org admins change it.',
    retention: 'Until an admin deletes the plugin.',
    offboarding: kept('Plugins are org property.'),
    explainedColumns: {
      created_by: 'Author attribution only; published plugins are org-owned catalogue items.',
    },
  }),
  org('org_governance_policies', 'org_id', {
    access: 'Members see the policy fields that govern them; admin-only fields such as the SIEM destination stay with org admins.',
    retention: 'One row per org, updated in place.',
    offboarding: kept('Policy governs whoever remains.'),
    explainedColumns: {
      siem_webhook_secret_ciphertext: 'AEAD-sealed HMAC signing key for SIEM webhook delivery; never returned to API callers.',
    },
  }),
  org('scim_groups', 'org_id', {
    access: 'The org\'s SCIM token and its org admins, who map groups to roles.',
    retention: 'Until the identity provider deletes the group or a name collision merges it away.',
    offboarding: kept('Groups belong to the identity provider; the departing member\'s seats in them are deleted separately.'),
  }),
  org('siem_outbox', 'org_id', {
    access: 'The delivery worker only; admins see counts and health, never pending bodies.',
    retention: 'Until delivery succeeds or the bounded backlog drops the oldest rows.',
    offboarding: kept('Pending audit deliveries describe the org, and dropping them would hide the offboarding itself.'),
    backup: 'transient',
    explainedColumns: {
      claim_token: 'Internal worker lease identifier preventing duplicate delivery; not a user or external bearer token.',
    },
  }),
  org('siem_delivery_state', 'org_id', {
    access: 'Org admins, as delivery health; the worker maintains the counters.',
    retention: 'One row per org, updated in place.',
    offboarding: kept('Delivery health is org plumbing.'),
  }),

  // ---- How a person relates to an org ---------------------------------------
  orgRelation('memberships', 'user_id', {
    access: 'Members see their org roster and their own memberships; role checks read the caller\'s row.',
    retention: 'Until the member is removed or deprovisioned.',
    offboarding: cleaned('deleted', 'The membership row itself is deleted in the removal transaction.'),
  }),
  orgRelation('org_invites', 'created_by', {
    access: 'Org admins manage invites; whoever holds the token may accept it, matched by hash.',
    retention: 'Used rows stay as history; unused rows expire and may be deleted by an admin.',
    offboarding: cleaned('deleted', 'Unused invites the member created are deleted, because bearer authority must not outlive its creator; used rows stay.'),
    explainedColumns: {
      token_hash: 'SHA-256 hash of the invite bearer token; plaintext is shown once on creation and never stored.',
    },
  }),
  orgRelation('scim_tokens', 'created_by', {
    access: 'Org admins see token metadata, never the secret; the SCIM path matches a presented token by hash.',
    retention: 'Revoked rows stay visible so settings can show what was revoked and when.',
    offboarding: cleaned('revoked', 'Live tokens the member minted are revoked, even when that stops the identity provider until a remaining admin mints a replacement.'),
    explainedColumns: {
      token_hash: 'SHA-256 hash of the SCIM bearer token; plaintext is shown once on mint and never stored.',
    },
  }),
  orgRelation('scim_user_links', 'user_id', {
    access: 'The org\'s SCIM token and the provisioning code; provenance decides what a token may claim.',
    retention: 'Kept after deprovisioning, because the record of former belonging is what lets the same person return safely.',
    offboarding: cleaned('disabled', 'The link is marked inactive, and one is created as former_member when SCIM never saw the person at all.'),
  }),
  orgRelation('scim_group_members', 'user_id', {
    access: 'The org\'s SCIM token, org admins reviewing groups, and the role reconciliation code.',
    retention: 'Until the identity provider removes the seat or the member leaves.',
    offboarding: cleaned('deleted', 'Every group seat in the org is deleted, so a mapped group cannot quietly restore a role.'),
  }),
  orgRelation('user_monthly_token_quotas', 'user_id', {
    access: 'Org owners and admins read and set individual per-member monthly token cap overrides; chat quota enforcement reads the caller\'s own row.',
    retention: 'Until cleared by an admin or the member leaves the org.',
    offboarding: cleaned('deleted', 'Per-member monthly token cap override is removed when the member leaves the org.'),
    explainedColumns: {
      updated_by: 'Admin who set the per-member monthly token cap override; audit attribution only.',
    },
  }),

  // ---- A person inside one org ----------------------------------------------
  userInOrg('devices', 'owner_user_id', {
    access: 'The user who registered the device may use and manage it; org admins see a summary and may only disconnect it.',
    retention: 'Until the owner deletes the device or deprovisions its container.',
    offboarding: cleaned('severed', 'Devices are disconnected and their whole stored connection config is deleted, so rejoining means re-entering credentials on purpose.'),
    nullOwner: 'A NULL owner is a pre-v25 orphan nobody can use; it is visible only in admin summaries until someone deals with it.',
  }),
  userInOrg('conversations', 'user_id', {
    access: 'The creator, plus people the creator shared it with on a view-only basis; admins get no reading seat.',
    retention: 'Until the creator deletes it; configured retention cold-archives inactive history instead of hard-deleting it.',
    offboarding: kept('Conversations stay with the account and the org row, unreachable without a membership; live runs are cancelled outside the transaction.'),
    explainedColumns: {
      device_id: 'Target device the conversation runs on; live execution still passes through the device-use gate for the caller.',
    },
  }),
  userInOrg('notifications', 'user_id', {
    access: 'The recipient only, including notifications about runs and approvals in their own conversations.',
    retention: 'Until the conversation they point at is deleted; there is no periodic prune.',
    offboarding: cleaned('kept', 'Existing rows are kept (unreachable without a membership); member-cleanup.ts writes device_grant notifications to affected grantees when a departed owner\'s device grants end (#120).'),
  }),
  userInOrg('finished_runs', 'user_id', {
    access: 'The user whose run it was; Mission Control is per-user for every role.',
    retention: 'A bounded activity window, pruned opportunistically on read.',
    offboarding: kept('Run history ages out on its own and no one else can read it meanwhile.'),
    cold: 'legacy-payload-only',
    explainedColumns: {
      device_id: 'Historical record of which device executed the run; visibility is strictly per user_id.',
    },
  }),
  userInOrg('open_runs', 'user_id', {
    access: 'The hub only; it becomes a message in the conversation if the hub stops before the run ends.',
    retention: 'As long as the run, or until the conversation is deleted.',
    offboarding: kept('Offboarding cancels the live run, which removes its row.'),
    backup: 'transient',
    explainedColumns: {
      device_id: 'Device the run is on, carried into its history row.',
    },
  }),
  userInOrg('scheduled_tasks', 'user_id', {
    access: 'The task owner only, including its runs; the scheduler fires it as that owner.',
    retention: 'Until the owner deletes the task.',
    offboarding: cleaned('disabled', 'Enabled tasks are disabled and their next run cleared, so nothing fires for a departed member.'),
    explainedColumns: {
      device_id: 'Target device the task fires on; checked through the device-use gate for the task owner on each run.',
    },
  }),
  userInOrg('api_tokens', 'user_id', {
    access: 'The token owner lists and revokes their own; the hub MCP endpoint matches a presented token by hash.',
    retention: 'Until the account is deleted; revoked and expired rows stay as history.',
    offboarding: cleaned('revoked', 'Live tokens of the member in the org are revoked.'),
    backup: 'transient',
    explainedColumns: {
      token_hash: 'SHA-256 hash of the personal API token; plaintext is shown once and never stored.',
    },
  }),
  userInOrg('queued_prompts', 'user_id', {
    access: 'The user who queued the prompt, through their conversation; an org admin may cancel a stuck entry without reading the conversation.',
    retention: 'Until delivery, expiry, cancellation, or the conversation being deleted.',
    offboarding: cleaned('disabled', 'Queued prompts fail with the removal as their reason rather than delivering later.'),
    cold: 'archived',
    explainedColumns: {
      device_id: 'Target device waiting for the prompt; delivery re-checks the device-use gate for user_id.',
    },
  }),
  userInOrg('user_memories', 'user_id', {
    access: 'The user the memory is about, and their own runs.',
    retention: 'Until the user edits or deletes the memory.',
    offboarding: cleaned('deleted', 'Memories in the org are deleted with the membership.'),
  }),
  userInOrg('user_memory_settings', 'user_id', {
    access: 'The user themselves.',
    retention: 'One row per user and org, updated in place.',
    offboarding: cleaned('deleted', 'Settings go with the memories they governed.'),
  }),
  userInOrg('research_runs', 'user_id', {
    access: 'The user who started the research; the reconciler repairs rows a restart orphaned.',
    retention: 'Until the owner deletes the run or its conversation goes away.',
    offboarding: kept('Live work is cancelled by the offboarding pass; the finished record stays unreachable without a membership.'),
    cold: 'legacy-payload-only',
    explainedColumns: {
      device_id: 'Device executing the research run; ownership and visibility remain scoped to user_id.',
    },
  }),
  userInOrg('user_instructions', 'user_id', {
    access: 'The user themselves, and their own runs as system instructions.',
    retention: 'One row per user and org, updated in place.',
    offboarding: cleaned('deleted', 'Personal instructions are deleted with the membership.'),
  }),
  userInOrg('user_mcp_credentials', 'user_id', {
    access: 'Nobody reads a secret back; the owner manages sealed rows and delivery decrypts them onto their own device.',
    retention: 'Until the owner deletes the credential or the server definition goes away.',
    offboarding: cleaned('deleted', 'Personal credentials are deleted, and delivered device entries that carried them are flagged stale first.'),
    explainedColumns: {
      environment_ciphertext: 'AEAD-sealed personal MCP environment variables decrypted only for delivery to the owner\'s device.',
      headers_ciphertext: 'AEAD-sealed personal MCP HTTP headers decrypted only for delivery to the owner\'s device.',
    },
  }),
  userInOrg('legal_acceptances', 'user_id', {
    access: 'The user seeing their own status, and the terms gate.',
    retention: 'Kept per terms version, because the acceptance is the record.',
    offboarding: kept('Acceptance follows the account; removing one membership must not manufacture a fresh legal question elsewhere.'),
  }),
  userInOrg('user_org_skill_settings', 'user_id', {
    access: 'The user themselves.',
    retention: 'One row per user and org, updated in place.',
    offboarding: cleaned('deleted', 'Per-user skill choices go with the membership.'),
  }),
  userInOrg('account_recoveries', 'user_id', {
    access: 'Whoever holds the single-use recovery token, matched by hash; the row is a hold on the account, not a session.',
    retention: 'Until the token expires, completes, or a fresh recovery supersedes it.',
    offboarding: cleaned('kept', 'A recovery hold survives losing one membership on purpose, and drops only when no membership remains at all.'),
    backup: 'transient',
    explainedColumns: {
      token_hash: 'SHA-256 hash of the single-use recovery token; transient and excluded from backups.',
      created_by: 'Admin who initiated the recovery hold for auditability; the hold applies to user_id.',
      reset_password: 'Boolean flag indicating whether completing recovery resets the password; stores no password material.',
      pending_totp_secret_ciphertext: 'AEAD-sealed TOTP seed staged during recovery enrollment; never returned after setup.',
    },
  }),
  userInOrg('pairing_codes', 'created_by', {
    access: 'The creator checking their own code, and whoever presents the code itself, matched by hash.',
    retention: 'Claimed rows stay as the strongest evidence of who registered a device; unclaimed rows expire.',
    offboarding: cleaned('deleted', 'Unclaimed codes are deleted; claimed rows stay, because they are spent history rather than live credentials.'),
    backup: 'claimed-rows-only',
    explainedColumns: {
      code_hash: 'SHA-256 hash of the pairing code; unclaimed live rows are excluded from backups.',
      device_id: 'Populated after claim to record which device the code registered; ownership remains created_by.',
    },
  }),
  userInOrg('enrollment_keys', 'created_by', {
    access: 'The creator and org owners/admins see metadata; whoever presents the key itself, matched by hash.',
    retention: 'Kept after expiry or revocation so joined computers stay traceable to a key.',
    offboarding: cleaned('revoked', 'Removing the member or recovering the account revokes their keys.'),
    backup: 'transient',
    explainedColumns: {
      key_hash: 'SHA-256 hash of a 256-bit key; never leaves the database.',
    },
  }),
  userInOrg('usage_events', 'user_id', {
    access: 'The user whose usage it is, plus org admins reading aggregates; quota checks read sums.',
    retention: 'Kept for quota accounting, including after the conversation is deleted.',
    offboarding: kept('Usage already spent against the org quota stays spent.'),
    nullOwner: 'user_id is NULL for usage the hub could not attribute to a person; aggregates fall back to the conversation creator where one exists.',
    explainedColumns: {
      device_id: 'Accounting attribution of which device incurred the usage; never used as an access gate.',
    },
  }),

  // ---- Hanging off a device --------------------------------------------------
  device('device_provider_credentials', {
    access: 'The device owner and org admins managing delivery, as hashes and timestamps; the secret itself is never stored here.',
    retention: 'Until the credential is undelivered or the device is deleted.',
    offboarding: kept('Hash-only tracking rows are the record that lets a reconfigured device undeliver copies already written into its config.'),
  }),
  device('device_mcp_servers', {
    access: 'The device owner, as delivery state; admins managing definitions see that delivery happened, not personal secrets.',
    retention: 'Until the entry is undelivered or the device is deleted.',
    offboarding: cleaned('kept', 'Rows stay, with entries carrying personal credentials flagged stale and the reason recorded before the credentials are deleted.'),
  }),
  device('device_local_providers', {
    access: 'The device owner; endpoint keys are sealed and never return, and other members see nothing of the device at all.',
    retention: 'Until the owner deletes the provider or the device.',
    offboarding: cleaned('severed', 'Sealed API keys are cleared when the device is severed; the endpoint rows stay so reconfiguration is a conscious act.'),
    explainedColumns: {
      api_key_ciphertext: 'AEAD-sealed local endpoint API key decrypted only for delivery to the owning device; cleared on offboarding.',
    },
  }),
  device('device_org_skills', {
    access: 'The device owner and the sync code, as delivered hashes and paths.',
    retention: 'Until a sync prunes the skill or the device is deleted.',
    offboarding: kept('Delivery tracking for a severed device is what a later sync needs to prune safely.'),
  }),
  device('device_mcp_selections', {
    access: 'The device owner, whose selection this is.',
    retention: 'One row per device, updated in place.',
    offboarding: kept('The selection belongs to the severed device and grants nothing without it.'),
  }),
  device('mcp_server_device_permits', {
    access: 'Org owners and admins manage per-device MCP permits and see all permitted devices; non-admin members see only permit entries for devices they personally own.',
    retention: 'Until the permit is revoked or the parent MCP server, device, or org is deleted (ON DELETE CASCADE).',
    offboarding: cleaned('deleted', 'Permits targeting devices owned by the departing member in this org are deleted during offboarding.'),
    explainedColumns: {
      granted_by_user_id: 'Admin attribution for who granted the device permit; cleared to NULL if that user is deleted and never widens access.',
    },
  }),
  device('device_grants', {
    access: 'The device owner manages grants and sees history; the grantee sees only their own active grant.',
    retention: 'Kept as soft-ended grant history across audit pruning until the device or org is deleted.',
    offboarding: cleaned('revoked', 'Active grants held by the member end as offboarded, and active grants on devices they owned end as device_disconnected.'),
    explainedColumns: {
      grantee_user_id: 'Member granted temporary delegated access; checked with a memberships join at every device-use gate.',
      granted_by_user_id: 'Device owner who created the grant; audit attribution only.',
      ended_by_user_id: 'User who ended the grant (or NULL on expiry); audit attribution only.',
    },
  }),
  device('device_grant_requests', {
    access: 'The device owner resolves requests for their device; the requester may view their own request.',
    retention: 'Kept as request history until the device or org is deleted.',
    offboarding: cleaned('disabled', 'Pending requests submitted by the departing member are cancelled.'),
    explainedColumns: {
      requester_user_id: 'Org member asking for temporary access; never grants access by itself.',
      resolved_by_user_id: 'Device owner who approved or denied the request; audit attribution only.',
    },
  }),
  device('device_grant_browser_sessions', {
    access: 'Hub teardown machinery only; no user-facing route lists raw session keys.',
    retention: 'Until the browser tab is confirmed closed or the device is deleted.',
    offboarding: cleaned('disabled', 'Open browser sessions for the departing member or their devices are flagged with close_requested_at so the sweeper closes them on retry.'),
    backup: 'transient',
    explainedColumns: {
      user_id: 'Grantee who opened the tracked browser tab.',
      session_key: 'Open Terminal chat header scope required solely to issue DELETE /browser/sessions/:id on grant end.',
    },
  }),

  // ---- Inheriting an owner through a parent row ------------------------------
  parent('messages', 'conversations', 'conversation_id', undefined, {
    access: 'Whoever may see the conversation: its creator, plus view-only sharees. Sharees get stored reply steps (parts_json) without desktop and browser inputs or results.',
    retention: 'With the conversation; cold-archived rather than deleted when retention applies.',
    offboarding: kept('Messages follow their conversation, which stays unreachable without a membership.'),
    cold: 'archived',
  }),
  parent('scheduled_task_runs', 'scheduled_tasks', 'task_id', 'org_id', {
    access: 'The task owner, through their task; the scheduler writes fire outcomes.',
    retention: 'With the task, bounded by the run-history the task keeps.',
    offboarding: kept('History follows the disabled task.'),
  }),
  parent('task_webhooks', 'scheduled_tasks', 'task_id', 'org_id', {
    access: 'The task owner creates, replaces and deletes it; the webhook route opens the secret only to check a delivery.',
    retention: 'Until deleted, or with the task.',
    offboarding: cleaned('deleted', 'Webhooks on the departing member\'s tasks are deleted.'),
    backup: 'transient',
    explainedColumns: {
      secret_ciphertext: 'Instance-key sealed webhook secret, shown once and never returned again.',
    },
  }),
  parent('webhook_deliveries', 'scheduled_tasks', 'task_id', 'org_id', {
    access: 'The webhook route only; holds digests, never payloads.',
    retention: 'Thirty days, or with the task.',
    offboarding: kept('Digests follow the disabled task and name no content.'),
    backup: 'transient',
  }),
  parent('checkpoints', 'conversations', 'conversation_id', 'org_id', {
    access: 'The conversation creator for rewind, and conversation viewers for the list their routes allow.',
    retention: 'With the conversation; cold-archived with its heavy history.',
    offboarding: kept('Checkpoints follow their conversation.'),
    cold: 'archived',
    explainedColumns: {
      device_id: 'Records which device captured the checkpoint; access is inherited from the parent conversation.',
    },
  }),
  parent('checkpoint_files', 'checkpoints', 'checkpoint_id', undefined, {
    access: 'Only through a checkpoint the caller already reached; file preimages are conversation content in another shape.',
    retention: 'With the checkpoint; cold-archived beside it.',
    offboarding: kept('Preimages follow their checkpoint.'),
    cold: 'archived',
  }),
  parent('rich_artifact_versions', 'rich_artifacts', 'artifact_id', undefined, {
    access: 'Whoever may see the artifact, whether as creator, sharee, project member, workspace co-editor, or holder of an org share link.',
    retention: 'With the artifact; versions are the history, so they are not pruned individually.',
    offboarding: kept('Versions follow their artifact.'),
    nullOwner: 'created_by is NULL for versions an agent run produced without a person to name.',
    explainedColumns: {
      created_by: 'Version author attribution only; visibility is inherited from the parent rich_artifacts row.',
    },
  }),
  parent('artifact_comments', 'rich_artifacts', 'artifact_id', 'org_id', {
    access: 'Whoever may see the parent artifact may list and add comments; deleting is restricted to the comment author or artifact creator, and applying an AI patch requires edit permission.',
    retention: 'With the parent artifact (ON DELETE CASCADE) or until deleted by its author or the artifact creator.',
    offboarding: kept('Comments follow their parent collaborative artifact; author attribution stays intact until the user or artifact is deleted.'),
    explainedColumns: {
      author_user_id: 'Comment author attribution and author-only edit/delete gate; visibility is inherited from the parent rich_artifacts row.',
    },
  }),
  org('artifact_blobs', 'org_id', {
    access: 'Never served directly by blob ID; only readable through a parent rich_artifacts row whose org_id matches and whose manifest references the blob ID.',
    retention: 'Immutable binary geometry and preview blobs scoped to the org; deleted automatically with the org (ON DELETE CASCADE).',
    offboarding: kept('Binary CAD blobs belong to their referencing rich_artifacts in the org; created_by clears to NULL on user delete.'),
    explainedColumns: {
      created_by: 'Uploader attribution only; visibility is governed by the referencing rich_artifacts row within the same org.',
    },
  }),
  parent('conversation_shares', 'conversations', 'conversation_id', 'org_id', {
    access: 'The conversation creator managing shares, and the visibility checks that consult them.',
    retention: 'Until the creator unshares or the conversation is deleted.',
    offboarding: cleaned('deleted', 'Shares to the departing member are deleted; shares of their own conversations stay with those conversations.'),
    explainedColumns: {
      shared_with_user_id: 'View-only share recipient; only the parent conversation creator manages shares, and visibility checks match this user.',
      created_by: 'Creator who granted the share; ownership follows the parent conversation.',
    },
  }),
  parent('conversation_cold_archives', 'conversations', 'conversation_id', 'org_id', {
    access: 'The archive code, on behalf of whoever may already see the conversation.',
    retention: 'Until the conversation thaws or is deleted.',
    offboarding: kept('The archive is the conversation history in compressed form and follows it.'),
    cold: 'archive-store',
  }),
  parent('conversation_cold_archive_chunks', 'conversations', 'conversation_id', undefined, {
    access: 'The archive code only; chunks are opaque bytes with no route of their own.',
    retention: 'With the archive they belong to.',
    offboarding: kept('Chunks follow their archive.'),
    cold: 'archive-store',
  }),
  parent('context_snapshots', 'conversations', 'conversation_id', 'org_id', {
    access: 'Whoever may view the conversation inspects its snapshots; only block metadata and token estimates are stored, never secrets or raw prompts.',
    retention: 'With the conversation they belong to.',
    offboarding: kept('Snapshots follow their conversation.'),
  }),
  parent('project_shares', 'projects', 'project_id', 'org_id', {
    access: 'Whoever manages the project sees and changes the list; project-access.ts reads it to decide access.',
    retention: 'Until the share is removed, or its project, group or person is deleted.',
    offboarding: cleaned('deleted', 'Shares with the departing member are deleted; shares of their own projects stay.'),
    nullOwner: 'user_id and group_id are both NULL when the project is shared with the whole workspace.',
    explainedColumns: {
      user_id: 'The person this row gives access to; it does not make them an owner.',
      group_id: 'The workspace group this row gives access to.',
      created_by: 'Attribution of who shared it.',
    },
  }),
  parent('project_attachment_chunks', 'projects', 'project_id', 'org_id', {
    access: 'People who can use the parent project search and retrieve ranked excerpts; people who can edit it manage the underlying files.',
    retention: 'With the parent project attachment; deleted automatically when the attachment or project is deleted.',
    offboarding: kept('Project attachment chunks belong to the org project and survive their uploader leaving.'),
  }),
  org('activepieces_org_config', 'org_id', {
    access: 'Any org member can read whether Activepieces is enabled and its base URL; only org owners/admins edit it. Holds no secrets.',
    retention: 'Until the org deletes or disables the integration.',
    offboarding: kept('Workspace-level integration config; updated_by clears to NULL on user delete.'),
    explainedColumns: {
      updated_by: 'Admin who last changed the Activepieces org config; audit attribution only.',
    },
  }),
  userInOrg('user_activepieces_connections', 'user_id', {
    access: 'Strictly the owning user — admins can never read, probe, edit, or delete another user\'s Activepieces MCP endpoint or sealed token.',
    retention: 'Until the user disconnects or is offboarded.',
    offboarding: cleaned('deleted', 'Offboarding deletes the user\'s Activepieces connection and sealed MCP token.'),
    explainedColumns: {
      token_ciphertext: 'AEAD-sealed Activepieces MCP bearer token decrypted only when probing the owner\'s endpoint; never returned.',
    },
  }),
  org('oauth_connector_apps', 'org_id', {
    access: 'Org members can read enabled app metadata (no client secret); only org owners/admins create, edit, or delete apps.',
    retention: 'Until an org owner/admin deletes the app.',
    offboarding: kept('Workspace-level OAuth app definition; created_by clears to NULL on user delete.'),
    explainedColumns: {
      created_by: 'Admin who created the OAuth connector app; audit attribution only.',
      client_secret_ciphertext: 'AEAD-sealed OAuth client secret bound to org/app AAD; never returned.',
    },
  }),
  userInOrg('oauth_user_connections', 'user_id', {
    access: 'Strictly the owning user — admins can never read, refresh, or use another user\'s OAuth tokens.',
    retention: 'Until the user disconnects or is offboarded.',
    offboarding: cleaned('deleted', 'Offboarding deletes all of the user\'s sealed OAuth connector tokens.'),
    explainedColumns: {
      access_token_ciphertext: 'AEAD-sealed per-user OAuth access token bound to org/app/user AAD; never returned.',
      refresh_token_ciphertext: 'AEAD-sealed per-user OAuth refresh token bound to org/app/user AAD; never returned.',
    },
  }),
  transient('web_search_daily_quotas', { org: 'org_id', user: 'user_id' }, {
    access: 'Internal atomic counter enforcing per-user daily web-search quota across restarts and replicas.',
    retention: 'Rolling daily counters; safe to prune older day_key rows.',
    offboarding: kept('Short-lived rate-limit counter; cascades when the user or org is deleted.'),
    backup: 'transient',
  }),
  transient('oauth_pending_states', { org: 'org_id', user: 'user_id' }, {
    access: 'Internal single-use PKCE S256 state store bound to the initiating (org_id, app_id, user_id).',
    retention: '10-minute TTL; deleted on callback consume.',
    offboarding: kept('Ephemeral 10-minute flow state; cascades when the user, app, or org is deleted.'),
    backup: 'transient',
    explainedColumns: {
      code_verifier: 'Short-lived PKCE S256 verifier deleted atomically on callback consume; never exported or returned.',
    },
  }),
  mixed('org_shared_models', { org: 'org_id', device: 'source_device_id' }, {
    access: 'Org owners and admins manage workspace-shared model endpoints and group visibility (device-bound shares may only be created or edited by the owner of source_device_id); members see and run only enabled endpoints they are authorized for (all-member or matching group membership), proxied through the hub without ever seeing upstream API keys or local addresses.',
    retention: 'Until an org owner or admin deletes the shared model endpoint.',
    offboarding: kept('Shared model endpoints belong to the org; created_by clears to NULL on user delete, source_device_id clears to NULL on device delete, and live proxy grants for departed users are revoked.'),
    nullOwner: 'A NULL source_device_id means a direct URL-configured org-shared model; a non-NULL source_device_id binds the endpoint to a paired device owned by the admin who shared it.',
    explainedColumns: {
      created_by: 'Admin who created the shared model endpoint; audit attribution only.',
      api_key_ciphertext: 'AEAD-sealed upstream model server API key decrypted only inside the hub proxy; never returned or delivered to devices.',
    },
  }),
  org('web_search_settings', 'org_id', {
    access: 'Org members can read which web-search provider is enabled (no keys); only org owners/admins edit it.',
    retention: 'Until the org disables or deletes the setting.',
    offboarding: kept('Workspace-level search configuration; updated_by clears to NULL on user delete.'),
    explainedColumns: {
      updated_by: 'Admin who last changed web search settings; audit attribution only.',
      api_key_ciphertext: 'AEAD-sealed search provider API key decrypted only when issuing outbound search queries; never returned.',
    },
  }),
  org('project_knowledge_entries', 'org_id', {
    access: 'People who can use the project view its entries; people who can edit it manage them.',
    retention: 'Until deleted or the parent project is deleted.',
    offboarding: kept('Project knowledge entries belong to the org project; created_by clears to NULL on user delete.'),
    explainedColumns: {
      created_by: 'Author attribution only; entries are scoped to the org project.',
    },
  }),
  userInOrg('memory_summary_versions', 'user_id', {
    access: 'Strictly the owning user within the org; never visible to other members or admins.',
    retention: 'Immutable version history until the user leaves the org.',
    offboarding: cleaned('deleted', 'Rolling memory summary versions are deleted with the membership.'),
  }),
  userInOrg('browser_extension_tokens', 'user_id', {
    access: 'Strictly the owning user in their org manages tokens; the Chrome extension relay authenticates by SHA-256 token hash with live membership and recovery checks.',
    retention: 'Until revoked by the user, member offboarding, or user/org deletion; revoked rows stay as audit metadata without usable credentials.',
    offboarding: cleaned('revoked', 'All live browser extension tokens for the member in this org are revoked immediately on offboarding.'),
    backup: 'transient',
    explainedColumns: {
      token_hash: 'SHA-256 hash of the ovk_ext_ bearer token; plaintext is shown once on mint, never stored, and excluded from backups.',
    },
  }),
  userInOrg('plan_usage_snapshots', 'user_id', {
    access: 'Strictly the owning user of the device in their org; admins and other members cannot read or refresh another user\'s plan usage.',
    retention: 'Latest sanitized percentage window per (org, user, device, harness); replaced on newer stream or probe ticks and deleted on offboarding.',
    offboarding: cleaned('deleted', 'Persisted plan usage snapshots for the departed member in this org are deleted on offboarding.'),
    backup: 'transient',
    explainedColumns: {
      device_id: 'Paired device whose owner-agent adapter reported the plan meter; access is gated by the device owner and org.',
    },
  }),
  parent('conversation_handoff_watermarks', 'conversations', 'conversation_id', 'org_id', {
    access: 'Follows conversation visibility; records only the last message id each agent harness observed so A->B->A switches send compact deltas.',
    retention: 'With the parent conversation; cleared on rewind/truncation and deleted when the conversation is deleted.',
    offboarding: kept('Handoff watermarks follow their parent conversation.'),
    backup: 'transient',
  }),
  mixed('assistants', { org: 'org_id', user: 'owner_user_id' }, {
    access: 'The owner manages their personal assistants; org owners and admins create/delete org-shared assistants (is_org_shared = 1), which org members may view and apply.',
    retention: 'Until the owner (or an org owner/admin for org-shared rows) deletes the assistant or the owner leaves the org.',
    offboarding: cleaned('deleted', 'Personal assistants (is_org_shared = 0) are deleted with the membership; org-shared templates stay for the org.'),
  }),

  // ---- Rows that genuinely mix owners ----------------------------------------
  mixed('workspaces', { org: 'org_id', user: 'owner_user_id', device: 'device_id' }, {
    access: 'A user-owned row belongs to that user; an org-shared row is visible to members, while org admins manage both kinds and sealed secrets never return.',
    retention: 'Until the workspace is deleted or deprovisioned.',
    offboarding: kept('Workspace rows stay; a departed owner simply has no membership to reach them with, and admins can deprovision what is left.'),
    nullOwner: 'A NULL owner_user_id means org-shared on purpose. A shared row naming a device does not share the device; the device gate still decides at the pane.',
    explainedColumns: {
      secret_ciphertext: 'AEAD-sealed workspace password decrypted only when minting a one-click handoff; never returned to callers.',
      created_by: 'Admin who provisioned or registered the workspace; row ownership is governed by owner_user_id.',
    },
  }),
  mixed('chat_attachments', { org: 'org_id', conversation: 'conversation_id', project: 'project_id' }, {
    access: 'Conversation attachments follow conversation visibility; project attachments are readable by people who can use the project.',
    retention: 'With the conversation or project they hang from; conversation attachments cold-archive with the history.',
    offboarding: kept('Attachments follow their conversation or project.'),
    nullOwner: 'Exactly one of conversation_id and project_id carries the owner; the NULL half says which kind of attachment this is not.',
    cold: 'archived',
  }),
  mixed('saved_prompts', { org: 'org_id', user: 'user_id', project: 'project_id' }, {
    access: 'A private prompt belongs to its user; a project prompt is readable by people who can use the project.',
    retention: 'Until the owner, or someone who can edit the project, deletes it.',
    offboarding: cleaned('deleted', 'Private prompts are deleted with the membership; project prompts stay, because the project still uses them.'),
    nullOwner: 'A NULL user_id with a project_id is a project prompt, and a NULL project_id is a private one.',
  }),
  mixed('rich_artifacts', { org: 'org_id', user: 'created_by', conversation: 'conversation_id', project: 'project_id' }, {
    access: 'The creator, people the source conversation is shared with, people who can use the project for standalone project artifacts, org members for org_editable = 1 artifacts, and signed-in holders of an unexpired org share link.',
    retention: 'Until the creator deletes the artifact; deleting a conversation unlinks artifacts rather than deleting them.',
    offboarding: kept('Artifacts outlive a membership the way files an agent wrote outlive a chat; private ones stay unreachable.'),
    nullOwner: 'created_by is NULL for run artifacts with no person to name, conversation_id is NULL for standalone or unlinked artifacts, and project_id is NULL outside a project.',
    explainedColumns: {
      org_share_token: 'Signed-in org-scoped share link identifier; still requires an active org membership and unexpired timestamp.',
    },
  }),

  // ---- Short-lived sign-in machinery ------------------------------------------
  transient('oidc_states', {}, {
    access: 'The sign-in callback presenting the state value; rows hold PKCE verifiers, so nothing else may read them.',
    retention: 'Minutes, pruned when new sign-ins start.',
    offboarding: kept('States expire within minutes and the callback re-checks membership before issuing anything.'),
    backup: 'transient',
    explainedColumns: {
      code_verifier: 'Short-lived OIDC PKCE verifier consumed on callback; transient and excluded from backups.',
      link_user_id: 'Optional user initiating an explicit SSO account link; bound to link_session_token_hash and expires in minutes.',
      link_session_token_hash: 'SHA-256 hash of the session cookie that started an SSO link flow; verified on callback.',
    },
  }),
  transient('desktop_signin_codes', { user: 'user_id', org: 'org_id' }, {
    access: 'Whoever holds the code and the matching verifier, matched by hash.',
    retention: 'Two minutes; expired rows are pruned when a new code is made.',
    offboarding: kept('A code only works while the browser session that approved it exists, and expires in two minutes.'),
    backup: 'transient',
    explainedColumns: {
      code_hash: 'SHA-256 of the one-time code; transient and excluded from backups.',
      session_hash: 'SHA-256 of the approving session cookie; checked at exchange.',
    },
  }),
  transient('oidc_totp_challenges', { user: 'user_id', org: 'org_id' }, {
    access: 'Whoever holds the challenge token, matched by hash, for the second half of one sign-in.',
    retention: 'Minutes, consumed on use and pruned after expiry.',
    offboarding: cleaned('deleted', 'Challenges for the org die with the membership; another org\'s challenge is untouched.'),
    backup: 'transient',
    explainedColumns: {
      token_hash: 'SHA-256 hash of the short-lived second-factor challenge token; transient and excluded from backups.',
    },
  }),
]

/** The register entry for a table, or undefined when the table is undeclared. */
export function dataOwnerFor(table: string): DataOwner | undefined {
  return DATA_OWNERS.find((entry) => entry.table === table)
}

/** Every column an entry declares as carrying its owner. */
export function ownerColumns(entry: DataOwner): string[] {
  return Object.values(entry.columns).filter((c): c is string => typeof c === 'string')
}
