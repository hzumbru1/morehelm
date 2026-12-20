import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCENT_CACHE_KEY,
  ACCENT_PRESETS,
  ACCENT_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyTheme,
  computeAccentTokens,
  contrastRatio,
  getXtermTheme,
  initTheme,
  normalizeHex,
  readStoredAccent,
  readStoredSurfaceMode,
  subscribeThemeChange,
} from '../apps/web/src/theme/themeEngine.ts'
import type { SurfaceMode } from '../apps/web/src/theme/themeEngine.ts'

const MODES: readonly SurfaceMode[] = ['dark', 'oled', 'light']
const SURFACE_BG: Record<SurfaceMode, string> = {
  dark: '#161616',
  oled: '#000000',
  light: '#ffffff',
}
const LAYER_01_BG: Record<SurfaceMode, string> = {
  dark: '#212124',
  oled: '#0d0d10',
  light: '#f4f4f4',
}

const REQUIRED_TOKEN_KEYS = [
  '--accent',
  '--accent-strong',
  '--on-accent',
  '--accent-container',
  '--on-accent-container',
  '--accent-border',
  '--selected',
  '--selected-border',
  '--focus-ring',
  '--accent-2',
] as const

const EXTREME_SEEDS = ['#ffff00', '#000000', '#ffffff', '#ff0000', '#00ff00'] as const

function installMockDom(initialStorage: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initialStorage))
  const styleProps = new Map<string, string>()
  const dataset: Record<string, string | undefined> = {}
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  let metaThemeColor = '#161616'

  const localStorageMock = {
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null
    },
    setItem(key: string, value: string) {
      store.set(key, String(value))
    },
    removeItem(key: string) {
      store.delete(key)
    },
  }

  const metaEl = {
    getAttribute(name: string) {
      return name === 'content' ? metaThemeColor : null
    },
    setAttribute(name: string, value: string) {
      if (name === 'content') metaThemeColor = value
    },
  }

  const documentMock = {
    documentElement: {
      dataset,
      style: {
        setProperty(name: string, value: string) {
          styleProps.set(name, value)
        },
        getPropertyValue(name: string) {
          return styleProps.get(name) ?? ''
        },
        removeProperty(name: string) {
          styleProps.delete(name)
        },
      },
    },
    querySelector(selector: string) {
      if (selector === 'meta[name="theme-color"]') return metaEl
      return null
    },
  }

  const windowMock = {
    localStorage: localStorageMock,
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(event: { type: string; detail?: unknown; key?: string | null }) {
      const set = listeners.get(event.type)
      if (set) {
        for (const fn of set) fn(event)
      }
      return true
    },
    getComputedStyle() {
      return {
        getPropertyValue(prop: string) {
          return styleProps.get(prop) ?? ''
        },
      }
    },
  }

  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage
  const prevCustomEvent = (globalThis as Record<string, unknown>).CustomEvent

  ;(globalThis as Record<string, unknown>).window = windowMock
  ;(globalThis as Record<string, unknown>).document = documentMock
  ;(globalThis as Record<string, unknown>).localStorage = localStorageMock
  if (typeof globalThis.CustomEvent === 'undefined') {
    ;(globalThis as Record<string, unknown>).CustomEvent = class MockCustomEvent {
      type: string
      detail: unknown
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type
        this.detail = init?.detail
      }
    }
  }

  return {
    store,
    styleProps,
    dataset,
    getMetaThemeColor: () => metaThemeColor,
    dispatchStorage(key: string) {
      windowMock.dispatchEvent({ type: 'storage', key })
    },
    restore() {
      ;(globalThis as Record<string, unknown>).window = prevWindow
      ;(globalThis as Record<string, unknown>).document = prevDocument
      ;(globalThis as Record<string, unknown>).localStorage = prevLocalStorage
      ;(globalThis as Record<string, unknown>).CustomEvent = prevCustomEvent
    },
  }
}

test('ACCENT_PRESETS defines the 6 canonical curated presets with violet default', () => {
  assert.equal(ACCENT_PRESETS.length, 6)
  assert.deepEqual(
    ACCENT_PRESETS.map((p) => p.id),
    ['violet', 'blue', 'teal', 'sage', 'amber', 'rose'],
  )
  assert.equal(ACCENT_PRESETS[0]?.hex, '#7c5cbf')
})

