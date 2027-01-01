import type { Usage } from '@morehelm/shared'
import { Icon, Popover } from '../ui/index.js'

/** Compact human token count (`36`, `1.3k`, `1.2M`). */
export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens < 1_000) return String(Math.round(tokens))
  if (tokens < 1_000_000) {
    const k = tokens / 1_000
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`
  }
  return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
}

/** Human duration (`420ms`, `2.4s`, `1m 14s`). */
export function formatRunDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms < 1_000) return `${Math.round(ms)}ms`
  const totalSeconds = ms / 1_000
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`
  const minutes = Math.floor(totalSeconds / 60)
  const remSeconds = Math.round(totalSeconds - minutes * 60)
  return remSeconds === 60 ? `${minutes + 1}m 0s` : `${minutes}m ${remSeconds}s`
}

/** Compute generation speed in tokens/sec when output and generation time are meaningful. */
export function computeOutputTokensPerSec(usage: Usage): number | null {
  if (!Number.isFinite(usage.outputTokens) || usage.outputTokens <= 0) return null
  const genMs =
    usage.durationMs > usage.ttftMs && usage.durationMs - usage.ttftMs >= 50
      ? usage.durationMs - usage.ttftMs
      : usage.durationMs
  if (!Number.isFinite(genMs) || genMs < 50) return null
  return usage.outputTokens / (genMs / 1_000)
}

/**
 * Refined run-telemetry trigger replacing the raw monospace debug line.
 * Shows a subtle compact pill (`9.0k tokens · 24.6s`) that opens a structured
 * breakdown popover on click.
 */
export function RunStatsBadge({ usage }: { usage: Usage }) {
  const totalTokens = Math.max(0, usage.inputTokens) + Math.max(0, usage.outputTokens)
  const tokPerSec = computeOutputTokensPerSec(usage)
  const cachePct =
    usage.inputTokens > 0 && usage.cacheReadTokens > 0
      ? Math.min(100, Math.round((usage.cacheReadTokens / usage.inputTokens) * 100))
      : null

  const summaryParts = [
    `${formatCompactTokens(totalTokens)} tokens`,
    formatRunDuration(usage.durationMs),
  ]
  if (tokPerSec !== null && tokPerSec >= 0.5) {
    summaryParts.push(`${tokPerSec >= 100 ? Math.round(tokPerSec) : tokPerSec.toFixed(1)} tok/s`)
  }

  return (
    <div className="run-stats-row">
      <Popover
        align="start"
        side="top"
        ariaLabel="Run performance details"
        className="run-stats-popover"
        trigger={
          <button
            type="button"
            className="run-stats-trigger"
            aria-label="Show run token and timing details"
          >
            <Icon name="clock" size={12} />
            <span>{summaryParts.join(' · ')}</span>
            <span className="composer-caret" aria-hidden="true">
              ▾
            </span>
          </button>
        }
      >
        <div className="composer-popover-body">
          <div className="run-stats-head">
            <span className="composer-popover-title">Last reply stats</span>
            <span className="muted small run-stats-total">
              {formatRunDuration(usage.durationMs)}
            </span>
          </div>
          <dl className="context-breakdown">
            <div>
              <dt>Input tokens</dt>
              <dd>{usage.inputTokens.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Output tokens</dt>
              <dd>{usage.outputTokens.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Prompt cache read</dt>
              <dd>
                {usage.cacheReadTokens.toLocaleString()}
                {cachePct !== null ? ` (${cachePct}%)` : ''}
              </dd>
            </div>
            {usage.cacheWriteTokens > 0 ? (
              <div>
                <dt>Prompt cache write</dt>
                <dd>{usage.cacheWriteTokens.toLocaleString()}</dd>
              </div>
            ) : null}
            <div>
              <dt>Time to first token</dt>
              <dd>{formatRunDuration(usage.ttftMs)}</dd>
            </div>
            <div>
              <dt>Total duration</dt>
              <dd>{formatRunDuration(usage.durationMs)}</dd>
            </div>
            {tokPerSec !== null ? (
              <div>
                <dt>Generation speed</dt>
                <dd>{tokPerSec >= 100 ? Math.round(tokPerSec) : tokPerSec.toFixed(1)} tok/s</dd>
              </div>
            ) : null}
          </dl>
        </div>
      </Popover>
    </div>
  )
}
