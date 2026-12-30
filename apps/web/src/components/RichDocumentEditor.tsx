/**
 * Rich Document Editor (Phase 1 of MoreHelm's Rich Office Editor Suite).
 *
 * Renders and edits Markdown-backed documents in a Google-Docs-style page or
 * full-width canvas with an offline formatting ribbon (Undo/Redo, Block Style,
 * Font Family, Font Size, Bold/Italic/Underline/Strike/Code/Link/Clear,
 * WCAG-AA Text Color & Highlight popovers, Alignment, Bullet/Numbered/Checklist,
 * Editable Tables, Divider, Page/Full toggle, and Word/Character count).
 *
 * Pure React rendering — zero raw HTML injection, zero hardcoded hex
 * colors in JSX, zero external fonts/CDNs, and full Live Team + AI co-editing
 * and click/selection `@ai` comment compatibility.
 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import {
  DOC_FONT_FAMILIES,
  DOC_FONT_SIZES,
  DOC_HIGHLIGHT_COLORS,
  DOC_TEXT_COLORS,
  clearInlineFormatting,
  computeOrderedListItemNumbers,
  convertBlockKind,
  countDocumentWordsAndChars,
  insertSafeLink,
  parseRichDocument,
  parseRichInlineRuns,
  recomputeDocBlockLines,
  serializeRichDocument,
  toggleInlineWrap,
  type DocAlign,
  type DocBlockStyle,
  type DocFontFamily,
  type DocHighlightColor,
  type DocStyleSettings,
  type DocTableColumnAlign,
  type DocTextColor,
  type InlineWrapCommand,
  type RichDocBlock,
  type RichDocBlockKind,
  type RichDocumentModel,
} from '../rich-doc-model.js'
import {
  formatAiPeerActivity,
  formatPeerCursorBadge,
  type LiveArtifactCollabPeer,
  type LiveArtifactPresenceCursor,
} from '../artifact-collab-client.js'
import '../styles/office-doc.css'
import {
  Banner,
  Button,
  ButtonGroup,
  EmptyState,
  Icon,
  Input,
  Popover,
  StatusDot,
  Tag,
  Tooltip,
} from '../ui/index.js'

export interface RichDocumentSelectionAnchor {
  anchorKind: 'document_lines'
  anchorRef: string
  anchorQuote: string
  startLine: number
  endLine: number
}

export interface RichDocumentEditorProps {
  content: string
  editable?: boolean
  compact?: boolean
  onSave?: (nextMarkdown: string) => Promise<void>
  onLivePatch?: (nextMarkdown: string) => void
  onRequestComment?: (anchor: RichDocumentSelectionAnchor) => void
  onCursorChange?: (cursor: LiveArtifactPresenceCursor | null) => void
  remotePeers?: LiveArtifactCollabPeer[]
}

const MAX_UNDO_HISTORY = 40

const BLOCK_STYLE_OPTIONS: readonly { value: RichDocBlockKind; label: string }[] = [
  { value: 'paragraph', label: 'Normal text' },
  { value: 'title', label: 'Title' },
  { value: 'heading1', label: 'Heading 1' },
  { value: 'heading2', label: 'Heading 2' },
  { value: 'heading3', label: 'Heading 3' },
  { value: 'heading4', label: 'Heading 4' },
  { value: 'heading5', label: 'Heading 5' },
  { value: 'heading6', label: 'Heading 6' },
  { value: 'quote', label: 'Quote' },
  { value: 'code', label: 'Code block' },
]

function isHeadingBlockKind(kind: RichDocBlockKind): boolean {
  return (
    kind === 'title' ||
    kind === 'heading1' ||
    kind === 'heading2' ||
    kind === 'heading3' ||
    kind === 'heading4' ||
    kind === 'heading5' ||
    kind === 'heading6'
  )
}

function isInlineTextBlockKind(kind: RichDocBlockKind): boolean {
  return isHeadingBlockKind(kind) || kind === 'paragraph' || kind === 'quote'
}

function tableColumnAlignClass(align: DocTableColumnAlign | undefined): string | undefined {
  if (align === 'left') return 'office-doc-col-left'
  if (align === 'center') return 'office-doc-col-center'
  if (align === 'right') return 'office-doc-col-right'
  return undefined
}

function listIndentClass(indent: number | undefined): string | undefined {
  if (!indent || indent <= 0) return undefined
  const level = Math.max(1, Math.min(6, Math.round(indent / 2)))
  return `office-doc-list-indent-${level}`
}

function bulletGlyphForIndent(indent: number | undefined): string {
  const level = indent && indent > 0 ? Math.round(indent / 2) : 0
  if (level === 0) return '•'
  if (level === 1) return '◦'
  return '▪'
}

function nearestFontSizeClass(px: number): string {
  let closest = DOC_FONT_SIZES[0]!
  let bestDiff = Math.abs(px - closest)
  for (const candidate of DOC_FONT_SIZES) {
    const diff = Math.abs(px - candidate)
    if (diff < bestDiff) {
      bestDiff = diff
      closest = candidate
    }
  }
  return `office-doc-fs-${closest}`
}

function stepFontSize(current: number, delta: -1 | 1): number {
  let idx = 0
  let bestDiff = Infinity
  for (let i = 0; i < DOC_FONT_SIZES.length; i += 1) {
    const diff = Math.abs(DOC_FONT_SIZES[i]! - current)
    if (diff < bestDiff) {
      bestDiff = diff
      idx = i
    }
  }
  const nextIdx = Math.max(0, Math.min(DOC_FONT_SIZES.length - 1, idx + delta))
  return DOC_FONT_SIZES[nextIdx]!
}

function blockPlainText(block: RichDocBlock): string {
  switch (block.kind) {
    case 'title':
    case 'heading1':
    case 'heading2':
    case 'heading3':
    case 'heading4':
    case 'heading5':
    case 'heading6':
    case 'paragraph':
    case 'quote':
      return parseRichInlineRuns(block.text)
        .map((r) => r.text)
        .join('')
    case 'code':
      return block.text
    case 'bullet_list':
    case 'ordered_list':
      return block.items.join(' ')
    case 'checklist':
      return block.items.map((i) => i.text).join(' ')
    case 'table':
      return [...block.header, ...block.rows.flat()].join(' ')
    case 'divider':
      return '---'
  }
}

function renderInlineRuns(text: string) {
  const runs = parseRichInlineRuns(text)
  return runs.map((run, idx) => {
    const classes: string[] = []
    if (run.color) classes.push(`office-doc-color-${run.color}`)
    if (run.highlight) classes.push(`office-doc-hl-${run.highlight}`)
    let node: React.ReactNode = run.text
    if (run.code) {
      node = <code className="office-doc-inline-code">{node}</code>
    }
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
          className="office-doc-link"
          onClick={(e) => e.stopPropagation()}
        >
          {node}
        </a>
      )
    }
    if (run.highlight) {
      return (
        <mark key={idx} className={classes.join(' ')}>
          {node}
        </mark>
      )
    }
    if (classes.length > 0) {
      return (
        <span key={idx} className={classes.join(' ')}>
          {node}
        </span>
      )
    }
    return <Fragment key={idx}>{node}</Fragment>
  })
}

function AlignGlyph({ align }: { align: DocAlign }) {
  const lines =
    align === 'center'
      ? [
          [4, 20, 6],
          [7, 17, 11],
          [5, 19, 16],
        ]
      : align === 'right'
        ? [
            [4, 20, 6],
            [9, 20, 11],
            [6, 20, 16],
          ]
        : align === 'justify'
          ? [
              [4, 20, 6],
              [4, 20, 11],
              [4, 20, 16],
            ]
          : [
              [4, 20, 6],
              [4, 15, 11],
              [4, 18, 16],
            ]
  return (
    <svg viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true">
      {lines.map(([x1, x2, y]) => (
        <line key={y} x1={x1} y1={y} x2={x2} y2={y} />
      ))}
    </svg>
  )
}

export function RichDocumentEditor({
  content,
  editable = false,
  compact = false,
  onSave,
  onLivePatch,
  onRequestComment,
  onCursorChange,
  remotePeers = [],
}: RichDocumentEditorProps) {
  const [doc, setDoc] = useState<RichDocumentModel>(() =>
    recomputeDocBlockLines(parseRichDocument(content)),
  )
  const [persistedMarkdown, setPersistedMarkdown] = useState(() =>
    serializeRichDocument(recomputeDocBlockLines(parseRichDocument(content))),
  )
  const [undoStack, setUndoStack] = useState<RichDocumentModel[]>([])
  const [redoStack, setRedoStack] = useState<RichDocumentModel[]>([])
  const [activeBlockId, setActiveBlockId] = useState<string | null>(null)
  const [editingBlockId, setEditingBlockId] = useState<string | null>(null)
  const [selectionAnchor, setSelectionAnchor] = useState<RichDocumentSelectionAnchor | null>(null)
  const [readPageMode, setReadPageMode] = useState<'page' | 'full' | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [colorPopoverOpen, setColorPopoverOpen] = useState(false)
  const [highlightPopoverOpen, setHighlightPopoverOpen] = useState(false)
  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false)
  const [linkLabel, setLinkLabel] = useState('')
  const [linkUrl, setLinkUrl] = useState('https://')
  const [linkError, setLinkError] = useState('')

  const lastExternalRef = useRef(content)
  const lastEmittedRef = useRef(persistedMarkdown)
  const stageRef = useRef<HTMLDivElement>(null)
  const activeTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const selectionRangeRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 })

  // Sync incoming external / live collab / version updates when not echoing our own local edit.
  useEffect(() => {
    if (content !== lastExternalRef.current) {
      lastExternalRef.current = content
      if (content !== lastEmittedRef.current) {
        const reparsed = recomputeDocBlockLines(parseRichDocument(content))
        const canonical = serializeRichDocument(reparsed)
        setDoc(reparsed)
        setPersistedMarkdown(canonical)
        lastEmittedRef.current = canonical
        setSelectionAnchor(null)
        setEditingBlockId((cur) => (cur && reparsed.blocks.some((b) => b.id === cur) ? cur : null))
      }
    }
  }, [content])

  const markdown = useMemo(() => serializeRichDocument(doc), [doc])
  const counts = useMemo(() => countDocumentWordsAndChars(doc), [doc])
  const isDirty = editable && markdown !== persistedMarkdown

  const activeBlock = useMemo(
    () => doc.blocks.find((b) => b.id === activeBlockId) ?? doc.blocks[0] ?? null,
    [doc.blocks, activeBlockId],
  )

  const activePeers = useMemo(
    () =>
      remotePeers.filter(
        (peer) => Boolean(peer.isAi) || peer.cursor?.kind === 'document' || peer.status === 'editing',
      ),
    [remotePeers],
  )

  const effectivePageMode = editable
    ? doc.style.pageMode
    : (readPageMode ?? (compact ? 'full' : doc.style.pageMode))

  function commitModel(nextModel: RichDocumentModel, recordUndo = true) {
    const normalized = recomputeDocBlockLines(nextModel)
    const nextMd = serializeRichDocument(normalized)
    if (recordUndo) {
      setUndoStack((prev) => [...prev.slice(-(MAX_UNDO_HISTORY - 1)), doc])
      setRedoStack([])
    }
    setDoc(normalized)
    setSaveError('')
    if (nextMd !== lastEmittedRef.current) {
      lastEmittedRef.current = nextMd
      onLivePatch?.(nextMd)
    }
  }

  function updateDocStyle(patch: Partial<DocStyleSettings>) {
    commitModel({
      ...doc,
      style: { ...doc.style, ...patch },
    })
  }

  function updateBlockById(blockId: string, updater: (block: RichDocBlock) => RichDocBlock, recordUndo = true) {
    const nextBlocks = doc.blocks.map((b) => (b.id === blockId ? updater(b) : b))
    commitModel({ ...doc, blocks: nextBlocks }, recordUndo)
  }

  function updateBlockStyle(patch: Partial<DocBlockStyle>) {
    if (!activeBlock) return
    updateBlockById(activeBlock.id, (block) => {
      const nextStyle: DocBlockStyle = { ...(block.style ?? {}), ...patch }
      if (nextStyle.color === 'default') delete nextStyle.color
      if (nextStyle.highlight === 'none') delete nextStyle.highlight
      return {
        ...block,
        style: Object.keys(nextStyle).length > 0 ? nextStyle : undefined,
      }
    })
  }

  function handleUndo() {
    if (undoStack.length === 0) return
    const prevModel = undoStack[undoStack.length - 1]!
    const prevMd = serializeRichDocument(prevModel)
    setUndoStack((stack) => stack.slice(0, -1))
    setRedoStack((stack) => [...stack.slice(-(MAX_UNDO_HISTORY - 1)), doc])
    setDoc(prevModel)
    lastEmittedRef.current = prevMd
    onLivePatch?.(prevMd)
  }

  function handleRedo() {
    if (redoStack.length === 0) return
    const nextModel = redoStack[redoStack.length - 1]!
    const nextMd = serializeRichDocument(nextModel)
    setRedoStack((stack) => stack.slice(0, -1))
    setUndoStack((stack) => [...stack.slice(-(MAX_UNDO_HISTORY - 1)), doc])
    setDoc(nextModel)
    lastEmittedRef.current = nextMd
    onLivePatch?.(nextMd)
  }

  async function handleSaveClick() {
    if (!onSave || saving) return
    setSaving(true)
    setSaveError('')
    try {
      await onSave(markdown)
      lastExternalRef.current = markdown
      lastEmittedRef.current = markdown
      setPersistedMarkdown(markdown)
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save document')
    } finally {
      setSaving(false)
    }
  }

  function applyInlineCommand(cmd: InlineWrapCommand) {
    if (!editable || !activeBlock) return
    if (!isInlineTextBlockKind(activeBlock.kind) || !('text' in activeBlock)) {
      // Fall back to block-level color/highlight when active block is list/table.
      if (cmd.kind === 'color') updateBlockStyle({ color: cmd.color })
      if (cmd.kind === 'highlight') updateBlockStyle({ highlight: cmd.highlight })
      return
    }

    const ta = editingBlockId === activeBlock.id ? activeTextareaRef.current : null
    const selStart = ta ? ta.selectionStart : selectionRangeRef.current.start
    const selEnd = ta ? ta.selectionEnd : selectionRangeRef.current.end
    const hasSelection = ta !== null && selEnd > selStart

    // Color or highlight with no text selection applies cleanly to the whole active block.
    if (!hasSelection && (cmd.kind === 'color' || cmd.kind === 'highlight')) {
      if (cmd.kind === 'color') updateBlockStyle({ color: cmd.color })
      if (cmd.kind === 'highlight') updateBlockStyle({ highlight: cmd.highlight })
      return
    }

    const res = toggleInlineWrap(
      activeBlock.text,
      hasSelection ? selStart : 0,
      hasSelection ? selEnd : activeBlock.text.length,
      cmd,
    )
    updateBlockById(activeBlock.id, (b) =>
      b.kind === activeBlock.kind && 'text' in b ? { ...b, text: res.text } : b,
    )
    setEditingBlockId(activeBlock.id)
    selectionRangeRef.current = { start: res.selectionStart, end: res.selectionEnd }
    requestAnimationFrame(() => {
      const el = activeTextareaRef.current
      if (el) {
        el.focus()
        el.setSelectionRange(res.selectionStart, res.selectionEnd)
      }
    })
  }

  function handleClearFormatting() {
    if (!editable || !activeBlock) return
    const ta = editingBlockId === activeBlock.id ? activeTextareaRef.current : null
    const s = ta ? ta.selectionStart : 0
    const e = ta ? ta.selectionEnd : 0
    updateBlockById(activeBlock.id, (block) => {
      const cleanedBase = { ...block, style: undefined }
      if (isInlineTextBlockKind(cleanedBase.kind) && 'text' in cleanedBase) {
        const res = clearInlineFormatting(cleanedBase.text, s, e)
        return { ...cleanedBase, text: res.text }
      }
      return cleanedBase
    })
  }

  function handleInsertLinkSubmit() {
    if (!editable || !activeBlock) return
    if (!('text' in activeBlock) || activeBlock.kind === 'code') {
      setLinkError('Select a text paragraph or heading to insert a link.')
      return
    }
    const ta = editingBlockId === activeBlock.id ? activeTextareaRef.current : null
    const s = ta ? ta.selectionStart : activeBlock.text.length
    const e = ta ? ta.selectionEnd : activeBlock.text.length
    try {
      const res = insertSafeLink(activeBlock.text, s, e, linkLabel, linkUrl)
      updateBlockById(activeBlock.id, (b) => ('text' in b ? { ...b, text: res.text } : b))
      setLinkPopoverOpen(false)
      setLinkError('')
      setLinkLabel('')
      setLinkUrl('https://')
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : 'Invalid link URL')
    }
  }

  function handleBlockKindChange(nextKind: RichDocBlockKind) {
    if (!editable || !activeBlock) return
    updateBlockById(activeBlock.id, (block) => convertBlockKind(block, nextKind))
  }

  function insertBlockAfter(afterId: string | null, newBlock: RichDocBlock) {
    const idx = afterId ? doc.blocks.findIndex((b) => b.id === afterId) : doc.blocks.length - 1
    const nextBlocks = [...doc.blocks]
    nextBlocks.splice(idx + 1, 0, newBlock)
    commitModel({ ...doc, blocks: nextBlocks })
    setActiveBlockId(newBlock.id)
    if (newBlock.kind !== 'divider') setEditingBlockId(newBlock.id)
  }

  function handleInsertBlock(kind: 'paragraph' | 'bullet_list' | 'ordered_list' | 'checklist' | 'table' | 'divider') {
    if (!editable) return
    const id = `doc-new-${Date.now()}`
    const base = { id, startLine: 1, endLine: 1 }
    if (kind === 'bullet_list' || kind === 'ordered_list') {
      if (activeBlock && activeBlock.kind !== kind && activeBlock.kind !== 'table' && activeBlock.kind !== 'divider') {
        handleBlockKindChange(kind)
        return
      }
      insertBlockAfter(activeBlock?.id ?? null, { ...base, kind, items: [''] })
      return
    }
    if (kind === 'checklist') {
      if (activeBlock && activeBlock.kind !== 'checklist' && activeBlock.kind !== 'table' && activeBlock.kind !== 'divider') {
        handleBlockKindChange('checklist')
        return
      }
      insertBlockAfter(activeBlock?.id ?? null, { ...base, kind: 'checklist', items: [{ text: '', checked: false }] })
      return
    }
    if (kind === 'table') {
      insertBlockAfter(activeBlock?.id ?? null, {
        ...base,
        kind: 'table',
        header: ['Column 1', 'Column 2', 'Column 3'],
        rows: [
          ['', '', ''],
          ['', '', ''],
        ],
      })
      return
    }
    if (kind === 'divider') {
      insertBlockAfter(activeBlock?.id ?? null, { ...base, kind: 'divider' })
      return
    }
    insertBlockAfter(activeBlock?.id ?? null, { ...base, kind: 'paragraph', text: '' })
  }

  function moveBlock(blockId: string, delta: -1 | 1) {
    const idx = doc.blocks.findIndex((b) => b.id === blockId)
    const target = idx + delta
    if (idx < 0 || target < 0 || target >= doc.blocks.length) return
    const nextBlocks = [...doc.blocks]
    const [moved] = nextBlocks.splice(idx, 1)
    nextBlocks.splice(target, 0, moved!)
    commitModel({ ...doc, blocks: nextBlocks })
  }

  function removeBlock(blockId: string) {
    if (doc.blocks.length <= 1) {
      commitModel({
        ...doc,
        blocks: [{ id: blockId, kind: 'paragraph', text: '', startLine: 1, endLine: 1 }],
      })
      return
    }
    const nextBlocks = doc.blocks.filter((b) => b.id !== blockId)
    commitModel({ ...doc, blocks: nextBlocks })
    setEditingBlockId(null)
    setActiveBlockId(nextBlocks[0]?.id ?? null)
  }

  function selectAnchorForBlock(block: RichDocBlock, customQuote?: string) {
    const quote = (customQuote ?? blockPlainText(block)).trim()
    if (!quote) return
    const anchorRef =
      block.startLine === block.endLine ? `L${block.startLine}` : `L${block.startLine}-L${block.endLine}`
    const next: RichDocumentSelectionAnchor = {
      anchorKind: 'document_lines',
      anchorRef,
      anchorQuote: quote.slice(0, 400),
      startLine: block.startLine,
      endLine: block.endLine,
    }
    setSelectionAnchor(next)
    onCursorChange?.({
      kind: 'document',
      startLine: block.startLine,
      endLine: block.endLine,
      quote: quote.slice(0, 120),
    })
  }

  function handleBlockKeyDown(block: RichDocBlock, event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    const mod = event.metaKey || event.ctrlKey
    if (mod && event.key.toLowerCase() === 'b') {
      event.preventDefault()
      applyInlineCommand({ kind: 'bold' })
      return
    }
    if (mod && event.key.toLowerCase() === 'i') {
      event.preventDefault()
      applyInlineCommand({ kind: 'italic' })
      return
    }
    if (mod && event.key.toLowerCase() === 'u') {
      event.preventDefault()
      applyInlineCommand({ kind: 'underline' })
      return
    }
    if (mod && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      if (event.shiftKey) handleRedo()
      else handleUndo()
      return
    }
    if (mod && event.key.toLowerCase() === 's') {
      event.preventDefault()
      void handleSaveClick()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      setEditingBlockId(null)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && isHeadingBlockKind(block.kind)) {
      event.preventDefault()
      handleInsertBlock('paragraph')
    }
  }

  function handleStageMouseUp() {
    if (!onRequestComment && !onCursorChange) return
    const sel = window.getSelection()
    const root = stageRef.current
    if (!sel || !root || sel.isCollapsed || sel.rangeCount === 0) return
    const anchorNode = sel.anchorNode
    const focusNode = sel.focusNode
    if (!anchorNode || !focusNode || !root.contains(anchorNode) || !root.contains(focusNode)) return
    const quote = sel.toString().trim()
    if (!quote) return
    const el =
      anchorNode.nodeType === Node.ELEMENT_NODE
        ? (anchorNode as HTMLElement)
        : anchorNode.parentElement
    const blockEl = el?.closest('[data-doc-block-id]') as HTMLElement | null
    const blockId = blockEl?.dataset.docBlockId
    const matched = doc.blocks.find((b) => b.id === blockId) ?? activeBlock
    if (matched) selectAnchorForBlock(matched, quote)
  }

  function handleBlockClick(block: RichDocBlock, event: ReactMouseEvent<HTMLDivElement>) {
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('a, button, input, textarea, select')) return
    setActiveBlockId(block.id)
    if (onRequestComment || onCursorChange) {
      selectAnchorForBlock(block)
    }
    if (editable && block.kind !== 'divider') {
      setEditingBlockId(block.id)
    }
  }

  if (!markdown.trim() && !editable) {
    return <EmptyState title="Empty document" description="This document is empty." />
  }

  const activeBlockSelectValue: RichDocBlockKind =
    activeBlock && BLOCK_STYLE_OPTIONS.some((opt) => opt.value === activeBlock.kind)
      ? activeBlock.kind
      : 'paragraph'
  const activeAlign: DocAlign = activeBlock?.style?.align ?? doc.style.defaultAlign
  const activeColor: DocTextColor = activeBlock?.style?.color ?? 'default'
  const activeHighlight: DocHighlightColor = activeBlock?.style?.highlight ?? 'none'
  const fontLabel = DOC_FONT_FAMILIES.find((f) => f.id === doc.style.fontFamily)?.label ?? 'Sans'

  return (
    <div className="document-shell office-doc-shell">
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

      {editable ? (
        <div className="office-doc-ribbon" role="toolbar" aria-label="Document formatting toolbar">
          <div className="office-doc-group">
            <Tooltip content="Undo (Ctrl/Cmd+Z)">
              <button
                type="button"
                className="office-doc-tool-btn"
                aria-label="Undo"
                disabled={undoStack.length === 0}
                onClick={handleUndo}
              >
                <Icon name="rewind" size={14} />
              </button>
            </Tooltip>
            <Tooltip content="Redo (Ctrl/Cmd+Shift+Z)">
              <button
                type="button"
                className="office-doc-tool-btn"
                aria-label="Redo"
                disabled={redoStack.length === 0}
                onClick={handleRedo}
              >
                <Icon name="arrow-right" size={14} />
              </button>
            </Tooltip>
          </div>

          <span className="office-doc-sep" aria-hidden="true" />

          <div className="office-doc-group">
            <select
              className="office-doc-select"
              aria-label="Block style"
              value={activeBlockSelectValue}
              onChange={(e) => handleBlockKindChange(e.target.value as RichDocBlockKind)}
            >
              {BLOCK_STYLE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <select
              className="office-doc-select"
              aria-label="Font family"
              value={doc.style.fontFamily}
              onChange={(e) => updateDocStyle({ fontFamily: e.target.value as DocFontFamily })}
            >
              {DOC_FONT_FAMILIES.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>

            <div className="office-doc-size-group">
              <button
                type="button"
                className="office-doc-tool-btn"
                aria-label="Decrease font size"
                onClick={() => updateDocStyle({ fontSizePx: stepFontSize(doc.style.fontSizePx, -1) })}
              >
                −
              </button>
              <select
                className="office-doc-select office-doc-select-size"
                aria-label="Font size"
                value={String(doc.style.fontSizePx)}
                onChange={(e) => updateDocStyle({ fontSizePx: Number(e.target.value) })}
              >
                {DOC_FONT_SIZES.map((sz) => (
                  <option key={sz} value={String(sz)}>
                    {sz}px
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="office-doc-tool-btn"
                aria-label="Increase font size"
                onClick={() => updateDocStyle({ fontSizePx: stepFontSize(doc.style.fontSizePx, 1) })}
              >
                +
              </button>
            </div>
          </div>

          <span className="office-doc-sep" aria-hidden="true" />

          <div className="office-doc-group">
            <Tooltip content="Bold (Ctrl/Cmd+B)">
              <button
                type="button"
                className="office-doc-tool-btn office-doc-btn-bold"
                aria-label="Bold"
                onClick={() => applyInlineCommand({ kind: 'bold' })}
              >
                B
              </button>
            </Tooltip>
            <Tooltip content="Italic (Ctrl/Cmd+I)">
              <button
                type="button"
                className="office-doc-tool-btn office-doc-btn-italic"
                aria-label="Italic"
                onClick={() => applyInlineCommand({ kind: 'italic' })}
              >
                I
              </button>
            </Tooltip>
            <Tooltip content="Underline (Ctrl/Cmd+U)">
              <button
                type="button"
                className="office-doc-tool-btn office-doc-btn-underline"
                aria-label="Underline"
                onClick={() => applyInlineCommand({ kind: 'underline' })}
              >
                U
              </button>
            </Tooltip>
            <Tooltip content="Strikethrough">
              <button
                type="button"
                className="office-doc-tool-btn office-doc-btn-strike"
                aria-label="Strikethrough"
                onClick={() => applyInlineCommand({ kind: 'strike' })}
              >
                S
              </button>
            </Tooltip>
            <Tooltip content="Inline code">
              <button
                type="button"
                className="office-doc-tool-btn office-doc-btn-code"
                aria-label="Inline code"
                onClick={() => applyInlineCommand({ kind: 'code' })}
              >
                {'</>'}
              </button>
            </Tooltip>

            <Popover
              open={linkPopoverOpen}
              onOpenChange={(open) => {
                setLinkPopoverOpen(open)
                if (open) setLinkError('')
              }}
              ariaLabel="Insert link"
              className="office-doc-popover"
              trigger={
                <button type="button" className="office-doc-tool-btn" aria-label="Insert link">
                  <Icon name="external-link" size={14} />
                </button>
              }
            >
              <p className="office-doc-popover-title">Insert link</p>
              <div className="office-doc-link-form">
                <Input
                  value={linkLabel}
                  onChange={(e) => setLinkLabel(e.target.value)}
                  placeholder="Link text (optional)"
                  aria-label="Link text"
                />
                <Input
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                  placeholder="https://example.com"
                  aria-label="Link URL"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleInsertLinkSubmit()
                    }
                  }}
                />
                {linkError ? <p className="office-doc-link-error">{linkError}</p> : null}
                <ButtonGroup align="end">
                  <Button variant="ghost" size="sm" onClick={() => setLinkPopoverOpen(false)}>
                    Cancel
                  </Button>
                  <Button variant="primary" size="sm" onClick={handleInsertLinkSubmit}>
                    Insert
                  </Button>
                </ButtonGroup>
              </div>
            </Popover>

            <Popover
              open={colorPopoverOpen}
              onOpenChange={setColorPopoverOpen}
              ariaLabel="Text color"
              className="office-doc-popover"
              trigger={
                <button
                  type="button"
                  className={`office-doc-tool-btn${activeColor !== 'default' ? ' active' : ''}`}
                  aria-label="Text color"
                >
                  <span className={`office-doc-color-${activeColor}`}>A</span>
                </button>
              }
            >
              <p className="office-doc-popover-title">Text color</p>
              <div className="office-doc-swatch-grid">
                {DOC_TEXT_COLORS.map((swatch) => (
                  <button
                    key={swatch.id}
                    type="button"
                    className={`office-doc-swatch-btn${activeColor === swatch.id ? ' active' : ''}`}
                    onClick={() => {
                      applyInlineCommand({ kind: 'color', color: swatch.id })
                      setColorPopoverOpen(false)
                    }}
                  >
                    <span className={`office-doc-swatch-chip office-doc-swatch-text-${swatch.id}`} />
                    <span>{swatch.label}</span>
                  </button>
                ))}
              </div>
            </Popover>

            <Popover
              open={highlightPopoverOpen}
              onOpenChange={setHighlightPopoverOpen}
              ariaLabel="Highlight color"
              className="office-doc-popover"
              trigger={
                <button
                  type="button"
                  className={`office-doc-tool-btn${activeHighlight !== 'none' ? ' active' : ''}`}
                  aria-label="Highlight color"
                >
                  HL
                </button>
              }
            >
              <p className="office-doc-popover-title">Highlight</p>
              <div className="office-doc-swatch-grid">
                {DOC_HIGHLIGHT_COLORS.map((swatch) => (
                  <button
                    key={swatch.id}
                    type="button"
                    className={`office-doc-swatch-btn${activeHighlight === swatch.id ? ' active' : ''}`}
                    onClick={() => {
                      applyInlineCommand({ kind: 'highlight', highlight: swatch.id })
                      setHighlightPopoverOpen(false)
                    }}
                  >
                    <span className={`office-doc-swatch-chip office-doc-swatch-hl-${swatch.id}`} />
                    <span>{swatch.label}</span>
                  </button>
                ))}
              </div>
            </Popover>

            <Tooltip content="Clear formatting">
              <button
                type="button"
                className="office-doc-tool-btn"
                aria-label="Clear formatting"
                onClick={handleClearFormatting}
              >
                Tx
              </button>
            </Tooltip>
          </div>

          <span className="office-doc-sep" aria-hidden="true" />

          <div className="office-doc-group" role="group" aria-label="Text alignment">
            {(['left', 'center', 'right', 'justify'] as const).map((align) => (
              <Tooltip key={align} content={`Align ${align}`}>
                <button
                  type="button"
                  className={`office-doc-tool-btn${activeAlign === align ? ' active' : ''}`}
                  aria-label={`Align ${align}`}
                  aria-pressed={activeAlign === align}
                  onClick={() => updateBlockStyle({ align })}
                >
                  <AlignGlyph align={align} />
                </button>
              </Tooltip>
            ))}
          </div>

          <span className="office-doc-sep" aria-hidden="true" />

          <div className="office-doc-group" role="group" aria-label="Lists and inserts">
            <Tooltip content="Bullet list">
              <button
                type="button"
                className={`office-doc-tool-btn${activeBlock?.kind === 'bullet_list' ? ' active' : ''}`}
                aria-label="Bullet list"
                onClick={() => handleInsertBlock('bullet_list')}
              >
                • List
              </button>
            </Tooltip>
            <Tooltip content="Numbered list">
              <button
                type="button"
                className={`office-doc-tool-btn${activeBlock?.kind === 'ordered_list' ? ' active' : ''}`}
                aria-label="Numbered list"
                onClick={() => handleInsertBlock('ordered_list')}
              >
                1. List
              </button>
            </Tooltip>
            <Tooltip content="Checklist">
              <button
                type="button"
                className={`office-doc-tool-btn${activeBlock?.kind === 'checklist' ? ' active' : ''}`}
                aria-label="Checklist"
                onClick={() => handleInsertBlock('checklist')}
              >
                <Icon name="check" size={14} />
              </button>
            </Tooltip>
            <Tooltip content="Insert 3x3 table">
              <button
                type="button"
                className="office-doc-tool-btn"
                aria-label="Insert table"
                onClick={() => handleInsertBlock('table')}
              >
                <Icon name="grid" size={14} />
              </button>
            </Tooltip>
            <Tooltip content="Insert divider">
              <button
                type="button"
                className="office-doc-tool-btn"
                aria-label="Insert divider"
                onClick={() => handleInsertBlock('divider')}
              >
                —
              </button>
            </Tooltip>
          </div>

          <div className="office-doc-ribbon-actions">
            <button
              type="button"
              className={`office-doc-tool-btn${effectivePageMode === 'page' ? ' active' : ''}`}
              aria-label={effectivePageMode === 'page' ? 'Switch to full width' : 'Switch to page view'}
              onClick={() =>
                updateDocStyle({ pageMode: effectivePageMode === 'page' ? 'full' : 'page' })
              }
            >
              {effectivePageMode === 'page' ? 'Page' : 'Full'}
            </button>
            {onSave && isDirty ? (
              <Button variant="primary" size="sm" disabled={saving} onClick={() => void handleSaveClick()}>
                {saving ? 'Saving…' : 'Save version'}
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="office-doc-ribbon office-doc-ribbon-readonly" role="toolbar" aria-label="Document layout">
          <button
            type="button"
            className={`office-doc-tool-btn${effectivePageMode === 'page' ? ' active' : ''}`}
            aria-label={effectivePageMode === 'page' ? 'Switch to full width' : 'Switch to page view'}
            onClick={() => setReadPageMode(effectivePageMode === 'page' ? 'full' : 'page')}
          >
            {effectivePageMode === 'page' ? 'Page width' : 'Full width'}
          </button>
        </div>
      )}

      {saveError ? <Banner tone="danger">{saveError}</Banner> : null}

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
        ref={stageRef}
        className={`office-doc-stage${effectivePageMode === 'full' ? ' office-doc-stage-full' : ''}`}
        onMouseUp={handleStageMouseUp}
        onKeyUp={handleStageMouseUp}
      >
        <div
          className={[
            'document-view',
            'office-doc-sheet',
            effectivePageMode === 'page' ? 'office-doc-sheet-page' : 'office-doc-sheet-full',
            `office-doc-font-${doc.style.fontFamily}`,
            nearestFontSizeClass(doc.style.fontSizePx),
            `office-doc-align-${doc.style.defaultAlign}`,
          ].join(' ')}
        >
          {doc.blocks.map((block, blockIdx) => {
            const isActive = activeBlockId === block.id
            const isEditing = editable && editingBlockId === block.id
            const blockClasses = [
              'office-doc-block',
              editable ? 'office-doc-block-editable' : '',
              isActive && editable ? 'office-doc-block-active' : '',
              block.style?.align ? `office-doc-align-${block.style.align}` : '',
              block.style?.color ? `office-doc-color-${block.style.color}` : '',
              block.style?.highlight ? `office-doc-hl-${block.style.highlight}` : '',
              block.style?.fontSizePx ? nearestFontSizeClass(block.style.fontSizePx) : '',
            ]
              .filter(Boolean)
              .join(' ')

            return (
              <div
                key={block.id}
                data-doc-block-id={block.id}
                className={blockClasses}
                onClick={(e) => handleBlockClick(block, e)}
              >
                {isEditing ? (
                  <div className="office-doc-block-toolbar">
                    <Tag tone="neutral">
                      {block.startLine === block.endLine
                        ? `L${block.startLine}`
                        : `L${block.startLine}-L${block.endLine}`}
                    </Tag>
                    {onRequestComment ? (
                      <button
                        type="button"
                        className="office-doc-tool-btn"
                        onClick={(e) => {
                          e.stopPropagation()
                          const quote = blockPlainText(block).trim() || 'Document section'
                          onRequestComment({
                            anchorKind: 'document_lines',
                            anchorRef:
                              block.startLine === block.endLine
                                ? `L${block.startLine}`
                                : `L${block.startLine}-L${block.endLine}`,
                            anchorQuote: quote.slice(0, 400),
                            startLine: block.startLine,
                            endLine: block.endLine,
                          })
                        }}
                      >
                        Comment / @ai
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="office-doc-tool-btn"
                      aria-label="Add paragraph below"
                      onClick={(e) => {
                        e.stopPropagation()
                        handleInsertBlock('paragraph')
                      }}
                    >
                      <Icon name="plus" size={13} /> Block
                    </button>
                    <button
                      type="button"
                      className="office-doc-tool-btn"
                      aria-label="Move block up"
                      disabled={blockIdx === 0}
                      onClick={(e) => {
                        e.stopPropagation()
                        moveBlock(block.id, -1)
                      }}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="office-doc-tool-btn"
                      aria-label="Move block down"
                      disabled={blockIdx === doc.blocks.length - 1}
                      onClick={(e) => {
                        e.stopPropagation()
                        moveBlock(block.id, 1)
                      }}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="office-doc-tool-btn"
                      aria-label="Delete block"
                      onClick={(e) => {
                        e.stopPropagation()
                        removeBlock(block.id)
                      }}
                    >
                      <Icon name="trash" size={13} />
                    </button>
                    <button
                      type="button"
                      className="office-doc-tool-btn"
                      aria-label="Done editing block"
                      onClick={(e) => {
                        e.stopPropagation()
                        setEditingBlockId(null)
                      }}
                    >
                      Done
                    </button>
                  </div>
                ) : null}

                {block.kind === 'divider' ? (
                  <hr className="office-doc-divider" />
                ) : block.kind === 'table' ? (
                  <div className="office-doc-table-wrap">
                    <table className="office-doc-table">
                      <thead>
                        <tr>
                          {block.header.map((cell, cIdx) => {
                            const alignCls = tableColumnAlignClass(block.alignments?.[cIdx])
                            return (
                              <th key={cIdx} className={alignCls}>
                                {isEditing ? (
                                  <input
                                    type="text"
                                    className={
                                      alignCls
                                        ? `office-doc-table-cell-input ${alignCls}`
                                        : 'office-doc-table-cell-input'
                                    }
                                    aria-label={`Header column ${cIdx + 1}`}
                                    value={cell}
                                    onChange={(e) => {
                                      const val = e.target.value
                                      updateBlockById(block.id, (b) => {
                                        if (b.kind !== 'table') return b
                                        const nextHeader = [...b.header]
                                        nextHeader[cIdx] = val
                                        return { ...b, header: nextHeader }
                                      })
                                    }}
                                  />
                                ) : (
                                  renderInlineRuns(cell)
                                )}
                              </th>
                            )
                          })}
                        </tr>
                      </thead>
                      <tbody>
                        {block.rows.map((row, rIdx) => (
                          <tr key={rIdx}>
                            {row.map((cell, cIdx) => {
                              const alignCls = tableColumnAlignClass(block.alignments?.[cIdx])
                              return (
                                <td key={cIdx} className={alignCls}>
                                  {isEditing ? (
                                    <input
                                      type="text"
                                      className={
                                        alignCls
                                          ? `office-doc-table-cell-input ${alignCls}`
                                          : 'office-doc-table-cell-input'
                                      }
                                      aria-label={`Row ${rIdx + 1} column ${cIdx + 1}`}
                                      value={cell}
                                      onChange={(e) => {
                                        const val = e.target.value
                                        updateBlockById(block.id, (b) => {
                                          if (b.kind !== 'table') return b
                                          const nextRows = b.rows.map((r, ri) =>
                                            ri === rIdx ? r.map((v, ci) => (ci === cIdx ? val : v)) : r,
                                          )
                                          return { ...b, rows: nextRows }
                                        })
                                      }}
                                    />
                                  ) : (
                                    renderInlineRuns(cell)
                                  )}
                                </td>
                              )
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {isEditing ? (
                      <div className="office-doc-table-controls">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            updateBlockById(block.id, (b) =>
                              b.kind === 'table'
                                ? { ...b, rows: [...b.rows, b.header.map(() => '')] }
                                : b,
                            )
                          }
                        >
                          + Row
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            updateBlockById(block.id, (b) =>
                              b.kind === 'table'
                                ? {
                                    ...b,
                                    header: [...b.header, `Column ${b.header.length + 1}`],
                                    rows: b.rows.map((r) => [...r, '']),
                                    ...(b.alignments ? { alignments: [...b.alignments, 'none'] } : {}),
                                  }
                                : b,
                            )
                          }
                        >
                          + Column
                        </Button>
                        {block.rows.length > 1 ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              updateBlockById(block.id, (b) =>
                                b.kind === 'table' ? { ...b, rows: b.rows.slice(0, -1) } : b,
                              )
                            }
                          >
                            − Row
                          </Button>
                        ) : null}
                        {block.header.length > 1 ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              updateBlockById(block.id, (b) => {
                                if (b.kind !== 'table') return b
                                const nextAligns = b.alignments ? b.alignments.slice(0, -1) : undefined
                                return {
                                  ...b,
                                  header: b.header.slice(0, -1),
                                  rows: b.rows.map((r) => r.slice(0, -1)),
                                  alignments:
                                    nextAligns && nextAligns.some((a) => a !== 'none') ? nextAligns : undefined,
                                }
                              })
                            }
                          >
                            − Column
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : block.kind === 'checklist' ? (
                  isEditing ? (
                    <div className="office-doc-list-edit">
                      {block.items.map((item, iIdx) => {
                        const indentCls = listIndentClass(item.indent)
                        return (
                          <div
                            key={iIdx}
                            className={
                              indentCls ? `office-doc-list-edit-row ${indentCls}` : 'office-doc-list-edit-row'
                            }
                          >
                            {item.itemKind === 'bullet' ? (
                              <span className="office-doc-list-marker" aria-hidden="true">
                                {bulletGlyphForIndent(item.indent)}
                              </span>
                            ) : item.itemKind === 'ordered' ? (
                              <span className="office-doc-list-marker" aria-hidden="true">
                                {`${item.itemNumber ?? 1}.`}
                              </span>
                            ) : (
                              <input
                                type="checkbox"
                                className="office-doc-checkbox"
                                checked={item.checked}
                                aria-label={`Toggle task ${iIdx + 1}`}
                                onChange={(e) => {
                                  const checked = e.target.checked
                                  updateBlockById(block.id, (b) =>
                                    b.kind === 'checklist'
                                      ? {
                                          ...b,
                                          items: b.items.map((it, idx) =>
                                            idx === iIdx ? { ...it, checked } : it,
                                          ),
                                        }
                                      : b,
                                  )
                                }}
                              />
                            )}
                            <input
                              type="text"
                              className="office-doc-list-input"
                              aria-label={`Checklist item ${iIdx + 1}`}
                              value={item.text}
                              onChange={(e) => {
                                const val = e.target.value
                                updateBlockById(block.id, (b) =>
                                  b.kind === 'checklist'
                                    ? {
                                        ...b,
                                        items: b.items.map((it, idx) =>
                                          idx === iIdx ? { ...it, text: val } : it,
                                        ),
                                      }
                                    : b,
                                )
                              }}
                            />
                            <button
                              type="button"
                              className="office-doc-tool-btn"
                              aria-label={`Remove item ${iIdx + 1}`}
                              onClick={() =>
                                updateBlockById(block.id, (b) =>
                                  b.kind === 'checklist'
                                    ? {
                                        ...b,
                                        items:
                                          b.items.length > 1
                                            ? b.items.filter((_, idx) => idx !== iIdx)
                                            : [{ text: '', checked: false }],
                                      }
                                    : b,
                                )
                              }
                            >
                              <Icon name="x" size={13} />
                            </button>
                          </div>
                        )
                      })}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          updateBlockById(block.id, (b) =>
                            b.kind === 'checklist'
                              ? { ...b, items: [...b.items, { text: '', checked: false }] }
                              : b,
                          )
                        }
                      >
                        + Add task
                      </Button>
                    </div>
                  ) : (
                    <ul className="office-doc-checklist">
                      {block.items.map((item, iIdx) => {
                        const indentCls = listIndentClass(item.indent)
                        return (
                          <li
                            key={iIdx}
                            className={
                              indentCls ? `office-doc-checklist-row ${indentCls}` : 'office-doc-checklist-row'
                            }
                          >
                            {item.itemKind === 'bullet' ? (
                              <>
                                <span className="office-doc-list-marker" aria-hidden="true">
                                  {bulletGlyphForIndent(item.indent)}
                                </span>
                                <span>{renderInlineRuns(item.text)}</span>
                              </>
                            ) : item.itemKind === 'ordered' ? (
                              <>
                                <span className="office-doc-list-marker" aria-hidden="true">
                                  {`${item.itemNumber ?? 1}.`}
                                </span>
                                <span>{renderInlineRuns(item.text)}</span>
                              </>
                            ) : (
                              <>
                                <input
                                  type="checkbox"
                                  className="office-doc-checkbox"
                                  checked={item.checked}
                                  disabled={!editable}
                                  aria-label={item.text || `Task ${iIdx + 1}`}
                                  onChange={(e) => {
                                    e.stopPropagation()
                                    if (!editable) return
                                    const checked = e.target.checked
                                    updateBlockById(block.id, (b) =>
                                      b.kind === 'checklist'
                                        ? {
                                            ...b,
                                            items: b.items.map((it, idx) =>
                                              idx === iIdx ? { ...it, checked } : it,
                                            ),
                                          }
                                        : b,
                                    )
                                  }}
                                />
                                <span className={item.checked ? 'office-doc-checked-text' : undefined}>
                                  {renderInlineRuns(item.text)}
                                </span>
                              </>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )
                ) : block.kind === 'bullet_list' || block.kind === 'ordered_list' ? (() => {
                  const orderedNumbers = computeOrderedListItemNumbers(block)
                  const hasNestedOrMixed =
                    Boolean(block.itemIndents?.some((n) => n > 0)) || Boolean(block.itemKinds)
                  if (isEditing) {
                    return (
                      <div className="office-doc-list-edit">
                        {block.items.map((item, iIdx) => {
                          const indent = block.itemIndents?.[iIdx] ?? 0
                          const indentCls = listIndentClass(indent)
                          const itemKind =
                            block.itemKinds?.[iIdx] ?? (block.kind === 'ordered_list' ? 'ordered' : 'bullet')
                          const marker =
                            itemKind === 'ordered'
                              ? `${orderedNumbers[iIdx] ?? iIdx + 1}.`
                              : itemKind === 'checklist'
                                ? block.itemChecked?.[iIdx]
                                  ? '☑'
                                  : '☐'
                                : bulletGlyphForIndent(indent)
                          return (
                            <div
                              key={iIdx}
                              className={
                                indentCls ? `office-doc-list-edit-row ${indentCls}` : 'office-doc-list-edit-row'
                              }
                            >
                              <span className="office-doc-list-marker" aria-hidden="true">
                                {marker}
                              </span>
                              <input
                                type="text"
                                className="office-doc-list-input"
                                aria-label={`List item ${iIdx + 1}`}
                                value={item}
                                onChange={(e) => {
                                  const val = e.target.value
                                  updateBlockById(block.id, (b) =>
                                    b.kind === 'bullet_list' || b.kind === 'ordered_list'
                                      ? { ...b, items: b.items.map((it, idx) => (idx === iIdx ? val : it)) }
                                      : b,
                                  )
                                }}
                              />
                              <button
                                type="button"
                                className="office-doc-tool-btn"
                                aria-label={`Remove list item ${iIdx + 1}`}
                                onClick={() =>
                                  updateBlockById(block.id, (b) => {
                                    if (b.kind !== 'bullet_list' && b.kind !== 'ordered_list') return b
                                    if (b.items.length <= 1) {
                                      return {
                                        ...b,
                                        items: [''],
                                        itemIndents: undefined,
                                        itemKinds: undefined,
                                        itemNumbers: undefined,
                                        itemChecked: undefined,
                                      }
                                    }
                                    const keep = <T,>(arr: T[] | undefined): T[] | undefined =>
                                      arr ? arr.filter((_, idx) => idx !== iIdx) : undefined
                                    const nextIndents = keep(b.itemIndents)
                                    const nextKinds = keep(b.itemKinds)
                                    const nextNumbers = keep(b.itemNumbers)
                                    const nextChecked = keep(b.itemChecked)
                                    return {
                                      ...b,
                                      items: b.items.filter((_, idx) => idx !== iIdx),
                                      itemIndents: nextIndents?.some((n) => n > 0) ? nextIndents : undefined,
                                      itemKinds: nextKinds,
                                      itemNumbers: nextNumbers?.some((n) => n !== undefined)
                                        ? nextNumbers
                                        : undefined,
                                      itemChecked: nextChecked?.some((c) => c !== undefined)
                                        ? nextChecked
                                        : undefined,
                                    }
                                  })
                                }
                              >
                                <Icon name="x" size={13} />
                              </button>
                            </div>
                          )
                        })}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            updateBlockById(block.id, (b) => {
                              if (b.kind !== 'bullet_list' && b.kind !== 'ordered_list') return b
                              const rootKind = b.kind === 'ordered_list' ? 'ordered' : 'bullet'
                              return {
                                ...b,
                                items: [...b.items, ''],
                                ...(b.itemIndents ? { itemIndents: [...b.itemIndents, 0] } : {}),
                                ...(b.itemKinds ? { itemKinds: [...b.itemKinds, rootKind] } : {}),
                                ...(b.itemNumbers ? { itemNumbers: [...b.itemNumbers, undefined] } : {}),
                                ...(b.itemChecked ? { itemChecked: [...b.itemChecked, undefined] } : {}),
                              }
                            })
                          }
                        >
                          + Add item
                        </Button>
                      </div>
                    )
                  }
                  if (hasNestedOrMixed) {
                    return (
                      <ul className="office-doc-nested-list">
                        {block.items.map((item, iIdx) => {
                          const indent = block.itemIndents?.[iIdx] ?? 0
                          const indentCls = listIndentClass(indent)
                          const itemKind =
                            block.itemKinds?.[iIdx] ?? (block.kind === 'ordered_list' ? 'ordered' : 'bullet')
                          return (
                            <li
                              key={iIdx}
                              className={
                                indentCls ? `office-doc-nested-item ${indentCls}` : 'office-doc-nested-item'
                              }
                            >
                              {itemKind === 'checklist' ? (
                                <>
                                  <input
                                    type="checkbox"
                                    className="office-doc-checkbox"
                                    checked={Boolean(block.itemChecked?.[iIdx])}
                                    disabled={!editable}
                                    aria-label={item || `Task ${iIdx + 1}`}
                                    onChange={(e) => {
                                      e.stopPropagation()
                                      if (!editable) return
                                      const checked = e.target.checked
                                      updateBlockById(block.id, (b) => {
                                        if (b.kind !== 'bullet_list' && b.kind !== 'ordered_list') return b
                                        const nextChecked = b.items.map((_, idx) =>
                                          idx === iIdx ? checked : b.itemChecked?.[idx],
                                        )
                                        return { ...b, itemChecked: nextChecked }
                                      })
                                    }}
                                  />
                                  <span
                                    className={block.itemChecked?.[iIdx] ? 'office-doc-checked-text' : undefined}
                                  >
                                    {renderInlineRuns(item)}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <span className="office-doc-list-marker" aria-hidden="true">
                                    {itemKind === 'ordered'
                                      ? `${orderedNumbers[iIdx] ?? iIdx + 1}.`
                                      : bulletGlyphForIndent(indent)}
                                  </span>
                                  <span>{renderInlineRuns(item)}</span>
                                </>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    )
                  }
                  return block.kind === 'ordered_list' ? (
                    <ol
                      className="office-doc-list"
                      start={
                        block.startNumber !== undefined && block.startNumber !== 1
                          ? block.startNumber
                          : undefined
                      }
                    >
                      {block.items.map((item, iIdx) => (
                        <li key={iIdx}>{renderInlineRuns(item)}</li>
                      ))}
                    </ol>
                  ) : (
                    <ul className="office-doc-list">
                      {block.items.map((item, iIdx) => (
                        <li key={iIdx}>{renderInlineRuns(item)}</li>
                      ))}
                    </ul>
                  )
                })() : isEditing ? (
                  <textarea
                    ref={(el) => {
                      if (isEditing) activeTextareaRef.current = el
                    }}
                    className={`office-doc-textarea${block.kind === 'code' ? ' office-doc-font-mono' : ''}`}
                    rows={Math.max(2, Math.min(14, block.text.split('\n').length + 1))}
                    value={block.text}
                    aria-label={`Edit ${block.kind} block`}
                    autoFocus
                    onSelect={(e) => {
                      const target = e.currentTarget
                      selectionRangeRef.current = {
                        start: target.selectionStart,
                        end: target.selectionEnd,
                      }
                    }}
                    onKeyDown={(e) => handleBlockKeyDown(block, e)}
                    onChange={(e) => {
                      const nextVal = e.target.value
                      updateBlockById(block.id, (b) => ('text' in b ? { ...b, text: nextVal } : b))
                    }}
                  />
                ) : block.kind === 'title' ? (
                  <h1 className="office-doc-title">{renderInlineRuns(block.text)}</h1>
                ) : block.kind === 'heading1' ? (
                  <h1 className="office-doc-h1">{renderInlineRuns(block.text)}</h1>
                ) : block.kind === 'heading2' ? (
                  <h2 className="office-doc-h2">{renderInlineRuns(block.text)}</h2>
                ) : block.kind === 'heading3' ? (
                  <h3 className="office-doc-h3">{renderInlineRuns(block.text)}</h3>
                ) : block.kind === 'heading4' ? (
                  <h4 className="office-doc-h4">{renderInlineRuns(block.text)}</h4>
                ) : block.kind === 'heading5' ? (
                  <h5 className="office-doc-h5">{renderInlineRuns(block.text)}</h5>
                ) : block.kind === 'heading6' ? (
                  <h6 className="office-doc-h6">{renderInlineRuns(block.text)}</h6>
                ) : block.kind === 'quote' ? (
                  <blockquote className="office-doc-quote">{renderInlineRuns(block.text)}</blockquote>
                ) : block.kind === 'code' ? (
                  <pre className="office-doc-code-pre">
                    <code>{block.text}</code>
                  </pre>
                ) : (
                  <p className="office-doc-p">{renderInlineRuns(block.text)}</p>
                )}
              </div>
            )
          })}

          {editable ? (
            <div className="office-doc-add-row">
              <Button variant="ghost" size="sm" onClick={() => handleInsertBlock('paragraph')}>
                <Icon name="plus" size={14} /> Add paragraph
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      <div className="office-doc-footer" role="status" aria-label="Document statistics">
        <span>
          {counts.words} {counts.words === 1 ? 'word' : 'words'} · {counts.chars}{' '}
          {counts.chars === 1 ? 'character' : 'characters'}
        </span>
        <span className="office-doc-footer-meta">
          <span>
            {fontLabel} · {doc.style.fontSizePx}px
          </span>
          {activeBlock ? (
            <span>
              {activeBlock.startLine === activeBlock.endLine
                ? `L${activeBlock.startLine}`
                : `L${activeBlock.startLine}-L${activeBlock.endLine}`}
            </span>
          ) : null}
          {editable && isDirty ? <Tag tone="accent">Unsaved changes</Tag> : null}
        </span>
      </div>
    </div>
  )
}
