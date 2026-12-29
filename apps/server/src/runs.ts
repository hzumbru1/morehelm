/**
 * Live run registry: the hub's in-memory view of in-flight agent runs.
 *
 * The chat routes (`routes/chat.ts`) own the actual run state (event buffer,
 * SSE subscribers, quota). This registry is the read model Mission Control
 * (`routes/activity.ts`) and the notification actions
 * (`routes/notifications.ts`) consume: when a run starts, chat registers a
 * descriptor whose accessors close over the live run state, so everything
 * the registry reports — pending approvals, finished flag, outcome — is the
 * run's real state, never a copy that can drift. When the run finishes, chat
 * unregisters it and writes the durable `finished_runs` row instead.
 *
 * Answering a permission through the registry runs the exact closure the
 * chat permission route uses (`respondPermission` on the harness run after
 * the pending check), so a notification's Approve/Deny is the same action as
 * the chat pane's buttons, not a parallel mechanism.
 *
 * The registry also owns hub-shutdown cancellation ({@link RunRegistry.cancelAll}):
 * a run's device-side teardown (ACP session close, remote session release)
 * only runs when the run ends, so the app close path cancels every live run
 * through the same `cancel()` the chat cancel route uses instead of letting
 * `process.exit` discard the pending cleanup and leak the sessions.
 */
import type { HarnessId, RunOutcome, RunStatus } from '@morehelm/shared'
import type { Db } from './db.js'
import { newId } from './db.js'

/** One unanswered ACP permission request on a live run. */
export interface PendingApproval {
  requestId: string
  tool: string
  options: { id: string; label: string }[]
  /** ACP tool-call id the request belongs to, when the agent reported one. */
  toolCallId?: string
}

/**
 * A live run as the registry holds it. The function members are supplied by
 * the chat routes and read/mutate the run's real state.
 */
export interface ActiveRun {
  /**
   * This run's own identity, minted when the run starts and reused as
   * its `finished_runs` row id (#73). Anything that needs "the run I
   * started" — research reconciliation above all — matches on this,
   * never on timestamps or on whoever currently holds the
   * conversation. Optional only so hand-built test descriptors stay
   * valid; the chat routes always set it.
   */
  runId?: string
  conversationId: string
  orgId: string
  /** User who started the run (the notification recipient). */
  userId: string
  userName: string
  deviceId: string
  deviceName: string
  conversationTitle: string
  /** Active working directory of the conversation, used by the shared-checkout git guard. */
  cwd?: string | null
  /** ACP model value, or null for the device default. */
  model: string | null
  harness: HarnessId | string
  /** Name of the scheduled task that fired this run, or null for interactive runs. */
  scheduledTaskName: string | null
  /** ISO-8601 start time. */
  startedAt: string
  /** Unanswered permission requests, in arrival order. */
  pendingApprovals(): PendingApproval[]
  /** The agent asked its owner something and is waiting. */
  hasPendingQuestion?(): boolean
  /** True once the run's terminal event arrived and finishing began. */
  isFinished(): boolean
  /** Outcome once known (set by the error/cancel paths before finishing). */
  outcome(): RunOutcome | null
  /**
   * Answer one pending permission exactly as the chat route does. Returns
   * false when the request is not (or no longer) pending.
   */
  answerPermission(requestId: string, optionId: string): boolean
  /**
   * Cancel the run exactly as the chat cancel route does: the cancelled
   * outcome is recorded first, then the harness is cancelled, whose own
   * shutdown closes the ACP session and releases the device session.
   */
  cancel(): void
  /**
   * True once the harness's `start()` promise has settled. The terminal
   * stream event (which flips {@link ActiveRun.isFinished}) is emitted
   * before the harness's async teardown runs, so this flag — not
   * `isFinished` — is what proves the device session was released.
   */
  hasSettled(): boolean
  /**
   * True once the run's finishing chain has written its durable
   * `finished_runs` row (or the best-effort write failed and was
   * logged). A run can be finished AND settled while that write is
   * still in flight — the finishing chain races the harness chain
   * from the terminal event — and a hub exit inside that gap loses
   * the row, after which the completed run reads as one that died
   * with a previous hub process. Shutdown therefore waits on this
   * flag as well as on settlement.
   */
  hasRecorded(): boolean
}

