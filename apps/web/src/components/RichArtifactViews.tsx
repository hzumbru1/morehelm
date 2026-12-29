import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import {
  parseModel3dManifest,
  splitSlides,
  type Model3dEdit,
} from '@morehelm/shared'
import { artifactBlobUrl, sharedArtifactBlobUrl } from '../api.js'
import {
  formatAiPeerActivity,
  formatPeerCursorBadge,
  type LiveArtifactCollabPeer,
  type LiveArtifactPresenceCursor,
} from '../artifact-collab-client.js'
import {
  RichSheetEditor,
  SHEET_RENDER_COLUMN_CAP,
  SHEET_RENDER_ROW_CAP,
  type SheetGridProps,
  type SheetRangeAnchor,
} from './RichSheetEditor.js'
import {
  formatEngineLabel,
  formatModel3dBoundsMm,
  formatTriangleCount,
  type Model3dExportFormat,
  type Model3dPointAnchor,
} from '../model3d-helpers.js'
import { buildSandboxedArtifactDocument } from '../sandboxed-html.js'
import {
  ARTIFACT_VIEWPORT_PRESETS,
  buildFixArtifactErrorPrompt,
  buildVisualPinAgentPrompt,
  dispatchArtifactAskAgent,
  formatVisualPinAnchor,
  generateErrorChannelToken,
  parseArtifactRuntimeErrorMessage,
  resolveViewportFrameWidth,
  type ArtifactRuntimeError,
  type ArtifactViewportPreset,
  type VisualPinAnchor,
  type VisualPinMarker,
} from '../artifact-studio.js'
import {
  formatSlideAnchor,
  type SlideCommentAnchor,
} from '../chat-artifact-collab.js'
import '../styles/artifacts-studio.css'
import { MarkdownView } from './MarkdownView.js'
import {
  buildStandaloneAppHtml,
  downloadStandaloneAppHtml,
  slugifyAppFilename,
} from './OfflineDiagrams.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  EmptyState,
  Icon,
  Input,
  ListRow,
  SectionCard,
  StatusDot,
  Tag,
} from '../ui/index.js'

export type {
  Model3dExportFormat,
  Model3dPointAnchor,
  SlideCommentAnchor,
  VisualPinAnchor,
  VisualPinMarker,
}

const LazyModel3dViewer = lazy(() => import('./Model3dViewer.js'))

/**
 * Renderers for the rich artifact kinds (docs/artifacts.md): a
 * document reading view, a sheet grid, a slides deck, and a sandboxed
 * interactive HTML app. Shared by the chat artifacts panel (derived
 * artifacts) and the library (stored artifacts) so a kind renders
 * identically in both places. All rendering is from parsed text into
 * React elements — no HTML injection anywhere.
 */

export interface DocumentSelectionAnchor {
  anchorKind: 'document_lines'
  anchorRef: string
  anchorQuote: string
  startLine: number
  endLine: number
}

