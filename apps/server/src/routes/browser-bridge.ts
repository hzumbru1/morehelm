/**
 * Hub Browser Extension Bridge routes ("Overseeker in Chrome"):
 *
 * Session-authenticated pairing & status (strictly per-user within org):
 *   GET    /api/browser-bridge/tokens      List caller's extension pairing tokens (metadata only)
 *   POST   /api/browser-bridge/tokens      Mint a one-time shown `ovk_ext_...` bearer token
 *   DELETE /api/browser-bridge/tokens/:id  Revoke a pairing token immediately
 *   GET    /api/browser-bridge/status      Extension online status + user-approved tabs
 *
 * Extension relay endpoints (authenticated via `ovk_ext_...` SHA-256 hash + live
 * membership/recovery/terms checks + rate limiting; linear Bearer parse):
 *   POST   /api/browser-bridge/extension/heartbeat  Update online presence & approved tabs
 *   GET    /api/browser-bridge/extension/poll       Long-poll (JSON or SSE) for pending commands
 *   POST   /api/browser-bridge/extension/result     Submit bounded JSON/screenshot result
 *
 * Run-scoped Streamable HTTP MCP server (authenticated via run-scoped bearer grant):
 *   POST   /api/browser-bridge/mcp         JSON-RPC 2.0 MCP endpoint (`overseeker-chrome`)
 *   DELETE /api/browser-bridge/mcp         204 session close acknowledgement
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { BrowserBridgeStatus } from '@overseeker/shared'
import type { Db } from '../db.js'
import { nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { hasPendingRecovery } from '../account-recovery.js'
import { hasAcceptedCurrentTerms, legalAcceptanceEnforcedByDefault } from '../legal-acceptance.js'
import { enforceRateLimit, enforceUserRateLimit } from '../rate-limit.js'
import { NotFoundError, requireSession, sendError } from '../tenancy.js'
import type { AcpSessionPool } from '../acp/session-pool.js'
import {
  BROWSER_BRIDGE_MCP_PATH,
  BROWSER_BRIDGE_MCP_SERVER_NAME,
  BROWSER_BRIDGE_POLL_DEFAULT_WAIT_MS,
  BROWSER_BRIDGE_POLL_MAX_WAIT_MS,
  BROWSER_BRIDGE_TOOLS,
  BROWSER_BRIDGE_UNTRUSTED_NOTE,
  BROWSER_BRIDGE_WRITE_TOOLS,
  MAX_EXTENSION_SCREENSHOT_BYTES,
  MAX_EXTENSION_TEXT_RESULT_BYTES,
  authenticateBrowserExtensionBearer,
  createBrowserExtensionToken,
  parseTokenLabel,
  readLinearBearerToken,
  rowToBrowserExtensionToken,
  sanitizeBrowserArgsPreview,
  validateApprovedTabs,
  validateBrowserToolCall,
  type BrowserBridgeGrant,
  type BrowserBridgeRegistry,
  type BrowserExtensionTokenRow,
} from '../browser-bridge.js'

const MCP_PROTOCOL_VERSION = '2025-03-26'
const MAX_EXTENSION_RESULT_BODY_BYTES = 8 * 1024 * 1024
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff])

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

function parseWaitMs(query: unknown): number {
  const raw = asRecord(query).waitMs
  if (raw === undefined || raw === null || raw === '') return BROWSER_BRIDGE_POLL_DEFAULT_WAIT_MS
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10)
  if (!Number.isFinite(parsed) || parsed < 0) return BROWSER_BRIDGE_POLL_DEFAULT_WAIT_MS
  return Math.min(BROWSER_BRIDGE_POLL_MAX_WAIT_MS, Math.floor(parsed))
}

function validateExtensionResultData(
  rawData: unknown,
): { ok: true; data: unknown } | { ok: false; error: string } {
  if (rawData === undefined || rawData === null) return { ok: true, data: null }
  const obj = asRecord(rawData)
  // Screenshot payloads carry `{ imageBase64, mimeType, width?, height? }`.
  if (typeof obj.imageBase64 === 'string') {
    const cleaned = obj.imageBase64.replace(/^data:image\/(?:png|jpeg);base64,/i, '').trim()
    const bytes = Buffer.from(cleaned, 'base64')
    if (bytes.length === 0 || bytes.length > MAX_EXTENSION_SCREENSHOT_BYTES) {
      return { ok: false, error: 'screenshot payload is empty or exceeds size limit' }
    }
    const isPng = bytes.length >= PNG_MAGIC.length && bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
    const isJpeg = bytes.length >= JPEG_MAGIC.length && bytes.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)
    if (!isPng && !isJpeg) {
      return { ok: false, error: 'screenshot payload must be a valid PNG or JPEG image' }
    }
    return {
      ok: true,
      data: {
        imageBase64: bytes.toString('base64'),
        mimeType: isPng ? 'image/png' : 'image/jpeg',
        sizeBytes: bytes.length,
        ...(typeof obj.title === 'string' ? { title: obj.title.slice(0, 200) } : {}),
        ...(typeof obj.origin === 'string' ? { origin: obj.origin.slice(0, 200) } : {}),
      },
    }
  }
  const serialized = JSON.stringify(rawData)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_EXTENSION_TEXT_RESULT_BYTES) {
    return { ok: false, error: 'extension tool result exceeded maximum size limit' }
  }
  return { ok: true, data: rawData }
}

type LiveCheckResult =
  | { ok: true; planMode: boolean }
  | { ok: false; error: ReturnType<typeof toolError> }

async function runLiveBrowserBridgeChecks(
  db: Db,
  registry: BrowserBridgeRegistry,
  token: string,
  grant: BrowserBridgeGrant,
  enforceLegalAcceptance: boolean,
): Promise<LiveCheckResult> {
  const membership = await db.get<{ role: string }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
    [grant.orgId, grant.userId],
  )
  if (!membership) {
    registry.revokeGrant(token)
    return {
      ok: false,
      error: toolError('Your workspace membership is no longer active; Chrome bridge access revoked.'),
    }
  }
  if (await hasPendingRecovery(db, grant.userId)) {
    registry.revokeGrant(token)
    return {
      ok: false,
      error: toolError('Account has a pending recovery hold; Chrome bridge access revoked.'),
    }
  }
  if (enforceLegalAcceptance && !(await hasAcceptedCurrentTerms(db, grant.userId))) {
    registry.revokeGrant(token)
    return {
      ok: false,
      error: toolError('Current terms must be accepted; Chrome bridge access revoked.'),
    }
  }
  const conversation = await db.get<{
    user_id: string
    plan_mode: number
    browser_bridge: number
    archived_at: string | null
  }>(
    `SELECT user_id, plan_mode, browser_bridge, archived_at
       FROM conversations
      WHERE id = $1 AND org_id = $2`,
    [grant.conversationId, grant.orgId],
  )
  if (
    !conversation ||
    conversation.user_id !== grant.userId ||
    conversation.browser_bridge !== 1 ||
    conversation.archived_at
  ) {
    registry.revokeGrant(token)
    return {
      ok: false,
      error: toolError('My Chrome browser bridge is no longer enabled for this conversation; access revoked.'),
    }
  }
  if (!registry.resolveGrant(token)) {
    return {
      ok: false,
      error: toolError('This run was cancelled; Chrome bridge access revoked.'),
    }
  }
  return { ok: true, planMode: grant.planMode || conversation.plan_mode === 1 }
}

export interface BrowserBridgeRouteOptions {
  enforceLegalAcceptance?: boolean
  commandTimeoutMs?: number
  acpSessionPool?: Pick<AcpSessionPool, 'disposeForUser'>
}

export function registerBrowserBridgeRoutes(
  app: FastifyInstance,
  db: Db,
  registry: BrowserBridgeRegistry,
  options: BrowserBridgeRouteOptions = {},
): void {
  const enforceLegalAcceptance =
    options.enforceLegalAcceptance ?? legalAcceptanceEnforcedByDefault()

  /* ----------------------------------------------------------------------- */
  /* Session-authenticated token management & live status                    */
  /* ----------------------------------------------------------------------- */

  app.get('/api/browser-bridge/tokens', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rows = await db.all<BrowserExtensionTokenRow>(
        `SELECT id, org_id, user_id, label, token_prefix, token_hash, last_seen_at, revoked_at, created_at
           FROM browser_extension_tokens
          WHERE org_id = $1 AND user_id = $2
          ORDER BY created_at DESC`,
        [session.org.id, session.user.id],
      )
      return reply
        .header('cache-control', 'no-store')
        .send({ tokens: rows.map(rowToBrowserExtensionToken) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/browser-bridge/tokens', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceUserRateLimit(request, reply, 'browser_bridge.token.mint', session.user.id)) {
        return reply
      }
      const body = asRecord(request.body)
      const label = parseTokenLabel(body.label)
      const minted = await createBrowserExtensionToken(db, {
        orgId: session.org.id,
        userId: session.user.id,
        label,
      })
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.browserBridgeTokenCreate,
        targetType: 'browser_extension_token',
        targetId: minted.token.id,
        metadata: { label: minted.token.label, tokenPrefix: minted.token.tokenPrefix },
        ip: clientIp(request),
      })
      await options.acpSessionPool?.disposeForUser(session.org.id, session.user.id)
      return reply.code(201).header('cache-control', 'no-store').send(minted)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/browser-bridge/tokens/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rawId = asRecord(request.params).id
      const id = typeof rawId === 'string' ? rawId.trim() : ''
      if (!id) throw new NotFoundError('extension token not found')
      const existing = await db.get<{ id: string; revoked_at: string | null }>(
        `SELECT id, revoked_at
           FROM browser_extension_tokens
          WHERE id = $1 AND org_id = $2 AND user_id = $3`,
        [id, session.org.id, session.user.id],
      )
      if (!existing) throw new NotFoundError('extension token not found')
      if (!existing.revoked_at) {
        const now = nowIso()
        await db.run(
          `UPDATE browser_extension_tokens
              SET revoked_at = $1
            WHERE id = $2 AND org_id = $3 AND user_id = $4 AND revoked_at IS NULL`,
          [now, id, session.org.id, session.user.id],
        )
        registry.revokeForToken(session.org.id, session.user.id, id)
        await options.acpSessionPool?.disposeForUser(session.org.id, session.user.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.browserBridgeTokenRevoke,
          targetType: 'browser_extension_token',
          targetId: id,
          metadata: {},
          ip: clientIp(request),
        })
      }
      return reply.header('cache-control', 'no-store').send({ ok: true, id })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/browser-bridge/status', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const activeRow = await db.get<{ count: string | number; last_seen_at: string | null }>(
        `SELECT COUNT(*) AS count, MAX(last_seen_at) AS last_seen_at
           FROM browser_extension_tokens
          WHERE org_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
        [session.org.id, session.user.id],
      )
      const activeTokenCount = Number(activeRow?.count ?? 0)
      const relay = registry.getRelayStatus(session.org.id, session.user.id)
      const status: BrowserBridgeStatus = {
        paired: activeTokenCount > 0,
        online: activeTokenCount > 0 && relay.online,
        lastSeenAt: relay.lastSeenAt ?? activeRow?.last_seen_at ?? null,
        activeTokenCount,
        approvedTabs: activeTokenCount > 0 && relay.online ? relay.approvedTabs : [],
      }
      return reply.header('cache-control', 'no-store').send(status)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /* ----------------------------------------------------------------------- */
  /* Extension relay endpoints (`ovk_ext_...` Bearer auth)                   */
  /* ----------------------------------------------------------------------- */

  app.post(
    '/api/browser-bridge/extension/heartbeat',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        if (enforceRateLimit(request, reply, 'browser_bridge.ext.heartbeat.ip')) return reply
        const auth = await authenticateBrowserExtensionBearer(db, request.headers.authorization, {
          enforceLegalAcceptance,
        })
        if (!auth) {
          return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
        }
        if (enforceUserRateLimit(request, reply, 'browser_bridge.ext.heartbeat', auth.userId)) {
          return reply
        }
        const body = asRecord(request.body)
        const approvedTabs = validateApprovedTabs(body.approvedTabs)
        const now = nowIso()
        // Persist last_seen_at strictly while unrevoked BEFORE touching in-memory
        // relay state so a racing heartbeat can never resurrect a revoked token.
        const updated = await db.run(
          `UPDATE browser_extension_tokens
              SET last_seen_at = $1
            WHERE id = $2 AND org_id = $3 AND user_id = $4 AND revoked_at IS NULL`,
          [now, auth.tokenId, auth.orgId, auth.userId],
        )
        if (updated === 0) {
          return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
        }
        registry.recordHeartbeat(auth.orgId, auth.userId, auth.tokenId, approvedTabs)
        return reply.header('cache-control', 'no-store').send({
          ok: true,
          serverTime: now,
          approvedCount: approvedTabs.length,
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.get(
    '/api/browser-bridge/extension/poll',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        if (enforceRateLimit(request, reply, 'browser_bridge.ext.poll.ip')) return reply
        const auth = await authenticateBrowserExtensionBearer(db, request.headers.authorization, {
          enforceLegalAcceptance,
        })
        if (!auth) {
          return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
        }
        if (enforceUserRateLimit(request, reply, 'browser_bridge.ext.poll', auth.userId)) {
          return reply
        }
        const waitMs = parseWaitMs(request.query)
        const wantsSse =
          typeof request.headers.accept === 'string' &&
          request.headers.accept.toLowerCase().includes('text/event-stream')

        const controller = new AbortController()
        const onClose = () => controller.abort()
        request.raw.once('close', onClose)
        try {
          const commands = await registry.waitForCommands(
            auth.orgId,
            auth.userId,
            auth.tokenId,
            waitMs,
            controller.signal,
          )
          if (wantsSse) {
            const chunks = commands.map(
              (cmd) => `event: command\ndata: ${JSON.stringify(cmd)}\n\n`,
            )
            chunks.push(`event: ping\ndata: ${JSON.stringify({ serverTime: nowIso() })}\n\n`)
            return reply
              .code(200)
              .header('content-type', 'text/event-stream; charset=utf-8')
              .header('cache-control', 'no-cache, no-transform')
              .send(chunks.join(''))
          }
          return reply.header('cache-control', 'no-store').send({
            commands,
            serverTime: nowIso(),
          })
        } finally {
          request.raw.removeListener('close', onClose)
        }
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post(
    '/api/browser-bridge/extension/result',
    { bodyLimit: MAX_EXTENSION_RESULT_BODY_BYTES },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        if (enforceRateLimit(request, reply, 'browser_bridge.ext.result.ip')) return reply
        const auth = await authenticateBrowserExtensionBearer(db, request.headers.authorization, {
          enforceLegalAcceptance,
        })
        if (!auth) {
          return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
        }
        if (enforceUserRateLimit(request, reply, 'browser_bridge.ext.result', auth.userId)) {
          return reply
        }
        const body = asRecord(request.body)
        const commandId = typeof body.commandId === 'string' ? body.commandId.trim() : ''
        if (!commandId) {
          return reply.code(400).header('cache-control', 'no-store').send({ error: 'commandId is required' })
        }
        const ok = body.ok === true
        let accepted = false
        if (ok) {
          const validated = validateExtensionResultData(body.data)
          if (!validated.ok) {
            return reply.code(400).header('cache-control', 'no-store').send({ error: validated.error })
          }
          accepted = registry.submitCommandResult(auth.orgId, auth.userId, auth.tokenId, commandId, {
            ok: true,
            data: validated.data,
          })
        } else {
          const errMsg =
            typeof body.error === 'string' && body.error.trim()
              ? body.error.trim().slice(0, 500)
              : 'Chrome extension command failed.'
          accepted = registry.submitCommandResult(auth.orgId, auth.userId, auth.tokenId, commandId, {
            ok: false,
            error: errMsg,
          })
        }
        if (!accepted) {
          return reply.code(404).header('cache-control', 'no-store').send({ error: 'pending command not found' })
        }
        return reply.header('cache-control', 'no-store').send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Run-scoped Streamable HTTP MCP endpoint (`/api/browser-bridge/mcp`)     */
  /* ----------------------------------------------------------------------- */

  app.delete(BROWSER_BRIDGE_MCP_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    if (enforceRateLimit(request, reply, 'browser_bridge.mcp.delete')) return reply
    const token = readLinearBearerToken(request.headers.authorization)
    const grant = token ? registry.resolveGrant(token) : null
    if (!token || !grant) {
      return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
    }
    registry.revokeGrant(token)
    return reply.code(204).header('cache-control', 'no-store').send()
  })

  app.post(BROWSER_BRIDGE_MCP_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    if (enforceRateLimit(request, reply, 'browser_bridge.mcp.ip')) return reply
    const token = readLinearBearerToken(request.headers.authorization)
    const grant = token ? registry.resolveGrant(token) : null
    if (!token || !grant) {
      return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
    }
    if (enforceUserRateLimit(request, reply, 'browser_bridge.mcp', grant.userId)) {
      return reply
    }

    const body = asRecord(request.body) as JsonRpcRequest
    const method = typeof body.method === 'string' ? body.method : ''
    const id = body.id
    if (!method) return rpcError(reply, id, -32600, 'Invalid Request: missing method')

    const live = await runLiveBrowserBridgeChecks(
      db,
      registry,
      token,
      grant,
      enforceLegalAcceptance,
    )
    if (!live.ok) return rpcOk(reply, id, live.error)

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return reply.code(202).header('cache-control', 'no-store').send()
    }

    switch (method) {
      case 'initialize':
        return rpcOk(reply, id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: BROWSER_BRIDGE_MCP_SERVER_NAME, version: '0.4.0' },
        })

      case 'ping':
        return rpcOk(reply, id, {})

      case 'tools/list':
        return rpcOk(reply, id, {
          tools: BROWSER_BRIDGE_TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        })

      case 'tools/call': {
        const params = asRecord(body.params)
        const rawToolName = typeof params.name === 'string' ? params.name.trim() : ''
        if (!rawToolName) {
          return rpcError(reply, id, -32602, 'Invalid params: tool name is required')
        }
        const rawArgs = asRecord(params.arguments)
        let validated
        try {
          validated = validateBrowserToolCall(rawToolName, rawArgs)
        } catch (err) {
          return rpcOk(reply, id, toolError(err instanceof Error ? err.message : 'invalid arguments'))
        }

        const isWrite = BROWSER_BRIDGE_WRITE_TOOLS.has(validated.toolName)

        // List approved tabs does not need a tab round-trip; serves live heartbeat state.
        if (validated.toolName === 'chrome_list_approved_tabs') {
          const relay = registry.getRelayStatus(grant.orgId, grant.userId)
          await writeAudit(db, {
            orgId: grant.orgId,
            actorUserId: grant.userId,
            action: AUDIT_ACTIONS.browserBridgeToolCall,
            targetType: 'conversation',
            targetId: grant.conversationId,
            metadata: {
              toolName: validated.toolName,
              access: 'read',
              online: relay.online,
              approvedTabCount: relay.approvedTabs.length,
              ok: true,
              runId: grant.runId,
            },
            ip: clientIp(request),
          })
          return rpcOk(reply, id, {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  note: BROWSER_BRIDGE_UNTRUSTED_NOTE,
                  online: relay.online,
                  approvedTabs: relay.approvedTabs,
                }),
              },
            ],
          })
        }

        // Plan mode refuses every write tool immediately before approval or dispatch.
        if (isWrite && live.planMode) {
          return rpcOk(
            reply,
            id,
            toolError(
              `Chrome write tool "${validated.toolName}" is blocked in Plan mode. Only read-only tools (chrome_list_approved_tabs, chrome_read_tab, chrome_screenshot_tab) are permitted.`,
            ),
          )
        }

        // Enforce explicit per-tab consent on the hub before approval or dispatch.
        const tabId = validated.tabId!
        const approvedTab = registry.findApprovedTab(grant.orgId, grant.userId, tabId)
        if (!approvedTab) {
          const relay = registry.getRelayStatus(grant.orgId, grant.userId)
          if (!relay.online) {
            return rpcOk(
              reply,
              id,
              toolError(
                'Your Overseeker Chrome extension is offline. Open Chrome and verify the extension is connected.',
              ),
            )
          }
          return rpcOk(
            reply,
            id,
            toolError(
              `Tab ${tabId} is not approved in your Overseeker Chrome extension. Open the extension popup on that tab and click "Allow Overseeker on this tab" first.`,
            ),
          )
        }

        // Write tools require explicit per-call user approval in the live chat stream.
        if (isWrite) {
          const gate = registry.requestWriteApproval(token, {
            toolName: validated.toolName,
            argsPreview: sanitizeBrowserArgsPreview(validated.toolName, validated.args, approvedTab),
          })
          if (gate.kind === 'gone') {
            return rpcOk(reply, id, toolError('This run was cancelled; Chrome action was not dispatched.'))
          }
          if (gate.kind === 'no_host') {
            return rpcOk(
              reply,
              id,
              toolError('The hub could not ask the user to approve this Chrome write action, so it was refused.'),
            )
          }

          const isClientGone = () =>
            gate.isDisconnected() ||
            reply.raw.destroyed ||
            request.socket.destroyed ||
            Boolean(reply.raw.socket?.destroyed)
          const onClose = () => {
            if (!reply.raw.writableEnded) gate.disconnect()
          }
          reply.raw.once('close', onClose)
          request.socket.once('close', onClose)
          try {
            await writeAudit(db, {
              orgId: grant.orgId,
              actorUserId: grant.userId,
              action: AUDIT_ACTIONS.browserBridgeApprovalRequested,
              targetType: 'conversation',
              targetId: grant.conversationId,
              metadata: {
                toolName: validated.toolName,
                tabId,
                tabOrigin: approvedTab.origin,
                requestId: gate.requestId,
                runId: grant.runId,
              },
              ip: clientIp(request),
            })
            const outcome = await gate.promise
            await writeAudit(db, {
              orgId: grant.orgId,
              actorUserId: grant.userId,
              action: AUDIT_ACTIONS.browserBridgeApprovalResolved,
              targetType: 'conversation',
              targetId: grant.conversationId,
              metadata: {
                toolName: validated.toolName,
                tabId,
                tabOrigin: approvedTab.origin,
                requestId: outcome.requestId,
                decision: outcome.decision,
                reason: outcome.reason,
                waitedMs: outcome.waitedMs,
                runId: grant.runId,
              },
              ip: clientIp(request),
            })
            if (isClientGone() || outcome.decision !== 'allowed') {
              return rpcOk(
                reply,
                id,
                toolError(
                  `The user did not approve Chrome write action "${validated.toolName}" (${outcome.reason}). Nothing was changed in Chrome.`,
                ),
              )
            }
            // Re-verify all live invariants after the human approval wait!
            const afterApproval = await runLiveBrowserBridgeChecks(
              db,
              registry,
              token,
              grant,
              enforceLegalAcceptance,
            )
            if (!afterApproval.ok) return rpcOk(reply, id, afterApproval.error)
            if (afterApproval.planMode) {
              return rpcOk(
                reply,
                id,
                toolError(
                  `Plan mode was enabled while waiting; Chrome write action "${validated.toolName}" was not dispatched.`,
                ),
              )
            }
            const stillApproved = registry.findApprovedTab(grant.orgId, grant.userId, tabId)
            if (!stillApproved || stillApproved.origin !== approvedTab.origin) {
              return rpcOk(
                reply,
                id,
                toolError(
                  `Tab ${tabId} is no longer approved (or navigated to a different origin) after approval; action cancelled.`,
                ),
              )
            }
            if (isClientGone()) {
              return rpcOk(reply, id, toolError('Connection closed before dispatch; nothing was sent.'))
            }
          } finally {
            reply.raw.removeListener('close', onClose)
            request.socket.removeListener('close', onClose)
          }
        }

        // Dispatch command to the paired Chrome extension holding this approved tab.
        const outcome = await registry.dispatchCommand(
          grant.orgId,
          grant.userId,
          { tool: validated.toolName, args: validated.args },
          {
            ...(options.commandTimeoutMs !== undefined ? { timeoutMs: options.commandTimeoutMs } : {}),
            targetTokenId: approvedTab.tokenId ?? null,
          },
        )

        await writeAudit(db, {
          orgId: grant.orgId,
          actorUserId: grant.userId,
          action: AUDIT_ACTIONS.browserBridgeToolCall,
          targetType: 'conversation',
          targetId: grant.conversationId,
          metadata: {
            toolName: validated.toolName,
            access: isWrite ? 'write' : 'read',
            tabId,
            tabOrigin: approvedTab.origin,
            ok: outcome.ok,
            runId: grant.runId,
          },
          ip: clientIp(request),
        })

        if (!outcome.ok) {
          return rpcOk(reply, id, toolError(outcome.error ?? 'Chrome extension command failed.'))
        }

        const dataObj = asRecord(outcome.data)
        if (validated.toolName === 'chrome_screenshot_tab' && typeof dataObj.imageBase64 === 'string') {
          const mimeType = typeof dataObj.mimeType === 'string' ? dataObj.mimeType : 'image/png'
          return rpcOk(reply, id, {
            content: [
              { type: 'text', text: BROWSER_BRIDGE_UNTRUSTED_NOTE },
              { type: 'image', data: dataObj.imageBase64, mimeType },
              {
                type: 'text',
                text: JSON.stringify({
                  note: BROWSER_BRIDGE_UNTRUSTED_NOTE,
                  tabId,
                  origin: approvedTab.origin,
                  title: approvedTab.title,
                  sizeBytes: dataObj.sizeBytes ?? null,
                }),
              },
            ],
          })
        }

        return rpcOk(reply, id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                note: BROWSER_BRIDGE_UNTRUSTED_NOTE,
                tool: validated.toolName,
                tabId,
                origin: approvedTab.origin,
                result: outcome.data ?? null,
              }),
            },
          ],
        })
      }

      default:
        return rpcError(reply, id, -32601, `Method not found: ${method}`)
    }
  })
}
