import type { ReactNode } from 'react'

export type BannerTone = 'accent' | 'ok' | 'warn' | 'danger'

export interface BannerProps {
  tone?: BannerTone
  action?: ReactNode
  role?: 'status' | 'alert'
  className?: string
  children: ReactNode
}

const TONE_CLASS: Record<BannerTone, string> = {
  accent: 'ui-banner-accent',
  ok: 'ui-banner-ok',
  warn: 'ui-banner-warn',
  danger: 'ui-banner-danger',
}

export function Banner({ tone = 'accent', action, role, className, children }: BannerProps) {
  const classes = ['ui-banner', TONE_CLASS[tone], className ?? ''].filter(Boolean).join(' ')
  const resolvedRole = role ?? (tone === 'danger' ? 'alert' : 'status')

  return (
    <div className={classes} role={resolvedRole}>
      <div className="ui-banner-content">{children}</div>
      {action ? <div className="ui-banner-action">{action}</div> : null}
    </div>
  )
}
