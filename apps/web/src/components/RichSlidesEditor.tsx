import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react'
import {
  formatAiPeerActivity,
  type LiveArtifactCollabPeer,
  type LiveArtifactPresenceCursor,
} from '../artifact-collab-client.js'
import { formatSlideAnchor, type SlideCommentAnchor } from '../chat-artifact-collab.js'
import { parseRichDocument, parseRichInlineRuns } from '../rich-doc-model.js'
import {
  SLIDE_DECK_THEMES,
  SLIDE_FONT_FAMILIES,
  SLIDE_FONT_SCALES,
  SLIDE_LAYOUTS,
  SLIDE_TEXT_COLORS,
  SLIDE_TONES,
  addSlide,
  applyInlineFormat,
  applySlideLayoutChange,
  buildSlidePreviewMarkdown,
  createDeckHistory,
  deleteSlide,
  duplicateSlide,
  moveSlide,
  nextSlideIndexAfterDelete,
  nextSlideIndexAfterMove,
  parseSlideDeck,
  pushDeckHistory,
  redoDeckHistory,
  serializeSlideDeck,
  undoDeckHistory,
  updateDeckMeta,
  updateSlide,
  type SlideAlign,
  type SlideDeckModel,
  type SlideFontFamily,
  type SlideInlineFormat,
  type SlideItem,
} from '../rich-slides-model.js'
import '../styles/office-slides.css'
import { MarkdownView } from './MarkdownView.js'
import {
  Banner,
  Button,
  ButtonGroup,
  EmptyState,
  Icon,
  Popover,
  Select,
  StatusDot,
  Tag,
  Textarea,
  Tooltip,
} from '../ui/index.js'

export interface RichSlidesEditorProps {
  content: string
  title?: string
  editable?: boolean
  onSave?: (nextMarkdown: string) => Promise<void>
  remotePeers?: LiveArtifactCollabPeer[]
  onCursorChange?: (cursor: LiveArtifactPresenceCursor | null) => void
  onRequestComment?: (anchor: SlideCommentAnchor) => void
  jumpToSlideIndex?: number | null
  jumpToSlideNonce?: number
}

type EditableField = 'title' | 'subtitle' | 'body' | 'rightBody'

function slideCanvasClassName(deck: SlideDeckModel, slide: SlideItem): string {
  const font = slide.fontFamily ?? deck.meta.fontFamily
  return [
    'slides-canvas-frame',
    `slides-theme-${deck.meta.theme}`,
    `slides-font-${font}`,
    `slides-scale-${slide.fontScale}`,
    `slides-align-${slide.align}`,
    `slides-tone-${slide.tone}`,
    `slides-color-${slide.textColor}`,
    `slides-layout-${slide.layout}`,
  ].join(' ')
}