test('all 3 surface modes x 6 accent presets emit required tokens and pass WCAG AA contrast', () => {
  for (const mode of MODES) {
    const surfaceBg = SURFACE_BG[mode]
    const layer01Bg = LAYER_01_BG[mode]
    for (const preset of ACCENT_PRESETS) {
      const tokens = computeAccentTokens(mode, preset.hex)
      for (const key of REQUIRED_TOKEN_KEYS) {
        assert.ok(tokens[key], `${mode}/${preset.id} must define ${key}`)
        assert.match(tokens[key]!, /^#[0-9a-f]{6}$/i, `${mode}/${preset.id} ${key} must be 6-digit hex`)
      }
      assert.equal(
        tokens['--accent-2'],
        tokens['--accent'],
        `${mode}/${preset.id} --accent-2 must alias --accent`,
      )

      const accentOnAccent = contrastRatio(tokens['--accent']!, tokens['--on-accent']!)
      assert.ok(
        accentOnAccent >= 4.5,
        `${mode}/${preset.id} --accent/${tokens['--accent']} vs --on-accent/${tokens['--on-accent']} contrast ${accentOnAccent.toFixed(2)} < 4.5`,
      )

      const containerContrast = contrastRatio(
        tokens['--accent-container']!,
        tokens['--on-accent-container']!,
      )
      assert.ok(
        containerContrast >= 4.5,
        `${mode}/${preset.id} --accent-container/${tokens['--accent-container']} vs --on-accent-container/${tokens['--on-accent-container']} contrast ${containerContrast.toFixed(2)} < 4.5`,
      )

      const accentVsBg = contrastRatio(tokens['--accent']!, surfaceBg)
      assert.ok(
        accentVsBg >= 3.0,
        `${mode}/${preset.id} --accent/${tokens['--accent']} vs ${surfaceBg} contrast ${accentVsBg.toFixed(2)} < 3.0`,
      )

      const accentVsLayer01 = contrastRatio(tokens['--accent']!, layer01Bg)
      assert.ok(
        accentVsLayer01 >= 3.0,
        `${mode}/${preset.id} --accent/${tokens['--accent']} vs layer-01 ${layer01Bg} contrast ${accentVsLayer01.toFixed(2)} < 3.0`,
      )
    }
  }
})

test('extreme custom seeds still satisfy WCAG AA contrast across all 3 surface modes', () => {
  for (const mode of MODES) {
    const surfaceBg = SURFACE_BG[mode]
    for (const seed of EXTREME_SEEDS) {
      const tokens = computeAccentTokens(mode, seed)
      const accentOnAccent = contrastRatio(tokens['--accent']!, tokens['--on-accent']!)
      assert.ok(
        accentOnAccent >= 4.5,
        `${mode}/${seed} --accent vs --on-accent contrast ${accentOnAccent.toFixed(2)} < 4.5`,
      )

      const containerContrast = contrastRatio(
        tokens['--accent-container']!,
        tokens['--on-accent-container']!,
      )
      assert.ok(
        containerContrast >= 4.5,
        `${mode}/${seed} --accent-container vs --on-accent-container contrast ${containerContrast.toFixed(2)} < 4.5`,
      )

      const accentVsBg = contrastRatio(tokens['--accent']!, surfaceBg)
      assert.ok(
        accentVsBg >= 3.0,
        `${mode}/${seed} --accent vs ${surfaceBg} contrast ${accentVsBg.toFixed(2)} < 3.0`,
      )
    }
  }
})

test('normalizeHex validates and normalizes hex inputs safely', () => {
  assert.equal(normalizeHex('#7C5CBF'), '#7c5cbf')
  assert.equal(normalizeHex('2563EB'), '#2563eb')
  assert.equal(normalizeHex('  #abc  '), '#aabbcc')
  assert.equal(normalizeHex('xyz'), null)
  assert.equal(normalizeHex(''), null)
  assert.equal(normalizeHex('#12345'), null)
  assert.equal(normalizeHex('#1234567'), null)
  assert.equal(normalizeHex('#gggggg'), null)
})

test('contrastRatio returns 21 for black/white and 1 for identical colors', () => {
  assert.ok(Math.abs(contrastRatio('#000000', '#ffffff') - 21) < 0.01)
  assert.ok(Math.abs(contrastRatio('#7c5cbf', '#7c5cbf') - 1) < 0.01)
})

test('malformed localStorage values and corrupt accent cache never throw and fall back safely', () => {
  const env = installMockDom({
    [THEME_STORAGE_KEY]: 'bogus',
    [ACCENT_STORAGE_KEY]: 'not-a-valid-accent',
    [ACCENT_CACHE_KEY]: '{"mode":"dark","tokens":{TRUNCATED',
  })
  try {
    assert.equal(readStoredSurfaceMode(), 'dark')
    assert.equal(readStoredAccent(), 'violet')
    const state = initTheme()
    assert.deepEqual(state, { mode: 'dark', accent: 'violet' })
    assert.equal(env.dataset.theme, 'dark')
    assert.equal(env.getMetaThemeColor(), '#161616')
    assert.ok(env.styleProps.get('--accent'))
  } finally {
    env.restore()
  }
})

test('applyTheme persists mode/accent/cache, updates theme-color, notifies subscribers, and updates xterm theme', () => {
  const env = installMockDom()
  try {
    const events: Array<{ mode: SurfaceMode; accent: string }> = []
    const unsub = subscribeThemeChange((state) => events.push(state))

    applyTheme('oled', 'blue', true)
    assert.equal(env.dataset.theme, 'oled')
    assert.equal(env.store.get(THEME_STORAGE_KEY), 'oled')
    assert.equal(env.store.get(ACCENT_STORAGE_KEY), 'blue')
    assert.equal(env.getMetaThemeColor(), '#000000')
    assert.equal(events.length, 1)
    assert.deepEqual(events[0], { mode: 'oled', accent: 'blue' })

    const parsedCache = JSON.parse(env.store.get(ACCENT_CACHE_KEY)!) as {
      mode: string
      tokens: Record<string, string>
    }
    assert.equal(parsedCache.mode, 'oled')
    assert.ok(parsedCache.tokens['--accent'])

    const xtermOled = getXtermTheme()
    assert.equal(xtermOled.background, '#08080b')
    assert.equal(xtermOled.foreground, '#f4f4f6')
    assert.equal(xtermOled.cursor, parsedCache.tokens['--accent'])

    // Simulate cross-window storage event changing theme to light + custom hex
    env.store.set(THEME_STORAGE_KEY, 'light')
    env.store.set(ACCENT_STORAGE_KEY, '#c87d28')
    env.dispatchStorage(THEME_STORAGE_KEY)
    assert.equal(env.dataset.theme, 'light')
    assert.equal(env.getMetaThemeColor(), '#ffffff')
    assert.equal(events.length, 2)
    assert.deepEqual(events[1], { mode: 'light', accent: '#c87d28' })

    const xtermLight = getXtermTheme()
    assert.equal(xtermLight.background, '#f4f4f6')
    assert.equal(xtermLight.foreground, '#161616')

    unsub()
  } finally {
    env.restore()
  }
})
