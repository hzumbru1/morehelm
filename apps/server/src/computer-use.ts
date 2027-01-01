/**
 * Agent computer use: run-scoped capability grants, the hub-enforced
 * approval gate, and Open Terminal desktop tool definitions.
 *
 * When a conversation enables `computerUse` on an `open-terminal` device,
 * the hub issues a short-lived, run-scoped bearer token bound strictly to
 * `(orgId, userId, deviceId, conversationId, runId, planMode)` and attaches
 * the hub's Streamable HTTP MCP endpoint (`/api/computer-use/mcp`) to the ACP
 * session. Every tool call re-checks live device ownership/connection via
 * `loadDeviceForUse`, honors plan mode, audits `device.desktop_access`
 * without ever recording typed text, and stops working the instant the run
 * finishes and revokes its grant.
 *
 * The approval gate lives here, next to the grants, on purpose. The hub
 * implements the desktop tools itself, so it doesn't have to hope the
 * harness on the device is configured to ask before calling an MCP tool —
 * it can simply not dispatch the first mutating call of a run until the
 * device's owner answers a card in the chat. Looking (status, screenshot)
 * follows the conversation toggle the owner already set; acting asks once
 * per run. Per-app granularity isn't available on the pixel path, because
 * nothing here knows which app a coordinate lands in.
 *
 * Keeping the state machine in the registry is what makes the endings
 * honest. Every revocation already funnels through this module — cancel,
 * run finish, device disconnect and delete, member cleanup, governance
 * switching computer use off — so a pending wait wakes with "no" on all of
 * them without each caller having to remember an approval might be open.
 * The chat routes bind a small host interface to the grant once the run
 * state exists; the host only carries events into that run's stream. A
 * grant with no host can't act at all, because there's nobody the hub
 * could ask, and "couldn't ask" must never quietly become "allowed".
 */
import { createHash, randomBytes } from 'node:crypto'
import { acceptLeasedGrantToken } from './acp/session-grant-lease.js'
import type {
  ComputerUseApprovalReason,
  ComputerUseFirstAction,
  StreamEvent,
} from '@morehelm/shared'
import { createMemoryFenceFilter } from '@morehelm/shared'

export const COMPUTER_USE_MCP_PATH = '/api/computer-use/mcp'
export const COMPUTER_USE_MCP_SERVER_NAME = 'morehelm-desktop'
export const DEFAULT_COMPUTER_USE_GRANT_TTL_MS = 2 * 60 * 60_000
/** How long the hub holds a desktop tool call open waiting for the owner. */
export const COMPUTER_USE_APPROVAL_TIMEOUT_MS = 10 * 60_000
export const COMPUTER_USE_ALLOW_OPTION = 'allow-run'
export const COMPUTER_USE_DENY_OPTION = 'deny'
export const COMPUTER_USE_APPROVAL_OPTIONS: { id: string; label: string }[] = [
  { id: COMPUTER_USE_ALLOW_OPTION, label: 'Allow for this run' },
  { id: COMPUTER_USE_DENY_OPTION, label: 'Deny' },
]

export const COMPUTER_USE_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'desktop_click',
  'desktop_type',
  'desktop_key',
  'desktop_scroll',
])

export const COMPUTER_USE_PROMPT_GUIDANCE = [
  'Computer use is enabled for this conversation.',
  'You have MCP tools from "morehelm-desktop" to inspect and operate the user\'s desktop GUI on their own device:',
  '- desktop_status: check screen dimensions and availability.',
  '- desktop_screenshot: capture the current desktop screen (returns PNG).',
  '- desktop_click: click or double-click at natural pixel coordinates (x, y).',
  '- desktop_type: type literal text into the focused control.',
  '- desktop_key: send a key or shortcut combo (e.g. Return, Tab, Escape, ctrl+l).',
  '- desktop_scroll: scroll at (x, y) in a direction (up, down, left, right).',
  'Always inspect a screenshot first to verify coordinates before clicking or typing, and verify the resulting screenshot after each action.',
  'The hub asks the device owner before your first desktop action in a run, so that one call may take minutes to return while a person decides. The screen can change during that wait: study the screenshot the call returns, and take a fresh screenshot before acting further if anything looks different from what you expected.',
  'If the owner denies desktop actions, or doesn\'t answer in time, actions stay refused for the rest of this run. Don\'t keep retrying them and don\'t look for another route to the GUI. Looking still works, so explain what you can see and what you would have done, and let the owner start a new run if they want you to act.',
].join('\n')

