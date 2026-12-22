/**
 * Server API routes for pending slices:
 *   - Slice 37: Triggered project knowledge entries (`project_knowledge_entries`)
 *       GET    /api/projects/:projectId/knowledge
 *       POST   /api/projects/:projectId/knowledge
 *       DELETE /api/projects/:projectId/knowledge/:entryId
 *   - Slice 38: Conversation message hidden-from-context flag (`messages.hidden_from_context`)
 *       PUT    /api/conversations/:id/messages/:messageId/hidden
 *   - Slice 39: Inspectable rolling memory summaries (`memory_summary_versions`)
 *       GET    /api/memories/summaries
 *       POST   /api/memories/summaries
 *       PUT    /api/memories/summaries/:id/freeze
 *       DELETE /api/memories/summaries/:id
 *   - Slice 46: Saved assistants & safe import/export (`assistants`)
 *       GET    /api/assistants
 *       POST   /api/assistants
 *       GET    /api/assistants/:id/export
 *       POST   /api/assistants/import/preview
 *       DELETE /api/assistants/:id
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  ASSISTANT_BUNDLE_VERSION,
  MemoryScopeError,
  RollingSummaryFrozenError,
  applySummaryEdit,
  exportAssistantBundle,
  previewAssistantImport,
  type AssistantBundle,
  type AssistantMcpServerRef,
  type KnowledgeScope,
  type KnowledgeSecondaryMode,
  type RollingSummaryVersion,
} from '@overseeker/shared'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { newId, nowIso, withTransaction, type Db } from '../db.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import { requireCreatorConversationRow } from './conversations.js'
import type { AcpSessionPool } from '../acp/session-pool.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function requiredParam(request: FastifyRequest, key: string, label: string): string {
  const params = request.params as Record<string, unknown> | undefined
  const value = params?.[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestError(`${label} is required`)
  }
  return value.trim()
}

function parseJsonArray<T>(raw: string | null | undefined, fallback: T[] = []): T[] {
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : fallback
  } catch {
    return fallback
  }
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function parseStringArray(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new BadRequestError(`${field} must be an array of strings`)
  }
  return value
}

function parseBoundedStringArray(
  value: unknown,
  field: string,
  maxItems: number,
  maxItemLength: number,
): string[] {
  const arr = parseStringArray(value, field)
  if (arr.length > maxItems) {
    throw new BadRequestError(`${field} must have at most ${maxItems} items`)
  }
  if (arr.some((item) => item.length > maxItemLength)) {
    throw new BadRequestError(
      `each entry in ${field} must be ${maxItemLength} characters or fewer`,
    )
  }
  return arr
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === '23505'
  )
}

const MAX_KNOWLEDGE_KEYS = 20
const MAX_KNOWLEDGE_KEY_LENGTH = 120
const MAX_SUMMARY_CONTENT_LENGTH = 16_000
const MAX_SUMMARY_VERSIONS_PER_USER = 100
const MAX_ASSISTANT_NAME_LENGTH = 120
const MAX_ASSISTANT_DESCRIPTION_LENGTH = 500
const MAX_ASSISTANT_INSTRUCTIONS_LENGTH = 16_000
const MAX_ASSISTANT_HUMAN_NOTES_LENGTH = 4_000
const MAX_PERSONAL_ASSISTANTS_PER_USER = 100
const MAX_ORG_SHARED_ASSISTANTS_PER_ORG = 100

/* ------------------------------------------------------------------------- */
/* Slice 37: Project triggered knowledge                                     */
/* ------------------------------------------------------------------------- */

interface KnowledgeEntryRow {
  id: string
  org_id: string
  project_id: string
  title: string
  content: string
  scope: KnowledgeScope
  constant: number
  keys_json: string
  secondary_keys_json: string
  secondary_mode: KnowledgeSecondaryMode
  sort_order: number
  budget_tokens: number
  created_by: string | null
  created_at: string
  updated_at: string
}

