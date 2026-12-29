# 06 — LLM-Friendly Testing & Verification Playbook

> **Audience:** AI coding/ops agents and developers verifying MoreHelm without guessing.
> **Hard rules:** Never print or log secrets (`INSTANCE_SECRET_KEY`, `DATABASE_URL` credentials, API keys, SCIM tokens, session cookies, TOTP seeds, or `.env` contents). Never restart a live production hub or cut/push a version tag unless explicitly asked.

---

## 1. Exact Test, Typecheck, Build & Health Commands

All commands run from the **repository root** unless noted.

| Check | Exact command | Notes |
| --- | --- | --- |
| **Typecheck (server + web)** | `npm run typecheck` | Runs `tsc --noEmit` in `apps/server` and `apps/web` |
| **Server unit/integration tests (Vitest)** | `cd apps/server && npx vitest run` | Or `npm test -w apps/server`. On Node 26+, pass `--configLoader native` if Vite/Vitest config bundling stalls |
| **Single server test file** | `cd apps/server && npx vitest run test/<name>.test.ts` | Always run Vitest from `apps/server/` (tests live in `test/`, not `src/`) |
| **Root Node test suite (UI primitives, theme, CSS guards, public hygiene, scripts)** | `node --test tests/*.test.ts` | Covers `tests/theme-engine.test.ts` (HCT WCAG AA invariants across `dark`/`oled`/`light` + 6 presets + extreme seeds), `tests/ui-primitives-contract.test.ts` (`apps/web/src/ui/` exports, Radix portals, `Icon`, `StatusDot`, `MeterBar`, `ResizeHandle`), `tests/web-layout-css.test.ts` (undefined class/var, raw modal/inline hex/zIndex/radius/CDN anti-slop guards), `tests/public-hygiene.test.ts` (blocks personal paths/emails/tokens), `tests/agent-browser.test.ts`, Rich Office Editor tests, and `tests/windows-installer.test.ts` / `tests/update-scripts.test.ts` |
| **Web production build (Vite)** | `npm run build -w apps/web` | Runs `tsc --noEmit`, `vite build`, and `stamp-service-worker.mjs`. On Node 26+, run `cd apps/web && npx vite build --configLoader native && node ../../scripts/stamp-service-worker.mjs` |
| **Live Chrome UI layout & WCAG AA contrast audit** | `npm run test:ui:layout` | Audits every main view across Desktop (`1440x900`), Laptop (`1280x720`), Narrow (`1024x768`), Tablet (`820x1180`), Mobile (`390x844` & `375x667`), Quick Entry (`640x360`), `dark` / `oled` / `light` modes, alternate HCT accents (`Blue`, `Amber`), and open Radix portals at strict WCAG AA (`4.5:1` normal / `3.0:1` large text). Pass `-- --screenshots /tmp/ui-shots` to save PNGs. Always run solo (never two instances concurrently) |
| **Desktop Rust tests** | `cd apps/desktop/src-tauri && cargo test` | Only needed when touching `apps/desktop/` |
| **Deployment health check (offline)** | `npm run doctor -- --json` | Secret-free JSON check of env, DB, TLS/proxy, OIDC, updates feed, legal files |
| **Deployment health check (live URL)** | `npm run doctor -- --json --url https://<hub-url>` | Adds reachability/TLS/header probes against the running hub |
| **UI smoke (enterprise)** | `npm run test:smoke:ui` | Runs `node tests/enterprise-ui-smoke.mjs` |

### Node 26+ Note (`--configLoader native`)
If `vite` or `vitest` hangs during config loading on Node 26+:
```sh
cd apps/server && npx vitest run --configLoader native
cd apps/web && npx vite build --configLoader native && node ../../scripts/stamp-service-worker.mjs
```

### Frontend Primitive & Anti-Slop Verification (`apps/web/src/ui/`)
Any change under `apps/web/` must compose the typed primitive kit in `apps/web/src/ui/index.ts` (`Button`, `ButtonGroup`, `SectionCard`, `Field`/`FieldGrid`, `Input`/`Textarea`/`Select`, `Switch`, `Dialog`, `Tabs`, `Popover`, `DropdownMenu`, `Tooltip`, `Banner`, `Tag`, `DataTable`, `ListRow`, `EmptyState`, `AppearanceControls`, `ResizeHandle`, `Icon`, `StatusDot`, `MeterBar`) and pass:
1. `npm run typecheck && npm run build -w apps/web`
2. `node --test tests/*.test.ts` (enforces `theme-engine`, `ui-primitives-contract`, `web-layout-css`, and `public-hygiene` guards)
3. `npm run test:ui:layout` (WCAG AA `4.5:1`/`3.0:1` headless Chrome audit; inspect screenshots across desktop, narrow desktop, tablet, and mobile in `dark`, `oled`, and `light` modes; see [`../DESIGN.md`](../DESIGN.md)).

---

## 2. Quick API Smoke Checks (Secret-Free)

