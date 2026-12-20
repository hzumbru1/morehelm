import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { parseCsv, sheetGridWindow, splitSlides } from '@overseeker/shared'
import { buildSandboxedArtifactDocument } from '../sandboxed-html.js'
import { MarkdownView } from './MarkdownView.js'
import { Banner, EmptyState } from '../ui/index.js'

/**
 * Renderers for the rich artifact kinds (docs/artifacts.md): a
 * document reading view, a sheet grid, and a slides deck. Shared by
 * the chat artifacts panel (derived artifacts) and the library
 * (stored artifacts) so a kind renders identically in both places.
 * All rendering is from parsed text into React elements — no HTML
 * injection anywhere.
 */

/** Document: markdown in a reading column with document typography. */
export function DocumentView({ content }: { content: string }) {
  // Like the sheet/deck empty hints: an empty document (only possible
  // for a message-derived artifact — stored documents are never
  // empty) must not render as a blank page that looks stored.
  if (!content.trim()) return <EmptyState title="Empty document" description="This document is empty." />
  return (
    <div className="document-view">
      <MarkdownView source={content} />
    </div>
  )
}

/** Rows/columns rendered at once; the note under the grid says when it is capped. */
export const SHEET_RENDER_ROW_CAP = 500
export const SHEET_RENDER_COLUMN_CAP = 50

const NUMERIC_CELL_RE = /^[+-]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?%?$/


