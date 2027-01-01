---
name: MoreHelm
description: Self-hosted multiuser agent workspace with softened precision radius geometry (6px/8px/12px), crisp HCT active/hover/focus highlights, three surface modes (Dark, OLED, Light), and a dynamic HCT single-accent palette engine.
colors:
  bg: "#161616"
  layer-01: "#212124"
  layer-02: "#2d2d32"
  layer-hover: "#36363c"
  field-bg: "#26262a"
  code-bg: "#1b1b1f"
  border: "#383840"
  border-hairline: "#2e2e35"
  border-strong: "#6a6c78"
  text: "#f4f4f4"
  muted: "#c2c4cc"
  accent: "#c6abff"
  accent-strong: "#d7c2ff"
  on-accent: "#290064"
  accent-container: "#401c80"
  on-accent-container: "#efe3ff"
  accent-border: "#6141a3"
  ok: "#4be39a"
  warn: "#f5c14d"
  danger: "#ff8585"
  oled-bg: "#000000"
  oled-layer-01: "#0d0d10"
  oled-layer-02: "#17171c"
  oled-border: "#27272f"
  oled-text: "#f4f4f6"
  oled-muted: "#b0b2bc"
  light-bg: "#ffffff"
  light-layer-01: "#f4f4f4"
  light-layer-02: "#ebebee"
  light-border: "#dcdce0"
  light-text: "#161616"
  light-muted: "#525252"
  light-accent: "#6b4bad"
  light-on-accent: "#ffffff"
  light-ok: "#0e683f"
  light-warn: "#7a4d00"
  light-danger: "#b51d24"
typography:
  view-title:
    fontFamily: "'Roboto Variable', 'Roboto', system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.015em"
  section-heading:
    fontFamily: "'Roboto Variable', 'Roboto', system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "normal"
  body:
    fontFamily: "'Roboto Variable', 'Roboto', system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  mono:
    fontFamily: "'Roboto Mono Variable', 'Roboto Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.45
rounded:
  sm: "6px"
  md: "8px"
  lg: "12px"
  pill: "9999px"
spacing:
  space-1: "4px"
  space-2: "8px"
  space-3: "12px"
  space-4: "16px"
  space-5: "20px"
  space-6: "24px"
  space-7: "28px"
  pane-pad: "22px 28px"
  card-pad: "20px 22px"
  subcard-pad: "16px 20px"
  section-gap: "22px"
  btn-gap: "8px"
  btn-pad: "9px 16px"
  field-pad: "11px 14px"
  row-pad: "11px 14px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.sm}"
    padding: "9px 16px"
  button-secondary:
    backgroundColor: "{colors.layer-02}"
    textColor: "{colors.text}"
    rounded: "{rounded.sm}"
    padding: "9px 16px"
  input-field:
    backgroundColor: "{colors.field-bg}"
    textColor: "{colors.text}"
    borderBottom: "1px solid {colors.border-strong}"
    rounded: "{rounded.sm}"
    padding: "11px 14px"
  dialog:
    backgroundColor: "{colors.layer-01}"
    textColor: "{colors.text}"
    borderTop: "3px solid {colors.accent}"
    rounded: "{rounded.lg}"
    padding: "20px 22px"
---

# Design System: MoreHelm

## Overview

**Creative North Star: "The Precision Operations Deck"**

MoreHelm is an Operate-mode workspace where engineers run agents across local and remote computers, inspect diffs and terminals, and administer org security policies. Chrome stays disciplined, flat, and predictable so conversations, code, logs, and security controls carry the visual weight.

Every web, PWA, and desktop first-run surface shares one modular CSS layer stack (`apps/web/src/styles/*.css`), one dynamic HCT accent engine (`apps/web/src/theme/themeEngine.ts`), and one typed primitive kit (`apps/web/src/ui/`).

