import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clampPaneWidth,
  readStoredPaneWidth,
  writeStoredPaneWidth,
} from '../apps/web/src/ui/resize.ts'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))
const UI_DIR = join(PROJECT_ROOT, 'apps/web/src/ui')
const PRIMITIVES_CSS_PATH = join(PROJECT_ROOT, 'apps/web/src/styles/primitives.css')

const COMPONENT_FILES = [
  'Button.tsx',
  'ButtonGroup.tsx',
  'SectionCard.tsx',
  'Field.tsx',
  'Input.tsx',
  'Switch.tsx',
  'Dialog.tsx',
  'Tabs.tsx',
  'Popover.tsx',
  'DropdownMenu.tsx',
  'Tooltip.tsx',
  'Banner.tsx',
  'Tag.tsx',
  'DataTable.tsx',
  'ListRow.tsx',
  'EmptyState.tsx',
  'AppearanceControls.tsx',
  'ResizeHandle.tsx',
  'resize.ts',
  'Icon.tsx',
  'StatusDot.tsx',
  'MeterBar.tsx',
  'SettingsGroup.tsx',
  'SettingsItemRow.tsx',
  'FoldedSection.tsx',
  'index.ts',
] as const

const REQUIRED_EXPORTS = [
  'Button',
  'ButtonGroup',
  'SectionCard',
  'Field',
  'FieldGrid',
  'Input',
  'Textarea',
  'Select',
  'Switch',
  'Dialog',
  'Tabs',
  'TabsList',
  'TabsTrigger',
  'TabsContent',
  'Popover',
  'DropdownMenu',
  'DropdownMenuItem',
  'DropdownMenuSeparator',
  'TooltipProvider',
  'Tooltip',
  'Banner',
  'Tag',
  'DataTable',
  'ListRow',
  'EmptyState',
  'AppearanceControls',
  'ResizeHandle',
  'useResizablePane',
  'clampPaneWidth',
  'Icon',
  'ICON_NAMES',
  'StatusDot',
  'MeterBar',
  'SettingsGroup',
  'SettingsItemRow',
  'FoldedSection',
] as const

test('all UI primitive files and barrel index.ts exist under apps/web/src/ui/', () => {
  const missing = COMPONENT_FILES.filter((file) => !existsSync(join(UI_DIR, file)))
  assert.deepEqual(missing, [], `Missing UI primitive files: ${missing.join(', ')}`)
})

test('apps/web/src/ui/index.ts exports every required typed primitive', () => {
  const barrel = readFileSync(join(UI_DIR, 'index.ts'), 'utf8')
  const missing = REQUIRED_EXPORTS.filter(
    (name) => !new RegExp(`\\b${name}\\b`).test(barrel),
  )
  assert.deepEqual(missing, [], `Missing exports in ui/index.ts: ${missing.join(', ')}`)
})

test('Dialog.tsx wraps @radix-ui/react-dialog Portal with role="dialog", aria-modal="true", and dismissible guard', () => {
  const src = readFileSync(join(UI_DIR, 'Dialog.tsx'), 'utf8')
  assert.match(src, /@radix-ui\/react-dialog/)
  assert.match(src, /Portal/)
  assert.match(src, /role="dialog"/)
  assert.match(src, /aria-modal="true"/)
  assert.match(src, /dismissible/)
  assert.match(src, /onEscapeKeyDown/)
  assert.match(src, /onPointerDownOutside/)
})

test('Radix overlay & control primitives use Portals and collisionPadding={12}', () => {
  const popover = readFileSync(join(UI_DIR, 'Popover.tsx'), 'utf8')
  assert.match(popover, /@radix-ui\/react-popover/)
  assert.match(popover, /Portal/)
  assert.match(popover, /collisionPadding/)
  assert.match(popover, /tooltip\?:/)

  const menu = readFileSync(join(UI_DIR, 'DropdownMenu.tsx'), 'utf8')
  assert.match(menu, /@radix-ui\/react-dropdown-menu/)
  assert.match(menu, /Portal/)
  assert.match(menu, /collisionPadding/)

  const tooltip = readFileSync(join(UI_DIR, 'Tooltip.tsx'), 'utf8')
  assert.match(tooltip, /@radix-ui\/react-tooltip/)
  assert.match(tooltip, /Portal/)
  assert.match(tooltip, /collisionPadding/)

  const tabs = readFileSync(join(UI_DIR, 'Tabs.tsx'), 'utf8')
  assert.match(tabs, /@radix-ui\/react-tabs/)

  const sw = readFileSync(join(UI_DIR, 'Switch.tsx'), 'utf8')
  assert.match(sw, /@radix-ui\/react-switch/)
})

