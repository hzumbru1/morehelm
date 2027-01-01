import type { ReactElement, ReactNode } from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import { ClearOfEdges } from './safe-area.js'

export interface TooltipProviderProps {
  delayDuration?: number
  skipDelayDuration?: number
  children: ReactNode
}

export function TooltipProvider({
  delayDuration = 300,
  skipDelayDuration = 150,
  children,
}: TooltipProviderProps) {
  return (
    <TooltipPrimitive.Provider
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
    >
      {children}
    </TooltipPrimitive.Provider>
  )
}

export interface TooltipProps {
  content: ReactNode
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  collisionPadding?: number
  disabled?: boolean
  className?: string
  children: ReactElement
}

export function Tooltip({
  content,
  side = 'top',
  align = 'center',
  sideOffset = 6,
  collisionPadding = 12,
  disabled = false,
  className,
  children,
}: TooltipProps) {
  if (disabled || content === null || content === undefined || content === '') {
    return children
  }

  const classes = ['ui-tooltip-content', className ?? ''].filter(Boolean).join(' ')

  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <ClearOfEdges gap={collisionPadding}>
          <TooltipPrimitive.Content
            side={side}
            align={align}
            sideOffset={sideOffset}
            className={classes}
          >
            {content}
          </TooltipPrimitive.Content>
        </ClearOfEdges>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  )
}
