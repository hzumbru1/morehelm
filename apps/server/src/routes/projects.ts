/**
 * Project routes: projects grouping conversations + files +
 * custom instructions, synced via the hub, org-scoped.
 * Contract: docs/projects.md.
 *
 *   GET    /api/projects                       → Project[] (with counts)
 *   POST   /api/projects                       → Project
 *   GET    /api/projects/:id                   → Project
 *   PATCH  /api/projects/:id                   → Project
 *   DELETE /api/projects/:id                   → { ok: true }
 *   GET    /api/projects/:id/conversations     → Conversation[]
 *   POST   /api/projects/:id/attachments       → { attachment }
 *   GET    /api/projects/:id/attachments       → { attachments: [...] }
 *   GET    /api/projects/:id/attachments/:attachmentId
 *                                              → { attachment: { ..., dataBase64 } }
 *   DELETE /api/projects/:id/attachments/:attachmentId
 *                                              → { ok: true }
 *
 * Tenancy follows the conversation routes: a project that belongs to
 * another org is indistinguishable from a missing one (404). Read routes
 * (`GET`) are open to all org members; project mutations (`POST`/`PATCH`/
 * `DELETE` on projects and their attachments) require workspace `owner`
 * or `admin` role because project instructions and files are injected
 * into every member's conversations in the project.
 *
 * Deleting a project unassigns its conversations (they keep working,
 * ungrouped) and deletes its project attachments; it never deletes
 * conversations. Audit rows carry names and counts only — never custom
 * instructions or file contents.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Project, ProjectSearchResponse } from '@overseeker/shared'
import type { Db } from '../db.js'
import { newId, nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { BadRequestError, ForbiddenError, NotFoundError, requireSession, sendError } from '../tenancy.js'
import {
  MAX_ATTACHMENT_BODY_LIMIT_BYTES,
  attachmentMagicMatches,
  parseAttachmentData,
  parseAttachmentFilename,
  parseAttachmentMimeType,
  rowToChatAttachment,
  type ChatAttachmentRow,
} from './attachments.js'
import { rowToConversation, type ConversationRow } from './conversations.js'
import {
  deleteProjectAttachmentChunks,
  deleteProjectChunks,
  indexProjectAttachment,
  retrieveProjectRagContext,
} from '../project-rag.js'

/** Longest accepted project name. */
export const MAX_PROJECT_NAME_LENGTH = 200
/** Longest accepted project description. */
export const MAX_PROJECT_DESCRIPTION_LENGTH = 2000
/** Longest accepted custom instructions (system-prompt-style guidance). */
export const MAX_PROJECT_INSTRUCTIONS_LENGTH = 20000
/**
 * Most project attachments included in one agent run, oldest first. The
 * cap bounds prompt size; the project panel lists every attachment, and
 * a run that hits the cap still runs — it just sees the oldest files.
 */
export const PROJECT_ATTACHMENTS_PER_RUN = 8
/** Hard cap on total stored attachments per project (NEW-32). */
export const MAX_PROJECT_ATTACHMENTS = 50

/** A stored project row, with the org-scoped counts the API reports. */
export interface ProjectRow {
  id: string
  org_id: string
  name: string
  description: string | null
  instructions: string | null
  conversation_count: number | string
  attachment_count: number | string
  created_at: string
  updated_at: string
}

/**
 * Columns of {@link ProjectRow}, in select order (counts via subqueries).
 * When `viewerParam` is provided (e.g. `'$2'` or `'$3'`), `conversation_count`
 * counts only conversations visible to that user (own + shared with them).
 * Without a viewer, `conversation_count` is `0` so internal lookups can never
 * leak invisible conversation counts.
 */
function projectSelectSql(viewerParam?: string): string {
  const conversationCountSql = viewerParam
    ? `(SELECT COUNT(*) FROM conversations c WHERE c.org_id = p.org_id AND c.project_id = p.id AND (c.user_id = ${viewerParam} OR EXISTS (
        SELECT 1 FROM conversation_shares s
         WHERE s.conversation_id = c.id AND s.shared_with_user_id = ${viewerParam})))`
    : '0'
  return `p.id, p.org_id, p.name, p.description, p.instructions, p.created_at, p.updated_at,
  ${conversationCountSql} AS conversation_count,
  (SELECT COUNT(*) FROM chat_attachments a WHERE a.org_id = p.org_id AND a.project_id = p.id) AS attachment_count`
}

