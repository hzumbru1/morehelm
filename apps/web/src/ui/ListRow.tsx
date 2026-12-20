import type { ReactNode } from 'react'

export interface ListRowProps {
  active?: boolean
  onClick?: () => void
  trailing?: ReactNode
  disabled?: boolean
  ariaLabel?: string
  ariaCurrent?: 'page' | 'true' | boolean
  className?: string
  children: ReactNode
}

export function ListRow({
  active = false,
  onClick,
  trailing,
  disabled = false,
  ariaLabel,
  ariaCurrent,
  className,
  children,
}: ListRowProps) {
  const baseClasses = [
    'ui-list-row',
    active ? 'ui-list-row-active' : '',
    disabled ? 'ui-list-row-disabled' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  if (onClick && !trailing) {
    return (
      <button
        type="button"
        className={[baseClasses, 'ui-list-row-button'].join(' ')}
        onClick={onClick}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-current={ariaCurrent}
      >
        <span className="ui-list-row-main">{children}</span>
      </button>
    )
  }

  if (onClick && trailing) {
    return (
      <div className={[baseClasses, 'ui-list-row-split'].join(' ')}>
        <button
          type="button"
          className="ui-list-row-trigger"
          onClick={onClick}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-current={ariaCurrent}
        >
          <span className="ui-list-row-main">{children}</span>
        </button>
        <div className="ui-list-row-trailing">{trailing}</div>
      </div>
    )
  }

  return (
    <div className={baseClasses} aria-label={ariaLabel} aria-current={ariaCurrent}>
      <div className="ui-list-row-main">{children}</div>
      {trailing ? <div className="ui-list-row-trailing">{trailing}</div> : null}
    </div>
  )
}
