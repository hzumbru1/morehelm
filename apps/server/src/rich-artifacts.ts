/**
 * Stored rich artifacts (see docs/artifacts.md, "Stored rich
 * artifacts"): the persistence and validation core behind
 * routes/artifacts.ts, plus run materialization — the hook that turns
 * the rich fences (```document / ```sheet / ```slides) in a finished
 * assistant message into stored, versioned artifacts.
 *
 * Tenancy follows conversations and projects: artifacts are org-scoped
 * and any org member may view and edit them. Version rows are
 * append-only; an edit is a new version, never a rewrite.
 */
import { createHash } from 'node:crypto'
import {
  MAX_RICH_ARTIFACT_CONTENT_LENGTH,
  MAX_RICH_ARTIFACT_TITLE_LENGTH,
  artifactTitle,
  collectModel3dBlobIds,
  extractArtifacts,
  isRichArtifactKind,
  parseModel3dManifest,
  validateSheetContent,
  type RichArtifact,
  type RichArtifactKind,
  type RichArtifactSummary,
  type RichArtifactVersionMeta,
} from '@overseeker/shared'
import type { Db } from './db.js'
import { newId, nowIso, withTransactionOrJoin } from './db.js'
import { BadRequestError, ConflictError } from './tenancy.js'

export interface RichArtifactRow {
  id: string
  org_id: string
  conversation_id: string | null
  project_id: string | null
  source_message_id: string | null
  kind: RichArtifactKind
  title: string
  origin: 'run' | 'user'
  created_by: string | null
  current_version: number
  org_editable: number
  org_share_token: string | null
  org_shared_at: string | null
  org_share_expires_at: string | null
  created_at: string
  updated_at: string
  conversation_title?: string | null
  project_name?: string | null
}

export const RICH_ARTIFACT_SELECT = `
  a.id, a.org_id, a.conversation_id, a.project_id, a.source_message_id,
  a.kind, a.title, a.origin, a.created_by, a.current_version, a.org_editable,
  a.org_share_token, a.org_shared_at, a.org_share_expires_at,
  a.created_at, a.updated_at,
  c.title AS conversation_title, p.name AS project_name`

export const RICH_ARTIFACT_FROM = `
  FROM rich_artifacts a
  LEFT JOIN conversations c ON c.id = a.conversation_id AND c.org_id = a.org_id
  LEFT JOIN projects p ON p.id = a.project_id AND p.org_id = a.org_id`

export interface RichArtifactSerializeOptions {
  /** Only include `orgShareToken` when this user is the artifact's creator (#14). */
  viewerUserId?: string | null
  /** Omit `conversationId`, `conversationTitle`, and `sourceMessageId` when the viewer cannot see the source conversation (NEW-13). */
  redactConversation?: boolean
}