Set `HUB="http://127.0.0.1:8787"` (or your HTTPS tunnel URL) and authenticate into a temporary cookie jar `/tmp/morehelm.cookies` (**never** echo the cookie value or password). Delete `/tmp/morehelm.cookies` when done.

### Public & System Health
```sh
# 1. Liveness / health
curl -sf "$HUB/api/health" | jq .

# 2. Deployment & container control-plane mode (owner/admin session)
# Expect: deploymentMode ("container" | "native"), containerNotice (string | null),
#         database ("postgres" | "pglite"), dockerAvailable, plainHttpWarning
curl -sf -b /tmp/morehelm.cookies "$HUB/api/admin/system" | jq '{version, nodeVersion, database, deploymentMode, dockerAvailable, plainHttpWarning, containerNotice}'
```

### Local Model Discovery, Subscriptions, Web Search, MCP Import & Agent Browser
```sh
# 3. Scan a connected device for local model servers (Ollama / Unsloth Studio / etc.)
curl -sf -b /tmp/morehelm.cookies -X POST "$HUB/api/devices/<DEVICE_ID>/local-providers/scan" | jq .

# 4. Rich owner-only CLI subscription status (Claude, Codex, Gemini)
curl -sf -b /tmp/morehelm.cookies "$HUB/api/devices/<DEVICE_ID>/agents?includeAll=1" | jq .

# 5. Built-in Agent Browser availability (zero external downloads, ephemeral CDP)
curl -sf -b /tmp/morehelm.cookies "$HUB/api/agent-browser/status" | jq .

# 6. Built-in web search settings (read never returns keys)
curl -sf -b /tmp/morehelm.cookies "$HUB/api/web-search/settings" | jq .
# Update (owner/admin only; omit apiKey to keep existing sealed key; set provider="disabled" to disable)
curl -sf -b /tmp/morehelm.cookies -X PUT -H 'Content-Type: application/json' \
  -d '{"provider":"searxng","baseUrl":"http://127.0.0.1:8088"}' \
  "$HUB/api/web-search/settings" | jq .

# 7. MCP import preview (.mcpb / mcpServers JSON — dry-run, owner/admin only)
curl -sf -b /tmp/morehelm.cookies -X POST -H 'Content-Type: application/json' \
  -d '{"format":"mcpServers","content":"{\"mcpServers\":{\"example\":{\"command\":\"npx\",\"args\":[\"-y\",\"@modelcontextprotocol/server-filesystem\",\"/tmp\"]}}}"}' \
  "$HUB/api/mcp/import/preview" | jq .

# 8. Activepieces status (org config + caller's own connection/probe snapshot)
curl -sf -b /tmp/morehelm.cookies "$HUB/api/activepieces" | jq .
```

### Context Inspector & Per-Chat Tool Search
```sh
# 9. Context inspector for a conversation
curl -sf -b /tmp/morehelm.cookies "$HUB/api/conversations/<CONV_ID>/context/inspector" | jq .

# 10. Per-chat tool search (creator-only)
curl -sf -b /tmp/morehelm.cookies -X POST -H 'Content-Type: application/json' \
  -d '{"query":"outlook"}' \
  "$HUB/api/conversations/<CONV_ID>/tools/search" | jq .
```

### Knowledge, Hidden Messages, Rolling Memory Summaries & Saved Assistants
> **Note:** Triggered project knowledge and latest rolling memory summaries **are wired into live chat prompt assembly** — always delete smoke entries/summaries after testing so test strings are not injected into future prompts. `POST`/`DELETE /api/projects/:projectId/knowledge` require "Can edit" on the project and enforce size/count caps (`title <= 120` chars, `content <= 4000` chars, max `50` entries/project).
```sh
# 11. Project triggered knowledge entries (POST/DELETE need "Can edit" on the project;
#     field is "keys", not "keywords"; caps: title <= 120, content <= 4000, max 50/project)
curl -sf -b /tmp/morehelm.cookies "$HUB/api/projects/<PROJECT_ID>/knowledge" | jq .
curl -sf -b /tmp/morehelm.cookies -X POST -H 'Content-Type: application/json' \
  -d '{"title":"Smoke note","content":"Test body","keys":["smoke"]}' \
  "$HUB/api/projects/<PROJECT_ID>/knowledge" | jq .
# Clean up:
curl -sf -b /tmp/morehelm.cookies -X DELETE "$HUB/api/projects/<PROJECT_ID>/knowledge/<ENTRY_ID>" | jq .

# 12. Toggle message hidden from context (field is "hidden")
curl -sf -b /tmp/morehelm.cookies -X PUT -H 'Content-Type: application/json' \
  -d '{"hidden":true}' \
  "$HUB/api/conversations/<CONV_ID>/messages/<MESSAGE_ID>/hidden" | jq .

# 13. Inspectable rolling memory summaries (latest summary is injected into live prompts)
curl -sf -b /tmp/morehelm.cookies "$HUB/api/memories/summaries" | jq .
# Create/append version:
curl -sf -b /tmp/morehelm.cookies -X POST -H 'Content-Type: application/json' \
  -d '{"content":"Smoke summary"}' \
  "$HUB/api/memories/summaries" | jq .
# Freeze/unfreeze:
curl -sf -b /tmp/morehelm.cookies -X PUT -H 'Content-Type: application/json' \
  -d '{"frozen":true}' \
  "$HUB/api/memories/summaries/<SUMMARY_ID>/freeze" | jq .
# Clean up (REQUIRED so 'Smoke summary' is NOT left permanently injected into future prompts;
# owner-scoped, returns 404 if not found):
curl -sf -b /tmp/morehelm.cookies -X DELETE "$HUB/api/memories/summaries/<SUMMARY_ID>" | jq .

# 14. Saved assistants & safe import/export
curl -sf -b /tmp/morehelm.cookies "$HUB/api/assistants" | jq .
# Export bundle: GET "$HUB/api/assistants/<ASSISTANT_ID>/export"
# Dry-run import preview (accepts {"rawJson":"..."} or {"bundle":{...}}):
curl -sf -b /tmp/morehelm.cookies -X POST -H 'Content-Type: application/json' \
  -d '{"bundle":{"version":1,"name":"Smoke Assistant","instructions":"Be concise."}}' \
  "$HUB/api/assistants/import/preview" | jq .
# Create/delete: POST "$HUB/api/assistants" / DELETE "$HUB/api/assistants/<ASSISTANT_ID>"
```

