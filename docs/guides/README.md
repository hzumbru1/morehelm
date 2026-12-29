# MoreHelm Illustrated How-To Guides

> [!WARNING]
> **Early Alpha:** MoreHelm is an early-stage project under active development. Features, screens, and workflows are evolving rapidly — back up your data before upgrading.

Welcome to the complete, searchable documentation set for **MoreHelm**. Every guide includes step-by-step instructions and real UI screenshots captured directly from the live application.

> **Search inside the app:** Click **Help & legal (?)** in the sidebar footer → **Setup & help** (or press `Cmd/Ctrl+K` → **Open Setup & help**) for instant keyword + category search across all guides **and** the live **AI Environment & Security Advisor**.
>
> **Search from your terminal or editor (from the repository root):**
> ```sh
> rg -i "scim|totp|hexos|mcp|dcr|subscriptions|agent browser|artifact|sheet|slides|3d|private chat|oled|resize" docs/guides/
> ```
>
> **Let an AI agent configure or audit your deployment:** Point any AI coding assistant or LLM at [`../AGENT-SETUP-SECURITY-TROUBLESHOOT.md`](../AGENT-SETUP-SECURITY-TROUBLESHOOT.md) or click **Copy secret-free AI audit prompt** inside **Setup & help → AI security advisor**.

---

## Quick-Find Searchable Index