export interface ComputerUseGrantInput {
  orgId: string
  userId: string
  deviceId: string
  conversationId: string
  /** The run this grant belongs to; approvals and audit rows name it. */
  runId: string
  planMode: boolean
  ip?: string | null
  ttlMs?: number
  token?: string
}

export interface ComputerUseGrant {
  orgId: string
  userId: string
  deviceId: string
  conversationId: string
  runId: string
  planMode: boolean
  ip: string | null
  expiresAt: number
}

export type ComputerUseApprovalRequestEvent = Extract<
  StreamEvent,
  { type: 'computer_use.approval_request' }
>
export type ComputerUseApprovalResolvedEvent = Extract<
  StreamEvent,
  { type: 'computer_use.approval_resolved' }
>

/**
 * How a pending approval reaches the person who can answer it. The chat
 * routes bind one of these per run, once the run state exists, because
 * the run's event stream is theirs and stays private to them. Tests stub
 * the same two calls.
 */
export interface ComputerUseApprovalHost {
  onRequest(event: ComputerUseApprovalRequestEvent): void
  onResolve(event: ComputerUseApprovalResolvedEvent): void
}

/** Reasons that end a grant, as opposed to answering its card. */
export type ComputerUseRevocationReason = Extract<
  ComputerUseApprovalReason,
  | 'cancelled'
  | 'run_finished'
  | 'toggle_off'
  | 'device_disconnected'
  | 'device_deleted'
  | 'member_cleanup'
  | 'governance_off'
  | 'revoked'
>

/** How one approval wait ended. `firstTool` is canonical, never arguments. */
export interface ComputerUseApprovalOutcome {
  decision: 'allowed' | 'denied'
  reason: ComputerUseApprovalReason
  requestId: string
  firstTool: string
  waitedMs: number
}

/**
 * What the gate says about a mutating call, before any waiting happens.
 * Only one mutating call may wait on the approval card at a time:
 * parallel mutating calls arriving while the card is up are refused
 * cleanly (`busy`) so no unshown action can ride along behind the
 * action on the card. The waiting call gets a `disconnect` handle for
 * its transport socket and remembers if it left, so a later approval
 * can never dispatch a ghost action for a call nobody is holding.
 */
export type ComputerUseApprovalGate =
  | { kind: 'allowed'; requestId: string }
  | { kind: 'denied'; requestId: string; reason: 'denied' | 'timeout' }
  | { kind: 'busy'; requestId: string; firstTool: string }
  | { kind: 'no_host' }
  | { kind: 'gone' }
  | {
      kind: 'pending'
      requestId: string
      firstTool: string
      /** True only for the call that raised the card; it writes the audit rows. */
      created: boolean
      promise: Promise<ComputerUseApprovalOutcome>
      disconnect(): void
      isDisconnected(): boolean
    }

export interface IssuedComputerUseGrant {
  token: string
  revoke(reason?: ComputerUseRevocationReason): void
  /** Attach the run's event stream. Until this happens, acting fails closed. */
  bindHost(host: ComputerUseApprovalHost): void
}