**Key Characteristics:**
- **Softened precision geometry (`6px / 8px / 12px`) with crisp accent highlights:** Structural containers follow a cohesive 4-token radius scale (`--radius-sm: 6px` for buttons, inputs, sidebar rows, composer chips, and list rows; `--radius-md: 8px` for cards, menus, popovers, banners, tables, and code blocks; `--radius-lg: 12px` for dialogs, auth cards, and the floating chat composer; `--radius-pill: 9999px` strictly for `<Tag>`, `<Switch>`, `<StatusDot>`, and `<MeterBar>`), paired with crisp HCT hover/active borders, a focused composer accent halo, and generous breathing room (`22px 28px` pane padding, `20px 22px` cards, `8px` minimum button gaps, `11px 14px` row/input rhythm).
- **Three first-class surface modes:** `dark` (default neutral charcoal `#161616`), `oled` (true-black `#000000`), and `light` (clean `#ffffff` / `#f4f4f4`).
- **Single dynamic HCT accent engine:** One user-selectable accent seed (6 curated presets plus custom hex picker) computes WCAG-AA-compliant accent, container, border, selection, and focus tokens for every surface mode. Legacy `--accent-2` aliases directly to `--accent` (no secondary competing accent or multi-color gradients).
- **100% offline-bundled typography:** `@fontsource-variable/roboto`, `@fontsource-variable/roboto-mono`, and MIT-licensed `SymbolsNerdFontMono-Regular.woff2` (terminal prompt glyph fallback) ship directly inside `apps/web/dist/`; zero external font or CDN URLs are permitted at runtime.
- **Strict `apps/web/src/ui/` primitive contract:** All modals, popovers, dropdown menus, tooltips, tabs, switches, cards, banners, tags, tables, and split-pane resize handles compose typed primitives backed by headless Radix UI portals (with collision avoidance and focus trapping) and accessible ARIA separator semantics.

## Surface Modes & Color Tokens (`apps/web/src/styles/tokens.css`)

Semantic custom properties on `:root` / `[data-theme='dark']`, `[data-theme='oled']`, and `[data-theme='light']` drive every color assignment. Hardcoded `#hex` color literals inside JSX inline styles are forbidden (outside `apps/web/src/theme/` and `apps/web/src/ui/AppearanceControls.tsx` swatch previews).

### Surface Layers

| Token | `dark` (default) | `oled` (true black) | `light` |
|---|---|---|---|
| `--bg` | `#161616` | `#000000` | `#ffffff` |
| `--layer-01` (`--bg-alt`, `--panel`) | `#212124` | `#0d0d10` | `#f4f4f4` |
| `--layer-02` (`--panel-2`) | `#2d2d32` | `#17171c` | `#ebebee` |
| `--layer-hover` (`--hover-bg`) | `#36363c` | `#222229` | `#e5e5ea` |
| `--field-bg` | `#26262a` | `#121216` | `#f4f4f4` |
| `--code-bg` | `#1b1b1f` | `#08080b` | `#f4f4f6` |
| `--text` | `#f4f4f4` | `#f4f4f6` | `#161616` |
| `--muted` | `#c2c4cc` | `#b0b2bc` | `#525252` |
| `--border` (structural) | `#383840` | `#27272f` | `#dcdce0` |
| `--border-hairline` (row divider) | `#2e2e35` | `#1b1b22` | `#e8e8ec` |
| `--border-strong` (input bottom / frame) | `#6a6c78` | `#4f515e` | `#8d8d8d` |

### Semantic Status Tokens (WCAG AA `>= 4.5:1`)
- **Nominal (`--ok`, `--ok-bg`, `--ok-border`):** Healthy devices, configured secrets, active tokens, success banners (`#4be39a` dark/OLED, `#0e683f` light).
- **Caution (`--warn`, `--warn-bg`, `--warn-border`):** Missing tokens, unreachable agents, update warnings (`#f5c14d` dark/OLED, `#7a4d00` light).
- **Danger (`--danger`, `--danger-bg`, `--danger-border`, `--danger-strong`, `--on-danger`):** Destructive actions and error callouts (`#ff8585` dark/OLED, `#b51d24` light).
- **Dimmed non-disabled states:** Never apply `opacity: 0.6` to non-disabled rows, hidden messages, or revoked tokens; use opaque WCAG-AA `--muted` text paired with a status `<Tag>`.

