/**
 * Bounded automatic retries for transient scheduled-task fire failures (#233).
 *
 * Classifies transient failures (offline/unreachable device, tunnel
 * disconnect, HTTP 408/429/502/503/504, network timeout) separately from
 * permanent errors (400/401/403/404, deleted device or conversation, revoked
 * auth, validation errors), and schedules bounded in-memory retries with
 * `unref()`'d timers that tear down cleanly on shutdown, backup restore,
 * member offboarding, and task deletion/disable.
 */
import type { ScheduledTaskRunKind, ScheduledTaskRunStatus } from '@morehelm/shared'
import type { Db } from './db.js'
import { HttpError } from './tenancy.js'
import { OpenTerminalRequestError } from './device/open-terminal.js'
import type {
  FireResult,
  FireScheduledTaskOptions,
  ScheduledTaskDeps,
  ScheduledTaskRow,
} from './scheduled-tasks.js'

/** Default maximum number of automatic retries after an initial transient fire failure. */
export const DEFAULT_SCHEDULED_TASK_MAX_RETRIES = 2

/** Default backoff delays (ms) for retry attempts 1 and 2. */
export const DEFAULT_SCHEDULED_TASK_RETRY_DELAYS_MS: readonly number[] = [15_000, 60_000]

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504])
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 405, 409, 410, 413, 422])

const TRANSIENT_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ABORT_ERR',
])

const PERMANENT_ERROR_MESSAGE_RE =
  /\b(?:401|403|404)\b|unauthorized|forbidden|not found|no longer exists|no longer a member|deleted|revoked|rejected the device token|validation error|invalid\b|bad request|cannot post into a chat/i

const TRANSIENT_ERROR_MESSAGE_RE =
  /\b(?:408|429|502|503|504)\b|device(?:\s+tunnel)?\s+is\s+offline|tunnel\s+(?:is\s+offline|disconnected)|unreachable|device\s+offline|unhealthy|could not reach|too many requests|rate[- ]?limit|bad gateway|service unavailable|gateway timeout|temporarily unavailable|overloaded|timed?\s*out|timeout|socket hang up|fetch failed|network error|connection reset|connection refused|other side closed|\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b/i

/**
 * Classify whether a scheduled-task fire error is transient and eligible for a
 * bounded automatic retry (device offline/unreachable/tunnel disconnected,
 * HTTP 408/429/502/503/504, network timeout) rather than a permanent failure
 * (400/401/403/404, deleted device or conversation, revoked auth, validation).
 */
export function isTransientScheduledTaskError(err: unknown): boolean {
  if (err === null || err === undefined) return false

  if (err instanceof OpenTerminalRequestError) {
    if (err.kind === 'not_found' || err.kind === 'bad_request' || err.kind === 'too_large') {
      return false
    }
    if (typeof err.upstreamStatus === 'number') {
      if (TRANSIENT_HTTP_STATUSES.has(err.upstreamStatus)) return true
      if (PERMANENT_HTTP_STATUSES.has(err.upstreamStatus)) return false
    }
    if (err.unreachable) {
      return !PERMANENT_ERROR_MESSAGE_RE.test(err.message)
    }
    if (err.causeCode && TRANSIENT_NETWORK_CODES.has(err.causeCode)) return true
    if (PERMANENT_ERROR_MESSAGE_RE.test(err.message)) return false
    return TRANSIENT_ERROR_MESSAGE_RE.test(err.message)
  }

  if (err instanceof HttpError) {
    if (TRANSIENT_HTTP_STATUSES.has(err.statusCode)) return true
    if (PERMANENT_HTTP_STATUSES.has(err.statusCode)) return false
  }

  if (typeof err === 'object') {
    const record = err as {
      statusCode?: unknown
      status?: unknown
      code?: unknown
      causeCode?: unknown
      name?: unknown
      cause?: unknown
      message?: unknown
    }
    const status =
      typeof record.statusCode === 'number'
        ? record.statusCode
        : typeof record.status === 'number'
          ? record.status
          : undefined
    if (status !== undefined) {
      if (TRANSIENT_HTTP_STATUSES.has(status)) return true
      if (PERMANENT_HTTP_STATUSES.has(status)) return false
    }
    if (hasTransientNetworkCode(record, 0)) return true
    if (record.name === 'TimeoutError') return true
  }

  const message = typeof err === 'string' ? err : err instanceof Error ? err.message : ''
  if (!message) return false
  if (PERMANENT_ERROR_MESSAGE_RE.test(message)) return false
  return TRANSIENT_ERROR_MESSAGE_RE.test(message)
}

