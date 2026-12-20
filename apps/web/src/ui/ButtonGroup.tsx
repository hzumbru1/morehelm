import type { HTMLAttributes } from 'react'

export type ButtonGroupAlign = 'start' | 'end' | 'between'

export interface ButtonGroupProps extends HTMLAttributes<HTMLDivElement> {
  align?: ButtonGroupAlign
}

const ALIGN_CLASS: Record<ButtonGroupAlign, string> = {
  start: 'ui-btn-group-start',
  end: 'ui-btn-group-end',
  between: 'ui-btn-group-between',
}

export function ButtonGroup({ align = 'start', className, ...rest }: ButtonGroupProps) {
  const classes = ['ui-btn-group', ALIGN_CLASS[align], className ?? ''].filter(Boolean).join(' ')
  return <div className={classes} {...rest} />
}
