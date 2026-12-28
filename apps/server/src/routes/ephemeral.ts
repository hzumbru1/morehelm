/**
 * Ephemeral (temporary) conversations:
 *
 *   POST   /api/ephemeral/conversations
 *   GET    /api/ephemeral/conversations/:id/messages
 *   POST   /api/ephemeral/conversations/:id/prompt
 *   GET    /api/ephemeral/conversations/:id/events
 *   POST   /api/ephemeral/conversations/:id/permissions/:requestId
 *   POST   /api/ephemeral/conversations/:id/cancel
 *   DELETE /api/ephemeral/conversations/:id
 *
 * Privacy guarantees for sensitive one-offs in a multiuser deployment:
 *   - The transcript is held strictly in process memory — no rows are
 *     written to `conversations`, `messages`, `finished_runs`,
 *     `checkpoints`, `rich_artifacts`, `notifications`, or
 *     `user_memories`. This is not "zero persistence" and the guide no
 *     longer calls it that (#74): token usage metadata does persist in
 *     `usage_events` (org, user, device, model, token counts, timing,
 *     with `conversation_id = NULL`), because quotas that temporary
 *     chats could bypass wouldn't be quotas. No prompt or reply text
 *     is in those rows.
 *   - Never registered in `RunRegistry` (invisible to Mission Control).
 *   - Never indexed or returned by `/api/conversations` or `/api/search`.
 *   - Strictly creator-only (`org_id` + `user_id` match, else 404).
 *   - Cancels any active run and wipes memory immediately on `DELETE`
 *     or after idle TTL expiry.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ChatMessage, Conversation, HarnessId, StreamEvent } from '@morehelm/shared'
import type { Db } from '../db.js'
import { buildCurrentTimeBlock } from '../current-time.js'
import { newId, nowIso } from '../db.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  buildMandatoryOrgInstructionsBlock,
  getOrgGovernancePolicy,
  reserveUserQuotaRun,
} from '../org-governance.js'
import { buildOrgSkillsAndPluginsPromptBlock } from '../org-skills.js'
import { assertAgentAllowed, loadDeviceForUse } from '../device-access.js'
import { SANDBOX_REQUIRED_ERROR, effectiveDeviceSandboxMode } from '../sandbox-policy.js'
import {
  ensureLocalWorkspaceDir,
  resolveAndAssertLocalWorkspaceCwd,
} from '../default-workspace.js'
import {
  createHarness,
  isMockHarnessEnabled,
  MOCK_HARNESS_DISABLED,
  type CreateHarnessOptions,
  type HarnessRun,
} from '../harness.js'
import { recordUsageEvent, reserveQuotaRun } from '../usage-quota.js'
import { enforceUserRateLimit } from '../rate-limit.js'
import { buildUserInstructionsPromptBlock } from '../user-instructions.js'
import {
  CONVERSATION_HARNESSES,
  parseConversationCwd,
  parseConversationModel,
  parseConversationPlanMode,
  type ConversationRow,
} from './conversations.js'
import { withDefaultModel } from './default-models.js'
import type { DnsLookupFn } from '../ssrf.js'
import {
  assertLocalRunCwd,
  attachSharedModelForRun,
  compactionNote,
  hasOpenMarkdownFence,
  resolveHarnessOptions,
  resolveHubOrigin,
} from './chat.js'
import type { SharedModelProxyRegistry } from '../shared-models.js'
import { keepAwake } from '../keep-awake.js'

export const EPHEMERAL_IDLE_TTL_MS = 2 * 60 * 60_000
/** Longest a disposal waits for a cancelled run's usage before giving up (#54). */
const EPHEMERAL_DISPOSE_DRAIN_MS = 10_000
export const EPHEMERAL_REAP_INTERVAL_MS = 5 * 60_000
export const MAX_EPHEMERAL_TITLE_LENGTH = 200
export const MAX_EPHEMERAL_SESSIONS_PER_USER = 10
export const MAX_EPHEMERAL_SESSIONS_GLOBAL = 200
export const MAX_EPHEMERAL_MESSAGES = 200
export const MAX_EPHEMERAL_EVENTS = 1000
export const MAX_EPHEMERAL_SUBSCRIBERS = 10
/**
 * Most assistant text one run may keep in memory (#74). The event and
 * message counts were always capped, but a single runaway or hostile
 * harness could stream deltas forever and grow `assistantText` — and
 * the retained event buffer holding copies of the same deltas — without
 * bound. Live subscribers still see every delta as it streams; only
 * what the hub retains stops here, with a marker saying so.
 */
export const MAX_EPHEMERAL_ASSISTANT_TEXT_LENGTH = 200_000
export const EPHEMERAL_ASSISTANT_TRUNCATION_MARKER =
  '\n\n[This temporary chat stopped keeping the reply here: it passed the in-memory limit for one reply. The full reply streamed live, but temporary chats only retain a bounded transcript.]'

/**
 * Append a streamed delta to the retained assistant text, bounded by
 * `cap` including the truncation marker. Returns the new text and the
 * slice of the delta worth retaining in the event buffer (empty once
 * the cap is reached), so the two copies can't drift apart in size.
 */
