/**
 * Saved prompt routes: the prompt library (see docs/prompt-library.md).
 *
 *   GET    /api/prompts                                   → SavedPrompt[] (own user prompts)
 *   POST   /api/prompts                                   → SavedPrompt
 *   PATCH  /api/prompts/:id                               → SavedPrompt
 *   DELETE /api/prompts/:id                               → { ok: true }
 *   GET    /api/projects/:id/prompts                      → SavedPrompt[]
 *   POST   /api/projects/:id/prompts                      → SavedPrompt
 *   PATCH  /api/projects/:id/prompts/:promptId            → SavedPrompt
 *   DELETE /api/projects/:id/prompts/:promptId            → { ok: true }
 *   GET    /api/conversations/:id/available-prompts       → { prompts: SavedPrompt[] }
 *
 * Tenancy:
 *  - User prompts are private to their owner (org + user scoped): another
 *    user — even an org admin in the same org — gets a 404 for them,
 *    exactly like scheduled tasks and notifications.
 *  - Project prompts follow project-access.ts: anyone who can use the
 *    project may list them, and changing them needs `edit`.
 *  - The combined available-prompts read is keyed on the conversation
 *    (org-scoped lookup, 404 when foreign): it returns the caller's own
 *    user prompts plus, when the conversation belongs to a project the
 *    caller can use, that project's prompts. It never returns another user's prompts.
 *
 * Names are slash-command triggers: 1–64 chars matching
 * `[A-Za-z0-9][A-Za-z0-9_-]*`, unique case-insensitively per owner (user
 * scope) or per project (project scope); a clash is a 409. Audit rows
 * carry the name and scope only — never the prompt body.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  MAX_SAVED_PROMPT_BODY_LENGTH,
  MAX_SAVED_PROMPT_DESCRIPTION_LENGTH,
  MAX_SAVED_PROMPT_NAME_LENGTH,
  isValidSavedPromptName,
  type SavedPrompt,
} from '@morehelm/shared'
import type { Db } from '../db.js'
import { newId, nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import { findProjectRow, projectIdParam, requireProjectRow } from './projects.js'
import { requireVisibleConversationRow } from './conversations.js'

interface SavedPromptRow {
  id: string
  org_id: string
  user_id: string | null
  project_id: string | null
  name: string
  body: string
  description: string | null
  created_at: string
  updated_at: string
}

const PROMPT_SELECT = `id, org_id, user_id, project_id, name, body, description, created_at, updated_at`

export function rowToSavedPrompt(row: SavedPromptRow): SavedPrompt {
  const prompt: SavedPrompt = {
    id: row.id,
    orgId: row.org_id,
    scope: row.project_id ? 'project' : 'user',
    name: row.name,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.user_id) prompt.userId = row.user_id
  if (row.project_id) prompt.projectId = row.project_id
  if (row.description) prompt.description = row.description
  return prompt
}

export function registerPromptRoutes(app: FastifyInstance, db: Db): void {
  /* ------------------------------------------------------ user scope -- */

  app.get('/api/prompts', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rows = await db.all<SavedPromptRow>(
        `SELECT ${PROMPT_SELECT} FROM saved_prompts
          WHERE org_id = $1 AND user_id = $2 AND project_id IS NULL
          ORDER BY name ASC, ctid ASC`,
        [session.org.id, session.user.id],
      )
      return reply.send(rows.map(rowToSavedPrompt))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/prompts', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      const name = parsePromptName(body.name)
      const text = parsePromptBody(body.body)
      const description = parsePromptDescription(body.description)
      await assertUserPromptNameFree(db, session.org.id, session.user.id, name, null)

      const now = nowIso()
      const row: SavedPromptRow = {
        id: newId(),
        org_id: session.org.id,
        user_id: session.user.id,
        project_id: null,
        name,
        body: text,
        description,
        created_at: now,
        updated_at: now,
      }
      await insertPrompt(db, row)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.savedPromptCreate,
        targetType: 'saved_prompt',
        targetId: row.id,
        metadata: { name, scope: 'user' },
        ip: clientIp(request),
      })
      return reply.send(rowToSavedPrompt(row))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.patch('/api/prompts/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireUserPromptRow(db, session.org.id, session.user.id, promptIdParam(request))
      const updated = await applyPromptPatch(db, row, asRecord(request.body))
      if (updated !== row) {
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.savedPromptUpdate,
          targetType: 'saved_prompt',
          targetId: row.id,
          metadata: { name: updated.name, scope: 'user' },
          ip: clientIp(request),
        })
      }
      return reply.send(rowToSavedPrompt(updated))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/prompts/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireUserPromptRow(db, session.org.id, session.user.id, promptIdParam(request))
      await db.run('DELETE FROM saved_prompts WHERE id = $1 AND org_id = $2 AND user_id = $3', [
        row.id,
        session.org.id,
        session.user.id,
      ])
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.savedPromptDelete,
        targetType: 'saved_prompt',
        targetId: row.id,
        metadata: { name: row.name, scope: 'user' },
        ip: clientIp(request),
      })
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /* --------------------------------------------------- project scope -- */

  app.get('/api/projects/:id/prompts', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const project = await requireProjectRow(db, session.org.id, projectIdParam(request), session.user.id)
      const rows = await db.all<SavedPromptRow>(
        `SELECT ${PROMPT_SELECT} FROM saved_prompts
          WHERE org_id = $1 AND project_id = $2
          ORDER BY name ASC, ctid ASC`,
        [session.org.id, project.id],
      )
      return reply.send(rows.map(rowToSavedPrompt))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/projects/:id/prompts', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const project = await requireProjectRow(db, session.org.id, projectIdParam(request), session.user.id, 'edit')
      const body = asRecord(request.body)
      const name = parsePromptName(body.name)
      const text = parsePromptBody(body.body)
      const description = parsePromptDescription(body.description)
      await assertProjectPromptNameFree(db, project.id, name, null)

      const now = nowIso()
      const row: SavedPromptRow = {
        id: newId(),
        org_id: session.org.id,
        user_id: null,
        project_id: project.id,
        name,
        body: text,
        description,
        created_at: now,
        updated_at: now,
      }
      await insertPrompt(db, row)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.savedPromptCreate,
        targetType: 'saved_prompt',
        targetId: row.id,
        metadata: { name, scope: 'project', projectId: project.id },
        ip: clientIp(request),
      })
      return reply.send(rowToSavedPrompt(row))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.patch<{ Params: { id: string; promptId: string } }>(
    '/api/projects/:id/prompts/:promptId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const project = await requireProjectRow(db, session.org.id, projectIdParam(request), session.user.id, 'edit')
        const row = await requireProjectPromptRow(db, project.id, promptParam(request))
        const updated = await applyPromptPatch(db, row, asRecord(request.body))
        if (updated !== row) {
          await writeAudit(db, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.savedPromptUpdate,
            targetType: 'saved_prompt',
            targetId: row.id,
            metadata: { name: updated.name, scope: 'project', projectId: project.id },
            ip: clientIp(request),
          })
        }
        return reply.send(rowToSavedPrompt(updated))
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete<{ Params: { id: string; promptId: string } }>(
    '/api/projects/:id/prompts/:promptId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const project = await requireProjectRow(db, session.org.id, projectIdParam(request), session.user.id, 'edit')
        const row = await requireProjectPromptRow(db, project.id, promptParam(request))
        await db.run('DELETE FROM saved_prompts WHERE id = $1 AND project_id = $2', [row.id, project.id])
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.savedPromptDelete,
          targetType: 'saved_prompt',
          targetId: row.id,
          metadata: { name: row.name, scope: 'project', projectId: project.id },
          ip: clientIp(request),
        })
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /* ------------------------------------------- combined composer read -- */

  app.get('/api/conversations/:id/available-prompts', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const conversation = await requireVisibleConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      const project = conversation.project_id
        ? await findProjectRow(db, session.org.id, conversation.project_id, session.user.id)
        : null
      const rows = await db.all<SavedPromptRow>(
        `SELECT ${PROMPT_SELECT} FROM saved_prompts
          WHERE org_id = $1
            AND ((user_id = $2 AND project_id IS NULL) OR ($3::text IS NOT NULL AND project_id = $3))
          ORDER BY (project_id IS NOT NULL) ASC, name ASC, ctid ASC`,
        [session.org.id, session.user.id, project?.id ?? null],
      )
      return reply.send({ prompts: rows.map(rowToSavedPrompt) })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/* --------------------------------------------------------------------- */
/* Lookups                                                                */
/* --------------------------------------------------------------------- */

/** Owner-scoped lookup; another user's prompt is indistinguishable from missing. */
async function requireUserPromptRow(
  db: Db,
  orgId: string,
  userId: string,
  promptId: string,
): Promise<SavedPromptRow> {
  const row = await db.get<SavedPromptRow>(
    `SELECT ${PROMPT_SELECT} FROM saved_prompts
      WHERE id = $1 AND org_id = $2 AND user_id = $3 AND project_id IS NULL`,
    [promptId, orgId, userId],
  )
  if (!row) throw new NotFoundError('prompt not found')
  return row
}

/** Project-scoped lookup; a prompt of another project is a 404 here. */
async function requireProjectPromptRow(
  db: Db,
  projectId: string,
  promptId: string,
): Promise<SavedPromptRow> {
  const row = await db.get<SavedPromptRow>(
    `SELECT ${PROMPT_SELECT} FROM saved_prompts WHERE id = $1 AND project_id = $2`,
    [promptId, projectId],
  )
  if (!row) throw new NotFoundError('prompt not found')
  return row
}

async function assertUserPromptNameFree(
  db: Db,
  orgId: string,
  userId: string,
  name: string,
  excludeId: string | null,
): Promise<void> {
  const row = await db.get<{ id: string }>(
    `SELECT id FROM saved_prompts
      WHERE org_id = $1 AND user_id = $2 AND project_id IS NULL AND lower(name) = lower($3)
        AND ($4::text IS NULL OR id <> $4)`,
    [orgId, userId, name, excludeId],
  )
  if (row) throw new ConflictError(`a prompt named "${name}" already exists`)
}

async function assertProjectPromptNameFree(
  db: Db,
  projectId: string,
  name: string,
  excludeId: string | null,
): Promise<void> {
  const row = await db.get<{ id: string }>(
    `SELECT id FROM saved_prompts
      WHERE project_id = $1 AND lower(name) = lower($2)
        AND ($3::text IS NULL OR id <> $3)`,
    [projectId, name, excludeId],
  )
  if (row) throw new ConflictError(`a prompt named "${name}" already exists in this project`)
}

async function insertPrompt(db: Db, row: SavedPromptRow): Promise<void> {
  try {
    await db.run(
      `INSERT INTO saved_prompts (id, org_id, user_id, project_id, name, body, description, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [row.id, row.org_id, row.user_id, row.project_id, row.name, row.body, row.description, row.created_at, row.updated_at],
    )
  } catch (err) {
    // The partial unique indexes are the backstop for a race between the
    // pre-check and the insert; report the same 409 the pre-check gives.
    if (isUniqueViolation(err)) {
      throw new ConflictError(`a prompt named "${row.name}" already exists`)
    }
    throw err
  }
}

/**
 * Shared PATCH logic for both scopes: any of name/body/description may be
 * present; `null` (or an empty string) clears the description. Returns the
 * original row object when nothing changed, a fresh row otherwise.
 */
async function applyPromptPatch(
  db: Db,
  row: SavedPromptRow,
  body: Record<string, unknown>,
): Promise<SavedPromptRow> {
  const hasName = Object.prototype.hasOwnProperty.call(body, 'name')
  const hasBody = Object.prototype.hasOwnProperty.call(body, 'body')
  const hasDescription = Object.prototype.hasOwnProperty.call(body, 'description')
  if (!hasName && !hasBody && !hasDescription) {
    throw new BadRequestError('name, body or description is required')
  }
  const name = hasName ? parsePromptName(body.name) : row.name
  const text = hasBody ? parsePromptBody(body.body) : row.body
  const description = hasDescription ? parsePromptDescription(body.description) : row.description
  if (name === row.name && text === row.body && description === row.description) return row

  if (name !== row.name) {
    if (row.project_id) await assertProjectPromptNameFree(db, row.project_id, name, row.id)
    else if (row.user_id) await assertUserPromptNameFree(db, row.org_id, row.user_id, name, row.id)
  }
  const updated: SavedPromptRow = { ...row, name, body: text, description, updated_at: nowIso() }
  try {
    await db.run(
      'UPDATE saved_prompts SET name = $1, body = $2, description = $3, updated_at = $4 WHERE id = $5',
      [updated.name, updated.body, updated.description, updated.updated_at, row.id],
    )
  } catch (err) {
    if (isUniqueViolation(err)) throw new ConflictError(`a prompt named "${name}" already exists`)
    throw err
  }
  return updated
}

function isUniqueViolation(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /unique|duplicate/i.test(message)
}

/* --------------------------------------------------------------------- */
/* Parsing                                                                */
/* --------------------------------------------------------------------- */

/** Prompt name: the slash-command trigger. Trimmed, pattern-checked. */
function parsePromptName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestError('name is required')
  }
  const name = value.trim()
  if (name.length > MAX_SAVED_PROMPT_NAME_LENGTH || !isValidSavedPromptName(name)) {
    throw new BadRequestError(
      `name must be 1-${MAX_SAVED_PROMPT_NAME_LENGTH} characters: letters, digits, "-" or "_", starting with a letter or digit`,
    )
  }
  return name
}

/** Prompt body: required, non-blank, within the length limit. Stored trimmed of outer whitespace only at the edges the user typed — kept verbatim otherwise. */
function parsePromptBody(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestError('body is required')
  }
  if (value.length > MAX_SAVED_PROMPT_BODY_LENGTH) {
    throw new BadRequestError(`body must be ${MAX_SAVED_PROMPT_BODY_LENGTH} characters or fewer`)
  }
  return value
}

/** Optional description: absent/`null`/empty means unset (null). */
function parsePromptDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new BadRequestError('description must be a string')
  const text = value.trim()
  if (text.length === 0) return null
  if (text.length > MAX_SAVED_PROMPT_DESCRIPTION_LENGTH) {
    throw new BadRequestError(`description must be ${MAX_SAVED_PROMPT_DESCRIPTION_LENGTH} characters or fewer`)
  }
  return text
}

function promptIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: string } | undefined
  const id = params?.id
  if (typeof id !== 'string' || id.length === 0) throw new BadRequestError('prompt id is required')
  return id
}

function promptParam(request: FastifyRequest): string {
  const params = request.params as { promptId?: string } | undefined
  const id = params?.promptId
  if (typeof id !== 'string' || id.length === 0) throw new BadRequestError('prompt id is required')
  return id
}

function conversationIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: string } | undefined
  const id = params?.id
  if (typeof id !== 'string' || id.length === 0) throw new BadRequestError('conversation id is required')
  return id
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
