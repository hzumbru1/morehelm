/**
 * Hub backup / restore: a logical, driver-portable export of every
 * application table, plus a fully-validated, transactional restore.
 *
 * Format: a single JSON document (no new dependency — JSON is what the rows
 * already serialise to, and a text format keeps archives inspectable and
 * diff-able):
 *
 *   {
 *     "format": "morehelm-backup",
 *     "formatVersion": 1,
 *     "manifest": { "schemaVersion": "18", "createdAt": "<iso>",
 *                   "appVersion": "0.2.0", "tables": 33, "rows": 1234 },
 *     "tables": { "users": [ { "id": "...", ... }, ... ], ... }
 *   }
 *
 * The table/column list is DERIVED from the live schema at runtime
 * (`information_schema`), never hand-maintained, so a new table or column is
 * picked up automatically. Generated columns (the `search_vector` TSVECTORs)
 * are excluded: Postgres recomputes them on insert.
 *
 * Sealed secrets are exported AS-IS (still AES-256-GCM ciphertext under
 * `INSTANCE_SECRET_KEY`); nothing is decrypted for export and the key itself
 * is never in the archive. A backup is therefore only fully restorable on a
 * hub running the SAME `INSTANCE_SECRET_KEY` — see docs/backup-restore.md.
 *
 * Restore safety (the important part):
 *  1. The archive is parsed and FULLY validated against the live schema
 *     before any live row is touched (format, schema version no newer
 *     than this hub, no unknown tables or columns, per-column types and
 *     nullability). Any problem is a 400 and live data is untouched.
 *  2. The wipe + load then runs inside ONE database transaction
 *     (`withTransaction`, supported by both the pg and PGlite backends), so
 *     a failure mid-import rolls the whole restore back — the hub keeps its
 *     pre-restore data. A pre-restore snapshot is also exported in memory
 *     before the transaction starts (never written to disk, never returned,
 *     discarded when the request ends) as a second line of defence for
 *     operators reading the failure path.
 *  3. An OLDER backup restores into a newer hub (#68) — the backup taken
 *     right before an upgrade is exactly the one an operator needs after
 *     it. This works because the schema history is additive (no dropped
 *     or renamed tables/columns; db.ts says so and must keep meaning
 *     it): validation treats a table the archive predates as empty,
 *     fills a column it predates with that column's live default (or
 *     NULL), and refuses, naming the column, when a NOT NULL column has
 *     no default it can honestly invent. Unknown tables/columns still
 *     reject, as does a backup from a NEWER hub. After the load the
 *     hub re-runs its idempotent `migrate()` INSIDE the restore
 *     transaction, so the data backfills a boot-time upgrade would
 *     have applied (device owners, the first instance admin, orphan
 *     cleanup) apply to restored rows too, instead of leaving them
 *     on pre-upgrade rules — and a migration that fails over the
 *     restored rows rolls the whole restore back, rather than
 *     committing data the hub would then serve unmigrated or refuse
 *     to boot over. A same-version
 *     archive keeps the strict exact-shape check: a missing table
 *     there is corruption, not age.
 *  4. Transient credential tables ({@link TRANSIENT_TABLES}) are neither
 *     exported nor restored (#68). Export used to select every table,
 *     which put raw OIDC state/nonce/PKCE verifiers and session hashes
 *     into a file operators copy around; an older archive that still
 *     contains them has those rows dropped during validation.
 *     Pairing codes split by row, not by table: an unclaimed code is
 *     a live credential and never travels, while a claimed one is
 *     only a spent hash — and the strongest surviving evidence of
 *     who registered its device, so dropping it could hand a
 *     member's device to the org owner on a pre-v25 restore. Every user — including the restoring admin —
 *     must sign in again after a restore.
 *  5. Sealed secrets are checked against THIS hub's `INSTANCE_SECRET_KEY`
 *     before anything is overwritten ({@link assertBackupSecretsReadable}):
 *     a backup sealed under a different key restores "successfully" but
 *     leaves every secret silently unreadable, so the restore refuses up
 *     front with the remedy named instead.
 */
import {
  MAX_RICH_ARTIFACT_TITLE_LENGTH,
  isRichArtifactKind,
  truncateToUtf16Length,
  type RichArtifactKind,
} from '@morehelm/shared'
import {
  DEVICE_GRANTS_UNIQUE_ACTIVE_INDEX_SQL,
  DEVICE_GRANT_REQUESTS_UNIQUE_PENDING_INDEX_SQL,
  SCIM_GROUP_LOWER_NAME_INDEX_SQL,
  SCHEMA_VERSION,
  migrate,
  reconcileCaseDuplicateScimGroups,
  reconcileDuplicateDeviceGrantsAndRequests,
  withTransaction,
  type Db,
} from './db.js'
import { validateRichArtifactContent } from './rich-artifacts.js'
import {
  decryptInstanceSecret,
  resolveInstanceSecretKey,
  SECRET_CIPHERTEXT_VERSION_AAD,
  sealedSecretVersion,
} from './settings.js'
import { providerCredentialAad } from './providers.js'
import { orgMcpServerAad, userMcpCredentialAad } from './mcp.js'
import { oauthAppSecretAad, openOAuthUserToken, type OAuthUserTokenKind } from './oauth-connectors.js'
import { webSearchKeyAad } from './web-search.js'
import { resolveAppVersion } from './routes/system.js'
import { MAX_ATTACHMENT_CEILING_BYTES } from './routes/attachments.js'
import { BadRequestError } from './tenancy.js'
import { LEGACY_BACKUP_FORMAT } from './legacy-names.js'

