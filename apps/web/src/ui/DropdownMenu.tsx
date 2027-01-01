import type { ReactNode } from 'react'
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import { ClearOfEdges } from './safe-area.js'

export interface DropdownMenuProps {
  trigger: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  collisionPadding?: number
  ariaLabel?: string
  className?: string
  children: ReactNode
}

export function DropdownMenu({
  trigger,
  open,
  onOpenChange,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  collisionPadding = 12,
  ariaLabel,
  className,
  children,
}: DropdownMenuProps) {
  const contentClasses = ['ui-menu-content', className ?? ''].filter(Boolean).join(' ')

  return (
    <DropdownMenuPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenuPrimitive.Trigger asChild>{trigger}</DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <ClearOfEdges gap={collisionPadding}>
          <DropdownMenuPrimitive.Content
            side={side}
            align={align}
            sideOffset={sideOffset}
            aria-label={ariaLabel}
            className={contentClasses}
          >
            {children}
          </DropdownMenuPrimitive.Content>
        </ClearOfEdges>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  )
}

export interface DropdownMenuItemProps {
  onSelect?: (event: Event) => void
  onClick?: () => void
  disabled?: boolean
  danger?: boolean
  className?: string
  children: ReactNode
}

export function DropdownMenuItem({
  onSelect,
  onClick,
  disabled = false,
  danger = false,
  className,
  children,
}: DropdownMenuItemProps) {
  const classes = ['ui-menu-item', danger ? 'ui-menu-item-danger' : '', className ?? '']
    .filter(Boolean)
    .join(' ')

  return (
    <DropdownMenuPrimitive.Item
      disabled={disabled}
      className={classes}
      onSelect={(event) => {
        onSelect?.(event)
        if (!event.defaultPrevented) onClick?.()
      }}
    >
      {children}
    </DropdownMenuPrimitive.Item>
  )
}

export interface DropdownMenuSeparatorProps {
  className?: string
}

export function DropdownMenuSeparator({ className }: DropdownMenuSeparatorProps) {
  const classes = ['ui-menu-separator', className ?? ''].filter(Boolean).join(' ')
  return <DropdownMenuPrimitive.Separator className={classes} />
}

export interface DropdownMenuLabelProps {
  className?: string
  children: ReactNode
}

export function DropdownMenuLabel({ className, children }: DropdownMenuLabelProps) {
  const classes = ['ui-menu-label', className ?? ''].filter(Boolean).join(' ')
  return <DropdownMenuPrimitive.Label className={classes}>{children}</DropdownMenuPrimitive.Label>
}
