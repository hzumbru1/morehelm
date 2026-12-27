/** The line that tells the agent what day and time it is. */
import { isValidTimezone } from './schedule.js'

/**
 * One line with the current date and time for a prompt. `timeZone` comes from
 * a client or a stored task; anything that is not a known zone falls back to
 * the hub's own.
 */
export function buildCurrentTimeBlock(timeZone?: unknown, now: Date = new Date()): string {
  const zone =
    typeof timeZone === 'string' && isValidTimezone(timeZone)
      ? timeZone.trim()
      : Intl.DateTimeFormat().resolvedOptions().timeZone
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  )
  return `Current date and time: ${parts.weekday}, ${parts.month} ${parts.day}, ${parts.year}, ${parts.hour}:${parts.minute} (time zone ${zone}, ${parts.timeZoneName}).`
}
