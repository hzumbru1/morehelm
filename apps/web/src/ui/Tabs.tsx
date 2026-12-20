import { forwardRef } from 'react'
import type { ComponentPropsWithoutRef, ElementRef } from 'react'
import * as TabsPrimitive from '@radix-ui/react-tabs'

export type TabsProps = ComponentPropsWithoutRef<typeof TabsPrimitive.Root>
export type TabsListProps = ComponentPropsWithoutRef<typeof TabsPrimitive.List>
export type TabsTriggerProps = ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
export type TabsContentProps = ComponentPropsWithoutRef<typeof TabsPrimitive.Content>

export const Tabs = forwardRef<ElementRef<typeof TabsPrimitive.Root>, TabsProps>(function Tabs(
  { className, ...rest },
  ref,
) {
  const classes = ['ui-tabs', className ?? ''].filter(Boolean).join(' ')
  return <TabsPrimitive.Root ref={ref} className={classes} {...rest} />
})

export const TabsList = forwardRef<ElementRef<typeof TabsPrimitive.List>, TabsListProps>(
  function TabsList({ className, ...rest }, ref) {
    const classes = ['ui-tabs-list', className ?? ''].filter(Boolean).join(' ')
    return <TabsPrimitive.List ref={ref} className={classes} {...rest} />
  },
)

export const TabsTrigger = forwardRef<ElementRef<typeof TabsPrimitive.Trigger>, TabsTriggerProps>(
  function TabsTrigger({ className, ...rest }, ref) {
    const classes = ['ui-tabs-trigger', className ?? ''].filter(Boolean).join(' ')
    return <TabsPrimitive.Trigger ref={ref} className={classes} {...rest} />
  },
)

export const TabsContent = forwardRef<ElementRef<typeof TabsPrimitive.Content>, TabsContentProps>(
  function TabsContent({ className, ...rest }, ref) {
    const classes = ['ui-tabs-content', className ?? ''].filter(Boolean).join(' ')
    return <TabsPrimitive.Content ref={ref} className={classes} {...rest} />
  },
)