export function rowToRichArtifactSummary(
  row: RichArtifactRow,
  options: RichArtifactSerializeOptions = {},
): RichArtifactSummary {
  const summary: RichArtifactSummary = {
    id: row.id,
    orgId: row.org_id,
    kind: row.kind,
    title: row.title,
    origin: row.origin,
    currentVersion: row.current_version,
    orgEditable: row.org_editable === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (!options.redactConversation) {
    if (row.conversation_id) summary.conversationId = row.conversation_id
    if (row.conversation_title) summary.conversationTitle = row.conversation_title
    if (row.source_message_id) summary.sourceMessageId = row.source_message_id
  }
  if (row.project_id) summary.projectId = row.project_id
  if (row.project_name) summary.projectName = row.project_name
  if (row.created_by) summary.createdBy = row.created_by
  const isCreator = Boolean(options.viewerUserId && row.created_by === options.viewerUserId)
  // A NULL expiry is inactive, not permanent (#59). The v42 repair
  // bounds every legacy link, so a NULL here means a row that arrived
  // some other way; failing closed keeps it from serving forever.
  const shareActive =
    Boolean(row.org_share_token) &&
    Boolean(row.org_share_expires_at) &&
    row.org_share_expires_at! > nowIso()
  if (shareActive) {
    if (isCreator && row.org_share_token) summary.orgShareToken = row.org_share_token
    if (row.org_shared_at) summary.orgSharedAt = row.org_shared_at
    if (row.org_share_expires_at) summary.orgShareExpiresAt = row.org_share_expires_at
  }
  return summary
}

export interface RichArtifactVersionMetaRow {
  version: number
  created_by: string | null
  created_at: string
}

export interface RichArtifactVersionRow extends RichArtifactVersionMetaRow {
  content: string
}

export function rowToVersionMeta(row: RichArtifactVersionMetaRow): RichArtifactVersionMeta {
  const meta: RichArtifactVersionMeta = { version: row.version, createdAt: row.created_at }
  if (row.created_by) meta.createdBy = row.created_by
  return meta
}

/** Fetch one artifact row org-scoped, or undefined (foreign = missing). */
export async function getRichArtifactRow(
  db: Db,
  orgId: string,
  artifactId: string,
): Promise<RichArtifactRow | undefined> {
  return db.get<RichArtifactRow>(
    `SELECT ${RICH_ARTIFACT_SELECT} ${RICH_ARTIFACT_FROM} WHERE a.id = $1 AND a.org_id = $2`,
    [artifactId, orgId],
  )
}

/** Fetch one active, non-expired org-published artifact row by share token, scoped strictly to `orgId`. */
export async function getRichArtifactRowByShareToken(
  db: Db,
  orgId: string,
  token: string,
): Promise<RichArtifactRow | undefined> {
  return db.get<RichArtifactRow>(
    `SELECT ${RICH_ARTIFACT_SELECT} ${RICH_ARTIFACT_FROM}
      WHERE a.org_share_token = $1
        AND a.org_id = $2
        AND a.org_share_expires_at IS NOT NULL AND a.org_share_expires_at > $3`,
    [token, orgId, nowIso()],
  )
}

/** Fetch one org-published artifact by its share token, scoped strictly to `orgId`. */
export async function getRichArtifactByShareToken(
  db: Db,
  orgId: string,
  token: string,
  options: RichArtifactSerializeOptions = {},
): Promise<RichArtifact | undefined> {
  const row = await getRichArtifactRowByShareToken(db, orgId, token)
  if (!row) return undefined
  return getRichArtifactDetail(db, orgId, row.id, options)
}

/** The full detail shape: summary + current content + version metadata. */
export async function getRichArtifactDetail(
  db: Db,
  orgId: string,
  artifactId: string,
  options: RichArtifactSerializeOptions = {},
): Promise<RichArtifact | undefined> {
  const row = await getRichArtifactRow(db, orgId, artifactId)
  if (!row) return undefined
  // Version METADATA for the history list, plus the content of the
  // current version only. This once selected every version's content
  // on each read, so the detail cost grew with the (unbounded) version
  // count; older versions are fetched on demand through the version
  // route instead (review round 3, Q-A8).
  const versions = await db.all<RichArtifactVersionMetaRow>(
    `SELECT version, created_by, created_at FROM rich_artifact_versions
     WHERE artifact_id = $1 ORDER BY version ASC`,
    [row.id],
  )
  let current = await db.get<{ content: string }>(
    `SELECT content FROM rich_artifact_versions WHERE artifact_id = $1 AND version = $2`,
    [row.id, row.current_version],
  )
  if (!current && versions.length > 0) {
    // Defensive fallback for a row whose current_version points past
    // its stored versions (only reachable on pre-transaction data):
    // serve the newest stored version rather than nothing.
    current = await db.get<{ content: string }>(
      `SELECT content FROM rich_artifact_versions WHERE artifact_id = $1 AND version = $2`,
      [row.id, versions[versions.length - 1]!.version],
    )
  }
  return {
    ...rowToRichArtifactSummary(row, options),
    content: current?.content ?? '',
    versions: versions.map(rowToVersionMeta),
  }
}

/**
 * Validate artifact content for a kind, returning it unchanged.
 * Throws BadRequestError with a user-facing message. Sheet content
 * must be parseable CSV within the shape caps; document/slides
 * content must be non-empty text. Every kind is length-capped.
 */
export function validateRichArtifactContent(kind: RichArtifactKind, content: unknown): string {
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new BadRequestError('content is required')
  }
  if (content.length > MAX_RICH_ARTIFACT_CONTENT_LENGTH) {
    throw new BadRequestError(
      `content exceeds the ${MAX_RICH_ARTIFACT_CONTENT_LENGTH} character limit`,
    )
  }
  if (kind === 'sheet') {
    try {
      validateSheetContent(content)
    } catch (err) {
      throw new BadRequestError(err instanceof Error ? err.message : 'Invalid sheet content')
    }
  }
  if (kind === 'model3d') {
    if (!parseModel3dManifest(content)) {
      throw new BadRequestError('Invalid model3d manifest JSON')
    }
  }
  return content
}