function hasTransientNetworkCode(value: unknown, depth: number): boolean {
  if (!value || typeof value !== 'object' || depth > 3) return false
  const record = value as { code?: unknown; causeCode?: unknown; cause?: unknown }
  if (typeof record.code === 'string' && TRANSIENT_NETWORK_CODES.has(record.code)) return true
  if (typeof record.causeCode === 'string' && TRANSIENT_NETWORK_CODES.has(record.causeCode)) return true
  if (record.cause && hasTransientNetworkCode(record.cause, depth + 1)) return true
  return false
}

/** Outcome reported by {@link ScheduledTaskRetryManagerOptions.onRetry}. */
export interface ScheduledTaskRetryOutcome {
  taskId: string
  kind: ScheduledTaskRunKind
  attempt: number
  status: ScheduledTaskRunStatus
  transientError: boolean
}

/** Options for {@link createScheduledTaskRetryManager}. */
export interface ScheduledTaskRetryManagerOptions {
  /** Maximum number of automatic retries per failed fire (default: 2). `0` disables retries. */
  maxRetries?: number
  /** Backoff delays in ms per 1-based attempt (default: `[15_000, 60_000]`). */
  delaysMs?: readonly number[]
  /** Clock provider used when firing a retry (default: `() => new Date()`). */
  now?: () => Date
  /** Optional observer invoked after each retry attempt finishes. */
  onRetry?: (outcome: ScheduledTaskRetryOutcome) => void
}

/** In-memory bounded retry scheduler for transient scheduled-task fire failures. */
export interface ScheduledTaskRetryManager {
  /**
   * Schedule a bounded retry for a task whose fire failed with a transient error.
   * Returns `false` when retries are disabled, the attempt exceeds `maxRetries`,
   * the manager is stopped, or a retry is already pending/in-flight for `task.id`.
   */
  scheduleRetry(
    task: ScheduledTaskRow,
    kind: ScheduledTaskRunKind,
    attempt?: number,
    payload?: string,
  ): boolean
  /** Cancel any pending retry for a single task. */
  cancelForTask(taskId: string): boolean
  /** Cancel all pending retries owned by a member in an org (e.g. member offboarding). */
  cancelForUser(orgId: string, userId: string): number
  /** Cancel all pending retries (e.g. backup restore drain) while allowing future schedules. */
  clearAll(): number
  /** Permanently stop the manager and cancel all pending retries (e.g. shutdown / scheduler stop). */
  stop(): number
  /** Number of currently tracked retry entries (pending or executing). */
  pendingCount(): number
  /** True when a retry is currently pending or executing for `taskId`. */
  hasPending(taskId: string): boolean
}

/** Loader callback injected by `scheduled-tasks.ts` so SQL stays in one owner-scoped query. */
export type LoadScheduledTaskFn = (
  taskId: string,
  orgId: string,
  userId: string,
) => Promise<ScheduledTaskRow | null>

/** Fire callback injected by `scheduled-tasks.ts` to avoid a circular runtime dependency. */
export type FireScheduledTaskFn = (
  db: Db,
  deps: ScheduledTaskDeps,
  task: ScheduledTaskRow,
  kind: ScheduledTaskRunKind,
  now?: Date,
  payload?: string,
  options?: FireScheduledTaskOptions,
) => Promise<FireResult>

interface PendingRetryEntry {
  taskId: string
  orgId: string
  userId: string
  kind: ScheduledTaskRunKind
  attempt: number
  timer: ReturnType<typeof setTimeout> | null
  cancelled: boolean
  generation: number
}

