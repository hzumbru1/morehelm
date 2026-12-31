/**
 * Streamable HTTP MCP endpoint for Agent Computer Use:
 *
 *   POST   /api/computer-use/mcp   JSON-RPC 2.0 MCP endpoint (run-scoped Bearer token)
 *   DELETE /api/computer-use/mcp   204 session close acknowledgement
 *
 * Only active run-scoped grants issued by `routes/chat.ts` are accepted.
 * Every `tools/call` re-verifies org membership, governance, the
 * conversation's own live toggles (computer use still on, same owner
 * and device, plan mode as it stands now — #69), and device ownership
 * and connection status via `loadDeviceForUse`, then records a
 * `device.desktop_access` audit row without ever logging typed text.
 * The grant's snapshot only ever narrows: turning plan mode on
 * mid-run blocks mutation immediately, while turning it off mid-run
 * does not hand a running agent powers its run didn't start with.
 *
 * Terms acceptance is re-verified the same way (#66). The run starter
 * already refuses a non-accepting actor, so this covers the grant that
 * was live when the terms changed, and the one issued by a run that
 * started before anybody checked.
 *
 * This route is also where the hub asks permission, because it's the
 * only place that can. Whether the harness on the device raises its own
 * permission request depends on a config file on that device, and a
 * device set to allow MCP tools used to give the agent unmediated
 * clicking for a whole run. The hub implements these tools, though, so
 * it holds the first mutating call of a run open until the owner answers
 * a card in the chat (see src/computer-use.ts for the state machine and
 * docs/computer-use-approvals.md for the shape and its limits). The
 * order matters and isn't negotiable: validate the action, run every
 * live check, wait if the call would act, then run every live check
 * again in full before dispatch. A person can take minutes to answer,
 * and a toggle-off, a disconnect or a governance change landing in
 * that span has to stop the very call they just said no to.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS } from '../audit.js'
import { loadDeviceForUse, writeDeviceUseAudit, type DeviceAccessRow } from '../device-access.js'
import { getOrgGovernancePolicy } from '../org-governance.js'
import {
  OpenTerminalRequestError,
  captureOpenTerminalDesktopScreenshot,
  getOpenTerminalDesktopStatus,
  parseOpenTerminalConfig,
  runOpenTerminalDesktopActions,
} from '../device/open-terminal.js'
import {
  COMPUTER_USE_MCP_PATH,
  COMPUTER_USE_MCP_SERVER_NAME,
  COMPUTER_USE_MUTATING_TOOLS,
  COMPUTER_USE_TOOLS,
  type ComputerUseGrant,
  type ComputerUseRegistry,
} from '../computer-use.js'
import type { ComputerUseApprovalReason, ComputerUseFirstAction } from '@morehelm/shared'
import {
  hasAcceptedCurrentTerms,
  legalAcceptanceEnforcedByDefault,
} from '../legal-acceptance.js'

const MCP_PROTOCOL_VERSION = '2025-03-26'
const MAX_TYPE_TEXT_LENGTH = 4000
const KEY_COMBO_RE = /^[A-Za-z0-9_+]+$/

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

function readBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(\S.*)$/i.exec(header.trim())
  return match?.[1]?.trim() || null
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

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readCoord(args: Record<string, unknown>, field: 'x' | 'y'): number {
  const raw = args[field]
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 100_000) {
    throw new Error(`${field} must be a non-negative finite number`)
  }
  return Math.round(raw)
}

function buildDesktopAction(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  switch (toolName) {
    case 'desktop_click': {
      const x = readCoord(args, 'x')
      const y = readCoord(args, 'y')
      const isDouble = args.double === true
      const button = args.button
      if (button !== undefined && button !== 'left' && button !== 'middle' && button !== 'right') {
        throw new Error('button must be left, middle, or right')
      }
      if (isDouble) {
        return { action: 'double_click', x, y }
      }
      return button && button !== 'left'
        ? { action: 'click', x, y, button }
        : { action: 'click', x, y }
    }
    case 'desktop_type': {
      const text = args.text
      if (typeof text !== 'string' || text.length === 0) {
        throw new Error('text must be a non-empty string')
      }
      if (text.length > MAX_TYPE_TEXT_LENGTH) {
        throw new Error(`text must be at most ${MAX_TYPE_TEXT_LENGTH} characters`)
      }
      return { action: 'type', text }
    }
    case 'desktop_key': {
      const raw = args.key
      if (typeof raw !== 'string') throw new Error('key must be a string')
      const key = raw.trim()
      if (!key || !KEY_COMBO_RE.test(key)) {
        throw new Error('key must match letters, digits, "_" and "+" (e.g. Return, ctrl+c)')
      }
      return { action: 'key', key }
    }
    case 'desktop_scroll': {
      const x = readCoord(args, 'x')
      const y = readCoord(args, 'y')
      const direction = args.direction
      if (
        direction !== 'up' &&
        direction !== 'down' &&
        direction !== 'left' &&
        direction !== 'right'
      ) {
        throw new Error('direction must be up, down, left, or right')
      }
      const amountRaw = args.amount
      const amount =
        typeof amountRaw === 'number' && Number.isFinite(amountRaw) && amountRaw > 0
          ? Math.min(50, Math.round(amountRaw))
          : 3
      return { action: 'scroll', x, y, direction, amount }
    }
    default:
      throw new Error(`unknown desktop action tool: ${toolName}`)
  }
}

/** The validated action, in the shape the owner's approval card shows. */
function firstActionOf(toolName: string, action: Record<string, unknown>): ComputerUseFirstAction {
  const tool = toolName as ComputerUseFirstAction['tool']
  switch (tool) {
    case 'desktop_type':
      return { tool, text: action.text as string }
    case 'desktop_key':
      return { tool, key: action.key as string }
    case 'desktop_scroll':
      return {
        tool,
        x: action.x as number,
        y: action.y as number,
        direction: action.direction as string,
        amount: action.amount as number,
      }
    default:
      return {
        tool,
        x: action.x as number,
        y: action.y as number,
        ...(action.button ? { button: action.button as string } : {}),
        ...(action.action === 'double_click' ? { double: true } : {}),
      }
  }
}