---

## 3. Common Failure → Fix Decision Table

| Symptom | Likely cause | Safe fix / next step |
| --- | --- | --- |
| `vitest` or `vite build` hangs on config load | Node 26+ config bundling quirk | Re-run with `--configLoader native` |
| `npm test` fails with wrong path | Wrong working directory | Run `npm test -w apps/server` from the repository root (or `cd apps/server && npx vitest run`; root tests use `node --test tests/*.test.ts`) |
| `npm run test:ui:layout` flags contrast or overlap | WCAG AA (`4.5:1`/`3.0:1`) or layout regression | Re-run solo with `-- --screenshots /tmp/ui-shots`, inspect the failing view PNG, fix using `apps/web/src/ui/` primitives + semantic tokens (`docs/DESIGN.md`), rebuild `apps/web`, and re-run |
| `tests/public-hygiene.test.ts` fails | Personal path, real email, or raw token tracked in git | Replace with approved placeholders (`alice`, `example.com`, `100.64.0.1`) and re-run |
| `401 Unauthorized` on API smoke check | Missing/expired session cookie or CSRF mismatch | Sign in again into `/tmp/morehelm.cookies`; check `Origin` / `PUBLIC_URL` if behind a proxy |
| `403 Forbidden` on `admin/system`, `web-search/settings`, `oauth-connectors/register-mcp`, or `mcp/import/preview` | Caller is not an org `owner` or `admin` | Test with an owner/admin account (expected RBAC behavior) |
| `GET /api/admin/system` shows `deploymentMode: "container"` and `dockerAvailable: false` | Running inside a container without Docker socket | **Expected** honest control-plane mode (`containerNotice` explains). Do not mount Docker socket blindly; use a native hub or connected device for host-local actions |
| `plainHttpWarning` is non-null | Non-loopback plain HTTP without TLS / trusted proxy | Put hub behind HTTPS (e.g., Cloudflare Tunnel or reverse proxy) and set `PUBLIC_URL=https://morehelm.example.com` + `TRUST_PROXY=1` |
| `EACCES` on `/data` inside Docker / HexOS | Volume ownership mismatch | Fix host dir ownership (`chown -R 1000:1000 <data-dir>`) |
| Live hub needs debugging | Risk of downtime / secret exposure | Run read-only checks (`npm run doctor -- --json`, `GET /api/health`, `GET /api/org/diagnostics`). **Never** restart a live hub or dump `.env` |
| Tempted to tag a release (`vX.Y.Z`) | Unrequested release tag | **Stop.** Do not cut or push any version tag unless explicitly asked |

---

## 4. Agent Reporting Format

When reporting verification results back to the user or coordinator, include:
1. **Commands executed** + exact pass/fail counts (e.g., `typecheck: PASS`, `vitest: 223/223 files PASS`, `node --test: 273/273 PASS`, `vite build: PASS`).
2. **Doctor summary** (only `status`/`code` items — zero secrets, tokens, or credentials).
3. **API smoke status** (HTTP status codes and non-sensitive field checks only).
4. **Blockers or skipped checks** (explicitly say why something was skipped, e.g., no live device paired or no Docker socket).

---

**Previous:** [← 05 — AI Environment & Security Advisor + Troubleshooting](05-ai-environment-advisor-and-troubleshooting.md) · **Next:** [07 — Plain-English UI Testing Checklist →](07-ui-testing-guide.md)
