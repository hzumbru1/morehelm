# AGENTS.md — MoreHelm Repository Guide for AI Coding Agents

Welcome. MoreHelm is a TypeScript and Rust monorepo (`packages/shared`, `apps/server`, `apps/web`, `apps/desktop`) rooted directly at the repository root.

## Key Playbooks & Entry Points
- **AI Setup, Security Analysis & Troubleshooting Playbook:** [`docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md`](docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md) — secret-free diagnostic commands (`npm run doctor -- --json`, `GET /api/org/diagnostics`), security audit rubric, and troubleshooting decision trees for owners hooking up their own AI model.
- **Illustrated Searchable How-To Guides (with UI screenshots):** [`docs/guides/README.md`](docs/guides/README.md) — step-by-step guides (`01`–`07`) covering deployment, chat, MCPs/skills/plugins, SSO/SCIM/2FA, the in-app AI Environment & Security Advisor, and testing playbooks.
- **Internal Desktop Code Signing (zero paid certs):** [`docs/AGENT-INTERNAL-SIGNING.md`](docs/AGENT-INTERNAL-SIGNING.md) — step-by-step instructions for signing macOS/Windows/Linux Tauri desktop releases with a company's internal PKI/CA + MDM/GPO and hosting Tauri Ed25519 updates via `MOREHELM_UPDATES_DIR`.
- **HexOS / TrueNAS SCALE Deployment:** [`docs/hexos.md`](docs/hexos.md) and [`deploy/hexos/`](deploy/hexos/).
- **UI Design System & Layout Contract:** [`docs/DESIGN.md`](docs/DESIGN.md) — softened precision radius scale (`6px`/`8px`/`12px`, pill for tags/switches/meters), 3 surface modes (`dark`, `oled`, `light`), dynamic HCT single-accent engine, `apps/web/src/ui/` primitive catalog, z-index scale, and automated anti-regression guards.
- **Pre-Release Adversarial Audit Prompt:** [`docs/RELEASE-AUDIT-PROMPT.md`](docs/RELEASE-AUDIT-PROMPT.md) — reusable, read-only security, concurrency, and live-UI release audit checklist to run before cutting any minor/major release.
- **Roadmap & Feature Backlog:** [`docs/ROADMAP.md`](docs/ROADMAP.md) — prioritized index of planned work linked 1:1 to GitHub Issues (`gh issue list`).
- **Deployment Health Check (`doctor`):** `npm run doctor -- --json` (checks `INSTANCE_SECRET_KEY`, `DATABASE_URL`, TLS/proxy safety, OIDC, updates feed, legal files, and optional `--url <hub-url>` probe).
- **Legal & Licensing:** [`LICENSE`](LICENSE) (Apache-2.0), [`NOTICE`](NOTICE), [`TERMS.md`](TERMS.md), [`DISCLAIMER.md`](DISCLAIMER.md).

## Common Commands (run from repository root)
- Typecheck: `npm run typecheck`
- Lint (bug-catching rules only): `npm run lint`
- Web build: `npm run build -w apps/web` (on Node 26+, pass `--configLoader native` to `vite`/`vitest` if config bundling stalls)
- Server tests: `npm test -w apps/server` (or `cd apps/server && npx vitest run --configLoader native`)
- Root & CSS tests: `node --test tests/*.test.ts` (includes `tests/web-layout-css.test.ts` anti-slop & undefined-class guards, `tests/file-size-budget.test.ts` module-size ratchet, `tests/public-hygiene.test.ts`, `tests/theme-engine.test.ts`, `tests/ui-primitives-contract.test.ts`, and `tests/update-scripts.test.ts`)
- Live Chrome UI layout & WCAG AA contrast audit: `npm run test:ui:layout` (pass `-- --screenshots /tmp/ui-shots` to capture desktop, laptop, tablet, mobile, `dark`/`oled`/`light`, and alternate accent PNGs)
- Enterprise UI E2E smoke: `npm run test:smoke:ui`
- Desktop Rust tests: `cd apps/desktop/src-tauri && cargo test`

