import type { ReactNode } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'

export type DialogSize = 'sm' | 'md' | 'lg'

export interface DialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: string
  ariaLabel?: string
  footer?: ReactNode
  size?: DialogSize
  dismissible?: boolean
  className?: string
  children: ReactNode
}

const SIZE_CLASS: Record<DialogSize, string> = {
  sm: 'ui-dialog-sm',
  md: 'ui-dialog-md',
  lg: 'ui-dialog-lg',
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  ariaLabel,
  footer,
  size = 'md',
  dismissible = true,
  className,
  children,
}: DialogProps) {
  const contentClasses = ['ui-dialog-content', SIZE_CLASS[size], className ?? '']
    .filter(Boolean)
    .join(' ')

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!dismissible && !nextOpen) return
        onOpenChange(nextOpen)
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="ui-dialog-overlay" />
        <DialogPrimitive.Content
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          {...(!description ? { 'aria-describedby': undefined } : {})}
          className={contentClasses}
          onEscapeKeyDown={(event) => {
            // Escape inside `data-own-escape` closes that inner editor, not the dialog.
            const inner = event.target instanceof Element && event.target.closest('[data-own-escape]')
            if (!dismissible || inner) event.preventDefault()
          }}
          onPointerDownOutside={(event) => {
            if (!dismissible) event.preventDefault()
          }}
          onInteractOutside={(event) => {
            if (!dismissible) event.preventDefault()
          }}
        >
          <div className="ui-dialog-header">
            <div className="ui-dialog-heading">
              <DialogPrimitive.Title className="ui-dialog-title">{title}</DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description className="ui-dialog-desc">
                  {description}
                </DialogPrimitive.Description>
              ) : null}
            </div>
            {dismissible ? (
              <DialogPrimitive.Close
                type="button"
                className="ui-dialog-close"
                aria-label="Close dialog"
              >
                ×
              </DialogPrimitive.Close>
            ) : null}
          </div>
          <div className="ui-dialog-body">{children}</div>
          {footer ? <div className="ui-dialog-footer">{footer}</div> : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