export interface ComputerUseRegistry {
  issueGrant(input: ComputerUseGrantInput): IssuedComputerUseGrant
  resolveGrant(token: string): ComputerUseGrant | null
  revokeGrant(token: string, reason?: ComputerUseRevocationReason): boolean
  revokeForUser(orgId: string, userId: string, reason?: ComputerUseRevocationReason): number
  revokeForOrg(orgId: string, reason?: ComputerUseRevocationReason): number
  revokeForDevice(orgId: string, deviceId: string, reason?: ComputerUseRevocationReason): number
  revokeForConversation(
    orgId: string,
    conversationId: string,
    reason?: ComputerUseRevocationReason,
  ): number
  /**
   * Plan mode just went on for a conversation: a waiting card answers
   * "no" now, and an approval given earlier in the run stops covering
   * anything. The grant itself stays, because looking is exactly what
   * plan mode keeps. A denial stays a denial — flipping toggles isn't a
   * way to be asked again.
   */
  interruptForPlanMode(orgId: string, conversationId: string): number
  /**
   * Ask the gate about a mutating call. The caller validates the action
   * and runs its live checks first, so the card never asks about a call
   * the hub would have refused anyway, and it runs those checks again
   * in full after an allow, because a person can take minutes to answer
   * and the world doesn't hold still for them.
   */
  beginApproval(
    token: string,
    input: { firstAction: ComputerUseFirstAction; deviceName: string },
  ): ComputerUseApprovalGate
  /**
   * Answer a pending card for one exact run. Null means this registry
   * doesn't own that request id (it's the harness's own permission, or
   * it's gone); false means it does own it but the option wasn't one of
   * the two on the card, and the card stays up.
   */
  answerApproval(input: {
    orgId: string
    conversationId: string
    runId: string
    requestId: string
    optionId: string
  }): boolean | null
  /** The approval covering this grant, once the owner has allowed it. */
  approvalIdFor(token: string): string | null
  activeCount(): number
  revokeAll(reason?: ComputerUseRevocationReason): void
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

const liveRegistries = new Set<WeakRef<ComputerUseRegistry>>()

function forEachLiveRegistry(fn: (registry: ComputerUseRegistry) => number): number {
  let total = 0
  for (const ref of liveRegistries) {
    const reg = ref.deref()
    if (!reg) {
      liveRegistries.delete(ref)
      continue
    }
    total += fn(reg)
  }
  return total
}

/** Revoke all active computer-use grants held by `userId` in `orgId` across live registries. */
export function revokeComputerUseGrantsForUser(
  orgId: string,
  userId: string,
  reason: ComputerUseRevocationReason = 'member_cleanup',
): number {
  return forEachLiveRegistry((reg) => reg.revokeForUser(orgId, userId, reason))
}

/** Revoke all active computer-use grants in `orgId` across live registries. */
export function revokeComputerUseGrantsForOrg(
  orgId: string,
  reason: ComputerUseRevocationReason = 'governance_off',
): number {
  return forEachLiveRegistry((reg) => reg.revokeForOrg(orgId, reason))
}

/** Revoke all active computer-use grants targeting `deviceId` in `orgId` across live registries. */
export function revokeComputerUseGrantsForDevice(
  orgId: string,
  deviceId: string,
  reason: ComputerUseRevocationReason = 'revoked',
): number {
  return forEachLiveRegistry((reg) => reg.revokeForDevice(orgId, deviceId, reason))
}

/**
 * Computer use just went off for a conversation. The grant goes with it,
 * rather than only the open card, so switching the toggle back on a
 * moment later can't hand a running agent powers the owner just took
 * away — turning it on applies to the next run.
 */
export function revokeComputerUseGrantsForConversation(
  orgId: string,
  conversationId: string,
  reason: ComputerUseRevocationReason = 'toggle_off',
): number {
  return forEachLiveRegistry((reg) => reg.revokeForConversation(orgId, conversationId, reason))
}

/** Plan mode just went on; see {@link ComputerUseRegistry.interruptForPlanMode}. */
export function interruptComputerUseForPlanMode(orgId: string, conversationId: string): number {
  return forEachLiveRegistry((reg) => reg.interruptForPlanMode(orgId, conversationId))
}

interface PendingApprovalState {
  kind: 'pending'
  requestId: string
  firstTool: string
  requestedAt: number
  timer: ReturnType<typeof setTimeout>
  promise: Promise<ComputerUseApprovalOutcome>
  resolve: (outcome: ComputerUseApprovalOutcome) => void
  /** One entry per tool call sharing this wait. */
  waiters: Set<symbol>
}

type ApprovalState =
  | { kind: 'unasked' }
  | PendingApprovalState
  | { kind: 'allowed'; requestId: string }
  | { kind: 'denied'; requestId: string; reason: 'denied' | 'timeout' }

interface GrantEntry {
  grant: ComputerUseGrant
  host: ComputerUseApprovalHost | null
  approval: ApprovalState
}

export function createComputerUseRegistry(
  options: { approvalTimeoutMs?: number; now?: () => number } = {},
): ComputerUseRegistry {
  const grants = new Map<string, GrantEntry>()
  const approvalTimeoutMs = options.approvalTimeoutMs ?? COMPUTER_USE_APPROVAL_TIMEOUT_MS
  const now = options.now ?? Date.now

  function tellHost(entry: GrantEntry, deliver: (host: ComputerUseApprovalHost) => void): void {
    if (!entry.host) return
    try {
      deliver(entry.host)
    } catch (err) {
      // A broken event stream must not wedge the state machine or, worse,
      // leave a tool call waiting on a card nobody can see. The timeout
      // still ends the wait with "no".
      console.error('[computer-use] approval host threw', err)
    }
  }

  /**
   * End a pending wait exactly once, in an order that survives reentrancy:
   * the new state lands first, then the run's stream hears about it, then
   * the waiting tool calls wake. A host that answers or cancels from
   * inside its own handler therefore finds the card already gone.
   */
  function settlePending(
    entry: GrantEntry,
    decision: 'allowed' | 'denied',
    reason: ComputerUseApprovalReason,
    next: ApprovalState,
  ): boolean {
    const pending = entry.approval
    if (pending.kind !== 'pending') return false
    clearTimeout(pending.timer)
    entry.approval = next
    tellHost(entry, (host) =>
      host.onResolve({
        type: 'computer_use.approval_resolved',
        id: pending.requestId,
        decision,
        reason,
      }),
    )
    pending.resolve({
      decision,
      reason,
      requestId: pending.requestId,
      firstTool: pending.firstTool,
      waitedMs: Math.max(0, now() - pending.requestedAt),
    })
    return true
  }

  /** Drop one grant, waking any wait it held with "no" before it goes. */
  function dropGrant(key: string, reason: ComputerUseRevocationReason): boolean {
    const entry = grants.get(key)
    if (!entry) return false
    // Out of the map first, so nothing the host does while hearing about
    // the resolution can resolve this token again.
    grants.delete(key)
    settlePending(entry, 'denied', reason, { kind: 'unasked' })
    return true
  }

  function pruneExpired(at: number): void {
    for (const [key, entry] of grants) {
      if (entry.grant.expiresAt <= at) dropGrant(key, 'revoked')
    }
  }

  function dropMatching(
    matches: (grant: ComputerUseGrant) => boolean,
    reason: ComputerUseRevocationReason,
  ): number {
    let removed = 0
    for (const [key, entry] of [...grants]) {
      if (matches(entry.grant) && dropGrant(key, reason)) removed += 1
    }
    return removed
  }

  const registry: ComputerUseRegistry = {
    issueGrant(input) {
      const issuedAt = Date.now()
      pruneExpired(issuedAt)
      const token = acceptLeasedGrantToken(input.token) ?? randomBytes(32).toString('base64url')
      const key = hashToken(token)
      const ttl = input.ttlMs ?? DEFAULT_COMPUTER_USE_GRANT_TTL_MS
      grants.set(key, {
        grant: {
          orgId: input.orgId,
          userId: input.userId,
          deviceId: input.deviceId,
          conversationId: input.conversationId,
          runId: input.runId,
          planMode: input.planMode,
          ip: input.ip ?? null,
          expiresAt: issuedAt + ttl,
        },
        host: null,
        approval: { kind: 'unasked' },
      })
      let revoked = false
      return {
        token,
        revoke(reason = 'revoked') {
          if (revoked) return
          revoked = true
          dropGrant(key, reason)
        },
        bindHost(host) {
          const entry = grants.get(key)
          if (entry) entry.host = host
        },
      }
    },

    resolveGrant(token) {
      if (!token) return null
      const key = hashToken(token)
      const entry = grants.get(key)
      if (!entry) return null
      if (entry.grant.expiresAt <= Date.now()) {
        dropGrant(key, 'revoked')
        return null
      }
      return entry.grant
    },

    revokeGrant(token, reason = 'revoked') {
      if (!token) return false
      return dropGrant(hashToken(token), reason)
    },

    revokeForUser(orgId, userId, reason = 'member_cleanup') {
      return dropMatching((g) => g.orgId === orgId && g.userId === userId, reason)
    },

    revokeForOrg(orgId, reason = 'governance_off') {
      return dropMatching((g) => g.orgId === orgId, reason)
    },

    revokeForDevice(orgId, deviceId, reason = 'revoked') {
      return dropMatching((g) => g.orgId === orgId && g.deviceId === deviceId, reason)
    },

    revokeForConversation(orgId, conversationId, reason = 'toggle_off') {
      return dropMatching(
        (g) => g.orgId === orgId && g.conversationId === conversationId,
        reason,
      )
    },

    interruptForPlanMode(orgId, conversationId) {
      let touched = 0
      for (const entry of grants.values()) {
        if (entry.grant.orgId !== orgId || entry.grant.conversationId !== conversationId) continue
        if (entry.approval.kind === 'pending') {
          settlePending(entry, 'denied', 'plan_mode', { kind: 'unasked' })
          touched += 1
        } else if (entry.approval.kind === 'allowed') {
          entry.approval = { kind: 'unasked' }
          touched += 1
        }
      }
      return touched
    },

    beginApproval(token, input) {
      const entry = token ? grants.get(hashToken(token)) : undefined
      if (!entry) return { kind: 'gone' }
      if (entry.approval.kind === 'allowed') {
        return { kind: 'allowed', requestId: entry.approval.requestId }
      }
      if (entry.approval.kind === 'denied') {
        return { kind: 'denied', requestId: entry.approval.requestId, reason: entry.approval.reason }
      }
      if (entry.approval.kind === 'pending') {
        return {
          kind: 'busy',
          requestId: entry.approval.requestId,
          firstTool: entry.approval.firstTool,
        }
      }
      // Nobody to ask means no. This covers a grant whose run never bound
      // a host, which in production would be a wiring bug, and a wiring
      // bug shouldn't click on anyone's screen.
      if (!entry.host) return { kind: 'no_host' }

      const requestId = `cu-${randomBytes(16).toString('base64url')}`
      const requestedAt = now()
      let resolve!: (outcome: ComputerUseApprovalOutcome) => void
      const promise = new Promise<ComputerUseApprovalOutcome>((r) => {
        resolve = r
      })
      const pending: PendingApprovalState = {
        kind: 'pending',
        requestId,
        firstTool: input.firstAction.tool,
        requestedAt,
        // Silence is a no, and it sticks for the run. Re-asking every ten
        // minutes would train people to click Allow without reading, and
        // an unattended run shouldn't keep a card warm on the off chance.
        timer: setTimeout(() => {
          settlePending(entry, 'denied', 'timeout', {
            kind: 'denied',
            requestId,
            reason: 'timeout',
          })
        }, approvalTimeoutMs),
        promise,
        resolve,
        waiters: new Set(),
      }
      pending.timer.unref?.()
      entry.approval = pending
      tellHost(entry, (host) =>
        host.onRequest({
          type: 'computer_use.approval_request',
          id: requestId,
          tool: input.firstAction.tool,
          deviceName: input.deviceName,
          options: COMPUTER_USE_APPROVAL_OPTIONS.map((o) => ({ ...o })),
          expiresAt: new Date(requestedAt + approvalTimeoutMs).toISOString(),
          firstAction: input.firstAction,
        }),
      )
      // The host could have cancelled the run while hearing about the card.
      if (entry.approval !== pending) {
        return {
          kind: 'pending',
          requestId,
          firstTool: pending.firstTool,
          created: true,
          promise,
          disconnect() {},
          isDisconnected() {
            return false
          },
        }
      }
      return joinPending(entry, pending, true)
    },

    answerApproval(input) {
      for (const entry of grants.values()) {
        const g = entry.grant
        if (
          g.orgId !== input.orgId ||
          g.conversationId !== input.conversationId ||
          g.runId !== input.runId
        ) {
          continue
        }
        if (entry.approval.kind !== 'pending' || entry.approval.requestId !== input.requestId) {
          continue
        }
        if (input.optionId === COMPUTER_USE_ALLOW_OPTION) {
          return settlePending(entry, 'allowed', 'approved', {
            kind: 'allowed',
            requestId: input.requestId,
          })
        }
        if (input.optionId === COMPUTER_USE_DENY_OPTION) {
          return settlePending(entry, 'denied', 'denied', {
            kind: 'denied',
            requestId: input.requestId,
            reason: 'denied',
          })
        }
        return false
      }
      return null
    },

    approvalIdFor(token) {
      const entry = token ? grants.get(hashToken(token)) : undefined
      return entry?.approval.kind === 'allowed' ? entry.approval.requestId : null
    },

    activeCount() {
      pruneExpired(Date.now())
      return grants.size
    },

    revokeAll(reason = 'revoked') {
      for (const key of [...grants.keys()]) dropGrant(key, reason)
    },
  }

  /**
   * The tool call holding the approval wait. The transport calls
   * `disconnect` when its socket goes away; the waiter remembers it
   * left so even if an approval resolves concurrently, this call can
   * never dispatch a ghost action for a client that is already gone.
   * When the last waiting call leaves, the card comes down unanswered
   * and the run goes back to unasked rather than denied.
   */
  function joinPending(
    entry: GrantEntry,
    pending: PendingApprovalState,
    created: boolean,
  ): ComputerUseApprovalGate {
    const waiter = Symbol('computer-use-waiter')
    pending.waiters.add(waiter)
    let disconnected = false
    let resolveWaiter!: (outcome: ComputerUseApprovalOutcome) => void
    const waiterPromise = new Promise<ComputerUseApprovalOutcome>((r) => {
      resolveWaiter = r
    })
    void pending.promise.then((outcome) => {
      if (disconnected) {
        resolveWaiter({
          decision: 'denied',
          reason: 'transport_disconnect',
          requestId: pending.requestId,
          firstTool: pending.firstTool,
          waitedMs: Math.max(0, now() - pending.requestedAt),
        })
      } else {
        resolveWaiter(outcome)
      }
    })
    return {
      kind: 'pending',
      requestId: pending.requestId,
      firstTool: pending.firstTool,
      created,
      promise: waiterPromise,
      disconnect() {
        if (disconnected) return
        disconnected = true
        pending.waiters.delete(waiter)
        resolveWaiter({
          decision: 'denied',
          reason: 'transport_disconnect',
          requestId: pending.requestId,
          firstTool: pending.firstTool,
          waitedMs: Math.max(0, now() - pending.requestedAt),
        })
        if (pending.waiters.size === 0 && entry.approval === pending) {
          settlePending(entry, 'denied', 'transport_disconnect', { kind: 'unasked' })
        }
      },
      isDisconnected() {
        return disconnected
      },
    }
  }

  liveRegistries.add(new WeakRef(registry))
  return registry
}

export interface ComputerUseToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const COMPUTER_USE_TOOLS: readonly ComputerUseToolDefinition[] = [
  {
    name: 'desktop_status',
    description: 'Get the device desktop dimensions, platform, transport, and availability.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_screenshot',
    description: 'Capture a PNG screenshot of the device desktop.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_click',
    description:
      'Click or double-click at natural screenshot pixel coordinates (x, y) and return the updated desktop screenshot. The first desktop action in a run waits for the device owner to allow it, which can take minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Horizontal pixel coordinate.' },
        y: { type: 'number', description: 'Vertical pixel coordinate.' },
        button: {
          type: 'string',
          enum: ['left', 'middle', 'right'],
          description: 'Mouse button (default: left).',
        },
        double: {
          type: 'boolean',
          description: 'If true, perform a double-click instead of a single click.',
        },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_type',
    description: 'Type literal text into the focused GUI control and return the updated desktop screenshot. The first desktop action in a run waits for the device owner to allow it, which can take minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Literal text to type.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_key',
    description:
      'Send a key or shortcut combo (e.g. Return, Tab, Escape, ctrl+c, ctrl+l) and return the updated desktop screenshot. The first desktop action in a run waits for the device owner to allow it, which can take minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name or shortcut combo.' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_scroll',
    description: 'Scroll at natural screenshot pixel coordinates (x, y) and return the updated desktop screenshot. The first desktop action in a run waits for the device owner to allow it, which can take minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Horizontal pixel coordinate.' },
        y: { type: 'number', description: 'Vertical pixel coordinate.' },
        direction: {
          type: 'string',
          enum: ['up', 'down', 'left', 'right'],
          description: 'Scroll direction.',
        },
        amount: {
          type: 'number',
          description: 'Scroll notches (default: 3).',
        },
      },
      required: ['x', 'y', 'direction'],
      additionalProperties: false,
    },
  },
]

