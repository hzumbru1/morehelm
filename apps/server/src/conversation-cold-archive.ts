/**
 * Cold archival of inactive conversations (#53/#74, schema v42).
 *
 * Design contract: retention never hard-deletes a prior chat,
 * its derived rich artifacts, or cross-chat memories, and it stays off
 * by default. What a configured retention window does instead is move
 * an inactive conversation's heavy payload — messages, conversation
 * attachments, checkpoints and their file pre-images, settled queued
 * prompts — into a
 * gzip-compressed payload in the database, then free exactly the hot
 * rows that payload captured. The conversation row itself stays hot
 * (title, device, project, settings, shares), so a cold chat still
 * lists and still matches title search; only its message bodies leave
 * the hot tables. Rich artifacts, their versions and share links,
 * cross-chat memories, usage events, scheduled tasks and their
 * history, notifications, and conversation shares are not touched at
 * all — artifacts and memories keep working, fully linked, while the
 * chat that produced them is cold.
 *
 * Opening a cold conversation thaws it transparently and losslessly:
 * the visibility/creator loaders in routes/conversations.ts thaw
 * before returning, and the shared run starter thaws too, so scheduled
 * fires and queued prompts work on a cold chat without anyone opening
 * it first. Thawing deliberately does not bump `updated_at` — merely
 * reading an old chat shouldn't reorder the sidebar — so a chat that
 * was only looked at goes cold again on the next retention pass, while
 * one that gets a new prompt carries a fresh `updated_at` from the run
 * and stays hot.
 *
 * Race safety (#53) rests on three pieces, because no one of them is
 * enough alone:
 *
 *   1. A synchronous in-process claim. Archival checks the run
 *      registry (active or reserved start) and takes the claim with no
 *      await in between, and the run starter waits out any claim
 *      before its own synchronous check-and-reserve. A run therefore
 *      can't start underneath an archival, and an archival can't start
 *      underneath a run — the gap the old prune had between its
 *      registry check and its transaction simply doesn't exist.
 *   2. A row lock plus recheck inside the transaction. The candidate
 *      list is only a hint; the transaction locks the conversation
 *      `FOR UPDATE` and re-reads `updated_at` against the cutoff, the
 *      cold marker, queued prompts, and running research. A chat
 *      resumed (or renamed, or reconfigured) after the snapshot has a
 *      fresh `updated_at` and is skipped, whatever the snapshot said.
 *   3. Deleting by captured id, never by conversation. Hot rows are
 *      freed with `id = ANY(captured ids)`, so a row inserted
 *      concurrently — a queued prompt, an attachment — was not in the
 *      payload and therefore is not deleted. It stays hot next to the
 *      cold archive, and thaw merges around it.
 *
 * Storage follows the existing blob convention (chat_attachments,
 * checkpoint pre-images): base64 TEXT in the database, no new
 * encryption, because messages and attachments are already stored that
 * way and compression changes nothing about who can read the database.
 * The compressed bytes are chunked, though: backup validation caps any
 * single string at 5,000,000 characters, and one conversation with a
 * few large attachments would otherwise produce a backup the hub
 * itself refuses to restore. Chunks of 768 KiB of compressed bytes
 * (~1M base64 characters) keep every row comfortably under that cap,
 * and because backup derives its table list from the live schema, cold
 * archives travel in backups and restore with no backup.ts changes.
 *
 * The payload is versioned JSON with explicit column lists per table.
 * A future schema that adds a column can still thaw an old payload —
 * inserts name only the columns the payload carries, and defaults fill
 * the rest — while a payload carrying a column this hub doesn't know
 * (a downgrade) refuses to thaw rather than silently dropping data.
 * Generated `search_vector` columns are excluded; Postgres recomputes
 * them on insert, which is also why message search finds a chat again
 * as soon as it's been opened.
 */
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip, gunzip } from 'node:zlib'
import type { Db } from './db.js'
import { nowIso, withTransaction } from './db.js'
import { revokeComputerUseGrantsForConversation } from './computer-use.js'
import { revokeBrowserBridgeForConversation } from './browser-bridge.js'
import { revokeCadMcpGrantsForConversation } from './cad-mcp.js'
import type { RunRegistry } from './runs.js'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

export const COLD_ARCHIVE_FORMAT_VERSION = 1
export const COLD_ARCHIVE_CODEC = 'gzip'
/**
 * Compressed bytes per chunk row. 768 KiB becomes ~1,048,576 base64
 * characters, well under backup.ts's 5,000,000-character string cap.
 */