### Single Dynamic HCT Accent Engine (`apps/web/src/theme/themeEngine.ts`)
- Powered by `@material/material-color-utilities` (`Hct`, `TonalPalette`).
- **Curated presets:** `violet` (`#7c5cbf`, default), `blue` (`#2563eb`), `teal` (`#0d9488`), `sage` (`#3f8f5a`), `amber` (`#c87d28`), `rose` (`#c44d6e`), plus custom 6-digit hex picker.
- **Computed tokens:** `--accent`, `--accent-strong`, `--on-accent`, `--accent-container`, `--on-accent-container`, `--accent-border`, `--selected`, `--selected-border`, `--focus-ring`, and `--accent-2` (aliasing `--accent`).
- **Contrast guarantee:** Programmatically steps tonal luminance whenever an extreme custom seed (e.g., `#ffff00`, `#000000`, `#ffffff`) would dip below `4.5:1` for `--accent`/`--on-accent` or `--accent-container`/`--on-accent-container` (verified by `tests/theme-engine.test.ts`).
- **Zero-flash persistence & cross-window sync:** Stored under `morehelm-theme`, `morehelm-accent`, and `morehelm-accent-cache`. `apps/web/index.html` applies cached tokens synchronously before first paint and updates `<meta name="theme-color">` (`#161616` / `#000000` / `#ffffff`). `subscribeThemeChange()` synchronizes open `QuickEntry` windows via `storage` events and live `Terminal` xterm palettes via `getXtermTheme()`.
- **User controls:** Exposed via `<AppearanceControls>` inside both the sidebar footer `Appearance` `<Popover>` and the `Account` settings card, plus Command Palette mode commands (`Dark`, `OLED`, `Light`).

## Typography

- **UI Sans (`--font-sans`):** `'Roboto Variable', 'Roboto', system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif` (offline bundled via `@fontsource-variable/roboto`).
- **Code & Tabular Data (`--font-mono`, alias `--mono`):** `'Roboto Mono Variable', 'Roboto Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` with `font-variant-numeric: tabular-nums` (offline bundled via `@fontsource-variable/roboto-mono`).

### Hierarchy
- **View Title:** `22px` (`1.375rem`), weight `600`, tracking `-0.015em`.
- **Section Title:** `15px` (`0.9375rem`), weight `600`, sentence case (never wrap forms or body text in `text-transform: uppercase`).
- **Body / Chat:** `14px` (`0.875rem`), line-height `1.5` (`1.6` inside chat messages; form controls scale to `16px` under `760px` to prevent iOS Safari focus zoom).
- **Meta / Labels / Table Headers:** `12px` (`0.75rem`) minimum readable size.

## Geometry, Indicators & Balanced Spacing Scale

- **Corners:** Cohesive 4-token radius scale: `--radius-sm: 6px` (aliased as `--radius`) for controls, buttons, inputs, selects, textareas, sidebar rows, menu items, and composer chips; `--radius-md: 8px` for cards, sub-cards, popovers, dropdown menus, tooltips, banners, tables, and code/diff blocks; `--radius-lg: 12px` for `<Dialog>`, Auth cards, and the floating Chat Composer; `--radius-pill: 9999px` strictly for `<Tag>`, `<Switch>`, `<StatusDot>`, and `<MeterBar>`.
- **Active Indicators:**
  - `3px solid var(--accent)` left bar on active sidebar navigation items, active conversation/list rows (`<ListRow active>`), user prompt blocks, and `<Banner>` semantic status bars (`--accent`, `--ok`, `--warn`, `--danger`).
  - `3px solid var(--accent)` top bar on `<Dialog>` surfaces and Auth cards.
  - `2px solid var(--accent)` bottom underline on active `<TabsTrigger>` items over a `1px` border track.
