/**
 * Chat attachments for MoreHelm's native chat (R3).
 *
 * A user attaches an image or file to a prompt:
 *
 *   POST /api/conversations/:id/attachments  `{ filename, mimeType, dataBase64 }`
 *     → `{ attachment: { id, filename, mimeType, sizeBytes, createdAt } }`
 *   GET  /api/conversations/:id/attachments
 *     → `{ attachments: [...] }` (metadata only)
 *   GET  /api/conversations/:id/attachments/:attachmentId
 *     → `{ attachment: { ..., dataBase64 } }` (for display/download)
 *   DELETE /api/conversations/:id/attachments/:attachmentId
 *     → `{ ok: true }` (only while no message references the attachment)
 *
 * The prompt route (`POST /api/conversations/:id/prompt`) accepts an
 * optional `attachmentIds` array; the attachments are stored on the user
 * message (`messages.attachments_json`) so the transcript shows them, and
 * passed to the agent run as ACP content blocks (see `src/acp/acp.ts`:
 * images as `image` blocks when the agent advertises image support, text
 * files as embedded `resource` blocks or inline text, anything else as a
 * file reference — the agent has no other way to read them).
 *
 * Storage decision: the bytes live **in the database** (`chat_attachments`,
 * base64 in a TEXT column), following the existing convention that every
 * durable value is a TEXT column (messages, sealed credentials, JSON blobs).
 * That keeps the single-database deployment story — a PGlite/Postgres backup
 * covers attachments, there is no second store to lose or permission, and no
 * on-disk path to serve safely. The cost is database bloat, bounded by the
 * per-file limits below; a future move to on-disk storage under the
 * install prefix would only change this module and `src/db.ts`.
 *
 * Uploads are JSON base64 rather than multipart: the server has no
 * multipart plugin and a JSON body needs no new dependency. The upload route
 * carries a per-route `bodyLimit` because Fastify's default 1 MB body limit
 * would otherwise reject a file before the route's own size check could
 * answer `400`. Limits: 20 MB decoded per file (`MOREHELM_MAX_ATTACHMENT_MB`),
 * 10 attachments per prompt (`MOREHELM_MAX_ATTACHMENTS_PER_PROMPT`). Any file
 * is accepted; `storedAttachmentType` decides from its bytes whether the hub
 * can read it (pictures up to 5 MB, text, PDF, Office files up to 10 MB, ZIP).
 * PDF, Office and ZIP text is extracted at prompt time
 * (`src/prompt-attachments.ts`) and sent to the agent as context — see
 * `buildPromptBlocks` — so an encrypted or corrupt PDF fails the prompt with a
 * clear error. ZIPs and files the hub cannot read are saved on the agent's
 * computer instead (`src/attachment-files.ts`).
 *
 * Tenancy follows the conversation routes: the conversation must belong to
 * the session's org (unknown/foreign = 404), and an attachment id that does
 * not belong to that conversation is a 404 too. No attachment content ever
 * reaches the audit log.
 */
import { Buffer, isUtf8 } from 'node:buffer'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ChatAttachment } from '@morehelm/shared'
import type { Db } from '../db.js'
import { acquireConversationWorkHold } from '../conversation-cold-archive.js'
import { newId, nowIso } from '../db.js'
import {
  BadRequestError,
  NotFoundError,
  sendError,
  requireSession,
} from '../tenancy.js'
import {
  conversationIdParam,
  requireCreatorConversationRow,
  requireVisibleConversationRow,
} from './conversations.js'
import { ZIP_MIME_TYPE } from '../archive-extract.js'
import { BINARY_MIME_TYPE } from '../attachment-files.js'
import {
  DOCX_MIME_TYPE,
  MAX_ZIP_ARCHIVE_BYTES,
  OFFICE_MIME_TYPES,
  PPTX_MIME_TYPE,
  XLSX_MIME_TYPE,
} from '../office-extract.js'

/** Longest accepted attachment filename (after sanitising). */
export const MAX_ATTACHMENT_FILENAME_LENGTH = 255

const MB = 1024 * 1024

/** Largest decoded picture or project file: 5 MiB. */
export const MAX_ATTACHMENT_BYTES = 5 * MB

