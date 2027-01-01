/** The line that tells the agent what day and time it is, plus recency rules. */
import { isValidTimezone } from './schedule.js'

function resolveTimeZone(timeZone?: unknown): string {
  return typeof timeZone === 'string' && isValidTimezone(timeZone)
    ? timeZone.trim()
    : Intl.DateTimeFormat().resolvedOptions().timeZone
}

/**
 * One line with the current date and time for a prompt. `timeZone` comes from
 * a client or a stored task; anything that is not a known zone falls back to
 * the hub's own.
 */
export function buildCurrentTimeBlock(timeZone?: unknown, now: Date = new Date()): string {
  const zone = resolveTimeZone(timeZone)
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

/**
 * Standing recency-verification guidance injected into every chat run so models
 * do not anchor on stale training-cutoff versions (e.g. outdated LLM/GPU/library
 * leaders) instead of verifying against the current month and year.
 */
export function buildRecencyAndSearchGuidance(
  hasWebSearch: boolean,
  timeZone?: unknown,
  now: Date = new Date(),
): string {
  const zone = resolveTimeZone(timeZone)
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: 'long',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  )
  const monthYear = `${parts.month} ${parts.year}`
  if (hasWebSearch) {
    return (
      `Recency & web search rules (current period: ${monthYear}): ` +
      'For fast-moving topics (AI models, GPUs, benchmarks, software releases, pricing, news, or any "latest"/"best" question), ' +
      'treat versions remembered from training as hypotheses to verify, not defaults. ' +
      `Run date-scoped web searches that include "${parts.year}" or "${monthYear}" (and pass timeRange such as "month" or "year" when filtering recent results) BEFORE committing to specific model names, versions, or rankings. ` +
      'Cite sources with dates as inline Markdown links like [Source Title](https://example.com). ' +
      'If search returns only older articles or thin coverage, explicitly state that instead of silently falling back to training memory.'
    )
  }
  return (
    `Recency rule (current period: ${monthYear}): ` +
    'Your training knowledge may be behind the current date. For fast-moving topics (AI models, GPUs, software releases, pricing, news, or "latest"/"best" questions), ' +
    'if you have a web search tool available, run date-scoped queries including the current year/month before naming current versions and cite sources with dates; ' +
    'if no live search is available, state clearly that you are answering from training memory and newer releases may exist.'
  )
}