- **Flush Bottom-Bordered Inputs:** `--field-bg` surface with `1px solid var(--border-strong)` bottom border and `2px solid var(--focus-ring)` inset focus outline (`outline-offset: -2px`).
- **Balanced Spacing Scale:**
  - Unified collapsible Sidebar: `256px` desktop (`min(86vw, 310px)` mobile slide-over drawer at `<=760px`), calm utility top bar (`44px`), clean navigation rows (`7px 10px`), two-line conversation rows (`7px 8px`), and pinned Settings/Appearance/Account footer.
  - Chat Top Bar: `44px` single slim breadcrumb + overflow menu + right workspace panel toggle.
  - Chat Stream & Floating Composer: centered `780px` reading column (`20px` message gap) with a `12px`-rounded floating composer frame (with a crisp HCT focus accent halo on `:focus-within`) containing an integrated bottom control bar (`+` menu, Tools, Computer, Model, Mode, context circle, Dictation with live offline waveform capsule, Send/Stop) that never wraps; at `<=760px` Computer, Model and Mode share one button.
  - Collapsible Right Workspace Panel: closed by default; `400px` resizable split pane on desktop (with 1-click full-width maximize and full-bleed sheet on `<=1024px`) housing `Overview`, `Terminal`, `Files`, `Diff`, `Browser`, `Desktop`, and `Artifacts`.
  - Pane content padding: `22px 28px` desktop (`16px` tablet `<=1024px`, `14px` mobile `<=760px`).
  - Header bar padding: `14px 24px` desktop (`12px 14px` mobile).
  - Settings header at `<=760px`: title, Refresh icon and Close on one row, then one row of tabs. Wider screens wrap the tabs.
  - Section gap: `22px`; Card padding: `20px 22px`; Nested subcard padding: `16px 20px`.
  - Action buttons: `9px 16px` (`6px 12px` compact), **minimum `8px` gap** (`--btn-gap`) between adjacent buttons with `flex-wrap: wrap`.

## Modular CSS Architecture (`apps/web/src/styles/`)

`apps/web/src/styles.css` imports six modular layers in strict cascade order:
1. `styles/tokens.css` — `dark`, `oled`, and `light` tokens, default violet accent fallbacks, balanced spacing tokens, z-index contract, and legacy variable aliases.
2. `styles/base.css` — Offline font imports, CSS reset, pixel-consistent base HTML controls (`button`, `input`, `select`, `textarea`, `.field`, `.badge`, `.error`, `.notice`), focus rings, scrollbars, and `prefers-reduced-motion` support.
3. `styles/primitives.css` — Canonical styles for every `apps/web/src/ui/*` primitive (`ui-*` classes) and Radix data-state selectors.
4. `styles/shell.css` — `.shell`, `.layout`, `.sidebar`, collapsible navigation, responsive mobile slide-over drawer, login/recovery, quick-entry window, notifications bell, and core dialogs.
5. `styles/chat-workspace.css` — Chat topbar, New Chat canvas, floating composer with bottom bar, collapsible right Workspace Panel, files, terminal, artifacts, markdown/diff, devices, usage, mission control, workspace, search, and scheduled tasks.
6. `styles/settings-admin.css` — Settings drawer, account, SCIM/SSO/2FA, governance, skills/plugins, Activepieces, OAuth connectors, audit log, and setup/help guides.

## Layout & Stacking Contract

- **Shell & Resizable Split Panes:** `.shell` flex row holding `.layout` (`grid-template-columns: clamp(220px, var(--sidebar-width), 420px) 6px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr)`, collapsing to `minmax(0, 1fr)` when `.sidebar-collapsed` is active). Four major split panes use `useResizablePane` + `<ResizeHandle>` (`apps/web/src/ui/ResizeHandle.tsx` + `apps/web/src/ui/resize.ts`) with pointer drag, double-click reset, keyboard arrow adjustments (`ArrowLeft`/`ArrowRight` 16px, `Shift+Arrow` 48px, `Home`/`End`, `Enter`/`0`), viewport-ratio clamping, and `localStorage` persistence:
  - Workspace sidebar (`morehelm-pane-sidebar`, default `256px`, `220–420px`, `maxViewportRatio: 0.40`)
  - Right Workspace Panel (`Overview`, `Terminal`, `Files`, `Diff`, `Browser`, `Desktop`, `Artifacts` — `morehelm-pane-chat-side`, default `476px`, `320–760px`, `maxViewportRatio: 0.58`)
  - Files tab list (`morehelm-pane-files`, default `260px`, `180–520px`, `maxViewportRatio: 0.55`)
  - Artifacts Library list (`morehelm-pane-library`, default `352px`, `220–560px`, `maxViewportRatio: 0.50`)
