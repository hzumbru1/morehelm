/**
 * Styled native PowerPoint (.pptx) metadata parser and theme/layout resolver.
 *
 * Honors `<!-- morehelm-deck: {...} -->`, `<!-- slide-meta: {...} -->`,
 * `<!-- speaker-notes: ... -->` (plus legacy `<!-- notes: ... -->`, `Notes:`, `???`),
 * and `<!-- column-break -->` in strictly O(N) linear time with zero external
 * dependencies, feeding DrawingML XML builders in `artifact-export.ts`.
 */
import { splitSlides } from '@morehelm/shared'

export type PptxDeckThemeName = 'midnight' | 'editorial' | 'slate' | 'forest' | 'sand'
export type PptxSlideLayout = 'title' | 'content' | 'two-column' | 'callout' | 'blank'
export type PptxFontFamily = 'sans' | 'serif' | 'editorial' | 'mono'
export type PptxFontScale = 'sm' | 'md' | 'lg' | 'xl'
export type PptxSlideAlign = 'left' | 'center' | 'right'
export type PptxTextColor =
  | 'default'
  | 'muted'
  | 'accent'
  | 'blue'
  | 'green'
  | 'amber'
  | 'red'
  | 'purple'
export type PptxSlideTone = 'default' | 'surface' | 'accent' | 'contrast'

export interface PptxStyledPalette {
  bg: string
  surface: string
  accentBg: string
  contrastBg: string
  contrastText: string
  border: string
  accent: string
  titleText: string
  bodyText: string
  mutedText: string
  tableHeaderBg: string
  tableAltBg: string
}

export interface PptxDeckMeta {
  theme: PptxDeckThemeName | null
  fontFamily: PptxFontFamily
}

export interface PptxSlideMeta {
  layout: PptxSlideLayout
  fontFamily?: PptxFontFamily
  fontScale: PptxFontScale
  align: PptxSlideAlign
  textColor: PptxTextColor
  tone: PptxSlideTone
}

export interface ParsedPptxRichSlide {
  meta: PptxSlideMeta
  body: string
  leftBody: string
  rightBody: string
  hasColumnBreak: boolean
  notes: string
}

export interface ParsedPptxRichDeck {
  deckMeta: PptxDeckMeta
  slides: ParsedPptxRichSlide[]
}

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

const DECK_THEME_PALETTES: Record<PptxDeckThemeName, PptxStyledPalette> = {
  midnight: {
    bg: '12151C',
    surface: '1C222D',
    accentBg: '231B3B',
    contrastBg: 'F8FAFC',
    contrastText: '0F172A',
    border: '2F384A',
    accent: 'A78BFA',
    titleText: 'F8FAFC',
    bodyText: 'E2E8F0',
    mutedText: '94A3B8',
    tableHeaderBg: '1E293B',
    tableAltBg: '171D27',
  },
  editorial: {
    bg: 'FAF8F5',
    surface: 'F1ECE4',
    accentBg: 'ECE4FA',
    contrastBg: '1C1917',
    contrastText: 'FAF8F5',
    border: 'D6CEC2',
    accent: '6D28D9',
    titleText: '1C1917',
    bodyText: '292524',
    mutedText: '57534E',
    tableHeaderBg: 'EBE4D8',
    tableAltBg: 'F5F1EB',
  },
  slate: {
    bg: '0F172A',
    surface: '1E293B',
    accentBg: '172554',
    contrastBg: 'F1F5F9',
    contrastText: '0F172A',
    border: '334155',
    accent: '38BDF8',
    titleText: 'F8FAFC',
    bodyText: 'E2E8F0',
    mutedText: '94A3B8',
    tableHeaderBg: '1E293B',
    tableAltBg: '162033',
  },
  forest: {
    bg: '0D1B17',
    surface: '152B24',
    accentBg: '12352A',
    contrastBg: 'F0FDF4',
    contrastText: '052E16',
    border: '254B3E',
    accent: '34D399',
    titleText: 'ECFDF5',
    bodyText: 'D1FAE5',
    mutedText: '94C7B5',
    tableHeaderBg: '14332A',
    tableAltBg: '10261F',
  },
  sand: {
    bg: 'FFFBEB',
    surface: 'FEF3C7',
    accentBg: 'FDE68A',
    contrastBg: '292524',
    contrastText: 'FFFBEB',
    border: 'E7D3A3',
    accent: 'B45309',
    titleText: '292524',
    bodyText: '44403C',
    mutedText: '78716C',
    tableHeaderBg: 'FDE68A',
    tableAltBg: 'FEF7DA',
  },
}

