import { forwardRef } from 'react'
import type { ButtonHTMLAttributes } from 'react'

export type ButtonVariant = 'primary' | 'tonal' | 'secondary' | 'ghost' | 'danger'
export type ButtonSize = 'md' | 'sm'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  iconOnly?: boolean
}

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: 'ui-btn-primary',
  tonal: 'ui-btn-tonal',
  secondary: 'ui-btn-secondary',
  ghost: 'ui-btn-ghost',
  danger: 'ui-btn-danger',
}

const SIZE_CLASS: Record<ButtonSize, string> = {
  md: 'ui-btn-md',
  sm: 'ui-btn-sm',
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', iconOnly = false, type = 'button', className, ...rest },
  ref,
) {
  const classes = [
    'ui-btn',
    VARIANT_CLASS[variant],
    SIZE_CLASS[size],
    iconOnly ? 'ui-btn-icon' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return <button ref={ref} type={type} className={classes} {...rest} />
})
