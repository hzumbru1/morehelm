/**
 * Backwards-compatible visual Slide Deck data model, linear O(N) parser,
 * serializer, immutable deck/slide operations, inline formatting, and Undo/Redo
 * history stack for MoreHelm's Rich Slides Editor.
 *
 * Plain `---`-separated Markdown slide decks parse cleanly with zero changes.
 * Deck theme, slide layout, typography, colors, alignment, two-column breaks,
 * and speaker notes persist in compact, human-readable HTML comments so Live
 * Team + AI co-editing and `@ai` comments stay 100% compatible.
 *
 * Kept free of React, DOM, and runtime `@morehelm/shared` imports so Node 26
 * unit tests import and run every function directly.
 */

export type SlideDeckTheme = 'midnight' | 'editorial' | 'slate' | 'forest' | 'sand'
export type SlideLayout = 'title' | 'content' | 'two-column' | 'callout' | 'blank'
export type SlideFontFamily = 'sans' | 'serif' | 'editorial' | 'mono'
export type SlideFontScale = 'sm' | 'md' | 'lg' | 'xl'
export type SlideAlign = 'left' | 'center' | 'right'
export type SlideTextColor =
  | 'default'
  | 'muted'
  | 'accent'
  | 'blue'
  | 'green'
  | 'amber'
  | 'red'
  | 'purple'
export type SlideTone = 'default' | 'surface' | 'accent' | 'contrast'
export type SlideInlineFormat = 'bold' | 'italic' | 'underline'

export interface SlideDeckMeta {
  theme: SlideDeckTheme
  fontFamily: SlideFontFamily
}

export interface SlideItem {
  id: string
  layout: SlideLayout
  fontFamily?: SlideFontFamily
  fontScale: SlideFontScale
  align: SlideAlign
  textColor: SlideTextColor
  tone: SlideTone
  title: string
  subtitle: string
  body: string
  rightBody: string
  notes: string
}

export interface SlideDeckModel {
  meta: SlideDeckMeta
  slides: SlideItem[]
}

export interface SlideDeckHistory {
  past: SlideDeckModel[]
  present: SlideDeckModel
  future: SlideDeckModel[]
}

export const SLIDE_DECK_THEMES: ReadonlyArray<{ id: SlideDeckTheme; label: string }> = [
  { id: 'midnight', label: 'Midnight' },
  { id: 'editorial', label: 'Editorial' },
  { id: 'slate', label: 'Slate' },
  { id: 'forest', label: 'Forest' },
  { id: 'sand', label: 'Sand' },
]

export const SLIDE_LAYOUTS: ReadonlyArray<{ id: SlideLayout; label: string; short: string }> = [
  { id: 'title', label: 'Title slide', short: 'Title' },
  { id: 'content', label: 'Title & content', short: 'Content' },
  { id: 'two-column', label: 'Two columns', short: '2 Col' },
  { id: 'callout', label: 'Big stat / callout', short: 'Callout' },
  { id: 'blank', label: 'Blank canvas', short: 'Blank' },
]

export const SLIDE_FONT_FAMILIES: ReadonlyArray<{ id: SlideFontFamily; label: string }> = [
  { id: 'sans', label: 'Sans' },
  { id: 'serif', label: 'Serif' },
  { id: 'editorial', label: 'Editorial' },
  { id: 'mono', label: 'Mono' },
]

export const SLIDE_FONT_SCALES: ReadonlyArray<{ id: SlideFontScale; label: string }> = [
  { id: 'sm', label: 'S' },
  { id: 'md', label: 'M' },
  { id: 'lg', label: 'L' },
  { id: 'xl', label: 'XL' },
]

export const SLIDE_TEXT_COLORS: ReadonlyArray<{ id: SlideTextColor; label: string }> = [
  { id: 'default', label: 'Default' },
  { id: 'muted', label: 'Muted' },
  { id: 'accent', label: 'Accent' },
  { id: 'blue', label: 'Blue' },
  { id: 'green', label: 'Green' },
  { id: 'amber', label: 'Amber' },
  { id: 'red', label: 'Red' },
  { id: 'purple', label: 'Purple' },
]

export const SLIDE_TONES: ReadonlyArray<{ id: SlideTone; label: string }> = [
  { id: 'default', label: 'Default' },
  { id: 'surface', label: 'Elevated' },
  { id: 'accent', label: 'Accent' },
  { id: 'contrast', label: 'Contrast' },
]

