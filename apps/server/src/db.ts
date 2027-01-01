/**
 * Postgres access for MoreHelm.
 *
 * One async dialect for two drivers:
 * - `postgres://` / `postgresql://` URLs use a `pg.Pool` (production);
 * - `pglite:` URLs use an embedded PGlite instance backed by a data
 *   directory on disk (persistent embedded Postgres, single process);
 * - anything else (including `:memory:`) uses an embedded in-memory PGlite
 *   instance, which speaks the same Postgres dialect with no server
 *   (tests, local dev).
 *
 * Schema is defined by docs/mvp-spec.md "Data model". All columns that held
 * dynamic values are `TEXT`; timestamps stay ISO-8601 strings (see `nowIso`).
 * Every org-scoped query elsewhere must include an `org_id` predicate and be
 * backed by a membership check (see tenancy.ts).
 *
 * SQL may be written with either Postgres `$1` placeholders or SQLite-style
 * `?` placeholders: the facade rewrites `?` to `$1...` before handing the
 * statement to the driver, so callers can migrate gradually.
 */
import { DESKTOP_SIGNIN_SCHEMA_SQL } from './db-desktop-signin-schema.js'
import { ENROLLMENT_SCHEMA_SQL } from './db-enrollment-schema.js'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { Pool } from 'pg'
import { MAX_RICH_ARTIFACT_TITLE_LENGTH, truncateToUtf16Length } from '@morehelm/shared'

/** Embedded/in-memory Postgres (PGlite) when no database URL is configured. */
export const DEFAULT_DATABASE_URL = ':memory:'

/** Environment variable read by {@link resolveDatabaseUrl}. */
export const DATABASE_URL_ENV = 'DATABASE_URL'

/**
 * URL prefix selecting an on-disk (persistent) embedded PGlite database.
 *
 * Accepted forms: `pglite:///abs/path` and `pglite:/abs/path`, plus the
 * Windows drive-letter form `pglite:///C:/path` (see {@link parsePgliteDataDir}).
 */
export const PGLITE_URL_PREFIX = 'pglite:'

/**
 * The database surface used by routes/auth/tenancy.
 *
 * Every method is async and speaks Postgres SQL. `query` and `all` are
 * synonyms (both return every row); `get` returns the first row or undefined;
 * `run` returns the number of affected rows; `exec` runs a multi-statement
 * script (DDL/migrations) and returns nothing.
 */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>
  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | undefined>
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>
  run(sql: string, params?: readonly unknown[]): Promise<number>
  exec(sql: string): Promise<void>
  close(): Promise<void>
  dialect: 'postgres'
}

/**
 * Current schema version. Increment this whenever `SCHEMA` changes.
 *
 * The schema remains idempotent and is reapplied on every startup so legacy
 * databases created before versioning are upgraded in place. The version row
 * is inserted only after the complete schema script succeeds.
 */
export const SCHEMA_VERSION = '76'

/** Stable two-int32 advisory-lock key for MoreHelm schema migrations. */
const POSTGRES_MIGRATION_LOCK_KEY = [0x4f534b52, 0x4d494752] as const

