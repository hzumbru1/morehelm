import { Hct, TonalPalette, argbFromHex, hexFromArgb } from '@material/material-color-utilities'

export type SurfaceMode = 'dark' | 'oled' | 'light'
export type AccentPresetId = 'violet' | 'blue' | 'teal' | 'sage' | 'amber' | 'rose'

export interface AccentPreset {
  id: AccentPresetId
  label: string
  hex: string
}

export const ACCENT_PRESETS: readonly AccentPreset[] = [
  { id: 'violet', label: 'Violet', hex: '#7c5cbf' },
  { id: 'blue', label: 'Blue', hex: '#2563eb' },
  { id: 'teal', label: 'Teal', hex: '#0d9488' },
  { id: 'sage', label: 'Sage', hex: '#3f8f5a' },
  { id: 'amber', label: 'Amber', hex: '#c87d28' },
  { id: 'rose', label: 'Rose', hex: '#c44d6e' },
] as const

export const THEME_STORAGE_KEY = 'overseeker-theme'
export const ACCENT_STORAGE_KEY = 'overseeker-accent'
export const ACCENT_CACHE_KEY = 'overseeker-accent-cache'

const DEFAULT_SURFACE_MODE: SurfaceMode = 'dark'
const DEFAULT_ACCENT_ID: AccentPresetId = 'violet'
const DEFAULT_ACCENT_HEX = '#7c5cbf'
const THEME_CHANGE_EVENT = 'overseeker:theme-change'

const SURFACE_META: Record<
  SurfaceMode,
  { bg: string; layer01: string; codeBg: string; text: string; themeColor: string; colorScheme: 'dark' | 'light' }
> = {
  dark: {
    bg: '#161616',
    layer01: '#212124',
    codeBg: '#1b1b1f',
    text: '#f4f4f4',
    themeColor: '#161616',
    colorScheme: 'dark',
  },
  oled: {
    bg: '#000000',
    layer01: '#0d0d10',
    codeBg: '#08080b',
    text: '#f4f4f6',
    themeColor: '#000000',
    colorScheme: 'dark',
  },
  light: {
    bg: '#ffffff',
    layer01: '#f4f4f4',
    codeBg: '#f4f4f6',
    text: '#161616',
    themeColor: '#ffffff',
    colorScheme: 'light',
  },
}

function isSurfaceMode(value: unknown): value is SurfaceMode {
  return value === 'dark' || value === 'oled' || value === 'light'
}

function findPreset(id: string): AccentPreset | undefined {
  return ACCENT_PRESETS.find((preset) => preset.id === id)
}