const VALID_THEMES = new Set<string>(['midnight', 'editorial', 'slate', 'forest', 'sand'])
const VALID_LAYOUTS = new Set<string>(['title', 'content', 'two-column', 'callout', 'blank'])
const VALID_FONTS = new Set<string>(['sans', 'serif', 'editorial', 'mono'])
const VALID_SCALES = new Set<string>(['sm', 'md', 'lg', 'xl'])
const VALID_ALIGNS = new Set<string>(['left', 'center', 'right'])
const VALID_COLORS = new Set<string>([
  'default',
  'muted',
  'accent',
  'blue',
  'green',
  'amber',
  'red',
  'purple',
])
const VALID_TONES = new Set<string>(['default', 'surface', 'accent', 'contrast'])

const MAX_HISTORY_ENTRIES = 50
let nextSlideIdCounter = 1

function makeSlideId(): string {
  nextSlideIdCounter += 1
  return `slide-${nextSlideIdCounter}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  if (!raw || raw.length > 8_192) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function matchFenceOpen(line: string): { char: '`' | '~'; len: number } | null {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ') i += 1
  const ch = line[i]
  if (ch !== '`' && ch !== '~') return null
  let len = 0
  while (i + len < line.length && line[i + len] === ch) len += 1
  if (len < 3) return null
  return { char: ch, len }
}

function isFenceClose(line: string, char: '`' | '~', minLen: number): boolean {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ') i += 1
  let len = 0
  while (i + len < line.length && line[i + len] === char) len += 1
  if (len < minLen) return false
  for (let j = i + len; j < line.length; j += 1) {
    const c = line[j]
    if (c !== ' ' && c !== '\t') return false
  }
  return true
}

function isSlideSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length < 3) return false
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== '-') return false
  }
  return true
}

/** Split markdown slides on `---` dividers without splitting inside fenced code blocks (strictly O(N)). */
export function splitSlideChunks(markdown: string): string[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const chunks: string[] = []
  let current: string[] = []
  let fenceChar: '`' | '~' | '' = ''
  let fenceLen = 0

  for (const line of lines) {
    if (fenceChar) {
      if (isFenceClose(line, fenceChar, fenceLen)) {
        fenceChar = ''
        fenceLen = 0
      }
      current.push(line)
      continue
    }
    const open = matchFenceOpen(line)
    if (open) {
      fenceChar = open.char
      fenceLen = open.len
      current.push(line)
      continue
    }
    if (isSlideSeparatorLine(line)) {
      const joined = current.join('\n').trim()
      if (joined) chunks.push(joined)
      current = []
      continue
    }
    current.push(line)
  }

  const tail = current.join('\n').trim()
  if (tail) chunks.push(tail)
  return chunks
}

/** Extract leading `<!-- key: value -->` comment from a single trimmed line without backtracking. */
function parseHtmlCommentLine(trimmedLine: string): { key: string; value: string } | null {
  if (!trimmedLine.startsWith('<!--') || !trimmedLine.endsWith('-->')) return null
  const inner = trimmedLine.slice(4, -3).trim()
  const colonIdx = inner.indexOf(':')
  if (colonIdx < 0) return { key: inner.toLowerCase(), value: '' }
  return {
    key: inner.slice(0, colonIdx).trim().toLowerCase(),
    value: inner.slice(colonIdx + 1).trim(),
  }
}

function stripLeadingHeadingHashes(line: string): { level: number; text: string } | null {
  let i = 0
  while (i < line.length && i < 6 && line[i] === '#') i += 1
  if (i === 0 || line[i] !== ' ') return null
  return { level: i, text: line.slice(i + 1).trim() }
}

function extractLeadingBlock(rawBody: string, layout: SlideLayout): {
  title: string
  subtitle: string
  body: string
} {
  const lines = rawBody.split('\n')
  let idx = 0
  while (idx < lines.length && lines[idx]!.trim() === '') idx += 1

  let title = ''
  if (idx < lines.length) {
    const heading = stripLeadingHeadingHashes(lines[idx]!.trim())
    if (heading) {
      title = heading.text
      idx += 1
    }
  }

  while (idx < lines.length && lines[idx]!.trim() === '') idx += 1

  let subtitle = ''
  if ((layout === 'title' || layout === 'callout') && idx < lines.length) {
    const candidate = lines[idx]!.trim()
    const isListOrCode =
      candidate.startsWith('- ') ||
      candidate.startsWith('* ') ||
      candidate.startsWith('```') ||
      candidate.startsWith('|')
    if (candidate && !isListOrCode) {
      subtitle = candidate.startsWith('> ') ? candidate.slice(2).trim() : candidate
      idx += 1
      while (idx < lines.length && lines[idx]!.trim() === '') idx += 1
    }
  }

  const rest = lines.slice(idx).join('\n').trim()
  return { title, subtitle, body: rest }
}