/**
 * Schema in Postgres SQL. `CREATE TABLE IF NOT EXISTS` covers fresh databases;
 * additive columns introduced after the first release use
 * `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` so an existing database is
 * upgraded in place without dropping or rewriting application data.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orgs (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  slug       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  device_registration_roles_json TEXT,
  device_registration_updated_at TEXT
);

CREATE TABLE IF NOT EXISTS memberships (
  org_id  TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role    TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id                TEXT PRIMARY KEY,
  org_id            TEXT NOT NULL,
  -- The user who registered the device (schema version 25): devices are
  -- isolated per user, so every device-use query predicates on this owner
  -- in addition to the org. Backfilled for pre-v25 rows by the migration
  -- block at the end of this script; NULL only on a row whose org has no
  -- members at all, which nobody can use.
  owner_user_id     TEXT,
  name              TEXT NOT NULL,
  kind              TEXT NOT NULL,
  status            TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  config_json       TEXT,
  -- When an admin (or the owner) severed the device (schema version 25):
  -- while set, the hub refuses all traffic to the device until its owner
  -- reconnects it. NULL means connected.
  disconnected_at   TEXT,
  -- Owner opt-in flag allowing non-admin members to request access (schema v44).
  requestable       INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL
);

-- Workspace links. MoreHelm-provisioned OpenChamber rows also carry the
-- container metadata and secret_ciphertext: the generated OpenChamber UI
-- password sealed with AES-256-GCM under INSTANCE_SECRET_KEY (see settings.ts),
-- used by GET /api/workspaces/:id/open for the one-click SSO hand-off. The
-- ciphertext is never returned by any API; external add-by-URL links keep it
-- NULL because MoreHelm never learns their credentials.
CREATE TABLE IF NOT EXISTS workspaces (
  id                TEXT PRIMARY KEY,
  org_id            TEXT NOT NULL,
  owner_user_id     TEXT NULL,
  name              TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('openchamber', 'open-terminal', 'remote-desktop')),
  url               TEXT NOT NULL,
  container_name    TEXT NULL,
  http_port         INTEGER NULL,
  https_port        INTEGER NULL,
  secret_ciphertext TEXT NULL,
  -- Device a remote-desktop link (or a provisioned open-terminal row)
  -- points at, for opening the device's live desktop pane. NULL for
  -- OpenChamber links. Cleared when the device is deleted (see
  -- routes/devices.ts). Added in schema version 6.
  device_id         TEXT NULL,
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  harness    TEXT NOT NULL,
  -- Selected model for the conversation's agent sessions, as the ACP model
  -- config-option value '<provider>/<model>'. NULL means the device's
  -- default model (see docs/providers-models.md).
  model      TEXT,
  -- Working directory for the conversation's agent sessions, as an
  -- absolute path: on the device for an open-terminal device, on the
  -- hub's own filesystem for a local device. Stored in the canonical
  -- form the verifying side resolved (see docs/remote-execution.md).
  -- Since schema version 24 a conversation created without an explicit
  -- directory stores the default workspace folder here; NULL survives
  -- only on rows created before that (device user's home / hub's
  -- working directory) and on mock-harness conversations.
  cwd        TEXT,
  -- Plan mode for the conversation's agent sessions (see docs/cowork-ux.md).
  -- 1 means the agent plans only: no file edits, no terminal commands.
  -- Added in schema version 5.
  plan_mode  INTEGER NOT NULL DEFAULT 0,
  -- Agent computer use. 1 attaches run-scoped desktop MCP
  -- tools for open-terminal devices. Added in schema version 31.
  computer_use INTEGER NOT NULL DEFAULT 0,
  -- Optional JSON array of enabled org MCP server names.
  -- NULL means inherit all enabled org MCP servers. Added in schema v33.
  enabled_mcp_servers_json TEXT,
  -- Project the conversation belongs to (see docs/projects.md). NULL means
  -- the conversation is ungrouped and behaves exactly as before.
  -- Added in schema version 11.
  project_id TEXT,
  -- When the conversation was archived (see docs/cowork-ux.md,
  -- "Archiving and deleting conversations"). NULL means active.
  -- Added in schema version 24.
  archived_at TEXT,
  -- When the conversation was pinned/starred by its creator. NULL means unpinned.
  -- Added in schema version 58.
  pinned_at TEXT,
  title      TEXT NOT NULL,
  -- Full-text search vector over the title (see docs/chat-search.md).
  -- A STORED generated column: Postgres maintains it on every write, so
  -- it can never go stale, and the same DDL runs on pg and PGlite.
  -- Added in schema version 16.
  search_vector TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, ''))) STORED,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Projects (see docs/projects.md). A project groups conversations, carries
-- custom instructions applied to every run in it, and owns shared file
-- context (project rows in chat_attachments). Org-scoped; deleting a
-- project unassigns its conversations instead of deleting them.
-- Added in schema version 11.
CREATE TABLE IF NOT EXISTS projects (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  name         TEXT NOT NULL,
  description  TEXT,
  instructions TEXT,
  -- Weighted full-text search vector (see docs/chat-search.md): a name
  -- match outranks a description mention, which outranks instructions.
  -- Added in schema version 16.
  search_vector TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(name, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(description, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(instructions, '')), 'C')
  ) STORED,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- Sealed provider credentials (Settings → Providers). One row per org and
-- provider id; secret_ciphertext is the AES-256-GCM envelope from
-- settings.ts under INSTANCE_SECRET_KEY and is never returned by any API.
-- env_var is the environment variable the key is injected under for local
-- agent runs (e.g. ANTHROPIC_API_KEY); remote devices receive the key by
-- explicit delivery into their OpenCode config, or use their own
-- 'opencode auth login' (see docs/providers-models.md).
CREATE TABLE IF NOT EXISTS provider_credentials (
  org_id            TEXT NOT NULL,
  provider          TEXT NOT NULL,
  env_var           TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (org_id, provider)
);

-- Delivered provider credentials (Settings → Providers, remote delivery).
-- One row per org, device and provider id: the record that the hub wrote its
-- sealed key for this provider into the device's OpenCode config. The secret
-- itself is never stored here — secret_sha256 is a keyed hash of the delivered
-- key (device/delivery-fingerprint.ts), which identifies it (and guards removal against a key the device user
-- replaced meanwhile) without being usable as a credential. Rows are removed
-- only by the undeliver endpoint; clearing the hub credential does not
-- remove delivered copies — remove them per device first.
CREATE TABLE IF NOT EXISTS device_provider_credentials (
  org_id        TEXT NOT NULL,
  device_id     TEXT NOT NULL,
  provider      TEXT NOT NULL,
  env_var       TEXT NOT NULL,
  secret_sha256 TEXT NOT NULL,
  delivered_at  TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (org_id, device_id, provider)
);

-- MCP server definitions (Settings → Providers, MCP connector management).
-- One row per org and server name. The command/URL are not secrets and are
-- stored in the clear so the list can show them; environment variables
-- (local) and headers (remote) may carry tokens, so they are sealed with
-- AES-256-GCM under INSTANCE_SECRET_KEY exactly like provider credentials
-- (see src/mcp.ts) and are never returned, logged or audited. A NULL sealed
-- column means the map is empty.
CREATE TABLE IF NOT EXISTS mcp_servers (
  org_id                 TEXT NOT NULL,
  name                   TEXT NOT NULL,
  type                   TEXT NOT NULL,
  command_json           TEXT,
  url                    TEXT,
  environment_ciphertext TEXT,
  headers_ciphertext     TEXT,
  enabled                INTEGER NOT NULL DEFAULT 1,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  PRIMARY KEY (org_id, name)
);

-- Delivered MCP servers (Settings → Providers, MCP connector management).
-- One row per org, device and server name: the record that the hub wrote
-- this server into the device's OpenCode config (mcp.servers.<name>). The
-- delivered entry itself is never stored here — config_sha256 is the
-- keyed hash of its canonical JSON (device/delivery-fingerprint.ts), which identifies it (and guards removal
-- against an entry the device user changed meanwhile) without being usable
-- as a credential. The type column is kept so the status endpoint can still
-- list a delivery whose definition was deleted. Rows are removed only by the
-- undeliver endpoint; deleting the hub definition does not remove delivered
-- copies — remove them per device first.
CREATE TABLE IF NOT EXISTS device_mcp_servers (
  org_id                   TEXT NOT NULL,
  device_id                TEXT NOT NULL,
  name                     TEXT NOT NULL,
  type                     TEXT NOT NULL,
  config_sha256            TEXT NOT NULL,
  enabled                  INTEGER NOT NULL DEFAULT 1,
  has_personal_credentials INTEGER NOT NULL DEFAULT 0,
  credentials_stale        INTEGER NOT NULL DEFAULT 0,
  delivered_at             TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  PRIMARY KEY (org_id, device_id, name)
);

-- Local provider endpoints (Settings → Providers, local providers).
-- One row per org, device and provider id: a local endpoint (Ollama,
-- LM Studio, vLLM, or another OpenAI-compatible server) configured for
-- that device, with its base URL. A custom endpoint also stores its model
-- list (models_json); built-in kinds are discovered live, so theirs is
-- NULL. api_key_ciphertext (schema version 12) is the endpoint's optional
-- API key, sealed with AES-256-GCM under INSTANCE_SECRET_KEY exactly like
-- a provider credential — most local servers need no key, but one that
-- requires a Bearer key cannot be probed or run without it; the plaintext
-- is never stored or returned. delivered_at / delivered_sha256 record a delivery of the
-- endpoint into a remote device's OpenCode config (NULL when never
-- delivered, or for a local device, which needs no delivery): the keyed hash
-- of the canonical delivered entry, which identifies it and guards
-- removal against an entry the device user changed meanwhile. Rows are
-- removed only by the endpoint delete endpoint, which refuses while a
-- delivery stands — remove the delivery per device first.
CREATE TABLE IF NOT EXISTS device_local_providers (
  org_id          TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  provider        TEXT NOT NULL,
  kind            TEXT NOT NULL,
  base_url        TEXT NOT NULL,
  models_json     TEXT,
  api_key_ciphertext TEXT,
  delivered_at    TEXT,
  delivered_sha256 TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (org_id, device_id, provider)
);

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role            TEXT NOT NULL,
  content         TEXT NOT NULL,
  tool_name       TEXT,
  -- Set when a checkpoint rewind undid the run this message belongs to
  -- (see docs/checkpoints.md). The message stays visible, struck through
  -- in the UI; it is never hard-deleted by a rewind. Added in schema
  -- version 17.
  rewound         INTEGER NOT NULL DEFAULT 0,
  -- Full-text search vector over the content (see docs/chat-search.md).
  -- Added in schema version 16.
  search_vector   TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(content, ''))) STORED,
  created_at      TEXT NOT NULL
);

-- Chat attachments (see docs/operations.md §4 and routes/attachments.ts).
-- The bytes live in the database as base64 TEXT, following the existing
-- convention that durable values are TEXT columns; the 5 MB per-file limit
-- in routes/attachments.ts bounds the bloat. data_base64 is never returned
-- by list endpoints, only by the single-attachment download route.
--
-- Since schema version 11 an attachment belongs to exactly one scope: a
-- conversation (conversation_id set) or a project (project_id set, see
-- docs/projects.md). The scope check below enforces that; project
-- attachments are shared file context for every conversation in the project.
CREATE TABLE IF NOT EXISTS chat_attachments (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL,
  conversation_id TEXT,
  project_id      TEXT,
  filename        TEXT NOT NULL,
  mime_type       TEXT NOT NULL,
  size_bytes      INTEGER NOT NULL,
  data_base64     TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  CHECK ((conversation_id IS NULL) <> (project_id IS NULL))
);

CREATE TABLE IF NOT EXISTS usage_events (
  id                 TEXT PRIMARY KEY,
  org_id             TEXT NOT NULL,
  conversation_id    TEXT,
  -- Who ran the turn, on which device, with which model. Captured from the
  -- run state at accounting time (schema version 20, see docs/usage.md).
  -- Nullable: rows written before v20 have no values here, and aggregations
  -- fall back to the conversation row, then to an explicit "unknown" bucket.
  user_id            TEXT,
  device_id          TEXT,
  model              TEXT,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  context_used       INTEGER NOT NULL DEFAULT 0,
  duration_ms        INTEGER NOT NULL DEFAULT 0,
  ttft_ms            INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_quotas (
  org_id              TEXT PRIMARY KEY,
  monthly_token_limit BIGINT,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  actor_user_id TEXT,
  action        TEXT NOT NULL,
  target_type   TEXT,
  target_id     TEXT,
  metadata_json TEXT,
  ip            TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oidc_states (
  state         TEXT PRIMARY KEY,
  nonce         TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  redirect_uri  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL
);

-- Email invitations (see src/invites.ts). One row per invite: the token itself
-- is never stored — only its SHA-256 hash (token_hash). An invite is
-- single-use (used_at set on accept) and expires (expires_at, 7 days from
-- creation). Invites are org-scoped; accepting one creates the account and the
-- membership in that org. Added in schema version 6.
CREATE TABLE IF NOT EXISTS org_invites (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  email      TEXT NOT NULL,
  name       TEXT NOT NULL,
  role       TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_at    TEXT NULL
);

-- Consumed one-time hand-off tokens for GET /api/workspaces/:id/open (see
-- src/handoff-tokens.ts). A row exists only for a token that has been
-- redeemed: the insert is the single-use decision point (the jti primary
-- key rejects a replay), and rows are pruned once the token would have
-- expired anyway. The token itself is a signed bearer value and is never
-- stored. Added in schema version 13.
CREATE TABLE IF NOT EXISTS workspace_handoff_tokens (
  jti          TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspace_handoff_tokens_expires
  ON workspace_handoff_tokens (expires_at);

-- Notifications (see src/notifications.ts). One row per notification for one
-- user: run lifecycle events (finished / failed / approval needed) created by
-- the chat routes for the run's owner. data_json carries the type-specific
-- payload (for approval_needed: the pending permission's request id, tool and
-- the allow/reject option ids the notification actions answer with). read_at
-- is set by the mark-read endpoints; resolved_at is set on approval
-- notifications once the approval is answered through any path (or the run
-- ends), so stale Approve/Deny actions disappear. Added in schema version 14.
CREATE TABLE IF NOT EXISTS notifications (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  org_id          TEXT NOT NULL,
  type            TEXT NOT NULL,
  title           TEXT NOT NULL,
  body            TEXT NOT NULL,
  conversation_id TEXT,
  data_json       TEXT,
  read_at         TEXT,
  resolved_at     TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_created
  ON notifications (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_conversation
  ON notifications (conversation_id);

-- Web Push subscriptions (see src/notifications.ts). One row per browser
-- push endpoint (globally unique); subscription_json is the browser's
-- PushSubscription JSON (endpoint + p256dh/auth keys the browser generated —
-- they are delivery credentials for that browser only, not account secrets,
-- and are never returned by any API). Rows are deleted when the push service
-- answers 404/410 (subscription gone) or the user unsubscribes.
-- Added in schema version 14.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  endpoint          TEXT NOT NULL UNIQUE,
  subscription_json TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
  ON push_subscriptions (user_id);

-- Per-user notification preferences (see src/notifications.ts). Absent row =
-- the defaults (all three events on in-app, push off). Added in schema
-- version 14.
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id         TEXT PRIMARY KEY,
  run_finished    INTEGER NOT NULL DEFAULT 1,
  run_failed      INTEGER NOT NULL DEFAULT 1,
  approval_needed INTEGER NOT NULL DEFAULT 1,
  push_enabled    INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL
);

-- Finished runs (Mission Control, see routes/activity.ts). One row per run,
-- written when the run finishes: the durable half of the activity feed (the
-- live half is the in-memory run registry in src/runs.ts). Only ids and the
-- model/harness are stored; names are joined at read time so renames show
-- through and deleted rows degrade to placeholders. Rows older than 7 days
-- are pruned opportunistically by the activity route. Added in schema
-- version 14.
CREATE TABLE IF NOT EXISTS finished_runs (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  model           TEXT,
  harness         TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  finished_at     TEXT NOT NULL,
  outcome         TEXT NOT NULL,
  -- Name of the scheduled task that fired this run, when it was one
  -- (see docs/scheduled-tasks.md). A snapshot like the notification
  -- display names: renaming the task does not rewrite history. NULL for
  -- interactive runs. Added in schema version 15.
  scheduled_task_name TEXT,
  error               TEXT,
  assistant_message_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_finished_runs_org_finished
  ON finished_runs (org_id, finished_at);

-- Replies still being written (see src/interrupted-runs.ts). A row lives as
-- long as its run; one whose hub stopped beating is turned into a partial
-- reply marked interrupted. Runtime state only: never in backups.
CREATE TABLE IF NOT EXISTS open_runs (
  run_id          TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  model           TEXT,
  harness         TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  scheduled_task_name TEXT,
  leaf_message_id TEXT NOT NULL,
  content         TEXT NOT NULL DEFAULT '',
  parts_json      TEXT,
  heartbeat_at    TEXT NOT NULL
);

-- Scheduled tasks (see docs/scheduled-tasks.md). One row per task, owned
-- by one user in one org: a prompt the hub fires unattended on a 5-field
-- cron evaluated in the task's IANA timezone. The target is either a fresh
-- conversation per fire built from the stored device/model/cwd/plan_mode/
-- project columns, or — when conversation_id is set — that one bound
-- conversation, whose own stored settings then rule. next_run_at is the
-- hub-computed next fire instant (NULL while disabled); last_* snapshot
-- the most recent fire's outcome for the list view. Added in schema
-- version 15.
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  name            TEXT NOT NULL,
  prompt          TEXT NOT NULL,
  harness         TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  model           TEXT,
  cwd             TEXT,
  plan_mode       INTEGER NOT NULL DEFAULT 0,
  project_id      TEXT,
  conversation_id TEXT,
  cron            TEXT NOT NULL,
  timezone        TEXT NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 1,
  next_run_at     TEXT,
  last_run_at     TEXT,
  last_outcome    TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
  ON scheduled_tasks (enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_owner
  ON scheduled_tasks (org_id, user_id);

-- One row per fire of a scheduled task (its run history). A fire that
-- became a run carries the conversation id and starts as 'running'; the
-- outcome is reconciled from finished_runs by the scheduler (see
-- src/scheduled-tasks.ts). A fire that never became a run (device gone,
-- quota exhausted, previous run still in flight) is 'failed' / 'skipped'
-- with the reason in error. Added in schema version 15.
CREATE TABLE IF NOT EXISTS scheduled_task_runs (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  org_id          TEXT NOT NULL,
  fired_at        TEXT NOT NULL,
  kind            TEXT NOT NULL,
  status          TEXT NOT NULL,
  conversation_id TEXT,
  error           TEXT,
  finished_at     TEXT
);
-- Checkpoints (see docs/checkpoints.md). One row per run of a
-- conversation: the hub-side record that lets a user rewind the run's
-- file changes on the conversation's device. The pre-images live in
-- checkpoint_files; the checkpoint row itself carries only identity,
-- timing and the rewind marker. Added in schema version 17.
CREATE TABLE IF NOT EXISTS checkpoints (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  -- The user message that started the run; the rewind anchor (messages
  -- after it are flagged rewound). NULL only for rows that predate the
  -- anchor being recorded.
  user_message_id TEXT,
  cwd             TEXT,
  created_at      TEXT NOT NULL,
  finished_at     TEXT,
  -- Set when this checkpoint was the target of the conversation's most
  -- recent rewind; cleared on the others by that same rewind.
  rewound_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_conversation
  ON checkpoints (conversation_id, created_at);

-- One row per file a checkpoint knows about. preimage_base64 is the
-- file's content BEFORE the run's first observed change to it, stored
-- base64 like chat_attachments; it is never returned by any API (the
-- list endpoint reports only path/kind/captured). existed_before is 1
-- when the file existed at capture time, 0 when the run created it,
-- NULL when existence could not be determined (no device files API).
-- captured is 1 only when a usable pre-image (or a proven absence) was
-- recorded; otherwise reason says why (size cap, not a text file, no
-- files API, post-hoc git sighting without a pre-image, ...).
-- Added in schema version 17.
-- A second row per path with capture = 'after' holds what the run left
-- behind (content and existence), for line counts, review and undo; it
-- becomes 'undone' once an undo or rewind restores the file.
CREATE TABLE IF NOT EXISTS checkpoint_files (
  id              TEXT PRIMARY KEY,
  checkpoint_id   TEXT NOT NULL,
  position        INTEGER NOT NULL,
  path            TEXT NOT NULL,
  kind            TEXT NOT NULL,
  existed_before  INTEGER,
  preimage_base64 TEXT,
  captured        INTEGER NOT NULL DEFAULT 0,
  capture         TEXT NOT NULL,
  reason          TEXT,
  size_bytes      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_checkpoint_files_checkpoint
  ON checkpoint_files (checkpoint_id, position);

-- Offline queue (see docs/offline-queue.md). One row per prompt sent to
-- an existing conversation whose open-terminal device was unhealthy at
-- send time: the prompt payload exactly as a normal send accepts it
-- (text + attachment ids; the conversation's stored model/cwd/plan mode
-- rule at drain time, like a scheduled fire into a bound conversation).
-- status: 'queued' while waiting, 'started' once the drain started its
-- run (the row then leaves the visible list — the run's user message
-- replaces it), 'expired' after 24 h undelivered (visible record, plus a
-- system message in the conversation), 'failed' when the drain could
-- not start it for a permanent reason (error says why). Cancelled items
-- are deleted by the cancel endpoint. Added in schema version 18.
CREATE TABLE IF NOT EXISTS queued_prompts (
  id                TEXT PRIMARY KEY,
  org_id            TEXT NOT NULL,
  conversation_id   TEXT NOT NULL,
  user_id           TEXT NOT NULL,
  device_id         TEXT NOT NULL,
  text              TEXT NOT NULL,
  attachment_ids_json TEXT,
  status            TEXT NOT NULL DEFAULT 'queued',
  error             TEXT,
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  resolved_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_queued_prompts_conversation
  ON queued_prompts (conversation_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_queued_prompts_status
  ON queued_prompts (status, created_at);

-- Saved prompts / prompt library (see docs/prompt-library.md). One row
-- per saved prompt. Exactly one scope is set (the CHECK enforces it):
-- user scope carries user_id (project_id NULL) and the prompt is private
-- to that user — no other user, org admin included, can read it through
-- any route; project scope carries project_id (user_id NULL) and the
-- prompt follows the project's own visibility/edit rules. The name is
-- the slash-command trigger; it is unique case-insensitively within its
-- scope: per (org, owner) for user prompts, per project for project
-- prompts (the two partial unique indexes below). Added in schema
-- version 19.
CREATE TABLE IF NOT EXISTS saved_prompts (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL,
  user_id     TEXT,
  project_id  TEXT,
  name        TEXT NOT NULL,
  body        TEXT NOT NULL,
  description TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  CONSTRAINT saved_prompts_scope_check CHECK (
    (user_id IS NOT NULL AND project_id IS NULL) OR
    (user_id IS NULL AND project_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_prompts_user_name
  ON saved_prompts (org_id, user_id, lower(name)) WHERE project_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_prompts_project_name
  ON saved_prompts (project_id, lower(name)) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_saved_prompts_user
  ON saved_prompts (org_id, user_id, name);
CREATE INDEX IF NOT EXISTS idx_saved_prompts_project
  ON saved_prompts (project_id, name);

CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task
  ON scheduled_task_runs (task_id, fired_at);
CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_conversation
  ON scheduled_task_runs (conversation_id);

-- Stored rich artifacts (see docs/artifacts.md, "Stored rich artifacts").
-- The derived fence artifacts (html/markdown/svg/code) stay ephemeral;
-- the rich kinds (document/sheet/slides) are materialized here when a
-- run's reply carries their fences, and can also be created directly
-- through the API. Content lives in rich_artifact_versions: version 1
-- is the original content and every edit appends a new version — rows
-- are never rewritten, so history is durable. source_ref is the
-- extractor's stable id ('<messageId>#artifact-<n>') for materialized
-- artifacts and makes materialization idempotent per message; it is
-- NULL for API-created artifacts. Deleting a conversation or project
-- does not delete its artifacts (they outlive the chat, like the files
-- an agent writes); the links simply go stale. Added in schema
-- version 22.
CREATE TABLE IF NOT EXISTS rich_artifacts (
  id                TEXT PRIMARY KEY,
  org_id            TEXT NOT NULL,
  conversation_id   TEXT,
  project_id        TEXT,
  source_message_id TEXT,
  source_ref        TEXT,
  kind              TEXT NOT NULL CHECK (kind IN ('document', 'sheet', 'slides', 'app', 'model3d')),
  title             TEXT NOT NULL,
  origin            TEXT NOT NULL CHECK (origin IN ('run', 'user')),
  created_by        TEXT,
  current_version   INTEGER NOT NULL DEFAULT 1,
  org_share_token      TEXT,
  org_shared_at        TEXT,
  org_share_expires_at TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);
ALTER TABLE rich_artifacts ADD COLUMN IF NOT EXISTS org_share_token TEXT;
ALTER TABLE rich_artifacts ADD COLUMN IF NOT EXISTS org_shared_at TEXT;
ALTER TABLE rich_artifacts ADD COLUMN IF NOT EXISTS org_share_expires_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_rich_artifacts_org_share_token
  ON rich_artifacts (org_share_token) WHERE org_share_token IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_rich_artifacts_source_ref
  ON rich_artifacts (org_id, source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_rich_artifacts_org_updated
  ON rich_artifacts (org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_rich_artifacts_conversation
  ON rich_artifacts (conversation_id);

CREATE TABLE IF NOT EXISTS rich_artifact_versions (
  id          TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version     INTEGER NOT NULL,
  content     TEXT NOT NULL,
  created_by  TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (artifact_id, version)
);
CREATE INDEX IF NOT EXISTS idx_rich_artifact_versions_artifact
  ON rich_artifact_versions (artifact_id, version);

-- Rich artifact versions belong to their artifact (schema version 23):
-- the foreign key makes orphan version rows impossible at the storage
-- layer and cascades an artifact delete to its versions. (The delete
-- route is transactional too; this is the backstop, and it closes the
-- race where a version append landed between the two deletes of the
-- pre-v23 delete path.) Version rows already orphaned that way are
-- removed first so the constraint validates on existing databases.
DELETE FROM rich_artifact_versions
 WHERE NOT EXISTS (
   SELECT 1 FROM rich_artifacts WHERE rich_artifacts.id = rich_artifact_versions.artifact_id
 );
ALTER TABLE rich_artifact_versions DROP CONSTRAINT IF EXISTS rich_artifact_versions_artifact_fk;
ALTER TABLE rich_artifact_versions ADD CONSTRAINT rich_artifact_versions_artifact_fk
  FOREIGN KEY (artifact_id) REFERENCES rich_artifacts (id) ON DELETE CASCADE;

-- Per-org OIDC/SSO defaults (see src/org-oidc.ts). An org records its
-- preferred IdP issuer (a guard, not a second IdP: the deployment still has
-- one IdP config), the default role for SSO-provisioned members, and a
-- group→role mapping applied at provisioning time. All three are optional;
-- absent means "fall back to the deployment-level OIDC settings". Added in
-- schema version 6.
CREATE TABLE IF NOT EXISTS org_oidc_settings (
  org_id                 TEXT PRIMARY KEY,
  issuer                 TEXT NULL,
  default_role           TEXT NULL,
  group_role_mapping_json TEXT NULL,
  updated_at             TEXT NOT NULL
);

-- Durable OIDC account bindings. The provider issuer and subject identify the
-- external account; email is only used when an explicit link policy permits a
-- first binding and is never the identity key on subsequent logins.
CREATE TABLE IF NOT EXISTS oidc_identities (
  issuer     TEXT NOT NULL,
  subject    TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (issuer, subject)
);

-- Instance-wide administration. The first account that registers on a fresh
-- deployment becomes the instance admin and is the only role allowed to read
-- or change the DB-backed instance settings (Settings → Instance). One row per
-- admin; user_id is unique by primary key.
CREATE TABLE IF NOT EXISTS instance_admins (
  user_id TEXT PRIMARY KEY
);

-- DB-backed instance settings (OIDC/SSO, audit retention, OpenChamber image).
-- One row per setting key; value_json holds a JSON value. Secrets are never
-- stored in plaintext: the OIDC client secret row holds AES-256-GCM ciphertext
-- (see settings.ts). Rows are absent when the setting falls back to the
-- environment/default.
CREATE TABLE IF NOT EXISTS instance_settings (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user        ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_user     ON memberships (user_id);
CREATE INDEX IF NOT EXISTS idx_devices_org          ON devices (org_id);
CREATE INDEX IF NOT EXISTS idx_workspaces_org       ON workspaces (org_id);
CREATE INDEX IF NOT EXISTS idx_conversations_org    ON conversations (org_id);
CREATE INDEX IF NOT EXISTS idx_conversations_device ON conversations (device_id);
CREATE INDEX IF NOT EXISTS idx_provider_credentials_org ON provider_credentials (org_id);
CREATE INDEX IF NOT EXISTS idx_mcp_servers_org          ON mcp_servers (org_id);
CREATE INDEX IF NOT EXISTS idx_device_mcp_servers_device ON device_mcp_servers (org_id, device_id);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_id);
CREATE INDEX IF NOT EXISTS idx_chat_attachments_conversation ON chat_attachments (conversation_id);
CREATE INDEX IF NOT EXISTS idx_usage_org            ON usage_events (org_id);
CREATE INDEX IF NOT EXISTS idx_usage_conversation   ON usage_events (conversation_id);
CREATE INDEX IF NOT EXISTS idx_audit_org_created    ON audit_events (org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_oidc_states_expires   ON oidc_states (expires_at);
CREATE INDEX IF NOT EXISTS idx_oidc_identities_user   ON oidc_identities (user_id);
CREATE INDEX IF NOT EXISTS idx_org_invites_org        ON org_invites (org_id);
CREATE INDEX IF NOT EXISTS idx_org_invites_token_hash ON org_invites (token_hash);

ALTER TABLE devices ADD COLUMN IF NOT EXISTS config_json TEXT;

-- Per-conversation model selection (see docs/providers-models.md). Nullable:
-- NULL means the device's default model. Added in schema version 3.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS model TEXT;

-- Per-conversation working directory for remote agent sessions (see
-- docs/remote-execution.md). Nullable: NULL means the device user's home.
-- Added in schema version 4.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS cwd TEXT;

-- Per-conversation plan mode (see docs/cowork-ux.md). 0 means normal mode.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS plan_mode INTEGER NOT NULL DEFAULT 0;

-- Projects (see docs/projects.md). Nullable: NULL means ungrouped.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS project_id TEXT;

-- Conversation archiving (see docs/cowork-ux.md). Nullable: NULL means
-- the conversation is active. Added in schema version 24.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS archived_at TEXT;

-- Project attachments (see docs/projects.md). An attachment belongs to
-- exactly one scope: a conversation (conversation_id set) or a project
-- (project_id set). Existing databases hold conversation attachments only,
-- so dropping the NOT NULL and adding the scope check preserves every row;
-- fresh databases get both from the CREATE TABLE above.
ALTER TABLE chat_attachments ADD COLUMN IF NOT EXISTS project_id TEXT;
ALTER TABLE chat_attachments ALTER COLUMN conversation_id DROP NOT NULL;
ALTER TABLE chat_attachments DROP CONSTRAINT IF EXISTS chat_attachments_scope_check;
ALTER TABLE chat_attachments ADD CONSTRAINT chat_attachments_scope_check
  CHECK ((conversation_id IS NULL) <> (project_id IS NULL));

-- Indexes on the new columns live here, after the ALTERs above: on a
-- pre-v11 database the columns do not exist until those ALTERs run, and
-- an index created earlier in this script would fail the whole migration.
CREATE INDEX IF NOT EXISTS idx_projects_org ON projects (org_id);
CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations (project_id);
CREATE INDEX IF NOT EXISTS idx_chat_attachments_project ON chat_attachments (project_id);

-- Attachments shown on a message (see docs/operations.md §4). JSON array of
-- ChatAttachment metadata (never the bytes); NULL means "no attachments".
-- Added in schema version 7.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachments_json TEXT;

-- Rewound flag on messages (see docs/checkpoints.md). Fresh databases
-- get the column from the CREATE TABLE above. Added in schema version 17.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS rewound INTEGER NOT NULL DEFAULT 0;

-- Optional API key for a local provider endpoint that requires one
-- (see docs/providers-models.md "Local providers"). Sealed ciphertext
-- (AES-256-GCM under INSTANCE_SECRET_KEY); NULL means the endpoint is
-- keyless, which is the usual case for Ollama / LM Studio / vLLM.
-- Added in schema version 12.
ALTER TABLE device_local_providers ADD COLUMN IF NOT EXISTS api_key_ciphertext TEXT;

-- Scheduled-task tag on finished runs (see docs/scheduled-tasks.md).
-- NULL for interactive runs. Added in schema version 15 (the table itself
-- is created above for fresh databases; this ALTER upgrades existing ones).
ALTER TABLE finished_runs ADD COLUMN IF NOT EXISTS scheduled_task_name TEXT;

-- Remote-desktop workspace links (see docs/admin-settings.md). Existing
-- databases predate the kind, so the CHECK constraint is widened in place;
-- fresh databases get the widened CHECK from the CREATE TABLE above.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS device_id TEXT;
ALTER TABLE workspaces DROP CONSTRAINT IF EXISTS workspaces_kind_check;
ALTER TABLE workspaces ADD CONSTRAINT workspaces_kind_check
  CHECK (kind IN ('openchamber', 'open-terminal', 'remote-desktop'));

-- MoreHelm-provisioned workspace metadata (null for external links added by
-- URL). Kept nullable so the registry keeps working unchanged for hand-added
-- OpenChamber / Open Terminal links.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS container_name TEXT;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS http_port INTEGER;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS https_port INTEGER;
-- Sealed OpenChamber UI password for one-click sign-in (AES-256-GCM ciphertext,
-- see settings.ts). Nullable: external links and pre-SSO provisioned rows have
-- no stored credential, and GET /api/workspaces/:id/open treats that as a 409.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS secret_ciphertext TEXT;

-- Full-text search vectors (see docs/chat-search.md). The generated
-- columns backfill existing rows automatically when added; fresh
-- databases get them from the CREATE TABLEs above. The GIN indexes live
-- here, after the ALTERs, for the same reason as the project indexes:
-- on a pre-v16 database the columns do not exist until now.
-- Added in schema version 16.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS search_vector TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, ''))) STORED;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS computer_use INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS search_vector TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(content, ''))) STORED;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS search_vector TSVECTOR GENERATED ALWAYS AS (
  setweight(to_tsvector('english', coalesce(name, '')), 'A') ||
  setweight(to_tsvector('english', coalesce(description, '')), 'B') ||
  setweight(to_tsvector('english', coalesce(instructions, '')), 'C')
) STORED;
CREATE INDEX IF NOT EXISTS idx_conversations_search ON conversations USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS idx_messages_search ON messages USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS idx_projects_search ON projects USING GIN (search_vector);

-- Usage dimensions (see docs/usage.md). The run path knows the user, device
-- and model at accounting time, so usage_events records them directly instead
-- of forcing aggregations to reconstruct them from the conversation (which
-- can be renamed, re-modelled or deleted). Nullable: pre-v20 rows stay NULL
-- and aggregate under an "unknown" bucket (with a conversation fallback).
-- Added in schema version 20.
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS device_id TEXT;
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS model TEXT;
CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_events (org_id, user_id);
CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_events (org_id, created_at);

-- First-instance-admin migration: an existing deployment that predates
-- instance settings gets its earliest account promoted the first time the new
-- schema is applied. The statement is a no-op once instance_admins has any
-- row (and on a fresh database with no users), so it is safe on every boot.
INSERT INTO instance_admins (user_id)
SELECT u.id
  FROM users u
 WHERE NOT EXISTS (SELECT 1 FROM instance_admins)
 ORDER BY u.created_at ASC, u.id ASC
 LIMIT 1;

-- Node pairing codes (schema version 21, see docs/add-computers.md). A
-- workspace owner/admin mints a single-use, short-lived code in the Devices
-- panel; the node installer exchanges it at POST /api/pair/claim for a
-- device row in the minting org. Only the code's SHA-256 hash is stored, so
-- a database leak does not leak claimable codes. Rows are tiny and
-- ephemeral; claimed/expired rows are kept for auditability of the flow.
CREATE TABLE IF NOT EXISTS pairing_codes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  device_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_hash ON pairing_codes (code_hash);

${ENROLLMENT_SCHEMA_SQL}
${DESKTOP_SIGNIN_SCHEMA_SQL}
-- Per-user device isolation + conversation sharing (schema version 25).
-- Devices gain an owner; the backfill prefers the strongest surviving evidence
-- of who registered each device: the pairing code creator, then the
-- actor of the device.create / device.pairing_claim audit event, then
-- the org owner (role-ranked). The UPDATEs only touch rows whose owner
-- is still NULL, so re-running this script on every boot is a no-op
-- once owners are set.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS disconnected_at TEXT;

-- Device-registration policy (schema version 26): which org roles may
-- add devices, as a JSON role array on the org row (NULL = the default,
-- all roles). See src/org-device-settings.ts.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS device_registration_roles_json TEXT;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS device_registration_updated_at TEXT;
UPDATE devices d
   SET owner_user_id = pc.created_by
  FROM pairing_codes pc
 WHERE pc.device_id = d.id
   AND d.owner_user_id IS NULL;
UPDATE devices d
   SET owner_user_id = (
         SELECT ae.actor_user_id
           FROM audit_events ae
          WHERE ae.target_type = 'device'
            AND ae.target_id = d.id
            AND ae.action IN ('device.create', 'device.pairing_claim')
            AND ae.actor_user_id IS NOT NULL
          ORDER BY ae.created_at ASC
          LIMIT 1
       )
 WHERE d.owner_user_id IS NULL
   AND EXISTS (
         SELECT 1
           FROM audit_events ae
          WHERE ae.target_type = 'device'
            AND ae.target_id = d.id
            AND ae.action IN ('device.create', 'device.pairing_claim')
            AND ae.actor_user_id IS NOT NULL
       );
UPDATE devices d
   SET owner_user_id = (
         SELECT m.user_id
           FROM memberships m
          WHERE m.org_id = d.org_id
          ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                   m.user_id ASC
          LIMIT 1
       )
 WHERE d.owner_user_id IS NULL;

-- Conversation sharing (schema version 25): a row means the
-- conversation creator granted that user view access. Prompting stays
-- creator-only; a sharee continues by forking onto their own device.
CREATE TABLE IF NOT EXISTS conversation_shares (
  conversation_id     TEXT NOT NULL,
  org_id              TEXT NOT NULL,
  shared_with_user_id TEXT NOT NULL,
  created_by          TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  PRIMARY KEY (conversation_id, shared_with_user_id)
);
CREATE INDEX IF NOT EXISTS idx_conversation_shares_user
  ON conversation_shares (org_id, shared_with_user_id);

-- Cross-chat memory (schema version 27): per-user facts and
-- preferences injected into fresh sessions across every device.
CREATE TABLE IF NOT EXISTS user_memories (
  id                     TEXT PRIMARY KEY,
  org_id                 TEXT NOT NULL,
  user_id                TEXT NOT NULL,
  content                TEXT NOT NULL,
  category               TEXT NOT NULL DEFAULT 'fact',
  source                 TEXT NOT NULL DEFAULT 'user',
  source_conversation_id TEXT,
  enabled                INTEGER NOT NULL DEFAULT 1,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_memories_owner
  ON user_memories (org_id, user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS user_memory_settings (
  org_id               TEXT NOT NULL,
  user_id              TEXT NOT NULL,
  enabled              INTEGER NOT NULL DEFAULT 1,
  auto_extract_enabled INTEGER NOT NULL DEFAULT 0,
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

-- Interactive HTML app artifacts (schema version 28) & 3D model artifacts (schema version 57):
-- widen rich_artifacts_kind_check on upgraded databases to include 'app' and 'model3d'.
ALTER TABLE rich_artifacts DROP CONSTRAINT IF EXISTS rich_artifacts_kind_check;
ALTER TABLE rich_artifacts
  ADD CONSTRAINT rich_artifacts_kind_check CHECK (kind IN ('document', 'sheet', 'slides', 'app', 'model3d'));

-- Research mode (schema version 29): long-running multi-source
-- runs tracked alongside Mission Control and culminating in a report artifact.
CREATE TABLE IF NOT EXISTS research_runs (
  id                 TEXT PRIMARY KEY,
  org_id             TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  device_id          TEXT NOT NULL,
  conversation_id    TEXT NOT NULL,
  project_id         TEXT,
  topic              TEXT NOT NULL,
  depth              TEXT NOT NULL DEFAULT 'standard',
  sources_json       TEXT,
  status             TEXT NOT NULL DEFAULT 'running',
  report_artifact_id TEXT,
  error              TEXT,
  created_at         TEXT NOT NULL,
  finished_at        TEXT
);
CREATE INDEX IF NOT EXISTS idx_research_runs_owner
  ON research_runs (org_id, user_id, created_at DESC);

-- Custom instructions and response styles (schema version 30):
-- separate store from cross-chat memory, per-user within an org.
CREATE TABLE IF NOT EXISTS user_instructions (
  org_id         TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  instructions   TEXT NOT NULL DEFAULT '',
  response_style TEXT NOT NULL DEFAULT 'default',
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

-- Per-user sealed MCP credential overrides & per-conversation MCP toggles
-- (schema version 33).
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS enabled_mcp_servers_json TEXT;

CREATE TABLE IF NOT EXISTS user_mcp_credentials (
  org_id                 TEXT NOT NULL,
  user_id                TEXT NOT NULL,
  server_name            TEXT NOT NULL,
  environment_ciphertext TEXT,
  headers_ciphertext     TEXT,
  definition_sha256      TEXT,
  updated_at             TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id, server_name)
);
CREATE INDEX IF NOT EXISTS idx_user_mcp_credentials_owner
  ON user_mcp_credentials (org_id, user_id);

-- Org-managed Skills (SKILL.md) and Plugin Bundles (schema version 34).
CREATE TABLE IF NOT EXISTS org_skills (
  org_id         TEXT NOT NULL,
  slug           TEXT NOT NULL,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  content        TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  source_repo    TEXT,
  enabled        INTEGER NOT NULL DEFAULT 1,
  version        INTEGER NOT NULL DEFAULT 1,
  created_by     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (org_id, slug)
);

CREATE TABLE IF NOT EXISTS device_org_skills (
  org_id         TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  slug           TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  delivered_path TEXT NOT NULL,
  delivered_at   TEXT NOT NULL,
  PRIMARY KEY (org_id, device_id, slug)
);

CREATE TABLE IF NOT EXISTS org_plugins (
  org_id           TEXT NOT NULL,
  slug             TEXT NOT NULL,
  name             TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  version          TEXT NOT NULL DEFAULT '1.0.0',
  mcp_servers_json TEXT NOT NULL DEFAULT '[]',
  skill_slugs_json TEXT NOT NULL DEFAULT '[]',
  rules_markdown   TEXT NOT NULL DEFAULT '',
  enabled          INTEGER NOT NULL DEFAULT 1,
  created_by       TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (org_id, slug)
);

-- Org Governance Pack (schema version 35).
CREATE TABLE IF NOT EXISTS org_governance_policies (
  org_id                         TEXT PRIMARY KEY,
  mandatory_instructions         TEXT NOT NULL DEFAULT '',
  allow_computer_use             INTEGER NOT NULL DEFAULT 1,
  allow_ephemeral_chats          INTEGER NOT NULL DEFAULT 1,
  allow_org_artifact_links       INTEGER NOT NULL DEFAULT 1,
  require_sso_login              INTEGER NOT NULL DEFAULT 0,
  allowed_models_json            TEXT,
  per_user_monthly_token_limit   BIGINT,
  conversation_retention_days    INTEGER,
  siem_webhook_url               TEXT,
  siem_webhook_secret_ciphertext TEXT,
  updated_at                     TEXT NOT NULL
);

-- Licensing & Terms acceptance records (schema version 36).
CREATE TABLE IF NOT EXISTS legal_acceptances (
  user_id       TEXT NOT NULL,
  org_id        TEXT NOT NULL,
  terms_version TEXT NOT NULL,
  accepted_at   TEXT NOT NULL,
  accepted_ip   TEXT,
  PRIMARY KEY (user_id, terms_version)
);
CREATE INDEX IF NOT EXISTS idx_legal_acceptances_org
  ON legal_acceptances (org_id, accepted_at DESC);

-- SCIM 2.0 Provisioning & Deprovisioning (schema version 37).
CREATE TABLE IF NOT EXISTS scim_tokens (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  name         TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_scim_tokens_org
  ON scim_tokens (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS scim_user_links (
  org_id      TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  external_id TEXT,
  active      INTEGER NOT NULL DEFAULT 1,
  deleted_at  TEXT,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_scim_user_links_ext
  ON scim_user_links (org_id, external_id);

CREATE TABLE IF NOT EXISTS scim_groups (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  display_name TEXT NOT NULL,
  external_id  TEXT,
  mapped_role  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  UNIQUE (org_id, display_name)
);

CREATE TABLE IF NOT EXISTS scim_group_members (
  org_id   TEXT NOT NULL,
  group_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_scim_group_members_org_user
  ON scim_group_members (org_id, user_id);

-- Per-user TOTP two-factor authentication (schema version 38/39).
CREATE TABLE IF NOT EXISTS user_totp (
  user_id              TEXT PRIMARY KEY,
  secret_ciphertext    TEXT NOT NULL,
  enabled              INTEGER NOT NULL DEFAULT 0,
  recovery_hashes_json TEXT NOT NULL DEFAULT '[]',
  last_used_step       BIGINT,
  enabled_at           TEXT,
  updated_at           TEXT NOT NULL
);
ALTER TABLE user_totp ADD COLUMN IF NOT EXISTS last_used_step BIGINT;

-- Security & governance hardening (schema version 40).
CREATE TABLE IF NOT EXISTS oidc_totp_challenges (
  token_hash    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  org_id        TEXT NOT NULL,
  metadata_json TEXT,
  expires_at    TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oidc_totp_challenges_expires
  ON oidc_totp_challenges (expires_at);

ALTER TABLE scim_user_links ADD COLUMN IF NOT EXISTS deleted_at TEXT;
ALTER TABLE user_mcp_credentials ADD COLUMN IF NOT EXISTS definition_sha256 TEXT;
ALTER TABLE device_mcp_servers ADD COLUMN IF NOT EXISTS has_personal_credentials INTEGER NOT NULL DEFAULT 0;
ALTER TABLE device_mcp_servers ADD COLUMN IF NOT EXISTS credentials_stale INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS user_org_skill_settings (
  org_id              TEXT NOT NULL,
  user_id             TEXT NOT NULL,
  enabled             INTEGER NOT NULL DEFAULT 1,
  disabled_slugs_json TEXT NOT NULL DEFAULT '[]',
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

ALTER TABLE finished_runs ADD COLUMN IF NOT EXISTS error TEXT;
ALTER TABLE finished_runs ADD COLUMN IF NOT EXISTS assistant_message_id TEXT;

-- idx_scim_groups_org_lower_name is deliberately NOT created here (#58).
-- The table constraint above is case-sensitive, so a pre-v40 hub can legally
-- hold 'Admins' and 'admins' in one org; creating the case-insensitive index
-- over those rows fails, and because this whole script runs in one startup
-- transaction the hub then stays down on every start. migrate() reconciles
-- colliding groups first and creates the index immediately afterwards, in
-- the same transaction. The finished schema is identical to v40's, which is
-- why SCHEMA_VERSION does not move for this: only the startup ordering and
-- the data reconciliation changed.

-- Not what a new person gets: every write sets this column, and a person with
-- no row has suggestions on (see getMemorySettings in memories.ts).
ALTER TABLE user_memory_settings ALTER COLUMN auto_extract_enabled SET DEFAULT 0;

-- BEGIN schema v41: auth cluster (#35/#37/#39) plus services (#73), integrated as one version.
-- Auth: admin-initiated account
-- recovery, durable per-account TOTP attempt budget, per-challenge attempts.
-- Idempotent and self-contained so parallel v41 branches can merge cleanly.
-- account_recoveries holds only the SHA-256 hash of the single-use token;
-- pending_totp_secret_ciphertext is sealed with INSTANCE_SECRET_KEY exactly
-- like user_totp.secret_ciphertext (v1, no AAD) and the table is transient
-- in backup.ts, so no new backup-secret check is needed.
CREATE TABLE IF NOT EXISTS account_recoveries (
  id                              TEXT PRIMARY KEY,
  token_hash                      TEXT NOT NULL UNIQUE,
  user_id                         TEXT NOT NULL,
  org_id                          TEXT NOT NULL,
  created_by                      TEXT NOT NULL,
  reset_password                  INTEGER NOT NULL DEFAULT 0,
  clear_totp                      INTEGER NOT NULL DEFAULT 0,
  proof                           TEXT NOT NULL,
  attempts                        INTEGER NOT NULL DEFAULT 0,
  pending_totp_secret_ciphertext  TEXT,
  expires_at                      TEXT NOT NULL,
  created_at                      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_account_recoveries_user
  ON account_recoveries (user_id);

CREATE TABLE IF NOT EXISTS user_totp_attempts (
  user_id           TEXT PRIMARY KEY,
  attempt_count     INTEGER NOT NULL DEFAULT 0,
  window_started_at TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

ALTER TABLE oidc_totp_challenges ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
-- Stored research turn identity (schema version 41, #73): the chat
-- run's id, written on the research row before the run starts and
-- reused as its finished_runs row id, so reconciliation and cancel
-- name the exact turn instead of guessing from timestamps. NULL on
-- rows that predate it; those keep the legacy timestamp correlation.
ALTER TABLE research_runs ADD COLUMN IF NOT EXISTS run_id TEXT;
CREATE INDEX IF NOT EXISTS idx_research_runs_run_id ON research_runs (run_id);

-- Fallback research reports used to bypass the 200-character artifact
-- title cap (#73), which made the hub's own backup reject on restore.
-- The repair for titles already stored over the cap deliberately does
-- NOT live here as SQL: Postgres LENGTH/LEFT count code points while
-- every JavaScript cap counts UTF-16 units, so an emoji-heavy title
-- (150 emoji = 300 units, 150 code points) sailed through the SQL
-- repair and then failed the same-version backup validation it was
-- meant to satisfy. repairOverlongArtifactTitles() in migrate()
-- applies the one cap, in the one unit the write paths measure.
-- END schema v41.

-- BEGIN schema v42: the Phase 2 audit fixes (#36/#38/#45/#48/#53/#59/
-- #63/#70/#74), one version with one marker. Every statement below is
-- idempotent additive DDL and this whole script reruns on every boot,
-- so a v41 database gains all of them in one pass and later boots
-- change nothing. The
-- #59 legacy-row repair does NOT live here: repairLegacyRowsV42() in
-- applyMigration() runs it after this script, inside the transaction
-- that writes the literal '42' marker. An intermediate build could
-- have written that marker without the repairs, so later boots run
-- the pass again bounded by the marker's own time -- see the function
-- for why that can't undo a re-approval or second-guess a delivery
-- the current code recorded correctly.
--
-- Data/artifacts (#59/#63):
-- Research run ownership (#63): which hub process is running the turn
-- and when it last proved it was alive. The live run registry is
-- in-process, so on a multi-process Postgres hub it can only ever say
-- "not mine" — the heartbeat is the shared fact that says "still
-- running somewhere". NULL on rows that predate it; those rows can't
-- be running anywhere (runs don't survive the upgrade restart), so
-- reconciliation keeps the old restart rule for them alone.
ALTER TABLE research_runs ADD COLUMN IF NOT EXISTS owner_process_id TEXT;
ALTER TABLE research_runs ADD COLUMN IF NOT EXISTS heartbeat_at TEXT;
-- A cancel that landed on a process that isn't running the turn
-- (#63). The owner reads it on its next heartbeat and cancels the
-- run it actually holds, instead of the receiving process stamping
-- the row cancelled while the agent keeps spending tokens.
ALTER TABLE research_runs ADD COLUMN IF NOT EXISTS cancel_requested_at TEXT;
-- The #59 legacy-row repairs deliberately do NOT live here as SQL.
-- This script reruns on every boot with no marker to bound it:
-- pausing assistant memories here would re-pause a memory its owner
-- deliberately re-approved, and stamping a share expiry relative to
-- "now" would keep pushing the bound out. repairLegacyRowsV42() in
-- applyMigration() owns them instead, in full on the boot that writes
-- the v42 marker and bounded by that marker's time afterwards.
--
-- Identity (#36/#38):
-- sessions.auth_method records how a session was minted ('password' or
-- 'oidc') so requiring SSO can revoke password-minted sessions instead
-- of letting them ride out the 30-day TTL. NULL means the row predates
-- the column: enabling the policy revokes those too (every member is
-- checked for an SSO path first), but a session already live in an
-- org that required SSO before this column existed is not killed on
-- sight, because that cookie may be the member's only way to reach
-- the authenticated link-SSO flow.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auth_method TEXT;
-- memberships.role_source is the provenance of an admin seat (#38):
-- 'scim' only when an admin-mapped SCIM group granted it, 'manual'
-- for everything else (Settings, invites, provisioning, and every
-- row that predates the column). SCIM reconciliation may demote only
-- a seat it granted, so an unmapped group touch can never silently
-- demote a manually appointed admin. Legacy admins read as manual on
-- purpose: nobody can prove a group granted them, and protecting a
-- person beats tidying a group.
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS role_source TEXT NOT NULL DEFAULT 'manual';
-- An OIDC state started from Account settings links the verified
-- identity to this user instead of signing anyone in (#36). The
-- session token hash binds the callback to the exact session that
-- freshly re-authenticated to start the flow, so a state replayed
-- in another browser -- or after that session is revoked -- links
-- nothing. Both NULL for an ordinary sign-in.
ALTER TABLE oidc_states ADD COLUMN IF NOT EXISTS link_user_id TEXT;
ALTER TABLE oidc_states ADD COLUMN IF NOT EXISTS link_session_token_hash TEXT;
--
-- MCP/skills (#45/#48): per-device MCP selection plus a
-- human-readable stale-credential reason.
--
-- device_mcp_selections holds one row per org and device: the owner's
-- chosen servers for that device, stored in exactly the consent shape
-- conversations use (a JSON array of { name, targetSha256, suspended? },
-- see McpServerConsent in src/mcp.ts). Reusing the shape is the point —
-- a target change suspends a device selection with the same tombstone
-- rule that suspends a chat opt-in, and the parser that refuses tampered
-- shapes covers both. No row means the owner hasn't chosen anything for
-- the device, so a sync reconciles to empty rather than bundling every
-- enabled org server the way the old sync did (#45). Delivered entries
-- that predate selection therefore aren't seeded as chosen: the hub
-- can't prove which target the owner saw when they landed, so the owner
-- picks them again (one checkbox) or the next sync takes them off.
CREATE TABLE IF NOT EXISTS device_mcp_selections (
  org_id         TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  selection_json TEXT NOT NULL DEFAULT '[]',
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (org_id, device_id)
);

-- Why a delivered entry's credentials are stale (#48), kept next to the
-- flag so status can say "the device was disconnected when the token was
-- deleted" instead of showing a bare warning. NULL whenever
-- credentials_stale is 0; rows flagged before v42 keep NULL and the API
-- supplies a generic reason for them.
ALTER TABLE device_mcp_servers ADD COLUMN IF NOT EXISTS credentials_stale_reason TEXT;
-- Which kind of stale, because the two kinds shouldn't cost the same.
-- 'revoked' means the entry on the device is one the hub has since
-- taken back -- a deleted or rotated credential, a disabled, deleted,
-- repointed or deselected server -- and a run must not load it.
-- 'unvalidatable' means the hub couldn't check a server nobody
-- revoked: its DNS now answers with a private address, or its stored
-- secrets won't open. That entry is still the one the owner chose, so
-- blocking every run on the device forever -- with a forced sync
-- unable to clear it, because reconcile kept it stale on purpose --
-- punished the owner for the hub's outage. Unvalidatable entries stay
-- visible in status, get retried, and come off on a forced sync; they
-- don't refuse a run. NULL on rows flagged before this column reads
-- as 'revoked', which is the safe side for a row nobody classified.
ALTER TABLE device_mcp_servers ADD COLUMN IF NOT EXISTS credentials_stale_kind TEXT;
-- Who created a SCIM user link, because the email-rewrite guard was
-- trusting the row's existence. Manual removal writes an inactive
-- link on purpose (#67) so a later SCIM POST can reactivate the same
-- person, and a SCIM update of a current member writes one too -- so
-- "a link existed before this request" was true for accounts SCIM
-- never provisioned, and a token could reactivate a removed SSO-only
-- member and rewrite their login and recovery email to its own
-- address. 'scim_provisioned' is set only where SCIM creates the
-- account; removal writes 'former_member' and an update that first
-- touches a member writes 'scim_linked'. Nothing upgrades a row:
-- reactivating or syncing somebody doesn't make the hub able to prove
-- the IdP owns the account. NULL rows predate the column and don't
-- pass the email guard either, because a fabricated link and a real
-- one are indistinguishable in them; an IdP rename for such an
-- account gets a 409 an admin can act on in the hub.
ALTER TABLE scim_user_links ADD COLUMN IF NOT EXISTS provenance TEXT;
--
-- Retention: cold archival of inactive conversations (#53/#74).
-- Retention archives and gzip-compresses; it never deletes a chat, its
-- artifacts, or memories, and it stays off until an org sets a window.
-- See src/conversation-cold-archive.ts for the whole design. Idempotent
-- and additive: a v41 hub's rows all read as hot (cold_archived_at NULL),
-- and an older backup restores with both new tables empty.
--
-- cold_archived_at is deliberately NOT archived_at: that column is the
-- user's own archive action (hidden from the list, prompts refused),
-- while a cold chat stays listed, stays promptable, and thaws itself
-- when opened. Conflating them would hide chats nobody hid.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS cold_archived_at TEXT;
CREATE INDEX IF NOT EXISTS idx_conversations_retention
  ON conversations (org_id, updated_at) WHERE cold_archived_at IS NULL;

-- One row per cold conversation: the payload's identity and integrity
-- record. The bytes themselves live in the chunks table below.
CREATE TABLE IF NOT EXISTS conversation_cold_archives (
  conversation_id    TEXT PRIMARY KEY,
  org_id             TEXT NOT NULL,
  format_version     INTEGER NOT NULL,
  codec              TEXT NOT NULL,
  payload_sha256     TEXT NOT NULL,
  uncompressed_bytes BIGINT NOT NULL,
  compressed_bytes   BIGINT NOT NULL,
  message_count      INTEGER NOT NULL DEFAULT 0,
  retention_days     INTEGER NOT NULL,
  archived_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_cold_archives_org
  ON conversation_cold_archives (org_id);

-- The gzip payload, base64 TEXT like chat_attachments and checkpoint
-- pre-images, chunked at 768 KiB of compressed bytes so no single row
-- comes near backup validation's 5,000,000-character string cap. A
-- conversation with a few large attachments would otherwise produce a
-- backup the hub itself refuses to restore. Chunks belong to their
-- archive, so thaw and hard delete remove them by cascade.
CREATE TABLE IF NOT EXISTS conversation_cold_archive_chunks (
  conversation_id TEXT NOT NULL,
  position        INTEGER NOT NULL,
  data_base64     TEXT NOT NULL,
  PRIMARY KEY (conversation_id, position)
);
ALTER TABLE conversation_cold_archive_chunks
  DROP CONSTRAINT IF EXISTS conversation_cold_archive_chunks_archive_fk;
ALTER TABLE conversation_cold_archive_chunks
  ADD CONSTRAINT conversation_cold_archive_chunks_archive_fk
  FOREIGN KEY (conversation_id) REFERENCES conversation_cold_archives (conversation_id)
  ON DELETE CASCADE;
--
-- Ops (#70): durable SIEM delivery outbox and counters.
-- siem_outbox holds the exact JSON body of each audit event
-- still owed to the destination it was queued for: the in-memory queue
-- it replaces lost the whole backlog on restart and discarded every
-- event a collector outage touched, with nothing anywhere recording
-- the gap. destination_url is per row on purpose -- when an admin
-- repoints or clears the webhook, the backlog queued for the old
-- collector is dropped (and counted) instead of being delivered to a
-- collector nobody queued it for. requires_signature remembers that a
-- signing secret was configured when the event was queued, so losing
-- INSTANCE_SECRET_KEY (or clearing the secret) can never downgrade a
-- signed event to an unsigned send; it stays queued instead.
-- claim_token/claimed_at lease one row to one dispatcher, so two hubs
-- sharing a Postgres don't POST the same event at once; the lease
-- expires, because delivery is at-least-once by design (the event id
-- in the body is the collector's dedupe key). siem_delivery_state is
-- the part an admin sees: drops, last failure, last success. It lives
-- in its own table rather than on the policy row because a delivery
-- must never look like a policy edit (updated_at stays the admin's).
-- siem_outbox is transient in backup.ts: it repeats audit bodies and
-- a webhook URL that may carry a token, and a restored hub shouldn't
-- replay another hub's backlog at a collector unasked.
CREATE TABLE IF NOT EXISTS siem_outbox (
  seq                BIGSERIAL,
  id                 TEXT PRIMARY KEY,
  org_id             TEXT NOT NULL,
  destination_url    TEXT NOT NULL,
  requires_signature INTEGER NOT NULL DEFAULT 0,
  body               TEXT NOT NULL,
  attempts           INTEGER NOT NULL DEFAULT 0,
  claim_token        TEXT,
  claimed_at         TEXT,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_siem_outbox_org_seq ON siem_outbox (org_id, seq);

CREATE TABLE IF NOT EXISTS siem_delivery_state (
  org_id               TEXT PRIMARY KEY,
  dropped_count        BIGINT NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_failure_at      TEXT,
  last_failure_reason  TEXT,
  last_success_at      TEXT
);
-- END schema v42.

-- BEGIN schema v43: the window a run's context was measured against.
--
-- usage_events.context_used has always been a level, not a total --
-- the context at the agent's last report for that run -- but nothing
-- recorded what it was a level OF, so a meter had to guess a
-- denominator or go without. context_size is the window the agent
-- itself reported alongside the reading. Nullable, and NULL is a real
-- answer: rows from before v43, and runs whose agent reported a
-- context without a window, stay unknown rather than acquiring a
-- backfilled number nobody stated. context_used keeps 0 for
-- "unreported", which the API translates to null.
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS context_size INTEGER;
-- END schema v43.

-- BEGIN schema v44: delegated device access grants, requests, and tracked browser sessions.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS requestable INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS device_grants (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  grantee_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  level TEXT NOT NULL CHECK (level IN ('read', 'full')),
  reason TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  end_reason TEXT CHECK (end_reason IS NULL OR end_reason IN ('revoked', 'expired', 'downgraded', 'offboarded', 'device_deleted', 'device_disconnected')),
  ended_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_device_grants_active
  ON device_grants(org_id, device_id, grantee_user_id)
  WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_device_grants_expiry
  ON device_grants(expires_at)
  WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS device_grant_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  requester_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requested_level TEXT NOT NULL CHECK (requested_level IN ('read', 'full')),
  reason TEXT NOT NULL,
  requested_duration_hours INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'cancelled')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  grant_id TEXT REFERENCES device_grants(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_device_grant_requests_device
  ON device_grant_requests(org_id, device_id, status);

CREATE TABLE IF NOT EXISTS device_grant_browser_sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grant_id TEXT REFERENCES device_grants(id) ON DELETE SET NULL,
  session_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  close_requested_at TEXT,
  closed_at TEXT,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_device_grant_browser_pending
  ON device_grant_browser_sessions(device_id, close_requested_at)
  WHERE closed_at IS NULL AND close_requested_at IS NOT NULL;
-- END schema v44.

-- BEGIN schema v45: named context snapshots (Slice 35) & steering note (Slice 36).
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS steering_note TEXT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS steering_note_budget_tokens INTEGER;

CREATE TABLE IF NOT EXISTS context_snapshots (
  id                     TEXT PRIMARY KEY,
  org_id                 TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  conversation_id        TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  run_id                 TEXT,
  model                  TEXT,
  prompt_budget_tokens   INTEGER,
  total_estimated_tokens INTEGER NOT NULL,
  blocks_json            TEXT NOT NULL,
  dropped_json           TEXT NOT NULL,
  created_at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_context_snapshots_conv
  ON context_snapshots(org_id, conversation_id, created_at DESC, id DESC);
-- END schema v45.

-- BEGIN schema v46: native self-hosted Activepieces connector hub.
CREATE TABLE IF NOT EXISTS activepieces_org_config (
  org_id     TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  enabled    INTEGER NOT NULL DEFAULT 0,
  base_url   TEXT,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_activepieces_connections (
  org_id           TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mcp_url          TEXT NOT NULL,
  token_ciphertext TEXT,
  last_probed_at   TEXT,
  last_probe_error TEXT,
  tools_json       TEXT NOT NULL DEFAULT '[]',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
-- END schema v46.

-- BEGIN schema v47: configurable built-in web search (SearXNG / Brave / Tavily).
CREATE TABLE IF NOT EXISTS web_search_settings (
  org_id             TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  provider           TEXT NOT NULL DEFAULT 'disabled' CHECK (provider IN ('disabled', 'searxng', 'brave', 'tavily')),
  base_url           TEXT,
  api_key_ciphertext TEXT,
  updated_by         TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at         TEXT NOT NULL
);
-- END schema v47.

-- BEGIN schema v48: Slices 37, 38, 39, 46 (triggered project knowledge, hidden messages, rolling memory summaries, assistants).
CREATE TABLE IF NOT EXISTS project_knowledge_entries (
  id                  TEXT PRIMARY KEY,
  org_id              TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id          TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title               TEXT NOT NULL,
  content             TEXT NOT NULL,
  scope               TEXT NOT NULL DEFAULT 'project' CHECK (scope IN ('chat', 'project', 'org')),
  constant            INTEGER NOT NULL DEFAULT 0,
  keys_json           TEXT NOT NULL DEFAULT '[]',
  secondary_keys_json TEXT NOT NULL DEFAULT '[]',
  secondary_mode      TEXT NOT NULL DEFAULT 'AND' CHECK (secondary_mode IN ('AND', 'NOT')),
  sort_order          INTEGER NOT NULL DEFAULT 0,
  budget_tokens       INTEGER NOT NULL DEFAULT 256,
  created_by          TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_knowledge_org_project ON project_knowledge_entries (org_id, project_id, sort_order);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS hidden_from_context INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS memory_summary_versions (
  id                     TEXT PRIMARY KEY,
  org_id                 TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id                TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version                INTEGER NOT NULL,
  content                TEXT NOT NULL,
  source_from_message_id TEXT NOT NULL DEFAULT '',
  source_to_message_id   TEXT NOT NULL DEFAULT '',
  frozen                 INTEGER NOT NULL DEFAULT 0,
  edited_by_user         INTEGER NOT NULL DEFAULT 1,
  created_at             TEXT NOT NULL,
  UNIQUE (org_id, user_id, version)
);
CREATE INDEX IF NOT EXISTS idx_memory_summary_versions_owner ON memory_summary_versions (org_id, user_id, version);

CREATE TABLE IF NOT EXISTS assistants (
  id                   TEXT PRIMARY KEY,
  org_id               TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  owner_user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_org_shared        INTEGER NOT NULL DEFAULT 0,
  name                 TEXT NOT NULL,
  description          TEXT,
  instructions         TEXT NOT NULL DEFAULT '',
  human_notes          TEXT,
  starter_prompts_json TEXT NOT NULL DEFAULT '[]',
  tags_json            TEXT NOT NULL DEFAULT '[]',
  preferred_model      TEXT,
  skills_json          TEXT NOT NULL DEFAULT '[]',
  mcp_servers_json     TEXT NOT NULL DEFAULT '[]',
  extra_json           TEXT NOT NULL DEFAULT '{}',
  last_used_at         TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistants_org_owner ON assistants (org_id, owner_user_id);
-- END schema v48.

-- BEGIN schema v49: prevent duplicate active device grants per (org, device, grantee) (#86).
-- Note: idx_device_grants_unique_active (and idx_device_grant_requests_unique_pending) are
-- created in migrateSchema after reconcileDuplicateDeviceGrantsAndRequests so pre-v49 DBs
-- with duplicate active/pending rows can boot cleanly.
-- END schema v49.

-- BEGIN schema v50: built-in org-managed, per-user OAuth 2.1 + PKCE connector store.
CREATE TABLE IF NOT EXISTS oauth_connector_apps (
  id                       TEXT PRIMARY KEY,
  org_id                   TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  slug                     TEXT NOT NULL,
  name                     TEXT NOT NULL,
  provider                 TEXT NOT NULL CHECK (provider IN ('microsoft', 'google', 'github', 'slack', 'notion', 'linear', 'generic')),
  authorization_url        TEXT NOT NULL,
  token_url                TEXT NOT NULL,
  client_id                TEXT NOT NULL,
  client_secret_ciphertext TEXT,
  scopes_json              TEXT NOT NULL DEFAULT '[]',
  mcp_url                  TEXT,
  enabled                  INTEGER NOT NULL DEFAULT 1,
  created_by               TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  UNIQUE (org_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_oauth_connector_apps_org ON oauth_connector_apps (org_id);

CREATE TABLE IF NOT EXISTS oauth_user_connections (
  org_id                   TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  app_id                   TEXT NOT NULL REFERENCES oauth_connector_apps(id) ON DELETE CASCADE,
  user_id                  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_token_ciphertext  TEXT NOT NULL,
  refresh_token_ciphertext TEXT,
  token_type               TEXT NOT NULL DEFAULT 'Bearer',
  scope                    TEXT,
  expires_at               TEXT,
  account_label            TEXT,
  connected_at             TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  PRIMARY KEY (org_id, app_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_user_connections_user ON oauth_user_connections (org_id, user_id);
-- END schema v50.

-- BEGIN schema v51: durable multi-replica web-search daily quotas and OAuth PKCE states.
CREATE TABLE IF NOT EXISTS web_search_daily_quotas (
  org_id     TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day_key    TEXT NOT NULL,
  count      INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id, day_key)
);

CREATE TABLE IF NOT EXISTS oauth_pending_states (
  state_hash    TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  app_id        TEXT NOT NULL REFERENCES oauth_connector_apps(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_verifier TEXT NOT NULL,
  redirect_uri  TEXT NOT NULL,
  expires_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_pending_states_expiry ON oauth_pending_states (expires_at);
-- END schema v51.

-- BEGIN schema v52: bind pending OAuth PKCE states to the app identity hash.
ALTER TABLE oauth_pending_states ADD COLUMN IF NOT EXISTS app_identity_hash TEXT;
-- END schema v52.

-- BEGIN schema v53: individual per-member monthly token quota overrides and
-- per-conversation opt-in for hub-terminated Activepieces / OAuth connectors.
CREATE TABLE IF NOT EXISTS user_monthly_token_quotas (
  org_id              TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  monthly_token_limit BIGINT NOT NULL CHECK (monthly_token_limit >= 0),
  updated_by          TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_user_monthly_token_quotas_org
  ON user_monthly_token_quotas (org_id);

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS enabled_connectors_json TEXT;
-- END schema v53.

-- BEGIN schema v54: org-shared models (all members or group-scoped, hub-proxied across devices).
CREATE TABLE IF NOT EXISTS org_shared_models (
  id                     TEXT PRIMARY KEY,
  org_id                 TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  slug                   TEXT NOT NULL,
  name                   TEXT NOT NULL,
  kind                   TEXT NOT NULL CHECK (kind IN ('ollama', 'lmstudio', 'vllm', 'unsloth', 'custom')),
  base_url               TEXT NOT NULL,
  models_json            TEXT NOT NULL DEFAULT '[]',
  api_key_ciphertext     TEXT,
  visibility             TEXT NOT NULL DEFAULT 'all' CHECK (visibility IN ('all', 'groups')),
  allowed_group_ids_json TEXT NOT NULL DEFAULT '[]',
  enabled                INTEGER NOT NULL DEFAULT 1,
  created_by             TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  UNIQUE (org_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_org_shared_models_org
  ON org_shared_models (org_id);
-- END schema v54.

-- BEGIN schema v55: desktop-parity pillars (OAuth providers + .mcpb user_config, project RAG chunks, collaborative artifacts & comments, message branching, Chrome extension browser bridge).
ALTER TABLE oauth_connector_apps
  DROP CONSTRAINT IF EXISTS oauth_connector_apps_provider_check;
ALTER TABLE oauth_connector_apps
  ADD CONSTRAINT oauth_connector_apps_provider_check
  CHECK (provider IN ('microsoft', 'google', 'github', 'slack', 'notion', 'linear', 'generic'));
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS user_config_json TEXT;

CREATE TABLE IF NOT EXISTS project_attachment_chunks (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  attachment_id  TEXT NOT NULL REFERENCES chat_attachments(id) ON DELETE CASCADE,
  chunk_index    INTEGER NOT NULL,
  filename       TEXT NOT NULL,
  location       TEXT NOT NULL,
  content        TEXT NOT NULL,
  search_vector  TSVECTOR GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(filename, '') || ' ' || coalesce(location, '') || ' ' || coalesce(content, ''))
  ) STORED,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  UNIQUE (attachment_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_project_attachment_chunks_search
  ON project_attachment_chunks USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS idx_project_attachment_chunks_scope
  ON project_attachment_chunks (org_id, project_id, attachment_id);

ALTER TABLE rich_artifacts ADD COLUMN IF NOT EXISTS org_editable INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS artifact_comments (
  id                  TEXT PRIMARY KEY,
  org_id              TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  artifact_id         TEXT NOT NULL REFERENCES rich_artifacts(id) ON DELETE CASCADE,
  parent_id           TEXT REFERENCES artifact_comments(id) ON DELETE CASCADE,
  author_user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  anchor_kind         TEXT NOT NULL CHECK (anchor_kind IN ('document_lines', 'sheet_range', 'model3d_point', 'general')),
  anchor_ref          TEXT,
  anchor_quote        TEXT,
  body                TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  ai_proposed_content TEXT,
  ai_summary          TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  resolved_at         TEXT
);
CREATE INDEX IF NOT EXISTS idx_artifact_comments_artifact
  ON artifact_comments (artifact_id, created_at);
CREATE INDEX IF NOT EXISTS idx_artifact_comments_org_artifact
  ON artifact_comments (org_id, artifact_id);
CREATE INDEX IF NOT EXISTS idx_artifact_comments_parent
  ON artifact_comments (parent_id);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS parent_message_id TEXT;
CREATE INDEX IF NOT EXISTS idx_messages_conversation_parent
  ON messages (conversation_id, parent_message_id);
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS active_leaf_message_id TEXT;

CREATE TABLE IF NOT EXISTS browser_extension_tokens (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label        TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  last_seen_at TEXT,
  revoked_at   TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_browser_extension_tokens_org_user
  ON browser_extension_tokens (org_id, user_id);

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS browser_bridge INTEGER NOT NULL DEFAULT 0;
-- END schema v55.

-- BEGIN schema v56: device sandbox policy, conversation approval modes, and org sandbox governance flags.
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS sandbox_mode TEXT NOT NULL DEFAULT 'none'
    CHECK (sandbox_mode IN ('none', 'read-only', 'workspace'));
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS sandbox_backend TEXT NOT NULL DEFAULT 'auto'
    CHECK (sandbox_backend IN ('auto', 'container', 'os-native'));
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS sandbox_network TEXT NOT NULL DEFAULT 'none'
    CHECK (sandbox_network IN ('none', 'allowlist', 'full'));
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS sandbox_workspace_root TEXT;
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS approval_mode TEXT NOT NULL DEFAULT 'ask'
    CHECK (approval_mode IN ('ask', 'auto_sandbox', 'auto_all'));
ALTER TABLE org_governance_policies
  ADD COLUMN IF NOT EXISTS require_sandboxed_devices INTEGER NOT NULL DEFAULT 0
    CHECK (require_sandboxed_devices IN (0, 1));
ALTER TABLE org_governance_policies
  ADD COLUMN IF NOT EXISTS allow_auto_approve_unsandboxed INTEGER NOT NULL DEFAULT 1
    CHECK (allow_auto_approve_unsandboxed IN (0, 1));
-- END schema v56.

-- BEGIN schema v57: 3D model artifacts (artifact_blobs, model3d kind, model3d_point comments).
CREATE TABLE IF NOT EXISTS artifact_blobs (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  sha256      TEXT NOT NULL,
  mime_type   TEXT NOT NULL,
  filename    TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  data        BYTEA NOT NULL,
  created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifact_blobs_org_id
  ON artifact_blobs (org_id, id);

ALTER TABLE rich_artifacts DROP CONSTRAINT IF EXISTS rich_artifacts_kind_check;
ALTER TABLE rich_artifacts
  ADD CONSTRAINT rich_artifacts_kind_check
  CHECK (kind IN ('document', 'sheet', 'slides', 'app', 'model3d'));

ALTER TABLE artifact_comments DROP CONSTRAINT IF EXISTS artifact_comments_anchor_kind_check;
ALTER TABLE artifact_comments
  ADD CONSTRAINT artifact_comments_anchor_kind_check
  CHECK (anchor_kind IN ('document_lines', 'sheet_range', 'model3d_point', 'general'));
-- END schema v57.

-- BEGIN schema v58: starred / pinned conversations.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS pinned_at TEXT;
CREATE INDEX IF NOT EXISTS idx_conversations_org_user_pinned
  ON conversations (org_id, user_id, pinned_at DESC NULLS LAST, updated_at DESC);
-- END schema v58.

-- BEGIN schema v59: admin per-device MCP permits & self-contained .mcpb bundle storage.
ALTER TABLE mcp_servers
  ADD COLUMN IF NOT EXISTS device_scope TEXT NOT NULL DEFAULT 'all'
    CHECK (device_scope IN ('all', 'selected'));

CREATE TABLE IF NOT EXISTS mcp_server_device_permits (
  org_id             TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  server_name        TEXT NOT NULL,
  device_id          TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  granted_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at         TEXT NOT NULL,
  PRIMARY KEY (org_id, server_name, device_id),
  FOREIGN KEY (org_id, server_name) REFERENCES mcp_servers(org_id, name) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mcp_server_device_permits_device
  ON mcp_server_device_permits (org_id, device_id);

CREATE TABLE IF NOT EXISTS mcp_server_bundles (
  org_id       TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  server_name  TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  filename     TEXT NOT NULL,
  archive_data BYTEA NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (org_id, server_name),
  FOREIGN KEY (org_id, server_name) REFERENCES mcp_servers(org_id, name) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mcp_server_bundles_org
  ON mcp_server_bundles (org_id);
-- END schema v59.

-- BEGIN schema v60: ordered reply timeline (text, thinking and tool steps) per
-- assistant message. NULL for replies without steps and for older messages.
-- Written and read by message-parts.ts; content stays the only copy of the text.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS parts_json TEXT;
-- END schema v60.

-- BEGIN schema v61: the 'auto_edits' approval mode ("Accept edits").
ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_approval_mode_check;
ALTER TABLE conversations ADD CONSTRAINT conversations_approval_mode_check
  CHECK (approval_mode IN ('ask', 'auto_edits', 'auto_sandbox', 'auto_all'));
-- END schema v61.

-- BEGIN schema v62: default models for new chats, per organization and per member.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS default_model TEXT;
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS default_model TEXT;
-- END schema v62.

-- BEGIN schema v63: private and shared projects (see docs/projects.md).
-- owner_user_id NULL: made before v63, or the owner left the workspace;
-- workspace owners and admins manage it then.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
-- One row per person or group; both NULL means the whole workspace.
CREATE TABLE IF NOT EXISTS project_shares (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
  group_id   TEXT REFERENCES scim_groups(id) ON DELETE CASCADE,
  level      TEXT NOT NULL CHECK (level IN ('use', 'edit')),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  CHECK (user_id IS NULL OR group_id IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_shares_target
  ON project_shares (project_id, COALESCE(user_id, ''), COALESCE(group_id, ''));
-- END schema v63.
-- BEGIN schema v68: saved project commands (project-commands.ts).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS commands_json TEXT;
-- END schema v68.

-- BEGIN schema v70: outside automation (see docs/automation.md).
-- Personal API tokens (hash only) that authenticate the hub MCP endpoint and
-- nothing else; per-task webhook secrets (sealed, because HMAC needs the
-- value); and the digests of accepted deliveries, so one is not run twice.
CREATE TABLE IF NOT EXISTS api_tokens (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  scopes       TEXT NOT NULL,
  auth_method  TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_owner ON api_tokens (org_id, user_id);
CREATE TABLE IF NOT EXISTS task_webhooks (
  task_id           TEXT PRIMARY KEY,
  org_id            TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  task_id     TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  digest      TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (task_id, digest)
);
ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS run_once INTEGER NOT NULL DEFAULT 0;
-- END schema v70.

-- BEGIN schema v71: persisted plan usage snapshots, queue ordering/worktree-hold, and delta handoff watermarks.
CREATE TABLE IF NOT EXISTS plan_usage_snapshots (
  org_id      TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  device_id   TEXT NOT NULL,
  harness     TEXT NOT NULL,
  meters_json TEXT NOT NULL,
  reported_at TEXT NOT NULL,
  probed_at   TEXT,
  source      TEXT NOT NULL DEFAULT 'stream',
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id, device_id, harness)
);
CREATE INDEX IF NOT EXISTS idx_plan_usage_snapshots_owner
  ON plan_usage_snapshots (org_id, user_id);

CREATE TABLE IF NOT EXISTS conversation_handoff_watermarks (
  conversation_id TEXT NOT NULL,
  org_id          TEXT NOT NULL,
  harness         TEXT NOT NULL,
  last_message_id TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, harness)
);
CREATE INDEX IF NOT EXISTS idx_conversation_handoff_watermarks_org
  ON conversation_handoff_watermarks (org_id, conversation_id);

ALTER TABLE queued_prompts ADD COLUMN IF NOT EXISTS sort_order INTEGER;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS queue_held INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS queue_held_reason TEXT;
ALTER TABLE user_memory_settings ADD COLUMN IF NOT EXISTS require_approval INTEGER NOT NULL DEFAULT 0;
-- END schema v71.

-- BEGIN schema v72: hub-hosted MCP server mode & sandbox isolation.
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS hosting_mode TEXT NOT NULL DEFAULT 'device';
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS sandbox_mode TEXT NOT NULL DEFAULT 'process';
-- END schema v72.

-- BEGIN schema v73: org model blocklist and account-synced display preferences.
ALTER TABLE org_governance_policies ADD COLUMN IF NOT EXISTS blocked_models_json TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS theme_mode TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS accent_color TEXT;
-- END schema v73.

-- BEGIN schema v74: optional source device binding for org-shared models (tunneled or direct).
ALTER TABLE org_shared_models ADD COLUMN IF NOT EXISTS source_device_id TEXT REFERENCES devices(id) ON DELETE SET NULL;
ALTER TABLE org_shared_models ADD COLUMN IF NOT EXISTS source_port INTEGER;
CREATE INDEX IF NOT EXISTS idx_org_shared_models_source_device
  ON org_shared_models (org_id, source_device_id)
  WHERE source_device_id IS NOT NULL;
-- END schema v74.
`

/** Low-level statement runner shared by the pg and PGlite backends. */
interface Executor {
  queryRows<T>(sql: string, params: readonly unknown[]): Promise<T[]>
  run(sql: string, params: readonly unknown[]): Promise<number>
  exec(sql: string): Promise<void>
}

