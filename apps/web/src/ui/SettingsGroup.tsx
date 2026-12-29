import type { ReactNode } from 'react'
import { Icon, type IconName } from './Icon.js'

export interface SettingsGroupProps {
  id?: string
  title: ReactNode
  /** Concise subtitle (target <= 8 words). */
  description?: ReactNode
  icon?: IconName
  /** Optional inline <Hint /> placed next to the title. */
  hint?: ReactNode
  actions?: ReactNode
  /** Pulses briefly when navigated to via Settings search. */
  highlighted?: boolean
  className?: string
  children: ReactNode
}

export function SettingsGroup({
  id,
  title,
  description,
  icon,
  hint,
  actions,
  highlighted = false,
  className,
  children,
}: SettingsGroupProps) {
  const cls = [
    'ui-settings-group',
    highlighted ? 'ui-settings-target-pulse' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <section id={id} className={cls}>
      <div className="ui-settings-group-head">
        <div className="ui-settings-group-lead">
          {icon ? (
            <span className="ui-settings-group-icon" aria-hidden="true">
              <Icon name={icon} size={16} />
            </span>
          ) : null}
          <div className="ui-settings-group-heading">
            <div className="ui-settings-group-title-row">
              <h3 className="ui-settings-group-title">{title}</h3>
              {hint}
            </div>
            {description ? <p className="ui-settings-group-desc">{description}</p> : null}
          </div>
        </div>
        {actions ? <div className="ui-settings-group-actions">{actions}</div> : null}
      </div>
      <div className="ui-settings-group-body">{children}</div>
    </section>
  )
}
