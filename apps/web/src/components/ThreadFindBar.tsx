import { useEffect, useRef } from 'react'
import { formatMatchCounter } from '../thread-find.js'
import { Button, ButtonGroup, Icon, Input } from '../ui/index.js'

export interface ThreadFindBarProps {
  /** Controlled search query string. */
  query: string
  /** Called whenever the user updates the search query. */
  onQueryChange: (query: string) => void
  /** 0-based index of the active match, or -1 when there are no matches. */
  activeMatchIndex: number
  /** Total number of matches in the thread. */
  totalMatches: number
  /** Jump to the previous match (wrapping around). */
  onPrevious: () => void
  /** Jump to the next match (wrapping around). */
  onNext: () => void
  /** Close the find bar. */
  onClose: () => void
  /** Automatically focus and select the input when mounted (defaults to true). */
  autoFocus?: boolean
}

export function ThreadFindBar({
  query,
  onQueryChange,
  activeMatchIndex,
  totalMatches,
  onPrevious,
  onNext,
  onClose,
  autoFocus = true,
}: ThreadFindBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!autoFocus) return
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [autoFocus])

  const hasQuery = query.trim().length > 0
  const counterLabel = formatMatchCounter(activeMatchIndex, totalMatches, hasQuery)
  const noMatches = hasQuery && totalMatches === 0
  const counterClass = noMatches
    ? 'thread-find-count thread-find-count-empty'
    : 'thread-find-count'

  return (
    <div className="thread-find-bar" role="search" aria-label="Find in thread">
      <div className="thread-find-input-wrap">
        <Icon name="search" size={14} className="thread-find-icon" />
        <Input
          ref={inputRef}
          type="text"
          className="thread-find-input"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              onClose()
            } else if (event.key === 'Enter' && totalMatches > 0) {
              event.preventDefault()
              if (event.shiftKey) onPrevious()
              else onNext()
            }
          }}
          placeholder="Find in thread…"
          aria-label="Find in thread"
        />
      </div>

      {counterLabel ? (
        <span className={counterClass} aria-live="polite">
          {counterLabel}
        </span>
      ) : null}

      <ButtonGroup className="thread-find-actions">
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          disabled={totalMatches === 0}
          onClick={onPrevious}
          aria-label="Previous match"
          title="Previous match (Shift+Enter)"
        >
          <Icon name="chevron-down" size={14} className="thread-find-prev-icon" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          disabled={totalMatches === 0}
          onClick={onNext}
          aria-label="Next match"
          title="Next match (Enter)"
        >
          <Icon name="chevron-down" size={14} />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          onClick={onClose}
          aria-label="Close find bar"
          title="Close (Escape)"
        >
          <Icon name="x" size={14} />
        </Button>
      </ButtonGroup>
    </div>
  )
}
