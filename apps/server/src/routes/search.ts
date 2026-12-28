/**
 * Chat search: `GET /api/search?q=<query>&limit=<n>`.
 *
 * Postgres full-text search across conversations, messages and projects
 * (see docs/chat-search.md):
 *
 * - The indexed text lives in STORED generated `search_vector` columns
 *   (schema v16, see db.ts): Postgres maintains them on every insert and
 *   update, so there is no trigger or application code to keep in sync,
 *   and the same DDL works on `pg` and on PGlite (both are Postgres).
 *   GIN indexes over the columns make the `@@` filter fast.
 * - User input is parsed only with `websearch_to_tsquery`, which accepts
 *   web-style syntax (quoted phrases, `-exclude`, `or`) and never raises
 *   a syntax error on arbitrary text — punctuation-only input parses to
 *   an empty tsquery, which matches nothing. Raw `to_tsquery` is never
 *   applied to user input.
 * - Results are ranked with `ts_rank` and carry a `ts_headline` snippet
 *   whose matches are wrapped in `<mark>…</mark>`. The snippet is data,
 *   not HTML: the web client splits on those markers and renders text
 *   nodes, so message content can never inject markup.
 * - Tenancy: every query filters on `org_id = ANY($orgIds)` where
 *   `$orgIds` is *every* org the caller belongs to (the Mission Control
 *   tenancy model in routes/activity.ts — search spans the user's
 *   workspaces, not just the session's primary org). Snippets and counts
 *   come from the same filtered queries, so another org's content cannot
 *   leak through a headline, a title, or a total.
 *
 * Empty/short queries are not an error: a query under
 * {@link MIN_SEARCH_QUERY_LENGTH} characters (after trimming) returns
 * `{ query, hits: [], total: 0 }` with 200, so the UI can show its
 * "keep typing" state without special-casing a 400.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { SearchHit, SearchResponse } from '@morehelm/shared'
import type { Db } from '../db.js'
import { loadProjectAccess } from '../project-access.js'
import { requireSession, sendError } from '../tenancy.js'

/** Shortest query that is actually searched (shorter input returns no hits). */
export const MIN_SEARCH_QUERY_LENGTH = 2
/** Longest query accepted; longer input is truncated before parsing. */
export const MAX_SEARCH_QUERY_LENGTH = 200
/** Default page size when `limit` is absent or unparsable. */
export const DEFAULT_SEARCH_LIMIT = 30
/** Hard cap on hits returned (per kind, before the merged trim). */
export const MAX_SEARCH_LIMIT = 50

const HEADLINE_OPTIONS =
  'StartSel=<mark>, StopSel=</mark>, MaxWords=40, MinWords=15, ShortWord=3, MaxFragments=2, FragmentDelimiter= … '

/**
 * A message without its memory suggestions, as every view shows it. The first
 * quantifier is lazy because PostgreSQL lets it decide for the whole pattern.
 */
const VISIBLE_CONTENT = `CASE WHEN m.role = 'assistant' AND m.content ILIKE '%memory%'
  THEN regexp_replace(m.content, E'(^|\\n)[ \\t]{0,3}?\`{3,}[ \\t]*memory[ \\t\\r]*\\n.*?(\\n[ \\t]{0,3}\`{3,}[ \\t\\r]*(?=\\n|$)|$)', '', 'gi')
  ELSE m.content END`

interface MessageHitRow {
  message_id: string
  conversation_id: string
  conversation_title: string
  org_id: string
  org_name: string | null
  role: string
  snippet: string
  rank: number | string
  created_at: string
}

interface ConversationHitRow {
  conversation_id: string
  conversation_title: string
  org_id: string
  org_name: string | null
  snippet: string
  rank: number | string
  updated_at: string
}

interface ProjectHitRow {
  project_id: string
  project_name: string
  org_id: string
  org_name: string | null
  snippet: string
  rank: number | string
  updated_at: string
}