/* ------------------------------------------------------------------------- */
/* Sharee redaction for run events (#72)                                     */
/* ------------------------------------------------------------------------- */

/**
 * The desktop tools, as they can appear in an ACP tool name. Agents
 * don't agree on how an MCP tool is spelled -- `desktop_type`,
 * `morehelm-desktop_desktop_type`, `mcp__morehelm-desktop__desktop_type`,
 * a human title like `desktop_type: "..."` -- so the match looks for
 * the tool name as a token rather than demanding one exact spelling.
 * A false positive only ever redacts a sharee's view of some other
 * tool that named itself after the desktop; a false negative would
 * hand them what was typed.
 */
const COMPUTER_USE_TOOL_RE =
  /(?:^|[^a-z])desktop[\s._-]*(status|screenshot|click|type|key|scroll)(?:[^a-z]|$)/

const CHROME_BRIDGE_TOOL_RE =
  /(?:^|[^a-z])chrome[\s._-]*(list[\s._-]*approved[\s._-]*tabs|read[\s._-]*tab|screenshot[\s._-]*tab|click|fill|scroll)(?:[^a-z]|$)/

/** The canonical desktop or browser-bridge tool an ACP tool name refers to, or null. */
export function computerUseToolName(name: string): string | null {
  const lower = name.toLowerCase()
  const m = COMPUTER_USE_TOOL_RE.exec(lower)
  if (m) return `desktop_${m[1]}`
  const cm = CHROME_BRIDGE_TOOL_RE.exec(lower)
  if (cm) return `chrome_${cm[1]!.replace(/[\s.-]+/g, '_')}`
  return null
}