export const COLD_ARCHIVE_CHUNK_BYTES = 768 * 1024

type ColdValue = string | number | null

interface ColdTable {
  name: string
  columns: readonly string[]
  /** Candidate rows for one conversation, in the order thaw reinserts them. */
  select: string
  /** False for small history metadata older payloads may carry but new
   * archival must leave hot (research/finished rows are discovered by
   * scanning hot tables, and vanishing history isn't retention). */
  archive?: boolean
}

/**
 * The heavy per-conversation tables, in thaw insert order (checkpoints
 * before their files). Message order matters beyond `created_at`: the
 * message list breaks ties by `ctid`, so capturing in list order and
 * reinserting sequentially in that same order reproduces the original
 * order for same-timestamp messages.
 *
 * Deliberately absent: conversations, conversation_shares,
 * rich_artifacts(+versions), user_memories, usage_events (quota
 * accounting must stay queryable), scheduled_tasks(+runs),
 * notifications. Those stay hot and linked.
 */
const COLD_TABLES: readonly ColdTable[] = [
  {
    name: 'messages',
    columns: [
      'id',
      'conversation_id',
      'role',
      'content',
      'tool_name',
      'attachments_json',
      'rewound',
      'hidden_from_context',
      'parent_message_id',
      'parts_json',
      'created_at',
    ],
    select: 'WHERE conversation_id = $1 ORDER BY created_at ASC, ctid ASC',
  },
  {
    name: 'chat_attachments',
    columns: [
      'id',
      'org_id',
      'conversation_id',
      'project_id',
      'filename',
      'mime_type',
      'size_bytes',
      'data_base64',
      'created_at',
    ],
    select: 'WHERE conversation_id = $1 ORDER BY created_at ASC, ctid ASC',
  },
  {
    name: 'checkpoints',
    columns: [
      'id',
      'org_id',
      'conversation_id',
      'device_id',
      'user_message_id',
      'cwd',
      'created_at',
      'finished_at',
      'rewound_at',
    ],
    select: 'WHERE conversation_id = $1 ORDER BY created_at ASC, ctid ASC',
  },
  {
    name: 'checkpoint_files',
    columns: [
      'id',
      'checkpoint_id',
      'position',
      'path',
      'kind',
      'existed_before',
      'preimage_base64',
      'captured',
      'capture',
      'reason',
      'size_bytes',
    ],
    select:
      'WHERE checkpoint_id IN (SELECT id FROM checkpoints WHERE conversation_id = $1) ORDER BY checkpoint_id ASC, position ASC, ctid ASC',
  },
  {
    name: 'queued_prompts',
    columns: [
      'id',
      'org_id',
      'conversation_id',
      'user_id',
      'device_id',
      'text',
      'attachment_ids_json',
      'status',
      'error',
      'created_at',
      'expires_at',
      'resolved_at',
      'sort_order',
    ],
    select:
      'WHERE conversation_id = $1 ORDER BY COALESCE(sort_order, 2147483647) ASC, created_at ASC, ctid ASC',
  },
  {
    name: 'finished_runs',
    archive: false,
    columns: [
      'id',
      'org_id',
      'conversation_id',
      'device_id',
      'user_id',
      'model',
      'harness',
      'started_at',
      'finished_at',
      'outcome',
      'scheduled_task_name',
      'error',
      'assistant_message_id',
    ],
    select: 'WHERE conversation_id = $1 ORDER BY started_at ASC, ctid ASC',
  },
  {
    name: 'research_runs',
    archive: false,
    columns: [
      'id',
      'org_id',
      'user_id',
      'device_id',
      'conversation_id',
      'project_id',
      'topic',
      'depth',
      'sources_json',
      'status',
      'report_artifact_id',
      'error',
      'created_at',
      'finished_at',
      'run_id',
      // #63: a terminal row's owner, last heartbeat and cross-process
      // cancel request are its history, and "restores exactly" has to
      // include them. Older payloads simply lack these columns, which
      // thaw already accepts.
      'owner_process_id',
      'heartbeat_at',
      'cancel_requested_at',
    ],
    select: 'WHERE conversation_id = $1 ORDER BY created_at ASC, ctid ASC',
  },
]