/**
 * What the agent is told when a desktop action doesn't happen. The
 * wording does real work here: a denial that reads like a transient
 * error gets retried all run, so each reason says whether asking again
 * could ever help.
 */
function approvalRefusal(reason: ComputerUseApprovalReason): string {
  switch (reason) {
    case 'denied':
      return 'The device owner denied desktop actions for this run. Nothing was clicked, typed or scrolled, and actions stay refused for the rest of this run — don\'t retry them. Looking (desktop_status, desktop_screenshot) still works; explain what you can see and what you would have done.'
    case 'timeout':
      return 'The device owner didn\'t answer the approval card in time, so the hub treated silence as no. Nothing was clicked, typed or scrolled, and actions stay refused for the rest of this run — don\'t retry them. Looking (desktop_status, desktop_screenshot) still works.'
    case 'plan_mode':
      return 'Plan mode went on while this action was waiting for approval, so the hub didn\'t dispatch it. Only read-only desktop inspection (desktop_status, desktop_screenshot) is permitted now. If the work needs acting, say so in your reply and let the owner turn plan mode off.'
    case 'toggle_off':
      return 'The owner switched computer use off for this conversation while this action was waiting, so the hub didn\'t dispatch it and revoked desktop access for this run. Turning it back on applies to the next run, so finish with what you can see and say what you would have done.'
    case 'cancelled':
      return 'This run was cancelled while the action was waiting for approval; desktop access revoked and nothing was dispatched.'
    case 'run_finished':
      return 'This run finished while the action was waiting for approval; desktop access revoked and nothing was dispatched.'
    case 'device_disconnected':
      return 'The device was disconnected while this action was waiting for approval; desktop access revoked and nothing was dispatched.'
    case 'device_deleted':
      return 'The device was deleted while this action was waiting for approval; desktop access revoked and nothing was dispatched.'
    case 'governance_off':
      return 'Computer use was disabled by workspace governance policy while this action was waiting; desktop access revoked and nothing was dispatched.'
    case 'member_cleanup':
      return 'The account that owns this run is no longer a workspace member; desktop access revoked and nothing was dispatched.'
    case 'transport_disconnect':
      return 'The connection carrying this call went away before the owner answered, so the hub withdrew the approval card and dispatched nothing. Calling the action again asks again.'
    default:
      return 'Desktop access was revoked while this action was waiting for approval; nothing was dispatched.'
  }
}