function renderSlideInlineRuns(text: string): ReactNode {
  const runs = parseRichInlineRuns(text)
  return runs.map((run, idx) => {
    let node: ReactNode = run.text
    if (run.code) node = <code>{node}</code>
    if (run.bold) node = <strong>{node}</strong>
    if (run.italic) node = <em>{node}</em>
    if (run.underline) node = <u>{node}</u>
    if (run.strike) node = <s>{node}</s>
    if (run.href) {
      node = (
        <a
          href={run.href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
        >
          {node}
        </a>
      )
    }
    return <Fragment key={idx}>{node}</Fragment>
  })
}

function renderSlideMarkdownWithUnderline(source: string): ReactNode {
  const doc = parseRichDocument(source)
  return doc.blocks.map((block) => {
    switch (block.kind) {
      case 'title':
      case 'heading1':
        return <h2 key={block.id}>{renderSlideInlineRuns(block.text)}</h2>
      case 'heading2':
        return <h3 key={block.id}>{renderSlideInlineRuns(block.text)}</h3>
      case 'heading3':
        return <h4 key={block.id}>{renderSlideInlineRuns(block.text)}</h4>
      case 'bullet_list':
        return (
          <ul key={block.id}>
            {block.items.map((item, i) => (
              <li key={i}>{renderSlideInlineRuns(item)}</li>
            ))}
          </ul>
        )
      case 'ordered_list':
        return (
          <ol key={block.id}>
            {block.items.map((item, i) => (
              <li key={i}>{renderSlideInlineRuns(item)}</li>
            ))}
          </ol>
        )
      case 'checklist':
        return (
          <ul key={block.id}>
            {block.items.map((item, i) => (
              <li key={i}>
                {item.checked ? '☑ ' : '☐ '}
                {renderSlideInlineRuns(item.text)}
              </li>
            ))}
          </ul>
        )
      case 'quote':
        return <blockquote key={block.id}>{renderSlideInlineRuns(block.text)}</blockquote>
      case 'code':
        return (
          <pre key={block.id}>
            <code>{block.text}</code>
          </pre>
        )
      case 'divider':
        return <hr key={block.id} />
      case 'table':
        return (
          <table key={block.id}>
            <thead>
              <tr>
                {block.header.map((cell, ci) => (
                  <th key={ci}>{renderSlideInlineRuns(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci}>{renderSlideInlineRuns(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )
      case 'paragraph':
      default:
        return <p key={block.id}>{renderSlideInlineRuns(block.text)}</p>
    }
  })
}

function SlideCanvasContent({
  deck,
  slide,
  slideIndex,
  totalSlides,
  editing,
  editable,
  activeField,
  onSelectField,
  onChangeSlide,
  fieldRefs,
  presentMode = false,
}: {
  deck: SlideDeckModel
  slide: SlideItem
  slideIndex: number
  totalSlides: number
  editing: boolean
  editable: boolean
  activeField: EditableField | null
  onSelectField: (field: EditableField) => void
  onChangeSlide: (patch: Partial<Omit<SlideItem, 'id'>>) => void
  fieldRefs?: {
    title: RefObject<HTMLInputElement | null>
    subtitle: RefObject<HTMLInputElement | null>
    body: RefObject<HTMLTextAreaElement | null>
    rightBody: RefObject<HTMLTextAreaElement | null>
  }
  presentMode?: boolean
}) {
  const canEditFields = editable && !presentMode
  const showFieldInput = (field: EditableField) => canEditFields && (editing || activeField === field)

  const renderTitle = () => {
    if (showFieldInput('title')) {
      return (
        <input
          ref={fieldRefs?.title}
          type="text"
          className="slides-inline-input slides-inline-input-title"
          aria-label="Slide title"
          placeholder="Add slide title…"
          value={slide.title}
          autoFocus={activeField === 'title' && !editing}
          onFocus={() => onSelectField('title')}
          onChange={(e) => onChangeSlide({ title: e.target.value })}
        />
      )
    }
    if (!slide.title.trim() && !canEditFields) return null
    return (
      <div
        className={canEditFields ? 'slides-editable-region' : undefined}
        onClick={canEditFields ? () => onSelectField('title') : undefined}
      >
        <h2 className="slides-title-display">
          {slide.title.trim()
            ? renderSlideInlineRuns(slide.title.trim())
            : canEditFields
              ? 'Click to add title…'
              : ''}
        </h2>
      </div>
    )
  }

  const renderSubtitle = () => {
    if (slide.layout !== 'title' && slide.layout !== 'callout') return null
    if (showFieldInput('subtitle')) {
      return (
        <input
          ref={fieldRefs?.subtitle}
          type="text"
          className="slides-inline-input slides-inline-input-subtitle"
          aria-label="Slide subtitle"
          placeholder="Add subtitle or supporting takeaway…"
          value={slide.subtitle}
          autoFocus={activeField === 'subtitle' && !editing}
          onFocus={() => onSelectField('subtitle')}
          onChange={(e) => onChangeSlide({ subtitle: e.target.value })}
        />
      )
    }
    if (!slide.subtitle.trim() && !canEditFields) return null
    return (
      <div
        className={canEditFields ? 'slides-editable-region' : undefined}
        onClick={canEditFields ? () => onSelectField('subtitle') : undefined}
      >
        <p className="slides-subtitle-display">
          {slide.subtitle.trim()
            ? renderSlideInlineRuns(slide.subtitle.trim())
            : canEditFields
              ? 'Click to add subtitle…'
              : ''}
        </p>
      </div>
    )
  }

  const renderBody = (field: 'body' | 'rightBody', value: string, placeholder: string) => {
    if (showFieldInput(field)) {
      return (
        <textarea
          ref={field === 'body' ? fieldRefs?.body : fieldRefs?.rightBody}
          className="slides-inline-textarea"
          aria-label={field === 'body' ? 'Slide body content' : 'Right column content'}
          placeholder={placeholder}
          value={value}
          autoFocus={activeField === field && !editing}
          onFocus={() => onSelectField(field)}
          onChange={(e) =>
            onChangeSlide(field === 'body' ? { body: e.target.value } : { rightBody: e.target.value })
          }
        />
      )
    }
    const hasRichInlineMarkup =
      value.includes('<u>') || value.includes('~~') || value.includes('==') || value.includes('[color:')
    return (
      <div
        className={
          canEditFields
            ? 'slides-body-display slides-editable-region'
            : 'slides-body-display'
        }
        onClick={canEditFields ? () => onSelectField(field) : undefined}
      >
        {value.trim() ? (
          hasRichInlineMarkup ? (
            renderSlideMarkdownWithUnderline(value)
          ) : (
            <MarkdownView source={value} />
          )
        ) : canEditFields ? (
          <span className="muted small">{placeholder}</span>
        ) : null}
      </div>
    )
  }

  return (
    <div className={slideCanvasClassName(deck, slide)}>
      <div className="slides-canvas-accent-bar" aria-hidden="true" />
      <div className="slides-canvas-inner">
        {slide.layout === 'callout' ? (
          <div className="slides-callout-card">
            {renderTitle()}
            {renderSubtitle()}
            {slide.body.trim() || editing
              ? renderBody('body', slide.body, 'Optional supporting details…')
              : null}
          </div>
        ) : slide.layout === 'two-column' ? (
          <>
            {renderTitle()}
            <div className="slides-two-col-grid">
              <div className="slides-col-pane">
                {renderBody('body', slide.body, 'Left column bullets or text…')}
              </div>
              <div className="slides-col-pane">
                {renderBody('rightBody', slide.rightBody, 'Right column bullets or text…')}
              </div>
            </div>
          </>
        ) : slide.layout === 'title' ? (
          <>
            {renderTitle()}
            {renderSubtitle()}
            {slide.body.trim() || editing
              ? renderBody('body', slide.body, 'Optional caption or date…')
              : null}
          </>
        ) : slide.layout === 'blank' ? (
          renderBody('body', slide.body, 'Click to write freely on this canvas…')
        ) : (
          <>
            {renderTitle()}
            {renderBody('body', slide.body, 'Click to add bullet points or prose…')}
          </>
        )}
      </div>
      <div className="slides-canvas-footer" aria-hidden="true">
        <span>{SLIDE_DECK_THEMES.find((t) => t.id === deck.meta.theme)?.label ?? 'Midnight'}</span>
        <span>
          {slideIndex + 1} / {totalSlides}
        </span>
      </div>
    </div>
  )
}

/**
 * Google-Slides / Keynote-grade visual slide editor with filmstrip, top formatting
 * & layout ribbon, inline 16:9 canvas editing, collapsible speaker notes, live
 * Team + AI collaborator presence, slide commenting, and full-screen Present mode.
 */
export function RichSlidesEditor({
  content,
  title,
  editable = false,
  onSave,
  remotePeers = [],
  onCursorChange,
  onRequestComment,
  jumpToSlideIndex = null,
  jumpToSlideNonce = 0,
}: RichSlidesEditorProps) {
  const initialDeck = useMemo(() => parseSlideDeck(content), [content])
  const [history, setHistory] = useState(() => createDeckHistory(initialDeck))
  const [currentIndex, setCurrentIndex] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [filmstripOpen, setFilmstripOpen] = useState(true)
  const [editAllFields, setEditAllFields] = useState(false)
  const [activeField, setActiveField] = useState<EditableField | null>(null)
  const [notesOpen, setNotesOpen] = useState(false)
  const [presentOpen, setPresentOpen] = useState(false)
  const [presentNotesOpen, setPresentNotesOpen] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const subtitleInputRef = useRef<HTMLInputElement>(null)
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null)
  const rightBodyTextareaRef = useRef<HTMLTextAreaElement>(null)
  const onCursorChangeRef = useRef(onCursorChange)
  onCursorChangeRef.current = onCursorChange
  const lastSavedContentRef = useRef(content)

  // Re-sync when upstream artifact content changes (e.g. live AI co-edit or version switch),
  // without wiping local Undo/Redo history when echoing our own save.
  useEffect(() => {
    if (content === lastSavedContentRef.current) return
    lastSavedContentRef.current = content
    const parsed = parseSlideDeck(content)
    setHistory(createDeckHistory(parsed))
    setDirty(false)
    setSaveError('')
    setActiveField(null)
    setCurrentIndex((prev) => Math.min(prev, Math.max(0, parsed.slides.length - 1)))
  }, [content])

  const deck = history.present
  const slides = deck.slides
  const current = Math.min(currentIndex, Math.max(0, slides.length - 1))
  const activeSlide = slides[current]!

  // Jump to slide when requested from Comments panel (`slide:N`)
  useEffect(() => {
    if (jumpToSlideIndex === null || jumpToSlideIndex === undefined) return
    if (jumpToSlideIndex < 0 || jumpToSlideIndex >= slides.length) return
    setCurrentIndex(jumpToSlideIndex)
  }, [jumpToSlideIndex, jumpToSlideNonce, slides.length])

  // Broadcast active slide cursor to live collaborators
  useEffect(() => {
    if (slides.length === 0) return
    onCursorChangeRef.current?.({ kind: 'slides', slideIndex: current })
  }, [current, slides.length])

  // Present mode keyboard shortcuts (`ArrowRight`/`Space`, `ArrowLeft`, `n`, `Esc`)
  useEffect(() => {
    if (!presentOpen) return
    const handlePresentKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setPresentOpen(false)
      } else if (event.key === 'ArrowRight' || event.key === ' ' || event.key === 'PageDown') {
        event.preventDefault()
        setCurrentIndex((i) => Math.min(i + 1, slides.length - 1))
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault()
        setCurrentIndex((i) => Math.max(i - 1, 0))
      } else if (event.key === 'n' || event.key === 'N') {
        setPresentNotesOpen((prev) => !prev)
      }
    }
    window.addEventListener('keydown', handlePresentKey)
    return () => window.removeEventListener('keydown', handlePresentKey)
  }, [presentOpen, slides.length])

  const commitDeck = useCallback((nextDeck: SlideDeckModel) => {
    setHistory((prev) => pushDeckHistory(prev, nextDeck))
    setDirty(true)
    setSaveError('')
  }, [])

  const handleUndo = useCallback(() => {
    setHistory((prev) => undoDeckHistory(prev))
    setDirty(true)
  }, [])

  const handleRedo = useCallback(() => {
    setHistory((prev) => redoDeckHistory(prev))
    setDirty(true)
  }, [])

  const handleSlidePatch = useCallback(
    (patch: Partial<Omit<SlideItem, 'id'>>) => {
      commitDeck(updateSlide(deck, current, patch))
    },
    [commitDeck, deck, current],
  )

  const handleApplyInlineFormat = useCallback(
    (format: SlideInlineFormat) => {
      if (!editable) return
      const field: EditableField = activeField ?? 'body'
      const getFieldEl = () =>
        field === 'title'
          ? titleInputRef.current
          : field === 'subtitle'
            ? subtitleInputRef.current
            : field === 'rightBody'
              ? rightBodyTextareaRef.current
              : bodyTextareaRef.current

      const refEl = getFieldEl()
      const currentText = activeSlide[field]
      const selStart = refEl?.selectionStart ?? 0
      const selEnd = refEl?.selectionEnd ?? currentText.length
      const formatted = applyInlineFormat(currentText, selStart, selEnd, format)
      handleSlidePatch({ [field]: formatted.text })
      if (!activeField) setActiveField(field)
      requestAnimationFrame(() => {
        const mountedEl = getFieldEl()
        if (mountedEl) {
          mountedEl.focus()
          mountedEl.setSelectionRange(formatted.nextStart, formatted.nextEnd)
        }
      })
    },
    [editable, activeField, activeSlide, handleSlidePatch],
  )

  const handleSaveDeck = useCallback(async () => {
    if (!onSave || !editable || saving) return
    setSaving(true)
    setSaveError('')
    try {
      const serialized = serializeSlideDeck(deck)
      await onSave(serialized)
      lastSavedContentRef.current = serialized
      setDirty(false)
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save slide deck.')
    } finally {
      setSaving(false)
    }
  }, [onSave, editable, saving, deck])

  const activePeers = useMemo(
    () =>
      remotePeers.filter(
        (peer) => Boolean(peer.isAi) || peer.cursor?.kind === 'slides' || peer.status === 'editing',
      ),
    [remotePeers],
  )

  const peersBySlide = useMemo(() => {
    const map = new Map<number, LiveArtifactCollabPeer[]>()
    for (const peer of activePeers) {
      const idx = peer.cursor?.kind === 'slides' ? peer.cursor.slideIndex : -1
      if (idx >= 0) {
        const list = map.get(idx) ?? []
        list.push(peer)
        map.set(idx, list)
      }
    }
    return map
  }, [activePeers])

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (presentOpen) return
    const mod = event.metaKey || event.ctrlKey
    if (mod && editable && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      if (event.shiftKey) handleRedo()
      else handleUndo()
      return
    }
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
    if (event.key === 'ArrowRight') setCurrentIndex((i) => Math.min(i + 1, slides.length - 1))
    if (event.key === 'ArrowLeft') setCurrentIndex((i) => Math.max(i - 1, 0))
  }

  if (!content.trim() && slides.length === 0) {
    return <EmptyState title="No slides" description="This deck has no slides." />
  }

  const effectiveFont: SlideFontFamily = activeSlide.fontFamily ?? deck.meta.fontFamily
  const progressPercent = slides.length > 0 ? Math.round(((current + 1) / slides.length) * 100) : 100

  return (
    <div
      className="slides-studio"
      ref={rootRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      aria-label={title ? `Slides editor: ${title}` : 'Slides editor'}
    >
      {/* Top Formatting & Layout Ribbon */}
      <div className="slides-ribbon" role="toolbar" aria-label="Slide formatting and layout controls">
        <div className="slides-ribbon-group">
          <Tooltip content={filmstripOpen ? 'Hide slide filmstrip' : 'Show slide filmstrip'}>
            <Button
              variant={filmstripOpen ? 'tonal' : 'ghost'}
              size="sm"
              aria-pressed={filmstripOpen}
              onClick={() => setFilmstripOpen((prev) => !prev)}
            >
              <Icon name="panel-left" size={14} />
              Slides
            </Button>
          </Tooltip>
          {editable ? (
            <>
              <Tooltip content="Undo (Ctrl/Cmd+Z)" disabled={history.past.length === 0}>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label="Undo slide edit"
                  disabled={history.past.length === 0}
                  onClick={handleUndo}
                >
                  <Icon name="rewind" size={14} />
                </Button>
              </Tooltip>
              <Tooltip content="Redo (Ctrl/Cmd+Shift+Z)" disabled={history.future.length === 0}>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label="Redo slide edit"
                  disabled={history.future.length === 0}
                  onClick={handleRedo}
                >
                  <Icon name="arrow-right" size={14} />
                </Button>
              </Tooltip>
            </>
          ) : null}
        </div>

        {editable ? (
          <>
            <span className="slides-ribbon-sep" aria-hidden="true" />
            <div className="slides-ribbon-group">
              <Popover
                align="start"
                ariaLabel="Choose deck theme"
                trigger={
                  <Button variant="ghost" size="sm">
                    <span
                      className={`slides-swatch slides-swatch-${deck.meta.theme}`}
                      aria-hidden="true"
                    />
                    Theme
                    <Icon name="chevron-down" size={12} />
                  </Button>
                }
              >
                <div className="slides-popover-grid">
                  {SLIDE_DECK_THEMES.map((theme) => (
                    <button
                      key={theme.id}
                      type="button"
                      className={`slides-popover-option${deck.meta.theme === theme.id ? ' active' : ''}`}
                      onClick={() => commitDeck(updateDeckMeta(deck, { theme: theme.id }))}
                    >
                      <span
                        className={`slides-swatch slides-swatch-${theme.id}`}
                        aria-hidden="true"
                      />
                      <span>{theme.label}</span>
                    </button>
                  ))}
                </div>
              </Popover>

              <Popover
                align="start"
                ariaLabel="Choose slide layout"
                trigger={
                  <Button variant="ghost" size="sm">
                    <Icon name="grid" size={13} />
                    {SLIDE_LAYOUTS.find((l) => l.id === activeSlide.layout)?.short ?? 'Layout'}
                    <Icon name="chevron-down" size={12} />
                  </Button>
                }
              >
                <div className="slides-popover-grid">
                  {SLIDE_LAYOUTS.map((layout) => (
                    <button
                      key={layout.id}
                      type="button"
                      className={`slides-popover-option${activeSlide.layout === layout.id ? ' active' : ''}`}
                      onClick={() => {
                        handleSlidePatch(applySlideLayoutChange(activeSlide, layout.id))
                      }}
                    >
                      <span>{layout.label}</span>
                    </button>
                  ))}
                </div>
              </Popover>

              <Select
                aria-label="Slide font family"
                className="slides-ribbon-select"
                value={effectiveFont}
                onChange={(e) =>
                  handleSlidePatch({ fontFamily: e.target.value as SlideFontFamily })
                }
              >
                {SLIDE_FONT_FAMILIES.map((font) => (
                  <option key={font.id} value={font.id}>
                    {font.label}
                  </option>
                ))}
              </Select>

              <div className="studio-segmented" role="group" aria-label="Slide font scale">
                {SLIDE_FONT_SCALES.map((scale) => (
                  <button
                    key={scale.id}
                    type="button"
                    className={`studio-segmented-btn${activeSlide.fontScale === scale.id ? ' active' : ''}`}
                    aria-pressed={activeSlide.fontScale === scale.id}
                    onClick={() => handleSlidePatch({ fontScale: scale.id })}
                  >
                    {scale.label}
                  </button>
                ))}
              </div>
            </div>

            <span className="slides-ribbon-sep" aria-hidden="true" />
            <div className="slides-ribbon-group">
              <Button
                variant="ghost"
                size="sm"
                className="slides-format-btn"
                aria-label="Bold"
                onClick={() => handleApplyInlineFormat('bold')}
              >
                B
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="slides-format-btn slides-format-italic"
                aria-label="Italic"
                onClick={() => handleApplyInlineFormat('italic')}
              >
                I
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="slides-format-btn slides-format-underline"
                aria-label="Underline"
                onClick={() => handleApplyInlineFormat('underline')}
              >
                U
              </Button>

              <Popover
                align="start"
                ariaLabel="Choose slide text color"
                trigger={
                  <Button variant="ghost" size="sm">
                    <span
                      className={`slides-swatch slides-swatch-${activeSlide.textColor}`}
                      aria-hidden="true"
                    />
                    Color
                  </Button>
                }
              >
                <div className="slides-popover-grid">
                  {SLIDE_TEXT_COLORS.map((color) => (
                    <button
                      key={color.id}
                      type="button"
                      className={`slides-popover-option${activeSlide.textColor === color.id ? ' active' : ''}`}
                      onClick={() => handleSlidePatch({ textColor: color.id })}
                    >
                      <span
                        className={`slides-swatch slides-swatch-${color.id}`}
                        aria-hidden="true"
                      />
                      <span>{color.label}</span>
                    </button>
                  ))}
                </div>
              </Popover>

              <Popover
                align="start"
                ariaLabel="Choose slide background tone"
                trigger={
                  <Button variant="ghost" size="sm">
                    <span
                      className={`slides-swatch slides-swatch-tone-${activeSlide.tone}`}
                      aria-hidden="true"
                    />
                    Tone
                  </Button>
                }
              >
                <div className="slides-popover-grid">
                  {SLIDE_TONES.map((tone) => (
                    <button
                      key={tone.id}
                      type="button"
                      className={`slides-popover-option${activeSlide.tone === tone.id ? ' active' : ''}`}
                      onClick={() => handleSlidePatch({ tone: tone.id })}
                    >
                      <span
                        className={`slides-swatch slides-swatch-tone-${tone.id}`}
                        aria-hidden="true"
                      />
                      <span>{tone.label}</span>
                    </button>
                  ))}
                </div>
              </Popover>

              <div className="studio-segmented" role="group" aria-label="Slide text alignment">
                {(['left', 'center', 'right'] as SlideAlign[]).map((alignOpt) => (
                  <button
                    key={alignOpt}
                    type="button"
                    className={`studio-segmented-btn${activeSlide.align === alignOpt ? ' active' : ''}`}
                    aria-pressed={activeSlide.align === alignOpt}
                    onClick={() => handleSlidePatch({ align: alignOpt })}
                  >
                    {alignOpt === 'left' ? 'L' : alignOpt === 'center' ? 'C' : 'R'}
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : null}

        <span className="spacer" />

        <div className="slides-ribbon-group">
          {editable ? (
            <Button
              variant={editAllFields ? 'tonal' : 'ghost'}
              size="sm"
              aria-pressed={editAllFields}
              onClick={() => {
                setEditAllFields((prev) => !prev)
                setActiveField(null)
              }}
            >
              <Icon name="edit" size={13} />
              {editAllFields ? 'Done' : 'Edit'}
            </Button>
          ) : null}
          {editable && dirty && onSave ? (
            <Button
              variant="primary"
              size="sm"
              disabled={saving}
              onClick={() => void handleSaveDeck()}
            >
              <Icon name="check" size={14} />
              {saving ? 'Saving…' : 'Save version'}
            </Button>
          ) : null}
          <Button variant="secondary" size="sm" onClick={() => setPresentOpen(true)}>
            <Icon name="play" size={13} />
            Present
          </Button>
        </div>
      </div>

      {saveError ? <Banner tone="danger">{saveError}</Banner> : null}

      {/* Live Collaborator & AI Presence Strip */}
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
            if (
              peerSlide !== undefined &&
              peerSlide >= 0 &&
              peerSlide < slides.length &&
              peerSlide !== current
            ) {
              return (
                <button
                  key={peer.clientId}
                  type="button"
                  className="slides-peer-jump"
                  onClick={() => setCurrentIndex(peerSlide)}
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

      {/* Main Split: Filmstrip + 16:9 Editable Stage */}
      <div
        className={
          filmstripOpen
            ? 'slides-studio-body'
            : 'slides-studio-body slides-studio-body-no-strip'
        }
      >
        {filmstripOpen ? (
          <div className="slides-filmstrip" role="list" aria-label="Slide filmstrip">
            <div className="slides-filmstrip-head">
              <span className="muted small">
                {slides.length} {slides.length === 1 ? 'slide' : 'slides'}
              </span>
              {editable ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    const nextDeck = addSlide(deck, current, 'content')
                    commitDeck(nextDeck)
                    setCurrentIndex(current + 1)
                  }}
                >
                  <Icon name="plus" size={12} />
                  Slide
                </Button>
              ) : null}
            </div>

            {slides.map((slide, idx) => {
              const isSelected = idx === current
              const slidePeers = peersBySlide.get(idx) ?? []
              const miniCls = [
                'slides-thumb-mini',
                `slides-theme-${deck.meta.theme}`,
                `slides-tone-${slide.tone}`,
              ].join(' ')
              const snippetSource = (slide.subtitle || slide.body || slide.rightBody)
                .split('\n')
                .find((l) => l.trim().length > 0)
              return (
                <div
                  key={slide.id}
                  role="listitem"
                  className={`slides-thumb-card${isSelected ? ' active' : ''}`}
                >
                  <button
                    type="button"
                    className="slides-thumb-btn"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => {
                      setCurrentIndex(idx)
                      setActiveField(null)
                    }}
                  >
                    <div className={miniCls}>
                      <span className="slides-thumb-title">
                        {slide.title.trim() || `Slide ${idx + 1}`}
                      </span>
                      {snippetSource ? (
                        <span className="slides-thumb-snippet">{snippetSource.trim()}</span>
                      ) : null}
                    </div>
                  </button>

                  {slidePeers.length > 0 ? (
                    <div className="slides-thumb-peers">
                      {slidePeers.map((p) => (
                        <span key={p.clientId} className="slides-thumb-peer-pill">
                          {p.isAi ? 'AI' : p.initials}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <div className="slides-thumb-foot">
                    <span>{idx + 1}</span>
                    {editable ? (
                      <div className="slides-thumb-actions">
                        <button
                          type="button"
                          className="slides-thumb-icon-btn"
                          title="Move slide up"
                          aria-label={`Move slide ${idx + 1} up`}
                          disabled={idx === 0}
                          onClick={() => {
                            commitDeck(moveSlide(deck, idx, idx - 1))
                            setCurrentIndex((prev) => nextSlideIndexAfterMove(prev, idx, idx - 1))
                          }}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="slides-thumb-icon-btn"
                          title="Move slide down"
                          aria-label={`Move slide ${idx + 1} down`}
                          disabled={idx === slides.length - 1}
                          onClick={() => {
                            commitDeck(moveSlide(deck, idx, idx + 1))
                            setCurrentIndex((prev) => nextSlideIndexAfterMove(prev, idx, idx + 1))
                          }}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="slides-thumb-icon-btn"
                          title="Duplicate slide"
                          aria-label={`Duplicate slide ${idx + 1}`}
                          onClick={() => {
                            commitDeck(duplicateSlide(deck, idx))
                            setCurrentIndex(idx + 1)
                          }}
                        >
                          <Icon name="copy" size={12} />
                        </button>
                        <button
                          type="button"
                          className="slides-thumb-icon-btn"
                          title="Delete slide"
                          aria-label={`Delete slide ${idx + 1}`}
                          disabled={slides.length <= 1}
                          onClick={() => {
                            const nextDeck = deleteSlide(deck, idx)
                            commitDeck(nextDeck)
                            setCurrentIndex((prev) =>
                              nextSlideIndexAfterDelete(prev, idx, nextDeck.slides.length),
                            )
                          }}
                        >
                          <Icon name="trash" size={12} />
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        ) : null}

        <div className="slides-canvas-col">
          <div
            onClick={(event) => {
              const target = event.target as HTMLElement | null
              if (
                target?.closest(
                  'input, textarea, select, button, a, [contenteditable="true"], .slides-editable-region',
                )
              ) {
                return
              }
              rootRef.current?.focus()
            }}
          >
            <SlideCanvasContent
              deck={deck}
              slide={activeSlide}
              slideIndex={current}
              totalSlides={slides.length}
              editing={editAllFields}
              editable={editable}
              activeField={activeField}
              onSelectField={(field) => setActiveField(field)}
              onChangeSlide={handleSlidePatch}
              fieldRefs={{
                title: titleInputRef,
                subtitle: subtitleInputRef,
                body: bodyTextareaRef,
                rightBody: rightBodyTextareaRef,
              }}
            />
          </div>

          {/* Bottom Navigation Bar */}
          <div className="slides-nav">
            <Button
              variant="ghost"
              size="sm"
              disabled={current === 0}
              onClick={() => {
                setCurrentIndex(current - 1)
                setActiveField(null)
              }}
            >
              ← Prev
            </Button>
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
                      slideMarkdown: buildSlidePreviewMarkdown(activeSlide),
                      title,
                    }),
                  )
                }
              >
                <Icon name="message" size={13} />
                Comment / @ai
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              disabled={current >= slides.length - 1}
              onClick={() => {
                setCurrentIndex(current + 1)
                setActiveField(null)
              }}
            >
              Next →
            </Button>
          </div>

          {/* Collapsible Speaker Notes Drawer */}
          <div className="slides-notes-drawer">
            <div className="slides-notes-head">
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={notesOpen}
                onClick={() => setNotesOpen((prev) => !prev)}
              >
                <Icon name={notesOpen ? 'chevron-down' : 'chevron-right'} size={13} />
                Speaker notes
                {activeSlide.notes.trim() ? <Tag tone="accent">Has notes</Tag> : null}
              </Button>
              {!notesOpen && activeSlide.notes.trim() ? (
                <span className="muted small">
                  {activeSlide.notes.slice(0, 80)}
                  {activeSlide.notes.length > 80 ? '…' : ''}
                </span>
              ) : null}
            </div>
            {notesOpen ? (
              <div className="slides-notes-body">
                {editable ? (
                  <Textarea
                    rows={3}
                    aria-label="Speaker notes for active slide"
                    placeholder="Add presenter talking points (exported cleanly to PowerPoint speaker notes)…"
                    value={activeSlide.notes}
                    onChange={(e) => handleSlidePatch({ notes: e.target.value })}
                  />
                ) : (
                  <p className="muted small">
                    {activeSlide.notes.trim() || 'No speaker notes for this slide.'}
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* Full-Screen Present Mode Overlay */}
      {presentOpen ? (
        <div
          className="slides-present-overlay"
          role="region"
          aria-label={`Presenting ${title || 'Slide deck'}`}
        >
          <div className="slides-present-progress" aria-hidden="true">
            <div
              className="slides-present-progress-fill"
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          <div className="slides-present-main">
            <div className="slides-present-stage">
              <SlideCanvasContent
                deck={deck}
                slide={activeSlide}
                slideIndex={current}
                totalSlides={slides.length}
                editing={false}
                editable={false}
                activeField={null}
                onSelectField={() => {}}
                onChangeSlide={() => {}}
                presentMode
              />
            </div>

            {presentNotesOpen ? (
              <aside className="slides-present-notes" aria-label="Presenter speaker notes">
                <strong>Speaker notes (Slide {current + 1})</strong>
                <p className="small">
                  {activeSlide.notes.trim() || 'No speaker notes for this slide.'}
                </p>
              </aside>
            ) : null}
          </div>

          <div className="slides-present-hud">
            <ButtonGroup>
              <Button
                variant="secondary"
                size="sm"
                disabled={current === 0}
                onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
              >
                ← Prev
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={current >= slides.length - 1}
                onClick={() => setCurrentIndex((i) => Math.min(slides.length - 1, i + 1))}
              >
                Next →
              </Button>
            </ButtonGroup>

            <span className="muted small">
              Slide {current + 1} of {slides.length} · ← / → / Space to advance · Esc to exit
            </span>

            <ButtonGroup>
              <Button
                variant={presentNotesOpen ? 'tonal' : 'ghost'}
                size="sm"
                aria-pressed={presentNotesOpen}
                onClick={() => setPresentNotesOpen((prev) => !prev)}
              >
                <Icon name="file-text" size={14} />
                Notes (N)
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setPresentOpen(false)}>
                <Icon name="x" size={14} />
                Exit
              </Button>
            </ButtonGroup>
          </div>
        </div>
      ) : null}
    </div>
  )
}