/** Maximum byte size for a single stored binary artifact blob (25 MiB). */
export const MAX_ARTIFACT_BLOB_BYTES = 25 * 1024 * 1024

export interface ArtifactBlobRecord {
  id: string
  orgId: string
  sha256: string
  mimeType: string
  filename: string
  byteLength: number
  data: Buffer
  createdBy: string | null
  createdAt: string
}

export interface StoreArtifactBlobInput {
  orgId: string
  mimeType: string
  filename: string
  data: Buffer | Uint8Array
  createdBy?: string | null
}

interface ArtifactBlobRow {
  id: string
  org_id: string
  sha256: string
  mime_type: string
  filename: string
  byte_length: number
  data: unknown
  created_by: string | null
  created_at: string
}

function toBlobBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  if (typeof raw === 'string' && raw.startsWith('\\x')) {
    return Buffer.from(raw.slice(2), 'hex')
  }
  throw new Error('Unexpected binary blob representation from database')
}

function hasDisallowedControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

/**
 * Store one immutable org-scoped binary artifact blob (`.glb`, `.step`, `.stl`,
 * `.3mf`, preview `.png`). Enforces the 25 MiB single-blob cap and records a
 * SHA-256 digest of the stored payload.
 */
export async function storeArtifactBlob(
  db: Db,
  input: StoreArtifactBlobInput,
): Promise<ArtifactBlobRecord> {
  if (typeof input.orgId !== 'string' || !input.orgId.trim()) {
    throw new BadRequestError('orgId is required')
  }
  const mimeType = typeof input.mimeType === 'string' ? input.mimeType.trim() : ''
  if (!mimeType || mimeType.length > 200 || hasDisallowedControlChars(mimeType)) {
    throw new BadRequestError('mimeType is required')
  }
  const filename = typeof input.filename === 'string' ? input.filename.trim() : ''
  if (!filename || filename.length > 255 || hasDisallowedControlChars(filename)) {
    throw new BadRequestError('filename is required')
  }
  const buf = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data)
  if (buf.byteLength === 0) {
    throw new BadRequestError('blob data must not be empty')
  }
  if (buf.byteLength > MAX_ARTIFACT_BLOB_BYTES) {
    throw new BadRequestError(`blob exceeds the ${MAX_ARTIFACT_BLOB_BYTES} byte limit`)
  }
  const id = newId()
  const sha256 = createHash('sha256').update(buf).digest('hex')
  const createdAt = nowIso()
  const createdBy = input.createdBy ?? null
  await db.run(
    `INSERT INTO artifact_blobs
       (id, org_id, sha256, mime_type, filename, byte_length, data, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, input.orgId, sha256, mimeType, filename, buf.byteLength, buf, createdBy, createdAt],
  )
  return {
    id,
    orgId: input.orgId,
    sha256,
    mimeType,
    filename,
    byteLength: buf.byteLength,
    data: Buffer.from(buf),
    createdBy,
    createdAt,
  }
}

/** Fetch one org-scoped binary artifact blob, or undefined when missing or foreign-org. */
export async function getArtifactBlob(
  db: Db,
  orgId: string,
  blobId: string,
): Promise<ArtifactBlobRecord | undefined> {
  const row = await db.get<ArtifactBlobRow>(
    `SELECT id, org_id, sha256, mime_type, filename, byte_length, data, created_by, created_at
       FROM artifact_blobs
      WHERE id = $1 AND org_id = $2`,
    [blobId, orgId],
  )
  if (!row) return undefined
  return {
    id: row.id,
    orgId: row.org_id,
    sha256: row.sha256,
    mimeType: row.mime_type,
    filename: row.filename,
    byteLength: row.byte_length,
    data: toBlobBuffer(row.data),
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

/**
 * Verify that every `artifact_blobs` ID referenced by a `model3d` manifest is
 * either already referenced by an existing version of `artifactId` (allowing
 * co-editing of `org_editable` artifacts without re-uploading blobs) or was
 * uploaded by `userId` within `orgId`. Prevents same-org cross-user blob IDOR
 * across REST creation/versioning, collab checkpoints, and `@ai` comment apply.
 */
export async function assertModel3dBlobReferencesAllowed(
  db: Db,
  orgId: string,
  userId: string,
  artifactId: string | null,
  content: string,
): Promise<void> {
  const manifest = parseModel3dManifest(content)
  if (!manifest) throw new BadRequestError('Invalid model3d manifest JSON')
  const requestedBlobIds = [...collectModel3dBlobIds(manifest)]
  if (requestedBlobIds.length === 0) return

  let newBlobIds = requestedBlobIds
  if (artifactId) {
    const priorVersions = await db.all<{ content: string }>(
      'SELECT content FROM rich_artifact_versions WHERE artifact_id = $1',
      [artifactId],
    )
    const existingBlobIds = new Set<string>()
    for (const prior of priorVersions) {
      const parsedPrior = parseModel3dManifest(prior.content)
      if (parsedPrior) {
        for (const id of collectModel3dBlobIds(parsedPrior)) existingBlobIds.add(id)
      }
    }
    newBlobIds = requestedBlobIds.filter((id) => !existingBlobIds.has(id))
  }
  if (newBlobIds.length === 0) return

  const owned = await db.all<{ id: string }>(
    `SELECT id
       FROM artifact_blobs
      WHERE org_id = $1 AND created_by = $2 AND id = ANY($3::text[])`,
    [orgId, userId, newBlobIds],
  )
  if (owned.length !== newBlobIds.length) {
    throw new BadRequestError('One or more referenced 3D model blobs are unavailable')
  }
}

/** Validate an explicit title, or derive one from the content. */
export function resolveRichArtifactTitle(
  kind: RichArtifactKind,
  content: string,
  title: unknown,
): string {
  if (title === undefined || title === null || (typeof title === 'string' && !title.trim())) {
    return artifactTitle(kind, kind, content, 0)
  }
  if (typeof title !== 'string') throw new BadRequestError('title must be a string')
  const trimmed = title.trim()
  if (trimmed.length > MAX_RICH_ARTIFACT_TITLE_LENGTH) {
    throw new BadRequestError(`title exceeds the ${MAX_RICH_ARTIFACT_TITLE_LENGTH} character limit`)
  }
  return trimmed
}

export interface CreateRichArtifactInput {
  orgId: string
  kind: RichArtifactKind
  title: string
  content: string
  origin: 'run' | 'user'
  createdBy: string | null
  conversationId?: string | null
  projectId?: string | null
  sourceMessageId?: string | null
  sourceRef?: string | null
}

/**
 * Insert an artifact and its version 1. With `sourceRef` set the
 * insert is idempotent (a re-materialization of the same message is a
 * no-op) and returns null when the row already exists.
 */
export async function createRichArtifact(
  db: Db,
  input: CreateRichArtifactInput,
): Promise<RichArtifact | null> {
  const id = newId()
  const now = nowIso()
  // One transaction: the artifact row and its version 1 commit
  // together or not at all. As two separate statements, a failure in
  // between left a permanently content-less artifact whose claimed
  // source_ref made re-materialization a no-op (review round 3, Q-A2).
  return withTransactionOrJoin(db, async (tx) => {
    const inserted = await tx.run(
      `INSERT INTO rich_artifacts
         (id, org_id, conversation_id, project_id, source_message_id, source_ref,
          kind, title, origin, created_by, current_version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, $11)
       ON CONFLICT DO NOTHING`,
      [
        id,
        input.orgId,
        input.conversationId ?? null,
        input.projectId ?? null,
        input.sourceMessageId ?? null,
        input.sourceRef ?? null,
        input.kind,
        input.title,
        input.origin,
        input.createdBy,
        now,
      ],
    )
    if (inserted === 0) return null
    await tx.run(
      `INSERT INTO rich_artifact_versions (id, artifact_id, version, content, created_by, created_at)
       VALUES ($1, $2, 1, $3, $4, $5)`,
      [newId(), id, input.content, input.createdBy, now],
    )
    return (await getRichArtifactDetail(tx, input.orgId, id, { viewerUserId: input.createdBy })) ?? null
  })
}

/** Append a new version (validated by the caller) and make it current. */
export async function appendRichArtifactVersion(
  db: Db,
  orgId: string,
  artifactId: string,
  content: string,
  createdBy: string | null,
  expectedBaseVersion?: number,
): Promise<RichArtifact | undefined> {
  // One transaction with the artifact row locked: the next version is
  // computed from the locked current_version, so concurrent appends
  // serialize into sequential versions. The read-modify-write this
  // replaces raced itself — concurrent editors collided on the
  // (artifact_id, version) unique constraint, most appends 500'd, and
  // their edits were lost (review round 3, Q-A1). The same lock also
  // serializes an append against the delete route, which takes it too,
  // so a racing append can never orphan version rows (Q-A3).
  return withTransactionOrJoin(db, async (tx) => {
    const locked = await tx.get<{ current_version: number }>(
      'SELECT current_version FROM rich_artifacts WHERE id = $1 AND org_id = $2 FOR UPDATE',
      [artifactId, orgId],
    )
    if (!locked) return undefined
    // Optimistic concurrency for editor saves: a caller that based
    // its edit on a specific version (the library editor always does)
    // must not silently displace a newer current version it never
    // saw. The check runs under the same row lock that serializes
    // appends, so the compared version cannot move mid-check.
    // Callers that make no base claim (plain appends) pass no
    // expectation and keep the append-only behaviour.
    if (expectedBaseVersion !== undefined && locked.current_version !== expectedBaseVersion) {
      throw new ConflictError(
        `this save was based on version ${expectedBaseVersion}, but the current version is ${locked.current_version}; reload the artifact and re-apply your edit — nothing was overwritten`,
      )
    }
    const next = locked.current_version + 1
    const now = nowIso()
    await tx.run(
      `INSERT INTO rich_artifact_versions (id, artifact_id, version, content, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [newId(), artifactId, next, content, createdBy, now],
    )
    await tx.run(
      `UPDATE rich_artifacts SET current_version = $1, updated_at = $2 WHERE id = $3 AND org_id = $4`,
      [next, now, artifactId, orgId],
    )
    return getRichArtifactDetail(tx, orgId, artifactId, { viewerUserId: createdBy })
  })
}