/** The most an operator can set; backup validation allows this much too (backup.ts). */
export const MAX_ATTACHMENT_CEILING_BYTES = 100 * MB

/** JSON body limit for a base64 upload of `bytes`, plus the envelope. Fastify answers 413 above it. */
function bodyLimitFor(bytes: number): number {
  return Math.ceil((bytes * 4) / 3) + MB
}

/** Body limit for the project upload route. */
export const MAX_ATTACHMENT_BODY_LIMIT_BYTES = bodyLimitFor(MAX_ATTACHMENT_BYTES)

function envCount(raw: string | undefined, fallback: number, max: number): number {
  const value = Number(raw?.trim() || fallback)
  return Number.isInteger(value) && value >= 1 ? Math.min(value, max) : fallback
}

/** Largest chat attachment: `MOREHELM_MAX_ATTACHMENT_MB`, 20 by default. */
export function resolveMaxAttachmentBytes(env: NodeJS.ProcessEnv = process.env): number {
  return envCount(env.MOREHELM_MAX_ATTACHMENT_MB, 20, MAX_ATTACHMENT_CEILING_BYTES / MB) * MB
}

/** `MOREHELM_MAX_ATTACHMENTS_PER_PROMPT`, 10 by default. */
export function resolveMaxAttachmentsPerPrompt(env: NodeJS.ProcessEnv = process.env): number {
  return envCount(env.MOREHELM_MAX_ATTACHMENTS_PER_PROMPT, 10, 20)
}

export const MAX_CHAT_ATTACHMENT_BYTES = resolveMaxAttachmentBytes()

/** Most attachments one prompt may reference. */
export const MAX_ATTACHMENTS_PER_PROMPT = resolveMaxAttachmentsPerPrompt()

/** Pictures stay small for model providers, and Office files at what the text extractor opens. */
function readableLimit(mimeType: string): number {
  if (mimeType.startsWith('image/')) return MAX_ATTACHMENT_BYTES
  if (OFFICE_MIME_TYPES.has(mimeType)) return MAX_ZIP_ARCHIVE_BYTES
  return MAX_ATTACHMENT_CEILING_BYTES
}

/** An unrecognised text file up to this size (source code, a log) is put in the prompt; a larger one is saved as a file. */
export const MAX_INLINE_UNKNOWN_TEXT_BYTES = 100 * 1024

/**
 * The type a file is stored as. Any file may be attached: one the hub can read keeps its
 * declared type when the content agrees, small text becomes `text/plain`, and everything
 * else is opaque bytes the agent opens as a file. Nothing else a client declares is kept,
 * so a stored type can never make a browser run the file.
 */
export function storedAttachmentType(bytes: Buffer, declared: string): string {
  if (
    ALLOWED_ATTACHMENT_MIME_TYPES.has(declared) &&
    bytes.length <= readableLimit(declared) &&
    attachmentMagicMatches(bytes, declared)
  ) {
    return declared
  }
  const smallText = bytes.length <= MAX_INLINE_UNKNOWN_TEXT_BYTES && isUtf8(bytes) && !bytes.includes(0)
  return smallText ? 'text/plain' : BINARY_MIME_TYPE
}

/** MIME types the hub can read; see {@link storedAttachmentType} for the rest. */
export const ALLOWED_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'application/pdf',
  DOCX_MIME_TYPE,
  XLSX_MIME_TYPE,
  PPTX_MIME_TYPE,
  ZIP_MIME_TYPE,
])

/** MIME types sent to the agent as `image` content blocks. */
export const IMAGE_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

/** MIME types whose content is text the agent can read inline or as a resource. */
export const TEXT_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
])

/** Office Open XML MIME types whose text is extracted on the server. */
export const OFFICE_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = OFFICE_MIME_TYPES

/** A stored attachment row (snake_case columns, see db.ts). Exactly one of `conversation_id` / `project_id` is set (see the scope check in db.ts). */
export interface ChatAttachmentRow {
  id: string
  org_id: string
  conversation_id: string | null
  project_id: string | null
  filename: string
  mime_type: string
  size_bytes: number
  data_base64: string
  created_at: string
}

/** Columns selected into {@link ChatAttachmentRow}. */
const ATTACHMENT_COLUMNS =
  'id, org_id, conversation_id, project_id, filename, mime_type, size_bytes, data_base64, created_at'