export const BACKUP_FORMAT = 'morehelm-backup'
export const BACKUP_FORMAT_VERSION = 1
/** Confirmation string the restore caller must send verbatim. */
export const RESTORE_CONFIRMATION = 'RESTORE'

/**
 * Tables whose rows are transient credentials/states: never exported,
 * never restored, dropped on sight in older archives (#68).
 * `pairing_codes` is deliberately NOT here: the table mixes live
 * credentials with spent history, so export and validation filter
 * it by row instead (see {@link isClaimedPairingCode}).
 */
export const TRANSIENT_TABLES = new Set([
  'sessions',
  'oidc_states',
  'oidc_totp_challenges',
  'desktop_signin_codes',
  'account_recoveries',
  'user_totp_attempts',
  'workspace_handoff_tokens',
  // Pending SIEM bodies repeat audit events and carry a webhook URL that
  // may hold a token; a restored hub must not replay another hub's
  // backlog at a collector unasked (#70). The audit rows themselves and
  // the drop/failure counters do travel.
  'siem_outbox',
  // Open/pending browser tab closes are live runtime state bound to a hub's
  // current relay connections; a restored hub should not replay close calls.
  'device_grant_browser_sessions',
  // Rolling daily rate-limit counters and single-use OAuth PKCE flow state
  // (schema v51) are ephemeral runtime state and must never travel in backups.
  'web_search_daily_quotas',
  'oauth_pending_states',
  // Live Chrome extension pairing bearer token hashes (schema v55) are
  // credentials and must never travel in backup archives.
  'browser_extension_tokens',
  // Enrollment keys join computers; a restore must not revive a revoked one (#161).
  'enrollment_keys',
  // Replies still being written belong to the process writing them.
  'open_runs',
  // Outside automation credentials (schema v70): a restore must not revive a
  // revoked token or webhook secret. Delivery digests go with them.
  'api_tokens',
  'task_webhooks',
  'webhook_deliveries',
  // Persisted runtime plan-usage meters and warm-session handoff watermarks
  // (schema v71) are transient runtime state; a restored hub probes fresh
  // sessions and starts cold handoffs cleanly.
  'plan_usage_snapshots',
  'conversation_handoff_watermarks',
])

/**
 * Whether a pairing-code row is spent history rather than a live
 * credential. A claimed code can't be claimed again (the claim path
 * flips `claimed_at` atomically and refuses a row that already has
 * one) and the row holds only the code's SHA-256, so keeping it
 * leaks nothing claimable. Keeping it matters: the v25 device-owner
 * backfill prefers the pairing code's creator over audit events and
 * org roles, because a code is the one record that names who
 * actually registered the device — an archive without claimed rows
 * can assign a member's paired device to the org owner when the
 * audit trail is thin. Unclaimed rows, expired or not, never travel.
 */
function isClaimedPairingCode(row: Record<string, unknown>): boolean {
  return typeof row.claimed_at === 'string' && row.claimed_at.length > 0
}

const MAX_TOTAL_ROWS = 500_000
const MAX_STRING_LENGTH = 5_000_000
/** Attachment bytes are one base64 string, however low the upload limit is set now. */
const MAX_ATTACHMENT_BASE64_LENGTH = Math.ceil((MAX_ATTACHMENT_CEILING_BYTES * 4) / 3) + 4
/** Base64 limit for a single 25 MiB BYTEA blob (~35 MB encoded). */
const MAX_BYTEA_BASE64_LENGTH = 36_000_000
const IDENT = /^[a-z_][a-z0-9_]*$/

export interface BackupManifest {
  schemaVersion: string
  createdAt: string
  appVersion: string
  tables: number
  rows: number
}

export interface BackupArchive {
  format: typeof BACKUP_FORMAT
  formatVersion: typeof BACKUP_FORMAT_VERSION
  manifest: BackupManifest
  tables: Record<string, Record<string, unknown>[]>
}

interface ColumnInfo {
  name: string
  dataType: string
  nullable: boolean
  /** Raw `information_schema` default expression, or null. */
  defaultExpr: string | null
}
interface TableInfo {
  name: string
  columns: ColumnInfo[]
}

/** Live schema shape, derived from information_schema (both drivers are Postgres). */
export async function describeSchema(db: Db): Promise<TableInfo[]> {
  const tableRows = await db.all<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  )
  const colRows = await db.all<{
    table_name: string
    column_name: string
    data_type: string
    is_nullable: string
    is_generated: string
    column_default: string | null
  }>(
    `SELECT table_name, column_name, data_type, is_nullable, is_generated, column_default
       FROM information_schema.columns WHERE table_schema = 'public'
      ORDER BY table_name, ordinal_position`,
  )
  const byTable = new Map<string, ColumnInfo[]>()
  for (const row of colRows) {
    if (row.is_generated === 'ALWAYS') continue // generated: recomputed on insert
    if (!IDENT.test(row.column_name)) continue
    const list = byTable.get(row.table_name) ?? []
    list.push({ name: row.column_name, dataType: row.data_type, nullable: row.is_nullable === 'YES', defaultExpr: row.column_default })
    byTable.set(row.table_name, list)
  }
  const tables: TableInfo[] = []
  for (const { table_name } of tableRows) {
    if (!IDENT.test(table_name)) continue
    tables.push({ name: table_name, columns: byTable.get(table_name) ?? [] })
  }
  return tables
}

