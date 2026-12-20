# Architecture

Overseeker is a self-hosted, multiuser AI agent workspace organized as a single
TypeScript monorepo (`apps/server`, `apps/web`, `apps/desktop`,
`packages/shared`). A single Fastify hub serves the API, WebSocket/SSE streams,
and built React SPA/PWA, while agent turns run through the OpenCode ACP harness
either locally on the hub host or remotely on paired machines via Open Terminal.

## System topology

```text
Browser / PWA / Mobile  ──┐
                          ├─ HTTPS (reverse proxy, Tailscale Serve, Cloudflare Tunnel, or built-in TLS)
apps/desktop (Tauri v2) ──┘   (loads hub URL directly; OS keychain, tray, Quick Entry, Ed25519 updater)
                          │
                          ▼
apps/server (Fastify API + WS/SSE + static apps/web/dist)
  ├─ Auth & identity: email/password (scrypt), OIDC SSO, SCIM 2.0, RFC 6238 TOTP 2FA
  ├─ Multi-tenant governance: orgs, memberships, RBAC, instance admins, quotas, retention, SIEM
  ├─ Chat & ACP runtime: OpenCode ACP harness, streaming SSE, permissions, checkpoints, offline queue
  ├─ Extensions: org-managed MCP servers, OAuth connectors, SKILL.md skills, plugin bundles, Activepieces
  ├─ Device registry & relay: AES-256-GCM sealed tokens, pairing, PTY/files/git/browser/desktop streams
  └─ Persistence: embedded PGlite (local/lite) or PostgreSQL 16 (production teams)
                          │
                          │ REST + WebSocket (Bearer token over Tailscale/LAN/loopback)
                          ▼
Open Terminal on each paired device
  ├─ Interactive PTY, filesystem, git status, embedded browser, live JPEG desktop stream
  └─ Launches OpenCode ACP agent sessions in the conversation's working directory
```

## Monorepo packages

| Package | Stack & responsibility |
| --- | --- |
| `apps/web` | React 19 + Vite SPA and installable PWA; Radix UI primitive kit (`src/ui/`), dynamic HCT accent theme engine (`dark` / `oled` / `light`), `xterm.js` terminal, file/diff/browser/desktop panes, and sandboxed artifact previews. |
| `apps/server` | Fastify HTTP, SSE, and WebSocket server; serves `apps/web/dist` in production, runs migrations in `src/db.ts`, manages auth/OIDC/SCIM/2FA, governance, ACP chat runs, device relays, and hub-served desktop updates (`/updates/*`). |
| `packages/shared` | Shared TypeScript contracts for API payloads, normalized ACP stream events, artifact parsing/validation, model capability facts, and terminal protocols. |
| `apps/desktop` | Tauri v2 native desktop shell wrapping the live hub URL without forking the SPA; provides OS keychain session storage, system tray, Quick Entry window, screenshot-to-chat, native OS notifications, and Ed25519 signed updates. |

## Multi-tenancy & enterprise identity

- **Organization isolation:** `organizations` are the tenant boundary. Devices,
  projects, conversations, messages, artifacts, MCP definitions, skills, usage
  events, and audit rows are scoped by `org_id`, with owner-level isolation for
  personal credentials, device grants, and private resources enforced by
  application gates and mechanical register tests (`docs/registers.md`).
- **Roles & instance administration:** `memberships` bind users to orgs with
  `owner`, `admin`, and `member` roles. Separate deployment-wide **instance
  admin** seats govern server-level settings (OIDC IdP, SMTP email, audit
  retention, backup/restore, runtime configuration).
- **Authentication & lifecycle:** Local email/password accounts (scrypt hashes)
  with optional RFC 6238 TOTP 2FA and single-use recovery codes, OIDC SSO with
  per-org issuer guards and group-to-role provisioning, and **SCIM 2.0**
  (`/api/scim/v2`) for automated user/group provisioning and immediate session
  revocation on deactivation.
- **Governance & compliance:** Mandatory non-overridable org instructions,
  allowed-model lists, feature policy toggles, monthly org/user token quotas,
  lossless cold-archival conversation retention (with optional gzip compression),
  HMAC-SHA256 signed SIEM audit webhooks, and an audited legal acceptance gate.

## Chat & OpenCode ACP harness

- Each conversation binds `(org, device, harness, model?, cwd?, planMode)` and
  optionally belongs to a project with shared instructions and files.
- `AcpHarness` speaks ACP over either a local `opencode acp` child process or
  Open Terminal's remote agent WebSocket relay (`docs/remote-execution.md`),
  with bounded mid-turn reconnect/cursor replay on dropped sockets.
- ACP events are normalized into `StreamEvent` frames streamed over SSE:
  message and thought deltas, tool calls/updates, interactive permission
  requests, plan updates, context/compaction updates, usage metrics, and
  terminal done/error events.
- **Safety & review controls:** Plan mode applies OpenCode's read-only `plan`
  mode plus a server-side read-tool allowlist; file edits surface unified diffs
  before permission approval; per-run file checkpoints support workspace rewind;
  prompts sent to an offline device queue automatically and drain on recovery.

## Devices, computer use & extensions

- **Paired devices (Open Terminal):** Registered via one-time pairing codes or
  manually in **Devices**. Open Terminal provides remote PTY, files, git
  status, browser pane, live JPEG desktop streaming, and remote ACP execution.
  The hub's built-in computer-use MCP tools (`desktop_screenshot`,
  `desktop_click`, `desktop_type`, `desktop_key`, `desktop_scroll`) enforce
  in-path human approval cards per run (`docs/computer-use-approvals.md`).
- **Providers & local models:** Cloud provider keys and local OpenAI-compatible
  endpoints (Ollama, LM Studio, vLLM, Unsloth Studio, custom endpoints) are
  configured per org/device and delivered cleanly without overwriting
  device-owned configuration (`docs/providers-models.md`).
- **MCPs, skills, plugins, OAuth connectors & Activepieces:** Org admins define
  shared MCP servers, `SKILL.md` skills, and plugin bundles; members supply
  per-user sealed credentials and opt in per chat or sync to paired devices.
  OAuth connectors and an optional self-hosted Activepieces connector hub
  extend tool discovery (`docs/oauth-connectors.md`, `docs/activepieces.md`).
- **Container control-plane mode:** When deployed via Docker (`Dockerfile` /
  HexOS), the hub runs strictly as a control plane with no mounted Docker
  socket; remote paired devices handle workstation execution.

## Security posture

- **Secrets at rest:** Device tokens, provider API keys, per-user MCP
  credentials, OIDC/SMTP/SIEM/Activepieces secrets, and VAPID private keys are
  sealed with AES-256-GCM under `INSTANCE_SECRET_KEY` and are never returned by
  list APIs or written to logs/audit rows.
- **Transport & browser security:** HttpOnly `SameSite=Lax` `wb_session`
  cookies (`Secure` over HTTPS), double-submit CSRF tokens (`x-csrf-token`)
  plus `Origin`/`Referer`/`Sec-Fetch-Site` validation, signed single-use
  workspace hand-off tokens, and optional built-in TLS (`docs/tls-and-csrf.md`).
- **Sandboxed output:** HTML and interactive app artifacts render in opaque
  sandboxed iframes without `allow-same-origin`, layered with strict CSP and
  navigation guards (`docs/artifacts.md`).
- **Trust boundaries:** Paired Open Terminal devices execute with the privileges
  of the OS user running Open Terminal; isolate untrusted workloads in
  dedicated containers/VMs and restrict hub↔device network paths with Tailscale
  ACLs or host firewalls.
