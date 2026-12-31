/**
 * Built-in Controllable Agent Browser REST, live SSE stream, and run-scoped
 * Streamable HTTP MCP routes:
 *
 * Session-authenticated user routes (strictly `(orgId, userId)` scoped):
 *   GET    /api/agent-browser/availability
 *   GET    /api/agent-browser/sessions
 *   POST   /api/agent-browser/sessions
 *   GET    /api/agent-browser/sessions/:id
 *   GET    /api/agent-browser/sessions/:id/stream   (SSE frames, cursor, status)
 *   POST   /api/agent-browser/sessions/:id/navigate
 *   POST   /api/agent-browser/sessions/:id/nav-action
 *   POST   /api/agent-browser/sessions/:id/takeover
 *   POST   /api/agent-browser/sessions/:id/handback
 *   POST   /api/agent-browser/sessions/:id/input
 *   GET    /api/agent-browser/sessions/:id/console
 *   DELETE /api/agent-browser/sessions/:id
 *
 * Run-scoped Streamable HTTP MCP endpoint (`morehelm-browser`):
 *   POST   /api/agent-browser/mcp
 *   DELETE /api/agent-browser/mcp
 *
 * Privacy invariant: browser frames, screenshots, DOM snapshots, console logs,
 * and typed inputs are strictly ephemeral and never persisted to DB or audit logs.
 */
import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { hasPendingRecovery } from '../account-recovery.js'
import { hasAcceptedCurrentTerms, legalAcceptanceEnforcedByDefault } from '../legal-acceptance.js'
import { enforceUserRateLimit } from '../rate-limit.js'
import { isLocalExecutionAllowed } from '../device/local-execution.js'
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  readSessionToken,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  AGENT_BROWSER_MCP_SERVER_NAME,
  AGENT_BROWSER_TOOLS,
  AGENT_BROWSER_UNTRUSTED_NOTE,
  AGENT_BROWSER_WRITE_TOOLS,
  readAgentBrowserBearerToken,
  type AgentBrowserMcpGrant,
  type AgentBrowserMcpRegistry,
  type AgentBrowserService,
  type HumanBrowserInput,
} from '../agent-browser/index.js'

const MCP_PROTOCOL_VERSION = '2025-03-26'
const DEFAULT_STREAM_REAUTH_INTERVAL_MS = 5_000

/** Drop live SSE frames/cursor events once the viewer socket exceeds 512 KiB buffered. */
export const AGENT_BROWSER_SSE_MAX_BUFFERED_BYTES = 512 * 1024

export interface AgentBrowserRouteOptions {
  enforceLegalAcceptance?: boolean
  /** Periodic session re-validation interval for live SSE streams. Default: 5000ms. */
  reauthIntervalMs?: number
  /** High-water mark for dropping droppable SSE frames under slow-viewer backpressure. */
  maxSseBufferedBytes?: number
}

/** Read the exact cookie session's absolute expiry after requireSession(). */
async function requireSessionExpiry(db: Db, request: FastifyRequest): Promise<number> {
  const token = readSessionToken(request)
  if (!token) throw new UnauthorizedError()
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const row = await db.get<{ expires_at: string }>(
    'SELECT expires_at FROM sessions WHERE token_hash = $1',
    [tokenHash],
  )
  const expiresAtMs = row ? Date.parse(row.expires_at) : Number.NaN
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) throw new UnauthorizedError()
  return expiresAtMs
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function sessionIdParam(request: FastifyRequest): string {
  const raw = asRecord(request.params).id
  if (typeof raw !== 'string' || !/^ab_[a-f0-9]{16,64}$/.test(raw)) {
    throw new BadRequestError('Invalid browser session ID.')
  }
  return raw
}

function rpcOk(reply: FastifyReply, id: string | number | null | undefined, result: unknown) {
  return reply.code(200).header('cache-control', 'no-store').send({
    jsonrpc: '2.0',
    id: id ?? null,
    result,
  })
}

function rpcError(
  reply: FastifyReply,
  id: string | number | null | undefined,
  code: number,
  message: string,
) {
  return reply.code(200).header('cache-control', 'no-store').send({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message },
  })
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  }
}