export function appendCappedAssistantText(
  current: string,
  delta: string,
  cap: number = MAX_EPHEMERAL_ASSISTANT_TEXT_LENGTH,
  alreadyTruncated = false,
): { text: string; retainedDelta: string; truncated: boolean } {
  if (alreadyTruncated) return { text: current, retainedDelta: '', truncated: true }
  if (current.length + delta.length <= cap) {
    return { text: current + delta, retainedDelta: delta, truncated: false }
  }
  // Cut the combined text, not just the delta: a reply that landed
  // exactly on the cap before overflowing still has to make room for
  // the marker, or the cap wouldn't be one.
  const kept = (current + delta).slice(
    0,
    Math.max(0, cap - EPHEMERAL_ASSISTANT_TRUNCATION_MARKER.length),
  )
  return {
    text: kept + EPHEMERAL_ASSISTANT_TRUNCATION_MARKER,
    retainedDelta: kept.length > current.length ? kept.slice(current.length) : '',
    truncated: true,
  }
}

export const MAX_EPHEMERAL_EVENT_BYTES = 2_000_000
export const MAX_EPHEMERAL_EVENT_FIELD = 32_000
export const MAX_EPHEMERAL_PENDING_PERMISSIONS = 32
export const MAX_EPHEMERAL_PROMPT_LENGTH = 100_000
export const MAX_EPHEMERAL_TRANSCRIPT_LENGTH = 2_000_000
export const EPHEMERAL_REPLAY_TRUNCATION_MARKER = '[Temporary chat replay truncated: this run produced more tool output than the in-memory limit keeps. Live subscribers saw it; usage and ending are preserved.]'
function capField(v: unknown): unknown {
  if (v === undefined) return v
  let j: string; try { j = JSON.stringify(v) ?? '' } catch { return '[unserialisable tool data dropped]' }
  return j.length <= MAX_EPHEMERAL_EVENT_FIELD ? v : `${j.slice(0, MAX_EPHEMERAL_EVENT_FIELD)}…[truncated ${j.length} chars]`
}
export function capEphemeralEvent(e: StreamEvent): StreamEvent {
  if (e.type==='tool.call') return {...e,name:e.name.slice(0,500),args:capField(e.args)}
  if (e.type==='tool.result') return {...e,result:capField(e.result)}
  if (e.type==='permission.request') return {...e,tool:e.tool.slice(0,500),options:e.options.slice(0,16).map(o=>({id:o.id.slice(0,200),label:o.label.slice(0,500)})),args:capField(e.args)}
  if (e.type==='thinking.delta') return {...e,text:e.text.slice(0,MAX_EPHEMERAL_EVENT_FIELD)}
  if (e.type==='error') return {...e,message:e.message.slice(0,4000)}
  return e
}
/** Byte-bounded replay. Count caps alone let 1000 megabyte tool results
 * sit in each of 200 sessions. Usage/done/error always land, evicting
 * oldest replayable noise; marker survives so replay doesn't look complete. */
export class EphemeralEventBuffer {
  events: StreamEvent[] = []; private bytes=0; private marked=false
  constructor(private maxEvents=MAX_EPHEMERAL_EVENTS, private maxBytes=MAX_EPHEMERAL_EVENT_BYTES) {}
  private size(e:StreamEvent){ try{return JSON.stringify(e).length}catch{return 1000} }
  private add(e:StreamEvent){ this.events.push(e); this.bytes+=this.size(e) }
  private mark(){ if(!this.marked){this.marked=true; this.add({type:'message.delta',text:`\n\n${EPHEMERAL_REPLAY_TRUNCATION_MARKER}`})} }
  push(raw: StreamEvent): void {
    const e=capEphemeralEvent(raw); const essential=e.type==='usage'||e.type==='done'||e.type==='error'
    const n=this.size(e)
    while(this.events.length>0 && (this.events.length>=this.maxEvents || this.bytes+n>this.maxBytes)){
      const i=this.events.findIndex(x=>x.type!=='usage'&&x.type!=='done'&&!(x.type==='message.delta'&&x.text.includes(EPHEMERAL_REPLAY_TRUNCATION_MARKER)))
      if(i<0) break; this.bytes-=this.size(this.events[i]!); this.events.splice(i,1); this.mark()
    }
    if(!essential && (this.events.length>=this.maxEvents || this.bytes+n>this.maxBytes)){ this.mark(); return }
    this.add(e)
  }
}

export interface EphemeralRouteDeps {
  /** Shared in-process active org run counts (shared with chat routes). */
  activeOrgRuns?: Map<string, number>
  /** Shared in-process active per-user run counts (shared with chat routes). */
  activeUserRuns?: Map<string, number>
  /** DNS resolver for the stale-MCP retry a run start performs (tests). */
  mcpDnsLookup?: DnsLookupFn
  /** Run-scoped org-shared model proxy registry (cross-device shared models). */
  sharedModelProxy?: SharedModelProxyRegistry
  /** Returns true while a backup restore is in progress (refuses new sessions/runs with 503). */
  isRestoring?: () => boolean
  /** Optional bounds overrides (for unit tests). */
  maxSessionsPerUser?: number
  maxSessionsGlobal?: number
  maxMessagesPerSession?: number
  maxEventsPerRun?: number
  maxSubscribersPerSession?: number
  maxAssistantTextLength?: number
  idleTtlMs?: number
  reapIntervalMs?: number
}

interface EphemeralSubscriber {
  send(event: StreamEvent): void
  end(): void
}

