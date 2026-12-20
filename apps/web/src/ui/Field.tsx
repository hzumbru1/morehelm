import type { CSSProperties, ReactNode } from 'react'

export interface FieldProps {
  label: string
  hint?: string
  htmlFor?: string
  error?: string
  className?: string
  children: ReactNode
}

export function Field({ label, hint, htmlFor, error, className, children }: FieldProps) {
  const classes = ['ui-field', className ?? ''].filter(Boolean).join(' ')

  return (
    <div className={classes}>
      <label className="ui-field-label" htmlFor={htmlFor}>
        {label}
      </label>
      <div className="ui-field-control">{children}</div>
      {hint ? <p className="ui-field-hint">{hint}</p> : null}
      {error ? (
        <p className="ui-field-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}

export interface FieldGridProps {
  minColWidth?: number
  className?: string
  style?: CSSProperties
  children: ReactNode
}

export function FieldGrid({ minColWidth, className, style, children }: FieldGridProps) {
  const classes = ['ui-field-grid', className ?? ''].filter(Boolean).join(' ')
  const mergedStyle: CSSProperties | undefined =
    minColWidth !== undefined
      ? {
          gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${minColWidth}px), 1fr))`,
          ...style,
        }
      : style

  return (
    <div className={classes} style={mergedStyle}>
      {children}
    </div>
  )
}
