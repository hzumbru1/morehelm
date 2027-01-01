import { cloneElement } from 'react'
import type { ReactElement } from 'react'

/** Room to keep from each screen edge: `gap` px beyond what the phone's camera and controls cover. */
export function edgePadding(gap: number): { top: number; right: number; bottom: number; left: number } {
  const style = getComputedStyle(document.documentElement)
  const edge = (name: string) => gap + (Number.parseFloat(style.getPropertyValue(`--safe-${name}`)) || 0)
  return { top: edge('top'), right: edge('right'), bottom: edge('bottom'), left: edge('left') }
}

/**
 * Keeps the Radix content inside it clear of the screen edges. It is only rendered while
 * open, so it measures then: what a foldable covers can change without a resize. The portal
 * around it passes the other props, which belong to the content.
 */
export function ClearOfEdges({ gap, children, ...props }: { gap: number; children: ReactElement<object> }) {
  return cloneElement(children, { ...props, collisionPadding: edgePadding(gap) } as object)
}
