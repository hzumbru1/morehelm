# MoreHelm Illustrated How-To Guides

> [!WARNING]
> **Early Alpha:** MoreHelm is a very early-stage project under active development. Features, screens, and workflows are evolving rapidly — expect rough edges and back up your data before upgrading.

Welcome to the complete, searchable documentation set for **MoreHelm**. Every guide includes step-by-step instructions and real UI screenshots captured directly from the live application.

> **Search inside the app:** Click **Help & legal (?)** in the sidebar footer → **Setup & help** (or press `Cmd/Ctrl+K` → **Open Setup & help**) for instant keyword + category search across all guides **and** the live **AI Environment & Security Advisor**.
>
> **Search from your terminal or editor (from the repository root):**
> ```sh
> rg -i "scim|totp|hexos|mcp|artifact|temporary chat|oled|resize" docs/guides/
> ```
>
> **Let an AI agent configure or audit your deployment:** Point any AI coding assistant or LLM at [`../AGENT-SETUP-SECURITY-TROUBLESHOOT.md`](../AGENT-SETUP-SECURITY-TROUBLESHOOT.md) or click **Copy secret-free AI audit prompt** inside **Setup & help → AI security advisor**.

---

## Quick-Find Searchable Index

| Topic | Keywords | Where in the UI | Guide |
| --- | --- | --- | --- |
| **Deploy on Docker, HexOS, TrueNAS, or Native Installers** | `docker`, `hexos`, `truenas`, `zfs`, `postgres`, `pglite`, `https`, `install.sh`, `install.ps1` | Host / NAS | [01 — Setup & Deployment](01-setup-and-deployment.md) |
| **First-run account & Legal Gate** | `login`, `register`, `owner`, `terms`, `disclaimer`, `apache-2.0`, `audit` | Login screen | [01 — Setup & Deployment](01-setup-and-deployment.md#2-first-run-sign-in--legal-acceptance-gate) |
| **Connect computers & local workstations** | `device`, `add device`, `open terminal`, `opencode`, `ollama`, `unsloth`, `workstation` | Sidebar → **Devices → Add device** | [01 — Setup & Deployment](01-setup-and-deployment.md#3-connect-your-first-computer) |
| **Appearance (Dark, OLED, Light, HCT accents), Collapsible Sidebar & Resizable Panes** | `appearance`, `theme`, `dark`, `oled`, `light`, `accent`, `hct`, `hex`, `tooltip`, `resize`, `drag`, `sidebar`, `drawer` | Sidebar footer → **Appearance**, **Account → Appearance**, `Cmd/Ctrl+K` | [02 — Chat & Productivity](02-chat-and-productivity.md#1-appearance-collapsible-sidebar--resizable-panes) |
| **Chat-First workspace, in-composer controls, folder picker & attachments** | `chat`, `composer`, `computer`, `model`, `mode`, `plan`, `folder`, `directory`, `paste`, `drop`, `screenshot`, `dictation`, `voice`, `edit`, `regenerate` | Centered prompt canvas & composer bottom bar (`+`, Computer, Model, Mode) | [02 — Chat & Productivity](02-chat-and-productivity.md#2-chat-first-workspace-in-composer-controls--folder-picker) |
| **Temporary chats, Markdown export & Right Workspace Panel** | `temporary`, `ephemeral`, `incognito`, `export`, `markdown`, `diff`, `pr`, `terminal`, `files`, `browser`, `desktop` | Sidebar → **Temp** · Top-right **Workspace Panel** toggle · Chat `⋯` menu | [02 — Chat & Productivity](02-chat-and-productivity.md#3-temporary-chats-markdown-export--right-workspace-panel) |
| **Research Mode (multi-source synthesis)** | `research`, `deep research`, `citations`, `report`, `web search` | Sidebar → **More → Research** | [02 — Chat & Productivity](02-chat-and-productivity.md#4-research-mode) |
| **Interactive App Artifacts & Org Share Links** | `artifacts`, `html`, `sandbox`, `share`, `preview`, `library` | Sidebar → **Artifacts** & Right Workspace Panel → **Artifacts** | [02 — Chat & Productivity](02-chat-and-productivity.md#5-interactive-app-artifacts--org-share-links) |
| **Desktop Computer Use & Screenshot-to-Chat** | `desktop`, `tauri`, `computer use`, `screenshot`, `cmd+shift+s`, `signing`, `updater` | Composer **Mode → Computer use** · `+ → Capture screenshot` / `Cmd/Ctrl+Shift+S` | [02 — Chat & Productivity](02-chat-and-productivity.md#6-desktop-app-computer-use--internal-code-signing) |
| **Org MCPs & per-user sealed credentials** | `mcp`, `model context protocol`, `credentials`, `sync`, `aes-256-gcm`, `per-chat` | **Settings → Apps & tools → MCP servers** · Chat `+` / `⋯` → **MCP servers** | [03 — MCPs, Skills & Plugins](03-mcps-skills-and-plugins.md#1-org-managed-mcps--per-user-credentials) |
| **Org Skills (`SKILL.md`) & Plugin Bundles** | `skills`, `skill.md`, `plugins`, `bundles`, `git`, `ci`, `catalog` | **Settings → Apps & tools** | [03 — MCPs, Skills & Plugins](03-mcps-skills-and-plugins.md#2-org-skills-skillmd--plugin-bundles) |
| **People, roles & email invites** | `people`, `users`, `members`, `invite`, `owner`, `admin`, `rbac` | Sidebar footer → **Settings → People** | [04 — Enterprise Security](04-enterprise-security-sso-scim-2fa.md#1-people-roles--invitations) |
| **Org Governance, cold archival retention & SIEM webhooks** | `governance`, `policy`, `retention`, `compress`, `archive`, `siem`, `webhook`, `hmac`, `audit log`, `csv`, `system prompt` | **Settings → Workspace → Governance** | [04 — Enterprise Security](04-enterprise-security-sso-scim-2fa.md#2-org-governance-retention--siem-webhooks) |
| **OIDC Single Sign-On & SCIM 2.0 provisioning** | `sso`, `oidc`, `scim`, `okta`, `entra`, `google workspace`, `deprovision`, `revoke` | **Settings → Instance** & **Workspace → SCIM 2.0** | [04 — Enterprise Security](04-enterprise-security-sso-scim-2fa.md#3-oidc-sso--scim-20-provisioning) |
| **Two-Factor Authentication (TOTP 2FA) & Sessions** | `2fa`, `totp`, `mfa`, `authenticator`, `recovery codes`, `sessions`, `password` | Sidebar footer → **Account** (profile row) | [04 — Enterprise Security](04-enterprise-security-sso-scim-2fa.md#4-two-factor-authentication-totp--active-sessions) |
| **AI Environment & Security Advisor** | `advisor`, `diagnostics`, `doctor`, `ai audit`, `troubleshoot`, `security check` | Sidebar footer → **Help & legal (?) → Setup & help** | [05 — AI Advisor & Troubleshooting](05-ai-environment-advisor-and-troubleshooting.md) |
| **LLM-friendly testing, 105-view UI audit & API smoke playbook** | `vitest`, `typecheck`, `node --test`, `theme-engine`, `ui-primitives-contract`, `web-layout-css`, `test:ui:layout`, `wcag`, `configLoader`, `doctor`, `curl`, `smoke` | Terminal / AI agent | [06 — LLM Testing Playbook](06-llm-testing-playbook.md) |
| **Plain-English UI testing checklist** | `checklist`, `pass/fail`, `appearance`, `oled`, `resize`, `tooltip`, `cloudflare`, `command palette`, `steering note`, `ollama`, `unsloth`, `device sharing`, `container mode` | Browser UI | [07 — UI Testing Guide](07-ui-testing-guide.md) |

---

## All Guides in Order

1. **[01 — Setup, Deployment & Connecting Devices](01-setup-and-deployment.md)** — Public clone, Docker Compose, HexOS/TrueNAS SCALE, native installers, first-run Legal Gate, and pairing workstations.
2. **[02 — Chat-First Workspace, Appearance, Resizable Panes, Research & Artifacts](02-chat-and-productivity.md)** — Dark/OLED/Light surface modes, dynamic HCT accents, single collapsible sidebar, draggable persistent resize handles, just-type New Chat with in-composer Computer/Model/Mode controls, folder picker, temporary chats, Markdown export, collapsible Right Workspace Panel (Overview, Terminal, Files, Diff, Browser, Desktop, Artifacts), Research Mode, Interactive App Artifacts, and Desktop Computer Use.
3. **[03 — Org-Managed MCPs, Skills & Plugin Bundles](03-mcps-skills-and-plugins.md)** — Centralizing MCP tools with per-user AES-256-GCM credentials, `SKILL.md` skills, and team plugin bundles.
4. **[04 — Enterprise Security: People, Governance, SSO, SCIM 2.0 & 2FA](04-enterprise-security-sso-scim-2fa.md)** — RBAC, lossless cold-archival conversation retention, SIEM webhooks, OIDC SSO, SCIM 2.0 auto-deprovisioning, and RFC 6238 TOTP 2FA.
5. **[05 — AI Environment & Security Advisor + Troubleshooting](05-ai-environment-advisor-and-troubleshooting.md)** — Hooking up your own AI model to audit security, run `npm run doctor`, and fix deployment issues.
6. **[06 — LLM-Friendly Testing & Verification Playbook](06-llm-testing-playbook.md)** — Exact root commands, `node --test tests/*.test.ts` (`theme-engine`, `ui-primitives-contract`, `web-layout-css`), 105-view WCAG AA Chrome layout audit (`npm run test:ui:layout`), `apps/web/src/ui/` primitive guardrails, secret-free API smoke checks, and failure-to-fix table.
7. **[07 — Plain-English UI Testing Guide (Checklist)](07-ui-testing-guide.md)** — Printable Pass/Fail/Notes browser checklist covering HTTPS, Appearance/OLED/HCT accents, collapsible sidebar & resizable panes, in-composer controls & Right Workspace Panel, Command Palette, Context Inspector & Steering Note, local models (Ollama / Unsloth Studio), Device Sharing, Activepieces, and container control-plane honesty.

---

## AI-Agent Playbooks & Architecture References

- **[AI Setup, Security Analysis & Troubleshooting Playbook](../AGENT-SETUP-SECURITY-TROUBLESHOOT.md)** — Hand this file to any AI agent so it can inspect your environment safely (zero secrets exposed) and guide remediation.
- **[AI Internal Desktop Code Signing Playbook](../AGENT-INTERNAL-SIGNING.md)** — Zero-paid-certificate internal PKI signing (macOS / Windows / Linux) + free Tauri Ed25519 self-hosted auto-updates.
- **[UI Design System & Layout Contract](../DESIGN.md)** — Sharp `0px` geometry, `dark`/`oled`/`light` surface modes, dynamic HCT accent engine, `apps/web/src/ui/` primitive catalog (including `ResizeHandle` & `Popover`/`Tooltip` composition), and automated WCAG AA guards.
- **[HexOS & TrueNAS SCALE Guide](../hexos.md)** — Turnkey Compose packs and ZFS dataset setup.
- **[UGREEN NAS Guide](../ugreen.md)** — One Compose file with Tailscale included.

---

## Regenerating Screenshots

All 16 UI screenshots in [`images/`](images/) are generated reproducibly against a clean temporary instance from the repository root via:

```sh
node scripts/capture-guide-screenshots.mjs
```