- **Icon Tooltips & Popover Composition:** Icon-only utility buttons in the sidebar header/footer and chat top bar wrap portaled `<Tooltip>` instances inside `<TooltipProvider delayDuration={150} skipDelayDuration={300}>`. Controls that open a `<Popover>` (such as **Appearance** and **Notifications**) pass `tooltip` / `tooltipSide` directly to `<Popover>`, which wraps the trigger in `<Tooltip disabled={isOpen}>` so the hover label automatically suppresses while the popover is open.
- **Mobile Drawer (`<=760px`):** `.sidebar` slides out cleanly from `left: 0` (`z-index: var(--z-sidebar)`) above `.sidebar-backdrop` (`left: 0`, `z-index: var(--z-backdrop)`), opened from the slim top bar's sidebar button on both chat and non-chat panes.
- **Scroll Containment:** Every pane scroller (`.sidebar-scroll`, `.chat-scroll`, `.workspace-overview`, `.devices-body`, `.usage-body`, `.settings-body`, `.workspace-body`, `.search-body`, `.scheduled-body`, `.activity-body`, `.audit-body`, `.help-body`) sets `min-height: 0; overflow-y: auto; overscroll-behavior: contain`.
- **Flex & Grid Shrink Safety:** Always set `min-width: 0` (and `max-width: 100%`) on flex/grid containers holding text, URLs, or `<select>`, and `flex: none` on scrollable list rows (`.file-entry`, `.ui-list-row`) so large lists never collapse rows.
- **Covered screen edges:** cameras, system controls and the home bar cover a different amount of each edge, and a foldable changes it on the fly (the iPhone Duo keeps its controls on the right). `.app` and `.auth-shell` stay inside `--safe-top/right/bottom/left`, so panes need nothing. Only layers that float above the app (drawer, dialogs, full-screen views) use the tokens; menus, popovers and tooltips measure them when they open.
- **Z-Index Tokens (never use arbitrary numeric z-index literals):**
  - `--z-sticky: 20` — Sticky headers and `<=1024px` right workspace overlay sheet.
  - `--z-backdrop: 58` — Mobile sidebar scrim.
  - `--z-sidebar: 60` — Mobile slide-out sidebar drawer.
  - `--z-popover: 80` — Radix `Popover`, `DropdownMenu`, and `Tooltip` portals at `document.body`.
  - `--z-modal: 100` — Radix `Dialog` overlay and content portals at `document.body`.

## Typed UI Primitive Catalog (`apps/web/src/ui/`)

**Mandatory Rule:** All new UI features, modals, overlays, tabs, switches, cards, banners, tags, and tables **must compose `apps/web/src/ui/` primitives** (imported from `apps/web/src/ui/index.ts`) rather than inventing raw modal backdrops, ad-hoc popovers, inline hex colors, or one-off card wrappers.

