/**
 * Per-chat tool search route (Slice 31).
 *
 * `POST /api/conversations/:id/tools/search` — creator-only; searches the
 * caller's own Activepieces discovered tools (and org MCP server names) under
 * strict context budgeting and Plan-mode read-only enforcement. Never returns
 * secrets, tokens, or another user's tools.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  searchAndBudgetTools,
  type SearchableTool,
} from '@overseeker/shared'
import type { Db } from '../db.js'
import { NotFoundError, requireSession, sendError } from '../tenancy.js'
import {
  loadUserActivepiecesConnectionRow,
  rowToUserConnection,
} from '../activepieces.js'
import { requireVisibleConversationRow } from './conversations.js'

function convIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: string }
  return typeof params.id === 'string' ? params.id : ''
}

export function registerToolSearchRoutes(app: FastifyInstance, db: Db): void {
  app.post(
    '/api/conversations/:id/tools/search',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireVisibleConversationRow(
          db,
          session.org.id,
          session.user.id,
          convIdParam(request),
        )
        if (conversation.user_id !== session.user.id) {
          throw new NotFoundError('conversation not found')
        }

        const body =
          request.body && typeof request.body === 'object' && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>)
            : {}
        const query = typeof body.query === 'string' ? body.query.slice(0, 200) : ''
        const servedWindowTokens =
          typeof body.servedWindowTokens === 'number' && Number.isFinite(body.servedWindowTokens)
            ? body.servedWindowTokens
            : null
        const budgetTokens =
          typeof body.budgetTokens === 'number' && Number.isFinite(body.budgetTokens)
            ? body.budgetTokens
            : null
        const previouslyUsedNames = Array.isArray(body.previouslyUsedNames)
          ? body.previouslyUsedNames.filter((x): x is string => typeof x === 'string').slice(0, 50)
          : []
        const requestedReadOnly = body.readOnly === true
        // Plan mode ALWAYS enforces read-only tool search (fail-closed).
        const readOnly = conversation.plan_mode === 1 || requestedReadOnly

        const connRow = await loadUserActivepiecesConnectionRow(db, session.org.id, session.user.id)
        const conn = rowToUserConnection(connRow)
        const tools: SearchableTool[] = conn.tools.map((tool) => ({
          name: tool.name,
          source: 'activepieces',
          access: tool.access,
          ...(tool.description ? { description: tool.description } : {}),
          enabled: true,
        }))

        const result = searchAndBudgetTools(tools, query, {
          readOnly,
          servedWindowTokens,
          budgetTokens,
          previouslyUsedNames,
        })
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}