/** Backend-specific transaction and shutdown support. */
interface Backend extends Executor {
  readonly dialect: 'postgres'
  readonly kind: 'postgres' | 'pglite'
  transaction<T>(fn: (exec: Executor) => Promise<T>): Promise<T>
  close(): Promise<void>
}

/** `pg`'s query result, narrowed to what the dialect uses. */
interface PgResultLike {
  rows: unknown[]
  rowCount?: number | null
}

/** Structural view of a pooled client or checked-out client. */
interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<PgResultLike>
}

/** Structural view of a PGlite instance or an open PGlite transaction. */
interface PgliteQueryable {
  query<T>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; affectedRows?: number; rowCount?: number }>
  exec(sql: string): Promise<unknown>
}

/** Statements with parameters: single-statement Postgres queries. */
class PgExecutor implements Executor {
  constructor(private readonly client: PgQueryable) {}

  async queryRows<T>(sql: string, params: readonly unknown[]): Promise<T[]> {
    const result = await this.client.query(toPgPlaceholders(sql), params.length > 0 ? [...params] : undefined)
    return result.rows as T[]
  }

  async run(sql: string, params: readonly unknown[]): Promise<number> {
    const result = await this.client.query(toPgPlaceholders(sql), params.length > 0 ? [...params] : undefined)
    return result.rowCount ?? 0
  }