type LiveDesktop =
  | { device: DeviceAccessRow; config: NonNullable<ReturnType<typeof parseOpenTerminalConfig>> }
  | { error: Record<string, unknown> }

async function handleToolCall(
  db: Db,
  registry: ComputerUseRegistry,
  token: string,
  grant: ComputerUseGrant,
  request: FastifyRequest,
  reply: FastifyReply,
  toolName: string,
  rawArgs: unknown,
  enforceLegalAcceptance: boolean,
): Promise<Record<string, unknown>> {
  const known = COMPUTER_USE_TOOLS.some((t) => t.name === toolName)
  if (!known) {
    return toolError(`Unknown tool: ${toolName}`)
  }
  const mutating = COMPUTER_USE_MUTATING_TOOLS.has(toolName)

  // Validate before anything else. An approval card has to show the
  // exact action the hub would dispatch, and there's no sense asking a
  // person about coordinates the hub was going to refuse anyway.
  let action: Record<string, unknown> | null = null
  if (mutating) {
    try {
      action = buildDesktopAction(toolName, asRecord(rawArgs))
    } catch (err) {
      return toolError(err instanceof Error ? err.message : 'invalid desktop action')
    }
  }

  /**
   * Every live check, as one unit, because a mutating call runs it
   * twice: once before the approval wait and once in full after an
   * allow. Splitting it into "the checks that matter before" and "the
   * ones worth repeating" is how one of them quietly stops being
   * repeated, and the span between the two runs is now as long as a
   * person takes to answer a card.
   */
  const liveChecks = async (): Promise<LiveDesktop> => {
    // Re-verify live org membership and workspace governance on every tool call;
    // revoke the grant immediately on failure so a removed member or disabled
    // workspace policy cannot continue operating a desktop mid-run.
    const membership = await db.get<{ role: string }>(
      'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
      [grant.orgId, grant.userId],
    )
    if (!membership) {
      registry.revokeGrant(token, 'member_cleanup')
      return { error: toolError('Your workspace membership is no longer active; desktop access revoked.') }
    }

    // The grant is a capability somebody was handed, not a session, so
    // the HTTP legal gate never saw it (#66). Revoke rather than merely
    // refuse: a terms version the owner hasn't accepted isn't going to
    // be accepted by the agent holding this token, and leaving the grant
    // live would let it work again the moment they do accept, mid-run,
    // without anybody deciding that run should continue.
    if (enforceLegalAcceptance && !(await hasAcceptedCurrentTerms(db, grant.userId))) {
      registry.revokeGrant(token)
      return {
        error: toolError(
          'The account that owns this run has not accepted the current terms; desktop access revoked.',
        ),
      }
    }

    const governance = await getOrgGovernancePolicy(db, grant.orgId)
    if (!governance.allowComputerUse) {
      registry.revokeGrant(token, 'governance_off')
      return { error: toolError('Computer use is disabled by workspace governance policy; desktop access revoked.') }
    }

    // The conversation's live state, not the grant's snapshot (#69): a
    // user who switches computer use off, archives or deletes the
    // conversation, or turns plan mode on mid-run means it now, not at
    // the next run. Owner/device drift is treated the same way. This
    // runs twice inside each pass — once up front, and again as the last
    // check, because the device load in between awaits the database and
    // a toggle-off landing in that span may not have revoked the grant
    // yet if it arrived by a route that doesn't know about approvals.
    const checkConversation = async (): Promise<Record<string, unknown> | null> => {
      const conversation = await db.get<{
        user_id: string
        device_id: string
        computer_use: number
        plan_mode: number
        archived_at: string | null
      }>(
        'SELECT user_id, device_id, computer_use, plan_mode, archived_at FROM conversations WHERE id = $1 AND org_id = $2',
        [grant.conversationId, grant.orgId],
      )
      if (
        !conversation ||
        conversation.user_id !== grant.userId ||
        conversation.device_id !== grant.deviceId ||
        conversation.computer_use !== 1 ||
        conversation.archived_at
      ) {
        registry.revokeGrant(token, 'toggle_off')
        return toolError(
          'Computer use is no longer enabled for this conversation; desktop access revoked.',
        )
      }
      if ((grant.planMode || conversation.plan_mode === 1) && mutating) {
        return toolError(
          `Tool "${toolName}" is blocked because this conversation is in plan mode. Only read-only desktop inspection (desktop_status, desktop_screenshot) is permitted.`,
        )
      }
      return null
    }
    const conversationError = await checkConversation()
    if (conversationError) return { error: conversationError }

    let config
    let device
    try {
      device = await loadDeviceForUse(db, grant.orgId, grant.userId, grant.deviceId, 'full')
      if (device.kind !== 'open-terminal') {
        return { error: toolError('Device does not support desktop control (only open-terminal devices do).') }
      }
      config = parseOpenTerminalConfig(device.config_json)
      if (!config) {
        return { error: toolError('Device has no open-terminal baseUrl configured.') }
      }
    } catch (err) {
      registry.revokeGrant(token, 'device_disconnected')
      return { error: toolError(err instanceof Error ? err.message : 'Device is no longer available.') }
    }

    // Last checks before touching the device, with nothing awaited
    // between them and what follows. The conversation goes first: a
    // toggle-off or plan-mode flip that landed while the device load
    // above was awaiting the database doesn't necessarily revoke the
    // grant, so the grant check alone let exactly that call through —
    // the one the user had just said no to. Then the grant itself,
    // which a cancel in the same span revoked synchronously (#69).
    const finalConversationError = await checkConversation()
    if (finalConversationError) return { error: finalConversationError }
    if (!registry.resolveGrant(token)) {
      return { error: toolError('This run was cancelled; desktop access revoked.') }
    }
    return { device, config }
  }

  const first = await liveChecks()
  if ('error' in first) return first.error
  let { device, config } = first

  /**
   * Approval audit rows. The metadata is a closed list — conversation,
   * run, request, the canonical first tool, and on resolution the
   * decision, reason and wait — because org admins can read audit rows
   * for devices they aren't allowed to use. Typed text, key combos,
   * coordinates and anything off the screen would leak straight across
   * the isolation line, so none of it is even in scope here.
   */
  const auditApproval = (
    auditAction: string,
    requestId: string,
    firstTool: string,
    extra: Record<string, unknown> = {},
  ) =>
    writeDeviceUseAudit(db, {
      orgId: device.org_id,
      actorUserId: grant.userId,
      action: auditAction,
      deviceId: device.id,
      ownerUserId: device.owner_user_id,
      request,
      metadata: {
        conversationId: grant.conversationId,
        runId: grant.runId,
        requestId,
        firstTool,
        ...extra,
      },
    })

  let approvalId: string | null = registry.approvalIdFor(token)
  if (mutating && action) {
    const gate = registry.beginApproval(token, {
      firstAction: firstActionOf(toolName, action),
      deviceName: device.name,
    })
    if (gate.kind === 'gone') {
      return toolError('This run was cancelled; desktop access revoked.')
    }
    if (gate.kind === 'no_host') {
      // Fail closed. A grant with no run stream bound to it has nobody
      // the hub could ask, and "couldn't ask" is not an allow.
      return toolError(
        'The hub couldn\'t ask the device owner about desktop actions for this run, so it didn\'t dispatch this one. Looking (desktop_status, desktop_screenshot) still works.',
      )
    }
    if (gate.kind === 'denied') return toolError(approvalRefusal(gate.reason))
    if (gate.kind === 'busy') {
      return toolError(
        `Another desktop action (${gate.firstTool}) is already waiting for the device owner's approval on this run. Nothing was dispatched for this call. Wait for the first action to resolve before calling more desktop actions; if the owner allows it, subsequent actions will run without asking again.`,
      )
    }
    if (gate.kind === 'pending') {
      // A harness that gives up on a long call, or a tunnel that cuts
      // it, shows up here as the response socket closing before the hub
      // wrote anything. Keep the listener attached through the post-allow
      // re-checks too so a disconnect landing right after approval still
      // marks the waiter gone and never dispatches a ghost action.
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
        if (gate.created) {
          await auditApproval(
            AUDIT_ACTIONS.deviceComputerUseApprovalRequested,
            gate.requestId,
            gate.firstTool,
          )
        }
        const outcome = await gate.promise
        if (gate.created) {
          await auditApproval(
            AUDIT_ACTIONS.deviceComputerUseApprovalResolved,
            outcome.requestId,
            outcome.firstTool,
            { decision: outcome.decision, reason: outcome.reason, waitedMs: outcome.waitedMs },
          )
        }
        if (isClientGone()) {
          return toolError(approvalRefusal('transport_disconnect'))
        }
        if (outcome.decision !== 'allowed') return toolError(approvalRefusal(outcome.reason))
        approvalId = outcome.requestId
        // The whole point of asking is lost if the answer is applied to a
        // world that moved. Membership, terms, governance, the
        // conversation's toggles, the device and the grant all get checked
        // again, and dispatch uses the device this pass loaded rather than
        // the one from before the wait.
        const again = await liveChecks()
        if ('error' in again) return again.error
        if (isClientGone()) {
          return toolError(approvalRefusal('transport_disconnect'))
        }
        ;({ device, config } = again)
      } finally {
        reply.raw.removeListener('close', onClose)
        request.socket.removeListener('close', onClose)
      }
    } else {
      approvalId = gate.requestId
    }
  }

  const auditAccess = () =>
    writeDeviceUseAudit(db, {
      orgId: device.org_id,
      actorUserId: grant.userId,
      action: AUDIT_ACTIONS.deviceDesktopAccess,
      deviceId: device.id,
      ownerUserId: device.owner_user_id,
      request,
      metadata: {
        surface: 'agent_computer_use',
        tool: toolName,
        conversationId: grant.conversationId,
        runId: grant.runId,
        ...(approvalId ? { approvalId } : {}),
      },
    })

  try {
    if (toolName === 'desktop_status') {
      const status = await getOpenTerminalDesktopStatus(config)
      return {
        content: [{ type: 'text', text: JSON.stringify(status) }],
      }
    }

    if (toolName === 'desktop_screenshot') {
      const image = await captureOpenTerminalDesktopScreenshot(config)
      await auditAccess()
      return {
        content: [
          { type: 'image', data: image.toString('base64'), mimeType: 'image/png' },
          { type: 'text', text: `Captured desktop screenshot (${image.length} bytes PNG).` },
        ],
      }
    }

    const image = await runOpenTerminalDesktopActions(config, { actions: [action] })
    await auditAccess()
    return {
      content: [
        { type: 'image', data: image.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: `Executed ${toolName} and captured updated screenshot.` },
      ],
    }
  } catch (err) {
    if (err instanceof OpenTerminalRequestError) {
      return toolError(`Desktop call failed (${err.kind}): ${err.message}`)
    }
    return toolError(err instanceof Error ? err.message : 'Desktop tool call failed')
  }
}