test('styles/primitives.css enforces z-index tokens, 3px dialog accent top border, flex: none on .ui-list-row, and 8px wrapping ButtonGroup', () => {
  const css = readFileSync(PRIMITIVES_CSS_PATH, 'utf8')

  const dialogOverlay = css.match(/^\.ui-dialog-overlay\s*\{([^}]*)\}/m)
  assert.ok(dialogOverlay, '.ui-dialog-overlay rule must exist in primitives.css')
  assert.match(dialogOverlay[1], /z-index:\s*var\(--z-modal\)/)

  const dialogContent = css.match(/^\.ui-dialog-content\s*\{([^}]*)\}/m)
  assert.ok(dialogContent, '.ui-dialog-content rule must exist in primitives.css')
  assert.match(dialogContent[1], /z-index:\s*var\(--z-modal\)/)
  assert.match(dialogContent[1], /border-top:\s*3px solid var\(--accent\)/)

  for (const selector of ['.ui-popover-content', '.ui-menu-content', '.ui-tooltip-content']) {
    const escaped = selector.replace('.', '\\.')
    const match = css.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm'))
    assert.ok(match, `${selector} rule must exist in primitives.css`)
    assert.match(match[1], /z-index:\s*var\(--z-popover\)/, `${selector} must use --z-popover`)
  }

  const listRow = css.match(/^\.ui-list-row\s*\{([^}]*)\}/m)
  assert.ok(listRow, '.ui-list-row rule must exist in primitives.css')
  assert.match(listRow[1], /flex:\s*none/)

  const btnGroup = css.match(/^\.ui-btn-group\s*\{([^}]*)\}/m)
  assert.ok(btnGroup, '.ui-btn-group rule must exist in primitives.css')
  assert.match(btnGroup[1], /flex-wrap:\s*wrap/)
  assert.match(btnGroup[1], /gap:\s*(?:var\(--btn-gap\)|8px)/)

  const resizeHandle = css.match(/^\.ui-resize-handle\s*\{([^}]*)\}/m)
  assert.ok(resizeHandle, '.ui-resize-handle rule must exist in primitives.css')
  assert.match(resizeHandle[1], /cursor:\s*col-resize/)

  for (const selector of [
    '.ui-status-dot',
    '.ui-status-dot-working',
    '.ui-meter-track',
    '.ui-settings-group',
    '.ui-settings-item',
    '.ui-folded',
  ]) {
    const escaped = selector.replace('.', '\\.')
    const match = css.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm'))
    assert.ok(match, `${selector} rule must exist in primitives.css`)
  }
  assert.match(css, /@keyframes\s+settings-search-target-pulse\b/)
})

test('ResizeHandle exposes accessible separator semantics and clampPaneWidth/storage helpers enforce bounds safely', () => {
  const src = readFileSync(join(UI_DIR, 'ResizeHandle.tsx'), 'utf8')
  assert.match(src, /role="separator"/)
  assert.match(src, /aria-orientation="vertical"/)
  assert.match(src, /aria-valuenow=/)

  assert.equal(clampPaneWidth(100, 220, 480), 220)
  assert.equal(clampPaneWidth(900, 220, 480), 480)
  assert.equal(clampPaneWidth(420, 220, 480, 360), 360)
  assert.equal(clampPaneWidth(Number.NaN, 220, 480), 220)
  assert.equal(clampPaneWidth(312.6, 220, 480), 313)

  const backing = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, v)
    },
  }
  assert.equal(readStoredPaneWidth('k', 268, 220, 480, fakeStorage), 268)
  writeStoredPaneWidth('k', 340, fakeStorage)
  assert.equal(readStoredPaneWidth('k', 268, 220, 480, fakeStorage), 340)
  backing.set('k', 'not-a-number')
  assert.equal(readStoredPaneWidth('k', 268, 220, 480, fakeStorage), 268)
  backing.set('k', '9999')
  assert.equal(readStoredPaneWidth('k', 268, 220, 480, fakeStorage), 480)
})