  async exec(sql: string): Promise<void> {
    // No values -> node-postgres uses the simple query protocol, which allows
    // multiple `;`-separated statements (needed for the schema script).
    await this.client.query(sql)
  }
}

/** PGlite executor (standalone instance or an open PGlite transaction). */
class PgliteExecutor implements Executor {
  constructor(private readonly client: PgliteQueryable) {}

  async queryRows<T>(sql: string, params: readonly unknown[]): Promise<T[]> {
    const result = await this.client.query<T>(toPgPlaceholders(sql), params.length > 0 ? [...params] : undefined)
    return result.rows
  }

  async run(sql: string, params: readonly unknown[]): Promise<number> {
    const result = await this.client.query(toPgPlaceholders(sql), params.length > 0 ? [...params] : undefined)
    return result.affectedRows ?? result.rowCount ?? 0
  }

  async exec(sql: string): Promise<void> {
    await this.client.exec(sql)
  }
}

class PostgresBackend implements Backend {
  readonly dialect = 'postgres' as const
  readonly kind = 'postgres' as const
  private readonly executor: PgExecutor

  constructor(private readonly pool: Pool) {
    this.executor = new PgExecutor(pool as unknown as PgQueryable)
    // Idle clients can surface connection errors asynchronously; node-postgres
    // emits them on the pool, and an unhandled 'error' event would crash the
    // process. Log and let the next query acquire a fresh connection.
    pool.on('error', (err) => {
      console.error('[db] postgres idle client error:', err)
    })
  }