export function rowToProject(row: ProjectRow): Project {
  const project: Project = {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    conversationCount: Number(row.conversation_count ?? 0),
    attachmentCount: Number(row.attachment_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.description) project.description = row.description
  if (row.instructions) project.instructions = row.instructions
  return project
}

/** Org-scoped lookup; returns null instead of leaking another org's row. */
export async function findProjectRow(
  db: Db,
  orgId: string,
  projectId: string,
  viewerUserId?: string,
): Promise<ProjectRow | null> {
  if (viewerUserId) {
    const row = await db.get<ProjectRow>(
      `SELECT ${projectSelectSql('$3')}
         FROM projects p
        WHERE p.id = $1 AND p.org_id = $2`,
      [projectId, orgId, viewerUserId],
    )
    return row ?? null
  }
  const row = await db.get<ProjectRow>(
    `SELECT ${projectSelectSql()}
       FROM projects p
      WHERE p.id = $1 AND p.org_id = $2`,
    [projectId, orgId],
  )
  return row ?? null
}

/** Org-scoped lookup that throws NotFoundError when absent. */
export async function requireProjectRow(
  db: Db,
  orgId: string,
  projectId: string,
  viewerUserId?: string,
): Promise<ProjectRow> {
  const row = await findProjectRow(db, orgId, projectId, viewerUserId)
  if (!row) throw new NotFoundError('project not found')
  return row
}

/**
 * Project attachments for an agent run, oldest first (the files attached
 * first are the project's core context). Pass `limit` (e.g.
 * {@link PROJECT_ATTACHMENTS_PER_RUN}) so Postgres only reads as many
 * `data_base64` blobs as the run actually needs (NEW-32).
 */
export async function loadProjectAttachmentRows(
  db: Db,
  orgId: string,
  projectId: string,
  limit?: number,
): Promise<ChatAttachmentRow[]> {
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    return db.all<ChatAttachmentRow>(
      `SELECT id, org_id, conversation_id, filename, mime_type, size_bytes, data_base64, created_at
         FROM chat_attachments
        WHERE org_id = $1 AND project_id = $2
        ORDER BY created_at ASC, ctid ASC
        LIMIT $3`,
      [orgId, projectId, Math.trunc(limit)],
    )
  }
  return db.all<ChatAttachmentRow>(
    `SELECT id, org_id, conversation_id, filename, mime_type, size_bytes, data_base64, created_at
       FROM chat_attachments
      WHERE org_id = $1 AND project_id = $2
      ORDER BY created_at ASC, ctid ASC`,
    [orgId, projectId],
  )
}

/**
 * Image-only project attachments for runs that already receive indexed text
 * context via Project RAG, so visual attachments still reach vision-capable
 * agents cleanly without dumping raw text/document files.
 */
export async function loadProjectImageAttachmentRows(
  db: Db,
  orgId: string,
  projectId: string,
  limit = PROJECT_ATTACHMENTS_PER_RUN,
): Promise<ChatAttachmentRow[]> {
  return db.all<ChatAttachmentRow>(
    `SELECT id, org_id, conversation_id, project_id, filename, mime_type, size_bytes, data_base64, created_at
       FROM chat_attachments
      WHERE org_id = $1 AND project_id = $2 AND mime_type LIKE 'image/%'
      ORDER BY created_at ASC, ctid ASC
      LIMIT $3`,
    [orgId, projectId, Math.max(1, Math.trunc(limit))],
  )
}

interface ProjectAttachmentMetadataRow extends Omit<ChatAttachmentRow, 'data_base64'> {
  chunk_count: number | string
}

/**
 * Metadata-only project attachments for list responses (excludes `data_base64`
 * so listing a project's files never loads multi-megabyte blobs into RAM, NEW-32).
 */
async function loadProjectAttachmentMetadataRows(
  db: Db,
  orgId: string,
  projectId: string,
): Promise<ProjectAttachmentMetadataRow[]> {
  return db.all<ProjectAttachmentMetadataRow>(
    `SELECT a.id, a.org_id, a.conversation_id, a.project_id, a.filename, a.mime_type, a.size_bytes, a.created_at,
            (SELECT COUNT(*)::int
               FROM project_attachment_chunks c
              WHERE c.org_id = $1
                AND c.project_id = $2
                AND c.attachment_id = a.id) AS chunk_count
       FROM chat_attachments a
      WHERE a.org_id = $1 AND a.project_id = $2
      ORDER BY a.created_at ASC, a.ctid ASC`,
    [orgId, projectId],
  )
}