| Primitive | File | Underlying Engine | Purpose & Guarantees |
|---|---|---|---|
| `Button` | `ui/Button.tsx` | Native `<button>` | `variant: 'primary' \| 'tonal' \| 'secondary' \| 'ghost' \| 'danger'`, `size: 'md' \| 'sm'`, `iconOnly?`; consistent heights, focus ring, `8px` icon gap |
| `ButtonGroup` | `ui/ButtonGroup.tsx` | Flex container | `align?: 'start' \| 'end' \| 'between'`; enforces `gap: 8px; flex-wrap: wrap` |
| `SectionCard` | `ui/SectionCard.tsx` | `<section>` tile | `title`, `description?`, `actions?`, `layer?: '01' \| '02'`; sentence-case heading, balanced padding |
| `Field`, `FieldGrid` | `ui/Field.tsx` | Grid + `<label>` | `align-items: start`, responsive auto-fit grid (`gap: 18px`), `min-width: 0` safety |
| `Input`, `Textarea`, `Select` | `ui/Input.tsx` | Native controls | Flush bottom-bordered inputs, chevron clearance on `<select>`, `16px` mobile sizing |
| `Switch` | `ui/Switch.tsx` | `@radix-ui/react-switch` | Accessible `role="switch"`, pill track, optional label & description row |
| `Dialog` | `ui/Dialog.tsx` | `@radix-ui/react-dialog` | Portal at `--z-modal`, `role="dialog" aria-modal="true"`, `3px` top accent bar, `Escape` + scrim handling, `dismissible?`, focus trap, bounded to `calc(100vw - 2rem)` / `85vh` |
| `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` | `ui/Tabs.tsx` | `@radix-ui/react-tabs` | `role="tablist"` / `role="tab"`, `2px` bottom accent indicator, one row that scrolls sideways with an arrow on each side that has more tabs and the active tab scrolled into view, `44px` high on phones |
| `Popover` | `ui/Popover.tsx` | `@radix-ui/react-popover` | Portal at `--z-popover`, `collisionPadding={12}`, auto-flips inside desktop and `375px` mobile viewports; optional `tooltip` / `tooltipSide` composition that auto-disables while open |
| `DropdownMenu`, `DropdownMenuItem`, `DropdownMenuLabel`, `DropdownMenuSeparator` | `ui/DropdownMenu.tsx` | `@radix-ui/react-dropdown-menu` | Portal at `--z-popover`, `collisionPadding={12}`, keyboard navigation & typeahead |
| `TooltipProvider`, `Tooltip` | `ui/Tooltip.tsx` | `@radix-ui/react-tooltip` | Portal at `--z-popover`, `collisionPadding={12}`, accessible hover/focus hints for icon-only sidebar and topbar controls |
| `Banner` | `ui/Banner.tsx` | Callout box | `tone: 'accent' \| 'ok' \| 'warn' \| 'danger'`, `3px` left status bar, `overflow-wrap: anywhere`, action slot |
| `Tag` | `ui/Tag.tsx` | Inline pill | `tone: 'neutral' \| 'accent' \| 'ok' \| 'warn' \| 'danger'`, pill radius (`9999px`), tabular numerals |
| `DataTable` | `ui/DataTable.tsx` | `<table>` wrapper | Horizontal overflow wrapper, optional `fixed` layout, `11px 14px` row rhythm |
| `ListRow` | `ui/ListRow.tsx` | Interactive row | `active?`, `flex: none` (never shrinks in scroll lists), `3px` left active bar, `min-width: 0` |
| `EmptyState` | `ui/EmptyState.tsx` | Padded block | Standardized empty-state title, muted description, and optional CTA slot |
| `AppearanceControls` | `ui/AppearanceControls.tsx` | Shared widget | 3-way `Dark` / `OLED` / `Light` selector, 6 accent swatches, native color picker + validated hex input |
| `ResizeHandle`, `useResizablePane`, `clampPaneWidth` | `ui/ResizeHandle.tsx` + `ui/resize.ts` | ARIA `role="separator"` | Draggable vertical divider (`cursor: col-resize`), double-click reset, keyboard arrow/Home/End/Enter resize, viewport-ratio clamping, and `localStorage` persistence |
| `Icon`, `ICON_NAMES` | `ui/Icon.tsx` | Inline offline SVG | Uniform 1.8px-stroke monochrome icon registry covering nav, tabs, composer chips, theme toggles, and row actions |
| `StatusDot` | `ui/StatusDot.tsx` | Semantic indicator | Canonical 5-state dot (`ready`, `working` with reduced-motion-safe pulse, `waiting`, `offline`, `idle`) paired with visible or ARIA label |
| `MeterBar` | `ui/MeterBar.tsx` | ARIA `role="progressbar"` | Compact pill progress bar (`used` or `remaining` threshold coloring across `--ok`, `--warn`, `--danger`, `--accent`) |
| `SettingsGroup` | `ui/SettingsGroup.tsx` | `<section>` card group | Icon-led Settings group header with concise subtitle, optional `<Hint>`, actions slot, and search target pulse |
| `SettingsItemRow` | `ui/SettingsItemRow.tsx` | Uniform setting row | `[Icon] Title + StatusDot/Tag + 1-line detail · Control · Overflow` layout eliminating multi-button row soup |
| `FoldedSection` | `ui/FoldedSection.tsx` | Collapsible disclosure | Controlled/uncontrolled expandable section with chevron, count badge, summary, and Settings search target pulse |

