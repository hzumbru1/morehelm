/**
 * Outside automation (docs/automation.md): personal API tokens and the hub MCP
 * endpoint they open.
 *
 * A token is not a session. It authenticates `/api/hub-mcp` and nothing else,
 * so admin, settings and secret routes never see one. The tools reach only the
 * owner's own chats and the computers that owner may already use.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  API_TOKEN_SCOPES,
  MAX_API_TOKEN_DAYS,
  type ApiTokenScope,
  type ApiTokenSummary,
} from '@morehelm/shared'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { hashSessionToken, ssoRequiredForUser, type SessionAuthMethod } from '../auth.js'
import { newId, nowIso, type Db } from '../db.js'
import { loadDeviceForUse } from '../device-access.js'
import { enforceAdminReauthRateLimit, requireFreshReauthentication } from '../fresh-reauth.js'
import { withConversationWorkHold } from '../conversation-cold-archive.js'
import { hasAcceptedCurrentTerms } from '../legal-acceptance.js'
import { FixedWindowRateLimiter, RATE_LIMITED_ERROR } from '../rate-limit.js'
import type { RunRegistry } from '../runs.js'
import { storedApprovalMode } from '../sandbox-policy.js'
import {
  BadRequestError,
  HttpError,
  NotFoundError,
  readSessionToken,
  requireSession,
  sendError,
} from '../tenancy.js'
import type { StartConversationRunInput } from './chat.js'
import {
  createConversation,
  listMessageRows,
  requireCreatorConversationRow,
  resolveMessageTree,
  type ConversationRow,
} from './conversations.js'
import { defaultModelFor } from './default-models.js'

export const HUB_MCP_PATH = '/api/hub-mcp'
const MAX_LIVE_TOKENS = 20
const DEFAULT_TOKEN_DAYS = 30
const MAX_MESSAGE_LENGTH = 10_000
const MAX_READ_MESSAGES = 100

export interface OutsideAccessDeps {
  startRun(input: StartConversationRunInput): Promise<unknown>
  runs: RunRegistry
  enforceLegalAcceptance: boolean
}

interface TokenRow {
  id: string
  org_id: string
  user_id: string
  name: string
  scopes: string
  auth_method: SessionAuthMethod
  expires_at: string
  last_used_at: string | null
  created_at: string
}

const TOKEN_SELECT =
  'id, org_id, user_id, name, scopes, auth_method, expires_at, last_used_at, created_at'

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

function summary(row: TokenRow): ApiTokenSummary {
  return {
    id: row.id,
    name: row.name,
    scopes: row.scopes.split(',') as ApiTokenScope[],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
  }
}

/** The live token behind a Bearer header, only while its owner could still sign in. */
async function authenticate(
  db: Db,
  header: string | undefined,
  enforceLegalAcceptance: boolean,
): Promise<TokenRow | null> {
  const token = /^Bearer (mhp_[A-Za-z0-9_-]{43})$/.exec(header ?? '')?.[1]
  if (!token) return null
  const row = await db.get<TokenRow>(
    `SELECT ${TOKEN_SELECT} FROM api_tokens t
      WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > $2
        AND EXISTS (SELECT 1 FROM memberships m WHERE m.org_id = t.org_id AND m.user_id = t.user_id)
        AND NOT EXISTS (SELECT 1 FROM account_recoveries r WHERE r.user_id = t.user_id)`,
    [hashToken(token), nowIso()],
  )
  if (!row) return null
  // The same rule sessions live by (#36): an SSO-only workspace accepts no password credential.
  if (row.auth_method !== 'oidc' && (await ssoRequiredForUser(db, row.user_id))) return null
  if (enforceLegalAcceptance && !(await hasAcceptedCurrentTerms(db, row.user_id))) return null
  await db.run('UPDATE api_tokens SET last_used_at = $1 WHERE id = $2', [nowIso(), row.id])
  return row
}