/** Map a selected text substring back to 1-based line numbers in Markdown source. */
function resolveSelectionLines(
  content: string,
  selectedText: string,
): { startLine: number; endLine: number } {
  const lines = content.split('\n')
  const trimmed = selectedText.trim()
  if (!trimmed || lines.length === 0) return { startLine: 1, endLine: Math.max(1, lines.length) }

  // Direct substring search first (handles code blocks & exact prose).
  const directIdx = content.indexOf(trimmed)
  if (directIdx >= 0) {
    const startLine = content.slice(0, directIdx).split('\n').length
    const spanLines = trimmed.split('\n').length
    const endLine = Math.min(lines.length, startLine + spanLines - 1)
    return { startLine, endLine }
  }

  // Fallback: match the first/last non-empty tokens of the selection against raw markdown lines
  // (handles stripped markdown syntax like `# `, `**`, `` ` ``).
  const parts = trimmed
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2)
  const firstNeedle = (parts.slice(0, 4).join(' ') || trimmed.slice(0, 40)).toLowerCase()
  const lastNeedle = (parts.slice(-3).join(' ') || firstNeedle).toLowerCase()

  let startLine = 1
  for (let i = 0; i < lines.length; i += 1) {
    const plain = lines[i]!.replace(/[*_`#>[\]()]/g, '').toLowerCase()
    if (plain.includes(firstNeedle) || (parts[0] && plain.includes(parts[0].toLowerCase()))) {
      startLine = i + 1
      break
    }
  }
  let endLine = startLine
  for (let i = startLine - 1; i < lines.length; i += 1) {
    const plain = lines[i]!.replace(/[*_`#>[\]()]/g, '').toLowerCase()
    if (plain.includes(lastNeedle)) {
      endLine = i + 1
      break
    }
  }
  return { startLine, endLine: Math.max(startLine, endLine) }
}

export interface DocumentViewProps {
  content: string
  onRequestComment?: (anchor: DocumentSelectionAnchor) => void
  onCursorChange?: (cursor: LiveArtifactPresenceCursor | null) => void
  remotePeers?: LiveArtifactCollabPeer[]
}

/** Document: markdown in a reading column with document typography and inline selection commenting. */
export function DocumentView({
  content,
  onRequestComment,
  onCursorChange,
  remotePeers = [],
}: DocumentViewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [selectionAnchor, setSelectionAnchor] = useState<DocumentSelectionAnchor | null>(null)

  useEffect(() => {
    setSelectionAnchor(null)
  }, [content])

  const activePeers = useMemo(
    () =>
      remotePeers.filter(
        (peer) => Boolean(peer.isAi) || peer.cursor?.kind === 'document' || peer.status === 'editing',
      ),
    [remotePeers],
  )

  if (!content.trim()) return <EmptyState title="Empty document" description="This document is empty." />

  function captureSelection() {
    if (!onRequestComment && !onCursorChange) return
    const sel = window.getSelection()
    const root = containerRef.current
    if (!sel || !root || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionAnchor(null)
      return
    }
    const anchorNode = sel.anchorNode
    const focusNode = sel.focusNode
    if (!anchorNode || !focusNode || !root.contains(anchorNode) || !root.contains(focusNode)) {
      return
    }
    const quote = sel.toString().trim()
    if (!quote) {
      setSelectionAnchor(null)
      return
    }
    const { startLine, endLine } = resolveSelectionLines(content, quote)
    const anchorRef = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`
    const next: DocumentSelectionAnchor = {
      anchorKind: 'document_lines',
      anchorRef,
      anchorQuote: quote.slice(0, 400),
      startLine,
      endLine,
    }
    setSelectionAnchor(next)
    onCursorChange?.({
      kind: 'document',
      startLine,
      endLine,
      quote: quote.slice(0, 120),
    })
  }

  function handleDocumentClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (!onRequestComment && !onCursorChange) return
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return
    const target = event.target as HTMLElement | null
    if (!target) return
    if (target.closest('a, button, input, textarea, select, summary')) return
    const block = target.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, td, th')
    const root = containerRef.current
    if (!block || !root || !root.contains(block)) return
    const quote = (block.textContent ?? '').trim()
    if (!quote) return
    const { startLine, endLine } = resolveSelectionLines(content, quote)
    const anchorRef = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`
    const next: DocumentSelectionAnchor = {
      anchorKind: 'document_lines',
      anchorRef,
      anchorQuote: quote.slice(0, 400),
      startLine,
      endLine,
    }
    setSelectionAnchor(next)
    onCursorChange?.({
      kind: 'document',
      startLine,
      endLine,
      quote: quote.slice(0, 120),
    })
  }

  return (
    <div className="document-shell">
      {activePeers.length > 0 ? (
        <div className="artifact-view-peer-strip" role="status" aria-label="Active document collaborators">
          {activePeers.map((peer) => {
            if (peer.isAi) {
              return (
                <span key={peer.clientId} className="artifact-collab-ai-peer">
                  <Icon name="sparkles" size={13} />
                  <StatusDot state="working" size="sm" pulse />
                  <span className="artifact-collab-ai-activity">{formatAiPeerActivity(peer)}</span>
                </span>
              )
            }
            const loc = formatPeerCursorBadge(peer.cursor)
            return (
              <Tag key={peer.clientId} tone={peer.status === 'editing' ? 'accent' : 'neutral'}>
                {peer.name}
                {loc ? ` · ${loc}` : ` · ${peer.status}`}
              </Tag>
            )
          })}
        </div>
      ) : null}
      {onRequestComment && selectionAnchor ? (
        <div className="document-selection-bar" role="region" aria-label="Selected document lines">
          <Tag tone="accent">{selectionAnchor.anchorRef}</Tag>
          <span className="muted small document-selection-quote">
            “{selectionAnchor.anchorQuote.slice(0, 90)}
            {selectionAnchor.anchorQuote.length > 90 ? '…' : ''}”
          </span>
          <span className="spacer" />
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              onRequestComment(selectionAnchor)
              setSelectionAnchor(null)
            }}
          >
            Comment / @ai
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setSelectionAnchor(null)}>
            Clear
          </Button>
        </div>
      ) : null}
      <div
        ref={containerRef}
        className="document-view"
        onMouseUp={captureSelection}
        onKeyUp={captureSelection}
        onClick={handleDocumentClick}
      >
        <MarkdownView source={content} />
      </div>
    </div>
  )
}