interface EphemeralRun {
  run: HarnessRun
  buffer: EphemeralEventBuffer
  assistantText: string
  /** Cumulative retained assistant text length already flushed across compactions in this run. */
  assistantTextFlushedLength: number
  assistantTextTruncated: boolean
  compactionsNoted: Set<string>
  deferredCompactionNotes: string[]
  pendingPermissions: Set<string>
  finished: boolean
  /** Serialized async usage writes; awaited before releasing quotas (#12). */
  writes: Promise<void>
  /**
   * Resolves once the run has finished and its usage is durable (#54).
   * Disposal waits on it, because cancelling is a request and the
   * counts arrive after it.
   */
  settled: Promise<void>
  settle: () => void
  /** The session is being thrown away; keep the accounting, drop the transcript. */
  discarding: boolean
  releaseOrgQuota: () => void
  releaseUserQuota: () => void
  revokeSharedModel?: () => void
}

interface EphemeralSession {
  conversation: Conversation
  row: ConversationRow
  messages: ChatMessage[]
  activeRun: EphemeralRun | null
  /** Synchronous in-flight setup guard to prevent concurrent prompt races (NEW-21). */
  starting: boolean
  /** Synchronous disposal guard to prevent prompt setup racing DELETE (NEW-21). */
  disposed: boolean
  lastEvents: StreamEvent[]
  subscribers: Set<EphemeralSubscriber>
  lastTouchedAt: number
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function paramValue(params: unknown, key: string): string | null {
  const raw = asRecord(params)[key]
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

/**
 * Verify a shape-validated working directory for a local ephemeral conversation
 * exists on the hub filesystem and return its canonical realpath (NEW-29).
 */
async function resolveLocalEphemeralCwd(cwd: string): Promise<string> {
  return resolveAndAssertLocalWorkspaceCwd(cwd)
}

/** Programmatic handle over the in-memory sessions, for member offboarding (#56). */
export interface EphemeralRoutesHandle {
  /**
   * Dispose every ephemeral session `userId` holds in `orgId` — cancelling
   * any live run and wiping the transcript through the same path DELETE
   * uses — and return how many sessions were disposed. A prompt still in
   * setup on one of them sees `disposed` at its pre-start check and never
   * starts a harness. Other members, and the same person in another org,
   * keep their sessions.
   */
  disposeSessionsForUser(orgId: string, userId: string): Promise<number>
  /**
   * Dispose every ephemeral session `userId` holds in `orgId` on `deviceId` —
   * called when a device access grant ends.
   */
  disposeSessionsForUserOnDevice(orgId: string, userId: string, deviceId: string): Promise<number>
  /**
   * Dispose every ephemeral session across all orgs/users — called before
   * backup restore mutates the database.
   */
  disposeAllSessions(): Promise<number>
}

export function registerEphemeralRoutes(
  app: FastifyInstance,
  db: Db,
  deps: EphemeralRouteDeps = {},
): EphemeralRoutesHandle {
  const sessions = new Map<string, EphemeralSession>()
  const activeOrgRuns = deps.activeOrgRuns ?? new Map<string, number>()
  const activeUserRuns = deps.activeUserRuns ?? new Map<string, number>()
  const maxSessionsPerUser = deps.maxSessionsPerUser ?? MAX_EPHEMERAL_SESSIONS_PER_USER
  const maxSessionsGlobal = deps.maxSessionsGlobal ?? MAX_EPHEMERAL_SESSIONS_GLOBAL
  const maxMessagesPerSession = deps.maxMessagesPerSession ?? MAX_EPHEMERAL_MESSAGES
  const maxEventsPerRun = deps.maxEventsPerRun ?? MAX_EPHEMERAL_EVENTS
  const maxSubscribersPerSession = deps.maxSubscribersPerSession ?? MAX_EPHEMERAL_SUBSCRIBERS
  const idleTtlMs = deps.idleTtlMs ?? EPHEMERAL_IDLE_TTL_MS
  const reapIntervalMs = deps.reapIntervalMs ?? EPHEMERAL_REAP_INTERVAL_MS
  const maxAssistantTextLength =
    deps.maxAssistantTextLength ?? MAX_EPHEMERAL_ASSISTANT_TEXT_LENGTH
  /**
   * Creations that have passed the caps but don't have a session yet
   * (#74). Creation awaits governance, the device load, cwd
   * resolution, and an eligibility recheck, so counting only finished
   * sessions let a burst of concurrent requests all see the same
   * headroom and all take it. A request reserves its slot in the same
   * synchronous span that checks the caps, and releases it when the
   * session exists or creation fails.
   */
  let pendingCreations = 0
  const pendingCreationsByUser = new Map<string, number>()

  function disposeSession(id: string): Promise<void> {
    const entry = sessions.get(id)
    if (!entry) return Promise.resolve()
    entry.disposed = true
    sessions.delete(id)
    const active = entry.activeRun
    let drainPromise: Promise<void> = Promise.resolve()
    if (active && !active.finished) {
      entry.activeRun = null
      active.pendingPermissions.clear()
      // Discarding isn't finishing (#54). This used to mark the run
      // finished before cancelling it, and the emit closure drops
      // everything for a finished run — so deleting a temporary chat
      // mid-turn was a reliable way to consume an answer and record
      // no tokens for it, since an agent reports what a turn cost
      // after it's told to stop. Now the transcript stops here and
      // the accounting doesn't: usage still lands, `done` still
      // finishes the run, and disposal waits for that before the
      // quota reservation goes back. The wait is bounded because a
      // harness that ignores cancel entirely shouldn't hold a DELETE
      // open; the ACP harness ends itself at its cancel grace, so the
      // bound is a backstop rather than the expected path.
      active.discarding = true
      active.assistantText = ''
      active.buffer.events.length = 0
      try {
        active.run.cancel()
      } catch {
        /* best effort */
      }
      drainPromise = Promise.race([
        active.settled,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, EPHEMERAL_DISPOSE_DRAIN_MS)
          timer.unref?.()
        }),
      ])
        .then(async () => {
          if (!active.finished) {
            active.finished = true
            await active.writes.catch(() => undefined)
            active.releaseUserQuota()
            active.releaseOrgQuota()
            active.settle()
          }
        })
        .catch(() => undefined)
    }
    for (const sub of entry.subscribers) {
      try {
        sub.end()
      } catch {
        /* already closed */
      }
    }
    entry.subscribers.clear()
    entry.messages.length = 0
    entry.lastEvents.length = 0
    return drainPromise
  }

  function pruneExpired(): void {
    const cutoff = Date.now() - idleTtlMs
    for (const [id, entry] of sessions) {
      if (!entry.activeRun && !entry.starting && entry.lastTouchedAt < cutoff) {
        void disposeSession(id)
      }
    }
  }

  const reaper =
    reapIntervalMs > 0
      ? setInterval(() => {
          pruneExpired()
        }, reapIntervalMs)
      : null
  reaper?.unref?.()

  function requireOwnedSession(orgId: string, userId: string, id: string | null): EphemeralSession {
    pruneExpired()
    if (!id) throw new NotFoundError('temporary conversation not found')
    const entry = sessions.get(id)
    if (
      !entry ||
      entry.disposed ||
      entry.conversation.orgId !== orgId ||
      entry.conversation.userId !== userId
    ) {
      throw new NotFoundError('temporary conversation not found')
    }
    entry.lastTouchedAt = Date.now()
    return entry
  }

  function broadcast(entry: EphemeralSession, event: StreamEvent): void {
    for (const sub of entry.subscribers) {
      try {
        sub.send(event)
      } catch {
        /* broken subscriber must not break the run */
      }
    }
  }

  async function finishEphemeralRun(entry: EphemeralSession, runState: EphemeralRun): Promise<void> {
    if (runState.finished) return
    runState.revokeSharedModel?.()
    runState.finished = true
    runState.pendingPermissions.clear()
    if (entry.activeRun === runState) {
      entry.activeRun = null
    }
    try {
      // Ensure queued usage_events rows are durable before releasing quotas (#12).
      await runState.writes
      if (!entry.disposed && sessions.has(entry.conversation.id)) {
        const push = (role: ChatMessage['role'], content: string) => {
          if (entry.messages.length >= maxMessagesPerSession) {
            entry.messages.shift()
          }
          entry.messages.push({
            id: newId(),
            conversationId: entry.conversation.id,
            role,
            content,
            createdAt: nowIso(),
          })
          entry.conversation.updatedAt = nowIso()
        }
        if (runState.assistantText.length > 0) {
          push('assistant', runState.assistantText)
        }
        for (const note of runState.deferredCompactionNotes.splice(0)) {
          push('system', note)
        }
      }
      if (!entry.disposed) {
        entry.lastEvents = [...runState.buffer.events]
      }
    } finally {
      runState.releaseUserQuota()
      runState.releaseOrgQuota()
      runState.settle()
      for (const sub of entry.subscribers) {
        try {
          sub.end()
        } catch {
          /* already closed */
        }
      }
      entry.subscribers.clear()
    }
  }

  app.addHook('onClose', async () => {
    if (reaper) clearInterval(reaper)
    const disposals: Promise<void>[] = []
    for (const id of [...sessions.keys()]) {
      disposals.push(disposeSession(id))
    }
    await Promise.allSettled(disposals)
  })

  app.post('/api/ephemeral/conversations', async (request: FastifyRequest, reply: FastifyReply) => {
    let releaseCreationSlot: (() => void) | undefined
    try {
      pruneExpired()
      const session = await requireSession(db, request)
      if (deps.isRestoring?.()) {
        throw new HttpError(503, 'backup restore is in progress; try again shortly')
      }
      if (enforceUserRateLimit(request, reply, 'ephemeral.create', session.user.id)) {
        return reply
      }
      const governance = await getOrgGovernancePolicy(db, session.org.id)
      if (!governance.allowEphemeralChats) {
        throw new ForbiddenError('temporary chats are disabled by workspace governance policy')
      }

      // Check and reserve, synchronously (#74): pending creations
      // count against both caps, and this request's slot is taken
      // before the first await below, so concurrent creations can't
      // spend the same headroom twice.
      if (sessions.size + pendingCreations >= maxSessionsGlobal) {
        throw new HttpError(
          429,
          'temporary conversation capacity reached; try again later',
        )
      }
      const userKey = `${session.org.id}:${session.user.id}`
      let userSessionCount = pendingCreationsByUser.get(userKey) ?? 0
      for (const existing of sessions.values()) {
        if (
          existing.conversation.orgId === session.org.id &&
          existing.conversation.userId === session.user.id
        ) {
          userSessionCount += 1
        }
      }
      if (userSessionCount >= maxSessionsPerUser) {
        throw new HttpError(
          429,
          `you can have at most ${maxSessionsPerUser} open temporary conversations at once`,
        )
      }
      pendingCreations += 1
      pendingCreationsByUser.set(userKey, (pendingCreationsByUser.get(userKey) ?? 0) + 1)
      let slotReleased = false
      releaseCreationSlot = () => {
        if (slotReleased) return
        slotReleased = true
        pendingCreations -= 1
        const left = (pendingCreationsByUser.get(userKey) ?? 1) - 1
        if (left <= 0) pendingCreationsByUser.delete(userKey)
        else pendingCreationsByUser.set(userKey, left)
      }

      const body = await withDefaultModel(
        db,
        { orgId: session.org.id, userId: session.user.id },
        asRecord(request.body),
      )

      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
      if (!deviceId) throw new BadRequestError('deviceId is required')
      const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
      if (governance.requireSandboxedDevices && effectiveDeviceSandboxMode(device) === 'none') {
        throw new ForbiddenError(SANDBOX_REQUIRED_ERROR)
      }

      const harness = typeof body.harness === 'string' ? body.harness.trim() : ''
      if (!CONVERSATION_HARNESSES.includes(harness as HarnessId)) {
        throw new BadRequestError(`harness must be one of: ${CONVERSATION_HARNESSES.join(', ')}`)
      }
      assertAgentAllowed(device, session.user.id, harness)
      if (harness === 'mock' && !isMockHarnessEnabled()) {
        throw new BadRequestError(MOCK_HARNESS_DISABLED)
      }

      let model = parseConversationModel(body.model, harness)
      if (governance.allowedModels && governance.allowedModels.length > 0) {
        if (model && !governance.allowedModels.includes(model)) {
          throw new ForbiddenError(`model "${model}" is not allowed by workspace governance policy`)
        }
        // Fail closed (NEW-4): pin omitted model to the first allowlisted model
        // rather than letting the agent pick an arbitrary default.
        if (!model) {
          model = governance.allowedModels[0] ?? null
        }
      }
      const planMode = parseConversationPlanMode(body.planMode)
      let cwd = parseConversationCwd(body.cwd)
      if (device.kind !== 'open-terminal') {
        // Resolve local cwd explicitly (enforcing MOREHELM_WORKSPACE_ROOT) or
        // to the dedicated app workspace directory; never silently inherit hub
        // process.cwd() (NEW-29).
        if (cwd) {
          cwd = await resolveLocalEphemeralCwd(cwd)
        } else if (harness === 'opencode') {
          cwd = await ensureLocalWorkspaceDir()
        }
      }
      const title =
        typeof body.title === 'string' && body.title.trim()
          ? body.title.trim()
          : 'Temporary chat'
      if (title.length > MAX_EPHEMERAL_TITLE_LENGTH) {
        throw new BadRequestError(`title must be ${MAX_EPHEMERAL_TITLE_LENGTH} characters or fewer`)
      }

      const id = `eph_${newId()}`
      const now = nowIso()
      const conversation: Conversation = {
        id,
        orgId: session.org.id,
        userId: session.user.id,
        deviceId,
        harness: harness as HarnessId,
        title,
        ephemeral: true,
        createdAt: now,
        updatedAt: now,
      }
      if (model) conversation.model = model
      if (cwd) conversation.cwd = cwd
      if (planMode) conversation.planMode = true

      const row: ConversationRow = {
        id,
        org_id: session.org.id,
        user_id: session.user.id,
        device_id: deviceId,
        harness: harness as HarnessId,
        model,
        cwd,
        plan_mode: planMode ? 1 : 0,
        computer_use: 0,
        project_id: null,
        title,
        created_at: now,
        updated_at: now,
        archived_at: null,
      }

      // Re-check membership and the device right before the session exists
      // (#56): creation awaits governance, the device load and cwd
      // resolution, and a removal or grant end landing in that span severed
      // the device and swept the sessions it could see. Without this, the
      // in-flight creation would park a fresh session in memory after the sweep.
      const stillEligible = await db.get<{ id: string }>(
        `SELECT d.id
           FROM devices d
           JOIN memberships m ON m.org_id = d.org_id AND m.user_id = $3
          WHERE d.id = $1 AND d.org_id = $2 AND d.disconnected_at IS NULL
            AND (
              d.owner_user_id = $3
              OR (
                d.owner_user_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM device_grants g
                   WHERE g.org_id = d.org_id
                     AND g.device_id = d.id
                     AND g.grantee_user_id = $3
                     AND g.level = 'full'
                     AND g.ended_at IS NULL
                     AND g.expires_at > $4
                )
              )
            )`,
        [deviceId, session.org.id, session.user.id, nowIso()],
      )
      if (!stillEligible) {
        throw new ForbiddenError('you no longer have access to this device')
      }
      if (deps.isRestoring?.()) {
        throw new HttpError(503, 'backup restore is in progress; try again shortly')
      }
      sessions.set(id, {
        conversation,
        row,
        messages: [],
        activeRun: null,
        starting: false,
        disposed: false,
        lastEvents: [],
        subscribers: new Set(),
        lastTouchedAt: Date.now(),
      })

      return reply.send(conversation)
    } catch (err) {
      return sendError(reply, err)
    } finally {
      // By now the session itself counts against the caps, or creation
      // failed and the slot goes back. No await sits between
      // sessions.set above and here, so the slot and the session are
      // never both missing.
      releaseCreationSlot?.()
    }
  })

  app.get(
    '/api/ephemeral/conversations/:id/messages',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (deps.isRestoring?.()) {
          throw new HttpError(503, 'backup restore is in progress; try again shortly')
        }
        const entry = requireOwnedSession(
          session.org.id,
          session.user.id,
          paramValue(request.params, 'id'),
        )
        return reply.send(entry.messages)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post(
    '/api/ephemeral/conversations/:id/prompt',
    async (request: FastifyRequest, reply: FastifyReply) => {
      let releaseOrgQuota: (() => void) | undefined
      let releaseUserQuota: (() => void) | undefined
      let revokeSharedModel: (() => void) | undefined
      let reservedEntry: EphemeralSession | null = null
      let handedOff = false
      try {
        const session = await requireSession(db, request)
        if (deps.isRestoring?.()) {
          throw new HttpError(503, 'backup restore is in progress; try again shortly')
        }
        const entry = requireOwnedSession(
          session.org.id,
          session.user.id,
          paramValue(request.params, 'id'),
        )
        if (entry.starting || entry.activeRun) {
          throw new ConflictError('a run is already active for this temporary conversation')
        }
        if (entry.messages.length >= maxMessagesPerSession) {
          throw new BadRequestError(
            `temporary conversation has reached the ${maxMessagesPerSession}-message limit`,
          )
        }
        const body = asRecord(request.body)
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (!text) throw new BadRequestError('text is required')
        if (text.length > MAX_EPHEMERAL_PROMPT_LENGTH) throw new BadRequestError(`temporary chat prompts are limited to ${MAX_EPHEMERAL_PROMPT_LENGTH} characters`)

        // Synchronous pre-start reservation prevents concurrent prompts from
        // racing across async governance / quota / harness setup (NEW-21).
        entry.starting = true
        reservedEntry = entry

        // Re-check governance & per-user monthly quota on every ephemeral prompt
        const governance = await getOrgGovernancePolicy(db, session.org.id)
        if (!governance.allowEphemeralChats) {
          throw new ForbiddenError('temporary chats are disabled by workspace governance policy')
        }
        const promptDevice = await loadDeviceForUse(
          db,
          session.org.id,
          session.user.id,
          entry.row.device_id,
          'full',
        )
        const deviceSandboxMode = effectiveDeviceSandboxMode(promptDevice)
        if (governance.requireSandboxedDevices && deviceSandboxMode === 'none') {
          throw new ForbiddenError(SANDBOX_REQUIRED_ERROR)
        }
        const allowedModels = governance.allowedModels
        if (allowedModels && allowedModels.length > 0) {
          if (entry.row.model && !allowedModels.includes(entry.row.model)) {
            throw new ForbiddenError(
              `model "${entry.row.model}" is not allowed by workspace governance policy`,
            )
          }
        }
        const effectiveModel =
          entry.row.model ??
          (allowedModels && allowedModels.length > 0 ? (allowedModels[0] ?? null) : null)

        const harnessOptions = await resolveHarnessOptions(db, session.org.id, entry.row, deps)
        let localCwd: string | undefined
        if (!harnessOptions.remote && entry.row.harness === 'opencode') {
          localCwd = await assertLocalRunCwd(entry.row.cwd ?? (await ensureLocalWorkspaceDir()))
        }

        // Apply mandatory org policy, org plugin rules (honoring user opt-out #11),
        // and read-only custom instructions/style, without loading/writing memories/artifacts.
        const [orgPolicyBlock, orgSkillsBlock, instructionsBlock] = await Promise.all([
          buildMandatoryOrgInstructionsBlock(db, session.org.id),
          buildOrgSkillsAndPluginsPromptBlock(db, session.org.id, session.user.id),
          buildUserInstructionsPromptBlock(db, session.org.id, session.user.id),
        ])
        const promptText = [
          orgPolicyBlock,
          orgSkillsBlock,
          instructionsBlock,
          buildCurrentTimeBlock(body.timeZone),
          text,
        ]
          .filter(Boolean)
          .join('\n\n')

        // Reserve both per-user and org quotas atomically against shared maps (#20, NEW-21).
        releaseUserQuota = await reserveUserQuotaRun(
          db,
          session.org.id,
          session.user.id,
          activeUserRuns,
        )
        releaseOrgQuota = await reserveQuotaRun(db, session.org.id, activeOrgRuns)

        // Check whether the session was deleted (or a backup restore began) while setup was in flight (NEW-21).
        if (deps.isRestoring?.()) {
          throw new HttpError(503, 'backup restore is in progress; try again shortly')
        }
        if (entry.disposed || !sessions.has(entry.conversation.id)) {
          throw new NotFoundError('temporary conversation not found')
        }

        while (entry.messages.length && entry.messages.reduce((a,m)=>a+m.content.length,0)+text.length > MAX_EPHEMERAL_TRANSCRIPT_LENGTH) entry.messages.shift()
        const now = nowIso()
        entry.messages.push({
          id: newId(),
          conversationId: entry.conversation.id,
          role: 'user',
          content: text,
          createdAt: now,
        })
        entry.conversation.updatedAt = now
        entry.lastTouchedAt = Date.now()

        let effectiveHarnessOptions: CreateHarnessOptions = {
          ...harnessOptions,
          ...(allowedModels && allowedModels.length > 0 ? { allowedModels } : {}),
          approvalMode: 'ask',
          deviceSandboxMode,
          allowAutoApproveUnsandboxed: governance.allowAutoApproveUnsandboxed,
        }
        const sharedAttachment = await attachSharedModelForRun(db, {
          orgId: session.org.id,
          userId: session.user.id,
          conversationId: entry.conversation.id,
          runId: newId(),
          harness: entry.row.harness,
          effectiveModel,
          harnessOptions: effectiveHarnessOptions,
          registry: deps.sharedModelProxy,
          hubOrigin: resolveHubOrigin(),
          ip: request.ip ?? null,
        })
        if (sharedAttachment) {
          effectiveHarnessOptions = sharedAttachment.harnessOptions
          revokeSharedModel = sharedAttachment.revoke
        }

        let settleRun: () => void = () => undefined
        const settled = new Promise<void>((resolve) => {
          settleRun = resolve
        })
        const runState: EphemeralRun = {
          run: createHarness(entry.row.harness, effectiveHarnessOptions),
          buffer: new EphemeralEventBuffer(maxEventsPerRun),
          assistantText: '',
          assistantTextFlushedLength: 0,
          assistantTextTruncated: false,
          compactionsNoted: new Set(),
          deferredCompactionNotes: [],
          pendingPermissions: new Set(),
          finished: false,
          writes: Promise.resolve(),
          settled,
          settle: settleRun,
          discarding: false,
          releaseOrgQuota,
          releaseUserQuota,
          revokeSharedModel,
        }
        entry.activeRun = runState
        entry.starting = false
        handedOff = true

        const flushEphemeralCompaction = (notes: string[]) => {
          const segment = runState.assistantText
          runState.assistantTextFlushedLength += segment.length
          runState.assistantText = ''
          // Deliberately keep `assistantTextTruncated` sticky across
          // compactions so the per-run transcript cap stays cumulative.
          const push = (role: ChatMessage['role'], content: string) => {
            if (entry.messages.length >= maxMessagesPerSession) entry.messages.shift()
            entry.messages.push({
              id: newId(),
              conversationId: entry.conversation.id,
              role,
              content,
              createdAt: nowIso(),
            })
          }
          if (segment.length > 0) push('assistant', segment)
          for (const note of notes) push('system', note)
        }

        const emit = (event: StreamEvent): void => {
          if (runState.finished) return
          // A discarded session keeps no transcript, but the turn's
          // usage and its ending still count (#54).
          if (runState.discarding && event.type !== 'usage' && event.type !== 'done') return
          // Bound what we retain, not what subscribers see (#74): the
          // live broadcast below always carries the original event,
          // while the transcript and the replay buffer keep only the
          // capped slice of a runaway reply (cumulative across compactions).
          let retained: StreamEvent | null = event
          if (event.type === 'message.delta') {
            const remainingCap = Math.max(0, maxAssistantTextLength - runState.assistantTextFlushedLength)
            const appended = appendCappedAssistantText(
              runState.assistantText,
              event.text,
              remainingCap,
              runState.assistantTextTruncated,
            )
            runState.assistantText = appended.text
            runState.assistantTextTruncated = appended.truncated
            retained =
              appended.retainedDelta.length > 0
                ? { ...event, text: appended.retainedDelta }
                : null
            if (
              runState.deferredCompactionNotes.length > 0 &&
              !hasOpenMarkdownFence(runState.assistantText)
            ) {
              flushEphemeralCompaction(runState.deferredCompactionNotes.splice(0))
            }
          }
          if (retained) runState.buffer.push(retained)
          if (
            event.type === 'compaction' &&
            (event.status === 'completed' || event.status === 'failed') &&
            !runState.compactionsNoted.has(event.id)
          ) {
            // Same note and same segment split as a durable chat, in
            // memory only — never splitting inside an open artifact fence,
            // and keeping the per-run text cap cumulative across compactions.
            runState.compactionsNoted.add(event.id)
            const note = compactionNote(event)
            if (hasOpenMarkdownFence(runState.assistantText)) {
              runState.deferredCompactionNotes.push(note)
            } else {
              flushEphemeralCompaction([...runState.deferredCompactionNotes.splice(0), note])
            }
          }
          if (event.type === 'usage') {
            // Record token usage with conversation_id = NULL so ephemeral chats
            // never bypass org or per-user quotas while keeping zero transcript rows (#12).
            const usage = event.usage
            runState.writes = runState.writes
              .then(() =>
                recordUsageEvent(db, {
                  orgId: entry.conversation.orgId,
                  conversationId: null,
                  userId: entry.conversation.userId,
                  deviceId: entry.conversation.deviceId,
                  model: effectiveModel,
                  usage,
                }),
              )
              .catch((err: unknown) => {
                app.log.error({ err }, 'failed to persist ephemeral usage')
              })
          } else if (event.type === 'permission.request') {
            if (runState.pendingPermissions.size >= MAX_EPHEMERAL_PENDING_PERMISSIONS) {
              // Hundreds of approvals isn't a run a person can answer.
              try { runState.run.cancel() } catch {}
              const err: StreamEvent = { type:'error', message:'the agent asked for too many approvals at once, so the temporary run was stopped' }
              runState.buffer.push(err); broadcast(entry, err); return
            }
            runState.pendingPermissions.add(event.id)
          }
          broadcast(entry, event)
          if (event.type === 'done') {
            void finishEphemeralRun(entry, runState)
          }
        }

        const cwd = harnessOptions.remote ? undefined : localCwd
        const releaseAwake = keepAwake(
          deviceSandboxMode === 'none' ? (harnessOptions.remote?.config ?? null) : null,
        )
        void (async () => {
          try {
            await runState.run.start(
              {
                conversationId: entry.conversation.id,
                text: promptText,
                cwd,
                model: effectiveModel ?? undefined,
                planMode: entry.row.plan_mode === 1,
              },
              emit,
            )
            if (!runState.finished) {
              emit({ type: 'done' })
            }
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err)
            emit({ type: 'error', message })
            emit({ type: 'done' })
          } finally {
            releaseAwake()
          }
        })()

        return reply.code(202).send({ ok: true, conversationId: entry.conversation.id })
      } catch (err) {
        if (!handedOff) {
          if (reservedEntry) reservedEntry.starting = false
          releaseUserQuota?.()
          releaseOrgQuota?.()
          revokeSharedModel?.()
        }
        return sendError(reply, err)
      }
    },
  )

  app.get(
    '/api/ephemeral/conversations/:id/events',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (deps.isRestoring?.()) {
          throw new HttpError(503, 'backup restore is in progress; try again shortly')
        }
        const entry = requireOwnedSession(
          session.org.id,
          session.user.id,
          paramValue(request.params, 'id'),
        )
        if (entry.activeRun && entry.subscribers.size >= maxSubscribersPerSession) {
          throw new HttpError(
            429,
            'too many concurrent event streams for this temporary conversation',
          )
        }
        const replay = entry.activeRun ? entry.activeRun.buffer.events.slice() : entry.lastEvents.slice()

        reply.hijack()
        const raw = reply.raw
        raw.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        raw.flushHeaders()

        const subscriber: EphemeralSubscriber = {
          send(event) {
            if (raw.writableEnded) return
            raw.write(`data: ${JSON.stringify(event)}\n\n`)
          },
          end() {
            if (!raw.writableEnded) raw.end()
          },
        }

        raw.write(': connected\n\n')
        for (const event of replay) subscriber.send(event)

        if (!entry.activeRun) {
          subscriber.end()
          return reply
        }

        entry.subscribers.add(subscriber)
        raw.on('close', () => {
          entry.subscribers.delete(subscriber)
        })
        return reply
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post(
    '/api/ephemeral/conversations/:id/permissions/:requestId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (deps.isRestoring?.()) {
          throw new HttpError(503, 'backup restore is in progress; try again shortly')
        }
        const entry = requireOwnedSession(
          session.org.id,
          session.user.id,
          paramValue(request.params, 'id'),
        )
        const requestId = paramValue(request.params, 'requestId')
        if (!requestId) throw new BadRequestError('permission request id is required')
        const active = entry.activeRun
        if (!active || active.finished || !active.pendingPermissions.has(requestId)) {
          throw new NotFoundError('permission request is not pending')
        }
        const body = asRecord(request.body)
        const optionId = typeof body.optionId === 'string' ? body.optionId.trim() : ''
        if (!optionId) throw new BadRequestError('optionId is required')
        await loadDeviceForUse(db, session.org.id, session.user.id, entry.conversation.deviceId, 'full')
        if (
          entry.disposed ||
          entry.activeRun !== active ||
          active.finished ||
          !active.pendingPermissions.has(requestId)
        ) {
          throw new NotFoundError('permission request is not pending')
        }
        active.pendingPermissions.delete(requestId)
        active.run.respondPermission(requestId, optionId)
        return reply.send({ ok: true, requestId, optionId })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post(
    '/api/ephemeral/conversations/:id/cancel',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (deps.isRestoring?.()) {
          throw new HttpError(503, 'backup restore is in progress; try again shortly')
        }
        const entry = requireOwnedSession(
          session.org.id,
          session.user.id,
          paramValue(request.params, 'id'),
        )
        if (!entry.activeRun) throw new NotFoundError('no active run for this temporary conversation')
        entry.activeRun.pendingPermissions.clear()
        entry.activeRun.run.cancel()
        return reply.send({ ok: true, conversationId: entry.conversation.id })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/ephemeral/conversations/:id',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (deps.isRestoring?.()) {
          throw new HttpError(503, 'backup restore is in progress; try again shortly')
        }
        const entry = requireOwnedSession(
          session.org.id,
          session.user.id,
          paramValue(request.params, 'id'),
        )
        await disposeSession(entry.conversation.id)
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  return {
    async disposeSessionsForUser(orgId: string, userId: string): Promise<number> {
      // Capture the ids first, since disposeSession mutates the map. The
      // create route re-checks membership and the device immediately
      // before a session exists, so a creation that was in flight during
      // the removal does not park a fresh session behind this sweep.
      const ids = [...sessions.values()]
        .filter(
          (entry) =>
            entry.conversation.orgId === orgId && entry.conversation.userId === userId,
        )
        .map((entry) => entry.conversation.id)
      await Promise.allSettled(ids.map((id) => disposeSession(id)))
      return ids.length
    },
    async disposeSessionsForUserOnDevice(
      orgId: string,
      userId: string,
      deviceId: string,
    ): Promise<number> {
      const ids = [...sessions.values()]
        .filter(
          (entry) =>
            entry.conversation.orgId === orgId &&
            entry.conversation.userId === userId &&
            entry.conversation.deviceId === deviceId,
        )
        .map((entry) => entry.conversation.id)
      await Promise.allSettled(ids.map((id) => disposeSession(id)))
      return ids.length
    },
    async disposeAllSessions(): Promise<number> {
      const ids = [...sessions.keys()]
      await Promise.allSettled(ids.map((id) => disposeSession(id)))
      return ids.length
    },
  }
}