/** JSON-safe copy of one DB value (bigint -> string, Date -> ISO, BYTEA -> base64). */
export function normalizeBackupValue(value: unknown, dataType?: string): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (Buffer.isBuffer(value)) return value.toString('base64')
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
  }
  if (dataType === 'bytea' && typeof value === 'string' && value.startsWith('\\x')) {
    return Buffer.from(value.slice(2), 'hex').toString('base64')
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  throw new Error('backup export hit a non-JSON value in the database')
}

/**
 * Export every durable application table as a backup archive. Secrets
 * stay sealed, and {@link TRANSIENT_TABLES} are absent entirely — not
 * present-but-empty, so nothing downstream can mistake the archive
 * for one that carries live credentials.
 */
export async function exportBackup(db: Db): Promise<BackupArchive> {
  const schema = (await describeSchema(db)).filter((t) => !TRANSIENT_TABLES.has(t.name))
  const tables: Record<string, Record<string, unknown>[]> = {}
  let rows = 0
  for (const table of schema) {
    const cols = table.columns.map((c) => `"${c.name}"`).join(', ')
    const raw = await db.all<Record<string, unknown>>(
      table.name === 'pairing_codes'
        ? `SELECT ${cols} FROM "pairing_codes" WHERE claimed_at IS NOT NULL`
        : `SELECT ${cols} FROM "${table.name}"`,
    )
    tables[table.name] = raw.map((row) => {
      const out: Record<string, unknown> = {}
      for (const col of table.columns) out[col.name] = normalizeBackupValue(row[col.name], col.dataType)
      return out
    })
    rows += raw.length
  }
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    manifest: {
      schemaVersion: SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: resolveAppVersion(),
      tables: schema.length,
      rows,
    },
    tables,
  }
}

function fail(message: string): never {
  throw new BadRequestError(`invalid backup archive: ${message}`)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function checkValue(table: string, col: ColumnInfo, value: unknown): void {
  if (value === null || value === undefined) {
    if (!col.nullable) fail(`table "${table}" column "${col.name}" must not be null`)
    return
  }
  switch (col.dataType) {
    case 'text':
    case 'character varying':
    case 'character':
      if (typeof value !== 'string') fail(`table "${table}" column "${col.name}" must be a string`)
      else if (
        value.length >
        (table === 'chat_attachments' && col.name === 'data_base64' ? MAX_ATTACHMENT_BASE64_LENGTH : MAX_STRING_LENGTH)
      ) fail(`table "${table}" column "${col.name}" is too large`)
      return
    case 'integer':
    case 'smallint':
      if (typeof value !== 'number' || !Number.isInteger(value)) fail(`table "${table}" column "${col.name}" must be an integer`)
      return
    case 'bigint':
      if (typeof value === 'number' && Number.isInteger(value)) return
      if (typeof value === 'string' && /^-?\d+$/.test(value)) return
      fail(`table "${table}" column "${col.name}" must be an integer`)
      return
    case 'boolean':
      if (typeof value !== 'boolean') fail(`table "${table}" column "${col.name}" must be a boolean`)
      return
    case 'double precision':
    case 'real':
    case 'numeric':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(`table "${table}" column "${col.name}" must be a number`)
      return
    case 'bytea':
      if (typeof value !== 'string') fail(`table "${table}" column "${col.name}" must be a base64 string`)
      else if (value.length > MAX_BYTEA_BASE64_LENGTH) fail(`table "${table}" column "${col.name}" is too large`)
      else if (value.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
        fail(`table "${table}" column "${col.name}" is not valid base64`)
      }
      return
    default:
      fail(`table "${table}" column "${col.name}" has unsupported type "${col.dataType}"`)
  }
}

/**
 * The value an older archive's missing column restores as, derived
 * from the live column default. Only literal defaults are honoured
 * (integers, booleans, quoted text — everything the additive schema
 * actually uses); an expression like `now()` is not evaluated here,
 * because inventing its value in the validator would be a guess.
 * Returns `undefined` when there is no usable default.
 */
export function literalColumnDefault(col: { defaultExpr: string | null }): unknown {
  const raw = col.defaultExpr?.trim()
  if (!raw) return undefined
  if (/^-?\d+$/.test(raw)) return Number(raw)
  if (/^-?\d+\.\d+$/.test(raw)) return Number(raw)
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw.toUpperCase() === 'NULL') return null
  // Quoted text, optionally cast: '[]'::text, 'standard'::character varying.
  // Postgres doubles an embedded quote.
  const quoted = /^'((?:[^']|'')*)'(::[a-z ]+)?$/.exec(raw)
  if (quoted) return quoted[1]!.replaceAll("''", "'")
  return undefined
}