interface ColdPayload {
  formatVersion: number
  conversationId: string
  orgId: string
  archivedAt: string
  tables: Record<string, { columns: string[]; rows: ColdValue[][] }>
}

/* ------------------------------------------------------------------------- */
/* In-process archival claims (#53)                                           */
/* ------------------------------------------------------------------------- */

/**
 * One claim per conversation currently being archived. Module-level
 * rather than on the run registry because the conversation loaders,
 * which must wait a claim out before they can honestly say whether a
 * chat is cold, don't hold a registry reference. The hub is a single
 * process (the run registry already assumes as much), and conversation
 * ids are UUIDs, so a process-wide map can't confuse two hubs' chats
 * in practice — and in tests, sequential apps never share an id.
 */
const coldClaims = new Map<string, { promise: Promise<void>; resolve: () => void }>()
const workHolds = new Map<string, number>()
export function hasConversationWorkHold(id: string): boolean { return (workHolds.get(id) ?? 0) > 0 }

/** Hold a conversation against archival for the whole span of work that
 * reads it, leaves for a device/network, then writes results back.
 * Without this a rewind could spend minutes on a device, update zero
 * hot rows after archival, and report success; a fork could copy
 * nothing. Hold is taken synchronously once no archival claim exists,
 * thaw happens inside it, archival skips held chats. */
export async function acquireConversationWorkHold(
  db: Db, orgId: string, conversationId: string,
): Promise<() => void> {
  for (;;) {
    await waitForColdArchive(conversationId)
    if (!isColdArchiving(conversationId)) break
  }
  workHolds.set(conversationId, (workHolds.get(conversationId) ?? 0) + 1)
  let done=false
  const release=()=>{ if(done)return; done=true; const n=(workHolds.get(conversationId)??1)-1; if(n<=0)workHolds.delete(conversationId); else workHolds.set(conversationId,n) }
  try { await thawConversation(db, orgId, conversationId) } catch(e){ release(); throw e }
  return release
}
export async function withConversationWorkHold<T>(
  db: Db, orgId: string, conversationId: string, fn: () => Promise<T>,
): Promise<T> {
  const release = await acquireConversationWorkHold(db, orgId, conversationId)
  try { return await fn() } finally { release() }
}

export function isColdArchiving(conversationId: string): boolean {
  return coldClaims.has(conversationId)
}

/**
 * Wait until no archival holds `conversationId`. Callers that go on to
 * make a synchronous decision (the run starter's check-and-reserve)
 * must re-check {@link isColdArchiving} in the same synchronous span:
 * a claim taken after this resolves but before the caller's
 * continuation runs is exactly the window #53 was about.
 */
export async function waitForColdArchive(conversationId: string): Promise<void> {
  let claim = coldClaims.get(conversationId)
  while (claim) {
    await claim.promise
    claim = coldClaims.get(conversationId)
  }
}

/**
 * Take the archival claim if — and only if — no run is active or
 * reserved and no other archival holds it. Synchronous on purpose:
 * the registry check and the claim must not have an await between
 * them. Returns the release function, or null when the conversation
 * is busy and this pass should skip it.
 */
function claimColdArchive(
  conversationId: string,
  runs: RunRegistry | undefined,
): (() => void) | null {
  if (coldClaims.has(conversationId) || hasConversationWorkHold(conversationId)) return null
  if (runs?.get(conversationId) || runs?.isStartReserved(conversationId)) return null
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  coldClaims.set(conversationId, { promise, resolve })
  let released = false
  return () => {
    if (released) return
    released = true
    coldClaims.delete(conversationId)
    resolve()
  }
}

/* ------------------------------------------------------------------------- */
/* Archival                                                                   */
/* ------------------------------------------------------------------------- */

export interface ColdArchiveResult {
  conversationId: string
  messageCount: number
  uncompressedBytes: number
  compressedBytes: number
}

function toColdValue(value: unknown): ColdValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  if (value instanceof Date) return value.toISOString()
  throw new Error(`cold archival hit a value it cannot store losslessly (${typeof value})`)
}

/**
 * Archive one conversation if it is still eligible at transaction time.
 * Returns the result, or null when the conversation was skipped — busy
 * with a run, resumed past the cutoff, already cold, holding a queued
 * prompt, or carrying a running research row. Queued prompts and
 * running research keep a chat hot because their machinery discovers
 * work by scanning hot rows; a bound scheduled task doesn't need that
 * protection, since its next fire goes through the run starter, which
 * thaws.
 *
 * Everything happens in one transaction, and the payload is
 * decompressed and verified against what was captured before any hot
 * row is freed. A failure anywhere rolls back to the chat exactly as
 * it was.
 */