/** Path param helper shared with the project-attachment routes. */
export function projectIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: string } | undefined
  const id = params?.id
  if (typeof id !== 'string' || id.length === 0) throw new BadRequestError('project id is required')
  return id
}

function requireProjectAdmin(session: { role: string }): void {
  if (session.role !== 'owner' && session.role !== 'admin') {
    throw new ForbiddenError('only workspace owners and admins can manage projects')
  }
}

export function registerProjectRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/projects', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rows = await db.all<ProjectRow>(
        `SELECT ${projectSelectSql('$2')}
           FROM projects p
          WHERE p.org_id = $1
          ORDER BY p.updated_at DESC, p.ctid DESC`,
        [session.org.id, session.user.id],
      )
      return reply.send(rows.map(rowToProject))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/projects', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireProjectAdmin(session)
      const body = asRecord(request.body)
      const name = parseProjectName(body.name)
      const description = parseProjectOptionalText(body.description, MAX_PROJECT_DESCRIPTION_LENGTH, 'description')
      const instructions = parseProjectOptionalText(body.instructions, MAX_PROJECT_INSTRUCTIONS_LENGTH, 'instructions')

      const now = nowIso()
      const project: Project = {
        id: newId(),
        orgId: session.org.id,
        name,
        conversationCount: 0,
        attachmentCount: 0,
        createdAt: now,
        updatedAt: now,
      }
      if (description) project.description = description
      if (instructions) project.instructions = instructions
      await db.run(
        `INSERT INTO projects (id, org_id, name, description, instructions, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [project.id, project.orgId, project.name, description, instructions, now, now],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.projectCreate,
        targetType: 'project',
        targetId: project.id,
        metadata: { name },
        ip: clientIp(request),
      })
      return reply.send(project)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/projects/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireProjectRow(db, session.org.id, projectIdParam(request), session.user.id)
      return reply.send(rowToProject(row))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * Change a project's name, description and/or custom instructions. Only
   * workspace owners and admins may change them, and they apply to the next
   * run of every conversation in the project. At least one field must be
   * present; `null` (or an empty string) clears a description/instructions
   * value. The audit row records which fields changed, never the instruction
   * text.
   */
  app.patch('/api/projects/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireProjectAdmin(session)
      const row = await requireProjectRow(db, session.org.id, projectIdParam(request), session.user.id)
      const body = asRecord(request.body)
      const hasName = Object.prototype.hasOwnProperty.call(body, 'name')
      const hasDescription = Object.prototype.hasOwnProperty.call(body, 'description')
      const hasInstructions = Object.prototype.hasOwnProperty.call(body, 'instructions')
      if (!hasName && !hasDescription && !hasInstructions) {
        throw new BadRequestError('name, description or instructions is required')
      }

      const name = hasName ? parseProjectName(body.name) : row.name
      const description = hasDescription
        ? parseProjectOptionalText(body.description, MAX_PROJECT_DESCRIPTION_LENGTH, 'description')
        : row.description
      const instructions = hasInstructions
        ? parseProjectOptionalText(body.instructions, MAX_PROJECT_INSTRUCTIONS_LENGTH, 'instructions')
        : row.instructions

      if (name === row.name && description === row.description && instructions === row.instructions) {
        return reply.send(rowToProject(row))
      }

      const now = nowIso()
      await db.run(
        'UPDATE projects SET name = $1, description = $2, instructions = $3, updated_at = $4 WHERE id = $5 AND org_id = $6',
        [name, description, instructions, now, row.id, session.org.id],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.projectUpdate,
        targetType: 'project',
        targetId: row.id,
        metadata: {
          ...(name !== row.name ? { name } : {}),
          ...(description !== row.description ? { descriptionChanged: true } : {}),
          ...(instructions !== row.instructions ? { instructionsChanged: true } : {}),
        },
        ip: clientIp(request),
      })
      const updated = await requireProjectRow(db, session.org.id, row.id, session.user.id)
      return reply.send(rowToProject(updated))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * Delete a project. Its conversations are unassigned (kept, ungrouped)
   * and its project attachments are deleted; nothing else is removed.
   * The audit row records the counts, never instructions or file contents.
   */
  app.delete('/api/projects/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireProjectAdmin(session)
      const row = await requireProjectRow(db, session.org.id, projectIdParam(request), session.user.id)
      const now = nowIso()
      const conversationCount = Number(row.conversation_count ?? 0)
      const attachmentCount = Number(row.attachment_count ?? 0)
      await db.run(
        'UPDATE conversations SET project_id = NULL, updated_at = $1 WHERE org_id = $2 AND project_id = $3',
        [now, session.org.id, row.id],
      )
      await deleteProjectChunks(db, session.org.id, row.id)
      await db.run('DELETE FROM chat_attachments WHERE org_id = $1 AND project_id = $2', [
        session.org.id,
        row.id,
      ])
      await db.run('DELETE FROM saved_prompts WHERE org_id = $1 AND project_id = $2', [
        session.org.id,
        row.id,
      ])
      await db.run('DELETE FROM projects WHERE id = $1 AND org_id = $2', [row.id, session.org.id])
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.projectDelete,
        targetType: 'project',
        targetId: row.id,
        metadata: { name: row.name, conversationCount, attachmentCount },
        ip: clientIp(request),
      })
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/projects/:id/conversations', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const project = await requireProjectRow(db, session.org.id, projectIdParam(request), session.user.id)
      // Per-user visibility (schema v25): list only the caller's own
      // conversations plus those explicitly shared with them, never another
      // member's private threads in the same org project.
      const rows = await db.all<ConversationRow>(
        `SELECT c.id, c.org_id, c.user_id, c.device_id, c.harness, c.model, c.cwd, c.plan_mode, c.computer_use, c.enabled_mcp_servers_json, c.project_id, c.title, c.created_at, c.updated_at, c.archived_at, c.pinned_at
           FROM conversations c
          WHERE c.org_id = $1 AND c.project_id = $2
            AND (c.user_id = $3 OR EXISTS (
                  SELECT 1 FROM conversation_shares s
                   WHERE s.conversation_id = c.id AND s.shared_with_user_id = $3))
          ORDER BY c.pinned_at DESC NULLS LAST, c.updated_at DESC, c.ctid DESC`,
        [session.org.id, project.id, session.user.id],
      )
      return reply.send(
        rows.map((row) => {
          const conversation = rowToConversation(row)
          if (row.user_id !== session.user.id) conversation.sharedWithMe = true
          return conversation
        }),
      )
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // Project attachments share the conversation-attachment upload rules
  // (same allowlist, 5 MB per file, magic-byte check, bytes in the
  // database) and the same shapes; only the scope differs (project_id
  // instead of conversation_id). They are never referenced by a message,
  // so deleting one needs no transcript guard.
  app.post(
    '/api/projects/:id/attachments',
    { bodyLimit: MAX_ATTACHMENT_BODY_LIMIT_BYTES },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireProjectAdmin(session)
        const project = await requireProjectRow(db, session.org.id, projectIdParam(request))
        if (Number(project.attachment_count ?? 0) >= MAX_PROJECT_ATTACHMENTS) {
          throw new BadRequestError(
            `a project can have at most ${MAX_PROJECT_ATTACHMENTS} attachments`,
          )
        }
        const body = asRecord(request.body)
        const filename = parseAttachmentFilename(body.filename)
        const mimeType = parseAttachmentMimeType(body.mimeType)
        const { bytes, dataBase64 } = parseAttachmentData(body.dataBase64)
        if (!attachmentMagicMatches(bytes, mimeType)) {
          throw new BadRequestError('the file content does not match its declared type')
        }

        const attachment = {
          id: newId(),
          filename,
          mimeType,
          sizeBytes: bytes.length,
          createdAt: nowIso(),
        }
        await db.run(
          `INSERT INTO chat_attachments
             (id, org_id, conversation_id, project_id, filename, mime_type, size_bytes, data_base64, created_at)
           VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8)`,
          [
            attachment.id,
            session.org.id,
            project.id,
            attachment.filename,
            attachment.mimeType,
            attachment.sizeBytes,
            dataBase64,
            attachment.createdAt,
          ],
        )
        const chunkCount = await indexProjectAttachment(db, {
          id: attachment.id,
          orgId: session.org.id,
          projectId: project.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          bytes,
        })
        return reply.send({ attachment: { ...attachment, chunkCount } })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.get('/api/projects/:id/attachments', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const project = await requireProjectRow(db, session.org.id, projectIdParam(request))
      const rows = await loadProjectAttachmentMetadataRows(db, session.org.id, project.id)
      return reply.send({
        attachments: rows.map((row) => ({
          id: row.id,
          filename: row.filename,
          mimeType: row.mime_type,
          sizeBytes: row.size_bytes,
          chunkCount: Number(row.chunk_count ?? 0),
          createdAt: row.created_at,
        })),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/projects/:id/search', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const project = await requireProjectRow(db, session.org.id, projectIdParam(request))
      const body = asRecord(request.body)
      if (typeof body.query !== 'string' || body.query.trim().length === 0) {
        throw new BadRequestError('query is required')
      }
      const query = body.query.trim()
      if (query.length > 500) {
        throw new BadRequestError('query must be 500 characters or fewer')
      }
      let limit = 10
      if (body.limit !== undefined) {
        if (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 25) {
          throw new BadRequestError('limit must be an integer between 1 and 25')
        }
        limit = body.limit
      }
      const rag = await retrieveProjectRagContext(
        db,
        {
          orgId: session.org.id,
          projectId: project.id,
          query,
          maxChunks: limit,
          maxTokens: 12_000,
        },
        { includeFallbackWhenNoMatch: false },
      )
      const response: ProjectSearchResponse = {
        projectId: project.id,
        query,
        totalIndexedFiles: rag.totalIndexedFiles,
        totalChunks: rag.totalChunks,
        results: rag.chunks,
      }
      return reply.send(response)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get<{ Params: { id: string; attachmentId: string } }>(
    '/api/projects/:id/attachments/:attachmentId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const project = await requireProjectRow(db, session.org.id, projectIdParam(request))
        const row = await loadProjectAttachmentRow(db, session.org.id, project.id, attachmentParam(request))
        return reply.send({
          attachment: { ...rowToChatAttachment(row), dataBase64: row.data_base64 },
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete<{ Params: { id: string; attachmentId: string } }>(
    '/api/projects/:id/attachments/:attachmentId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireProjectAdmin(session)
        const project = await requireProjectRow(db, session.org.id, projectIdParam(request))
        await loadProjectAttachmentRow(db, session.org.id, project.id, attachmentParam(request))
        await deleteProjectAttachmentChunks(db, session.org.id, project.id, attachmentParam(request))
        await db.run('DELETE FROM chat_attachments WHERE id = $1 AND org_id = $2 AND project_id = $3', [
          attachmentParam(request),
          session.org.id,
          project.id,
        ])
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

/** Org- + project-scoped attachment lookup; unknown/foreign ids are a 404. */
async function loadProjectAttachmentRow(
  db: Db,
  orgId: string,
  projectId: string,
  attachmentId: string,
): Promise<ChatAttachmentRow> {
  const row = await db.get<ChatAttachmentRow>(
    `SELECT id, org_id, conversation_id, filename, mime_type, size_bytes, data_base64, created_at
       FROM chat_attachments
      WHERE id = $1 AND org_id = $2 AND project_id = $3`,
    [attachmentId, orgId, projectId],
  )
  if (!row) throw new NotFoundError('attachment not found')
  return row
}

function attachmentParam(request: FastifyRequest): string {
  const params = request.params as { attachmentId?: string } | undefined
  const id = params?.attachmentId
  if (typeof id !== 'string' || id.length === 0) throw new BadRequestError('attachment id is required')
  return id
}

/** Project name: required, trimmed, within the length limit. */
function parseProjectName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestError('name is required')
  }
  const name = value.trim()
  if (name.length > MAX_PROJECT_NAME_LENGTH) {
    throw new BadRequestError(`name must be ${MAX_PROJECT_NAME_LENGTH} characters or fewer`)
  }
  return name
}

/**
 * Optional project text (description/instructions): absent, `null` or an
 * empty string means "unset" (null); anything else must be a string within
 * the limit. The stored value is trimmed.
 */
function parseProjectOptionalText(value: unknown, maxLength: number, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new BadRequestError(`${field} must be a string`)
  const text = value.trim()
  if (text.length === 0) return null
  if (text.length > maxLength) {
    throw new BadRequestError(`${field} must be ${maxLength} characters or fewer`)
  }
  return text
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
