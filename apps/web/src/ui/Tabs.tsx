import { forwardRef, useEffect, useRef } from 'react'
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

/** One row that scrolls sideways when it does not fit, with an arrow on each side that has more tabs. */
export const TabsList = forwardRef<ElementRef<typeof TabsPrimitive.List>, TabsListProps>(
  function TabsList({ className, ...rest }, ref) {
    const classes = ['ui-tabs-list', className ?? ''].filter(Boolean).join(' ')
    const scroller = useRef<HTMLDivElement>(null)
    const seen = useRef<{ tab: Element | null; width: number }>({ tab: null, width: 0 })

    // Runs after every render because tabs can be added or picked at any time.
    useEffect(() => {
      const box = scroller.current
      const list = box?.firstElementChild
      if (!box || !list) return
      const sync = () => {
        const tab = list.querySelector('[data-state="active"]')
        const width = list.clientWidth
        // Only when the tab or the width changed, so it never fights a person who is scrolling.
        if (tab && (tab !== seen.current.tab || width !== seen.current.width)) {
          const a = tab.getBoundingClientRect()
          const b = list.getBoundingClientRect()
          list.scrollLeft += a.left + a.width / 2 - (b.left + b.width / 2)
        }
        seen.current = { tab, width }
        box.toggleAttribute('data-more-start', list.scrollLeft > 1)
        box.toggleAttribute('data-more-end', list.scrollLeft + width < list.scrollWidth - 1)
      }
      const observer = new ResizeObserver(sync)
      observer.observe(list)
      list.addEventListener('scroll', sync, { passive: true })
      return () => {
        observer.disconnect()
        list.removeEventListener('scroll', sync)
      }
    })

    return (
      <div ref={scroller} className="ui-tabs-scroller">
        <TabsPrimitive.List ref={ref} className={classes} {...rest} />
      </div>
    )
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
