import type { ReactNode } from 'react'

export type SectionCardLayer = '01' | '02'

export interface SectionCardProps {
  title: string
  description?: string
  actions?: ReactNode
  layer?: SectionCardLayer
  id?: string
  ariaLabel?: string
  className?: string
  children?: ReactNode
}

const LAYER_CLASS: Record<SectionCardLayer, string> = {
  '01': 'ui-card-layer-01',
  '02': 'ui-card-layer-02',
}

export function SectionCard({
  title,
  description,
  actions,
  layer = '01',
  id,
  ariaLabel,
  className,
  children,
}: SectionCardProps) {
  const classes = ['ui-card', LAYER_CLASS[layer], className ?? ''].filter(Boolean).join(' ')

  return (
    <section id={id} aria-label={ariaLabel} className={classes}>
      <div className="ui-card-head">
        <div className="ui-card-heading">
          <h3 className="ui-card-title">{title}</h3>
          {description ? <p className="ui-card-desc">{description}</p> : null}
        </div>
        {actions ? <div className="ui-card-actions">{actions}</div> : null}
      </div>
      {children ? <div className="ui-card-body">{children}</div> : null}
    </section>
  )
}
