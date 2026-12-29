export type MeterBarTone = 'auto' | 'ok' | 'warn' | 'danger' | 'accent'
export type MeterBarMode = 'used' | 'remaining'

export interface MeterBarProps {
  /** Percentage value from 0 to 100. */
  value: number
  /**
   * Controls automatic threshold coloring:
   * - `used` (default): <70 ok, 70..89 warn, >=90 danger
   * - `remaining`: >30 ok, 11..30 warn, <=10 danger
   */
  mode?: MeterBarMode
  tone?: MeterBarTone
  /** Optional left-aligned heading above the bar. */
  label?: string
  /** Optional right-aligned tabular readout (e.g. "60% left"). */
  valueText?: string
  /** Optional compact secondary note below the bar. */
  detail?: string
  /** Compact inline pill bar (e.g. inside composer footer). */
  compact?: boolean
  ariaLabel?: string
  className?: string
}

function resolveTone(value: number, mode: MeterBarMode, tone: MeterBarTone): Exclude<MeterBarTone, 'auto'> {
  if (tone !== 'auto') return tone
  if (mode === 'remaining') {
    if (value <= 10) return 'danger'
    if (value <= 30) return 'warn'
    return 'ok'
  }
  if (value >= 90) return 'danger'
  if (value >= 70) return 'warn'
  return 'ok'
}

export function MeterBar({
  value,
  mode = 'used',
  tone = 'auto',
  label,
  valueText,
  detail,
  compact = false,
  ariaLabel,
  className,
}: MeterBarProps) {
  const clamped = Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0
  const resolvedTone = resolveTone(clamped, mode, tone)
  const rootCls = ['ui-meter', compact ? 'ui-meter-compact' : '', className ?? '']
    .filter(Boolean)
    .join(' ')

  return (
    <div className={rootCls}>
      {label || valueText ? (
        <div className="ui-meter-head">
          {label ? <span className="ui-meter-label">{label}</span> : null}
          {valueText ? (
            <span className={`ui-meter-value ui-meter-value-${resolvedTone}`}>{valueText}</span>
          ) : null}
        </div>
      ) : null}
      <div
        className="ui-meter-track"
        role="progressbar"
        aria-label={ariaLabel ?? label ?? 'Progress'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clamped}
      >
        <div
          className={`ui-meter-fill ui-meter-fill-${resolvedTone}`}
          style={{ width: `${clamped}%` }}
        />
      </div>
      {detail ? <span className="ui-meter-detail">{detail}</span> : null}
    </div>
  )
}