  queryRows<T>(sql: string, params: readonly unknown[]): Promise<T[]> {
    return this.executor.queryRows<T>(sql, params)
  }

  run(sql: string, params: readonly unknown[]): Promise<number> {
    return this.executor.run(sql, params)
  }

  exec(sql: string): Promise<void> {
    return this.executor.exec(sql)
  }

  async transaction<T>(fn: (exec: Executor) => Promise<T>): Promise<T> {
    // BEGIN/COMMIT need the same session, so check one client out of the pool
    // and run every statement of the transaction on it.
    const client = (await this.pool.connect()) as unknown as PgQueryable & {
      release: (err?: Error | boolean) => void
    }
    try {
      await client.query('BEGIN')
      const result = await fn(new PgExecutor(client))
      await client.query('COMMIT')
      return result
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {
        /* the connection may already be gone; the original error matters more */
      }
      throw err
    } finally {
      client.release()
    }
  }

  async close(): Promise<void> {
    await this.pool.end()
  }
}

class PgliteBackend implements Backend {
  readonly dialect = 'postgres' as const
  readonly kind = 'pglite' as const
  private readonly executor: PgliteExecutor

  constructor(private readonly pglite: PGlite) {
    this.executor = new PgliteExecutor(pglite as unknown as PgliteQueryable)
  }

