/**
 * Schedule evaluation for scheduled tasks (see docs/scheduled-tasks.md).
 *
 * A task stores a 5-field cron expression plus an IANA timezone; fire
 * instants are the cron occurrences **in that timezone**, computed with
 * `croner` (a small, dependency-free evaluator that resolves timezone
 * wall-clock times through `Intl`). The hub stores the computed next fire
 * instant as a UTC ISO string and the scheduler simply compares instants —
 * all DST reasoning lives here, in exactly one place.
 *
 * DST behaviour (pinned by tests in test/scheduled-tasks.test.ts):
 * - Ordinary wall-clock times keep their local meaning across a
 *   transition: a daily 09:00 in America/New_York fires at 14:00Z under
 *   EST and 13:00Z under EDT.
 * - A wall-clock time that does not exist (spring-forward gap, e.g.
 *   02:30 on the day clocks jump 02:00→03:00) fires at the first valid
 *   instant after the gap (03:00 local that day).
 * - A wall-clock time that occurs twice (fall-back, e.g. 01:30 on the
 *   day clocks repeat 01:00–02:00) fires once, at its first occurrence.
 */
import { Cron } from 'croner'

/** Longest cron expression accepted (a 5-field expression is far shorter). */
export const MAX_CRON_LENGTH = 200

/**
 * True when `timezone` is an IANA name `Intl` can resolve. The empty
 * string and `UTC` aliases are handled by `Intl` itself.
 */
export function isValidTimezone(timezone: string): boolean {
  if (typeof timezone !== 'string' || timezone.trim().length === 0) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone.trim() })
    return true
  } catch {
    return false
  }
}

/**
 * Validate a 5-field cron expression for the given timezone. Returns a
 * human-readable problem, or null when the expression is usable. A pattern
 * that can never occur (e.g. February 30th) is *valid* here — it simply
 * has no next run — because cron semantics, not the calendar, are what
 * the user wrote; {@link nextRunAfter} reports null for it.
 */
export function cronValidationError(cron: string, timezone: string): string | null {
  if (typeof cron !== 'string' || cron.trim().length === 0) return 'cron expression is required'
  if (cron.trim().length > MAX_CRON_LENGTH) {
    return `cron expression must be ${MAX_CRON_LENGTH} characters or fewer`
  }
  if (!isValidTimezone(timezone)) return `unknown timezone: ${timezone}`
  try {
    // Construction parses the pattern and resolves the timezone eagerly.
    new Cron(cron.trim(), { timezone: timezone.trim() })
    return null
  } catch (err) {
    return `invalid cron expression: ${err instanceof Error ? err.message : String(err)}`
  }
}

/**
 * The first fire instant strictly after `after`, or null when the pattern
 * has no future occurrence (e.g. February 30th). Throws only on an
 * invalid pattern/timezone — callers validate with
 * {@link cronValidationError} first and treat a throw as the same 400.
 */
export function nextRunAfter(cron: string, timezone: string, after: Date): Date | null {
  const job = new Cron(cron.trim(), { timezone: timezone.trim() })
  return job.nextRun(after)
}

/** The next `count` fire instants strictly after `after` (fewer when the pattern runs out). */
export function nextRunsAfter(cron: string, timezone: string, after: Date, count: number): Date[] {
  const job = new Cron(cron.trim(), { timezone: timezone.trim() })
  const runs: Date[] = []
  let cursor: Date | undefined = after
  for (let i = 0; i < count; i += 1) {
    const next = job.nextRun(cursor)
    if (!next) break
    runs.push(next)
    cursor = next
  }
  return runs
}