function inferDefaultLayout(
  slideIndex: number,
  rawBody: string,
  hasColumnBreak: boolean,
): SlideLayout {
  if (hasColumnBreak) return 'two-column'
  const trimmed = rawBody.trim()
  if (!trimmed) return 'blank'
  if (slideIndex === 0) {
    const nonEmpty = trimmed
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    const hasHeading = nonEmpty.length > 0 && stripLeadingHeadingHashes(nonEmpty[0]!) !== null
    const hasListOrTable = nonEmpty.some(
      (l) => l.startsWith('- ') || l.startsWith('* ') || l.startsWith('1. ') || l.startsWith('|'),
    )
    if (hasHeading && nonEmpty.length <= 2 && !hasListOrTable) {
      return 'title'
    }
  }
  return 'content'
}

/** Parse any Markdown slide deck (plain or rich-annotated) into a structured `SlideDeckModel`. */
export function parseSlideDeck(markdown: string): SlideDeckModel {
  const deckMeta: SlideDeckMeta = {
    theme: 'midnight',
    fontFamily: 'sans',
  }

  const rawChunks = splitSlideChunks(markdown)
  const slides: SlideItem[] = []

  for (let slideIndex = 0; slideIndex < rawChunks.length; slideIndex += 1) {
    const chunk = rawChunks[slideIndex]!
    const lines = chunk.split('\n')
    const leftLines: string[] = []
    const rightLines: string[] = []
    const noteLines: string[] = []
    let inRightColumn = false
    let inRemarkNotes = false
    let fenceChar: '`' | '~' | '' = ''
    let fenceLen = 0
    let explicitLayout: SlideLayout | null = null
    let fontFamily: SlideFontFamily | undefined
    let fontScale: SlideFontScale = 'md'
    let align: SlideAlign = 'left'
    let textColor: SlideTextColor = 'default'
    let tone: SlideTone = 'default'

    for (const line of lines) {
      if (inRemarkNotes) {
        noteLines.push(line)
        continue
      }
      if (fenceChar) {
        if (isFenceClose(line, fenceChar, fenceLen)) {
          fenceChar = ''
          fenceLen = 0
        }
        ;(inRightColumn ? rightLines : leftLines).push(line)
        continue
      }
      const open = matchFenceOpen(line)
      if (open) {
        fenceChar = open.char
        fenceLen = open.len
        ;(inRightColumn ? rightLines : leftLines).push(line)
        continue
      }

      const trimmed = line.trim()
      if (trimmed === '???') {
        inRemarkNotes = true
        continue
      }

      const comment = parseHtmlCommentLine(trimmed)
      if (comment) {
        if (comment.key === 'morehelm-deck') {
          const obj = parseJsonObjectSafe(comment.value)
          if (obj) {
            if (typeof obj.theme === 'string' && VALID_THEMES.has(obj.theme)) {
              deckMeta.theme = obj.theme as SlideDeckTheme
            }
            if (typeof obj.fontFamily === 'string' && VALID_FONTS.has(obj.fontFamily)) {
              deckMeta.fontFamily = obj.fontFamily as SlideFontFamily
            }
          }
          continue
        }
        if (comment.key === 'slide-meta') {
          const obj = parseJsonObjectSafe(comment.value)
          if (obj) {
            if (typeof obj.layout === 'string' && VALID_LAYOUTS.has(obj.layout)) {
              explicitLayout = obj.layout as SlideLayout
            }
            if (typeof obj.fontFamily === 'string' && VALID_FONTS.has(obj.fontFamily)) {
              fontFamily = obj.fontFamily as SlideFontFamily
            }
            if (typeof obj.fontScale === 'string' && VALID_SCALES.has(obj.fontScale)) {
              fontScale = obj.fontScale as SlideFontScale
            }
            if (typeof obj.align === 'string' && VALID_ALIGNS.has(obj.align)) {
              align = obj.align as SlideAlign
            }
            if (typeof obj.textColor === 'string' && VALID_COLORS.has(obj.textColor)) {
              textColor = obj.textColor as SlideTextColor
            }
            if (typeof obj.tone === 'string' && VALID_TONES.has(obj.tone)) {
              tone = obj.tone as SlideTone
            }
          }
          continue
        }
        if (comment.key === 'speaker-notes' || comment.key === 'notes') {
          if (comment.value) {
            noteLines.push(comment.value.replaceAll('\\n', '\n'))
          }
          continue
        }
        if (comment.key === 'column-break') {
          inRightColumn = true
          continue
        }
      }

      if (trimmed.toLowerCase().startsWith('notes:')) {
        const noteText = trimmed.slice(6).trim()
        if (noteText) noteLines.push(noteText)
        continue
      }

      ;(inRightColumn ? rightLines : leftLines).push(line)
    }

    const leftRaw = leftLines.join('\n').trim()
    const rightRaw = rightLines.join('\n').trim()
    const layout = explicitLayout ?? inferDefaultLayout(slideIndex, leftRaw, inRightColumn)
    const extracted = extractLeadingBlock(leftRaw, layout)

    slides.push({
      id: `s-${slideIndex + 1}`,
      layout,
      ...(fontFamily ? { fontFamily } : {}),
      fontScale,
      align,
      textColor,
      tone,
      title: extracted.title,
      subtitle: extracted.subtitle,
      body: extracted.body,
      rightBody: rightRaw,
      notes: noteLines.join('\n').trim(),
    })
  }

  if (slides.length === 0) {
    slides.push(createSlideFromLayout('title', 0))
  }

  return { meta: deckMeta, slides }
}