  queryRows<T>(sql: string, params: readonly unknown[]): Promise<T[]> {
    return this.executor.queryRows<T>(sql, params)
  }

  run(sql: string, params: readonly unknown[]): Promise<number> {
    return this.executor.run(sql, params)
  }

  exec(sql: string): Promise<void> {
    return this.executor.exec(sql)
  }

  async transaction<T>(fn: (exec: Executor) => Promise<T>): Promise<T> {
    // PGlite serialises queries and rolls back when the callback throws.
    return this.pglite.transaction((tx) =>
      fn(new PgliteExecutor(tx as unknown as PgliteQueryable)),
    )
  }

  async close(): Promise<void> {
    await this.pglite.close()
  }
}

/** Backends keyed by facade so `withTransaction` can reach driver internals. */
const BACKENDS = new WeakMap<Db, Backend>()

/**
 * Backend kind for facades that are already an open transaction, so
 * {@link migrate} can join that transaction instead of opening a
 * second one (which on PGlite would deadlock against the single
 * writer, and on Postgres would simply not see the uncommitted rows).
 */
const TRANSACTION_KINDS = new WeakMap<Db, Backend['kind']>()

function createDbFacade(backend: Backend): Db {
  const db: Db = {
    dialect: 'postgres',
    query: <T>(sql: string, params: readonly unknown[] = []) => backend.queryRows<T>(sql, params),
    all: <T>(sql: string, params: readonly unknown[] = []) => backend.queryRows<T>(sql, params),
    get: async <T>(sql: string, params: readonly unknown[] = []) =>
      (await backend.queryRows<T>(sql, params))[0],
    run: (sql: string, params: readonly unknown[] = []) => backend.run(sql, params),
    exec: (sql: string) => backend.exec(sql),
    close: () => backend.close(),
  }
  BACKENDS.set(db, backend)
  return db
}