function resolveRetryDelayMs(attempt: number, delaysMs: readonly number[]): number {
  if (delaysMs.length === 0) return DEFAULT_SCHEDULED_TASK_RETRY_DELAYS_MS[0]!
  const idx = Math.min(Math.max(0, attempt - 1), delaysMs.length - 1)
  const raw = delaysMs[idx]!
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_SCHEDULED_TASK_RETRY_DELAYS_MS[0]!
}

/**
 * Create a bounded in-memory retry manager for transient scheduled-task fire
 * failures. Every timer is `unref()`'d so it never keeps the process alive,
 * at most one retry is tracked per task at a time, and in-flight retries check
 * cancellation/generation state before chaining a subsequent attempt.
 */
export type NotifyScheduledTaskFailureFn = (
  db: Db,
  task: ScheduledTaskRow,
  conversationTitle: string,
  conversationId: string | undefined,
  message: string,
) => Promise<void>

export function buildScheduledTaskRetryManager(
  db: Db,
  deps: ScheduledTaskDeps,
  loadTask: LoadScheduledTaskFn,
  fireTask: FireScheduledTaskFn,
  options: ScheduledTaskRetryManagerOptions & { notifyFailure?: NotifyScheduledTaskFailureFn } = {},
): ScheduledTaskRetryManager {
  const maxRetries =
    typeof options.maxRetries === 'number' && Number.isFinite(options.maxRetries)
      ? Math.max(0, Math.floor(options.maxRetries))
      : DEFAULT_SCHEDULED_TASK_MAX_RETRIES
  const delaysMs = options.delaysMs ?? DEFAULT_SCHEDULED_TASK_RETRY_DELAYS_MS
  const nowFn = options.now ?? (() => new Date())

  const entries = new Map<string, PendingRetryEntry>()
  let stopped = false
  let generation = 0

  const executeRetry = async (entry: PendingRetryEntry, payload?: string): Promise<void> => {
    entry.timer = null
    if (stopped || entry.cancelled || entry.generation !== generation || entries.get(entry.taskId) !== entry) {
      if (entries.get(entry.taskId) === entry) entries.delete(entry.taskId)
      return
    }
    try {
      const freshTask = await loadTask(entry.taskId, entry.orgId, entry.userId)
      if (stopped || entry.cancelled || entry.generation !== generation || entries.get(entry.taskId) !== entry) {
        if (entries.get(entry.taskId) === entry) entries.delete(entry.taskId)
        return
      }
      if (!freshTask || (freshTask.run_once !== 1 && freshTask.enabled !== 1)) {
        if (entries.get(entry.taskId) === entry) entries.delete(entry.taskId)
        return
      }
      const result = await fireTask(db, deps, freshTask, entry.kind, nowFn(), payload, {
        retryAttempt: entry.attempt,
        suppressTransientFailureNotice: entry.attempt < maxRetries,
      })
      if (entries.get(entry.taskId) === entry) entries.delete(entry.taskId)
      const transientError = Boolean(result.transientError)
      options.onRetry?.({
        taskId: entry.taskId,
        kind: entry.kind,
        attempt: entry.attempt,
        status: result.run.status,
        transientError,
      })
      let chained = false
      if (
        !stopped &&
        !entry.cancelled &&
        entry.generation === generation &&
        transientError &&
        entry.attempt < maxRetries
      ) {
        chained = scheduleRetry(freshTask, entry.kind, entry.attempt + 1, payload)
      }
      if (transientError && entry.attempt < maxRetries && !chained && options.notifyFailure) {
        await options.notifyFailure(
          db,
          freshTask,
          freshTask.name,
          result.conversationId,
          result.run.error ?? 'scheduled run failed',
        )
      }
    } catch (err) {
      if (entries.get(entry.taskId) === entry) entries.delete(entry.taskId)
      console.error('[scheduled-tasks] retry failed:', err)
      if (options.notifyFailure) {
        await options.notifyFailure(
          db,
          { id: entry.taskId, org_id: entry.orgId, user_id: entry.userId, name: entry.taskId, device_id: '' } as ScheduledTaskRow,
          entry.taskId,
          undefined,
          err instanceof Error ? err.message : String(err),
        )
      }
    }
  }

  const scheduleRetry = (
    task: ScheduledTaskRow,
    kind: ScheduledTaskRunKind,
    attempt = 1,
    payload?: string,
  ): boolean => {
    if (stopped || maxRetries <= 0 || attempt < 1 || attempt > maxRetries) return false
    if (entries.has(task.id)) return false
    const delayMs = resolveRetryDelayMs(attempt, delaysMs)
    const entry: PendingRetryEntry = {
      taskId: task.id,
      orgId: task.org_id,
      userId: task.user_id,
      kind,
      attempt,
      timer: null,
      cancelled: false,
      generation,
    }
    entries.set(task.id, entry)
    const timer = setTimeout(() => {
      void executeRetry(entry, payload)
    }, delayMs)
    if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
      ;(timer as unknown as { unref: () => void }).unref()
    }
    entry.timer = timer
    return true
  }

  const cancelForTask = (taskId: string): boolean => {
    const entry = entries.get(taskId)
    if (!entry) return false
    entry.cancelled = true
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    entries.delete(taskId)
    return true
  }

  const cancelForUser = (orgId: string, userId: string): number => {
    let cancelled = 0
    for (const entry of [...entries.values()]) {
      if (entry.orgId === orgId && entry.userId === userId) {
        entry.cancelled = true
        if (entry.timer !== null) {
          clearTimeout(entry.timer)
          entry.timer = null
        }
        entries.delete(entry.taskId)
        cancelled += 1
      }
    }
    return cancelled
  }

  const clearAll = (): number => {
    generation += 1
    const count = entries.size
    for (const entry of entries.values()) {
      entry.cancelled = true
      if (entry.timer !== null) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
    }
    entries.clear()
    return count
  }

  const stop = (): number => {
    stopped = true
    return clearAll()
  }

  return {
    scheduleRetry,
    cancelForTask,
    cancelForUser,
    clearAll,
    stop,
    pendingCount: () => entries.size,
    hasPending: (taskId: string) => entries.has(taskId),
  }
}