/** Sheet: CSV parsed into a real grid — header row, numeric cells right-aligned. */
export function SheetGrid({ content }: { content: string }) {
  const parsed = useMemo(() => {
    try {
      return { rows: parseCsv(content), error: '' }
    } catch (err) {
      return { rows: [] as string[][], error: err instanceof Error ? err.message : 'Invalid CSV' }
    }
  }, [content])

  if (parsed.error) {
    return (
      <div className="sheet-grid-wrap">
        <Banner tone="danger">{parsed.error}</Banner>
        <pre className="artifacts-code">{content}</pre>
      </div>
    )
  }
  const rows = parsed.rows
  if (rows.length === 0) return <EmptyState title="Empty sheet" description="This sheet is empty." />
  // The widest row governs both the rendered window and the note
  // below: this once capped rendering by the widest row but compared
  // the header's length for the note, so a ragged sheet (a body row
  // wider than its header) dropped columns with no note at all.
  const { columnCount, totalColumns, columnsTruncated } = sheetGridWindow(
    rows,
    SHEET_RENDER_COLUMN_CAP,
  )
  const header = rows[0]!
  const body = rows.slice(1)
  const shownBody = body.slice(0, SHEET_RENDER_ROW_CAP)
  const truncated = body.length > shownBody.length || columnsTruncated

  return (
    <div className="sheet-grid-wrap">
      <table className="sheet-grid">
        <thead>
          <tr>
            {Array.from({ length: columnCount }, (_, c) => (
              <th key={c}>{header[c] ?? ''}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shownBody.map((row, r) => (
            <tr key={r}>
              {Array.from({ length: columnCount }, (_, c) => {
                const value = row[c] ?? ''
                return (
                  <td key={c} className={NUMERIC_CELL_RE.test(value.trim()) ? 'num' : undefined}>
                    {value}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {truncated ? (
        <p className="muted small sheet-note">
          Showing the first {shownBody.length} of {body.length} rows
          {columnsTruncated ? ` and ${columnCount} of ${totalColumns} columns` : ''} — download
          the CSV for the full sheet.
        </p>
      ) : null}
    </div>
  )
}

/** Slides: one slide at a time, prev/next + position, arrow keys when focused. */
export function SlidesView({ content }: { content: string }) {
  const slides = useMemo(() => splitSlides(content), [content])
  const [index, setIndex] = useState(0)
  const deckRef = useRef<HTMLDivElement>(null)
  const current = Math.min(index, Math.max(slides.length - 1, 0))

  useEffect(() => {
    setIndex(0)
  }, [content])

  // Arrow keys are scoped to the deck that has focus: the deck root is
  // focusable and this handler only sees keydowns from inside it, so
  // with two decks mounted the unfocused one no longer advances in
  // lockstep (a window-level listener once moved every mounted deck).
  const onKeyDown = (event: ReactKeyboardEvent) => {
    // Never steal arrows from text entry (the edit box, chat input…).
    const target = event.target as HTMLElement | null
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return
    }
    if (event.key === 'ArrowRight') setIndex((i) => Math.min(i + 1, slides.length - 1))
    if (event.key === 'ArrowLeft') setIndex((i) => Math.max(i - 1, 0))
  }

  if (slides.length === 0) return <EmptyState title="No slides" description="This deck has no slides." />
  return (
    <div className="slides-deck" ref={deckRef} tabIndex={0} onKeyDown={onKeyDown}>
      <div className="slides-stage" onClick={() => deckRef.current?.focus()}>
        <div className="slides-slide">
          <MarkdownView source={slides[current]!} />
        </div>
      </div>
      <div className="slides-nav">
        <button
          type="button"
          className="ghost small"
          disabled={current === 0}
          onClick={() => setIndex(current - 1)}
        >
          ← Prev
        </button>
        <span className="muted small">
          Slide {current + 1} of {slides.length}
        </span>
        <button
          type="button"
          className="ghost small"
          disabled={current >= slides.length - 1}
          onClick={() => setIndex(current + 1)}
        >
          Next →
        </button>
      </div>
    </div>
  )
}

/**
 * Interactive HTML app artifact: rendered in a sandboxed
 * iframe with `allow-scripts` only (opaque origin — no hub cookies, DOM, or
 * storage access) plus a strict injected CSP, a wrapper document whose
 * `frame-src 'none'` stops the artifact navigating its own frame away
 * (#61, see sandboxed-html.ts), and an explicit click-to-run gate so
 * untrusted streamed or org-shared HTML never auto-executes on render.
 */
export function InteractiveAppView({ content, title }: { content: string; title?: string }) {
  const [running, setRunning] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const wrappedContent = useMemo(() => buildSandboxedArtifactDocument(content), [content])

  useEffect(() => {
    setRunning(false)
  }, [content])

  if (!content.trim()) {
    return <EmptyState title="Empty app" description="This interactive app is empty." />
  }

  return (
    <div className="interactive-app-view">
      <div className="small interactive-app-toolbar">
        <span className="muted">Sandboxed HTML (isolated origin; network loads, navigation and prerender blocked)</span>
        <span className="spacer" />
        {running ? (
          <>
            <button
              type="button"
              className="ghost small"
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              Reload app
            </button>
            <button
              type="button"
              className="ghost small"
              onClick={() => setRunning(false)}
            >
              Stop
            </button>
          </>
        ) : (
          <button
            type="button"
            className="primary small"
            onClick={() => {
              setReloadNonce((n) => n + 1)
              setRunning(true)
            }}
          >
            Run interactive preview
          </button>
        )}
      </div>
      {running ? (
        <iframe
          key={reloadNonce}
          className="artifacts-frame interactive-app-iframe"
          title={title ? `Interactive app: ${title}` : 'Interactive app artifact'}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={wrappedContent}
        />
      ) : (
        <div className="interactive-app-paused">
          <p className="muted small interactive-app-paused-copy">
            Preview is paused until you run it. Scripts run in an isolated sandbox that can&apos;t reach
            your session, and the hub blocks the known network channels: resource loads, navigation,
            speculative prerender and WebRTC. That&apos;s enforced in the page, not a browser network
            boundary, so don&apos;t type secrets into an artifact you don&apos;t trust.
          </p>
          <button
            type="button"
            className="primary small"
            onClick={() => {
              setReloadNonce((n) => n + 1)
              setRunning(true)
            }}
          >
            Run interactive preview
          </button>
        </div>
      )}
    </div>
  )
}