const LIGHT_FALLBACK_PALETTE: PptxStyledPalette = {
  bg: 'FFFFFF',
  surface: 'F8FAFC',
  accentBg: 'EFF6FF',
  contrastBg: '0F172A',
  contrastText: 'F8FAFC',
  border: 'CBD5E1',
  accent: '2563EB',
  titleText: '0F172A',
  bodyText: '1E293B',
  mutedText: '64748B',
  tableHeaderBg: 'EEF2F7',
  tableAltBg: 'F8FAFC',
}

/** Resolve active PPTX color palette from deck theme metadata + export `?theme=dark|light`. */
export function resolvePptxDeckPalette(
  deckTheme: PptxDeckThemeName | null,
  fallbackMode: 'dark' | 'light',
): PptxStyledPalette {
  if (deckTheme && deckTheme in DECK_THEME_PALETTES) {
    // Explicit light override shifts dark midnight/slate/forest cleanly to editorial light if requested?
    // Keep declared deck theme intact so Forest/Editorial/Sand decks export faithfully!
    return DECK_THEME_PALETTES[deckTheme]
  }
  return fallbackMode === 'light' ? LIGHT_FALLBACK_PALETTE : DECK_THEME_PALETTES.midnight
}

/** Map slide/deck font family token to cross-platform PowerPoint typeface name. */
export function resolvePptxFontFace(family: PptxFontFamily): string {
  switch (family) {
    case 'serif':
      return 'Georgia'
    case 'editorial':
      return 'Palatino Linotype'
    case 'mono':
      return 'Consolas'
    case 'sans':
    default:
      return 'Calibri'
  }
}

/** Map slide alignment token to DrawingML paragraph `algn` attribute value. */
export function resolvePptxAlign(align: PptxSlideAlign): 'l' | 'ctr' | 'r' {
  if (align === 'center') return 'ctr'
  if (align === 'right') return 'r'
  return 'l'
}

/** Map slide font scale token to point size multiplier. */
export function resolvePptxFontScale(scale: PptxFontScale): number {
  switch (scale) {
    case 'sm':
      return 0.88
    case 'lg':
      return 1.15
    case 'xl':
      return 1.32
    case 'md':
    default:
      return 1.0
  }
}

/** Resolve semantic slide text color token into high-contrast sRGB hex for the active palette. */
export function resolvePptxTextColor(
  color: PptxTextColor,
  palette: PptxStyledPalette,
  tone: PptxSlideTone,
  isTitle: boolean,
): string {
  if (tone === 'contrast' && color === 'default') return palette.contrastText
  const isLightBg =
    palette.bg === 'FFFFFF' || palette.bg === 'FAF8F5' || palette.bg === 'FFFBEB'
  const effectiveLight = tone === 'contrast' ? !isLightBg : isLightBg
  switch (color) {
    case 'muted':
      return palette.mutedText
    case 'accent':
      return palette.accent
    case 'blue':
      return effectiveLight ? '1D4ED8' : '60A5FA'
    case 'green':
      return effectiveLight ? '047857' : '34D399'
    case 'amber':
      return effectiveLight ? 'B45309' : 'FBBF24'
    case 'red':
      return effectiveLight ? 'B91C1C' : 'F87171'
    case 'purple':
      return effectiveLight ? '6D28D9' : 'C084FC'
    case 'default':
    default:
      return isTitle ? palette.titleText : palette.bodyText
  }
}