/** Metadata columns (no bytes) for list responses. */
const ATTACHMENT_METADATA_COLUMNS =
  'id, org_id, conversation_id, filename, mime_type, size_bytes, created_at'

/** Map a row onto the API metadata shape (never carries the bytes). */
export function rowToChatAttachment(
  row: Pick<ChatAttachmentRow, 'id' | 'filename' | 'mime_type' | 'size_bytes' | 'created_at'>,
): ChatAttachment {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    createdAt: row.created_at,
  }
}

/** Register the attachment routes on `app`. */
export function registerAttachmentRoutes(app: FastifyInstance, db: Db): void {
  // Anything over the body limit is a 413 from Fastify before the route's own 400.
  app.post(
    '/api/conversations/:id/attachments',
    { bodyLimit: bodyLimitFor(MAX_CHAT_ATTACHMENT_BYTES) },
    async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const conversation = await requireCreatorConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      const body = asRecord(request.body)
      const filename = parseAttachmentFilename(body.filename)
      const { bytes, dataBase64 } = parseAttachmentData(body.dataBase64, MAX_CHAT_ATTACHMENT_BYTES)
      const mimeType = storedAttachmentType(bytes, parseAttachmentMimeType(body.mimeType))

      const attachment: ChatAttachment = {
        id: newId(),
        filename,
        mimeType,
        sizeBytes: bytes.length,
        createdAt: nowIso(),
      }
      await db.run(
        `INSERT INTO chat_attachments
           (id, org_id, conversation_id, filename, mime_type, size_bytes, data_base64, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          attachment.id,
          session.org.id,
          conversation.id,
          attachment.filename,
          attachment.mimeType,
          attachment.sizeBytes,
          dataBase64,
          attachment.createdAt,
        ],
      )
      return reply.send({ attachment })
    } catch (err) {
      return sendError(reply, err)
    }
    },
  )

  app.get('/api/conversations/:id/attachments', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const conversation = await requireVisibleConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      const rows = await db.all<ChatAttachmentRow>(
        `SELECT ${ATTACHMENT_METADATA_COLUMNS}
           FROM chat_attachments
          WHERE org_id = $1 AND conversation_id = $2
          ORDER BY created_at ASC, ctid ASC`,
        [session.org.id, conversation.id],
      )
      return reply.send({ attachments: rows.map(rowToChatAttachment) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get<{ Params: { id: string; attachmentId: string } }>(
    '/api/conversations/:id/attachments/:attachmentId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireVisibleConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        const row = await loadAttachmentRow(db, session.org.id, conversation.id, attachmentParam(request))
        return reply.send({
          attachment: { ...rowToChatAttachment(row), dataBase64: row.data_base64 },
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete<{ Params: { id: string; attachmentId: string } }>(
    '/api/conversations/:id/attachments/:attachmentId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      let releaseHold: (() => void) | undefined
      try {
        const session = await requireSession(db, request)
        const conversation = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        releaseHold = await acquireConversationWorkHold(db, session.org.id, conversation.id)
        const attachmentId = attachmentParam(request)
        await loadAttachmentRow(db, session.org.id, conversation.id, attachmentId)
        // A referenced attachment is part of the transcript: deleting it
        // would leave a message pointing at bytes that no longer exist.
        const referenced = await db.get(
          `SELECT 1 AS x FROM messages
            WHERE conversation_id = $1 AND attachments_json LIKE $2`,
          [conversation.id, `%${attachmentId}%`],
        )
        if (referenced) {
          throw new BadRequestError('this attachment is part of a sent message and cannot be deleted')
        }
        await db.run('DELETE FROM chat_attachments WHERE id = $1 AND org_id = $2', [
          attachmentId,
          session.org.id,
        ])
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      } finally { releaseHold?.() }
    },
  )
}

/**
 * Load one attachment's rows for a prompt: every id must belong to this
 * conversation in this org (an unknown/foreign id is a 404, in prompt order).
 */
export async function loadPromptAttachments(
  db: Db,
  orgId: string,
  conversationId: string,
  attachmentIds: readonly string[],
): Promise<ChatAttachmentRow[]> {
  const rows: ChatAttachmentRow[] = []
  for (const attachmentId of attachmentIds) {
    const row = await loadAttachmentRow(db, orgId, conversationId, attachmentId)
    rows.push(row)
  }
  return rows
}

/** Org- + conversation-scoped lookup; unknown/foreign ids are a 404. */
async function loadAttachmentRow(
  db: Db,
  orgId: string,
  conversationId: string,
  attachmentId: string,
): Promise<ChatAttachmentRow> {
  const row = await db.get<ChatAttachmentRow>(
    `SELECT ${ATTACHMENT_COLUMNS}
       FROM chat_attachments
      WHERE id = $1 AND org_id = $2 AND conversation_id = $3`,
    [attachmentId, orgId, conversationId],
  )
  if (!row) throw new NotFoundError('attachment not found')
  return row
}

/** Filename: a bare name, no path, no NUL, within the length limit. Exported for the project-attachment routes (routes/projects.ts), which share the same upload validation. */
export function parseAttachmentFilename(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestError('filename is required')
  const bare = value.replace(/\\/g, '/').split('/').pop()?.trim() ?? ''
  if (bare.length === 0) throw new BadRequestError('filename is required')
  if (bare === '.' || bare === '..') throw new BadRequestError('filename is required')
  if (bare.includes('\0')) throw new BadRequestError('filename must not contain NUL characters')
  if (bare.length > MAX_ATTACHMENT_FILENAME_LENGTH) {
    throw new BadRequestError(`filename must be ${MAX_ATTACHMENT_FILENAME_LENGTH} characters or fewer`)
  }
  return bare
}

/** Declared MIME type, lowercased and without parameters; may be empty when the browser knows none. */
export function parseAttachmentMimeType(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestError('mimeType is required')
  return value.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

/** Base64 payload: valid base64, within the size limit once decoded. Shared with the project-attachment routes. */
export function parseAttachmentData(
  value: unknown,
  maxBytes: number = MAX_ATTACHMENT_BYTES,
): { bytes: Buffer; dataBase64: string } {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BadRequestError('dataBase64 is required')
  }
  const tooLarge = `this file must be ${maxBytes / MB} MB or smaller`
  // Refuse before decoding; the slack covers padding.
  if (value.length > Math.ceil((maxBytes * 4) / 3) + 4) throw new BadRequestError(tooLarge)
  if (!/^[A-Za-z0-9+/=_-]+$/.test(value)) {
    throw new BadRequestError('dataBase64 must be base64')
  }
  let bytes: Buffer
  try {
    bytes = Buffer.from(value, 'base64')
  } catch {
    throw new BadRequestError('dataBase64 must be base64')
  }
  if (bytes.length === 0) throw new BadRequestError('dataBase64 must not decode to empty')
  if (bytes.length > maxBytes) throw new BadRequestError(tooLarge)
  // Normalise to canonical base64 so the stored value round-trips exactly.
  return { bytes, dataBase64: bytes.toString('base64') }
}

/**
 * True when the bytes start with the magic for the declared type: the image
 * signatures for `image/*`, the `%PDF` prefix for PDFs. Plain-text types
 * have no reliable prefix and are not sniffed.
 */
export function attachmentMagicMatches(bytes: Buffer, mimeType: string): boolean {
  if (mimeType === 'image/png') {
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8
  }
  if (mimeType === 'image/gif') {
    return bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')
  }
  if (mimeType === 'image/webp') {
    return (
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP'
    )
  }
  if (mimeType === 'application/pdf') {
    return bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === '%PDF'
  }
  if (mimeType === ZIP_MIME_TYPE || OFFICE_MIME_TYPES.has(mimeType)) {
    // Office files (.docx, .xlsx, .pptx) are PKZIP archives too, starting with PK\x03\x04 (or empty PK\x05\x06).
    return (
      bytes.length >= 4 &&
      bytes[0] === 0x50 &&
      bytes[1] === 0x4b &&
      ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
        (bytes[2] === 0x05 && bytes[3] === 0x06) ||
        (bytes[2] === 0x07 && bytes[3] === 0x08))
    )
  }
  return true
}

function attachmentParam(request: FastifyRequest): string {
  const raw = (request.params as { attachmentId?: unknown } | undefined)?.attachmentId
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('attachment id is required')
  }
  return raw
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
