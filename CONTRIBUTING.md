# Contributing to MoreHelm

Thank you for contributing to MoreHelm! All contributions are governed by our [Code of Conduct](CODE_OF_CONDUCT.md) and licensed under the [Apache License 2.0](LICENSE).

## Prerequisites

- **Node.js 24+** and **npm 11+**
- **Native C/C++ build tools** for `node-pty`:
  - macOS: Xcode Command Line Tools (`xcode-select --install`)
  - Linux: `build-essential` and `python3`
  - Windows: Visual Studio Build Tools (*Desktop development with C++*, only needed if `node-pty` compiles from source)
- **Optional — Rust & Tauri v2 dependencies** (only for `apps/desktop` changes): stable Rust toolchain (`rustup`), plus GTK/WebKitGTK development libraries on Linux (`libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libxdo-dev`, `libssl-dev`, `patchelf`).
- **Optional — Chrome / Chromium** (for live headless-Chrome UI layout and smoke tests; set `CHROME_BIN` if Chrome is not at the default OS path).

## Local Development Setup

Fork and clone the repository, then run all commands directly from the repository root:

```sh
git clone https://github.com/hzumbru1/morehelm.git
npm ci
npm run dev
```

*(Run `npm ci` and all commands below from inside the cloned repository root.)*

Optionally, enable the hook that strips AI credit lines from commit messages:

```sh
git config core.hooksPath .githooks
```

`npm run dev` starts the Fastify API on `http://127.0.0.1:8787` and the Vite web client on `http://127.0.0.1:5173` backed by an embedded in-memory PGlite database.

## Verification Commands

Run the relevant checks from the repository root before opening a pull request:

```sh
# Typecheck server + web
npm run typecheck

# Lint: unhandled promises, React hook mistakes and similar bugs (no style rules)
npm run lint

# Build the static web SPA bundle (apps/web/dist)
npm run build -w apps/web

# Root CSS, theme engine, UI primitive contract, and update-script tests
node --test tests/*.test.ts

# Full server test suite (uses in-memory PGlite)
npm test
# On Node 26+, if vitest config bundling stalls:
cd apps/server && npx vitest run --configLoader native

# Live headless-Chrome 101-view UI layout & WCAG AA contrast audit (requires web build + Chrome)
npm run test:ui:layout

# Live headless-Chrome enterprise UI E2E smoke suite
npm run test:smoke:ui

# Desktop Rust unit tests (when touching apps/desktop)
cd apps/desktop/src-tauri && cargo test

# Deployment & environment health check
npm run doctor -- --json
```

## UI & Design System Rules (`apps/web`)

Frontend changes must follow [`docs/DESIGN.md`](docs/DESIGN.md) and pass automated CI guards:

- **Compose `apps/web/src/ui/` primitives:** Import shared primitives from `apps/web/src/ui/index.ts` (`Button`, `ButtonGroup`, `SectionCard`, `Field`/`FieldGrid`, `Input`/`Textarea`/`Select`, `Switch`, `Dialog`, `Tabs`, `Popover`, `DropdownMenu`, `Tooltip`, `Banner`, `Tag`, `DataTable`, `ListRow`, `EmptyState`, `AppearanceControls`, `ResizeHandle`, `Icon`, `StatusDot`, `MeterBar`, `SettingsGroup`, `SettingsItemRow`, `FoldedSection`). Do not add raw `className="modal-backdrop"` or `role="dialog"` outside `apps/web/src/ui/Dialog.tsx`.
- **Softened precision geometry & HCT single accent:** Follow [`docs/DESIGN.md`](docs/DESIGN.md) for the cohesive radius scale (`--radius-sm: 6px`, `--radius-md: 8px`, `--radius-lg: 12px`, `--radius-pill: 9999px` strictly for `<Tag>`, `<Switch>`, `<StatusDot>`, and `<MeterBar>`), support all three surface modes (`dark`, `oled`, `light`), and rely on semantic tokens in `apps/web/src/styles/tokens.css`.
- **Zero external font or CDN URLs:** Typography (`@fontsource-variable/roboto`, `@fontsource-variable/roboto-mono`) is bundled offline. Do not reference external CDNs, hardcoded `#hex` color literals in JSX `style={{ ... }}`, or arbitrary inline `zIndex` / `borderRadius` overrides.
- **Verify visually & check WCAG AA contrast:** Run `npm run test:ui:layout` (with optional `-- --screenshots /tmp/ui-shots`) after any UI edit and inspect desktop, tablet, and mobile renders across `dark`, `oled`, and `light`.

## Security & Secret Hygiene

- Never commit `.env`, `.key`, `.pem`, `.p12`, `.pfx`, `INSTANCE_SECRET_KEY`, `TAURI_SIGNING_PRIVATE_KEY`, SCIM bearer tokens, or provider API keys.
- Never log secrets, credentials, raw user prompts, or private tokens into `audit_events` or server logs.
- Report security vulnerabilities privately following [`SECURITY.md`](SECURITY.md) — never open a public issue for a vulnerability.

## Pull Request Process

1. Keep pull requests focused on a single feature, fix, or documentation improvement.
2. Add or update unit/integration tests covering your changes.
3. Verify all checks pass and complete the checklist in `.github/PULL_REQUEST_TEMPLATE.md`.
4. By submitting a contribution, you agree that your contribution is licensed under the **Apache License, Version 2.0** (`LICENSE`).