## Automated Enforcement & Do's / Don'ts

CI and local test commands (run from the repository root) enforce this design contract automatically:
- `node --test tests/theme-engine.test.ts` — Verifies WCAG AA (`>= 4.5:1`) contrast across all 3 modes × 6 presets + extreme custom seeds and corrupt `localStorage` recovery.
- `node --test tests/ui-primitives-contract.test.ts` — Verifies all primitive files/exports (including `ResizeHandle`, `useResizablePane`, `clampPaneWidth`, and `Popover` tooltip composition), Radix portals with `collisionPadding`, and `styles/primitives.css` invariants.
- `node --test tests/web-layout-css.test.ts` — Scans all CSS & TSX files under `apps/web/src/` and blocks undefined classes, undefined `var(--*)`, raw `modal-backdrop` / `role="dialog"` outside `ui/Dialog.tsx`, inline `#hex` color literals in JSX `style={{ ... }}`, arbitrary inline `zIndex` / `borderRadius` overrides, and external font/CDN URLs.
- `npm run test:ui:layout` — live headless Chrome audit across Desktop (`1440x900`), Laptop (`1280x720`), Narrow (`1024x768`), Tablet (`820x1180`), Mobile (`390x844` & `375x667`), Quick Entry (`640x360`), iPhone Duo closed and open with every screen edge partly covered, `dark` / `oled` / `light` modes, alternate accent seeds (`Blue`, `Amber`), and open Radix popovers/dialogs at strict WCAG AA (`4.5:1` normal text, `3.0:1` large text).

### Do:
- **Do** compose `apps/web/src/ui/` primitives (`Dialog`, `Popover`, `DropdownMenu`, `Tooltip`, `Tabs`, `Switch`, `SectionCard`, `Banner`, `Tag`, `DataTable`, `ListRow`, `Button`, `ButtonGroup`, `Field`/`FieldGrid`, `EmptyState`, `ResizeHandle`) for all new UI work.
- **Do** use semantic CSS variables from `styles/tokens.css` for all colors, spacing, radii, and z-index layers.
- **Do** build (`npm run build -w apps/web`), run `node --test tests/*.test.ts`, run `npm run test:ui:layout`, and visually inspect rendered PNGs across desktop, narrow desktop, tablet, and mobile in `dark`, `oled`, and `light` after frontend edits.

### Don't:
- **Don't** render raw `className="modal-backdrop"` or raw `role="dialog"` outside `apps/web/src/ui/Dialog.tsx`.
- **Don't** put hardcoded `#hex` color literals, numeric `zIndex`, or inline `borderRadius` overrides inside JSX `style={{ ... }}`.
- **Don't** add external font or CDN URLs (`fonts.googleapis.com`, `fonts.gstatic.com`, `cdn.jsdelivr.net`, `unpkg.com`).
- **Don't** apply `opacity < 1` to non-disabled dimmed rows/messages or wrap body text/forms in `text-transform: uppercase`.
- **Don't** bypass `--radius-sm`/`--radius-md`/`--radius-lg`/`--radius-pill` with inline `borderRadius` overrides or allow mobile drawers to lose their backdrop scrim or scroll containment.