export { SHEET_RENDER_ROW_CAP, SHEET_RENDER_COLUMN_CAP }
export type { SheetRangeAnchor, SheetGridProps }

/**
 * Interactive spreadsheet view powered by `RichSheetEditor` with formatting
 * ribbon, non-destructive number formats, per-cell typography/colors, column
 * resizing, frozen header row, Undo/Redo, multi-cell TSV copy/paste, offline
 * Range → Chart visualizations, multi-sheet tabs, formula evaluation, live
 * Team + AI co-editor cell presence, and styled `.xlsx` export.
 */
export function SheetGrid(props: SheetGridProps) {
  return <RichSheetEditor {...props} />
}

export interface SlidesViewProps {
  content: string
  title?: string
  remotePeers?: LiveArtifactCollabPeer[]
  onCursorChange?: (cursor: LiveArtifactPresenceCursor | null) => void
  onRequestComment?: (anchor: SlideCommentAnchor) => void
  jumpToSlideIndex?: number | null
  jumpToSlideNonce?: number
}

/** Slides: one slide at a time, prev/next + position, live collaborator presence, inline slide commenting, arrow keys when focused. */
export function SlidesView({
  content,
  title,
  remotePeers = [],
  onCursorChange,
  onRequestComment,
  jumpToSlideIndex = null,
  jumpToSlideNonce = 0,
}: SlidesViewProps) {
  const slides = useMemo(() => splitSlides(content), [content])
  const [index, setIndex] = useState(0)
  const deckRef = useRef<HTMLDivElement>(null)
  const onCursorChangeRef = useRef(onCursorChange)
  onCursorChangeRef.current = onCursorChange
  const current = Math.min(index, Math.max(slides.length - 1, 0))

  useEffect(() => {
    setIndex(0)
  }, [content])

  useEffect(() => {
    if (jumpToSlideIndex === null || jumpToSlideIndex === undefined) return
    if (jumpToSlideIndex < 0 || jumpToSlideIndex >= slides.length) return
    setIndex(jumpToSlideIndex)
  }, [jumpToSlideIndex, jumpToSlideNonce, slides.length])

  useEffect(() => {
    if (slides.length === 0) return
    onCursorChangeRef.current?.({ kind: 'slides', slideIndex: current })
  }, [current, slides.length])

  const activePeers = useMemo(
    () =>
      remotePeers.filter(
        (peer) => Boolean(peer.isAi) || peer.cursor?.kind === 'slides' || peer.status === 'editing',
      ),
    [remotePeers],
  )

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
      {activePeers.length > 0 ? (
        <div className="slides-peer-strip" role="status" aria-label="Active slide collaborators">
          {activePeers.map((peer) => {
            const peerSlide =
              peer.cursor?.kind === 'slides' ? peer.cursor.slideIndex : undefined
            if (peer.isAi) {
              return (
                <span key={peer.clientId} className="artifact-collab-ai-peer">
                  <Icon name="sparkles" size={13} />
                  <StatusDot state="working" size="sm" pulse />
                  <span className="artifact-collab-ai-activity">{formatAiPeerActivity(peer)}</span>
                </span>
              )
            }
            if (peerSlide !== undefined && peerSlide >= 0 && peerSlide < slides.length && peerSlide !== current) {
              return (
                <button
                  key={peer.clientId}
                  type="button"
                  className="slides-peer-jump"
                  onClick={() => setIndex(peerSlide)}
                  title={`Jump to ${peer.name} on Slide ${peerSlide + 1}`}
                >
                  <span>{peer.name}</span>
                  <span>· Slide {peerSlide + 1}</span>
                </button>
              )
            }
            return (
              <Tag key={peer.clientId} tone={peer.status === 'editing' ? 'accent' : 'neutral'}>
                {peer.name}
                {peerSlide !== undefined ? ` · Slide ${peerSlide + 1}` : ''}
              </Tag>
            )
          })}
        </div>
      ) : null}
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
        {onRequestComment ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              onRequestComment(
                formatSlideAnchor({
                  slideIndex: current,
                  slideMarkdown: slides[current] ?? '',
                  title,
                }),
              )
            }
          >
            <Icon name="message" size={13} />
            Comment / @ai
          </Button>
        ) : null}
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

export interface InteractiveAppViewProps {
  content: string
  title?: string
  onAskAgent?: (prompt: string) => void
  onRequestComment?: (anchor: VisualPinAnchor) => void
  externalPins?: readonly VisualPinMarker[]
  highlightPinRef?: string | null
  remotePeers?: LiveArtifactCollabPeer[]
  onCursorChange?: (cursor: LiveArtifactPresenceCursor | null) => void
}