export async function coldArchiveConversation(
  db: Db,
  orgId: string,
  conversationId: string,
  options: { cutoff: string; retentionDays: number; runs?: RunRegistry },
): Promise<ColdArchiveResult | null> {
  const release = claimColdArchive(conversationId, options.runs)
  if (!release) return null
  try {
    const result = await withTransaction(db, async (tx) => {
      const row = await tx.get<{ id: string; updated_at: string; cold_archived_at: string | null }>(
        `SELECT id, updated_at, cold_archived_at
           FROM conversations
          WHERE id = $1 AND org_id = $2
          FOR UPDATE`,
        [conversationId, orgId],
      )
      // The recheck #53 asked for: the snapshot that nominated this
      // chat may be stale by the time we hold the lock.
      if (!row || row.cold_archived_at !== null || row.updated_at >= options.cutoff) return null
      const busy = await tx.get<{ x: number }>(
        `SELECT 1 AS x WHERE EXISTS (
                  SELECT 1 FROM queued_prompts
                   WHERE conversation_id = $1 AND status IN ('queued', 'paused'))
              OR EXISTS (
                  SELECT 1 FROM research_runs
                   WHERE conversation_id = $1 AND status = 'running')`,
        [conversationId],
      )
      if (busy) return null
      // The claim already excludes a run starting now, but consult the
      // registry once more under the lock: a run that registered
      // between the caller's snapshot and our claim would have made
      // the claim fail, so this is a belt to that braces, and it keeps
      // the invariant readable in one place.
      if (options.runs?.get(conversationId) || options.runs?.isStartReserved(conversationId)) {
        return null
      }

      const archivedAt = nowIso()
      const payload: ColdPayload = {
        formatVersion: COLD_ARCHIVE_FORMAT_VERSION,
        conversationId,
        orgId,
        archivedAt,
        tables: {},
      }
      for (const table of COLD_TABLES.filter((t) => t.archive !== false)) {
        const rows = await tx.all<Record<string, unknown>>(
          `SELECT ${table.columns.join(', ')} FROM ${table.name} ${table.select}`,
          [conversationId],
        )
        payload.tables[table.name] = {
          columns: [...table.columns],
          rows: rows.map((r) => table.columns.map((c) => toColdValue(r[c]))),
        }
      }

      const raw = Buffer.from(JSON.stringify(payload), 'utf8')
      const compressed = await gzipAsync(raw, { level: 9 })
      // Prove the bytes we're about to trust actually round-trip,
      // before a single hot row goes away.
      const roundTripped = await gunzipAsync(compressed)
      if (!roundTripped.equals(raw)) {
        throw new Error(`cold archive for conversation ${conversationId} did not round-trip`)
      }
      const sha256 = createHash('sha256').update(compressed).digest('hex')

      await tx.run(
        `INSERT INTO conversation_cold_archives
           (conversation_id, org_id, format_version, codec, payload_sha256,
            uncompressed_bytes, compressed_bytes, message_count, retention_days, archived_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          conversationId,
          orgId,
          COLD_ARCHIVE_FORMAT_VERSION,
          COLD_ARCHIVE_CODEC,
          sha256,
          raw.length,
          compressed.length,
          payload.tables.messages?.rows.length ?? 0,
          options.retentionDays,
          archivedAt,
        ],
      )
      for (
        let position = 0, offset = 0;
        offset < compressed.length;
        position += 1, offset += COLD_ARCHIVE_CHUNK_BYTES
      ) {
        await tx.run(
          `INSERT INTO conversation_cold_archive_chunks (conversation_id, position, data_base64)
           VALUES ($1, $2, $3)`,
          [
            conversationId,
            position,
            compressed.subarray(offset, offset + COLD_ARCHIVE_CHUNK_BYTES).toString('base64'),
          ],
        )
      }

      // Free exactly the captured rows, files before their checkpoints.
      // Anything inserted concurrently isn't in these id lists and
      // survives hot.
      for (const table of [...COLD_TABLES].reverse()) {
        const captured = payload.tables[table.name]
        if (!captured || captured.rows.length === 0) continue
        const idIndex = captured.columns.indexOf('id')
        const ids = captured.rows.map((r) => r[idIndex])
        await tx.run(`DELETE FROM ${table.name} WHERE id = ANY($1)`, [ids])
      }
      await tx.run('UPDATE conversations SET cold_archived_at = $1 WHERE id = $2 AND org_id = $3', [
        archivedAt,
        conversationId,
        orgId,
      ])
      return {
        conversationId,
        messageCount: payload.tables.messages?.rows.length ?? 0,
        uncompressedBytes: raw.length,
        compressedBytes: compressed.length,
      }
    })
    if (result) {
      revokeComputerUseGrantsForConversation(orgId, conversationId, 'revoked')
      revokeBrowserBridgeForConversation(orgId, conversationId)
      revokeCadMcpGrantsForConversation(orgId, conversationId)
    }
    return result
  } finally {
    release()
  }
}

/* ------------------------------------------------------------------------- */
/* Thaw                                                                       */
/* ------------------------------------------------------------------------- */

function parseColdPayload(
  raw: Buffer,
  orgId: string,
  conversationId: string,
): ColdPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error(`cold archive for conversation ${conversationId} is not readable JSON`)
  }
  const payload = parsed as Partial<ColdPayload>
  if (
    !payload ||
    typeof payload !== 'object' ||
    payload.formatVersion !== COLD_ARCHIVE_FORMAT_VERSION ||
    payload.conversationId !== conversationId ||
    payload.orgId !== orgId ||
    !payload.tables ||
    typeof payload.tables !== 'object'
  ) {
    throw new Error(
      `cold archive for conversation ${conversationId} has an unsupported or mismatched payload`,
    )
  }
  for (const [name, table] of Object.entries(payload.tables)) {
    const known = COLD_TABLES.find((t) => t.name === name)
    if (!known) {
      throw new Error(`cold archive for conversation ${conversationId} carries unknown table "${name}"`)
    }
    if (!Array.isArray(table?.columns) || !Array.isArray(table?.rows)) {
      throw new Error(`cold archive for conversation ${conversationId} has a malformed "${name}" table`)
    }
    for (const column of table.columns) {
      if (!known.columns.includes(column)) {
        // A payload written by a newer hub. Refusing beats thawing
        // most of a chat and silently losing the rest.
        throw new Error(
          `cold archive for conversation ${conversationId} carries column "${name}.${column}", which this hub does not know; upgrade the hub to open it`,
        )
      }
    }
    const conversationIndex = table.columns.indexOf('conversation_id')
    const orgIndex = table.columns.indexOf('org_id')
    for (const row of table.rows) {
      if (
        !Array.isArray(row) ||
        row.length !== table.columns.length ||
        row.some((v) => v !== null && typeof v !== 'string' && typeof v !== 'number')
      ) {
        throw new Error(`cold archive for conversation ${conversationId} has a malformed "${name}" row`)
      }
      if (conversationIndex >= 0 && row[conversationIndex] !== conversationId) {
        throw new Error(`cold archive for conversation ${conversationId} carries a foreign "${name}" row`)
      }
      if (orgIndex >= 0 && row[orgIndex] !== orgId) {
        throw new Error(`cold archive for conversation ${conversationId} carries a foreign-org "${name}" row`)
      }
    }
  }
  // Checkpoint files name their checkpoint, not the conversation, so
  // check them against the checkpoints the payload itself carries.
  const checkpoints = payload.tables.checkpoints
  const files = payload.tables.checkpoint_files
  if (files && files.rows.length > 0) {
    const checkpointIdIndex = checkpoints?.columns.indexOf('id') ?? -1
    const knownCheckpoints = new Set(
      (checkpoints?.rows ?? []).map((r) => r[checkpointIdIndex]),
    )
    const fileCheckpointIndex = files.columns.indexOf('checkpoint_id')
    for (const row of files.rows) {
      if (!knownCheckpoints.has(row[fileCheckpointIndex])) {
        throw new Error(
          `cold archive for conversation ${conversationId} carries a checkpoint file for an unknown checkpoint`,
        )
      }
    }
  }
  return payload as ColdPayload
}

/**
 * Bring a cold conversation back, losslessly, in one transaction.
 * Returns true when it thawed something, false when the chat was
 * already hot (or doesn't exist in this org) — so concurrent opens
 * serialize on the row lock and all but the first are cheap no-ops.
 *
 * Inserts use `ON CONFLICT DO NOTHING`: rows that stayed or arrived
 * hot while the chat was cold (a queued prompt, an attachment) are
 * kept as they are, and the archived rows merge in around them. The
 * archive row and its chunks go away in the same transaction, and
 * `updated_at` is deliberately left alone (see the module header).
 *
 * A corrupt or mismatched archive throws and rolls back, leaving the
 * chat cold and its archive intact for an operator to look at, rather
 * than presenting an empty chat as if that were the truth.
 */
export async function thawConversation(
  db: Db,
  orgId: string,
  conversationId: string,
): Promise<boolean> {
  // A hot chat shouldn't pay for a transaction — every run start
  // passes through here — and shouldn't need one, either: callers
  // hand us wrapped database handles that withTransaction can't
  // recognize. The loop re-waits if an archival claims the chat
  // between the wait and the read, so "hot" never means "hot a moment
  // before the archive committed".
  for (;;) {
    await waitForColdArchive(conversationId)
    const probe = await db.get<{ cold_archived_at: string | null }>(
      'SELECT cold_archived_at FROM conversations WHERE id = $1 AND org_id = $2',
      [conversationId, orgId],
    )
    if (isColdArchiving(conversationId)) continue
    if (!probe || probe.cold_archived_at === null) return false
    break
  }
  return withTransaction(db, async (tx) => {
    const row = await tx.get<{ cold_archived_at: string | null }>(
      'SELECT cold_archived_at FROM conversations WHERE id = $1 AND org_id = $2 FOR UPDATE',
      [conversationId, orgId],
    )
    if (!row || row.cold_archived_at === null) return false
    const archive = await tx.get<{
      format_version: number
      codec: string
      payload_sha256: string
      uncompressed_bytes: string | number
      compressed_bytes: string | number
    }>(
      `SELECT format_version, codec, payload_sha256, uncompressed_bytes, compressed_bytes
         FROM conversation_cold_archives
        WHERE conversation_id = $1 AND org_id = $2`,
      [conversationId, orgId],
    )
    if (!archive) {
      throw new Error(
        `conversation ${conversationId} is marked cold but its archive is missing; refusing to present it as empty`,
      )
    }
    if (archive.format_version !== COLD_ARCHIVE_FORMAT_VERSION || archive.codec !== COLD_ARCHIVE_CODEC) {
      throw new Error(
        `cold archive for conversation ${conversationId} uses format ${archive.format_version}/${archive.codec}, which this hub cannot read`,
      )
    }
    const chunks = await tx.all<{ position: number; data_base64: string }>(
      `SELECT position, data_base64 FROM conversation_cold_archive_chunks
        WHERE conversation_id = $1 ORDER BY position ASC`,
      [conversationId],
    )
    if (chunks.length === 0 || chunks.some((c, i) => c.position !== i)) {
      throw new Error(`cold archive for conversation ${conversationId} is missing chunks`)
    }
    const compressed = Buffer.concat(chunks.map((c) => Buffer.from(c.data_base64, 'base64')))
    if (
      compressed.length !== Number(archive.compressed_bytes) ||
      createHash('sha256').update(compressed).digest('hex') !== archive.payload_sha256
    ) {
      throw new Error(`cold archive for conversation ${conversationId} failed its integrity check`)
    }
    const raw = await gunzipAsync(compressed, { maxOutputLength: Number(archive.uncompressed_bytes) })
    if (raw.length !== Number(archive.uncompressed_bytes)) {
      throw new Error(`cold archive for conversation ${conversationId} decompressed to the wrong size`)
    }
    const payload = parseColdPayload(raw, orgId, conversationId)

    for (const table of COLD_TABLES) {
      const captured = payload.tables[table.name]
      if (!captured || captured.rows.length === 0) continue
      const placeholders = captured.columns.map((_, i) => `$${i + 1}`).join(', ')
      for (const values of captured.rows) {
        await tx.run(
          `INSERT INTO ${table.name} (${captured.columns.join(', ')})
           VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          values,
        )
      }
    }
    // Chunks cascade from the archive row.
    await tx.run('DELETE FROM conversation_cold_archives WHERE conversation_id = $1', [
      conversationId,
    ])
    await tx.run(
      'UPDATE conversations SET cold_archived_at = NULL WHERE id = $1 AND org_id = $2',
      [conversationId, orgId],
    )
    return true
  })
}
