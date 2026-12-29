import type { ReactNode } from 'react'
import { Icon, type IconName } from './Icon.js'

export type SettingsItemTone = 'default' | 'ok' | 'warn' | 'danger'

export interface SettingsItemRowProps {
  id?: string
  /** Optional IconName or custom brand icon node rendered inside a framed tile. */
  icon?: IconName | ReactNode
  title: ReactNode
  /** Optional inline StatusDot or Tag badge(s) rendered next to the title. */
  status?: ReactNode
  /** Concise single-line detail below the title. */
  detail?: ReactNode
  /** Primary action or Switch placed on the right. */
  control?: ReactNode
  /** Optional overflow menu trigger (`...`) placed at the far right. */
  overflow?: ReactNode
  active?: boolean
  tone?: SettingsItemTone
  /** Pulses briefly when matched by Settings search. */
  highlighted?: boolean
  className?: string
}

export function SettingsItemRow({
  id,
  icon,
  title,
  status,
  detail,
  control,
  overflow,
  active = false,
  tone = 'default',
  highlighted = false,
  className,
}: SettingsItemRowProps) {
  const cls = [
    'ui-settings-item',
    active ? 'ui-settings-item-active' : '',
    tone !== 'default' ? `ui-settings-item-${tone}` : '',
    highlighted ? 'ui-settings-target-pulse' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  const iconNode =
    typeof icon === 'string' ? <Icon name={icon as IconName} size={16} /> : icon

  return (
    <div id={id} className={cls}>
      {iconNode ? (
        <span className="ui-settings-item-tile" aria-hidden="true">
          {iconNode}
        </span>
      ) : null}
      <div className="ui-settings-item-main">
        <div className="ui-settings-item-title-row">
          <span className="ui-settings-item-title">{title}</span>
          {status}
        </div>
        {detail ? <div className="ui-settings-item-detail">{detail}</div> : null}
      </div>
      {control || overflow ? (
        <div className="ui-settings-item-actions">
          {control}
          {overflow}
        </div>
      ) : null}
    </div>
  )
}