/**
 * Interactive HTML app artifact: rendered in a sandboxed
 * iframe with `allow-scripts` only (opaque origin — no hub cookies, DOM, or
 * storage access) plus a strict injected CSP, a wrapper document whose
 * `frame-src 'none'` stops the artifact navigating its own frame away
 * (#61, see sandboxed-html.ts), and an explicit click-to-run gate so
 * untrusted streamed or org-shared HTML never auto-executes on render.
 *
 * Wave 7 Studio capabilities:
 * - Responsive viewport framing (`Desktop | Tablet | Phone`)
 * - 1-click Pop-out standalone offline window + Install as app dialog
 * - Nonce-scoped sandbox console/runtime error capture + "Fix error with agent"
 * - Toggleable click-to-pin visual comments `(x%, y%)` with `@agent` handoff
 */
export function InteractiveAppView({
  content,
  title,
  onAskAgent,
  onRequestComment,
  externalPins = [],
  highlightPinRef = null,
  remotePeers = [],
  onCursorChange,
}: InteractiveAppViewProps) {
  const [running, setRunning] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [errorToken, setErrorToken] = useState(() => generateErrorChannelToken())
  const [runtimeErrors, setRuntimeErrors] = useState<ArtifactRuntimeError[]>([])
  const [errorsExpanded, setErrorsExpanded] = useState(false)
  const [viewport, setViewport] = useState<ArtifactViewportPreset>('desktop')
  const [pinMode, setPinMode] = useState(false)
  const [localPins, setLocalPins] = useState<VisualPinMarker[]>([])
  const [activePin, setActivePin] = useState<VisualPinMarker | null>(null)
  const [pinNote, setPinNote] = useState('')
  const [agentNotice, setAgentNotice] = useState('')
  const [installOpen, setInstallOpen] = useState(false)
  const [copiedHtml, setCopiedHtml] = useState(false)

  const wrappedContent = useMemo(
    () => buildSandboxedArtifactDocument(content, { errorChannelToken: errorToken }),
    [content, errorToken],
  )

  useEffect(() => {
    setRunning(false)
    setRuntimeErrors([])
    setErrorsExpanded(false)
    setLocalPins([])
    setActivePin(null)
    setPinNote('')
    setAgentNotice('')
  }, [content])

  // Listen strictly to opaque-origin (`null`) sandbox messages matching our per-run nonce.
  useEffect(() => {
    if (!running || typeof window === 'undefined') return
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== 'null') return
      const parsed = parseArtifactRuntimeErrorMessage(event.data, errorToken)
      if (!parsed) return
      setRuntimeErrors((prev) => {
        const duplicate =
          prev.length > 0 &&
          prev[prev.length - 1]!.message === parsed.message &&
          prev[prev.length - 1]!.line === parsed.line
        if (duplicate) return prev
        return [...prev.slice(-19), parsed]
      })
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [running, errorToken])

  const allPins = useMemo(() => {
    const merged: VisualPinMarker[] = []
    let counter = 1
    for (const ext of externalPins) {
      merged.push({ ...ext, number: counter++ })
    }
    for (const local of localPins) {
      merged.push({ ...local, number: counter++ })
    }
    return merged
  }, [externalPins, localPins])

  useEffect(() => {
    if (!highlightPinRef) return
    const match = allPins.find((p) => p.anchorRef === highlightPinRef)
    if (match) setActivePin(match)
  }, [highlightPinRef, allPins])

  const onCursorChangeRef = useRef(onCursorChange)
  onCursorChangeRef.current = onCursorChange
  const activePinRefStr = activePin?.anchorRef ?? null
  useEffect(() => {
    onCursorChangeRef.current?.(
      activePinRefStr ? { kind: 'app', pinRef: activePinRefStr } : { kind: 'app' },
    )
  }, [activePinRefStr])

  const activeAppPeers = useMemo(
    () => remotePeers.filter((peer) => Boolean(peer.isAi) || peer.status === 'editing'),
    [remotePeers],
  )

  if (!content.trim()) {
    return <EmptyState title="Empty app" description="This interactive app is empty." />
  }

  const appTitle = title?.trim() || 'Interactive App'
  const filename = slugifyAppFilename(appTitle)
  const vpFrame = resolveViewportFrameWidth(viewport)

  function startOrReloadPreview() {
    setErrorToken(generateErrorChannelToken())
    setRuntimeErrors([])
    setErrorsExpanded(false)
    setAgentNotice('')
    setReloadNonce((n) => n + 1)
    setRunning(true)
  }

  function handlePopOut() {
    if (typeof window === 'undefined' || typeof URL === 'undefined') return
    // Security: NEVER open raw artifact HTML directly in a same-origin `blob:` tab.
    // Wrap via `buildSandboxedArtifactDocument` so the outer blob doc runs ZERO
    // scripts (`frame-src 'none'`) and the inner artifact runs in an opaque `null`
    // origin (`sandbox="allow-scripts"` + strict CSP + guard).
    const sandboxed = buildSandboxedArtifactDocument(content)
    const blob = new Blob([sandboxed], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank', 'noopener,noreferrer')
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  async function handleCopyStandalone() {
    try {
      await navigator.clipboard.writeText(buildStandaloneAppHtml(content, appTitle))
      setCopiedHtml(true)
      setTimeout(() => setCopiedHtml(false), 2000)
    } catch {
      // clipboard unavailable
    }
  }

  async function handleFixErrorWithAgent() {
    if (runtimeErrors.length === 0) return
    const prompt = buildFixArtifactErrorPrompt({
      title: appTitle,
      kind: 'interactive HTML app',
      errors: runtimeErrors,
    })
    const status = await dispatchArtifactAskAgent(prompt, onAskAgent)
    setAgentNotice(
      status === 'sent'
        ? 'Error details added to chat.'
        : status === 'copied'
          ? 'Fix prompt copied — paste into chat.'
          : 'Fix prompt prepared for chat.',
    )
  }

  function handleStageClick(event: ReactMouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const xPercent = ((event.clientX - rect.left) / rect.width) * 100
    const yPercent = ((event.clientY - rect.top) / rect.height) * 100
    const anchor = formatVisualPinAnchor({
      xPercent,
      yPercent,
      viewport,
      title: appTitle,
    })
    const marker: VisualPinMarker = {
      id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      number: allPins.length + 1,
      xPercent: anchor.xPercent,
      yPercent: anchor.yPercent,
      anchorRef: anchor.anchorRef,
      viewport,
    }
    setLocalPins((prev) => [...prev, marker])
    setActivePin(marker)
    setPinNote('')
    setAgentNotice('')
  }

  async function handleAskAgentForPin() {
    if (!activePin) return
    const prompt = buildVisualPinAgentPrompt({
      title: appTitle,
      anchorRef: activePin.anchorRef,
      viewport: activePin.viewport ?? viewport,
      note: pinNote,
    })
    const updatedNote = pinNote.trim()
    if (updatedNote) {
      setLocalPins((prev) =>
        prev.map((p) => (p.id === activePin.id ? { ...p, note: updatedNote } : p)),
      )
    }
    const status = await dispatchArtifactAskAgent(prompt, onAskAgent)
    setAgentNotice(
      status === 'sent'
        ? 'Pinned feedback sent to chat.'
        : status === 'copied'
          ? 'Pinned prompt copied — paste into chat.'
          : 'Pinned prompt ready for chat.',
    )
    setPinNote('')
  }

  function handleSendPinToComments() {
    if (!activePin || !onRequestComment) return
    const anchor = formatVisualPinAnchor({
      xPercent: activePin.xPercent,
      yPercent: activePin.yPercent,
      viewport: activePin.viewport ?? viewport,
      title: appTitle,
    })
    onRequestComment(anchor)
    setPinMode(false)
  }

  return (
    <div className="interactive-app-view">
      {activeAppPeers.length > 0 ? (
        <div className="artifact-view-peer-strip" role="status" aria-label="Active app collaborators">
          {activeAppPeers.map((peer) =>
            peer.isAi ? (
              <span key={peer.clientId} className="artifact-collab-ai-peer">
                <Icon name="sparkles" size={13} />
                <StatusDot state="working" size="sm" pulse />
                <span className="artifact-collab-ai-activity">{formatAiPeerActivity(peer)}</span>
              </span>
            ) : (
              <Tag key={peer.clientId} tone="accent">
                {peer.name} · {peer.status}
              </Tag>
            ),
          )}
        </div>
      ) : null}
      <div className="small interactive-app-toolbar">
        <div className="studio-segmented" role="group" aria-label="Preview viewport size">
          {ARTIFACT_VIEWPORT_PRESETS.map((preset) => (
            <button
              key={preset.preset}
              type="button"
              className={`studio-segmented-btn${viewport === preset.preset ? ' active' : ''}`}
              aria-pressed={viewport === preset.preset}
              onClick={() => setViewport(preset.preset)}
              title={`${preset.label} (${preset.widthLabel})`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <Button
          variant={pinMode ? 'tonal' : 'ghost'}
          size="sm"
          aria-pressed={pinMode}
          onClick={() => setPinMode((prev) => !prev)}
          title="Click anywhere on the preview to drop a numbered visual comment pin"
        >
          <Icon name="message" size={14} />
          {pinMode ? 'Pinning' : 'Pin comment'}
        </Button>

        <span className="spacer" />

        <Button
          variant="ghost"
          size="sm"
          onClick={handlePopOut}
          title="Open standalone offline copy in a new window"
        >
          <Icon name="external-link" size={14} />
          Pop out
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setInstallOpen(true)}>
          Install as app
        </Button>
        {running ? (
          <>
            <Button variant="ghost" size="sm" onClick={startOrReloadPreview}>
              <Icon name="refresh" size={14} />
              Reload
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setRunning(false)}>
              Stop
            </Button>
          </>
        ) : (
          <Button variant="primary" size="sm" onClick={startOrReloadPreview}>
            <Icon name="play" size={14} />
            Run interactive preview
          </Button>
        )}
      </div>

      {runtimeErrors.length > 0 ? (
        <div className="studio-error-strip" role="alert">
          <div className="studio-error-head">
            <Icon name="alert-circle" size={15} />
            <Tag tone="danger">
              {runtimeErrors.length} {runtimeErrors.length === 1 ? 'runtime error' : 'runtime errors'}
            </Tag>
            <span className="studio-error-summary" title={runtimeErrors[runtimeErrors.length - 1]!.message}>
              {runtimeErrors[runtimeErrors.length - 1]!.message}
            </span>
            <ButtonGroup align="end">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setErrorsExpanded((prev) => !prev)}
                aria-expanded={errorsExpanded}
              >
                {errorsExpanded ? 'Hide log' : 'Details'}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setRuntimeErrors([])}>
                Clear
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void handleFixErrorWithAgent()}
              >
                <Icon name="sparkles" size={14} />
                Fix error with agent
              </Button>
            </ButtonGroup>
          </div>
          {errorsExpanded ? (
            <ul className="studio-error-list" aria-label="Captured preview console errors">
              {runtimeErrors.map((err, idx) => (
                <li key={`${err.timestamp}-${idx}`} className="studio-error-item">
                  <span>
                    [{err.source}] {err.message}
                    {err.line !== undefined
                      ? ` (line ${err.line}${err.col !== undefined ? `, col ${err.col}` : ''})`
                      : ''}
                  </span>
                  {err.stack ? <pre className="studio-error-stack">{err.stack}</pre> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {agentNotice ? (
        <Banner tone="ok" role="status">
          {agentNotice}
        </Banner>
      ) : null}

      {pinMode ? (
        <Banner tone="accent" role="status">
          Click anywhere on the preview to place a numbered pin, then comment or ask the agent to update that area.
        </Banner>
      ) : null}

      {activePin ? (
        <div className="artifact-pin-composer" role="region" aria-label="Visual pin comment">
          <div className="artifact-pin-composer-head">
            <Tag tone="accent">
              Pin #{activePin.number} · {activePin.xPercent.toFixed(1)}%, {activePin.yPercent.toFixed(1)}%
            </Tag>
            <Tag tone="neutral">{vpFrame.label} ({vpFrame.widthLabel})</Tag>
            {activePin.note ? <span className="muted small">“{activePin.note}”</span> : null}
            <span className="spacer" />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setLocalPins((prev) => prev.filter((p) => p.id !== activePin.id))
                setActivePin(null)
              }}
            >
              Remove
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setActivePin(null)}>
              Done
            </Button>
          </div>
          <div className="artifact-pin-composer-row">
            <Input
              className="artifact-pin-input"
              aria-label="Feedback for pinned point"
              placeholder="Describe what to change here (e.g. tighten spacing or boost contrast)…"
              value={pinNote}
              onChange={(e) => setPinNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && pinNote.trim()) {
                  e.preventDefault()
                  void handleAskAgentForPin()
                }
              }}
            />
            {onRequestComment ? (
              <Button variant="secondary" size="sm" onClick={handleSendPinToComments}>
                Add to comments
              </Button>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              disabled={!pinNote.trim()}
              onClick={() => void handleAskAgentForPin()}
            >
              <Icon name="sparkles" size={14} />
              Ask agent
            </Button>
          </div>
        </div>
      ) : null}

      {running ? (
        <div
          className={
            viewport === 'desktop'
              ? 'studio-viewport-stage studio-viewport-stage-full'
              : 'studio-viewport-stage'
          }
        >
          <div className="studio-viewport-canvas" style={{ width: vpFrame.width }}>
            {viewport !== 'desktop' ? (
              <div className="studio-viewport-ruler">
                <span>
                  {vpFrame.label} preview · {vpFrame.widthLabel}
                </span>
                <span>Isolated sandbox</span>
              </div>
            ) : null}
            <div className="studio-viewport-frame-wrap">
              <iframe
                key={reloadNonce}
                className="artifacts-frame interactive-app-iframe"
                title={title ? `Interactive app: ${title}` : 'Interactive app artifact'}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={wrappedContent}
              />
              {pinMode ? (
                <button
                  type="button"
                  className="studio-pin-capture"
                  aria-label="Click preview to place a visual comment pin"
                  onClick={handleStageClick}
                />
              ) : null}
              {allPins.length > 0 ? (
                <div className="studio-pin-layer" aria-label="Visual comment pins">
                  {allPins.map((pin) => {
                    const isSelected = activePin?.id === pin.id || highlightPinRef === pin.anchorRef
                    return (
                      <button
                        key={pin.id}
                        type="button"
                        className={`artifact-pin-badge${isSelected ? ' active' : ''}`}
                        style={{ left: `${pin.xPercent}%`, top: `${pin.yPercent}%` }}
                        aria-label={`Pin ${pin.number} at ${pin.xPercent.toFixed(1)}%, ${pin.yPercent.toFixed(1)}%`}
                        title={pin.note || `Pin #${pin.number} (${pin.xPercent.toFixed(1)}%, ${pin.yPercent.toFixed(1)}%)`}
                        onClick={() => {
                          setActivePin(pin)
                          setPinNote(pin.note ?? '')
                        }}
                      >
                        {pin.number}
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : (
        <div className="interactive-app-paused">
          <p className="muted small interactive-app-paused-copy">
            Sandboxed preview is paused until you run it. Scripts run in an isolated origin with
            network loads, navigation, prerender, and WebRTC blocked — avoid typing secrets into
            untrusted artifacts.
          </p>
          <ButtonGroup>
            <Button variant="primary" size="sm" onClick={startOrReloadPreview}>
              <Icon name="play" size={14} />
              Run interactive preview
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => downloadStandaloneAppHtml(content, appTitle)}
            >
              <Icon name="download" size={14} />
              Download offline (.html)
            </Button>
          </ButtonGroup>
        </div>
      )}

      <Dialog
        open={installOpen}
        onOpenChange={setInstallOpen}
        title={`Install “${appTitle}” as standalone app`}
        description="Package this artifact as a self-contained offline HTML app with embedded icon and manifest — zero external CDNs or hub cookies."
        size="md"
        footer={
          <ButtonGroup>
            <Button
              variant="primary"
              onClick={() => downloadStandaloneAppHtml(content, appTitle)}
            >
              Download {filename}
            </Button>
            <Button variant="secondary" onClick={() => void handleCopyStandalone()}>
              {copiedHtml ? 'Copied HTML' : 'Copy standalone HTML'}
            </Button>
            <Button variant="ghost" onClick={() => setInstallOpen(false)}>
              Close
            </Button>
          </ButtonGroup>
        }
      >
        <div className="install-app-dialog">
          <div className="install-app-meta">
            <Tag tone="ok">100% offline</Tag>
            <Tag tone="neutral">Isolated from hub session</Tag>
            <Tag tone="neutral">{filename}</Tag>
          </div>
          <ol className="install-app-steps">
            <li>
              Click <strong>Download {filename}</strong> to save a single self-contained HTML file
              with an embedded viewport, SVG app icon, and offline manifest.
            </li>
            <li>
              Double-click the downloaded file to launch it in your browser outside MoreHelm&apos;s
              origin (works offline with no server required).
            </li>
            <li>
              Pin or install it as a desktop app via your browser menu (<strong>Add to Dock</strong>{' '}
              on macOS Safari, or <strong>Save and share → Create shortcut / Install page as app</strong>{' '}
              in Chromium/Edge).
            </li>
          </ol>
        </div>
      </Dialog>
    </div>
  )
}

export interface Model3dViewProps {
  artifactId?: string
  shareToken?: string
  version?: number
  content: string
  editable?: boolean
  rebuilding?: boolean
  highlightAnchor?: string | null
  highlightAnchorNonce?: number
  onRebuild?: (params: Record<string, number>) => Promise<void>
  onRequestComment?: (anchor: Model3dPointAnchor) => void
  onExportFormat?: (fmt: Model3dExportFormat) => void
  immersive?: boolean
  compare?: { glbUrl: string; label: string; changes: string[] } | null
  onSelectPart?: (part: { label: string; size: string | null } | null) => void
  onSaveEdits?: (edits: Model3dEdit[]) => Promise<void>
  onUnsavedChange?: (unsaved: boolean) => void
  onAsk?: (text: string) => void
}

/**
 * Interactive 3D CAD / mesh artifact viewer (docs/artifacts.md): lazy-loads
 * the 100% offline bundled Three.js viewport so `three` stays in its own Vite
 * chunk until a `model3d` artifact is opened.
 */
export function Model3dView({
  artifactId,
  shareToken,
  version,
  content,
  editable = false,
  rebuilding = false,
  highlightAnchor = null,
  highlightAnchorNonce,
  onRebuild,
  onRequestComment,
  onExportFormat,
  immersive,
  compare,
  onSelectPart,
  onSaveEdits,
  onUnsavedChange,
  onAsk,
}: Model3dViewProps) {
  const manifest = useMemo(() => parseModel3dManifest(content), [content])

  if (!content.trim()) {
    return (
      <EmptyState
        title="Empty 3D model"
        description="This 3D model artifact does not contain geometry metadata yet."
      />
    )
  }

  if (!manifest) {
    return (
      <div className="model3d-invalid">
        <Banner tone="danger">
          Invalid 3D model manifest — expected a valid morehelm.model3d.v1 JSON payload.
        </Banner>
        <pre className="artifacts-code">{content}</pre>
      </div>
    )
  }

  // Raw ```model3d message fences are not backed by stored binary blobs: render
  // a clean read-only manifest summary instead of mounting WebGL with a broken Retry button.
  if (!artifactId && !shareToken) {
    const boundsLabel = formatModel3dBoundsMm(manifest.geometry.boundsMm)
    const trianglesLabel = formatTriangleCount(manifest.geometry.triangleCount)
    const engineLabel = formatEngineLabel(manifest.source.engine)
    const parts = manifest.geometry.parts ?? []
    const parameters = manifest.source.parameters ?? []
    return (
      <SectionCard
        title={manifest.title || '3D Model manifest'}
        description="Read-only inline 3D model manifest summary."
        layer="02"
      >
        <div className="interactive-app-toolbar">
          <Tag tone="accent">{engineLabel}</Tag>
          {boundsLabel ? <Tag tone="neutral">{boundsLabel}</Tag> : null}
          {trianglesLabel ? <Tag tone="neutral">{trianglesLabel}</Tag> : null}
          {parts.length > 0 ? <Tag tone="neutral">{parts.length} parts</Tag> : null}
          {parameters.length > 0 ? <Tag tone="neutral">{parameters.length} parameters</Tag> : null}
        </div>
        <Banner tone="warn">
          Interactive 3D geometry is only rendered for stored 3D artifacts created via{' '}
          <code>morehelm-cad</code> or imported into the Artifacts library. This inline message
          block contains manifest metadata only.
        </Banner>
        {parts.length > 0 ? (
          <div className="stack">
            <span className="muted small">Parts ({parts.length})</span>
            <div className="model3d-invalid">
              {parts.map((part) => {
                const partDim = formatModel3dBoundsMm(part.boundsMm)
                return (
                  <ListRow
                    key={part.id}
                    trailing={partDim ? <Tag tone="neutral">{partDim}</Tag> : undefined}
                  >
                    <span>{part.name}</span>
                  </ListRow>
                )
              })}
            </div>
          </div>
        ) : null}
      </SectionCard>
    )
  }

  const glbUrl = shareToken
    ? sharedArtifactBlobUrl(shareToken, manifest.geometry.glbBlobId, version)
    : artifactId
      ? artifactBlobUrl(artifactId, manifest.geometry.glbBlobId, version)
      : ''
  const previewBlobId = manifest.previewPngBlobIds?.[0]
  const previewImageUrl = previewBlobId
    ? shareToken
      ? sharedArtifactBlobUrl(shareToken, previewBlobId, version)
      : artifactId
        ? artifactBlobUrl(artifactId, previewBlobId, version)
        : null
    : null

  return (
    <Suspense
      fallback={
        <div className="model3d-loading" role="status">
          Loading 3D viewer…
        </div>
      }
    >
      <LazyModel3dViewer
        manifest={manifest}
        glbUrl={glbUrl}
        immersive={immersive}
        compare={compare}
        onSelectPart={onSelectPart}
        // Hand edits are added to the model's script, so an uploaded mesh cannot take them.
        onSaveEdits={manifest.source.engine === 'build123d' && manifest.source.script ? onSaveEdits : undefined}
        onUnsavedChange={onUnsavedChange}
        onAsk={onAsk}
        viewKey={artifactId ?? shareToken}
        previewImageUrl={previewImageUrl}
        editable={editable}
        rebuilding={rebuilding}
        highlightAnchor={highlightAnchor}
        highlightAnchorNonce={highlightAnchorNonce}
        onRebuild={onRebuild}
        onRequestComment={onRequestComment}
        onExportFormat={onExportFormat}
      />
    </Suspense>
  )
}