function parseHumanInput(body: unknown): HumanBrowserInput {
  const obj = asRecord(body)
  const kind = obj.kind
  if (kind === 'mouse') {
    const action = obj.action
    if (
      action !== 'move' &&
      action !== 'down' &&
      action !== 'up' &&
      action !== 'click' &&
      action !== 'dblclick'
    ) {
      throw new BadRequestError('Invalid mouse action.')
    }
    const x = Number(obj.x)
    const y = Number(obj.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new BadRequestError('Mouse coordinates must be finite numbers.')
    }
    const button =
      obj.button === 'right' || obj.button === 'middle' ? obj.button : 'left'
    return { kind: 'mouse', action, x, y, button }
  }
  if (kind === 'wheel') {
    const x = Number(obj.x)
    const y = Number(obj.y)
    const deltaX = Number(obj.deltaX ?? 0)
    const deltaY = Number(obj.deltaY ?? 0)
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(deltaX) ||
      !Number.isFinite(deltaY)
    ) {
      throw new BadRequestError('Wheel input requires finite coordinates and deltas.')
    }
    return { kind: 'wheel', x, y, deltaX, deltaY }
  }
  if (kind === 'text') {
    if (typeof obj.text !== 'string') {
      throw new BadRequestError('Text input must be a string.')
    }
    return { kind: 'text', text: obj.text }
  }
  if (kind === 'key') {
    const action = obj.action
    if (action !== 'down' && action !== 'up' && action !== 'press') {
      throw new BadRequestError('Invalid key action.')
    }
    if (typeof obj.key !== 'string' || obj.key.length === 0) {
      throw new BadRequestError('Key name is required.')
    }
    return {
      kind: 'key',
      action,
      key: obj.key,
      ...(typeof obj.code === 'string' ? { code: obj.code } : {}),
      ...(typeof obj.text === 'string' ? { text: obj.text } : {}),
      ...(typeof obj.modifiers === 'number' && Number.isFinite(obj.modifiers)
        ? { modifiers: Math.max(0, Math.min(15, Math.floor(obj.modifiers))) }
        : {}),
    }
  }
  throw new BadRequestError('Unsupported input kind.')
}

async function runLiveGrantChecks(
  db: Db,
  registry: AgentBrowserMcpRegistry,
  token: string,
  grant: AgentBrowserMcpGrant,
  enforceLegalAcceptance: boolean,
): Promise<{ ok: true; planMode: boolean } | { ok: false; error: ReturnType<typeof toolError> }> {
  const membership = await db.get<{ role: string }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
    [grant.orgId, grant.userId],
  )
  if (!membership) {
    registry.revokeGrant(token)
    return { ok: false, error: toolError('Organization membership is no longer active.') }
  }
  if (await hasPendingRecovery(db, grant.userId)) {
    registry.revokeGrant(token)
    return { ok: false, error: toolError('Account recovery hold is active.') }
  }
  if (enforceLegalAcceptance && !(await hasAcceptedCurrentTerms(db, grant.userId))) {
    return { ok: false, error: toolError('Terms acceptance is required before using browser tools.') }
  }
  const conversation = await db.get<{
    plan_mode: number
    archived_at: string | null
  }>(
    `SELECT plan_mode, archived_at
       FROM conversations
      WHERE id = $1 AND org_id = $2 AND user_id = $3`,
    [grant.conversationId, grant.orgId, grant.userId],
  )
  if (!conversation || conversation.archived_at !== null) {
    registry.revokeGrant(token)
    return { ok: false, error: toolError('Conversation is no longer active for this browser session.') }
  }
  if (!registry.lookupGrant(token)) {
    return { ok: false, error: toolError('This run was cancelled; browser access revoked.') }
  }
  return { ok: true, planMode: grant.planMode || conversation.plan_mode === 1 }
}