export function normalizeHex(input: string): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim().toLowerCase()
  const raw = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
  if (/^[0-9a-f]{6}$/.test(raw)) {
    return `#${raw}`
  }
  if (/^[0-9a-f]{3}$/.test(raw)) {
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`
  }
  return null
}

function relativeLuminance(hex: string): number {
  const normalized = normalizeHex(hex) ?? '#000000'
  const r = parseInt(normalized.slice(1, 3), 16) / 255
  const g = parseInt(normalized.slice(3, 5), 16) / 255
  const b = parseInt(normalized.slice(5, 7), 16) / 255
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
}

export function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA)
  const lumB = relativeLuminance(hexB)
  const lighter = Math.max(lumA, lumB)
  const darker = Math.min(lumA, lumB)
  return (lighter + 0.05) / (darker + 0.05)
}

function toneHex(palette: TonalPalette, tone: number): string {
  const clamped = Math.max(0, Math.min(100, Math.round(tone)))
  return hexFromArgb(palette.tone(clamped)).toLowerCase()
}

function stepToneForContrast(
  palette: TonalPalette,
  startTone: number,
  againstHexes: readonly string[],
  minRatio: number,
  direction: 'lighter' | 'darker',
): string {
  const step = direction === 'lighter' ? 2 : -2
  let tone = startTone
  while (tone >= 0 && tone <= 100) {
    const candidate = toneHex(palette, tone)
    if (againstHexes.every((bg) => contrastRatio(candidate, bg) >= minRatio)) {
      return candidate
    }
    tone += step
  }
  const fallback = direction === 'lighter' ? '#ffffff' : '#000000'
  if (againstHexes.every((bg) => contrastRatio(fallback, bg) >= minRatio)) {
    return fallback
  }
  return direction === 'lighter' ? '#ffffff' : '#000000'
}

function resolveAccentChoice(input: string | null | undefined): { value: string; hex: string } {
  if (typeof input === 'string') {
    const trimmed = input.trim().toLowerCase()
    const preset = findPreset(trimmed)
    if (preset) return { value: preset.id, hex: preset.hex }
    const hex = normalizeHex(trimmed)
    if (hex) return { value: hex, hex }
  }
  return { value: DEFAULT_ACCENT_ID, hex: DEFAULT_ACCENT_HEX }
}

export function computeAccentTokens(mode: SurfaceMode, seedHex: string): Record<string, string> {
  const safeMode: SurfaceMode = isSurfaceMode(mode) ? mode : DEFAULT_SURFACE_MODE
  const { hex: resolvedHex } = resolveAccentChoice(seedHex)
  const surface = SURFACE_META[safeMode]

  const sourceHct = Hct.fromInt(argbFromHex(resolvedHex))
  const palette = TonalPalette.fromHueAndChroma(sourceHct.hue, sourceHct.chroma)

  if (safeMode === 'light') {
    const accent = stepToneForContrast(
      palette,
      40,
      [surface.bg, surface.layer01],
      4.5,
      'darker',
    )
    const accentStrong = stepToneForContrast(
      palette,
      30,
      [surface.bg, surface.layer01],
      4.5,
      'darker',
    )
    let onAccent = toneHex(palette, 100)
    if (contrastRatio(accent, onAccent) < 4.5) {
      onAccent = stepToneForContrast(palette, 100, [accent], 4.5, 'lighter')
    }
    const accentContainer = toneHex(palette, 90)
    const onAccentContainer = stepToneForContrast(
      palette,
      15,
      [accentContainer],
      4.5,
      'darker',
    )
    const accentBorder = toneHex(palette, 75)
    const selected = toneHex(palette, 92)
    const selectedBorder = stepToneForContrast(
      palette,
      45,
      [surface.bg, surface.layer01],
      3.0,
      'darker',
    )

    return {
      '--accent': accent,
      '--accent-strong': accentStrong,
      '--on-accent': onAccent,
      '--accent-container': accentContainer,
      '--on-accent-container': onAccentContainer,
      '--accent-border': accentBorder,
      '--selected': selected,
      '--selected-border': selectedBorder,
      '--focus-ring': accent,
      '--accent-2': accent,
    }
  }

  // Dark and OLED surface modes
  const accent = stepToneForContrast(
    palette,
    75,
    [surface.bg, surface.layer01],
    4.5,
    'lighter',
  )
  const accentStrong = stepToneForContrast(
    palette,
    82,
    [surface.bg, surface.layer01],
    4.5,
    'lighter',
  )
  const onAccent = stepToneForContrast(palette, 12, [accent], 4.5, 'darker')
  const containerTone = safeMode === 'oled' ? 18 : 22
  const accentContainer = toneHex(palette, containerTone)
  const onAccentContainer = stepToneForContrast(
    palette,
    92,
    [accentContainer],
    4.5,
    'lighter',
  )
  const accentBorder = toneHex(palette, 36)

  return {
    '--accent': accent,
    '--accent-strong': accentStrong,
    '--on-accent': onAccent,
    '--accent-container': accentContainer,
    '--on-accent-container': onAccentContainer,
    '--accent-border': accentBorder,
    '--selected': accentContainer,
    '--selected-border': accent,
    '--focus-ring': accent,
    '--accent-2': accent,
  }
}

export function readStoredSurfaceMode(): SurfaceMode {
  try {
    const stored = globalThis.window?.localStorage?.getItem(THEME_STORAGE_KEY)
    return isSurfaceMode(stored) ? stored : DEFAULT_SURFACE_MODE
  } catch {
    return DEFAULT_SURFACE_MODE
  }
}

export function readStoredAccent(): string {
  try {
    const stored = globalThis.window?.localStorage?.getItem(ACCENT_STORAGE_KEY)
    return resolveAccentChoice(stored).value
  } catch {
    return DEFAULT_ACCENT_ID
  }
}

function applyTokensToDom(mode: SurfaceMode, tokens: Record<string, string>): void {
  const doc = globalThis.document
  if (!doc?.documentElement) return
  doc.documentElement.dataset.theme = mode
  const style = doc.documentElement.style
  for (const [key, value] of Object.entries(tokens)) {
    style.setProperty(key, value)
  }
  const meta = SURFACE_META[mode]
  const themeColorMeta = doc.querySelector('meta[name="theme-color"]')
  if (themeColorMeta) {
    themeColorMeta.setAttribute('content', meta.themeColor)
  }
  const colorSchemeMeta = doc.querySelector('meta[name="color-scheme"]')
  if (colorSchemeMeta) {
    colorSchemeMeta.setAttribute('content', meta.colorScheme)
  }
}

function writeAccentCache(mode: SurfaceMode, accent: string, tokens: Record<string, string>): void {
  try {
    globalThis.window?.localStorage?.setItem(
      ACCENT_CACHE_KEY,
      JSON.stringify({ mode, accent, tokens }),
    )
  } catch {
    /* private mode or quota limit: fall back to runtime tokens */
  }
}

export function applyTheme(
  mode: SurfaceMode,
  accent: string,
  persist = true,
): Record<string, string> {
  const safeMode: SurfaceMode = isSurfaceMode(mode) ? mode : DEFAULT_SURFACE_MODE
  const { value: safeAccent, hex } = resolveAccentChoice(accent)
  const tokens = computeAccentTokens(safeMode, hex)

  applyTokensToDom(safeMode, tokens)

  if (persist) {
    try {
      globalThis.window?.localStorage?.setItem(THEME_STORAGE_KEY, safeMode)
      globalThis.window?.localStorage?.setItem(ACCENT_STORAGE_KEY, safeAccent)
    } catch {
      /* storage unavailable */
    }
    writeAccentCache(safeMode, safeAccent, tokens)
  }

  try {
    globalThis.window?.dispatchEvent(
      new CustomEvent(THEME_CHANGE_EVENT, {
        detail: { mode: safeMode, accent: safeAccent },
      }),
    )
  } catch {
    /* non-DOM environment */
  }

  return tokens
}

export function initTheme(): { mode: SurfaceMode; accent: string } {
  const mode = readStoredSurfaceMode()
  const accent = readStoredAccent()
  const { hex } = resolveAccentChoice(accent)
  const tokens = computeAccentTokens(mode, hex)
  applyTokensToDom(mode, tokens)

  // Refresh cache if missing, corrupt, or out of sync so the next paint has zero flash.
  let cacheValid = false
  try {
    const raw = globalThis.window?.localStorage?.getItem(ACCENT_CACHE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { mode?: unknown; accent?: unknown; tokens?: unknown }
      if (
        parsed &&
        parsed.mode === mode &&
        parsed.accent === accent &&
        parsed.tokens &&
        typeof parsed.tokens === 'object'
      ) {
        cacheValid = true
      }
    }
  } catch {
    cacheValid = false
  }
  if (!cacheValid) {
    writeAccentCache(mode, accent, tokens)
  }

  return { mode, accent }
}

export function subscribeThemeChange(
  fn: (state: { mode: SurfaceMode; accent: string }) => void,
): () => void {
  const win = globalThis.window
  if (!win) return () => undefined

  const onCustom = (event: Event) => {
    const detail = (event as CustomEvent<{ mode?: unknown; accent?: unknown }>).detail
    const mode = isSurfaceMode(detail?.mode) ? detail.mode : readStoredSurfaceMode()
    const accent =
      typeof detail?.accent === 'string'
        ? resolveAccentChoice(detail.accent).value
        : readStoredAccent()
    fn({ mode, accent })
  }

  const onStorage = (event: StorageEvent) => {
    if (
      event.key !== null &&
      event.key !== THEME_STORAGE_KEY &&
      event.key !== ACCENT_STORAGE_KEY &&
      event.key !== ACCENT_CACHE_KEY
    ) {
      return
    }
    const mode = readStoredSurfaceMode()
    const accent = readStoredAccent()
    const { hex } = resolveAccentChoice(accent)
    const tokens = computeAccentTokens(mode, hex)
    applyTokensToDom(mode, tokens)
    fn({ mode, accent })
  }

  win.addEventListener(THEME_CHANGE_EVENT, onCustom)
  win.addEventListener('storage', onStorage)

  return () => {
    win.removeEventListener(THEME_CHANGE_EVENT, onCustom)
    win.removeEventListener('storage', onStorage)
  }
}

export function getXtermTheme(): {
  background: string
  foreground: string
  cursor: string
  selectionBackground: string
} {
  const rawTheme = globalThis.document?.documentElement?.dataset?.theme
  const mode: SurfaceMode = isSurfaceMode(rawTheme) ? rawTheme : readStoredSurfaceMode()
  const surface = SURFACE_META[mode]
  const fallbackTokens = computeAccentTokens(mode, resolveAccentChoice(readStoredAccent()).hex)

  let computedBg = ''
  let computedFg = ''
  let computedCursor = ''
  let computedSelection = ''

  try {
    const docEl = globalThis.document?.documentElement
    if (docEl && typeof globalThis.window?.getComputedStyle === 'function') {
      const style = globalThis.window.getComputedStyle(docEl)
      computedBg = style.getPropertyValue('--code-bg').trim()
      computedFg = style.getPropertyValue('--text').trim()
      computedCursor = style.getPropertyValue('--accent').trim()
      computedSelection = style.getPropertyValue('--selected').trim()
    }
  } catch {
    /* ignore */
  }

  return {
    background: computedBg || surface.codeBg,
    foreground: computedFg || surface.text,
    cursor: computedCursor || fallbackTokens['--accent']!,
    selectionBackground: computedSelection || fallbackTokens['--selected']!,
  }
}
