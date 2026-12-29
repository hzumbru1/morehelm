import { useId, useState } from 'react'
import type { ReactNode } from 'react'
import { Icon, type IconName } from './Icon.js'

export interface FoldedSectionProps {
  id?: string
  title: ReactNode
  /** Optional short summary shown beside the title when collapsed or expanded. */
  summary?: ReactNode
  /** Optional numeric badge shown in the trigger. */
  count?: number
  icon?: IconName
  /** Controlled open state. */
  open?: boolean
  /** Initial open state when uncontrolled. */
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Pulses briefly when auto-opened by Settings search. */
  highlighted?: boolean
  className?: string
  children: ReactNode
}

export function FoldedSection({
  id,
  title,
  summary,
  count,
  icon,
  open,
  defaultOpen = false,
  onOpenChange,
  highlighted = false,
  className,
  children,
}: FoldedSectionProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const contentId = useId()
  const isOpen = open ?? uncontrolledOpen

  function toggle() {
    const next = !isOpen
    if (open === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  const cls = [
    'ui-folded',
    isOpen ? 'ui-folded-open' : '',
    highlighted ? 'ui-settings-target-pulse' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div id={id} className={cls}>
      <button
        type="button"
        className="ui-folded-trigger"
        aria-expanded={isOpen}
        aria-controls={contentId}
        onClick={toggle}
      >
        <span className="ui-folded-chevron" aria-hidden="true">
          <Icon name="chevron-right" size={14} />
        </span>
        {icon ? <Icon name={icon} size={15} className="ui-folded-icon" /> : null}
        <span className="ui-folded-title">{title}</span>
        {count !== undefined ? <span className="ui-folded-count">{count}</span> : null}
        {summary ? <span className="ui-folded-summary">{summary}</span> : null}
      </button>
      {isOpen ? (
        <div id={contentId} className="ui-folded-body">
          {children}
        </div>
      ) : null}
    </div>
  )
}