async function resolveOrCreateAgentSession(
  service: AgentBrowserService,
  grant: AgentBrowserMcpGrant,
  requestedSessionId?: string,
  initialUrl?: string,
): Promise<string> {
  if (requestedSessionId) {
    const existing = service.getSession(grant.orgId, grant.userId, requestedSessionId)
    if (existing.conversationId !== grant.conversationId) {
      throw new NotFoundError('Browser session not found.')
    }
    return existing.sessionId
  }
  const existing = service.findSessionForConversation(
    grant.orgId,
    grant.userId,
    grant.conversationId,
  )
  if (existing) {
    return existing.sessionId
  }
  const created = await service.createSession({
    orgId: grant.orgId,
    userId: grant.userId,
    conversationId: grant.conversationId,
    allowLocalhostPreview: grant.allowLocalhostPreview,
    ...(initialUrl ? { url: initialUrl } : {}),
  })
  return created.sessionId
}

export function registerAgentBrowserRoutes(
  app: FastifyInstance,
  db: Db,
  service: AgentBrowserService,
  mcpRegistry: AgentBrowserMcpRegistry,
  options: AgentBrowserRouteOptions = {},
): void {
  const enforceLegalAcceptance =
    options.enforceLegalAcceptance ?? legalAcceptanceEnforcedByDefault()
  const reauthIntervalMs = Math.max(
    10,
    Math.floor(options.reauthIntervalMs ?? DEFAULT_STREAM_REAUTH_INTERVAL_MS),
  )
  const maxSseBufferedBytes = Math.max(
    512,
    Math.floor(options.maxSseBufferedBytes ?? AGENT_BROWSER_SSE_MAX_BUFFERED_BYTES),
  )

  app.get('/api/agent-browser/availability', async (request, reply) => {
    try {
      await requireSession(db, request)
      return reply.header('cache-control', 'no-store').send(service.getAvailability())
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/agent-browser/sessions', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const q = asRecord(request.query)
      const conversationId =
        typeof q.conversationId === 'string' && q.conversationId.trim().length > 0
          ? q.conversationId.trim()
          : null
      return reply.header('cache-control', 'no-store').send({
        sessions: service.listSessions(session.org.id, session.user.id, conversationId),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/agent-browser/sessions', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceUserRateLimit(request, reply, 'agent-browser.create', session.user.id)) {
        return reply
      }
      const body = asRecord(request.body)
      const url = typeof body.url === 'string' ? body.url.trim() : undefined
      const conversationId =
        typeof body.conversationId === 'string' && body.conversationId.trim().length > 0
          ? body.conversationId.trim()
          : null
      const requestedLocalhostPreview = Boolean(body.allowLocalhostPreview)
      const localhostPreviewAllowed =
        process.env.MOREHELM_AGENT_BROWSER_ALLOW_LOCALHOST === '1' ||
        isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })
      if (requestedLocalhostPreview && !localhostPreviewAllowed) {
        throw new ForbiddenError(
          'Localhost preview is disabled on this hub; set MOREHELM_AGENT_BROWSER_ALLOW_LOCALHOST=1 or enable local hub execution as an instance admin.',
        )
      }
      const allowLocalhostPreview = requestedLocalhostPreview
      const viewportRaw = asRecord(body.viewport)
      const viewport =
        viewportRaw.width !== undefined || viewportRaw.height !== undefined
          ? {
              width: Number(viewportRaw.width),
              height: Number(viewportRaw.height),
            }
          : undefined

      const created = await service.createSession({
        orgId: session.org.id,
        userId: session.user.id,
        conversationId,
        allowLocalhostPreview,
        ...(url ? { url } : {}),
        ...(viewport ? { viewport } : {}),
      })
      return reply.code(201).header('cache-control', 'no-store').send(created)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/agent-browser/sessions/:id', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const id = sessionIdParam(request)
      return reply
        .header('cache-control', 'no-store')
        .send(service.getSession(session.org.id, session.user.id, id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/agent-browser/sessions/:id/stream', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      let expiresAtMs = await requireSessionExpiry(db, request)
      const id = sessionIdParam(request)
      // Verify ownership before hijacking the response stream.
      service.getSession(session.org.id, session.user.id, id)

      reply.hijack()
      const raw = reply.raw
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      raw.flushHeaders?.()

      let closed = false
      let reauthInFlight = false
      const bufferedBytes = () =>
        (raw.writableLength ?? 0) + (raw.socket?.writableLength ?? 0)

      const writeEvent = (
        event: string,
        payload: unknown,
        { droppable = false }: { droppable?: boolean } = {},
      ) => {
        if (closed || raw.destroyed || raw.writableEnded) return
        const queued = bufferedBytes()
        if (droppable && queued > maxSseBufferedBytes) return
        if (!droppable && queued > maxSseBufferedBytes * 4) {
          cleanup()
          return
        }
        try {
          raw.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
        } catch {
          cleanup()
        }
      }

      const keepalive = setInterval(() => {
        if (closed || raw.destroyed || raw.writableEnded) return
        if (bufferedBytes() > maxSseBufferedBytes) return
        try {
          raw.write(': keepalive\n\n')
        } catch {
          cleanup()
        }
      }, 15_000)
      keepalive.unref()

      const reauthTimer = setInterval(() => {
        if (closed || reauthInFlight) return
        if (Date.now() >= expiresAtMs) {
          writeEvent('closed', { sessionId: id, reason: 'session expired or revoked' })
          cleanup()
          return
        }
        reauthInFlight = true
        void (async () => {
          try {
            const current = await requireSession(db, request)
            const nextExpiry = await requireSessionExpiry(db, request)
            if (current.user.id !== session.user.id || current.org.id !== session.org.id) {
              throw new UnauthorizedError()
            }
            expiresAtMs = nextExpiry
          } catch {
            if (!closed) {
              writeEvent('closed', { sessionId: id, reason: 'session expired or revoked' })
              cleanup()
            }
          } finally {
            reauthInFlight = false
          }
        })()
      }, reauthIntervalMs)
      reauthTimer.unref()

      let unsubscribe: (() => void) | null = null
      const cleanup = () => {
        if (closed) return
        closed = true
        clearInterval(keepalive)
        clearInterval(reauthTimer)
        unsubscribe?.()
        unsubscribe = null
        if (!raw.writableEnded && !raw.destroyed) {
          raw.end()
        }
      }

      request.raw.on('close', cleanup)
      raw.on('close', cleanup)
      raw.on('error', cleanup)

      unsubscribe = service.subscribe(session.org.id, session.user.id, id, (ev) => {
        if (ev.type === 'status') writeEvent('status', ev.session)
        else if (ev.type === 'frame') writeEvent('frame', ev.frame, { droppable: true })
        else if (ev.type === 'cursor') writeEvent('cursor', ev.cursor, { droppable: true })
        else if (ev.type === 'closed') {
          writeEvent('closed', { sessionId: ev.sessionId, reason: ev.reason })
          cleanup()
        }
      })
      return reply
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/agent-browser/sessions/:id/navigate', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceUserRateLimit(request, reply, 'agent-browser.nav', session.user.id)) {
        return reply
      }
      const id = sessionIdParam(request)
      const url = asRecord(request.body).url
      if (typeof url !== 'string' || !url.trim()) {
        throw new BadRequestError('URL is required.')
      }
      const updated = await service.navigate(session.org.id, session.user.id, id, url, 'human')
      return reply.header('cache-control', 'no-store').send(updated)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/agent-browser/sessions/:id/nav-action', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const id = sessionIdParam(request)
      const action = asRecord(request.body).action
      if (action !== 'back' && action !== 'forward' && action !== 'reload') {
        throw new BadRequestError('Action must be back, forward, or reload.')
      }
      const updated = await service.navAction(session.org.id, session.user.id, id, action)
      return reply.header('cache-control', 'no-store').send(updated)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/agent-browser/sessions/:id/takeover', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const id = sessionIdParam(request)
      const updated = service.takeOver(session.org.id, session.user.id, id)
      return reply.header('cache-control', 'no-store').send(updated)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/agent-browser/sessions/:id/handback', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const id = sessionIdParam(request)
      const updated = service.handBack(session.org.id, session.user.id, id)
      return reply.header('cache-control', 'no-store').send(updated)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    '/api/agent-browser/sessions/:id/input',
    { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } },
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const id = sessionIdParam(request)
        const input = parseHumanInput(request.body)
        await service.dispatchHumanInput(session.org.id, session.user.id, id, input)
        return reply.code(204).send()
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.get('/api/agent-browser/sessions/:id/console', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const id = sessionIdParam(request)
      return reply.header('cache-control', 'no-store').send({
        entries: service.getConsoleLogs(session.org.id, session.user.id, id),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/agent-browser/sessions/:id', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const id = sessionIdParam(request)
      await service.closeSession(session.org.id, session.user.id, id)
      return reply.code(204).send()
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // --- Run-scoped Streamable HTTP MCP server (`morehelm-browser`) ---

  app.delete('/api/agent-browser/mcp', async (request, reply) => {
    const token = readAgentBrowserBearerToken(request.headers.authorization)
    if (token) mcpRegistry.revokeGrant(token)
    return reply.code(204).send()
  })

  app.post(
    '/api/agent-browser/mcp',
    { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const token = readAgentBrowserBearerToken(request.headers.authorization)
      if (!token) {
        return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
      }
      const grant = mcpRegistry.lookupGrant(token)
      if (!grant) {
        return reply.code(401).header('cache-control', 'no-store').send({ error: 'invalid or expired grant' })
      }

    const body = asRecord(request.body) as JsonRpcRequest
    const id = body.id
    const method = typeof body.method === 'string' ? body.method : ''

    if (method === 'initialize') {
      return rpcOk(reply, id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: AGENT_BROWSER_MCP_SERVER_NAME, version: '1.0.0' },
      })
    }

    if (method === 'notifications/initialized') {
      return reply.code(202).send()
    }

    if (method === 'tools/list') {
      return rpcOk(reply, id, {
        tools: AGENT_BROWSER_TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      })
    }

    if (method !== 'tools/call') {
      return rpcError(reply, id, -32601, `Unsupported MCP method: ${method}`)
    }

    const live = await runLiveGrantChecks(db, mcpRegistry, token, grant, enforceLegalAcceptance)
    if (!live.ok) {
      return rpcOk(reply, id, live.error)
    }

    const params = asRecord(body.params)
    const toolName = typeof params.name === 'string' ? params.name : ''
    const args = asRecord(params.arguments)

    if (live.planMode && AGENT_BROWSER_WRITE_TOOLS.has(toolName)) {
      return rpcOk(
        reply,
        id,
        toolError(`"${toolName}" is blocked in Plan / read-only mode. Switch to Act mode to drive the browser.`),
      )
    }

    const requestedSessionId =
      typeof args.sessionId === 'string' && args.sessionId.trim().length > 0
        ? args.sessionId.trim()
        : undefined

    try {
      if (toolName === 'browser_open_url') {
        const url = typeof args.url === 'string' ? args.url.trim() : ''
        if (!url) return rpcOk(reply, id, toolError('url is required.'))
        let existingId: string | undefined
        if (requestedSessionId) {
          const existing = service.getSession(grant.orgId, grant.userId, requestedSessionId)
          if (existing.conversationId !== grant.conversationId) {
            throw new NotFoundError('Browser session not found.')
          }
          existingId = existing.sessionId
        } else {
          existingId = service.findSessionForConversation(
            grant.orgId,
            grant.userId,
            grant.conversationId,
          )?.sessionId
        }
        const summary = existingId
          ? await service.navigate(grant.orgId, grant.userId, existingId, url, 'agent')
          : await service.createSession({
              orgId: grant.orgId,
              userId: grant.userId,
              conversationId: grant.conversationId,
              url,
              allowLocalhostPreview: grant.allowLocalhostPreview,
            })
        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  note: AGENT_BROWSER_UNTRUSTED_NOTE,
                  sessionId: summary.sessionId,
                  url: summary.url,
                  title: summary.title,
                  controlState: summary.controlState,
                },
                null,
                2,
              ),
            },
          ],
        })
      }

      if (toolName === 'browser_read_page') {
        const sid = await resolveOrCreateAgentSession(service, grant, requestedSessionId)
        const snap = await service.agentReadPage(grant.orgId, grant.userId, sid)
        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: `${AGENT_BROWSER_UNTRUSTED_NOTE}\n\nSession: ${sid}\n${snap.formatted}`,
            },
          ],
        })
      }

      if (toolName === 'browser_click') {
        const sid = await resolveOrCreateAgentSession(service, grant, requestedSessionId)
        const clickRes = await service.agentClick(grant.orgId, grant.userId, sid, {
          ...(typeof args.elementId === 'string' ? { elementId: args.elementId } : {}),
          ...(typeof args.x === 'number' ? { x: args.x } : {}),
          ...(typeof args.y === 'number' ? { y: args.y } : {}),
          ...(args.button === 'right' || args.button === 'middle' ? { button: args.button } : {}),
          ...(typeof args.clickCount === 'number' ? { clickCount: args.clickCount } : {}),
        })
        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ sessionId: sid, clicked: clickRes }),
            },
          ],
        })
      }

      if (toolName === 'browser_type') {
        const text = typeof args.text === 'string' ? args.text : ''
        const sid = await resolveOrCreateAgentSession(service, grant, requestedSessionId)
        await service.agentType(grant.orgId, grant.userId, sid, {
          text,
          ...(typeof args.elementId === 'string' ? { elementId: args.elementId } : {}),
          ...(typeof args.submit === 'boolean' ? { submit: args.submit } : {}),
          ...(typeof args.clear === 'boolean' ? { clear: args.clear } : {}),
        })
        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ sessionId: sid, ok: true }),
            },
          ],
        })
      }

      if (toolName === 'browser_scroll') {
        const direction = args.direction
        if (direction !== 'up' && direction !== 'down' && direction !== 'left' && direction !== 'right') {
          return rpcOk(reply, id, toolError('direction must be up, down, left, or right.'))
        }
        const sid = await resolveOrCreateAgentSession(service, grant, requestedSessionId)
        const res = await service.agentScroll(grant.orgId, grant.userId, sid, {
          direction,
          ...(typeof args.amount === 'number' ? { amount: args.amount } : {}),
        })
        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ sessionId: sid, scrolled: direction, at: res }),
            },
          ],
        })
      }

      if (toolName === 'browser_select') {
        const elementId = typeof args.elementId === 'string' ? args.elementId : ''
        const value = typeof args.value === 'string' ? args.value : ''
        if (!elementId || !value) {
          return rpcOk(reply, id, toolError('elementId and value are required.'))
        }
        const sid = await resolveOrCreateAgentSession(service, grant, requestedSessionId)
        const res = await service.agentSelect(grant.orgId, grant.userId, sid, elementId, value)
        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ sessionId: sid, selected: res.selected }),
            },
          ],
        })
      }

      if (toolName === 'browser_console_logs') {
        const sid = await resolveOrCreateAgentSession(service, grant, requestedSessionId)
        const entries = service.getConsoleLogs(grant.orgId, grant.userId, sid, 'agent')
        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ note: AGENT_BROWSER_UNTRUSTED_NOTE, sessionId: sid, entries }, null, 2),
            },
          ],
        })
      }

      if (toolName === 'browser_request_takeover') {
        const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
        if (!reason) return rpcOk(reply, id, toolError('reason is required.'))
        const sid = await resolveOrCreateAgentSession(service, grant, requestedSessionId)
        const result = await service.requestTakeover(grant.orgId, grant.userId, sid, reason)
        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ sessionId: sid, ...result }, null, 2),
            },
          ],
        })
      }

      if (toolName === 'browser_screenshot') {
        const sid = await resolveOrCreateAgentSession(service, grant, requestedSessionId)
        const shot = await service.captureScreenshot(grant.orgId, grant.userId, sid, 'agent')
        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: `${AGENT_BROWSER_UNTRUSTED_NOTE} (ephemeral viewport ${shot.width}x${shot.height})`,
            },
            {
              type: 'image',
              data: shot.dataBase64,
              mimeType: shot.mimeType,
            },
          ],
        })
      }

      return rpcOk(reply, id, toolError(`Unknown Agent Browser tool: ${toolName}`))
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Agent Browser tool failed.'
      return rpcOk(reply, id, toolError(message))
    }
  },
  )
}