const text = { type: 'string' } as const
function tool(name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) {
  return { name, description, inputSchema: { type: 'object', properties, required } }
}

const TOOLS: Record<string, { scope: ApiTokenScope; spec: ReturnType<typeof tool> }> = {
  list_chats: { scope: 'chats:read', spec: tool('list_chats', 'List your most recent chats.') },
  read_chat: {
    scope: 'chats:read',
    spec: tool('read_chat', 'Read the latest messages of one of your chats. `running` is true while a reply is in progress.', { chatId: text }, ['chatId']),
  },
  list_computers: { scope: 'chats:write', spec: tool('list_computers', 'List the computers you can start a chat on.') },
  start_chat: {
    scope: 'chats:write',
    spec: tool('start_chat', 'Start a new chat with a first message. Actions still wait for a person to approve them.', { computerId: text, text }, ['computerId', 'text']),
  },
  send_message: {
    scope: 'chats:write',
    spec: tool('send_message', 'Send a message to one of your chats that asks before acting.', { chatId: text, text }, ['chatId', 'text']),
  },
}

export function registerOutsideAccessRoutes(
  app: FastifyInstance,
  db: Db,
  deps: OutsideAccessDeps,
): void {
  const perToken = new FixedWindowRateLimiter({ max: 60, windowMs: 60_000 })
  const runsPerUser = new FixedWindowRateLimiter({ max: 10, windowMs: 60_000 })

  /* Token management: the signed-in person, their own tokens ------------- */

  app.get('/api/account/api-tokens', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rows = await db.all<TokenRow>(
        `SELECT ${TOKEN_SELECT} FROM api_tokens
          WHERE org_id = $1 AND user_id = $2 AND revoked_at IS NULL ORDER BY created_at DESC`,
        [session.org.id, session.user.id],
      )
      return reply.send(rows.map(summary))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    '/api/account/api-tokens',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
        const body = asRecord(request.body)
        // A token outlives the session, so a cookie alone must not be able to make one.
        // Verify fresh re-authentication before validating body fields.
        await requireFreshReauthentication(db, request, session.user.id, {
          password: body.password,
          totpCode: body.totpCode,
        })
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        if (!name || name.length > 80) throw new BadRequestError('name is required (80 characters at most)')
        const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes)] : []
        if (scopes.length === 0 || !scopes.every((s) => API_TOKEN_SCOPES.includes(s as ApiTokenScope))) {
          throw new BadRequestError(`scopes must be one or more of: ${API_TOKEN_SCOPES.join(', ')}`)
        }
        const days = body.expiresInDays ?? DEFAULT_TOKEN_DAYS
        if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > MAX_API_TOKEN_DAYS) {
          throw new BadRequestError(`expiresInDays must be a whole number from 1 to ${MAX_API_TOKEN_DAYS}`)
        }
        const live = await db.get<{ n: number }>(
        'SELECT COUNT(*)::int AS n FROM api_tokens WHERE org_id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > $3',
        [session.org.id, session.user.id, nowIso()],
      )
      if ((live?.n ?? 0) >= MAX_LIVE_TOKENS) {
        throw new BadRequestError(`you already have ${MAX_LIVE_TOKENS} tokens; revoke one first`)
      }
      const signedIn = await db.get<{ auth_method: SessionAuthMethod | null }>(
        'SELECT auth_method FROM sessions WHERE token_hash = $1',
        [hashSessionToken(readSessionToken(request) ?? '')],
      )
      const secret = `mhp_${randomBytes(32).toString('base64url')}`
      const row: TokenRow = {
        id: newId(),
        org_id: session.org.id,
        user_id: session.user.id,
        name,
        scopes: scopes.join(','),
        auth_method: signedIn?.auth_method === 'oidc' ? 'oidc' : 'password',
        expires_at: new Date(Date.now() + (days as number) * 86_400_000).toISOString(),
        last_used_at: null,
        created_at: nowIso(),
      }
      await db.run(
        `INSERT INTO api_tokens (id, org_id, user_id, name, token_hash, scopes, auth_method, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [row.id, row.org_id, row.user_id, row.name, hashToken(secret), row.scopes, row.auth_method, row.expires_at, row.created_at],
      )
      await writeAudit(db, {
        orgId: row.org_id,
        actorUserId: row.user_id,
        action: AUDIT_ACTIONS.apiTokenCreate,
        targetType: 'api_token',
        targetId: row.id,
        metadata: { name, scopes: row.scopes, expiresAt: row.expires_at },
        ip: clientIp(request),
      })
      return reply.header('cache-control', 'no-store').send({ token: summary(row), secret })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete('/api/account/api-tokens/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const { id } = request.params as { id: string }
      const revoked = await db.run(
        'UPDATE api_tokens SET revoked_at = $1 WHERE id = $2 AND org_id = $3 AND user_id = $4 AND revoked_at IS NULL',
        [nowIso(), id, session.org.id, session.user.id],
      )
      if (!revoked) throw new NotFoundError('token not found')
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.apiTokenRevoke,
        targetType: 'api_token',
        targetId: id,
        ip: clientIp(request),
      })
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /* MCP (streamable HTTP, stateless JSON replies) ------------------------- */

  app.post(
    HUB_MCP_PATH,
    { config: { rateLimit: { max: 120, timeWindow: 60_000 } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('cache-control', 'no-store')
      try {
        const token = await authenticate(db, request.headers.authorization, deps.enforceLegalAcceptance)
        if (!token) return reply.code(401).send({ error: 'unauthorized' })
        if (!perToken.check(token.id).allowed) return reply.code(429).send({ error: RATE_LIMITED_ERROR })

      const body = asRecord(request.body)
      const method = typeof body.method === 'string' ? body.method : ''
      const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null
      if (method.startsWith('notifications/')) return reply.code(202).send()
      const ok = (result: unknown) => reply.send({ jsonrpc: '2.0', id, result })
      const scopes = token.scopes.split(',')
      if (method === 'initialize') {
        return ok({
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'morehelm', version: '1' },
        })
      }
      if (method === 'ping') return ok({})
      if (method === 'tools/list') {
        return ok({ tools: Object.values(TOOLS).filter((t) => scopes.includes(t.scope)).map((t) => t.spec) })
      }
      if (method !== 'tools/call') {
        return reply.send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })
      }
      const params = asRecord(body.params)
      const name = typeof params.name === 'string' ? params.name : ''
      try {
        const found = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined
        if (!found || !scopes.includes(found.scope)) {
          throw new HttpError(403, 'this token does not allow that tool')
        }
        const result = await callTool(token, name, asRecord(params.arguments), clientIp(request))
        return ok({ content: [{ type: 'text', text: JSON.stringify(result) }] })
      } catch (err) {
        if (!(err instanceof HttpError)) request.log.error(err)
        const message = err instanceof HttpError ? err.message : 'the tool failed'
        return ok({ isError: true, content: [{ type: 'text', text: message }] })
      }
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  async function ownChat(token: TokenRow, chatId: unknown): Promise<ConversationRow> {
    if (typeof chatId !== 'string') throw new NotFoundError('chat not found')
    return requireCreatorConversationRow(db, token.org_id, token.user_id, chatId)
  }

  function messageArg(value: unknown): string {
    const message = typeof value === 'string' ? value.trim() : ''
    if (!message || message.length > MAX_MESSAGE_LENGTH) {
      throw new BadRequestError(`text is required (${MAX_MESSAGE_LENGTH} characters at most)`)
    }
    return message
  }

  /** Unattended, like a scheduled fire: no desktop, browser or connector tools. */
  async function run(token: TokenRow, conversation: ConversationRow, message: string, ip: string | null) {
    const owner = await db.get<{ name: string }>('SELECT name FROM users WHERE id = $1', [token.user_id])
    await deps.startRun({
      actor: { orgId: token.org_id, userId: token.user_id, userName: owner?.name ?? 'Unknown user' },
      conversation,
      text: message,
      scheduledTaskName: `API token: ${token.name}`,
      scheduledTaskFire: true,
      ip,
    })
  }

  async function callTool(
    token: TokenRow,
    name: string,
    args: Record<string, unknown>,
    ip: string | null,
  ): Promise<unknown> {
    const audit = (action: string, chatId?: string) =>
      writeAudit(db, {
        orgId: token.org_id,
        actorUserId: token.user_id,
        action,
        targetType: 'conversation',
        targetId: chatId ?? null,
        metadata: { tokenId: token.id },
        ip,
      })
    const startBudget = () => {
      if (!runsPerUser.check(token.user_id).allowed) throw new HttpError(429, RATE_LIMITED_ERROR)
    }

    if (name === 'list_chats') {
      await audit(AUDIT_ACTIONS.apiTokenList)
      return db.all(
        `SELECT id, title, updated_at AS "updatedAt" FROM conversations
          WHERE org_id = $1 AND user_id = $2 AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 50`,
        [token.org_id, token.user_id],
      )
    }
    if (name === 'read_chat') {
      const chat = await ownChat(token, args.chatId)
      await audit(AUDIT_ACTIONS.apiTokenRead, chat.id)
      // Thaws a chat that retention has put into cold storage.
      const rows = await withConversationWorkHold(db, token.org_id, chat.id, () => listMessageRows(db, chat.id))
      const { activePath } = resolveMessageTree(rows, chat.active_leaf_message_id ?? null)
      return {
        id: chat.id,
        title: chat.title,
        running: deps.runs.get(chat.id) !== undefined,
        // Message text only: no tool inputs or results, which can hold file contents and secrets.
        messages: activePath.slice(-MAX_READ_MESSAGES).map((m) => ({ role: m.role, content: m.content, createdAt: m.created_at })),
      }
    }
    if (name === 'list_computers') {
      const devices = await db.all<{ id: string; name: string }>(
        'SELECT id, name FROM devices WHERE org_id = $1 ORDER BY name',
        [token.org_id],
      )
      const usable: { id: string; name: string }[] = []
      for (const device of devices) {
        try {
          await loadDeviceForUse(db, token.org_id, token.user_id, device.id, 'full')
          usable.push(device)
        } catch (err) {
          if (!(err instanceof HttpError)) throw err
        }
      }
      return usable
    }
    if (name === 'start_chat') {
      const message = messageArg(args.text)
      startBudget()
      const actor = { orgId: token.org_id, userId: token.user_id }
      const computerId = typeof args.computerId === 'string' ? args.computerId : ''
      const harness = typeof args.harness === 'string' ? args.harness : 'opencode'
      await loadDeviceForUse(db, actor.orgId, actor.userId, computerId, 'full')
      const model = harness === 'opencode' ? await defaultModelFor(db, actor, computerId) : null
      // No folder, project, mode or tool choices: the chat gets the safe defaults.
      const created = await createConversation(
        db,
        actor,
        { deviceId: computerId, harness, ...(model ? { model } : {}) },
        ip,
      )
      await audit(AUDIT_ACTIONS.apiTokenChatStart, created.id)
      await run(token, await ownChat(token, created.id), message, ip)
      return { chatId: created.id }
    }
    // send_message
    const chat = await ownChat(token, args.chatId)
    const message = messageArg(args.text)
    if (storedApprovalMode(chat.approval_mode) !== 'ask') {
      throw new HttpError(403, 'this chat approves actions automatically; an API token cannot send to it')
    }
    startBudget()
    await audit(AUDIT_ACTIONS.apiTokenMessage, chat.id)
    await run(token, chat, message, ip)
    return { chatId: chat.id }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
