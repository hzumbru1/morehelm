import { useId } from 'react'
import type { ReactNode } from 'react'
import { Popover } from '../ui/index.js'

/**
 * Small, always-available explanation marker: an info icon plus optional label
 * that opens a collision-safe Radix Popover on click/tap or keyboard activation.
 *
 * The same sentence is always present as a visually hidden `aria-describedby`
 * target so screen readers hear it immediately without needing to open the
 * popover. There is no `title` attribute, so browsers never render a duplicate
 * native tooltip on top of the popover.
 */
export interface HintProps {
  /** Explanation shown in the popover; also the trigger's `aria-describedby` text. */
  text: string
  /** Optional visible label rendered inside the trigger, after the icon. */
  children?: ReactNode
  /** Extra class names for the wrapper (e.g. spacing in a table cell). */
  className?: string
}

export function Hint({ text, children, className }: HintProps) {
  const tooltipId = useId()
  const hasVisibleLabel = children !== undefined && children !== null
  const wrapperClass = ['hint', className ?? ''].filter(Boolean).join(' ')

  return (
    <span className={wrapperClass}>
      <Popover
        side="top"
        align="center"
        ariaLabel="More information"
        className="hint-popover"
        trigger={
          <button
            type="button"
            className="hint-trigger"
            aria-label={hasVisibleLabel ? undefined : 'More information'}
            aria-describedby={tooltipId}
          >
            <span className="hint-icon" aria-hidden="true">
              i
            </span>
            {hasVisibleLabel ? <span className="hint-label">{children}</span> : null}
          </button>
        }
      >
        <p className="hint-popover-text">{text}</p>
      </Popover>

      {/* Always present so `aria-describedby` resolves even when the popover is closed. */}
      <span id={tooltipId} className="sr-only">
        {text}
      </span>
    </span>
  )
}
