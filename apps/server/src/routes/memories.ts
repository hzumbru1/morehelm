/**
 * Cross-chat memory HTTP routes.
 *
 * Strictly per-user within the active org (`org_id = session.org.id AND
 * user_id = session.user.id`): a user can view, create, edit, mute, and clear
 * only their own memories; another member of the same org receives `404`.
 * Audit metadata records only ids, categories, and counts — never raw memory
 * text.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  MAX_MEMORIES_PER_USER,
  type MemoryListResponse,
  type MemorySettings,
} from '@morehelm/shared'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { newId, nowIso, type Db } from '../db.js'
import {
  getMemorySettings,
  listUserMemories,
  parseMemoryCategory,
  parseMemoryContent,
  rowToUserMemory,
  updateMemorySettings,
  type UserMemoryRow,
} from '../memories.js'
import { BadRequestError, NotFoundError, requireSession, sendError } from '../tenancy.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function memoryIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: unknown } | undefined
  if (typeof params?.id !== 'string' || !params.id.trim()) {
    throw new BadRequestError('memory id is required')
  }
  return params.id.trim()
}

async function requireOwnedMemory(
  db: Db,
  orgId: string,
  userId: string,
  id: string,
): Promise<UserMemoryRow> {
  const row = await db.get<UserMemoryRow>(
    `SELECT id, org_id, user_id, content, category, source, source_conversation_id, enabled, created_at, updated_at
       FROM user_memories
      WHERE id = $1 AND org_id = $2 AND user_id = $3`,
    [id, orgId, userId],
  )
  if (!row) throw new NotFoundError('memory not found')
  return row
}

export function registerMemoryRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/memories', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const [settings, memories] = await Promise.all([
        getMemorySettings(db, session.org.id, session.user.id),
        listUserMemories(db, session.org.id, session.user.id),
      ])
      return reply.send({ ...settings, memories } satisfies MemoryListResponse)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/memories', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      const content = parseMemoryContent(body.content)
      const category = parseMemoryCategory(body.category, 'fact')
      let enabled = true
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') {
          throw new BadRequestError('enabled must be a boolean')
        }
        enabled = body.enabled
      }

      // Unanswered suggestions (see isPendingMemory) must not use up the person's own room.
      const countRow = await db.get<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM user_memories
          WHERE org_id = $1 AND user_id = $2
            AND NOT (source = 'assistant' AND enabled = 0 AND created_at = updated_at)`,
        [session.org.id, session.user.id],
      )
      if (Number(countRow?.n ?? 0) >= MAX_MEMORIES_PER_USER) {
        throw new BadRequestError(
          `memory limit reached (${MAX_MEMORIES_PER_USER}); delete an existing entry first`,
        )
      }

      const now = nowIso()
      const row: UserMemoryRow = {
        id: newId(),
        org_id: session.org.id,
        user_id: session.user.id,
        content,
        category,
        source: 'user',
        source_conversation_id: null,
        enabled: enabled ? 1 : 0,
        created_at: now,
        updated_at: now,
      }
      await db.run(
        `INSERT INTO user_memories
           (id, org_id, user_id, content, category, source, source_conversation_id, enabled, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          row.id,
          row.org_id,
          row.user_id,
          row.content,
          row.category,
          row.source,
          row.source_conversation_id,
          row.enabled,
          row.created_at,
          row.updated_at,
        ],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.memoryCreate,
        targetType: 'memory',
        targetId: row.id,
        metadata: { category, source: 'user' },
        ip: clientIp(request),
      })
      return reply.send(rowToUserMemory(row))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.patch('/api/memories/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const existing = await requireOwnedMemory(
        db,
        session.org.id,
        session.user.id,
        memoryIdParam(request),
      )
      const body = asRecord(request.body)
      const hasContent = Object.prototype.hasOwnProperty.call(body, 'content')
      const hasCategory = Object.prototype.hasOwnProperty.call(body, 'category')
      const hasEnabled = Object.prototype.hasOwnProperty.call(body, 'enabled')
      if (!hasContent && !hasCategory && !hasEnabled) {
        throw new BadRequestError('content, category, or enabled is required')
      }

      const content = hasContent ? parseMemoryContent(body.content) : existing.content
      const category = hasCategory
        ? parseMemoryCategory(body.category)
        : parseMemoryCategory(existing.category, 'fact')
      let enabled = existing.enabled === 1
      if (hasEnabled) {
        if (typeof body.enabled !== 'boolean') {
          throw new BadRequestError('enabled must be a boolean')
        }
        enabled = body.enabled
      }

      const now = nowIso()
      await db.run(
        `UPDATE user_memories
            SET content = $1, category = $2, enabled = $3, updated_at = $4
          WHERE id = $5 AND org_id = $6 AND user_id = $7`,
        [content, category, enabled ? 1 : 0, now, existing.id, session.org.id, session.user.id],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.memoryUpdate,
        targetType: 'memory',
        targetId: existing.id,
        metadata: {
          category,
          enabled,
          contentChanged: content !== existing.content,
        },
        ip: clientIp(request),
      })
      return reply.send(
        rowToUserMemory({
          ...existing,
          content,
          category,
          enabled: enabled ? 1 : 0,
          updated_at: now,
        }),
      )
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/memories/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const existing = await requireOwnedMemory(
        db,
        session.org.id,
        session.user.id,
        memoryIdParam(request),
      )
      await db.run('DELETE FROM user_memories WHERE id = $1 AND org_id = $2 AND user_id = $3', [
        existing.id,
        session.org.id,
        session.user.id,
      ])
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.memoryDelete,
        targetType: 'memory',
        targetId: existing.id,
        metadata: { category: existing.category },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, id: existing.id })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/memories', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const deleted = await db.run('DELETE FROM user_memories WHERE org_id = $1 AND user_id = $2', [
        session.org.id,
        session.user.id,
      ])
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.memoryClear,
        targetType: 'memory',
        targetId: null,
        metadata: { deleted },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, deleted })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/memories/settings', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      const patch: Partial<MemorySettings> = {}
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') {
          throw new BadRequestError('enabled must be a boolean')
        }
        patch.enabled = body.enabled
      }
      if (body.autoExtract !== undefined) {
        if (typeof body.autoExtract !== 'boolean') {
          throw new BadRequestError('autoExtract must be a boolean')
        }
        patch.autoExtract = body.autoExtract
      }
      if (body.requireApproval !== undefined) {
        if (typeof body.requireApproval !== 'boolean') {
          throw new BadRequestError('requireApproval must be a boolean')
        }
        patch.requireApproval = body.requireApproval
      }
      if (
        patch.enabled === undefined &&
        patch.autoExtract === undefined &&
        patch.requireApproval === undefined
      ) {
        throw new BadRequestError('enabled, autoExtract, or requireApproval is required')
      }
      const next = await updateMemorySettings(db, session.org.id, session.user.id, patch)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.memorySettingsUpdate,
        targetType: 'user',
        targetId: session.user.id,
        metadata: {
          enabled: next.enabled,
          autoExtract: next.autoExtract,
          requireApproval: next.requireApproval ?? false,
        },
        ip: clientIp(request),
      })
      return reply.send(next)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