/** Mission Control status of a live run. */
export function runStatus(run: ActiveRun): RunStatus {
  if (run.pendingApprovals().length > 0 || run.hasPendingQuestion?.()) return 'waiting_approval'
  if (run.isFinished()) return 'finishing'
  return 'running'
}

/** Who a pre-registration run setup belongs to, when the starter knows. */
export interface RunStartOwner {
  orgId: string
  userId: string
  /** Optional target device id so grant revocation can cancel pre-registration setups. */
  deviceId?: string
}

/**
 * Why a run setup was cancelled before it could register. The three
 * reasons are not interchangeable, because the starter owes each caller
 * a different answer: a removal is permanent (403, and the offline
 * queue fails the prompt), a recovery hold is not — the member is still
 * a member and their queued prompt should outlive the hold, so it gets
 * the same retryable 409 a start attempted during the hold gets — and a
 * cancel naming this exact run is the member's own choice.
 */
export type StartCancelReason = 'offboarded' | 'recovery' | 'cancelled'

/** The reasons a member-wide cancellation can carry; 'cancelled' names one run. */
export type MemberWorkCancelReason = Exclude<StartCancelReason, 'cancelled'>

interface StartReservation {
  owner: RunStartOwner | null
  /** Identity the run will register under, when the starter knows it (#73). */
  runId: string | null
  /**
   * Set by member offboarding (#56), by a recovery hold (#35), or by a
   * cancel that names this exact run: the setup must not start a
   * harness. The first mark wins, so a later cancellation can't
   * rewrite the reason the starter is about to report.
   */
  cancelled: StartCancelReason | null
}

export class RunRegistry {
  private readonly active = new Map<string, ActiveRun>()
  private readonly starting = new Map<string, StartReservation>()
  /** True once the hub is shutting down: a run ending now was interrupted. */
  closing = false
  /** Epoch ms when this hub process's run registry booted (for orphan detection). */
  readonly startedAtMs = Date.now()
  /**
   * This hub process's identity for shared-database ownership (#63).
   * Minted per registry rather than derived from the pid, because pids
   * repeat across containers and across restarts, and a restarted
   * process must not look like the one that died holding a run.
   */
  readonly processId = newId()

  register(run: ActiveRun): void {
    this.active.set(run.conversationId, run)
  }

  /**
   * Mark a conversation as having a run in its pre-registration setup.
   *
   * A run exists before it can be registered: startRun resolves the
   * harness, loads attachments, reserves quota, inserts the user
   * message and snapshots the checkpoint first — a span with several
   * awaits during which the registry is still empty. Anything that
   * must not interleave with a run start (the conversation hard
   * delete above all) consults this set as well as {@link get}: the
   * reservation is taken synchronously when the start begins, before
   * its first await, so there is no window in which a run is coming
   * but invisible. Released when the run registers (or when setup
   * fails and no run will exist).
   */
  reserveStart(conversationId: string, owner?: RunStartOwner, runId?: string): void {
    this.starting.set(conversationId, {
      owner: owner ?? null,
      runId: runId ?? null,
      cancelled: null,
    })
  }

  /**
   * Identity of the run whose setup holds `conversationId`, or null
   * when nothing is starting or the starter stored no identity.
   * Callers that must not touch somebody else's run (a research
   * cancel above all) compare this instead of trusting that any
   * reservation on the conversation is theirs.
   */
  startReservationRunId(conversationId: string): string | null {
    return this.starting.get(conversationId)?.runId ?? null
  }

  /**
   * Cancel a pre-registration setup, but only when it is the run
   * `runId` names. The starter honours the mark at its gates before
   * the user message and before registration, so a cancel that lands
   * during setup — when there is no registered run to cancel yet —
   * stops the harness from ever starting instead of reporting
   * success and doing nothing. Returns whether a setup was marked;
   * a reservation belonging to a different run (a follow-up starting
   * while a stale cancel arrives) is never touched.
   */
  cancelStart(conversationId: string, runId: string): boolean {
    const reservation = this.starting.get(conversationId)
    if (!reservation || reservation.runId !== runId || reservation.cancelled) return false
    reservation.cancelled = 'cancelled'
    return true
  }

  /** Clear a {@link reserveStart} mark (the run registered, or its setup failed). */
  releaseStart(conversationId: string): void {
    this.starting.delete(conversationId)
  }