## Frontend / UI Guardrails (mandatory for any `apps/web` change)
- **Compose `apps/web/src/ui/` primitives (mandatory for all new UI):** Import typed primitives from `apps/web/src/ui/index.ts` (`Button`, `ButtonGroup`, `SectionCard`, `Field`/`FieldGrid`, `Input`/`Textarea`/`Select`, `Switch`, `Dialog`, `Tabs`, `Popover`, `DropdownMenu`, `Tooltip`, `Banner`, `Tag`, `DataTable`, `ListRow`, `EmptyState`, `AppearanceControls`, `ResizeHandle`, `Icon`, `StatusDot`, `MeterBar`, `SettingsGroup`, `SettingsItemRow`, `FoldedSection`). Never add raw `className="modal-backdrop"` or raw `role="dialog"` outside `apps/web/src/ui/Dialog.tsx`, and never hand-roll unportaled popovers/menus.
- **Softened precision geometry & single dynamic HCT accent:** Follow [`docs/DESIGN.md`](docs/DESIGN.md) for the cohesive radius scale (`--radius-sm: 6px`, `--radius-md: 8px`, `--radius-lg: 12px`, `--radius-pill: 9999px` strictly for `<Tag>`, `<Switch>`, `<StatusDot>`, and `<MeterBar>`), crisp HCT active/hover/composer focus highlights, 3 surface modes (`dark` `#161616`, `oled` `#000000`, `light` `#ffffff`), single dynamic HCT accent engine (`apps/web/src/theme/themeEngine.ts`, `--accent-2` aliases `--accent`), modular CSS layers (`apps/web/src/styles/{tokens,base,primitives,shell,chat-workspace,settings-admin}.css`), and z-index tokens (`--z-sticky`, `--z-backdrop`, `--z-sidebar`, `--z-popover`, `--z-modal`).
- **Static anti-slop & offline guards (CI-enforced by `tests/web-layout-css.test.ts`):** Every JSX `className` and `var(--*)` must be defined across `apps/web/src/styles/*.css`; hardcoded `#hex` color literals in JSX `style={{ ... }}` (outside `theme/` and `ui/AppearanceControls.tsx`), arbitrary inline `zIndex` / `borderRadius` overrides, and external font/CDN URLs (`fonts.googleapis.com`, `fonts.gstatic.com`, `cdn.jsdelivr.net`, `unpkg.com`) are forbidden.
- **No blind UI merges & WCAG AA contrast:** `tsc` and `vite build` do not catch overlapping controls, clipped popovers, or low contrast. After modifying `apps/web`, build (`npm run build -w apps/web`), run `node --test tests/*.test.ts`, run the Chrome layout audit (`npm run test:ui:layout`, enforcing WCAG AA `4.5:1` normal / `3.0:1` large text across `dark`, `oled`, `light`, and alternate accent seeds), and inspect rendered screenshots at desktop (`1440x900`), narrow desktop (`1024x768`), tablet (`820x1180`), and mobile (`390x844` & `375x667`) for every surface you touched.
- **Defensive layout rules:** Put `min-width: 0` on flex/grid containers holding text or `<select>`, set `flex: none` on scrollable list rows, wrap dense action bars (`flex-wrap: wrap` with `>= 8px` gaps), keep mobile slide-over drawers cleanly bounded at `left: 0` above `--z-backdrop`, use opaque `--muted` text + `<Tag>` instead of `opacity < 1` on non-disabled dimmed states, and never place `text-transform: uppercase` on wrappers containing body copy or forms.

## Engineering Quality & Reliability Contract
- **CI architectural contract guards (mandatory — do not bypass):**
  - `apps/server/test/lifecycle-hooks.test.ts` — every stateful runtime/session/tunnel/worker manager instantiated in `apps/server/src/app.ts` must tear down cleanly in `onClose`, both drain passes of `beforeRestore`, and `offboardLiveMemberWork` (manual removal + SCIM).
  - `apps/server/test/safe-spawn-guard.test.ts` — forbids `shell: true`, `exec`/`execSync`, and `!child.killed` inside `setTimeout` `SIGKILL` escalation timers across `apps/server/src/`, and enforces an explicit audited allowlist for `node:child_process` imports.
  - `apps/server/test/rate-limit-coverage.test.ts` — requires explicit per-route rate limiting on new mutating `/api/admin/*` endpoints and cache-bypassing read probes (`?fresh=1` / `?refresh=1` / `?force=1`).
  - `apps/server/test/sql-owner-predicates.test.ts` & `apps/server/test/route-manifest.test.ts` — tenant/owner SQL isolation and explicit route manifest tracking.
  - `tests/file-size-budget.test.ts` — new source files under `apps/server/src`, `apps/web/src`, and `packages/shared/src` must be `<= 600` lines; legacy files are ratcheted to their ceiling so monoliths only shrink over time.
