import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { makeDiffComment, type DiffComment, type DiffRow } from '../diff-comments.js'
import { Button, ButtonGroup, Textarea } from '../ui/index.js'

interface CommentableDiffProps {
  file: string
  rows: readonly DiffRow[]
  rowClass: (row: DiffRow) => string
  children: (row: DiffRow) => ReactNode
  /** A scrolling box around the lines; the comment box stays outside so it never covers them. */
  frame?: (lines: ReactNode) => ReactNode
  /** Without it the diff is read-only. */
  onComment?: (comment: DiffComment) => void
}

const KIND = { add: 'Added', del: 'Removed', ctx: 'Unchanged', meta: '' } as const

/**
 * Diff rows that can be picked for a comment: click, or Shift+click for a
 * range. By keyboard: arrows move, Shift+arrows extend, Enter comments.
 */
export function CommentableDiff({ file, rows, rowClass, children, onComment, frame = (lines) => lines }: CommentableDiffProps) {
  const [anchor, setAnchor] = useState<number | null>(null)
  const [head, setHead] = useState<number | null>(null)
  const [writing, setWriting] = useState(false)
  const [draft, setDraft] = useState('')
  const [added, setAdded] = useState(false)
  const lines = useRef(new Map<number, HTMLButtonElement>())
  const field = useRef<HTMLTextAreaElement>(null)
  const [focusRequest, setFocusRequest] = useState(0)
  useEffect(() => {
    if (focusRequest) field.current?.focus()
  }, [focusRequest])

  if (!onComment) {
    return frame(
      rows.map((row, index) => (
        <div key={index} className={rowClass(row)}>
          {children(row)}
        </div>
      )),
    )
  }

  const pickable = rows.flatMap((row, index) => (row.kind === 'meta' ? [] : [index]))
  const tabStop = head !== null && pickable.includes(head) ? head : pickable[0]
  const from = anchor === null || head === null ? -1 : Math.min(anchor, head)
  const to = anchor === null || head === null ? -1 : Math.max(anchor, head)

  const close = () => {
    setAnchor(null)
    setWriting(false)
    setDraft('')
  }
  const submit = () => {
    if (anchor === null || head === null || !draft.trim()) return
    onComment(makeDiffComment(file, rows, anchor, head, draft))
    setAdded(true)
    close()
    lines.current.get(head)?.focus()
  }

  function pick(index: number, event: MouseEvent) {
    // Shift+click, or Enter on a range picked with Shift+arrows, keeps where it started.
    const extend = event.shiftKey || (event.detail === 0 && index === head)
    setAnchor(extend && anchor !== null ? anchor : index)
    setHead(index)
    setWriting(true)
    setAdded(false)
    // `detail` is 0 for Enter and Space: the keyboard goes on to the text box.
    if (event.detail === 0) setFocusRequest((count) => count + 1)
  }

  function onLineKey(index: number, event: KeyboardEvent) {
    if (event.key === 'Escape' && anchor !== null) {
      event.preventDefault()
      close()
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const next = pickable[pickable.indexOf(index) + (event.key === 'ArrowDown' ? 1 : -1)]
    if (next === undefined) return
    if (event.shiftKey) setAnchor(anchor ?? index)
    else close()
    setHead(next)
    lines.current.get(next)?.focus()
  }

  return (
    <>
      {frame(rows.map((row, index) => {
        if (row.kind === 'meta') {
          return (
            <div key={index} className={rowClass(row)}>
              {children(row)}
            </div>
          )
        }
        const selected = index >= from && index <= to
        return (
            <button
              key={index}
              type="button"
              ref={(node) => {
                if (node) lines.current.set(index, node)
                else lines.current.delete(index)
              }}
              className={`${rowClass(row)} diff-pick${selected ? ' selected' : ''}`}
              tabIndex={index === tabStop ? 0 : -1}
              aria-pressed={selected}
              aria-label={`${KIND[row.kind]} line ${row.newLine ?? row.oldLine}: ${row.text.slice(1)}`}
              data-own-escape={anchor === null ? undefined : true}
              // Shift+click extends the range, not the browser's text selection.
              onMouseDown={(event) => event.shiftKey && event.preventDefault()}
              onClick={(event) => pick(index, event)}
              onKeyDown={(event) => onLineKey(index, event)}
            >
              {children(row)}
            </button>
        )
      }))}
      {writing && from >= 0 ? (
        <div className="diff-comment-form" data-own-escape>
          <Textarea
            ref={field}
            rows={2}
            maxLength={4000}
            aria-label={`Comment on ${file}, ${makeDiffComment(file, rows, from, to, '').lines}`}
            placeholder="Comment on the selected lines…"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                submit()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                close()
                if (head !== null) lines.current.get(head)?.focus()
              }
            }}
          />
          <ButtonGroup>
            <Button size="sm" variant="primary" disabled={!draft.trim()} onClick={submit}>
              Add comment
            </Button>
            <Button size="sm" variant="ghost" onClick={close}>
              Cancel
            </Button>
          </ButtonGroup>
        </div>
      ) : null}
      {added ? (
        <div className="diff-comment-added" role="status">
          Comment added to your message.
        </div>
      ) : null}
    </>
  )
}