| Topic | Keywords | Where in the UI | Guide |
| --- | --- | --- | --- |
| **Deploy on Docker, HexOS, TrueNAS, or Native Installers** | `docker`, `hexos`, `truenas`, `zfs`, `postgres`, `pglite`, `https`, `install.sh`, `install.ps1`, `acceptall`, `powershell` | Host / NAS | [01 — Setup & Deployment](01-setup-and-deployment.md) |
| **First-run account & Legal Gate** | `login`, `register`, `owner`, `terms`, `disclaimer`, `apache-2.0`, `audit` | Login screen | [01 — Setup & Deployment](01-setup-and-deployment.md#2-first-run-sign-in--legal-acceptance-gate) |
| **Connect computers, device sharing & shared workspace models** | `device`, `add device`, `pair`, `setup`, `open terminal`, `opencode`, `ollama`, `unsloth`, `sharing`, `look`, `full use`, `public_url` | Sidebar → **Devices → Add device** · **Devices → Sharing** · **Settings → Providers & models** | [01 — Setup & Deployment](01-setup-and-deployment.md#3-connect-your-first-computer) |
| **Appearance (Dark, OLED, Light, HCT accents), Collapsible Sidebar & Resizable Panes** | `appearance`, `theme`, `dark`, `oled`, `light`, `accent`, `hct`, `hex`, `tooltip`, `resize`, `drag`, `sidebar`, `drawer` | Sidebar footer → **Appearance**, **Settings → Account → Preferences**, `Cmd/Ctrl+K` | [02 — Chat & Productivity](02-chat-and-productivity.md#1-appearance-collapsible-sidebar--resizable-panes) |
| **Chat-First workspace, Queue/Steer, Dictation, Auto-Save Memory & Projects** | `chat`, `composer`, `queue`, `steer`, `computer`, `model`, `mode`, `plan`, `folder`, `directory`, `paste`, `drop`, `screenshot`, `dictation`, `voice`, `memory`, `project`, `delete project`, `worktree` | Centered prompt canvas & composer bottom bar (`+`, Tools, Computer, Model, Mode) | [02 — Chat & Productivity](02-chat-and-productivity.md#2-chat-first-workspace-in-composer-controls--folder-picker) |
| **Private chats, Markdown export & Right Workspace Panel** | `private`, `temporary`, `ephemeral`, `incognito`, `export`, `markdown`, `changes`, `diff`, `pr`, `terminal`, `files`, `side chat`, `desktop` | Sidebar → **Private** · Top-right **Workspace Panel** toggle · Chat `⋯` menu | [02 — Chat & Productivity](02-chat-and-productivity.md#3-private-chats-markdown-export--right-workspace-panel) |
| **Built-In Controllable Agent Browser & Human Takeover** | `browser`, `cdp`, `agent browser`, `take over`, `hand back`, `captcha`, `2fa`, `ephemeral`, `iframe` | Right Workspace Panel → **Browser** | [02 — Chat & Productivity](02-chat-and-productivity.md#4-built-in-controllable-agent-browser--human-takeover) |
| **Research Mode (multi-source synthesis)** | `research`, `deep research`, `citations`, `report`, `web search` | Sidebar → **More → Research** | [02 — Chat & Productivity](02-chat-and-productivity.md#5-research-mode) |
| **Chat Artifacts, Live Team + AI Co-Editing, Rich Office Suite (Docs/Sheets/Slides) & 3D Studio** | `artifacts`, `collab`, `live ai`, `share`, `comments`, `docs`, `docx`, `sheets`, `xlsx`, `formulas`, `charts`, `slides`, `pptx`, `present`, `3d`, `stl`, `cad`, `html`, `sandbox` | Sidebar → **Artifacts** & Right Workspace Panel → **More ▾ → Artifacts** | [02 — Chat & Productivity](02-chat-and-productivity.md#6-chat-artifacts-live-team--ai-co-editing-rich-office-suite--3d-studio) |
| **Desktop App, Live Computer Use & Internal Code Signing** | `desktop`, `tauri`, `computer use`, `live stream`, `screenshots`, `offline dictation`, `cmd+shift+s`, `signing`, `updater` | Composer **Tools → Computer use** · `+ → Capture screenshot` / `Cmd/Ctrl+Shift+S` | [02 — Chat & Productivity](02-chat-and-productivity.md#7-desktop-app-computer-use--internal-code-signing) |
| **Personal Subscriptions (Claude, Codex, Gemini CLI)** | `subscriptions`, `claude`, `codex`, `chatgpt`, `gemini`, `acp`, `owner-only` | **Settings → Providers & models → Your subscriptions** | [03 — Subscriptions, Apps, MCPs & Skills](03-mcps-skills-and-plugins.md#1-your-subscriptions-claude-codex--gemini-cli) |
| **One-Click Remote MCP Connect (OAuth 2.1 DCR) & Pre-Filled OAuth Apps** | `oauth`, `dcr`, `one-click`, `notion`, `linear`, `atlassian`, `jira`, `confluence`, `figma`, `sentry`, `stripe`, `slack`, `github`, `google`, `microsoft 365` | **Settings → Apps & tools → Apps** | [03 — Subscriptions, Apps, MCPs & Skills](03-mcps-skills-and-plugins.md#2-one-click-remote-mcp-connect-oauth-21-dcr--app-connectors) |
| **Org MCPs, `.mcpb` device allow-lists & per-user sealed credentials** | `mcp`, `mcpb`, `model context protocol`, `credentials`, `sync`, `aes-256-gcm`, `per-chat` | **Settings → Apps & tools → MCP servers** · Chat **Tools** button | [03 — Subscriptions, Apps, MCPs & Skills](03-mcps-skills-and-plugins.md#3-org-managed-mcps-mcpb-allow-lists--per-user-credentials) |
| **Org Skills (`SKILL.md`) & Plugin Bundles** | `skills`, `skill.md`, `plugins`, `bundles`, `git`, `ci`, `catalog` | **Settings → Apps & tools → Skills / Plugins** | [03 — Subscriptions, Apps, MCPs & Skills](03-mcps-skills-and-plugins.md#4-org-skills-skillmd--plugin-bundles) |
| **People, roles & email invites** | `people`, `users`, `members`, `invite`, `owner`, `admin`, `rbac` | Sidebar footer → **Settings → People** | [04 — Enterprise Security](04-enterprise-security-sso-scim-2fa.md#1-people-roles--invitations) |
| **Org Governance, cold archival retention & SIEM webhooks** | `governance`, `policy`, `retention`, `compress`, `archive`, `siem`, `webhook`, `hmac`, `audit log`, `csv`, `system prompt` | **Settings → Workspace → Governance** | [04 — Enterprise Security](04-enterprise-security-sso-scim-2fa.md#2-org-governance-retention--siem-webhooks) |
| **OIDC Single Sign-On & SCIM 2.0 provisioning** | `sso`, `oidc`, `scim`, `okta`, `entra`, `google workspace`, `deprovision`, `revoke` | **Settings → Instance** & **Settings → Workspace → Single sign-on / SCIM 2.0** | [04 — Enterprise Security](04-enterprise-security-sso-scim-2fa.md#3-oidc-sso--scim-20-provisioning) |
| **Two-Factor Authentication (TOTP 2FA) & Sessions** | `2fa`, `totp`, `mfa`, `authenticator`, `recovery codes`, `sessions`, `password` | Sidebar footer → **Account** (**Settings → Account → Security & sessions**) | [04 — Enterprise Security](04-enterprise-security-sso-scim-2fa.md#4-two-factor-authentication-totp--active-sessions) |
| **AI Environment & Security Advisor** | `advisor`, `diagnostics`, `doctor`, `ai audit`, `troubleshoot`, `security check` | Sidebar footer → **Help & legal (?) → Setup & help** | [05 — AI Advisor & Troubleshooting](05-ai-environment-advisor-and-troubleshooting.md) |
| **LLM-friendly testing, UI audit & API smoke playbook** | `vitest`, `typecheck`, `node --test`, `theme-engine`, `ui-primitives-contract`, `web-layout-css`, `public-hygiene`, `test:ui:layout`, `wcag`, `configLoader`, `doctor`, `curl`, `smoke` | Terminal / AI agent | [06 — LLM Testing Playbook](06-llm-testing-playbook.md) |
| **Plain-English UI testing checklist** | `checklist`, `pass/fail`, `appearance`, `oled`, `resize`, `tooltip`, `cloudflare`, `command palette`, `steering note`, `ollama`, `unsloth`, `device sharing`, `agent browser`, `rich docs`, `sheets`, `slides`, `3d`, `container mode` | Browser UI | [07 — UI Testing Guide](07-ui-testing-guide.md) |

---

## All Guides in Order

1. **[01 — Setup, Deployment & Connecting Devices](01-setup-and-deployment.md)** — Public clone, Docker Compose, HexOS/TrueNAS SCALE, native installers (`-AcceptAll` single upfront UAC on Windows, one-click setup on macOS), first-run Legal Gate, pairing workstations, device privacy/sharing (`Look` vs `Full use`), and shared workspace models (`PUBLIC_URL`).
2. **[02 — Chat-First Workspace, Agent Browser, Rich Office Suite & 3D Studio](02-chat-and-productivity.md)** — Dark/OLED/Light surface modes, dynamic HCT accents, collapsible sidebar with project `⋯` menu & delete, draggable persistent resize handles, New Chat with queue/steer, offline dictation, intelligent auto-save memory, Private chats, single-header Right Workspace Panel, Built-In Controllable Agent Browser (`Take over` / `Hand back`), Research Mode, Chat right-panel Live Team + AI Co-Editing, Rich Docs/Sheets/Slides Editors (`.docx`/`.xlsx`/`.pptx`), 3D Design Studio, and Desktop Computer Use.
3. **[03 — Subscriptions, One-Click Apps, Org MCPs, Skills & Plugin Bundles](03-mcps-skills-and-plugins.md)** — Owner-only **Your subscriptions** (Claude, Codex, Gemini CLI), **One-click Remote MCP Connect (OAuth 2.1 DCR)** for Notion/Linear/Atlassian/Figma/Sentry/Stripe & custom HTTPS URLs, pre-filled Slack/GitHub OAuth setup links, `.mcpb` device allow-lists, org MCPs with per-user AES-256-GCM credentials, `SKILL.md` skills, and team plugin bundles.
4. **[04 — Enterprise Security: People, Governance, SSO, SCIM 2.0 & 2FA](04-enterprise-security-sso-scim-2fa.md)** — RBAC, lossless cold-archival conversation retention, SIEM webhooks, OIDC SSO, SCIM 2.0 auto-deprovisioning, and RFC 6238 TOTP 2FA under **Settings → Account**.
5. **[05 — AI Environment & Security Advisor + Troubleshooting](05-ai-environment-advisor-and-troubleshooting.md)** — Hooking up your own AI model to audit security, run `npm run doctor`, and fix deployment, Windows ACP, and live desktop stream issues.
6. **[06 — LLM-Friendly Testing & Verification Playbook](06-llm-testing-playbook.md)** — Exact root commands, `node --test tests/*.test.ts` (`theme-engine`, `ui-primitives-contract`, `web-layout-css`, `public-hygiene`), WCAG AA Chrome layout audit (`npm run test:ui:layout`), `apps/web/src/ui/` primitive guardrails, secret-free API smoke checks, and failure-to-fix table.
7. **[07 — Plain-English UI Testing Guide (Checklist)](07-ui-testing-guide.md)** — Printable Pass/Fail/Notes browser checklist covering HTTPS, Appearance/OLED/HCT accents, collapsible sidebar & resizable panes, in-composer controls, Built-In Agent Browser, Rich Office Editors & Live AI Co-Editing, 3D Studio, 1-Click Remote MCP Apps, Subscriptions, local models (Ollama / Unsloth Studio), Device Sharing, and container control-plane honesty.

---

## AI-Agent Playbooks & Architecture References

- **[AI Setup, Security Analysis & Troubleshooting Playbook](../AGENT-SETUP-SECURITY-TROUBLESHOOT.md)** — Hand this file to any AI agent so it can inspect your environment safely (zero secrets exposed) and guide remediation.
- **[AI Internal Desktop Code Signing Playbook](../AGENT-INTERNAL-SIGNING.md)** — Zero-paid-certificate internal PKI signing (macOS / Windows / Linux) + free Tauri Ed25519 self-hosted auto-updates.
- **[UI Design System & Layout Contract](../DESIGN.md)** — Sharp geometry, `dark`/`oled`/`light` surface modes, dynamic HCT accent engine, `apps/web/src/ui/` primitive catalog (including `Icon`, `StatusDot`, `MeterBar`, `ResizeHandle`, and `Popover`/`Tooltip` composition), and automated WCAG AA guards.
- **[HexOS & TrueNAS SCALE Guide](../hexos.md)** — Turnkey Compose packs and ZFS dataset setup.
- **[UGREEN NAS Guide](../ugreen.md)** — One Compose file with Tailscale included.

---

## Regenerating Screenshots

All 23 UI screenshots in [`images/`](images/) are generated reproducibly against a clean temporary instance (in-memory PGlite, privacy-clean `alice@example.com` fixtures, zero real secrets or host paths) from the repository root via:

```sh
node scripts/capture-guide-screenshots.mjs
```