function parseSchemaVersion(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null
  const n = Number(value.trim())
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/**
 * Fully validate an unparsed archive against the live schema. Throws
 * BadRequestError on any problem; on success returns the typed archive.
 * Touches NO live data.
 */
export async function validateBackup(db: Db, input: unknown): Promise<BackupArchive> {
  if (!isRecord(input)) fail('archive must be a JSON object')
  if (input.format !== BACKUP_FORMAT && input.format !== LEGACY_BACKUP_FORMAT) fail('format is not "morehelm-backup"')
  if (input.formatVersion !== BACKUP_FORMAT_VERSION) {
    fail(`unsupported formatVersion (expected ${BACKUP_FORMAT_VERSION})`)
  }
  if (!isRecord(input.manifest)) fail('manifest is missing')
  const manifest = input.manifest
  const archiveVersion = parseSchemaVersion(manifest.schemaVersion)
  const hubVersion = parseSchemaVersion(SCHEMA_VERSION) ?? 0
  if (archiveVersion === null) {
    fail(`manifest.schemaVersion is not a schema version: ${JSON.stringify(manifest.schemaVersion)}`)
  }
  if (archiveVersion > hubVersion) {
    fail(
      `the backup is from a newer hub (schema ${archiveVersion}) than this one (schema ${SCHEMA_VERSION}); upgrade this hub first, then restore`,
    )
  }
  const older = archiveVersion < hubVersion
  if (typeof manifest.createdAt !== 'string' || Number.isNaN(Date.parse(manifest.createdAt))) {
    fail('manifest.createdAt is not a valid timestamp')
  }
  if (!isRecord(input.tables)) fail('tables is missing')

  const schema = await describeSchema(db)
  const known = new Map(schema.map((t) => [t.name, t]))
  for (const name of Object.keys(input.tables)) {
    if (!known.has(name)) fail(`unknown table "${name}"`)
  }
  if (!older) {
    // Same version: every durable table must be present. Transient
    // tables are absent from current exports and tolerated (then
    // dropped) in archives written before #68.
    for (const name of known.keys()) {
      if (TRANSIENT_TABLES.has(name)) continue
      // Same-version exports written before claimed pairing codes
      // started travelling omitted the table entirely; that's age
      // within one schema version, not corruption, and it restores
      // as empty below.
      if (name === 'pairing_codes') continue
      if (!(name in input.tables)) fail(`missing table "${name}"`)
    }
  }

  let total = 0
  const tables: Record<string, Record<string, unknown>[]> = {}
  for (const table of schema) {
    if (TRANSIENT_TABLES.has(table.name)) {
      // Dropped, not validated: a pre-#68 archive's sessions/OIDC
      // states/pairing codes must not ride into the restored hub, and
      // their shape in an old archive is not worth rejecting over.
      tables[table.name] = []
      continue
    }
    const rawRows = (input.tables as Record<string, unknown>)[table.name]
    if (rawRows === undefined && (older || table.name === 'pairing_codes')) {
      tables[table.name] = [] // a table this archive predates
      continue
    }
    if (!Array.isArray(rawRows)) fail(`table "${table.name}" must be an array of rows`)
    const colNames = new Set(table.columns.map((c) => c.name))
    const checked: Record<string, unknown>[] = []
    for (const row of rawRows) {
      if (!isRecord(row)) fail(`table "${table.name}" contains a non-object row`)
      for (const key of Object.keys(row)) {
        if (!colNames.has(key)) fail(`table "${table.name}" row has unknown column "${key}"`)
      }
      const out: Record<string, unknown> = {}
      for (const col of table.columns) {
        if (col.name in row) {
          checkValue(table.name, col, row[col.name])
          out[col.name] = row[col.name]
          continue
        }
        if (!older) fail(`table "${table.name}" row is missing column "${col.name}"`)
        // A column added after this archive was written. Its live
        // default is what a boot-time migration would have given
        // these rows; without one, NULL if allowed, else refuse
        // rather than invent data.
        const fallback = literalColumnDefault(col)
        if (fallback === undefined && !col.nullable) {
          fail(
            `table "${table.name}" column "${col.name}" was added after schema ${archiveVersion} ` +
              'and has no default, so this backup cannot be restored automatically; ' +
              'restore it into a hub on its own schema version and upgrade that hub',
          )
        }
        out[col.name] = fallback === undefined ? null : fallback
        checkValue(table.name, col, out[col.name])
      }
      checked.push(out)
      total += 1
      if (total > MAX_TOTAL_ROWS) fail('archive has too many rows')
    }
    // An older archive (or a hand-built one) can carry unclaimed
    // pairing codes; restoring one would resurrect a live credential,
    // so only spent rows survive validation, whatever the version.
    tables[table.name] =
      table.name === 'pairing_codes' ? checked.filter(isClaimedPairingCode) : checked
  }

  // Rich-artifact content rules: the generic per-column checks above
  // cap strings at MAX_STRING_LENGTH and know nothing of sheet shape,
  // but the artifact store's write paths reject content over the
  // artifact character cap and sheets over the row/column caps — a
  // restore must not install what the API would refuse. Every stored
  // version is therefore re-validated here against its artifact's
  // kind, with the same shared validator the write paths use
  // (validateRichArtifactContent), and the artifact rows themselves
  // get the kind/title checks the create path applies.
  const artifactKinds = new Map<string, RichArtifactKind>()
  for (const row of tables.rich_artifacts ?? []) {
    const kind = row.kind
    if (!isRichArtifactKind(kind)) {
      fail(`table "rich_artifacts" row "${String(row.id)}" has unknown kind ${JSON.stringify(kind)}`)
    }
    if (typeof row.title === 'string' && row.title.length > MAX_RICH_ARTIFACT_TITLE_LENGTH) {
      if (!older) {
        fail(
          `table "rich_artifacts" row "${String(row.id)}" title exceeds the ${MAX_RICH_ARTIFACT_TITLE_LENGTH} character limit`,
        )
      }
      // A pre-v41 research fallback could store a title past the cap
      // (#73); the boot migration repairs live rows, but an archive
      // written before the upgrade still carries the long title and
      // must not be refused for it (#68). Apply the migration's exact
      // repair here. Same-version archives keep the strict check.
      row.title = `${truncateToUtf16Length(row.title, MAX_RICH_ARTIFACT_TITLE_LENGTH - 1)}…`
    }
    artifactKinds.set(String(row.id), kind)
  }
  if (archiveVersion < 23 && tables.rich_artifact_versions) {
    // Before v23 there was no foreign key, and the delete path could
    // leave version rows whose artifact was gone. The boot migration
    // deletes those orphans and then adds the constraint; an archive
    // from that era deserves the same repair here, not a refusal of
    // the whole restore over rows nothing can ever read. From v23 on
    // the constraint makes orphans impossible in a real database, so
    // one in an archive is corruption and still fails below.
    tables.rich_artifact_versions = tables.rich_artifact_versions.filter((row) =>
      artifactKinds.has(String(row.artifact_id)),
    )
  }
  for (const row of tables.rich_artifact_versions ?? []) {
    const kind = artifactKinds.get(String(row.artifact_id))
    if (!kind) {
      fail(
        `table "rich_artifact_versions" row "${String(row.id)}" references artifact "${String(row.artifact_id)}", which is not in the archive`,
      )
    }
    try {
      validateRichArtifactContent(kind, row.content)
    } catch (err) {
      fail(
        `table "rich_artifact_versions" row "${String(row.id)}" (artifact "${String(row.artifact_id)}") is not storable artifact content: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    manifest: {
      // The archive's own version, not this hub's: the audit trail
      // should say what was actually restored.
      schemaVersion: String(archiveVersion),
      createdAt: manifest.createdAt as string,
      appVersion: typeof manifest.appVersion === 'string' ? manifest.appVersion : 'unknown',
      tables: schema.length,
      rows: total,
    },
    tables,
  }
}

/** Row counts per table (audit metadata — counts only, never contents). */
export function backupCounts(archive: BackupArchive): { tables: number; rows: number } {
  let rows = 0
  for (const list of Object.values(archive.tables)) rows += list.length
  return { tables: Object.keys(archive.tables).length, rows }
}

/**
 * The exact shape of a sealed instance secret (`v1.<iv>.<tag>.<ciphertext>`,
 * see `encryptInstanceSecret` in settings.ts): a 12-byte IV (16 base64url
 * characters) and a 16-byte GCM tag (22 characters). The shape is strict
 * enough that ordinary user text cannot collide with it in practice, and
 * the GCM tag check below is the real verdict for anything that matches.
 */
const SEALED_VALUE_PATTERN = /^v[12]\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/

/** Collect every sealed-looking string in one archive value (JSON text is walked into). */
function collectSealedValues(value: unknown, into: string[], depth: number): void {
  if (typeof value === 'string') {
    if (SEALED_VALUE_PATTERN.test(value)) {
      into.push(value)
      return
    }
    // Sealed secrets also live inside JSON text columns (e.g.
    // `instance_settings.value_json`), so walk one level of parsed JSON.
    if (depth < 4 && (value.startsWith('{') || value.startsWith('['))) {
      try {
        collectSealedValues(JSON.parse(value), into, depth + 1)
      } catch {
        /* not JSON — just a long string, nothing sealed inside */
      }
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSealedValues(item, into, depth)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) collectSealedValues(item, into, depth)
  }
}

/** Sealed-secret strings per table in a validated archive (values, not just counts). */
export function findSealedSecrets(archive: BackupArchive): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const [table, rows] of Object.entries(archive.tables)) {
    const values: string[] = []
    for (const row of rows) collectSealedValues(row, values, 0)
    if (values.length > 0) found.set(table, values)
  }
  return found
}

/**
 * Refuse a restore whose sealed secrets this hub could never read.
 *
 * A backup carries its secrets as ciphertext under the SOURCE hub's
 * `INSTANCE_SECRET_KEY`. Restoring it under a different (or missing) key
 * succeeds structurally and then fails silently forever after — every
 * stored credential reads as "cannot be decrypted" — so the check runs
 * before any live row is touched: every sealed value in the archive must
 * decrypt with the CURRENT key. Throws BadRequestError (400) naming the
 * cause and the remedy; a backup with no sealed values always passes.
 */
export function assertBackupSecretsReadable(
  archive: BackupArchive,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const sealed = findSealedSecrets(archive)
  // AAD-bound tables (`provider_credentials`, `mcp_servers`,
  // `user_mcp_credentials`) carry v2 ciphertexts bound to their row/column
  // identity, so the value-only pass below cannot open them even under the
  // right key. Check those tables row-wise instead and keep exact counts.
  const aadTables = new Set([
    'provider_credentials',
    'mcp_servers',
    'user_mcp_credentials',
    'user_activepieces_connections',
    'web_search_settings',
    'oauth_connector_apps',
    'oauth_user_connections',
  ])

  const providerRows = (archive.tables['provider_credentials'] ?? []).filter(
    (row) =>
      typeof row.secret_ciphertext === 'string' && SEALED_VALUE_PATTERN.test(row.secret_ciphertext),
  )
  if (providerRows.length > 0) {
    sealed.set(
      'provider_credentials',
      providerRows.map((row) => row.secret_ciphertext as string),
    )
  } else {
    sealed.delete('provider_credentials')
  }

  const orgMcpEntries: Array<{ row: Record<string, unknown>; field: 'environment' | 'headers'; ciphertext: string }> = []
  for (const row of archive.tables['mcp_servers'] ?? []) {
    if (typeof row.environment_ciphertext === 'string' && SEALED_VALUE_PATTERN.test(row.environment_ciphertext)) {
      orgMcpEntries.push({ row, field: 'environment', ciphertext: row.environment_ciphertext })
    }
    if (typeof row.headers_ciphertext === 'string' && SEALED_VALUE_PATTERN.test(row.headers_ciphertext)) {
      orgMcpEntries.push({ row, field: 'headers', ciphertext: row.headers_ciphertext })
    }
  }
  if (orgMcpEntries.length > 0) {
    sealed.set(
      'mcp_servers',
      orgMcpEntries.map((entry) => entry.ciphertext),
    )
  } else {
    sealed.delete('mcp_servers')
  }

  const userMcpEntries: Array<{ row: Record<string, unknown>; field: 'environment' | 'headers'; ciphertext: string }> = []
  for (const row of archive.tables['user_mcp_credentials'] ?? []) {
    if (typeof row.environment_ciphertext === 'string' && SEALED_VALUE_PATTERN.test(row.environment_ciphertext)) {
      userMcpEntries.push({ row, field: 'environment', ciphertext: row.environment_ciphertext })
    }
    if (typeof row.headers_ciphertext === 'string' && SEALED_VALUE_PATTERN.test(row.headers_ciphertext)) {
      userMcpEntries.push({ row, field: 'headers', ciphertext: row.headers_ciphertext })
    }
  }
  if (userMcpEntries.length > 0) {
    sealed.set(
      'user_mcp_credentials',
      userMcpEntries.map((entry) => entry.ciphertext),
    )
  } else {
    sealed.delete('user_mcp_credentials')
  }

  const activepiecesEntries: Array<{ row: Record<string, unknown>; ciphertext: string }> = []
  for (const row of archive.tables['user_activepieces_connections'] ?? []) {
    if (typeof row.token_ciphertext === 'string' && SEALED_VALUE_PATTERN.test(row.token_ciphertext)) {
      activepiecesEntries.push({ row, ciphertext: row.token_ciphertext })
    }
  }
  if (activepiecesEntries.length > 0) {
    sealed.set(
      'user_activepieces_connections',
      activepiecesEntries.map((entry) => entry.ciphertext),
    )
  } else {
    sealed.delete('user_activepieces_connections')
  }

  const webSearchEntries: Array<{ row: Record<string, unknown>; ciphertext: string }> = []
  for (const row of archive.tables['web_search_settings'] ?? []) {
    if (
      typeof row.api_key_ciphertext === 'string' &&
      SEALED_VALUE_PATTERN.test(row.api_key_ciphertext)
    ) {
      webSearchEntries.push({ row, ciphertext: row.api_key_ciphertext })
    }
  }
  if (webSearchEntries.length > 0) {
    sealed.set(
      'web_search_settings',
      webSearchEntries.map((entry) => entry.ciphertext),
    )
  } else {
    sealed.delete('web_search_settings')
  }

  const oauthAppEntries: Array<{ row: Record<string, unknown>; ciphertext: string }> = []
  for (const row of archive.tables['oauth_connector_apps'] ?? []) {
    if (
      typeof row.client_secret_ciphertext === 'string' &&
      SEALED_VALUE_PATTERN.test(row.client_secret_ciphertext)
    ) {
      oauthAppEntries.push({ row, ciphertext: row.client_secret_ciphertext })
    }
  }
  if (oauthAppEntries.length > 0) {
    sealed.set(
      'oauth_connector_apps',
      oauthAppEntries.map((entry) => entry.ciphertext),
    )
  } else {
    sealed.delete('oauth_connector_apps')
  }

  const oauthConnEntries: Array<{
    row: Record<string, unknown>
    kind: OAuthUserTokenKind
    ciphertext: string
  }> = []
  for (const row of archive.tables['oauth_user_connections'] ?? []) {
    if (
      typeof row.access_token_ciphertext === 'string' &&
      SEALED_VALUE_PATTERN.test(row.access_token_ciphertext)
    ) {
      oauthConnEntries.push({
        row,
        kind: 'access_token',
        ciphertext: row.access_token_ciphertext,
      })
    }
    if (
      typeof row.refresh_token_ciphertext === 'string' &&
      SEALED_VALUE_PATTERN.test(row.refresh_token_ciphertext)
    ) {
      oauthConnEntries.push({
        row,
        kind: 'refresh_token',
        ciphertext: row.refresh_token_ciphertext,
      })
    }
  }
  if (oauthConnEntries.length > 0) {
    sealed.set(
      'oauth_user_connections',
      oauthConnEntries.map((entry) => entry.ciphertext),
    )
  } else {
    sealed.delete('oauth_user_connections')
  }

  let total = 0
  for (const values of sealed.values()) total += values.length
  if (total === 0) return
  const where = [...sealed.entries()]
    .map(([table, values]) => `${values.length} in table "${table}"`)
    .join(', ')
  const key = resolveInstanceSecretKey(env)
  if (!key) {
    fail(
      `the backup contains ${total} sealed secret(s) (${where}) but INSTANCE_SECRET_KEY is ` +
        'not configured on this hub, so they could never be decrypted after the restore. ' +
        'Set INSTANCE_SECRET_KEY to the key the source hub used and retry; no live data was changed',
    )
  }
  let unreadable = 0
  for (const [table, values] of sealed.entries()) {
    if (aadTables.has(table)) continue
    for (const value of values) {
      try {
        decryptInstanceSecret(value, key)
      } catch {
        unreadable += 1
      }
    }
  }
  for (const row of providerRows) {
    const ciphertext = row.secret_ciphertext as string
    try {
      if (sealedSecretVersion(ciphertext) === SECRET_CIPHERTEXT_VERSION_AAD) {
        const { org_id: orgId, provider, env_var: envVar } = row
        if (typeof orgId !== 'string' || typeof provider !== 'string' || typeof envVar !== 'string') {
          throw new Error('provider credential row is missing its identity')
        }
        decryptInstanceSecret(ciphertext, key, providerCredentialAad({ orgId, provider, envVar }))
      } else {
        decryptInstanceSecret(ciphertext, key)
      }
    } catch {
      unreadable += 1
    }
  }
  for (const { row, field, ciphertext } of orgMcpEntries) {
    try {
      if (sealedSecretVersion(ciphertext) === SECRET_CIPHERTEXT_VERSION_AAD) {
        const { org_id: orgId, name } = row
        if (typeof orgId !== 'string' || typeof name !== 'string') {
          throw new Error('mcp_servers row is missing its identity')
        }
        decryptInstanceSecret(ciphertext, key, orgMcpServerAad({ orgId, name, field }))
      } else {
        decryptInstanceSecret(ciphertext, key)
      }
    } catch {
      unreadable += 1
    }
  }
  for (const { row, field, ciphertext } of userMcpEntries) {
    try {
      if (sealedSecretVersion(ciphertext) === SECRET_CIPHERTEXT_VERSION_AAD) {
        const { org_id: orgId, user_id: userId, server_name: serverName } = row
        if (
          typeof orgId !== 'string' ||
          typeof userId !== 'string' ||
          typeof serverName !== 'string'
        ) {
          throw new Error('user_mcp_credentials row is missing its identity')
        }
        decryptInstanceSecret(
          ciphertext,
          key,
          userMcpCredentialAad({ orgId, userId, serverName, field }),
        )
      } else {
        decryptInstanceSecret(ciphertext, key)
      }
    } catch {
      unreadable += 1
    }
  }
  for (const { row, ciphertext } of activepiecesEntries) {
    try {
      if (sealedSecretVersion(ciphertext) === SECRET_CIPHERTEXT_VERSION_AAD) {
        const { org_id: orgId, user_id: userId } = row
        if (typeof orgId !== 'string' || typeof userId !== 'string') {
          throw new Error('user_activepieces_connections row is missing its identity')
        }
        decryptInstanceSecret(ciphertext, key, `activepieces:${orgId}:${userId}`)
      } else {
        decryptInstanceSecret(ciphertext, key)
      }
    } catch {
      unreadable += 1
    }
  }
  for (const { row, ciphertext } of webSearchEntries) {
    try {
      const { org_id: orgId } = row
      if (typeof orgId !== 'string') {
        throw new Error('web_search_settings row is missing org_id')
      }
      // Strictly v2 AAD-bound (decryptInstanceSecret refuses v1 when aad is provided).
      decryptInstanceSecret(ciphertext, key, webSearchKeyAad(orgId))
    } catch {
      unreadable += 1
    }
  }
  for (const { row, ciphertext } of oauthAppEntries) {
    try {
      const { org_id: orgId, id: appId } = row
      if (typeof orgId !== 'string' || typeof appId !== 'string') {
        throw new Error('oauth_connector_apps row is missing its identity')
      }
      decryptInstanceSecret(ciphertext, key, oauthAppSecretAad(orgId, appId))
    } catch {
      unreadable += 1
    }
  }
  for (const { row, kind, ciphertext } of oauthConnEntries) {
    try {
      const { org_id: orgId, app_id: appId, user_id: userId } = row
      if (typeof orgId !== 'string' || typeof appId !== 'string' || typeof userId !== 'string') {
        throw new Error('oauth_user_connections row is missing its identity')
      }
      openOAuthUserToken(ciphertext, orgId, appId, userId, kind, key)
    } catch {
      unreadable += 1
    }
  }
  if (unreadable > 0) {
    fail(
      `${unreadable} of the ${total} sealed secret(s) in the backup (${where}) cannot be ` +
        "decrypted with this hub's INSTANCE_SECRET_KEY — the backup was sealed under a " +
        'different key. Set INSTANCE_SECRET_KEY to the source hub\'s key and retry; ' +
        'no live data was changed',
    )
  }
}

/**
 * Order the schema's tables so a table is always loaded after the
 * tables its foreign keys reference (parents before children). The
 * order is derived from the live FK graph in information_schema — the
 * same source describeSchema uses — so a future foreign key is ordered
 * correctly with no hand-maintained list. (Alphabetical order, which
 * restore used before, puts rich_artifact_versions ahead of the
 * rich_artifacts rows its FK references, so every artifact-bearing
 * backup failed its restore.) Ties keep describeSchema's alphabetical
 * order; a dependency cycle — none exists in the current schema —
 * falls back to alphabetical for the cyclic remainder rather than
 * failing the restore. Deletes run in the reverse order (children
 * first) for the same reason.
 */
async function orderTablesForRestore(db: Db, schema: TableInfo[]): Promise<TableInfo[]> {
  const edges = await db.all<{ child_table: string; parent_table: string }>(
    `SELECT tc.table_name AS child_table, ccu.table_name AS parent_table
       FROM information_schema.table_constraints tc
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name
        AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'`,
  )
  const byName = new Map(schema.map((t) => [t.name, t]))
  const parents = new Map<string, Set<string>>()
  for (const name of byName.keys()) parents.set(name, new Set())
  for (const edge of edges) {
    if (edge.child_table === edge.parent_table) continue
    if (!byName.has(edge.child_table) || !byName.has(edge.parent_table)) continue
    parents.get(edge.child_table)?.add(edge.parent_table)
  }
  const ordered: TableInfo[] = []
  const placed = new Set<string>()
  const remaining = new Map(byName)
  while (remaining.size > 0) {
    let progressed = false
    for (const [name, table] of remaining) {
      const deps = parents.get(name) ?? new Set<string>()
      if ([...deps].every((dep) => placed.has(dep))) {
        ordered.push(table)
        placed.add(name)
        remaining.delete(name)
        progressed = true
      }
    }
    if (!progressed) {
      for (const [name, table] of remaining) {
        ordered.push(table)
        placed.add(name)
      }
      remaining.clear()
    }
  }
  return ordered
}

/**
 * Restore a VALIDATED archive. One transaction: wipe every table, load the
 * archive rows (transient tables stay empty so all sessions are invalidated).
 * Any failure rolls the whole transaction back.
 */
export async function restoreBackup(db: Db, archive: BackupArchive): Promise<{ tables: number; rows: number }> {
  // Before the snapshot, before the transaction: a backup sealed under a
  // different INSTANCE_SECRET_KEY must fail here, never restore into
  // silently-unreadable secrets.
  assertBackupSecretsReadable(archive)
  const schema = await describeSchema(db)
  const ordered = await orderTablesForRestore(db, schema)
  // `withTransaction` below provides atomic rollback without duplicating full
  // base64-encoded `artifact_blobs` payloads in memory prior to restore.
  let inserted = 0
  const archiveVersion = parseSchemaVersion(archive.manifest.schemaVersion) ?? 0
  await withTransaction(db, async (tx) => {
    // A pre-v40 archive can legally hold 'Admins' and 'admins' in one
    // org (#58): the live case-insensitive unique index would reject
    // the second row during the load, before the post-restore
    // migrate() ever gets to reconcile them. Drop it inside this
    // transaction (a rollback restores it), merge the colliding
    // groups with the migration's own rule after the load, then
    // recreate the index before committing — the hub never serves
    // without it. Same-version archives keep the index throughout,
    // so a crafted duplicate still fails the load.
    if (archiveVersion < 40) {
      await tx.exec('DROP INDEX IF EXISTS idx_scim_groups_org_lower_name')
    }
    // A pre-v49 archive can legally hold duplicate active device grants or
    // duplicate pending access requests (#111): drop both partial unique
    // indexes inside this transaction before loading rows, reconcile them
    // with the v49 migration rule after the load, and recreate both indexes
    // before migrate(tx). Same-version (>= 49) archives keep both indexes
    // enforced throughout.
    if (archiveVersion < 49) {
      await tx.exec('DROP INDEX IF EXISTS idx_device_grants_unique_active')
      await tx.exec('DROP INDEX IF EXISTS idx_device_grant_requests_unique_pending')
    }
    for (const table of [...ordered].reverse()) {
      await tx.run(`DELETE FROM "${table.name}"`)
    }
    for (const table of ordered) {
      if (TRANSIENT_TABLES.has(table.name)) continue
      const rows = archive.tables[table.name] ?? []
      const cols = table.columns.map((c) => c.name)
      const byteaCols = new Set(table.columns.filter((c) => c.dataType === 'bytea').map((c) => c.name))
      const colSql = cols.map((c) => `"${c}"`).join(', ')
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ')
      for (const row of rows) {
        await tx.run(
          `INSERT INTO "${table.name}" (${colSql}) VALUES (${placeholders})`,
          cols.map((c) => {
            const val = row[c]
            if (val === undefined || val === null) return null
            if (byteaCols.has(c) && typeof val === 'string') return Buffer.from(val, 'base64')
            return val
          }),
        )
        inserted += 1
      }
    }
    if (archiveVersion < 40) {
      await reconcileCaseDuplicateScimGroups(tx)
      await tx.exec(SCIM_GROUP_LOWER_NAME_INDEX_SQL)
    }
    if (archiveVersion < 49) {
      await reconcileDuplicateDeviceGrantsAndRequests(tx)
      await tx.exec(DEVICE_GRANTS_UNIQUE_ACTIVE_INDEX_SQL)
      await tx.exec(DEVICE_GRANT_REQUESTS_UNIQUE_PENDING_INDEX_SQL)
    }
    // Re-apply the idempotent migration (#68), inside this
    // transaction. For an older archive this is the upgrade the rows
    // never lived through: device-owner backfill, first-instance-
    // admin promotion, orphan cleanup, and the current
    // schema_migrations marker (the archive's own markers were
    // restored with it). Running it after the commit, as this used
    // to, meant a migration that failed over restored rows left the
    // hub serving them unmigrated — and then failing every boot the
    // same way, with the pre-restore data already gone. In here, a
    // failure rolls the whole restore back and the hub keeps serving
    // what it had. migrate() joins an open transaction when handed
    // one, so this is the same code boot runs, not a copy of it.
    await migrate(tx)
    // End any active device grants on restore for the same reason transient
    // sessions are cleared: a backup taken before a revocation must not
    // resurrect active delegated access.
    const restoredAt = new Date().toISOString()
    await tx.run(
      `UPDATE device_grants
          SET ended_at = $1, end_reason = 'revoked', updated_at = $1
        WHERE ended_at IS NULL`,
      [restoredAt],
    )
  })
  return { tables: schema.length, rows: inserted }
}