  /** True while a run for the conversation is in pre-registration setup. */
  isStartReserved(conversationId: string): boolean {
    return this.starting.has(conversationId)
  }

  /**
   * True when something cancelled this conversation's run setup while it
   * was still in pre-registration — member offboarding (#56), a recovery
   * hold (#35), or a cancel naming this exact run. The starter checks the
   * reason before it writes the user message and again before it
   * registers the run: a setup that began while its owner was still a
   * member must not start a harness — spending tokens and writing
   * artifacts — after the removal commits, just because the registry had
   * no run to cancel yet.
   */
  isStartCancelled(conversationId: string): boolean {
    return this.starting.get(conversationId)?.cancelled != null
  }

  /** Why the setup holding `conversationId` was cancelled, or null. */
  startCancelReason(conversationId: string): StartCancelReason | null {
    return this.starting.get(conversationId)?.cancelled ?? null
  }

  /**
   * Remove the entry for `conversationId` only if it is still
   * `expected` — the descriptor the caller itself registered. A run's
   * finishing span (message persistence, checkpoint finalization, the
   * durable history write) outlives its slot in the chat routes' local
   * run map, so a successor run on the same conversation can start and
   * register before the predecessor's finish completes; an
   * unconditional removal from that finish would delete the
   * successor's entry and leave a live run invisible to Mission
   * Control, notification actions and shutdown cancellation. Returns
   * whether anything was removed.
   */
  unregisterIf(conversationId: string, expected: ActiveRun): boolean {
    if (this.active.get(conversationId) !== expected) return false
    this.active.delete(conversationId)
    return true
  }

  get(conversationId: string): ActiveRun | undefined {
    return this.active.get(conversationId)
  }