function rowToKnowledgeEntry(row: KnowledgeEntryRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    content: row.content,
    scope: row.scope,
    constant: Number(row.constant) !== 0,
    keys: parseJsonArray<string>(row.keys_json),
    secondaryKeys: parseJsonArray<string>(row.secondary_keys_json),
    secondaryMode: row.secondary_mode,
    order: Number(row.sort_order),
    budgetTokens: Number(row.budget_tokens),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function requireOrgProject(db: Db, orgId: string, projectId: string): Promise<void> {
  const row = await db.get<{ id: string }>(
    'SELECT id FROM projects WHERE id = $1 AND org_id = $2',
    [projectId, orgId],
  )
  if (!row) throw new NotFoundError('project not found')
}

/* ------------------------------------------------------------------------- */
/* Slice 39: Inspectable rolling memory summaries                            */
/* ------------------------------------------------------------------------- */

interface MemorySummaryRow {
  id: string
  org_id: string
  user_id: string
  version: number
  content: string
  source_from_message_id: string
  source_to_message_id: string
  frozen: number
  edited_by_user: number
  created_at: string
}

function rowToRollingSummary(row: MemorySummaryRow): RollingSummaryVersion & { id: string } {
  return {
    id: row.id,
    version: Number(row.version),
    content: row.content,
    sourceFromMessageId: row.source_from_message_id,
    sourceToMessageId: row.source_to_message_id,
    frozen: Number(row.frozen) !== 0,
    editedByUser: Number(row.edited_by_user) !== 0,
    createdAt: row.created_at,
  }
}

/* ------------------------------------------------------------------------- */
/* Slice 46: Saved assistants                                                */
/* ------------------------------------------------------------------------- */

interface AssistantRow {
  id: string
  org_id: string
  owner_user_id: string
  is_org_shared: number
  name: string
  description: string | null
  instructions: string
  human_notes: string | null
  starter_prompts_json: string
  tags_json: string
  preferred_model: string | null
  skills_json: string
  mcp_servers_json: string
  extra_json: string
  last_used_at: string | null
  created_at: string
  updated_at: string
}

function sanitizeAssistantExtraAndMcp(
  mcpServers: AssistantMcpServerRef[],
  extra: Record<string, unknown>,
): { mcpServers: AssistantMcpServerRef[]; extra: Record<string, unknown> } {
  const sanitized = exportAssistantBundle({
    ...extra,
    version: ASSISTANT_BUNDLE_VERSION,
    name: '_',
    instructions: '',
    mcpServers,
  })
  const cleanMcp = Array.isArray(sanitized.mcpServers)
    ? (sanitized.mcpServers as AssistantMcpServerRef[])
    : []
  const cleanExtra: Record<string, unknown> = { ...sanitized }
  delete cleanExtra.version
  delete cleanExtra.name
  delete cleanExtra.instructions
  delete cleanExtra.mcpServers
  return { mcpServers: cleanMcp, extra: cleanExtra }
}

function rowToAssistant(row: AssistantRow, viewerUserId: string) {
  const isOwner = row.owner_user_id === viewerUserId
  const { mcpServers, extra } = sanitizeAssistantExtraAndMcp(
    parseJsonArray<AssistantMcpServerRef>(row.mcp_servers_json),
    parseJsonObject(row.extra_json),
  )
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    isOrgShared: Number(row.is_org_shared) !== 0,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    // Operator-only notes are never exposed to other org members (#80).
    humanNotes: isOwner ? row.human_notes : null,
    starterPrompts: parseJsonArray<string>(row.starter_prompts_json),
    tags: parseJsonArray<string>(row.tags_json),
    preferredModel: row.preferred_model,
    skills: parseJsonArray<string>(row.skills_json),
    mcpServers,
    extra,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export interface PendingSlicesRouteDeps {
  /** Warm ACP session pool disposed when conversation context visibility changes. */
  acpSessionPool?: AcpSessionPool
}

export function registerPendingSlicesRoutes(
  app: FastifyInstance,
  db: Db,
  deps: PendingSlicesRouteDeps = {},
): void {
  // ---- Slice 37: Project triggered knowledge ------------------------------

  app.get(
    '/api/projects/:projectId/knowledge',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const projectId = requiredParam(request, 'projectId', 'projectId')
        await requireOrgProject(db, session.org.id, projectId)
        const rows = await db.all<KnowledgeEntryRow>(
          `SELECT id, org_id, project_id, title, content, scope, constant,
                  keys_json, secondary_keys_json, secondary_mode, sort_order,
                  budget_tokens, created_by, created_at, updated_at
             FROM project_knowledge_entries
            WHERE org_id = $1 AND project_id = $2
            ORDER BY sort_order ASC, id ASC`,
          [session.org.id, projectId],
        )
        return reply.send({ entries: rows.map(rowToKnowledgeEntry) })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post(
    '/api/projects/:projectId/knowledge',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (session.role !== 'owner' && session.role !== 'admin') {
          throw new ForbiddenError('only workspace owners and admins can manage project knowledge entries')
        }
        const projectId = requiredParam(request, 'projectId', 'projectId')
        await requireOrgProject(db, session.org.id, projectId)
        const countRow = await db.get<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM project_knowledge_entries WHERE org_id = $1 AND project_id = $2',
          [session.org.id, projectId],
        )
        if (Number(countRow?.cnt ?? 0) >= 50) {
          throw new BadRequestError('project has reached the maximum of 50 knowledge entries')
        }
        const body = asRecord(request.body)

        const title = typeof body.title === 'string' ? body.title.trim() : ''
        if (!title) throw new BadRequestError('title is required')
        if (title.length > 120) throw new BadRequestError('title must be 120 characters or fewer')
        if (typeof body.content !== 'string') throw new BadRequestError('content must be a string')
        if (body.content.length > 4_000) {
          throw new BadRequestError('content must be 4000 characters or fewer')
        }

        const scope: KnowledgeScope =
          body.scope === undefined ? 'project' : (body.scope as KnowledgeScope)
        if (scope !== 'chat' && scope !== 'project' && scope !== 'org') {
          throw new BadRequestError('scope must be chat, project, or org')
        }

        const constant = body.constant === true
        const keys = parseBoundedStringArray(
          body.keys,
          'keys',
          MAX_KNOWLEDGE_KEYS,
          MAX_KNOWLEDGE_KEY_LENGTH,
        )
        const secondaryKeys = parseBoundedStringArray(
          body.secondaryKeys,
          'secondaryKeys',
          MAX_KNOWLEDGE_KEYS,
          MAX_KNOWLEDGE_KEY_LENGTH,
        )
        const secondaryMode: KnowledgeSecondaryMode =
          body.secondaryMode === undefined ? 'AND' : (body.secondaryMode as KnowledgeSecondaryMode)
        if (secondaryMode !== 'AND' && secondaryMode !== 'NOT') {
          throw new BadRequestError('secondaryMode must be AND or NOT')
        }

        const rawOrder = body.order ?? body.sortOrder ?? 0
        if (typeof rawOrder !== 'number' || !Number.isFinite(rawOrder)) {
          throw new BadRequestError('order must be a finite number')
        }
        const sortOrder = Math.floor(rawOrder)

        const rawBudget = body.budgetTokens ?? 256
        if (typeof rawBudget !== 'number' || !Number.isFinite(rawBudget) || rawBudget < 0) {
          throw new BadRequestError('budgetTokens must be a non-negative number')
        }
        const budgetTokens = Math.floor(rawBudget)

        const now = nowIso()
        const row: KnowledgeEntryRow = {
          id: newId(),
          org_id: session.org.id,
          project_id: projectId,
          title,
          content: body.content,
          scope,
          constant: constant ? 1 : 0,
          keys_json: JSON.stringify(keys),
          secondary_keys_json: JSON.stringify(secondaryKeys),
          secondary_mode: secondaryMode,
          sort_order: sortOrder,
          budget_tokens: budgetTokens,
          created_by: session.user.id,
          created_at: now,
          updated_at: now,
        }
        await db.run(
          `INSERT INTO project_knowledge_entries
             (id, org_id, project_id, title, content, scope, constant,
              keys_json, secondary_keys_json, secondary_mode, sort_order,
              budget_tokens, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            row.id,
            row.org_id,
            row.project_id,
            row.title,
            row.content,
            row.scope,
            row.constant,
            row.keys_json,
            row.secondary_keys_json,
            row.secondary_mode,
            row.sort_order,
            row.budget_tokens,
            row.created_by,
            row.created_at,
            row.updated_at,
          ],
        )
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.projectUpdate,
          targetType: 'project',
          targetId: projectId,
          metadata: { knowledgeEntryId: row.id, action: 'create', scope, constant },
          ip: clientIp(request),
        })
        return reply.code(201).send({ entry: rowToKnowledgeEntry(row) })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/projects/:projectId/knowledge/:entryId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (session.role !== 'owner' && session.role !== 'admin') {
          throw new ForbiddenError('only workspace owners and admins can manage project knowledge entries')
        }
        const projectId = requiredParam(request, 'projectId', 'projectId')
        const entryId = requiredParam(request, 'entryId', 'entryId')
        await requireOrgProject(db, session.org.id, projectId)
        const deleted = await db.run(
          `DELETE FROM project_knowledge_entries
            WHERE id = $1 AND org_id = $2 AND project_id = $3`,
          [entryId, session.org.id, projectId],
        )
        if (deleted === 0) throw new NotFoundError('knowledge entry not found')
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.projectUpdate,
          targetType: 'project',
          targetId: projectId,
          metadata: { knowledgeEntryId: entryId, action: 'delete' },
          ip: clientIp(request),
        })
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // ---- Slice 38: Hidden-from-context flag on messages ---------------------

  app.put(
    '/api/conversations/:id/messages/:messageId/hidden',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversationId = requiredParam(request, 'id', 'conversation id')
        const messageId = requiredParam(request, 'messageId', 'messageId')
        const conversation = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationId,
        )
        const body = asRecord(request.body)
        if (typeof body.hidden !== 'boolean') {
          throw new BadRequestError('hidden must be a boolean')
        }
        const hidden = body.hidden
        const updated = await db.run(
          `UPDATE messages
              SET hidden_from_context = $1
            WHERE id = $2
              AND conversation_id = $3
              AND EXISTS (
                SELECT 1 FROM conversations c
                 WHERE c.id = $3 AND c.org_id = $4 AND c.user_id = $5
              )`,
          [hidden ? 1 : 0, messageId, conversation.id, session.org.id, session.user.id],
        )
        if (updated === 0) throw new NotFoundError('message not found')
        await deps.acpSessionPool?.disposeForConversation(session.org.id, conversation.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.conversationMessageHidden,
          targetType: 'conversation',
          targetId: conversation.id,
          metadata: { messageId, hidden },
          ip: clientIp(request),
        })
        return reply.send({ ok: true, messageId, hiddenFromContext: hidden })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // ---- Slice 39: Inspectable rolling memory summaries ---------------------

  app.get('/api/memories/summaries', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rows = await db.all<MemorySummaryRow>(
        `SELECT id, org_id, user_id, version, content, source_from_message_id,
                source_to_message_id, frozen, edited_by_user, created_at
           FROM memory_summary_versions
          WHERE org_id = $1 AND user_id = $2
          ORDER BY version ASC`,
        [session.org.id, session.user.id],
      )
      return reply.send({ summaries: rows.map(rowToRollingSummary) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/memories/summaries', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      if (typeof body.content !== 'string') {
        throw new BadRequestError('content must be a string')
      }
      if (body.content.length > MAX_SUMMARY_CONTENT_LENGTH) {
        throw new BadRequestError(
          `content must be ${MAX_SUMMARY_CONTENT_LENGTH} characters or fewer`,
        )
      }
      if (body.unfreeze !== undefined && typeof body.unfreeze !== 'boolean') {
        throw new BadRequestError('unfreeze must be a boolean')
      }
      if (body.frozen !== undefined && typeof body.frozen !== 'boolean') {
        throw new BadRequestError('frozen must be a boolean')
      }
      if (
        body.sourceFromMessageId !== undefined &&
        typeof body.sourceFromMessageId !== 'string'
      ) {
        throw new BadRequestError('sourceFromMessageId must be a string')
      }
      if (body.sourceToMessageId !== undefined && typeof body.sourceToMessageId !== 'string') {
        throw new BadRequestError('sourceToMessageId must be a string')
      }

      const content = body.content
      const unfreeze = body.unfreeze
      const frozen = body.frozen
      const sourceFromMessageId = body.sourceFromMessageId
      const sourceToMessageId = body.sourceToMessageId

      let result:
        | {
            created: ReturnType<typeof rowToRollingSummary>
            summaries: Array<ReturnType<typeof rowToRollingSummary>>
          }
        | undefined
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          result = await withTransaction(db, async (tx) => {
            await tx.get<{ id: string }>('SELECT id FROM users WHERE id = $1 FOR UPDATE', [
              session.user.id,
            ])
            const existingRows = await tx.all<MemorySummaryRow>(
              `SELECT id, org_id, user_id, version, content, source_from_message_id,
                      source_to_message_id, frozen, edited_by_user, created_at
                 FROM memory_summary_versions
                WHERE org_id = $1 AND user_id = $2
                ORDER BY version ASC`,
              [session.org.id, session.user.id],
            )
            if (existingRows.length >= MAX_SUMMARY_VERSIONS_PER_USER) {
              throw new BadRequestError(
                `you have reached the maximum of ${MAX_SUMMARY_VERSIONS_PER_USER} memory summary versions`,
              )
            }
            const existingVersions = existingRows.map(rowToRollingSummary)
            let nextVersions: readonly RollingSummaryVersion[]
            try {
              nextVersions = applySummaryEdit(existingVersions, content, {
                ...(unfreeze !== undefined ? { unfreeze } : {}),
                ...(frozen !== undefined ? { frozen } : {}),
                ...(sourceFromMessageId !== undefined ? { sourceFromMessageId } : {}),
                ...(sourceToMessageId !== undefined ? { sourceToMessageId } : {}),
                editedByUser: true,
                ownerUserId: session.user.id,
                actorUserId: session.user.id,
                createdAt: nowIso(),
              })
            } catch (err) {
              if (err instanceof RollingSummaryFrozenError) {
                throw new ConflictError(err.message)
              }
              if (err instanceof MemoryScopeError) {
                throw new ForbiddenError(err.message)
              }
              throw err
            }

            const maxRow = await tx.get<{ max_version: number | string | null }>(
              `SELECT COALESCE(MAX(version), 0) AS max_version
                 FROM memory_summary_versions
                WHERE org_id = $1 AND user_id = $2`,
              [session.org.id, session.user.id],
            )
            const nextVersion = Number(maxRow?.max_version ?? 0) + 1
            const created = nextVersions[nextVersions.length - 1]!
            const row: MemorySummaryRow = {
              id: newId(),
              org_id: session.org.id,
              user_id: session.user.id,
              version: nextVersion,
              content: created.content,
              source_from_message_id: created.sourceFromMessageId,
              source_to_message_id: created.sourceToMessageId,
              frozen: created.frozen ? 1 : 0,
              edited_by_user: created.editedByUser ? 1 : 0,
              created_at: created.createdAt,
            }
            await tx.run(
              `INSERT INTO memory_summary_versions
                 (id, org_id, user_id, version, content, source_from_message_id,
                  source_to_message_id, frozen, edited_by_user, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
              [
                row.id,
                row.org_id,
                row.user_id,
                row.version,
                row.content,
                row.source_from_message_id,
                row.source_to_message_id,
                row.frozen,
                row.edited_by_user,
                row.created_at,
              ],
            )
            const createdSummary = rowToRollingSummary(row)
            return {
              created: createdSummary,
              summaries: [...existingVersions, createdSummary],
            }
          })
          break
        } catch (err) {
          if (isPgUniqueViolation(err) && attempt < 2) continue
          throw err
        }
      }
      return reply.code(201).send({
        summary: result!.created,
        summaries: result!.summaries,
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put(
    '/api/memories/summaries/:id/freeze',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const id = requiredParam(request, 'id', 'summary id')
        const body = asRecord(request.body)
        if (body.frozen !== undefined && typeof body.frozen !== 'boolean') {
          throw new BadRequestError('frozen must be a boolean')
        }
        const frozen = body.frozen ?? true
        const updated = await db.run(
          `UPDATE memory_summary_versions
              SET frozen = $1
            WHERE id = $2 AND org_id = $3 AND user_id = $4`,
          [frozen ? 1 : 0, id, session.org.id, session.user.id],
        )
        if (updated === 0) throw new NotFoundError('memory summary not found')
        const row = await db.get<MemorySummaryRow>(
          `SELECT id, org_id, user_id, version, content, source_from_message_id,
                  source_to_message_id, frozen, edited_by_user, created_at
             FROM memory_summary_versions
            WHERE id = $1 AND org_id = $2 AND user_id = $3`,
          [id, session.org.id, session.user.id],
        )
        if (!row) throw new NotFoundError('memory summary not found')
        return reply.send({ summary: rowToRollingSummary(row) })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/memories/summaries/:id',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const id = requiredParam(request, 'id', 'summary id')
        const deleted = await db.run(
          `DELETE FROM memory_summary_versions
            WHERE id = $1 AND org_id = $2 AND user_id = $3`,
          [id, session.org.id, session.user.id],
        )
        if (deleted === 0) throw new NotFoundError('memory summary not found')
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // ---- Slice 46: Saved assistants & safe import/export --------------------

  app.get('/api/assistants', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rows = await db.all<AssistantRow>(
        `SELECT id, org_id, owner_user_id, is_org_shared, name, description,
                instructions, human_notes, starter_prompts_json, tags_json,
                preferred_model, skills_json, mcp_servers_json, extra_json,
                last_used_at, created_at, updated_at
           FROM assistants
          WHERE org_id = $1 AND (owner_user_id = $2 OR is_org_shared = 1)
          ORDER BY updated_at DESC, id ASC`,
        [session.org.id, session.user.id],
      )
      return reply.send({ assistants: rows.map((row) => rowToAssistant(row, session.user.id)) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/assistants', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name) throw new BadRequestError('name is required')
      if (name.length > MAX_ASSISTANT_NAME_LENGTH) {
        throw new BadRequestError(`name must be ${MAX_ASSISTANT_NAME_LENGTH} characters or fewer`)
      }
      if (body.instructions !== undefined && typeof body.instructions !== 'string') {
        throw new BadRequestError('instructions must be a string')
      }
      const instructions = typeof body.instructions === 'string' ? body.instructions : ''
      if (instructions.length > MAX_ASSISTANT_INSTRUCTIONS_LENGTH) {
        throw new BadRequestError(
          `instructions must be ${MAX_ASSISTANT_INSTRUCTIONS_LENGTH} characters or fewer`,
        )
      }
      if (
        body.description !== undefined &&
        body.description !== null &&
        typeof body.description !== 'string'
      ) {
        throw new BadRequestError('description must be a string or null')
      }
      const description = typeof body.description === 'string' ? body.description : null
      if (description !== null && description.length > MAX_ASSISTANT_DESCRIPTION_LENGTH) {
        throw new BadRequestError(
          `description must be ${MAX_ASSISTANT_DESCRIPTION_LENGTH} characters or fewer`,
        )
      }
      if (
        body.humanNotes !== undefined &&
        body.humanNotes !== null &&
        typeof body.humanNotes !== 'string'
      ) {
        throw new BadRequestError('humanNotes must be a string or null')
      }
      const humanNotes = typeof body.humanNotes === 'string' ? body.humanNotes : null
      if (humanNotes !== null && humanNotes.length > MAX_ASSISTANT_HUMAN_NOTES_LENGTH) {
        throw new BadRequestError(
          `humanNotes must be ${MAX_ASSISTANT_HUMAN_NOTES_LENGTH} characters or fewer`,
        )
      }
      if (
        body.preferredModel !== undefined &&
        body.preferredModel !== null &&
        typeof body.preferredModel !== 'string'
      ) {
        throw new BadRequestError('preferredModel must be a string or null')
      }
      if (body.isOrgShared !== undefined && typeof body.isOrgShared !== 'boolean') {
        throw new BadRequestError('isOrgShared must be a boolean')
      }
      const isOrgShared = body.isOrgShared === true
      if (isOrgShared && session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError(
          'only workspace owners and admins can publish org-shared assistants',
        )
      }
      const starterPrompts = parseStringArray(body.starterPrompts, 'starterPrompts')
      const tags = parseStringArray(body.tags, 'tags')
      const skills = parseStringArray(body.skills, 'skills')
      const rawMcpServers = Array.isArray(body.mcpServers) ? body.mcpServers : []
      if (body.mcpServers !== undefined && !Array.isArray(body.mcpServers)) {
        throw new BadRequestError('mcpServers must be an array')
      }
      const rawExtra =
        body.extra && typeof body.extra === 'object' && !Array.isArray(body.extra)
          ? (body.extra as Record<string, unknown>)
          : {}
      // Strip private/credential fields recursively before persisting (#80).
      const { mcpServers, extra } = sanitizeAssistantExtraAndMcp(
        rawMcpServers as AssistantMcpServerRef[],
        rawExtra,
      )

      const now = nowIso()
      const row: AssistantRow = {
        id: newId(),
        org_id: session.org.id,
        owner_user_id: session.user.id,
        is_org_shared: isOrgShared ? 1 : 0,
        name,
        description,
        instructions,
        human_notes: humanNotes,
        starter_prompts_json: JSON.stringify(starterPrompts),
        tags_json: JSON.stringify(tags),
        preferred_model: typeof body.preferredModel === 'string' ? body.preferredModel : null,
        skills_json: JSON.stringify(skills),
        mcp_servers_json: JSON.stringify(mcpServers),
        extra_json: JSON.stringify(extra),
        last_used_at: null,
        created_at: now,
        updated_at: now,
      }
      await withTransaction(db, async (tx) => {
        if (isOrgShared) {
          await tx.get<{ id: string }>('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [
            session.org.id,
          ])
          const countRow = await tx.get<{ cnt: number | string }>(
            'SELECT COUNT(*) AS cnt FROM assistants WHERE org_id = $1 AND is_org_shared = 1',
            [session.org.id],
          )
          if (Number(countRow?.cnt ?? 0) >= MAX_ORG_SHARED_ASSISTANTS_PER_ORG) {
            throw new BadRequestError(
              `workspace has reached the maximum of ${MAX_ORG_SHARED_ASSISTANTS_PER_ORG} org-shared assistants`,
            )
          }
        } else {
          await tx.get<{ id: string }>('SELECT id FROM users WHERE id = $1 FOR UPDATE', [
            session.user.id,
          ])
          const countRow = await tx.get<{ cnt: number | string }>(
            'SELECT COUNT(*) AS cnt FROM assistants WHERE org_id = $1 AND owner_user_id = $2 AND is_org_shared = 0',
            [session.org.id, session.user.id],
          )
          if (Number(countRow?.cnt ?? 0) >= MAX_PERSONAL_ASSISTANTS_PER_USER) {
            throw new BadRequestError(
              `you have reached the maximum of ${MAX_PERSONAL_ASSISTANTS_PER_USER} personal assistants`,
            )
          }
        }
        await tx.run(
          `INSERT INTO assistants
             (id, org_id, owner_user_id, is_org_shared, name, description,
              instructions, human_notes, starter_prompts_json, tags_json,
              preferred_model, skills_json, mcp_servers_json, extra_json,
              last_used_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
          [
            row.id,
            row.org_id,
            row.owner_user_id,
            row.is_org_shared,
            row.name,
            row.description,
            row.instructions,
            row.human_notes,
            row.starter_prompts_json,
            row.tags_json,
            row.preferred_model,
            row.skills_json,
            row.mcp_servers_json,
            row.extra_json,
            row.last_used_at,
            row.created_at,
            row.updated_at,
          ],
        )
      })
      return reply.code(201).send({ assistant: rowToAssistant(row, session.user.id) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/assistants/:id/export', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const id = requiredParam(request, 'id', 'assistant id')
      const row = await db.get<AssistantRow>(
        `SELECT id, org_id, owner_user_id, is_org_shared, name, description,
                instructions, human_notes, starter_prompts_json, tags_json,
                preferred_model, skills_json, mcp_servers_json, extra_json,
                last_used_at, created_at, updated_at
           FROM assistants
          WHERE id = $1 AND org_id = $2 AND (owner_user_id = $3 OR is_org_shared = 1)`,
        [id, session.org.id, session.user.id],
      )
      if (!row) throw new NotFoundError('assistant not found')

      const extra = parseJsonObject(row.extra_json)
      const rawBundle: AssistantBundle = {
        ...extra,
        version: ASSISTANT_BUNDLE_VERSION,
        ownerUserId: row.owner_user_id,
        name: row.name,
        ...(row.description !== null ? { description: row.description } : {}),
        instructions: row.instructions,
        ...(row.owner_user_id === session.user.id && row.human_notes !== null
          ? { humanNotes: row.human_notes }
          : {}),
        starterPrompts: parseJsonArray<string>(row.starter_prompts_json),
        tags: parseJsonArray<string>(row.tags_json),
        ...(row.last_used_at !== null ? { lastUsedAt: row.last_used_at } : {}),
        ...(row.preferred_model !== null ? { preferredModel: row.preferred_model } : {}),
        skills: parseJsonArray<string>(row.skills_json),
        mcpServers: parseJsonArray<AssistantMcpServerRef>(row.mcp_servers_json),
      }
      return reply.send({ bundle: exportAssistantBundle(rawBundle) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    '/api/assistants/import/preview',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        await requireSession(db, request)
        const body = asRecord(request.body)
        let rawJson: string
        if (typeof body.rawJson === 'string') {
          rawJson = body.rawJson
        } else if (body.bundle !== undefined) {
          rawJson = JSON.stringify(body.bundle)
        } else {
          throw new BadRequestError('rawJson string or bundle object is required')
        }
        return reply.send(previewAssistantImport(rawJson))
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete('/api/assistants/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const id = requiredParam(request, 'id', 'assistant id')
      const isAdmin = session.role === 'owner' || session.role === 'admin'
      const deleted = isAdmin
        ? await db.run(
            `DELETE FROM assistants
              WHERE id = $1 AND org_id = $2 AND (owner_user_id = $3 OR is_org_shared = 1)`,
            [id, session.org.id, session.user.id],
          )
        : await db.run(
            `DELETE FROM assistants
              WHERE id = $1 AND org_id = $2 AND owner_user_id = $3 AND is_org_shared = 0`,
            [id, session.org.id, session.user.id],
          )
      if (deleted === 0) throw new NotFoundError('assistant not found')
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
