import type { HTMLAttributes } from 'react'

export type TagTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger'

export interface TagProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: TagTone
}

const TONE_CLASS: Record<TagTone, string> = {
  neutral: 'ui-tag-neutral',
  accent: 'ui-tag-accent',
  ok: 'ui-tag-ok',
  warn: 'ui-tag-warn',
  danger: 'ui-tag-danger',
}

export function Tag({ tone = 'neutral', className, ...rest }: TagProps) {
  const classes = ['ui-tag', TONE_CLASS[tone], className ?? ''].filter(Boolean).join(' ')
  return <span className={classes} {...rest} />
}