/**
 * Materialize the rich artifacts in one finished assistant message.
 * Called from insertMessage for every assistant message; a no-op for
 * messages without rich fences. Idempotent per message: the
 * extractor's stable id (`<messageId>#artifact-<n>`) is stored as
 * source_ref under a unique index, so a repeat call inserts nothing.
 * Returns the artifacts created by this call.
 */
export async function materializeRichArtifacts(
  db: Db,
  input: { conversationId: string; messageId: string; content: string },
): Promise<RichArtifact[]> {
  const found = extractArtifacts(input.messageId, input.content).filter(
    (artifact) => isRichArtifactKind(artifact.kind) && artifact.kind !== 'model3d',
  )
  if (found.length === 0) return []
  const conversation = await db.get<{ org_id: string; project_id: string | null; user_id: string }>(
    'SELECT org_id, project_id, user_id FROM conversations WHERE id = $1',
    [input.conversationId],
  )
  if (!conversation) return []
  const created: RichArtifact[] = []
  for (const artifact of found) {
    const kind = artifact.kind as RichArtifactKind
    let content = artifact.content
    try {
      content = validateRichArtifactContent(kind, artifact.content)
    } catch {
      // A malformed run-produced sheet (or an over-cap body) is not
      // stored: the fence still renders ephemerally in the chat panel,
      // and storing content the API would reject would split the two
      // paths. The skip is deliberate and documented in
      // docs/artifacts.md.
      continue
    }
    const stored = await createRichArtifact(db, {
      orgId: conversation.org_id,
      kind,
      title: artifact.title,
      content,
      origin: 'run',
      createdBy: conversation.user_id,
      conversationId: input.conversationId,
      projectId: conversation.project_id,
      sourceMessageId: input.messageId,
      sourceRef: artifact.id,
    })
    if (stored) created.push(stored)
  }
  return created
}
