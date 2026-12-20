import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { clampPaneWidth, readStoredPaneWidth, writeStoredPaneWidth } from './resize.js'

export interface UseResizablePaneOptions {
  storageKey: string
  defaultWidth: number
  minWidth: number
  maxWidth: number
  /**
   * 'left' means the resized pane sits on the left of the handle (dragging
   * right widens it); 'right' means the pane sits on the right (dragging left
   * widens it).
   */
  direction?: 'left' | 'right'
  /** Maximum fraction of viewport width this pane may occupy during drag. */
  maxViewportRatio?: number
}

export interface ResizablePaneHandleProps {
  valueNow: number
  valueMin: number
  valueMax: number
  isDragging: boolean
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void
  onDoubleClick: () => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
}

export interface UseResizablePaneResult {
  width: number
  isDragging: boolean
  reset: () => void
  handleProps: ResizablePaneHandleProps
}

export function useResizablePane({
  storageKey,
  defaultWidth,
  minWidth,
  maxWidth,
  direction = 'left',
  maxViewportRatio = 0.55,
}: UseResizablePaneOptions): UseResizablePaneResult {
  const [width, setWidth] = useState<number>(() =>
    readStoredPaneWidth(storageKey, defaultWidth, minWidth, maxWidth),
  )
  const [isDragging, setIsDragging] = useState(false)
  const widthRef = useRef(width)
  widthRef.current = width

  const viewportCap = useCallback(() => {
    if (typeof window === 'undefined') return maxWidth
    return Math.floor(window.innerWidth * maxViewportRatio)
  }, [maxViewportRatio, maxWidth])

  const commitWidth = useCallback(
    (next: number) => {
      const clamped = clampPaneWidth(next, minWidth, maxWidth, viewportCap())
      widthRef.current = clamped
      setWidth(clamped)
      writeStoredPaneWidth(storageKey, clamped)
    },
    [maxWidth, minWidth, storageKey, viewportCap],
  )

  const reset = useCallback(() => {
    commitWidth(defaultWidth)
  }, [commitWidth, defaultWidth])

  useEffect(() => {
    return () => {
      if (typeof document !== 'undefined') {
        delete document.documentElement.dataset.resizing
      }
    }
  }, [])

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.preventDefault()
      const handleEl = event.currentTarget
      const pointerId = event.pointerId
      const startX = event.clientX
      const startWidth = widthRef.current
      const sign = direction === 'left' ? 1 : -1

      setIsDragging(true)
      document.documentElement.dataset.resizing = 'true'
      try {
        handleEl.setPointerCapture(pointerId)
      } catch {
        // Synthetic pointer events in automated browsers may not support capture.
      }

      const onMove = (moveEvent: globalThis.PointerEvent) => {
        const delta = (moveEvent.clientX - startX) * sign
        const next = clampPaneWidth(startWidth + delta, minWidth, maxWidth, viewportCap())
        widthRef.current = next
        setWidth(next)
      }

      const finish = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        delete document.documentElement.dataset.resizing
        setIsDragging(false)
        writeStoredPaneWidth(storageKey, widthRef.current)
        try {
          if (handleEl.hasPointerCapture(pointerId)) {
            handleEl.releasePointerCapture(pointerId)
          }
        } catch {
          // Ignore release failures when capture was not active.
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
    },
    [direction, maxWidth, minWidth, storageKey, viewportCap],
  )

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const sign = direction === 'left' ? 1 : -1
      const step = event.shiftKey ? 48 : 16
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        commitWidth(widthRef.current + step * sign)
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        commitWidth(widthRef.current - step * sign)
      } else if (event.key === 'Home') {
        event.preventDefault()
        commitWidth(minWidth)
      } else if (event.key === 'End') {
        event.preventDefault()
        commitWidth(maxWidth)
      } else if (event.key === 'Enter' || event.key === '0') {
        event.preventDefault()
        reset()
      }
    },
    [commitWidth, direction, maxWidth, minWidth, reset],
  )

  return {
    width,
    isDragging,
    reset,
    handleProps: {
      valueNow: width,
      valueMin: minWidth,
      valueMax: maxWidth,
      isDragging,
      onPointerDown,
      onDoubleClick: reset,
      onKeyDown,
    },
  }
}

export interface ResizeHandleProps {
  label: string
  handleProps: ResizablePaneHandleProps
  className?: string
}

export function ResizeHandle({ label, handleProps, className }: ResizeHandleProps) {
  const classes = [
    'ui-resize-handle',
    handleProps.isDragging ? 'dragging' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={handleProps.valueMin}
      aria-valuemax={handleProps.valueMax}
      aria-valuenow={handleProps.valueNow}
      tabIndex={0}
      title={`${label} (drag to resize, double-click to reset)`}
      className={classes}
      onPointerDown={handleProps.onPointerDown}
      onDoubleClick={handleProps.onDoubleClick}
      onKeyDown={handleProps.onKeyDown}
    />
  )
}
