import { useId } from 'react'
import * as SwitchPrimitive from '@radix-ui/react-switch'

export interface SwitchProps {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  label?: string
  description?: string
  disabled?: boolean
  ariaLabel?: string
  id?: string
  className?: string
}

export function Switch({
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
  ariaLabel,
  id,
  className,
}: SwitchProps) {
  const generatedId = useId()
  const switchId = id ?? generatedId

  const control = (
    <SwitchPrimitive.Root
      id={switchId}
      className="ui-switch"
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={label ? undefined : ariaLabel}
    >
      <SwitchPrimitive.Thumb className="ui-switch-thumb" />
    </SwitchPrimitive.Root>
  )

  if (!label && !description) {
    return className ? <span className={className}>{control}</span> : control
  }

  const rowClasses = ['ui-switch-row', disabled ? 'ui-switch-row-disabled' : '', className ?? '']
    .filter(Boolean)
    .join(' ')

  return (
    <div className={rowClasses}>
      <div className="ui-switch-copy">
        {label ? (
          <label className="ui-switch-label" htmlFor={switchId}>
            {label}
          </label>
        ) : null}
        {description ? <p className="ui-switch-desc">{description}</p> : null}
      </div>
      {control}
    </div>
  )
}