/** Resolve slide canvas background hex for the active slide tone. */
export function resolvePptxSlideBackground(
  tone: PptxSlideTone,
  palette: PptxStyledPalette,
): string {
  switch (tone) {
    case 'surface':
      return palette.surface
    case 'accent':
      return palette.accentBg
    case 'contrast':
      return palette.contrastBg
    case 'default':
    default:
      return palette.bg
  }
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

function parseCommentDirective(trimmed: string): { key: string; value: string } | null {
  if (!trimmed.startsWith('<!--') || !trimmed.endsWith('-->')) return null
  const inner = trimmed.slice(4, -3).trim()
  const colonIdx = inner.indexOf(':')
  if (colonIdx < 0) return { key: inner.toLowerCase(), value: '' }
  return {
    key: inner.slice(0, colonIdx).trim().toLowerCase(),
    value: inner.slice(colonIdx + 1).trim(),
  }
}

/**
 * Parse a slide deck Markdown string into structured PPTX deck metadata,
 * per-slide layout/style metadata, column-split bodies, and speaker notes.
 * Strictly linear O(N).
 */
export function parseRichSlidesForPptx(content: string, maxSlides = 200): ParsedPptxRichDeck {
  const deckMeta: PptxDeckMeta = { theme: null, fontFamily: 'sans' }
  const rawSlides = splitSlides(content).slice(0, maxSlides)
  const inputSlides = rawSlides.length > 0 ? rawSlides : ['# Empty Presentation']
  const slides: ParsedPptxRichSlide[] = []

  for (const rawSlide of inputSlides) {
    const lines = rawSlide.replace(/\r\n/g, '\n').split('\n')
    const leftLines: string[] = []
    const rightLines: string[] = []
    const noteLines: string[] = []
    let hasColumnBreak = false
    let inRemarkNotes = false
    let fenceChar: '`' | '~' | '' = ''
    let fenceLen = 0

    const meta: PptxSlideMeta = {
      layout: 'content',
      fontScale: 'md',
      align: 'left',
      textColor: 'default',
      tone: 'default',
    }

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
        ;(hasColumnBreak ? rightLines : leftLines).push(line)
        continue
      }
      const open = matchFenceOpen(line)
      if (open) {
        fenceChar = open.char
        fenceLen = open.len
        ;(hasColumnBreak ? rightLines : leftLines).push(line)
        continue
      }

      const trimmed = line.trim()
      if (trimmed === '???') {
        inRemarkNotes = true
        continue
      }

      const directive = parseCommentDirective(trimmed)
      if (directive) {
        if (directive.key === 'morehelm-deck') {
          const obj = parseJsonObjectSafe(directive.value)
          if (obj) {
            if (typeof obj.theme === 'string' && VALID_THEMES.has(obj.theme)) {
              deckMeta.theme = obj.theme as PptxDeckThemeName
            }
            if (typeof obj.fontFamily === 'string' && VALID_FONTS.has(obj.fontFamily)) {
              deckMeta.fontFamily = obj.fontFamily as PptxFontFamily
            }
          }
          continue
        }
        if (directive.key === 'slide-meta') {
          const obj = parseJsonObjectSafe(directive.value)
          if (obj) {
            if (typeof obj.layout === 'string' && VALID_LAYOUTS.has(obj.layout)) {
              meta.layout = obj.layout as PptxSlideLayout
            }
            if (typeof obj.fontFamily === 'string' && VALID_FONTS.has(obj.fontFamily)) {
              meta.fontFamily = obj.fontFamily as PptxFontFamily
            }
            if (typeof obj.fontScale === 'string' && VALID_SCALES.has(obj.fontScale)) {
              meta.fontScale = obj.fontScale as PptxFontScale
            }
            if (typeof obj.align === 'string' && VALID_ALIGNS.has(obj.align)) {
              meta.align = obj.align as PptxSlideAlign
            }
            if (typeof obj.textColor === 'string' && VALID_COLORS.has(obj.textColor)) {
              meta.textColor = obj.textColor as PptxTextColor
            }
            if (typeof obj.tone === 'string' && VALID_TONES.has(obj.tone)) {
              meta.tone = obj.tone as PptxSlideTone
            }
          }
          continue
        }
        if (directive.key === 'speaker-notes' || directive.key === 'notes') {
          if (directive.value) {
            noteLines.push(directive.value.replaceAll('\\n', '\n'))
          }
          continue
        }
        if (directive.key === 'column-break') {
          hasColumnBreak = true
          continue
        }
      }

      if (trimmed.toLowerCase().startsWith('notes:')) {
        const noteText = trimmed.slice(6).trim()
        if (noteText) noteLines.push(noteText)
        continue
      }

      ;(hasColumnBreak ? rightLines : leftLines).push(line)
    }

    const leftBody = leftLines.join('\n').trim()
    const rightBody = rightLines.join('\n').trim()
    const combinedBody = hasColumnBreak && rightBody ? `${leftBody}\n\n${rightBody}` : leftBody

    slides.push({
      meta,
      body: combinedBody,
      leftBody,
      rightBody,
      hasColumnBreak,
      notes: noteLines.join('\n').trim(),
    })
  }

  return { deckMeta, slides }
}
