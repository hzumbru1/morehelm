# Overseeker

[![Status: Early Alpha](https://img.shields.io/badge/Status-Early_Alpha-f59e0b.svg)](#early-alpha-status)
[![CI](https://github.com/hzumbru1/overseeker/actions/workflows/ci.yml/badge.svg)](https://github.com/hzumbru1/overseeker/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![HexOS Compatible](https://img.shields.io/badge/HexOS-Compatible-0ea5e9.svg)](docs/hexos.md)
[![TrueNAS SCALE Compatible](https://img.shields.io/badge/TrueNAS_SCALE-Compatible-0095d5.svg)](docs/hexos.md)
[![OIDC SSO & SCIM 2.0](https://img.shields.io/badge/Enterprise-OIDC_%2B_SCIM_2.0-22c55e.svg)](docs/guides/04-enterprise-security-sso-scim-2fa.md)

**Self-hosted, multiuser AI agent workspace** — one web, PWA, and native desktop app to run OpenCode agents across your local and remote computers with integrated terminals, files, browser panes, live remote desktop, computer use, rich artifacts, org-managed MCPs/skills/plugins, and enterprise identity & governance.

<a id="early-alpha-status"></a>

> [!WARNING]
> **Early Alpha — Active Development**
>
> Overseeker is a **very early-stage project** under active development. Expect rough edges, breaking UI/API/schema changes, and rapid iteration as the project matures. Keep backups before upgrading and do not rely on it for mission-critical production workloads without your own review. Bug reports, ideas, and pull requests are very welcome!

![Overseeker chat-first workspace with collapsible sidebar and inline composer pickers](docs/guides/images/04-chat-workspace.png)

---

## Feature Highlights

- **OpenCode Agent Harness & Local Model Discovery (Unsloth Studio, Ollama, LM Studio, vLLM):** SSE streaming ACP chat on local or remote Open Terminal machines with native first-class **Unsloth Studio** discovery (preserving namespaced model IDs, live context windows, optional sealed Bearer keys, and strict device-side tool execution), automatic session re-attach, per-device working directory picker, tool permissions, cross-chat memory, custom instructions & response styles, inline edit/regenerate, clipboard/drag-and-drop uploads, composer dictation, zero-DB temporary chats, multi-source Research Mode, scheduled tasks, and per-conversation Markdown export.
- **Integrated Terminal, Files, Diff, Browser & Desktop Panes:** Live interactive terminals (`xterm.js` + `node-pty` / Open Terminal), remote file browser, Diff / PR git pane, embedded browser pane, live JPEG WebSocket remote desktop streaming, native screenshot-to-chat (`Cmd/Ctrl+Shift+S`), and agent Computer Use MCP tools (`desktop_screenshot`, `desktop_click`, `desktop_type`, `desktop_key`, `desktop_scroll`).
- **Rich Artifacts & Team Sharing:** Sandboxed Interactive HTML App, code, and Markdown artifacts with version history, Artifacts Library, and org-internal share links.
- **Precision Operations UI:** Three first-class surface modes (**Dark**, **OLED True Black**, and **Light**) paired with a WCAG-AA dynamic HCT single-accent palette engine (6 curated presets + custom hex picker), sharp `0px` balanced-spacing layout, offline-bundled typography (`Roboto Variable` / `Roboto Mono`), persistent draggable pane resizing (`ResizeHandle`), accessible Radix UI primitive kit (`apps/web/src/ui/`), Command Palette, and an installable mobile-ready PWA.
- **Enterprise Identity, Security & Governance:** OIDC SSO, **SCIM 2.0** automated user/group provisioning and immediate session revocation (Okta, Microsoft Entra ID, Google Workspace), **RFC 6238 TOTP 2FA** with single-use recovery codes, AES-256-GCM at-rest secret sealing (`INSTANCE_SECRET_KEY`), mandatory non-overridable org instructions, feature policy toggles, allowed-model lists, per-user & org monthly token quotas, lossless conversation retention archival & compression (never hard deletion), HMAC-SHA256 signed SIEM audit webhooks, encrypted backups, and an audited Apache-2.0 / Terms acceptance gate.
- **MCPs, Skills, Plugins & Connectors:** Central org MCP definitions with per-user AES-256-GCM sealed credentials and device sync, org-managed `SKILL.md` skills with SHA-256 drift verification and Git CI bundle import, plugin bundles, OAuth connectors, and Activepieces workflow integration.
- **Native Desktop Shell & Flexible Deployment:** Tauri v2 desktop app (`apps/desktop`) with OS keychain session storage, system tray, Quick Entry window, and Ed25519 self-hosted updates; multi-arch Docker Compose (`amd64` + `arm64`), HexOS / TrueNAS SCALE Custom App YAML packs, and zero-sudo per-user installers for macOS, Linux, and Windows.

![Overseeker workspace administration and people management](docs/guides/images/09-settings-people.png)

---

## Quickstart

### 1. Docker Compose (Recommended for Servers)

```sh
git clone https://github.com/hzumbru1/overseeker.git
cd overseeker
cp .env.example .env   # set POSTGRES_PASSWORD and INSTANCE_SECRET_KEY (openssl rand -hex 32)
npm run doctor         # optional: verify env & security posture
docker compose up -d --build
```

Open `http://127.0.0.1:8787` and create the first account — it becomes the workspace owner and instance admin. See the full Docker deployment guide in [`docs/docker.md`](docs/docker.md).

### 2. HexOS & TrueNAS SCALE

Overseeker includes turnkey HexOS / TrueNAS SCALE Custom App Compose stacks with ZFS dataset paths and `x-portals` metadata for **HexOS Anywhere**. The Compose files default to building `overseeker:local` locally on the NAS (zero registry auth friction), while tagged GitHub releases also publish multi-arch (`linux/amd64` + `linux/arm64`) images (`ghcr.io/hzumbru1/overseeker`) via `.github/workflows/docker-publish.yml`:

- **1-Container Lite (embedded PGlite):** [`deploy/hexos/docker-compose.hexos-lite.yml`](deploy/hexos/docker-compose.hexos-lite.yml)
- **Full Multi-User Stack (PostgreSQL 16):** [`deploy/hexos/docker-compose.hexos.yml`](deploy/hexos/docker-compose.hexos.yml)
- Step-by-step setup (including Unraid, Portainer & CasaOS): [`docs/hexos.md`](docs/hexos.md)

### 3. Per-User Installer (macOS / Linux / Windows — No Docker or `sudo`)

Installs Node.js (when needed), Overseeker, Open Terminal, and per-user background services (`launchd` / `systemd --user` / Windows Scheduled Tasks) under `~/.overseeker`.

**macOS / Linux:**

```sh
git clone https://github.com/hzumbru1/overseeker.git
cd overseeker
bash scripts/install/install.sh --mode hub --source "$PWD"
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/hzumbru1/overseeker.git
cd overseeker
powershell -ExecutionPolicy Bypass -File .\scripts\install\install.ps1 -Mode hub -Source (Get-Location)
```

Pass `--mode node` / `-Mode node` to enroll additional remote computers as Open Terminal device hosts. Full options, upgrades, and uninstall instructions live in [`scripts/install/README.md`](scripts/install/README.md).

### 4. Local Development (Node 24+)

Requires Node.js 24+ (npm 11+) and native C/C++ build tools for `node-pty` (Xcode Command Line Tools on macOS, `build-essential` + `python3` on Linux).

```sh
git clone https://github.com/hzumbru1/overseeker.git
cd overseeker
npm ci
npm run dev
```

- Web UI (Vite): `http://127.0.0.1:5173`
- API server (Fastify): `http://127.0.0.1:8787`

By default, local development uses an embedded in-memory **PGlite** database (zero external Postgres setup required). Set `DATABASE_URL=pglite:///abs/path` for persistent local storage or `DATABASE_URL=postgres://...` for PostgreSQL.

---

## Connecting Local Models (Unsloth Studio, Ollama, LM Studio & vLLM)

Overseeker supports cloud providers **and** local inference servers — with **Unsloth Studio** built in as a first-class local provider alongside **Ollama**, **LM Studio**, **vLLM**, and any custom OpenAI-compatible endpoint.

### Connecting Unsloth Studio
1. Start **Unsloth Studio** on the machine hosting your local models (default address: `http://127.0.0.1:8888`, or your LAN/Tailscale host URL if Studio runs on another computer).
2. In Overseeker, open **Settings → Providers & models → Local providers** and click **Add local provider** (or **Scan this device** to auto-detect running local servers).
3. Choose **Unsloth Studio** (`kind: unsloth`), enter the base URL (e.g. `http://127.0.0.1:8888`), and optionally paste your Studio Bearer API key (`sk-unsloth-...` — sealed at rest under `INSTANCE_SECRET_KEY`).
4. Click **Save** (and **Probe** to verify connectivity):
   - **Live model & context discovery:** On local devices, Overseeker queries `<origin>/v1/models` live (preserving namespaced IDs such as `unsloth/gemma-3-27b-it-GGUF` and forwarded IDs such as `ollama/qwen3:8b`) plus a soft-fail `<origin>/api/capabilities` handshake, and passes each loaded model's actual context window to OpenCode automatically.
   - **Remote devices:** To let a paired remote Open Terminal device use an Unsloth Studio endpoint, click **Deliver** on the provider row to merge the endpoint into that device's OpenCode config (add the model IDs you want to expose when Studio is on the remote machine's loopback).
   - **Security boundary:** Overseeker never delegates tool execution to the model server (`enable_tools` is never sent) — all shell, file, browser, and desktop actions always run on your paired device under your permissions and audit log.

See [`docs/providers-models.md#unsloth-studio`](docs/providers-models.md#unsloth-studio) for full details on Unsloth Studio, Ollama, LM Studio, vLLM, and OpenAI-compatible endpoints.

---

## Repository Layout

```text
apps/server        Fastify API, auth/OIDC/SCIM/2FA, governance, MCP/skills, ACP chat, PTY & remote streams
apps/web           React 19 + Vite PWA, dynamic HCT theme engine, Radix UI primitive kit, xterm.js panes
apps/desktop       Tauri v2 native desktop shell (OS keychain, tray, Quick Entry, Ed25519 updater)
packages/shared    Shared TypeScript API, stream, and terminal contracts
deploy/hexos       Turnkey HexOS / TrueNAS SCALE Custom App Compose stacks
scripts/           Bundled installers, updaters, doctor health check, Docker & update-feed helpers
docs/              Architecture, operations, design system, illustrated guides, and AI-agent playbooks
tests/             Root CSS/theme/primitive/script guards, headless-Chrome WCAG AA layout audit & UI smoke
```

---

## Documentation & Playbooks

- **Illustrated How-To Guides (with UI screenshots):** [`docs/guides/README.md`](docs/guides/README.md) — setup, daily chat & productivity, MCPs/skills/plugins, enterprise SSO/SCIM/2FA, AI Environment Advisor, and testing playbooks
- **AI Setup, Security & Troubleshooting Playbook:** [`docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md`](docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md) — secret-free diagnostic commands (`npm run doctor -- --json`, `GET /api/org/diagnostics`) and troubleshooting rubric for any AI coding/ops assistant
- **Internal Desktop Code Signing Playbook:** [`docs/AGENT-INTERNAL-SIGNING.md`](docs/AGENT-INTERNAL-SIGNING.md) — zero-paid-certificate corporate signing (macOS MDM / Windows GPO / Linux GPG) and Tauri Ed25519 self-hosted updates
- **UI Design System & Layout Contract:** [`docs/DESIGN.md`](docs/DESIGN.md) — `0px` balanced-spacing contract, Dark/OLED/Light modes, HCT accent engine, and `apps/web/src/ui/` primitive catalog
- **Operations & Feature Docs:** [`docs/providers-models.md`](docs/providers-models.md) · [`docs/docker.md`](docs/docker.md) · [`docs/hexos.md`](docs/hexos.md) · [`docs/desktop-shell.md`](docs/desktop-shell.md) · [`docs/retention.md`](docs/retention.md) · [`docs/activepieces.md`](docs/activepieces.md) · [`docs/artifacts.md`](docs/artifacts.md) · [`docs/architecture.md`](docs/architecture.md)
- **Repository Guide for AI Agents:** [`AGENTS.md`](AGENTS.md)

---

## Security, Contributing & License

- **Security:** Overseeker connects AI agents to real machines, shells, filesystems, desktop GUIs, and MCP servers. Never expose it to untrusted networks without HTTPS and strong authentication. Read [`SECURITY.md`](SECURITY.md) and run `npm run doctor` before deploying.
- **Contributing:** Contributions are welcome! See [`CONTRIBUTING.md`](CONTRIBUTING.md) and our [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
- **License & Terms:** Licensed under the **Apache License 2.0** ([`LICENSE`](LICENSE)). Provided strictly **"AS IS"** without warranty or author liability — see [`TERMS.md`](TERMS.md), [`DISCLAIMER.md`](DISCLAIMER.md), and [`NOTICE`](NOTICE).