/** Facade for an open transaction: runs on its connection, cannot be closed. */
function createTransactionFacade(executor: Executor, kind: Backend['kind']): Db {
  const db: Db = {
    dialect: 'postgres',
    query: <T>(sql: string, params: readonly unknown[] = []) => executor.queryRows<T>(sql, params),
    all: <T>(sql: string, params: readonly unknown[] = []) => executor.queryRows<T>(sql, params),
    get: async <T>(sql: string, params: readonly unknown[] = []) =>
      (await executor.queryRows<T>(sql, params))[0],
    run: (sql: string, params: readonly unknown[] = []) => executor.run(sql, params),
    exec: (sql: string) => executor.exec(sql),
    close: async () => {
      throw new Error('cannot close a transaction handle; close the Db returned by createDb()')
    },
  }
  TRANSACTION_KINDS.set(db, kind)
  return db
}

/**
 * Open a database and make sure the schema exists.
 *
 * - `postgres://` / `postgresql://` URLs use a `pg.Pool`;
 * - `pglite:` URLs open an embedded PGlite instance backed by the data
 *   directory named in the URL (`pglite:///abs/path` or `pglite:/abs/path`);
 *   the directory is created if needed, and `db.close()` flushes it so a
 *   later `createDb()` with the same URL sees the same data;
 * - every other value — including the default `:memory:` — opens an embedded
 *   in-memory PGlite database whose contents are discarded on close.
 *
 * The returned handle must be closed with `db.close()`.
 */
export async function createDb(url: string = DEFAULT_DATABASE_URL): Promise<Db> {
  const target = (url ?? DEFAULT_DATABASE_URL).trim() || DEFAULT_DATABASE_URL
  let backend: Backend
  if (isPostgresUrl(target)) {
    backend = new PostgresBackend(new Pool({ connectionString: target }))
  } else if (isPgliteUrl(target)) {
    backend = await openPglite(parsePgliteDataDir(target))
  } else {
    backend = await openPglite()
  }
  const db = createDbFacade(backend)
  try {
    await migrate(db)
    return db
  } catch (err) {
    await backend.close().catch(() => undefined)
    throw err
  }
}

/**
 * Open an embedded PGlite instance, optionally backed by an on-disk data
 * directory. `dataDir === undefined` keeps the database in memory; a path is
 * created with `mkdir -p` first so a fresh deployment needs no setup step.
 */
async function openPglite(dataDir?: string): Promise<PgliteBackend> {
  if (dataDir !== undefined) {
    const absolute = resolvePath(dataDir)
    await mkdir(absolute, { recursive: true })
    const pglite = new PGlite(absolute)
    try {
      await pglite.waitReady
    } catch (err) {
      // Do not leak the WASM instance (and its file handles) when the data
      // directory turns out to be unreadable/corrupt.
      await pglite.close().catch(() => undefined)
      throw err
    }
    return new PgliteBackend(pglite)
  }
  const pglite = new PGlite()
  await pglite.waitReady
  return new PgliteBackend(pglite)
}

/**
 * Merge SCIM groups whose display names collide case-insensitively within an
 * org, so the unique index on `(org_id, LOWER(display_name))` can be created
 * (#58). Runs inside the startup transaction, before that index.
 *
 * The rule is deterministic, because the same database must reconcile the
 * same way on every hub and in every test:
 *
 * - Collision is decided by the database's own `LOWER()`, not JavaScript's,
 *   so the groups merged here are exactly the rows the index would reject.
 * - The survivor is the earliest-created group (`created_at`, then `id` to
 *   break ties). It keeps its id, its casing and its creation time, so the
 *   group an admin has been looking at longest is the one that stays.
 * - Memberships are unioned onto the survivor, keeping each person's
 *   earliest `added_at`. Nobody loses a group seat.
 * - `mapped_role` survives only when every colliding group agreed on it.
 *   Any disagreement — `admin` against `member`, or either against unmapped
 *   — leaves the survivor unmapped (`NULL`) for an admin to map again on
 *   purpose. That is the load-bearing choice: keeping `admin` would silently
 *   promote everyone who was only in the non-admin group the next time roles
 *   reconcile, and a startup migration must never hand out admin.
 * - `external_id` keeps the survivor's; when the survivor has none it adopts
 *   the earliest non-null one, so an IdP reference is not thrown away for
 *   nothing. Losing groups' other external ids cannot be kept — one row
 *   remains — and the IdP will see that group as gone.
 *
 * Org roles in `memberships` are deliberately untouched. Nobody gains or
 * loses a role because the hub restarted: people who already held admin
 * through the admin-mapped half keep it until an admin re-maps the merged
 * group and reconciliation runs with a human watching.
 */
export const SCIM_GROUP_LOWER_NAME_INDEX_SQL =
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_scim_groups_org_lower_name ON scim_groups (org_id, LOWER(display_name))'

export async function reconcileCaseDuplicateScimGroups(tx: Db): Promise<void> {
  interface GroupRow {
    id: string
    org_id: string
    lower_name: string
    external_id: string | null
    mapped_role: string | null
  }
  // Only rows that actually collide come back, already in survivor order
  // within each (org, lower name) cluster.
  const rows = await tx.all<GroupRow>(
    `SELECT g.id, g.org_id, LOWER(g.display_name) AS lower_name, g.external_id, g.mapped_role
       FROM scim_groups g
      WHERE EXISTS (
              SELECT 1 FROM scim_groups other
               WHERE other.org_id = g.org_id
                 AND LOWER(other.display_name) = LOWER(g.display_name)
                 AND other.id <> g.id
            )
      ORDER BY g.org_id, LOWER(g.display_name), g.created_at, g.id`,
  )
  if (rows.length === 0) return

  const clusters = new Map<string, GroupRow[]>()
  for (const row of rows) {
    const key = `${row.org_id}\u0000${row.lower_name}`
    const cluster = clusters.get(key)
    if (cluster) cluster.push(row)
    else clusters.set(key, [row])
  }

  const now = nowIso()
  for (const cluster of clusters.values()) {
    const [survivor, ...losers] = cluster
    if (!survivor || losers.length === 0) continue
    const loserIds = losers.map((group) => group.id)

    // Union the memberships, earliest seat wins, then clear the losers'.
    const members = await tx.all<{ user_id: string; added_at: string }>(
      'SELECT user_id, MIN(added_at) AS added_at FROM scim_group_members WHERE group_id = ANY($1) GROUP BY user_id',
      [[survivor.id, ...loserIds]],
    )
    await tx.run('DELETE FROM scim_group_members WHERE group_id = ANY($1)', [
      [survivor.id, ...loserIds],
    ])
    for (const member of members) {
      await tx.run(
        `INSERT INTO scim_group_members (org_id, group_id, user_id, added_at)
         VALUES ($1, $2, $3, $4)`,
        [survivor.org_id, survivor.id, member.user_id, member.added_at],
      )
    }

    const mappedRoles = new Set(cluster.map((group) => group.mapped_role))
    const mappedRole = mappedRoles.size === 1 ? survivor.mapped_role : null
    const externalId =
      survivor.external_id ?? losers.find((group) => group.external_id)?.external_id ?? null
    await tx.run(
      'UPDATE scim_groups SET mapped_role = $1, external_id = $2, updated_at = $3 WHERE id = $4',
      [mappedRole, externalId, now, survivor.id],
    )
    await tx.run('DELETE FROM scim_groups WHERE id = ANY($1)', [loserIds])
  }
}

export const DEVICE_GRANTS_UNIQUE_ACTIVE_INDEX_SQL =
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_device_grants_unique_active
     ON device_grants(org_id, device_id, grantee_user_id)
     WHERE ended_at IS NULL`

export const DEVICE_GRANT_REQUESTS_UNIQUE_PENDING_INDEX_SQL =
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_device_grant_requests_unique_pending
     ON device_grant_requests(org_id, device_id, requester_user_id)
     WHERE status = 'pending'`

/**
 * Reconcile duplicate active device grants and duplicate pending access
 * requests before creating the corresponding partial unique indexes so
 * pre-v49 databases with duplicate rows can boot cleanly.
 */
export async function reconcileDuplicateDeviceGrantsAndRequests(tx: Db): Promise<void> {
  const now = nowIso()

  // End older duplicate active device grants, keeping the newest by (created_at, id).
  await tx.run(
    `UPDATE device_grants
        SET ended_at = $1,
            updated_at = $1,
            end_reason = 'revoked'
      WHERE id IN (
              SELECT id
                FROM (
                  SELECT id,
                         ROW_NUMBER() OVER (
                           PARTITION BY org_id, device_id, grantee_user_id
                           ORDER BY created_at DESC, id DESC
                         ) AS rn
                    FROM device_grants
                   WHERE ended_at IS NULL
                ) ranked
               WHERE rn > 1
            )`,
    [now],
  )

  // Cancel older duplicate pending device grant requests, keeping the newest by (created_at, id).
  await tx.run(
    `UPDATE device_grant_requests
        SET status = 'cancelled',
            resolved_at = $1
      WHERE id IN (
              SELECT id
                FROM (
                  SELECT id,
                         ROW_NUMBER() OVER (
                           PARTITION BY org_id, device_id, requester_user_id
                           ORDER BY created_at DESC, id DESC
                         ) AS rn
                    FROM device_grant_requests
                   WHERE status = 'pending'
                ) ranked
               WHERE rn > 1
            )`,
    [now],
  )
}

/**
 * Apply the schema and its version marker atomically.
 *
 * Network Postgres migrators coordinate through a transaction-scoped advisory
 * lock, including when they run in different server processes. PGlite is a
 * single-writer embedded database, so its native transaction provides the
 * required serialisation without an advisory lock. Its transaction `exec`
 * supports the multi-statement schema script and rolls the entire script back
 * on error; no non-atomic statement-by-statement fallback is needed.
 *
 * Existing application tables and rows are preserved. Repeating a migration
 * is safe, and `ON CONFLICT` keeps one marker for the current schema version.
 */
export async function migrate(db: Db): Promise<void> {
  const txKind = TRANSACTION_KINDS.get(db)
  if (txKind) {
    // Already inside a transaction (a backup restore): join it, so a
    // migration failure rolls the caller's work back with it instead
    // of leaving committed rows the hub then serves unmigrated — or
    // refuses to boot over.
    await applyMigration(db, txKind)
    return
  }
  const backend = BACKENDS.get(db)
  await withTransaction(db, (tx) => applyMigration(tx, backend?.kind))
}

/**
 * Cap rich-artifact titles stored over the limit (#73), in UTF-16
 * units — the unit the write paths and backup validation measure.
 * This can't be a SQL UPDATE: Postgres counts code points, so 150
 * emoji read as 150 there and 300 in JavaScript, and the SQL repair
 * left exactly the titles it existed to fix still failing the hub's
 * own same-version backup check. The WHERE is a coarse prefilter
 * only (a title over 200 units holds at least 101 code points); the
 * JavaScript length decides, and the cut never splits a surrogate
 * pair. Idempotent: repaired titles fit, so later boots match none.
 */
export async function repairOverlongArtifactTitles(tx: Db): Promise<void> {
  const rows = await tx.all<{ id: string; title: string }>(
    'SELECT id, title FROM rich_artifacts WHERE LENGTH(title) > $1',
    [Math.floor(MAX_RICH_ARTIFACT_TITLE_LENGTH / 2)],
  )
  for (const row of rows) {
    if (row.title.length <= MAX_RICH_ARTIFACT_TITLE_LENGTH) continue
    await tx.run('UPDATE rich_artifacts SET title = $1 WHERE id = $2', [
      `${truncateToUtf16Length(row.title, MAX_RICH_ARTIFACT_TITLE_LENGTH - 1)}…`,
      row.id,
    ])
  }
}

/**
 * Default life of an org share link, in days. Lives here rather than in
 * the artifacts route because the v42 repair below has to give legacy
 * links the same bound new links get, and two copies of the number
 * would drift.
 */
export const DEFAULT_ORG_SHARE_EXPIRY_DAYS = 30

/**
 * Bring rows written before the v40 rules onto those rules (#59).
 *
 * v40 added the columns and the defaults, but a default only ever
 * describes the next row: an upgraded hub kept permanent share links,
 * delivered personal secrets the rotation pass couldn't see, and
 * assistant-written memories the prompt called user-approved. Each
 * repair backfills what's knowable and fails closed where it isn't:
 *
 * - Share links with a token and no expiry get the expiry a new link
 *   would have got, counted from when they were shared (falling back
 *   to the artifact's creation). A link shared longer ago than the
 *   default life is therefore already expired, which is the point —
 *   it's been disclosed for longer than the hub now allows any link
 *   to live, and its owner can publish again in one click. A row
 *   whose timestamps don't parse expires now rather than never. The
 *   read paths also treat a NULL expiry as inactive, so a row that
 *   reaches the hub some other way (a same-version restore, a direct
 *   edit) still can't serve a permanent link.
 * - `device_mcp_servers.has_personal_credentials` is set wherever the
 *   device's owner holds a personal credential for that server. The
 *   delivery record never said whether the copy on the device
 *   includes the secret, and pre-pinning deliveries merged unpinned
 *   credentials freely, so presence is the honest answer: the worst
 *   case is a rotation flagging a device whose copy turned out to be
 *   org-only. A credential deleted before the upgrade leaves nothing
 *   to find — that delivery stays unflagged, and only a resync or a
 *   fresh delivery can correct it.
 * - Assistant-written memories that are enabled get paused. Before
 *   v40, extraction created them enabled; afterwards a user could
 *   also approve one deliberately, and the row doesn't record which
 *   happened. Pausing asks everyone to re-approve once, which is
 *   cheap, and it's the only way "enabled" can mean the user chose
 *   it. The prompt no longer claims approval either way (see
 *   memories.ts). Existing `auto_extract_enabled` settings stay as
 *   they are: extraction now only ever creates paused rows, so a
 *   setting nobody chose can't inject anything into a prompt.
 *
 * NULL `definition_sha256` needs no backfill. Phase 1 already made
 * the merge, delivery and resync paths require a pin that matches
 * the current target, and inventing a pin here would consent on the
 * member's behalf to whatever the server points at today.
 *
 * The caller runs this in full on the boot that writes the v42
 * marker, and on later boots passes that marker's time as
 * `markerCutoff`, because an intermediate build could have written
 * the marker without ever repairing anything. The cutoff is what
 * makes the repeat safe rather than merely idempotent-looking:
 * pausing only touches memories nobody has touched since the marker
 * (a re-approval bumps `updated_at` past it), and the personal-
 * credential flag only touches deliveries made by then. That second
 * bound matters as much as the first. Delivery has recorded the flag
 * accurately since v40 -- a credential that isn't pinned to the
 * current target doesn't merge, so the copy on the device genuinely
 * holds no personal secret -- and re-deriving it from mere presence
 * on every boot would flip those rows, after which removing the
 * member flags an org-only entry 'revoked' and blocks runs on a
 * secret that was never delivered. Share links need no bound: every
 * link the current code issues carries an expiry, so a NULL one is
 * legacy, restored or hand-edited, and bounding it is the point.
 * A restored pre-v42 archive brings its own markers with it, so it
 * gets the full pass.
 */