function sanitizeCommentText(text: string): string {
  return text.replaceAll('-->', '--&gt;').replaceAll('<!--', '&lt;!--').replace(/\r\n/g, '\n').trim()
}

/** Serialize a `SlideDeckModel` cleanly back to `---`-separated Markdown with metadata comments. */
export function serializeSlideDeck(deck: SlideDeckModel): string {
  const hasNonDefaultDeckMeta = deck.meta.theme !== 'midnight' || deck.meta.fontFamily !== 'sans'
  const slidesToEmit = deck.slides.length > 0 ? deck.slides : [createSlideFromLayout('title', 0)]

  const serializedSlides = slidesToEmit.map((slide, idx) => {
    const parts: string[] = []
    if (idx === 0 && hasNonDefaultDeckMeta) {
      parts.push(`<!-- morehelm-deck: ${JSON.stringify(deck.meta)} -->`)
    }

    const metaObj: Record<string, string> = { layout: slide.layout }
    if (slide.fontFamily) metaObj.fontFamily = slide.fontFamily
    if (slide.fontScale !== 'md') metaObj.fontScale = slide.fontScale
    if (slide.align !== 'left') metaObj.align = slide.align
    if (slide.textColor !== 'default') metaObj.textColor = slide.textColor
    if (slide.tone !== 'default') metaObj.tone = slide.tone
    const emitSlideMeta =
      slide.layout !== 'content' || Object.keys(metaObj).length > 1
    if (emitSlideMeta) {
      parts.push(`<!-- slide-meta: ${JSON.stringify(metaObj)} -->`)
    }

    const contentParts: string[] = []
    if (slide.title.trim()) {
      const headingPrefix = slide.layout === 'title' || slide.layout === 'callout' ? '# ' : '## '
      contentParts.push(`${headingPrefix}${slide.title.trim()}`)
    }
    if ((slide.layout === 'title' || slide.layout === 'callout') && slide.subtitle.trim()) {
      contentParts.push(slide.subtitle.trim())
    }
    if (slide.body.trim()) {
      contentParts.push(slide.body.trim())
    }
    if (slide.layout === 'two-column') {
      contentParts.push('<!-- column-break -->')
      if (slide.rightBody.trim()) {
        contentParts.push(slide.rightBody.trim())
      }
    }

    if (contentParts.length > 0) {
      parts.push(contentParts.join('\n\n'))
    }

    if (slide.notes.trim()) {
      const safeNotes = sanitizeCommentText(slide.notes).replaceAll('\n', '\\n')
      parts.push(`<!-- speaker-notes: ${safeNotes} -->`)
    }

    return parts.join('\n')
  })

  return serializedSlides.join('\n\n---\n\n')
}

