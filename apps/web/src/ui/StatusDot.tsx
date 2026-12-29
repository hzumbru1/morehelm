export type StatusDotState = 'ready' | 'working' | 'waiting' | 'offline' | 'idle'
export type StatusDotSize = 'sm' | 'md'

export interface StatusDotProps {
  state: StatusDotState
  /** Optional visible text paired with the dot so meaning never depends on color alone. */
  label?: string
  /** Accessible label when no visible `label` is rendered. */
  ariaLabel?: string
  /** Override default pulse behavior (defaults to true for `working`). */
  pulse?: boolean
  size?: StatusDotSize
  className?: string
  title?: string
}

export function StatusDot({
  state,
  label,
  ariaLabel,
  pulse,
  size = 'md',
  className,
  title,
}: StatusDotProps) {
  const pulsing = pulse ?? state === 'working'
  const dotCls = [
    'ui-status-dot',
    `ui-status-dot-${state}`,
    size === 'sm' ? 'ui-status-dot-sm' : '',
    pulsing ? 'ui-status-dot-pulse' : '',
    !label ? (className ?? '') : '',
  ]
    .filter(Boolean)
    .join(' ')

  if (label) {
    const wrapCls = ['ui-status-dot-wrap', className ?? ''].filter(Boolean).join(' ')
    return (
      <span className={wrapCls} title={title}>
        <span className={dotCls} aria-hidden="true" />
        <span className="ui-status-dot-label">{label}</span>
      </span>
    )
  }

  return (
    <span
      className={dotCls}
      title={title}
      role={ariaLabel ? 'status' : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
    />
  )
}