/** What a sharee gets in place of a desktop or browser step's input and output. */
export const SHAREE_REDACTED_VALUE = {
  redacted: true,
  reason: 'computer use on the owner’s device',
}

/**
 * Redact computer-use events for a conversation sharee, one event at
 * a time (#72).
 *
 * A share is a view of the conversation, not of the owner's desktop.
 * The ACP stream carries raw tool input and output, so before this a
 * sharee watching a live run (or replaying the recent buffer) could
 * read the literal text the agent typed into a focused control --
 * a password, a message, a form -- plus the key sequence and the
 * screenshots that came back. The audit log already refused to record
 * typed text; the event stream simply hadn't caught up.
 *
 * Redaction happens per subscriber rather than at the ACP boundary
 * because the owner genuinely needs the raw event: a permission
 * request for `desktop_type` is only answerable if they can see what
 * the agent wants to type. So the creator's stream is untouched and
 * everyone else's goes through here.
 *
 * The closure is stateful because `tool.result` carries only a call
 * id. Replay and live events must go through the same instance in
 * order, which the events route does: the buffer always holds the
 * run from its start, so a result's call has been seen by the time
 * the result arrives. A result whose call was never seen is left
 * alone -- inventing a redaction for it would blank ordinary tool
 * output in a shared chat.
 *
 * What this can't do: the agent's own prose, thinking included. If
 * a thought announces what it's about to type, or a reply repeats
 * it afterwards, that text is conversation content the owner chose
 * to share. Scrubbing known secrets from deltas can't fix the
 * thinking case either, because the thought arrives before the hub
 * has seen the tool call that names the secret.
 */