  /** Every live run, oldest first (start order is the panel's stable order). */
  listActive(): ActiveRun[] {
    return [...this.active.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  }

  /**
   * Answer a pending permission on a live run. False when the run is gone or
   * the request is not pending — the caller (a notification action) treats
   * that as "already resolved elsewhere".
   */
  answerPermission(conversationId: string, requestId: string, optionId: string): boolean {
    const run = this.active.get(conversationId)
    if (!run) return false
    return run.answerPermission(requestId, optionId)
  }

  /**
   * Cancel every live run and wait — bounded by `graceMs` — for their
   * teardowns to complete. Called from the app close path when the hub
   * shuts down (signals and the Settings → Restart action both end in
   * `app.close()`): without it, in-flight harnesses never receive
   * `cancel()`, their async cleanup is discarded by `process.exit`, and
   * their agent sessions leak on the devices.
   *
   * Only runs still in flight are cancelled. A run that already
   * finished — its terminal event landed just before shutdown began —
   * is never cancelled, but when its harness teardown has not settled
   * yet it joins the wait all the same: that teardown is the same
   * device-session release, and it races `process.exit` exactly like a
   * cancelled run's does. The same holds for a finished run whose
   * durable `finished_runs` row has not landed yet: the finishing
   * chain that writes it is awaited by nothing else, and losing the
   * row to `process.exit` makes a completed run read as a hub-restart
   * orphan after the restart.
   *
   * The wait ends when every awaited run has finished AND its harness
   * has settled (session released) AND its durable history row has
   * landed, or when the grace expires — whichever comes first, so a
   * stuck agent can delay shutdown by at most `graceMs`. The result
   * reports the two counts separately — how many runs cancel was
   * delivered to, and how many of the awaited runs (the cancelled ones
   * plus any finished-but-unsettled or finished-but-unrecorded ones)
   * finished, settled and recorded before the wait ended — so the
   * close path can log what actually happened; a run still unsettled
   * when the grace expires is not in the settled count, so comparing
   * the two also reports whether the grace was enough.
   */
  async cancelAll(graceMs: number = RUN_CANCEL_GRACE_MS): Promise<CancelAllResult> {
    return this.cancelCaptured(this.listActive(), graceMs)
  }

  /**
   * Cancel one member's live runs in one org for member offboarding (#56),
   * and mark their pre-registration run setups cancelled so a setup that
   * is still resolving its harness never starts one. A run is always in
   * exactly one of those two states — the chat starter takes the
   * reservation synchronously before its first await and releases it in
   * the same synchronous block that registers the run — so capturing both
   * here leaves no window in which a run is coming but invisible. Other
   * members' runs, and the same person's runs in another org, are
   * untouched. The settlement wait is {@link cancelAll}'s, bounded by
   * `graceMs`.
   *
   * A recovery hold (#35) reuses this pass with `reason: 'recovery'`,
   * because it needs exactly the same reach — registered runs and
   * setups both, with no window between them — but not the same
   * verdict. Marking a held member's setup 'offboarded' would tell them
   * they had been removed and would make the offline queue fail a
   * prompt that was only supposed to wait.
   */
  async cancelForUser(
    orgId: string,
    userId: string,
    graceMs: number = RUN_CANCEL_GRACE_MS,
    reason: MemberWorkCancelReason = 'offboarded',
  ): Promise<CancelForUserResult> {
    let startsCancelled = 0
    for (const reservation of this.starting.values()) {
      if (
        reservation.owner?.orgId === orgId &&
        reservation.owner.userId === userId &&
        !reservation.cancelled
      ) {
        reservation.cancelled = reason
        startsCancelled += 1
      }
    }
    const captured = this.listActive().filter(
      (run) => run.orgId === orgId && run.userId === userId,
    )
    const result = await this.cancelCaptured(captured, graceMs)
    return { ...result, startsCancelled }
  }

  /**
   * Cancel one user's live runs and pre-registration setups targeting a
   * specific device in an org (used when a delegated device grant ends or
   * is downgraded).
   */
  async cancelForUserOnDevice(
    orgId: string,
    userId: string,
    deviceId: string,
    graceMs: number = RUN_CANCEL_GRACE_MS,
    reason: MemberWorkCancelReason = 'offboarded',
  ): Promise<CancelForUserResult> {
    let startsCancelled = 0
    for (const reservation of this.starting.values()) {
      if (
        reservation.owner?.orgId === orgId &&
        reservation.owner.userId === userId &&
        reservation.owner.deviceId === deviceId &&
        !reservation.cancelled
      ) {
        reservation.cancelled = reason
        startsCancelled += 1
      }
    }
    const captured = this.listActive().filter(
      (run) => run.orgId === orgId && run.userId === userId && run.deviceId === deviceId,
    )
    const result = await this.cancelCaptured(captured, graceMs)
    return { ...result, startsCancelled }
  }

  /** Shared cancel-and-bounded-settlement-wait behind cancelAll/cancelForUser. */
  private async cancelCaptured(
    captured: ActiveRun[],
    graceMs: number,
  ): Promise<CancelAllResult> {
    const toCancel = captured.filter((run) => !run.isFinished())
    let delivered = 0
    for (const run of toCancel) {
      try {
        run.cancel()
        delivered += 1
      } catch {
        /* one run's failed cancel must not spare the others */
      }
    }
    // Wait on the descriptors captured above, not on registry
    // membership: membership is the wrong signal at both ends of a
    // run's life — finishRun unregisters only once the run's durable
    // history row exists, so a member may already be finished, and the
    // harness's teardown can settle later still, so a departed
    // member's device session may yet be unreleased. The descriptors
    // close over the live run state, so isFinished()/hasSettled()/
    // hasRecorded() stay readable after unregister and together they
    // decide when the wait is over. The awaited set is every captured
    // run whose finish is outstanding — the cancelled runs plus any
    // that finished before shutdown but have not settled yet, or
    // whose durable history row has not landed yet.
    const isDone = (run: ActiveRun): boolean =>
      run.isFinished() && run.hasSettled() && run.hasRecorded()
    const awaiting = captured.filter((run) => !isDone(run))
    const deadline = Date.now() + graceMs
    while (Date.now() < deadline) {
      const pending = awaiting.some((run) => !isDone(run))
      if (!pending) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return {
      cancelled: delivered,
      settled: awaiting.filter((run) => isDone(run)).length,
    }
  }
}

/** The outcome of a {@link RunRegistry.cancelForUser} offboarding pass. */
export interface CancelForUserResult extends CancelAllResult {
  /** Pre-registration run setups marked cancelled; they never start a harness. */
  startsCancelled: number
}

/** The outcome of a {@link RunRegistry.cancelAll} shutdown pass. */
export interface CancelAllResult {
  /** Runs cancel was delivered to (still in flight when shutdown began). */
  cancelled: number
  /**
   * Awaited runs — the cancelled ones plus any already-finished ones
   * whose teardown or durable history write was outstanding — that
   * finished, settled and recorded within the grace. Lower than the
   * awaited total when the grace ran out.
   */
  settled: number
}

/**
 * How long hub shutdown waits for cancelled runs to release their device
 * sessions before exiting anyway. Generous next to the harness's own
 * cancel grace (1 s) and session-close timeout, short enough that a
 * wedged agent cannot hold a restart hostage.
 */
export const RUN_CANCEL_GRACE_MS = 20_000

/** Create the one registry a hub process shares between chat/activity/notification routes. */
export function createRunRegistry(): RunRegistry {
  return new RunRegistry()
}

/** A finished run to persist for Mission Control's recent list. */
export interface FinishedRunRecord {
  /** The run's identity from start time; becomes the row id. Minted here when absent. */
  runId?: string
  orgId: string
  conversationId: string
  deviceId: string
  userId: string
  model: string | null
  harness: HarnessId | string
  startedAt: string
  finishedAt: string
  outcome: RunOutcome
  /** Scheduled task that fired the run, when it was one (name snapshot). */
  scheduledTaskName?: string | null
  /** Terminal error message when `outcome === 'failed'` (schema v40). */
  error?: string | null
  /** Persisted assistant message ID produced by this run, if any (schema v40). */
  assistantMessageId?: string | null
}

/** Total attempts for one finished-run record write (1 initial + 2 retries). */
export const FINISHED_RUN_RECORD_MAX_ATTEMPTS = 3
/** First retry delay; each subsequent retry waits twice as long (100 ms, 200 ms). */
export const FINISHED_RUN_RECORD_RETRY_BASE_MS = 100

/** Knobs for {@link recordFinishedRun}'s bounded retry (tests inject a fake sleep). */
export interface RecordFinishedRunOptions {
  /** Total attempts before giving up (default {@link FINISHED_RUN_RECORD_MAX_ATTEMPTS}). */
  attempts?: number
  /** Delay before the first retry, doubled per retry (default {@link FINISHED_RUN_RECORD_RETRY_BASE_MS}). */
  baseDelayMs?: number
  /** Sleep implementation (default: a real timer). */
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Persist one finished run (the `finished_runs` table, see db.ts). Called by
 * the chat routes as a run finishes; Mission Control joins names at read
 * time, so this stores ids only.
 *
 * The write is retried with bounded backoff (3 attempts, 100 ms doubling):
 * the row is the only durable trace that the run completed — losing it to
 * a transient database error makes the scheduled-task reconciler stamp a
 * completed run as a hub-restart orphan, permanently. After the final
 * attempt the error is thrown with the attempt count named, and the
 * caller logs it at error level: the give-up is loud, never silent, and
 * still never fails the run itself (which has already finished). The row
 * id is the run identity from start time (#73), and the insert ignores a
 * conflict on it, so a retry after an ambiguous failure cannot duplicate
 * the run.
 */
export async function recordFinishedRun(
  db: Db,
  record: FinishedRunRecord,
  options: RecordFinishedRunOptions = {},
): Promise<void> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? FINISHED_RUN_RECORD_MAX_ATTEMPTS))
  const baseDelayMs = options.baseDelayMs ?? FINISHED_RUN_RECORD_RETRY_BASE_MS
  const sleep = options.sleep ?? defaultSleep
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await db.run(
        `INSERT INTO finished_runs (
           id, org_id, conversation_id, device_id, user_id, model, harness,
           started_at, finished_at, outcome, scheduled_task_name, error, assistant_message_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (id) DO NOTHING`,
        [
          record.runId ?? newId(),
          record.orgId,
          record.conversationId,
          record.deviceId,
          record.userId,
          record.model,
          record.harness,
          record.startedAt,
          record.finishedAt,
          record.outcome,
          record.scheduledTaskName ?? null,
          record.error ?? null,
          record.assistantMessageId ?? null,
        ],
      )
      return
    } catch (err) {
      lastError = err
      if (attempt < attempts) await sleep(baseDelayMs * 2 ** (attempt - 1))
    }
  }
  throw new Error(
    `failed to record the finished run for conversation ${record.conversationId} after ${attempts} attempt${attempts === 1 ? '' : 's'}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
    { cause: lastError },
  )
}