/** Build a sensible starter slide for any of the 5 built-in slide layouts. */
export function createSlideFromLayout(layout: SlideLayout, index = 0): SlideItem {
  const id = makeSlideId()
  if (layout === 'title') {
    return {
      id,
      layout: 'title',
      fontScale: 'lg',
      align: 'center',
      textColor: 'default',
      tone: 'default',
      title: index === 0 ? 'Presentation Title' : 'Section Title',
      subtitle: 'Subtitle or presenter note',
      body: '',
      rightBody: '',
      notes: '',
    }
  }
  if (layout === 'two-column') {
    return {
      id,
      layout: 'two-column',
      fontScale: 'md',
      align: 'left',
      textColor: 'default',
      tone: 'default',
      title: 'Comparison',
      subtitle: '',
      body: '- Left column point\n- Supporting detail',
      rightBody: '- Right column point\n- Supporting detail',
      notes: '',
    }
  }
  if (layout === 'callout') {
    return {
      id,
      layout: 'callout',
      fontScale: 'xl',
      align: 'center',
      textColor: 'accent',
      tone: 'surface',
      title: '99.9%',
      subtitle: 'Key metric or headline takeaway',
      body: '',
      rightBody: '',
      notes: '',
    }
  }
  if (layout === 'blank') {
    return {
      id,
      layout: 'blank',
      fontScale: 'md',
      align: 'left',
      textColor: 'default',
      tone: 'default',
      title: '',
      subtitle: '',
      body: '',
      rightBody: '',
      notes: '',
    }
  }
  return {
    id,
    layout: 'content',
    fontScale: 'md',
    align: 'left',
    textColor: 'default',
    tone: 'default',
    title: `Slide ${index + 1}`,
    subtitle: '',
    body: '- First key point\n- Second key point',
    rightBody: '',
    notes: '',
  }
}

export function addSlide(
  deck: SlideDeckModel,
  afterIndex: number,
  layout: SlideLayout = 'content',
): SlideDeckModel {
  const insertAt = Math.max(0, Math.min(deck.slides.length, afterIndex + 1))
  const created = createSlideFromLayout(layout, insertAt)
  const next = [...deck.slides]
  next.splice(insertAt, 0, created)
  return { ...deck, slides: next }
}

export function duplicateSlide(deck: SlideDeckModel, index: number): SlideDeckModel {
  const source = deck.slides[index]
  if (!source) return deck
  const copy: SlideItem = { ...source, id: makeSlideId() }
  const next = [...deck.slides]
  next.splice(index + 1, 0, copy)
  return { ...deck, slides: next }
}

export function deleteSlide(deck: SlideDeckModel, index: number): SlideDeckModel {
  if (deck.slides.length <= 1) return deck
  if (index < 0 || index >= deck.slides.length) return deck
  const next = deck.slides.filter((_, i) => i !== index)
  return { ...deck, slides: next }
}

export function moveSlide(deck: SlideDeckModel, fromIndex: number, toIndex: number): SlideDeckModel {
  if (
    fromIndex < 0 ||
    fromIndex >= deck.slides.length ||
    toIndex < 0 ||
    toIndex >= deck.slides.length ||
    fromIndex === toIndex
  ) {
    return deck
  }
  const next = [...deck.slides]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved!)
  return { ...deck, slides: next }
}

export function updateSlide(
  deck: SlideDeckModel,
  index: number,
  patch: Partial<Omit<SlideItem, 'id'>>,
): SlideDeckModel {
  const target = deck.slides[index]
  if (!target) return deck
  const next = deck.slides.map((item, i) => (i === index ? { ...item, ...patch } : item))
  return { ...deck, slides: next }
}

export function updateDeckMeta(
  deck: SlideDeckModel,
  patch: Partial<SlideDeckMeta>,
): SlideDeckModel {
  return { ...deck, meta: { ...deck.meta, ...patch } }
}

/**
 * Compute the clean slide field patch when switching slide layouts.
 * Switching to `'blank'` folds any existing title/subtitle/columns into `body`
 * and clears `title`/`subtitle`/`rightBody` so serializing never duplicates or
 * resurrects a hidden heading.
 */
