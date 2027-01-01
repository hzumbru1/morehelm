import { useState } from 'react'
import type { ReactNode } from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { ClearOfEdges } from './safe-area.js'
import { Tooltip } from './Tooltip.js'

export interface PopoverProps {
  trigger: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  collisionPadding?: number
  ariaLabel?: string
  tooltip?: ReactNode
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left'
  className?: string
  children: ReactNode
}

export function Popover({
  trigger,
  open,
  onOpenChange,
  side = 'bottom',
  align = 'start',
  sideOffset = 8,
  collisionPadding = 12,
  ariaLabel,
  tooltip,
  tooltipSide = side,
  className,
  children,
}: PopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isOpen = open !== undefined ? open : uncontrolledOpen
  const handleOpenChange = (next: boolean) => {
    if (open === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const contentClasses = ['ui-popover-content', className ?? ''].filter(Boolean).join(' ')
  const triggerNode = <PopoverPrimitive.Trigger asChild>{trigger}</PopoverPrimitive.Trigger>

  return (
    <PopoverPrimitive.Root open={isOpen} onOpenChange={handleOpenChange}>
      {tooltip ? (
        <Tooltip content={tooltip} side={tooltipSide} sideOffset={8} disabled={isOpen}>
          {triggerNode}
        </Tooltip>
      ) : (
        triggerNode
      )}
      <PopoverPrimitive.Portal>
        <ClearOfEdges gap={collisionPadding}>
          <PopoverPrimitive.Content
            side={side}
            align={align}
            sideOffset={sideOffset}
            aria-label={ariaLabel}
            className={contentClasses}
          >
            {children}
          </PopoverPrimitive.Content>
        </ClearOfEdges>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}