- **Small-PR & modular discipline:** Keep PRs single-purpose and easy to review. Extract cohesive `<= 600`-line modules instead of appending to monoliths (`Settings.tsx`, `Chat.tsx`, `App.tsx`, `routes/chat.ts`, `routes/mcp.ts`).
- **Explicit state machines over ad-hoc booleans:** Model multi-step async flows (tunnels, connection recovery, worker lifecycles, OAuth/reauth flows) with discriminated unions (e.g., `'ok' | 'auth_required' | 'unreachable'`) and generation tokens so `start()`/`stop()` races and infinite retry loops are structurally impossible.
- **Failing-first TDD:** Write a failing unit or integration test that reproduces the bug or specifies the new contract BEFORE writing the fix, then confirm it turns green.
- **Click-through E2E & visual verification:** Whenever UI flows change, verify interactive end-to-end flows (`npm run test:smoke:ui` and `npm run test:ui:layout` — plus real click-through validation/modal/search assertions) alongside unit tests.
- **Pre-release adversarial audit:** Before tagging any `v0.X.0` release, run the read-only adversarial audit rubric in [`docs/RELEASE-AUDIT-PROMPT.md`](docs/RELEASE-AUDIT-PROMPT.md) on a clean checkout against ephemeral temp DB/ports.
- **Backlog & roadmap discipline:** Whenever a feature idea or bug fix is deferred instead of built immediately, create a GitHub Issue (`gh issue create`) and add a 1-line link in [`docs/ROADMAP.md`](docs/ROADMAP.md). Every PR resolving a tracked item must include `Closes #<number>` (or `Refs #<number>`) and update `docs/ROADMAP.md` in the same PR.

## Security & Secret Hygiene
- Never commit `.env`, `.p12`, `.pfx`, `.key`, `INSTANCE_SECRET_KEY`, `TAURI_SIGNING_PRIVATE_KEY`, SCIM bearer tokens, or provider API keys.
- Never log secrets, credentials, raw user prompts, or private tokens into `audit_events`.

### Pre-PR Adversarial Security Gate (mandatory before `gh pr create`)
Before opening any PR that touches authentication, public/unauthenticated endpoints, elevation or installers, local IPC/loopback servers, OS permissions (macOS TCC / Windows UAC), or destructive lifecycle hooks, run a **fresh, cold read-only adversarial review** (a separate subagent or clean diff-only pass with no author context) whose sole job is to try to break the diff against these boundaries:
1. **Same-user / TCC confused deputy:** Never expose OS-permitted or elevated capabilities (Screen Recording, Accessibility, admin) over an auto-started localhost port or a `$HOME` token file readable by other processes running as the same user.
2. **Elevation & TOCTOU:** Never write a script or binary to a user-writable directory (`$env:TEMP`, `/tmp`) and then execute it elevated (`-Verb RunAs`, `sudo`); pass static allowlisted commands in memory (e.g., `-EncodedCommand`) or use properly quoted, non-user-writable paths.
3. **Public endpoints & identity:** Never match, overwrite, or hijack an existing record using a readable or guessable OS/hardware identifier (such as `/etc/machine-id`, `IOPlatformUUID`, `MachineGuid`, or hostname); require a high-entropy random secret stored only as a hash (e.g., SHA-256).
4. **Destructive lifecycle hooks & shared prefixes:** Trace every caller of any shared lifecycle callback (e.g., `memberOffboarding`, password reset, backup restore, shutdown) before attaching file or data deletion to it, and never delete a shared install prefix (`~/.morehelm`) in a node-only scope when hub state (`hub.env`, database, encryption keys) may share that directory.
5. **Process killing & PID locks:** Never kill processes by a broad command-line substring (e.g., `pkill -f "open-terminal"`), and never kill a PID read from a lockfile without first verifying the live process's command line/executable matches the expected binary (prevents killing unrelated processes after PID reuse across reboots).
6. **Service/task name parity & tenant isolation:** Verify real service/task names directly against `scripts/install/` before referencing them in UI hints or scripts, and confirm explicit `org_id` and `owner_user_id` scoping on every read and write.

Fix all findings and re-run verification **before** running `gh pr create`.