/** Environment variable controlling the scheduler tick interval, in ms. */
export const SCHEDULED_TASKS_INTERVAL_MS_ENV = 'SCHEDULED_TASKS_INTERVAL_MS'

/** Default tick: every 30 s (fire times have minute granularity). */
export const DEFAULT_SCHEDULED_TASKS_INTERVAL_MS = 30_000

/** Resolve the tick interval: explicit option, then env, then the default. */
export function resolveScheduledTasksIntervalMs(
  options: { intervalMs?: number; env?: NodeJS.ProcessEnv } = {},
): number {
  if (typeof options.intervalMs === 'number' && Number.isFinite(options.intervalMs)) {
    return Math.floor(options.intervalMs)
  }
  const raw = (options.env ?? process.env)[SCHEDULED_TASKS_INTERVAL_MS_ENV]?.trim()
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return parsed
  }
  return DEFAULT_SCHEDULED_TASKS_INTERVAL_MS
}

/** Start the periodic sweep timer + boot catch-up timer with unref'd handles and retry teardown. */
export function startSchedulerLoop<TResult>(
  intervalMs: number,
  runSweep: () => Promise<TResult[]>,
  onSweep: ((results: TResult[]) => void) | undefined,
  onStop: () => void,
): () => void {
  if (intervalMs <= 0) return () => undefined
  let running = false
  let stopped = false
  const sweep = async () => {
    if (stopped || running) return
    running = true
    try {
      const results = await runSweep()
      if (results.length > 0) onSweep?.(results)
    } catch (err) {
      console.error('[scheduled-tasks] sweep failed:', err)
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void sweep(), intervalMs)
  if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
    ;(timer as unknown as { unref: () => void }).unref()
  }
  const bootTimer = setTimeout(() => void sweep(), 1000)
  if (typeof (bootTimer as unknown as { unref?: unknown }).unref === 'function') {
    ;(bootTimer as unknown as { unref: () => void }).unref()
  }
  return () => {
    stopped = true
    clearInterval(timer)
    clearTimeout(bootTimer)
    onStop()
  }
}