export function createShareeEventRedactor(): (event: StreamEvent) => StreamEvent {
  const computerCallIds = new Set<string>()
  let withoutMemoryFences = createMemoryFenceFilter()
  const redacted = SHAREE_REDACTED_VALUE
  return (event) => {
    switch (event.type) {
      case 'message.delta':
        // Memory suggestions are about the owner, and only the owner's.
        return { ...event, text: withoutMemoryFences(event.text) }
      case 'memory.saved':
        // Saved-memory notices belong strictly to the conversation creator, never sharees.
        return { type: 'memory.saved', memories: [] }
      case 'done':
        withoutMemoryFences = createMemoryFenceFilter()
        // Suggested follow-up prompts are for the conversation owner, not read-only sharees.
        return { type: 'done' }
      case 'tool.call': {
        const tool = computerUseToolName(event.name)
        if (!tool) {
          // A later run can reuse a call id; this call owns it now.
          computerCallIds.delete(event.id)
          return event
        }
        computerCallIds.add(event.id)
        // The name goes canonical too: a title-style name can carry
        // the typed text itself (`desktop_type: "hunter2"`).
        return { type: 'tool.call', id: event.id, name: tool, args: redacted }
      }
      case 'permission.request': {
        const tool = computerUseToolName(event.tool)
        if (!tool) return event
        if (event.toolCallId) computerCallIds.add(event.toolCallId)
        return { ...event, tool, args: redacted, options: event.options.map((o,i)=>({id:o.id,label:`Option ${i+1}`})) } // labels can quote typed text
      }
      case 'tool.result': {
        if (!computerCallIds.has(event.id)) return event
        // The output is a screenshot of the owner's screen (or an
        // error quoting the input); neither is the sharee's to see.
        // Success or failure still shows, so the shared transcript
        // doesn't develop unexplained holes.
        return { type: 'tool.result', id: event.id, ok: event.ok, result: redacted }
      }
      case 'computer_use.approval_request': {
        // The card itself is part of the conversation — a sharee can see
        // the run is waiting on its owner, and which kind of action came
        // first. The action isn't theirs: `firstAction` carries the
        // literal text about to be typed, the key combo and the
        // coordinates, so the whole object goes rather than a field at
        // a time. The web UI shows sharees no buttons, and the answer
        // route is creator-only behind it.
        const { firstAction: _dropped, ...rest } = event
        return rest
      }
      case 'computer_use.approval_resolved':
        // An id, a decision and a reason from a closed list. Nothing
        // about the screen rides along, and the sharee's card has to
        // come down in their tab too, live and on replay.
        return event
      case 'context':
      case 'compaction':
        // Token counts and a status. The agent's compaction summary
        // never reaches a stream event in the first place, so there's
        // nothing here for a sharee's copy to lose.
        return event
      default:
        return event
    }
  }
}