export async function repairLegacyRowsV42(tx: Db, now: Date = new Date(), markerCutoff?: string): Promise<void> {
  const links = await tx.all<{
    id: string
    org_shared_at: string | null
    created_at: string
  }>(
    `SELECT id, org_shared_at, created_at FROM rich_artifacts
      WHERE org_share_token IS NOT NULL AND org_share_expires_at IS NULL`,
  )
  for (const link of links) {
    const sharedMs = Date.parse(link.org_shared_at ?? '')
    const createdMs = Date.parse(link.created_at ?? '')
    const baseMs = Number.isFinite(sharedMs) ? sharedMs : createdMs
    const expiresAt = Number.isFinite(baseMs)
      ? new Date(baseMs + DEFAULT_ORG_SHARE_EXPIRY_DAYS * 24 * 60 * 60_000).toISOString()
      : now.toISOString()
    await tx.run('UPDATE rich_artifacts SET org_share_expires_at = $1 WHERE id = $2', [
      expiresAt,
      link.id,
    ])
  }

  await tx.run(
    `UPDATE device_mcp_servers m
        SET has_personal_credentials = 1
      WHERE m.has_personal_credentials = 0
        AND ($1::text IS NULL OR m.delivered_at <= $1)
        AND EXISTS (
              SELECT 1
                FROM devices d
                JOIN user_mcp_credentials c
                  ON c.org_id = m.org_id
                 AND c.user_id = d.owner_user_id
                 AND c.server_name = m.name
               WHERE d.id = m.device_id
                 AND d.org_id = m.org_id
                 AND (c.environment_ciphertext IS NOT NULL
                      OR c.headers_ciphertext IS NOT NULL)
            )`,
    [markerCutoff ?? null],
  )

  // See the docblock: the marker time bounds every repeat, so a
  // re-approval (which bumps updated_at past it) stands.
  if (markerCutoff) await tx.run(
    `UPDATE user_memories SET enabled=0, updated_at=$1 WHERE source='assistant' AND enabled=1 AND updated_at <= $2`,
    [now.toISOString(), markerCutoff])
  else await tx.run(
    `UPDATE user_memories SET enabled = 0, updated_at = $1 WHERE source = 'assistant' AND enabled = 1`,
    [now.toISOString()])
}

/**
 * Flag delivered MCP entries the hub no longer has a live choice for.
 *
 * Per-device selection arrived in v42, and the entries delivered
 * before it were left clean: no selection row, no stale flag, and
 * nothing anywhere saying the copy on the device might hold a
 * credential its owner deleted months earlier. The pre-run check only
 * looks at stale rows, so those entries loaded on the next run
 * exactly as they had before the fix. The v42 legacy repair couldn't
 * catch them either -- it can only see a personal credential that
 * still exists, and a deleted one is precisely the dangerous case.
 *
 * This isn't gated on a version marker, and that's deliberate. Some
 * databases already carry the v42 marker, so a one-time pass behind
 * it would skip the hubs that need it most, while a fresh marker
 * would still only ever run once. The condition is the invariant
 * itself instead: a clean delivery on an open-terminal device has to
 * be live in the owner's selection for that device and still have an
 * enabled definition. Anything else -- never selected, deselected,
 * suspended by a target change, disabled, deleted, or left behind by
 * a crash between a definition change and its strip -- gets flagged
 * 'revoked', and the retry before the next run takes it off or
 * refuses the run with the reason. Running it on every boot is what
 * makes it a backstop rather than a migration, and it can't re-flag
 * forever: it only touches rows that read clean, a sync either
 * removes the row or re-delivers the entry the owner chose, and a
 * row that satisfies the invariant is never touched at all.
 *
 * What it can't judge is whether a selected, enabled entry still
 * matches the current target and credentials. That needs the sealed
 * secrets opened, and the write paths own it: a definition change, a
 * credential change and a selection change all flag the affected
 * deliveries in the transaction that makes the change.
 *
 * The selection JSON is parsed minimally here rather than through
 * mcp.ts, which imports this module. Only the shape that matters is
 * read -- a name with a target hash that isn't a tombstone -- and
 * anything malformed grants nothing, which is the same direction the
 * real parser fails in.
 */
export async function flagUnchosenMcpDeliveries(tx: Db, now: string = nowIso()): Promise<number> {
  const deliveries = await tx.all<{ org_id: string; device_id: string; name: string }>(
    `SELECT m.org_id, m.device_id, m.name
       FROM device_mcp_servers m
       JOIN devices d ON d.id = m.device_id AND d.org_id = m.org_id
      WHERE m.credentials_stale = 0 AND d.kind = 'open-terminal'`,
  )
  if (deliveries.length === 0) return 0
  const [selections, definitions] = await Promise.all([
    tx.all<{ org_id: string; device_id: string; selection_json: string }>(
      'SELECT org_id, device_id, selection_json FROM device_mcp_selections',
    ),
    tx.all<{ org_id: string; name: string; enabled: number }>(
      'SELECT org_id, name, enabled FROM mcp_servers',
    ),
  ])
  const liveByDevice = new Map<string, Set<string>>()
  for (const row of selections) {
    const live = new Set<string>()
    let parsed: unknown
    try {
      parsed = JSON.parse(row.selection_json) as unknown
    } catch {
      parsed = null
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
        const { name, targetSha256, suspended } = item as Record<string, unknown>
        if (
          typeof name === 'string' &&
          typeof targetSha256 === 'string' &&
          /^[0-9a-f]{64}$/.test(targetSha256) &&
          suspended !== true
        ) {
          live.add(name)
        }
      }
    }
    liveByDevice.set(`${row.org_id}\u0000${row.device_id}`, live)
  }
  const enabledByOrg = new Map(
    definitions.map((row) => [`${row.org_id}\u0000${row.name}`, row.enabled === 1]),
  )
  let flagged = 0
  for (const delivery of deliveries) {
    const chosen = liveByDevice.get(`${delivery.org_id}\u0000${delivery.device_id}`)?.has(delivery.name)
    const enabled = enabledByOrg.get(`${delivery.org_id}\u0000${delivery.name}`)
    if (chosen && enabled) continue
    const reason =
      enabled === undefined
        ? 'the server definition was deleted, and this delivered entry was never marked for removal'
        : !enabled
          ? 'the server was disabled by a workspace admin, and this delivered entry was never marked for removal'
          : "this entry isn't in the device owner's current MCP selection -- it may predate per-device selection, and the hub can't prove which credentials the copy on the device holds"
    flagged += await tx.run(
      `UPDATE device_mcp_servers
          SET credentials_stale = 1, credentials_stale_kind = 'revoked',
              credentials_stale_reason = $1, updated_at = $2
        WHERE org_id = $3 AND device_id = $4 AND name = $5 AND credentials_stale = 0`,
      [reason, now, delivery.org_id, delivery.device_id, delivery.name],
    )
  }
  return flagged
}

async function applyMigration(tx: Db, kind: Backend['kind'] | undefined): Promise<void> {
  if (kind === 'postgres') {
    await tx.get('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [
      ...POSTGRES_MIGRATION_LOCK_KEY,
    ])
  }

  // Do not record success until every schema statement has succeeded. If this
  // exec or the insert below fails, withTransaction rolls both back together.
  await tx.exec(SCHEMA)
  // #58: reconcile case-duplicate SCIM groups the old case-sensitive
  // constraint allowed, then create the case-insensitive index. Both run
  // inside this startup transaction, after SCHEMA has created the tables
  // on a fresh database and before the version marker below — so a hub
  // that could not start at all boots with its groups merged, and a hub
  // with no collisions pays one indexed-table scan that finds nothing.
  await reconcileCaseDuplicateScimGroups(tx)
  await tx.exec(SCIM_GROUP_LOWER_NAME_INDEX_SQL)
  await repairOverlongArtifactTitles(tx)
  // #59: the legacy-row repairs run in full when this database first
  // reaches v42, and bounded by the marker's time on later boots, in
  // case an intermediate build wrote the marker without them (see
  // repairLegacyRowsV42). The marker check and the insert below share
  // this transaction (and, on Postgres, the advisory lock above), so
  // two processes booting together can't both take the full pass, and
  // a failure rolls the repairs back with the marker unrecorded.
  // The literal matters: gating on SCHEMA_VERSION would rerun the
  // pass when a later version bumped it, and the marker insert below
  // only ever writes the current version, so record '42' here too.
  const atV42 = await tx.get<{ version: string; applied_at: string }>(
    'SELECT version, applied_at FROM schema_migrations WHERE version = $1',
    ['42'],
  )
  if (atV42) await repairLegacyRowsV42(tx, new Date(), atV42.applied_at)
  if (!atV42) {
    await repairLegacyRowsV42(tx)
    await tx.run(
      `INSERT INTO schema_migrations (version, applied_at)
       VALUES ('42', $1)
       ON CONFLICT (version) DO NOTHING`,
      [nowIso()],
    )
  }
  // Projects made before v63 were open to the whole workspace. Once only:
  // a later project with no owner and no shares is private on purpose.
  const atV63 = await tx.get('SELECT 1 AS x FROM schema_migrations WHERE version = $1', ['63'])
  if (!atV63) {
    await tx.run(
      `INSERT INTO project_shares (id, org_id, project_id, level, created_at)
       SELECT gen_random_uuid()::text, p.org_id, p.id, 'use', $1
         FROM projects p
        WHERE p.owner_user_id IS NULL
       ON CONFLICT DO NOTHING`,
      [nowIso()],
    )
    // The insert at the end writes only the current version, so a hub that
    // skips v63 would share private ownerless projects on its next boot.
    await tx.run(
      `INSERT INTO schema_migrations (version, applied_at)
       VALUES ('63', $1)
       ON CONFLICT (version) DO NOTHING`,
      [nowIso()],
    )
  }
  // Reconcile duplicate active device grants and pending access requests
  // before creating their partial unique indexes so pre-v49 databases boot cleanly.
  await reconcileDuplicateDeviceGrantsAndRequests(tx)
  await tx.exec(DEVICE_GRANTS_UNIQUE_ACTIVE_INDEX_SQL)
  await tx.exec(DEVICE_GRANT_REQUESTS_UNIQUE_PENDING_INDEX_SQL)
  // Not marker-gated, on purpose: see flagUnchosenMcpDeliveries.
  // A database that already carries v42 still gets the pass, and a
  // crash that left a delivery unflagged gets caught on the next boot.
  await flagUnchosenMcpDeliveries(tx)
  // Imported here because settings.js, which it needs, imports this module.
  const { upgradeDeliveryFingerprints } = await import('./device/delivery-fingerprint.js')
  await upgradeDeliveryFingerprints(tx)
  await tx.run(
    `INSERT INTO schema_migrations (version, applied_at)
     VALUES ($1, $2)
     ON CONFLICT (version) DO NOTHING`,
    [SCHEMA_VERSION, nowIso()],
  )
}

/**
 * Run `fn` inside a database transaction. Commits when `fn` resolves and rolls
 * back when it throws. The handle passed to `fn` runs on the transaction's
 * connection and cannot be closed.
 */
export function isRootDb(db: Db): boolean { return BACKENDS.has(db) }
/** Transaction on a root handle; join caller's transaction (or test wrapper) otherwise. */
export async function withTransactionOrJoin<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  return BACKENDS.has(db) ? withTransaction(db, fn) : fn(db)
}
export async function withTransaction<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  const backend = BACKENDS.get(db)
  if (!backend) {
    throw new Error('withTransaction() requires a Db returned by createDb()')
  }
  return backend.transaction((executor) => fn(createTransactionFacade(executor, backend.kind)))
}

/**
 * Resolve the configured database URL.
 *
 * Precedence: an explicit non-empty argument, then `DATABASE_URL`, then
 * {@link DEFAULT_DATABASE_URL} (embedded in-memory PGlite). `postgres://…`
 * selects a server, `pglite:///abs/dir` (or `pglite:/abs/dir`) a persistent
 * embedded database, and anything else the in-memory database. Pass the result
 * to {@link createDb}.
 */
export function resolveDatabaseUrl(explicit?: string | null): string {
  if (explicit !== undefined && explicit !== null) {
    const trimmed = explicit.trim()
    if (trimmed.length > 0) return trimmed
  }
  const fromEnv = process.env[DATABASE_URL_ENV]?.trim()
  if (fromEnv && fromEnv.length > 0) return fromEnv
  return DEFAULT_DATABASE_URL
}

/** True when `url` selects the network `pg` driver instead of embedded PGlite. */
export function isPostgresUrl(url: string): boolean {
  return /^postgres(ql)?:\/\//i.test(url.trim())
}

/**
 * True when `url` selects a persistent, on-disk embedded PGlite database
 * (`pglite:///abs/dir`, `pglite:/abs/dir`, or the Windows drive-letter form
 * `pglite:///C:/dir`) instead of the in-memory default.
 */
export function isPgliteUrl(url: string): boolean {
  return /^pglite:/i.test(url.trim())
}

/**
 * Parse the data directory out of a `pglite:` URL.
 *
 * Accepted forms (case-insensitive prefix):
 * - `pglite:///abs/path` — URL style, empty authority (the canonical form);
 * - `pglite:/abs/path` — no authority;
 * - `pglite:///C:/path` / `pglite:C:\path` — Windows drive letter, where the
 *   URL-style slash before the drive is dropped on Windows.
 *
 * Percent-escapes are decoded leniently (a malformed escape keeps the literal
 * text instead of throwing). The result is returned as written in the URL —
 * absolute for absolute inputs — and {@link createDb} resolves it against the
 * working directory and creates it. Throws for a `pglite:` URL that carries no
 * directory at all, and for non-`pglite:` URLs.
 *
 * `platform` is injectable so the Windows drive-letter branch can be tested on
 * POSIX hosts.
 */
export function parsePgliteDataDir(
  url: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = url.trim()
  if (!isPgliteUrl(trimmed)) {
    throw new Error(`not a pglite URL: ${JSON.stringify(url)}`)
  }
  // Everything after `pglite:`; `pglite:///abs/path` -> `///abs/path` and
  // `pglite:/abs/path` -> `/abs/path`. Only the URL-style double slash is an
  // empty authority to strip; a single slash is already the path.
  let rest = trimmed.slice(PGLITE_URL_PREFIX.length)
  if (rest.startsWith('//')) rest = rest.slice(2)
  const decoded = decodePathSafely(rest)
  // On Windows `pglite:///C:/path` leaves `/C:/path`: drop the authority slash
  // so a drive-letter path stays absolute (`path.resolve` would otherwise
  // treat `\C:\path` as drive-relative).
  const dataDir =
    platform === 'win32' && /^\/[A-Za-z]:([\\/]|$)/.test(decoded) ? decoded.slice(1) : decoded
  // A bare `pglite:` / `pglite://` / `pglite:/` names no directory; `/` alone
  // would mean "use the filesystem root as a database directory", which is
  // always a configuration mistake rather than an intentional target.
  if (dataDir.length === 0 || dataDir === '/') {
    throw new Error(
      `pglite: URL is missing a data directory; use pglite:///abs/path (got ${JSON.stringify(url)})`,
    )
  }
  return dataDir
}

/** Leniently percent-decode a URL path: malformed escapes stay literal. */
function decodePathSafely(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Rewrite SQLite-style `?` placeholders to Postgres `$1`, `$2`, ... while
 * leaving quoted string literals and identifiers untouched. SQL that already
 * uses `$n` passes through unchanged (there is no `?` to rewrite).
 */
export function toPgPlaceholders(sql: string): string {
  let out = ''
  let index = 0
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    if (ch === "'") {
      // Single-quoted string; '' is an escaped quote.
      const start = i
      i += 1
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      out += sql.slice(start, i)
      continue
    }
    if (ch === '"') {
      // Double-quoted identifier.
      const start = i
      i += 1
      while (i < sql.length && sql[i] !== '"') i += 1
      if (i < sql.length) i += 1
      out += sql.slice(start, i)
      continue
    }
    if (ch === '?') {
      index += 1
      out += `$${index}`
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** Current time as an ISO-8601 UTC string (all timestamps are ISO strings). */
export function nowIso(): string {
  return new Date().toISOString()
}

/** New opaque row id. */
export function newId(): string {
  return randomUUID()
}