export function registerComputerUseRoutes(
  app: FastifyInstance,
  db: Db,
  registry: ComputerUseRegistry,
  options: { enforceLegalAcceptance?: boolean } = {},
): void {
  const enforceLegalAcceptance =
    options.enforceLegalAcceptance ?? legalAcceptanceEnforcedByDefault()
  app.delete(COMPUTER_USE_MCP_PATH, async (request, reply) => {
    const token = readBearerToken(request)
    const grant = token ? registry.resolveGrant(token) : null
    if (!token || !grant) {
      return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
    }
    registry.revokeGrant(token)
    return reply.code(204).header('cache-control', 'no-store').send()
  })

  app.post(COMPUTER_USE_MCP_PATH, async (request, reply) => {
    const token = readBearerToken(request)
    const grant = token ? registry.resolveGrant(token) : null
    if (!token || !grant) {
      return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
    }

    const body = asRecord(request.body) as JsonRpcRequest
    const method = typeof body.method === 'string' ? body.method : ''
    const id = body.id

    if (!method) {
      return rpcError(reply, id, -32600, 'Invalid Request: missing method')
    }

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return reply.code(202).header('cache-control', 'no-store').send()
    }

    switch (method) {
      case 'initialize':
        return rpcOk(reply, id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: {
            name: COMPUTER_USE_MCP_SERVER_NAME,
            version: '0.13.2',
          },
        })

      case 'ping':
        return rpcOk(reply, id, {})

      case 'tools/list':
        return rpcOk(reply, id, { tools: COMPUTER_USE_TOOLS })

      case 'tools/call': {
        const params = asRecord(body.params)
        const name = typeof params.name === 'string' ? params.name : ''
        if (!name) {
          return rpcError(reply, id, -32602, 'Invalid params: tool name is required')
        }
        const result = await handleToolCall(db, registry, token, grant, request, reply, name, params.arguments, enforceLegalAcceptance)
        return rpcOk(reply, id, result)
      }

      default:
        return rpcError(reply, id, -32601, `Method not found: ${method}`)
    }
  })
}