export function applySlideLayoutChange(
  slide: SlideItem,
  nextLayout: SlideLayout,
): Partial<Omit<SlideItem, 'id'>> {
  const patch: Partial<Omit<SlideItem, 'id'>> = { layout: nextLayout }
  if (nextLayout === 'title' || nextLayout === 'callout') {
    patch.align = 'center'
    return patch
  }
  if (nextLayout === 'blank') {
    const sections = [
      slide.title.trim() ? `# ${slide.title.trim()}` : '',
      slide.subtitle.trim(),
      slide.body.trim(),
      slide.rightBody.trim(),
    ].filter((part) => part.length > 0)
    patch.title = ''
    patch.subtitle = ''
    patch.body = sections.join('\n\n')
    patch.rightBody = ''
  }
  return patch
}

/** Keep active slide focus pinned to the same slide after deleting a slide in the filmstrip. */
export function nextSlideIndexAfterDelete(
  currentIndex: number,
  deletedIndex: number,
  nextLength: number,
): number {
  const maxIdx = Math.max(0, nextLength - 1)
  if (deletedIndex < currentIndex) {
    return Math.max(0, Math.min(currentIndex - 1, maxIdx))
  }
  return Math.max(0, Math.min(currentIndex, maxIdx))
}

/** Keep active slide focus following the active slide when any slide is reordered. */
export function nextSlideIndexAfterMove(
  currentIndex: number,
  fromIndex: number,
  toIndex: number,
): number {
  if (fromIndex === toIndex) return currentIndex
  if (currentIndex === fromIndex) return toIndex
  if (fromIndex < currentIndex && toIndex >= currentIndex) return currentIndex - 1
  if (fromIndex > currentIndex && toIndex <= currentIndex) return currentIndex + 1
  return currentIndex
}

/** Wrap a text selection (or full text when collapsed) in bold/italic/underline Markdown syntax. */
export function applyInlineFormat(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  format: SlideInlineFormat,
): { text: string; nextStart: number; nextEnd: number } {
  const start = Math.max(0, Math.min(text.length, selectionStart))
  const end = Math.max(start, Math.min(text.length, selectionEnd))
  const prefix = format === 'bold' ? '**' : format === 'italic' ? '*' : '<u>'
  const suffix = format === 'bold' ? '**' : format === 'italic' ? '*' : '</u>'

  const target = start === end ? 'text' : text.slice(start, end)
  const before = text.slice(0, start)
  const after = text.slice(end)

  // Toggle off if already wrapped identically
  if (before.endsWith(prefix) && after.startsWith(suffix)) {
    const nextText =
      before.slice(0, before.length - prefix.length) +
      target +
      after.slice(suffix.length)
    return {
      text: nextText,
      nextStart: start - prefix.length,
      nextEnd: end - prefix.length,
    }
  }

  const nextText = `${before}${prefix}${target}${suffix}${after}`
  return {
    text: nextText,
    nextStart: start + prefix.length,
    nextEnd: start + prefix.length + target.length,
  }
}

/** Create a bounded Undo/Redo history stack for the slide editor. */
export function createDeckHistory(initial: SlideDeckModel): SlideDeckHistory {
  return { past: [], present: initial, future: [] }
}

export function pushDeckHistory(
  history: SlideDeckHistory,
  next: SlideDeckModel,
): SlideDeckHistory {
  const past = [...history.past, history.present].slice(-MAX_HISTORY_ENTRIES)
  return { past, present: next, future: [] }
}

export function undoDeckHistory(history: SlideDeckHistory): SlideDeckHistory {
  if (history.past.length === 0) return history
  const previous = history.past[history.past.length - 1]!
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future].slice(0, MAX_HISTORY_ENTRIES),
  }
}

export function redoDeckHistory(history: SlideDeckHistory): SlideDeckHistory {
  if (history.future.length === 0) return history
  const next = history.future[0]!
  return {
    past: [...history.past, history.present].slice(-MAX_HISTORY_ENTRIES),
    present: next,
    future: history.future.slice(1),
  }
}

/** Build a clean Markdown preview string for one slide's body (or single-column view). */
export function buildSlidePreviewMarkdown(slide: SlideItem): string {
  const parts: string[] = []
  if (slide.title.trim()) {
    const prefix = slide.layout === 'title' || slide.layout === 'callout' ? '# ' : '## '
    parts.push(`${prefix}${slide.title.trim()}`)
  }
  if ((slide.layout === 'title' || slide.layout === 'callout') && slide.subtitle.trim()) {
    parts.push(slide.subtitle.trim())
  }
  if (slide.body.trim()) parts.push(slide.body.trim())
  if (slide.layout === 'two-column' && slide.rightBody.trim()) {
    parts.push(slide.rightBody.trim())
  }
  return parts.join('\n\n')
}