export function registerSearchRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/search', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const query = searchQueryParam(request.query)
      const limit = searchLimitParam(request.query)

      if (query.length < MIN_SEARCH_QUERY_LENGTH) {
        return reply.send({ query, hits: [], total: 0 } satisfies SearchResponse)
      }

      const orgIds = await userOrgIds(db, session.user.id)
      if (orgIds.length === 0) {
        return reply.send({ query, hits: [], total: 0 } satisfies SearchResponse)
      }

      const projectIds = [...(await loadProjectAccess(db, session.user.id)).keys()]
      const [messageRows, conversationRows, projectRows] = await Promise.all([
        db.all<MessageHitRow>(
          `SELECT m.id AS message_id, m.conversation_id, c.title AS conversation_title,
                  c.org_id, o.name AS org_name, m.role,
                  ts_headline('english', ${VISIBLE_CONTENT},
                    websearch_to_tsquery('english', $2), $3) AS snippet,
                  ts_rank(m.search_vector, websearch_to_tsquery('english', $2)) AS rank,
                  m.created_at
             FROM messages m
             JOIN conversations c ON c.id = m.conversation_id
             LEFT JOIN orgs o ON o.id = c.org_id
            WHERE c.org_id = ANY($1)
              AND m.hidden_from_context = 0
              AND m.search_vector @@ websearch_to_tsquery('english', $2)
              AND (m.content NOT ILIKE '%memory%'
                   OR to_tsvector('english', ${VISIBLE_CONTENT}) @@ websearch_to_tsquery('english', $2))
              AND (c.user_id = $5 OR EXISTS (
                    SELECT 1 FROM conversation_shares s
                     WHERE s.conversation_id = c.id AND s.shared_with_user_id = $5))
            ORDER BY rank DESC, m.created_at DESC
            LIMIT $4`,
          [orgIds, query, HEADLINE_OPTIONS, limit, session.user.id],
        ),
        db.all<ConversationHitRow>(
          `SELECT c.id AS conversation_id, c.title AS conversation_title,
                  c.org_id, o.name AS org_name,
                  ts_headline('english', c.title,
                    websearch_to_tsquery('english', $2), $3) AS snippet,
                  GREATEST(ts_rank(c.search_vector, websearch_to_tsquery('english', $2)), 0.1) AS rank,
                  c.updated_at
             FROM conversations c
             LEFT JOIN orgs o ON o.id = c.org_id
            WHERE c.org_id = ANY($1)
              AND (c.search_vector @@ websearch_to_tsquery('english', $2) OR c.title ILIKE $6)
              AND (c.user_id = $5 OR EXISTS (
                    SELECT 1 FROM conversation_shares s
                     WHERE s.conversation_id = c.id AND s.shared_with_user_id = $5))
            ORDER BY rank DESC, c.updated_at DESC
            LIMIT $4`,
          // Part of a word finds a title too; wildcards typed by the person are literal.
          [orgIds, query, HEADLINE_OPTIONS, limit, session.user.id, `%${query.replace(/[\\%_]/g, '\\$&')}%`],
        ),
        db.all<ProjectHitRow>(
          `SELECT p.id AS project_id, p.name AS project_name,
                  p.org_id, o.name AS org_name,
                  ts_headline('english',
                    p.name || E'\\n' || COALESCE(p.description, '') || E'\\n' || COALESCE(p.instructions, ''),
                    websearch_to_tsquery('english', $2), $3) AS snippet,
                  ts_rank(p.search_vector, websearch_to_tsquery('english', $2)) AS rank,
                  p.updated_at
             FROM projects p
             LEFT JOIN orgs o ON o.id = p.org_id
            WHERE p.org_id = ANY($1)
              AND p.id = ANY($5)
              AND p.search_vector @@ websearch_to_tsquery('english', $2)
            ORDER BY rank DESC, p.updated_at DESC
            LIMIT $4`,
          [orgIds, query, HEADLINE_OPTIONS, limit, projectIds],
        ),
      ])

      const hits: SearchHit[] = [
        ...messageRows.map(
          (row): SearchHit => ({
            kind: 'message',
            orgId: row.org_id,
            ...(row.org_name ? { orgName: row.org_name } : {}),
            conversationId: row.conversation_id,
            conversationTitle: row.conversation_title,
            messageId: row.message_id,
            role: row.role,
            title: row.conversation_title,
            snippet: row.snippet,
            rank: Number(row.rank),
            createdAt: row.created_at,
          }),
        ),
        ...conversationRows.map(
          (row): SearchHit => ({
            kind: 'conversation',
            orgId: row.org_id,
            ...(row.org_name ? { orgName: row.org_name } : {}),
            conversationId: row.conversation_id,
            conversationTitle: row.conversation_title,
            title: row.conversation_title,
            snippet: row.snippet,
            rank: Number(row.rank),
            createdAt: row.updated_at,
          }),
        ),
        ...projectRows.map(
          (row): SearchHit => ({
            kind: 'project',
            orgId: row.org_id,
            ...(row.org_name ? { orgName: row.org_name } : {}),
            projectId: row.project_id,
            projectName: row.project_name,
            title: row.project_name,
            snippet: row.snippet,
            rank: Number(row.rank),
            createdAt: row.updated_at,
          }),
        ),
      ]
        .sort((a, b) => b.rank - a.rank)
        .slice(0, limit)

      const cold = await db.get<{n:number|string}>(`SELECT COUNT(*) AS n FROM conversations c WHERE c.org_id=ANY($1) AND c.cold_archived_at IS NOT NULL AND (c.user_id=$2 OR EXISTS (SELECT 1 FROM conversation_shares s WHERE s.conversation_id=c.id AND s.shared_with_user_id=$2))`,[orgIds,session.user.id])
      return reply.send({ query, hits, total: hits.length, coldConversations: Number(cold?.n??0) } satisfies SearchResponse)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/** Every org id the user belongs to (the search tenancy filter). */
async function userOrgIds(db: Db, userId: string): Promise<string[]> {
  const rows = await db.all<{ org_id: string }>(
    'SELECT org_id FROM memberships WHERE user_id = $1',
    [userId],
  )
  return rows.map((row) => row.org_id)
}

/** Trimmed, length-capped `q` query parameter ('' when absent/not a string). */
function searchQueryParam(query: unknown): string {
  if (query === null || typeof query !== 'object' || Array.isArray(query)) return ''
  const value = (query as Record<string, unknown>).q
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, MAX_SEARCH_QUERY_LENGTH)
}

/** `limit` query parameter, clamped to 1..MAX_SEARCH_LIMIT. */
function searchLimitParam(query: unknown): number {
  if (query === null || typeof query !== 'object' || Array.isArray(query)) {
    return DEFAULT_SEARCH_LIMIT
  }
  const value = (query as Record<string, unknown>).limit
  const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN
  if (!Number.isFinite(parsed)) return DEFAULT_SEARCH_LIMIT
  return Math.min(MAX_SEARCH_LIMIT, Math.max(1, parsed))
}
