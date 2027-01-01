import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))
const WEB_SRC = join(PROJECT_ROOT, 'apps/web/src')

function walkExt(dir, ext) {
  let out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out = out.concat(walkExt(full, ext))
    else if (full.endsWith(ext)) out.push(full)
  }
  return out.sort()
}

function walkTsx(dir) {
  return walkExt(dir, '.tsx')
}

function walkAll(dir) {
  let out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out = out.concat(walkAll(full))
    else out.push(full)
  }
  return out.sort()
}

function extractInlineStyleBlocks(src) {
  const blocks = []
  const re = /\bstyle\s*=\s*\{\s*\{/g
  let match
  while ((match = re.exec(src)) !== null) {
    let depth = 1
    let i = match.index + match[0].length
    let quote = null
    while (i < src.length && depth > 0) {
      const ch = src[i]
      if (quote) {
        if (ch === '\\') {
          i += 2
          continue
        }
        if (ch === quote) quote = null
      } else {
        if (ch === '"' || ch === "'" || ch === '`') quote = ch
        else if (ch === '{') depth++
        else if (ch === '}') depth--
      }
      i++
    }
    blocks.push(src.slice(match.index + match[0].length, i - 1))
  }
  return blocks
}

const CSS_FILES = walkExt(WEB_SRC, '.css')
const STYLES = CSS_FILES.map((file) => readFileSync(file, 'utf8')).join('\n')

// Extract the body of the top-level (column-0) rule for a selector.
// Breakpoint variants are indented inside their @media blocks, so anchoring
// at line start selects the base rule — for .layout, the desktop rule —
// never a media-query override.
function baseRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = STYLES.match(new RegExp(`^${escaped} \\{([^}]*)\\}`, 'm'))
  assert.ok(match, `${selector} base rule must exist in styles.css`)
  return match[1]
}

test('desktop .layout bounds its grid row to the container height', () => {
  // Without an explicit row template the single grid row is content-sized.
  // WKWebView sizes that auto track by the tallest content in the row (the
  // always-mounted sidebar, Usage panel included), stretching .main-col and
  // the open pane far past the viewport: the pane's inner scroller never
  // engages and the excess is a blank stretch scrolled at document level.
  // The <=760px variant already declares this bound; the desktop rule must
  // too, so the row is container-height in every engine.
  assert.match(
    baseRule('.layout'),
    /grid-template-rows:\s*minmax\(0,\s*1fr\)/,
    '.layout must declare grid-template-rows: minmax(0, 1fr)',
  )
})

test('.app clips positioned descendants so document scrollHeight never leaks past 100dvh', () => {
  const rule = baseRule('.app')
  assert.match(rule, /position:\s*relative/, '.app must establish a containing block (position: relative)')
  assert.match(rule, /overflow:\s*hidden/, '.app must set overflow: hidden to prevent document scroll leaks')
})

// Pane body scrollers must contain overscroll (as .sidebar, .chat-scroll
// and .help-body already do) so hitting a pane's end cannot chain momentum
// to a root scroller.
for (const selector of [
  '.workspace-body',
  '.settings-body',
  '.search-body',
  '.scheduled-body',
  '.activity-body',
  '.audit-body',
  '.sidebar-scroll',
  '.workspace-overview',
  '.devices-body',
  '.usage-body',
]) {
  test(`${selector} contains overscroll instead of chaining it to the document`, () => {
    assert.match(baseRule(selector), /overscroll-behavior:\s*contain/)
  })
}

test('.workspace-grid keeps same-row cards at their own height', () => {
  // A grid's default align-items: stretch makes every card in a row as tall
  // as the tallest, leaving blank space inside the shorter cards.
  assert.match(baseRule('.workspace-grid'), /align-items:\s*start/)
})

test('.ui-dialog-overlay and .ui-dialog-content are fixed overlays using --z-modal', () => {
  const overlayRule = baseRule('.ui-dialog-overlay')
  assert.match(overlayRule, /position:\s*fixed/, '.ui-dialog-overlay must be position: fixed')
  assert.match(overlayRule, /inset:\s*0/, '.ui-dialog-overlay must cover the viewport (inset: 0)')
  assert.match(overlayRule, /z-index:\s*var\(--z-modal\)/, '.ui-dialog-overlay must use --z-modal')

  const contentRule = baseRule('.ui-dialog-content')
  assert.match(contentRule, /position:\s*fixed/, '.ui-dialog-content must be position: fixed')
  assert.match(contentRule, /z-index:\s*var\(--z-modal\)/, '.ui-dialog-content must use --z-modal')
  assert.match(
    contentRule,
    /border-top:\s*3px solid var\(--accent\)/,
    '.ui-dialog-content must declare the 3px top accent border',
  )
})

test('mobile .sidebar drawer slides from left: 0 above .sidebar-backdrop using z-index tokens', () => {
  assert.match(
    STYLES,
    /@media \(max-width:\s*760px\)[\s\S]*?\.sidebar\s*\{[^}]*left:\s*0;[\s\S]*?z-index:\s*var\(--z-sidebar\);/,
    'mobile .sidebar must start at left: 0 with z-index: var(--z-sidebar)',
  )
  assert.match(
    STYLES,
    /@media \(max-width:\s*760px\)[\s\S]*?\.sidebar-backdrop\s*\{[^}]*left:\s*0;[\s\S]*?z-index:\s*var\(--z-backdrop\);/,
    'mobile .sidebar-backdrop must cover from left: 0 with z-index: var(--z-backdrop)',
  )
})

test('every static className used in apps/web/src TSX is defined in styles.css', () => {
  const cssClasses = new Set([...STYLES.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)].map((m) => m[1]))
  const missing = []
  for (const file of walkTsx(WEB_SRC)) {
    const src = readFileSync(file, 'utf8')
    for (const match of src.matchAll(/className=["'`]([^"'`]+)["'`]/g)) {
      const cleaned = match[1].replace(/\$\{[^}]+\}/g, ' ')
      for (const token of cleaned.split(/\s+/)) {
        if (!token || !/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(token)) continue
        if (!cssClasses.has(token)) {
          missing.push(`${relative(WEB_SRC, file)}: .${token}`)
        }
      }
    }
  }
  const uniqueMissing = [...new Set(missing)].sort()
  assert.deepEqual(
    uniqueMissing,
    [],
    `Undefined CSS classes in JSX (add to styles.css or reuse a token from docs/DESIGN.md):\n  ${uniqueMissing.join('\n  ')}`,
  )
})

test('every CSS custom property var(--*) used in apps/web/src is defined in styles.css', () => {
  const definedVars = new Set([...STYLES.matchAll(/--([a-zA-Z0-9_-]+)\s*:/g)].map((m) => `--${m[1]}`))
  const files = [...walkTsx(WEB_SRC), ...CSS_FILES]
  const missing = []
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    for (const match of src.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      if (!definedVars.has(match[1])) {
        missing.push(`${relative(WEB_SRC, file)}: ${match[1]}`)
      }
    }
  }
  const uniqueMissing = [...new Set(missing)].sort()
  assert.deepEqual(
    uniqueMissing,
    [],
    `Undefined CSS variables referenced in apps/web/src (use canonical tokens from docs/DESIGN.md):\n  ${uniqueMissing.join('\n  ')}`,
  )
})

test('no legacy max-width:900px rule stacks .layout above the 760px mobile drawer breakpoint', () => {
  assert.doesNotMatch(
    STYLES,
    /@media\s*\(max-width:\s*900px\)\s*\{\s*\.layout\s*\{/,
    '.layout must stay 2-column above 760px so tablet viewports (761px–900px) do not stack sidebar over chat',
  )
})

test('.interactive-app-view uses a themed panel surface rather than raw #fff behind dark-mode buttons', () => {
  const rule = baseRule('.interactive-app-view')
  assert.doesNotMatch(rule, /background:\s*#fff/i, '.interactive-app-view must not force white background behind themed toolbar buttons')
  assert.match(rule, /background:\s*var\(--panel\)/, '.interactive-app-view should use var(--panel)')
})

test('.file-entry prevents flex shrinking so large directory listings cannot collapse rows', () => {
  const rule = baseRule('.file-entry')
  assert.match(
    rule,
    /(?:flex:\s*none|flex-shrink:\s*0)/,
    '.file-entry must set flex: none (or flex-shrink: 0) inside the flex-column .file-list',
  )
})

test('no JSX text contains literal \\u00b7 escapes or wraps entire Settings sections in .instance-section', () => {
  const badEscapes = []
  const badSectionWrappers = []
  for (const file of walkTsx(WEB_SRC)) {
    const src = readFileSync(file, 'utf8')
    if (/>[^<]*\\u00b7[^<]*</.test(src)) {
      badEscapes.push(relative(WEB_SRC, file))
    }
    if (/className="instance-section"\s+aria-label=/.test(src)) {
      badSectionWrappers.push(relative(WEB_SRC, file))
    }
  }
  assert.deepEqual(badEscapes, [], `Literal \\u00b7 escape rendered in JSX text: ${badEscapes.join(', ')}`)
  assert.deepEqual(
    badSectionWrappers,
    [],
    `Full settings section wrapped in uppercase .instance-section instead of .settings-section: ${badSectionWrappers.join(', ')}`,
  )
})

test('no raw className="modal-backdrop" or raw role="dialog" outside apps/web/src/ui/Dialog.tsx', () => {
  const violations = []
  for (const file of walkTsx(WEB_SRC)) {
    const rel = relative(WEB_SRC, file).replace(/\\/g, '/')
    const src = readFileSync(file, 'utf8')
    if (
      /className\s*=\s*(?:["'`][^"'`]*\bmodal-backdrop\b[^"'`]*["'`]|\{[^}]*\bmodal-backdrop\b[^}]*\})/.test(
        src,
      )
    ) {
      violations.push(`${rel}: raw modal-backdrop className (use ui/Dialog instead)`)
    }
    if (
      rel !== 'ui/Dialog.tsx' &&
      /\brole\s*=\s*(?:["'`]dialog["'`]|\{\s*["'`]dialog["'`]\s*\})/.test(src)
    ) {
      violations.push(`${rel}: raw role="dialog" (compose ui/Dialog instead)`)
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Raw modal/dialog markup found outside apps/web/src/ui/Dialog.tsx:\n  ${violations.join('\n  ')}`,
  )
})

test('no hardcoded #hex color literals inside JSX style={{ ... }} outside theme/ and AppearanceControls.tsx', () => {
  const violations = []
  const hexRe = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g
  for (const file of walkTsx(WEB_SRC)) {
    const rel = relative(WEB_SRC, file).replace(/\\/g, '/')
    if (rel.startsWith('theme/') || rel === 'ui/AppearanceControls.tsx') continue
    const src = readFileSync(file, 'utf8')
    for (const block of extractInlineStyleBlocks(src)) {
      for (const m of block.matchAll(hexRe)) {
        violations.push(`${rel}: ${m[0]}`)
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Hardcoded hex color literal(s) in JSX style={{ ... }} (use CSS tokens in styles/tokens.css instead):\n  ${violations.join('\n  ')}`,
  )
})

test('no arbitrary numeric zIndex or borderRadius overrides inside JSX style={{ ... }}', () => {
  const violations = []
  const zIndexRe = /\bzIndex\s*:\s*(?!['"`]var\(--z-[a-z-]+\)['"`])[^,}\n]+/g
  const borderRadiusRe = /\bborderRadius\s*:\s*[^,}\n]+/g
  for (const file of walkTsx(WEB_SRC)) {
    const rel = relative(WEB_SRC, file).replace(/\\/g, '/')
    const src = readFileSync(file, 'utf8')
    for (const block of extractInlineStyleBlocks(src)) {
      for (const m of block.matchAll(zIndexRe)) {
        violations.push(`${rel}: ${m[0].trim()}`)
      }
      for (const m of block.matchAll(borderRadiusRe)) {
        violations.push(`${rel}: ${m[0].trim()}`)
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Inline zIndex or borderRadius override(s) in JSX style={{ ... }} (use --z-* tokens, src/ui/ portals, or CSS classes):\n  ${violations.join('\n  ')}`,
  )
})

test('zero external font or CDN URLs in web source, index.html, desktop setup.html, and built dist', () => {
  const cdnRe = /(?:fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|unpkg\.com)/i
  const targets = [
    ...walkAll(WEB_SRC),
    join(PROJECT_ROOT, 'apps/web/index.html'),
    join(PROJECT_ROOT, 'apps/desktop/src/setup.html'),
  ]
  const publicDir = join(PROJECT_ROOT, 'apps/web/public')
  if (existsSync(publicDir)) {
    for (const file of walkAll(publicDir)) {
      if (/\.(?:html|js|css|webmanifest|svg)$/.test(file)) targets.push(file)
    }
  }
  const distDir = join(PROJECT_ROOT, 'apps/web/dist')
  if (existsSync(distDir)) {
    for (const file of walkAll(distDir)) {
      if (/\.(?:html|js|css)$/.test(file)) targets.push(file)
    }
  }

  const violations = []
  for (const file of targets) {
    if (!existsSync(file)) continue
    const src = readFileSync(file, 'utf8')
    const match = src.match(cdnRe)
    if (match) {
      violations.push(`${relative(PROJECT_ROOT, file)}: ${match[0]}`)
    }
  }
  assert.deepEqual(
    violations,
    [],
    `External font/CDN URL(s) detected (MoreHelm must remain 100% offline-bundled):\n  ${violations.join('\n  ')}`,
  )
})

test('softened precision radius scale tokens and key surfaces are wired in styles/*.css', () => {
  const tokens = readFileSync(join(WEB_SRC, 'styles/tokens.css'), 'utf8')
  assert.match(tokens, /--radius-sm:\s*6px;/, 'tokens.css must define --radius-sm: 6px')
  assert.match(tokens, /--radius-md:\s*8px;/, 'tokens.css must define --radius-md: 8px')
  assert.match(tokens, /--radius-lg:\s*12px;/, 'tokens.css must define --radius-lg: 12px')
  assert.match(tokens, /--radius-pill:\s*9999px;/, 'tokens.css must define --radius-pill: 9999px')
  assert.match(tokens, /--radius:\s*var\(--radius-sm\);/, 'tokens.css must alias --radius to var(--radius-sm)')

  assert.match(baseRule('.ui-dialog-content'), /border-radius:\s*var\(--radius-lg\)/, '.ui-dialog-content must use --radius-lg')
  assert.match(baseRule('.ui-dialog-content'), /overflow:\s*hidden/, '.ui-dialog-content must clip the 3px top accent bar cleanly')
  assert.match(baseRule('.composer'), /border-radius:\s*var\(--radius-lg\)/, '.composer must use --radius-lg')
  assert.match(baseRule('.ui-card'), /border-radius:\s*var\(--radius-md\)/, '.ui-card must use --radius-md')
  assert.match(baseRule('.ui-popover-content'), /border-radius:\s*var\(--radius-md\)/, '.ui-popover-content must use --radius-md')
  assert.match(baseRule('.ui-menu-content'), /border-radius:\s*var\(--radius-md\)/, '.ui-menu-content must use --radius-md')
  assert.match(STYLES, /@keyframes\s+settings-search-target-pulse\b/, 'settings-search-target-pulse keyframe must exist for Settings search')
})

test('phone cameras and controls are kept clear in one place, on every edge', () => {
  // Bars that each added their own inset left the chat top bar under the island, and nothing above 760px had any.
  const uses = [...STYLES.matchAll(/env\(safe-area-inset-(\w+)/g)].map((m) => m[1]).sort()
  assert.deepEqual(uses, ['bottom', 'left', 'right', 'top'], 'use the --safe-* tokens; .app already keeps its content inside them')
  const everyEdge = /padding:\s*var\(--safe-top\) var\(--safe-right\) var\(--safe-bottom\) var\(--safe-left\)/
  for (const shell of ['.app', '.auth-shell']) assert.match(baseRule(shell), everyEdge)
})
