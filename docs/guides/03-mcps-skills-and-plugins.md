# 03 — Org-Managed MCPs, Skills & Plugin Bundles

> **Jump to:** [Org-managed MCPs & per-user credentials](#1-org-managed-mcps--per-user-credentials) · [Org Skills (`SKILL.md`) & Plugin Bundles](#2-org-skills-skillmd--plugin-bundles) · [Member self-sync & per-chat toggles](#3-member-self-sync--per-chat-overrides)

---

## 1. Org-Managed MCPs & Per-User Credentials

Overseeker lets workspace **Owners** and **Admins** standardize **Model Context Protocol (MCP)** servers across the entire company while keeping every user's personal OAuth/API credentials strictly isolated and encrypted.

### Defining an Org MCP Server (Owner / Admin)
1. Click **Settings** in the bottom-left sidebar footer → **Providers & models** (or **Skills & plugins** for bundled MCP definitions).
2. Add an org MCP server entry with:
   - **Transport & Endpoint / Command:** Remote HTTP/SSE MCP server URL or standard local stdio command (`npx`, `uvx`, internal binary).
   - **Required Credential Fields:** Declare which environment variables or headers each member must supply (e.g., `GITHUB_TOKEN`, `LINEAR_API_KEY`, `JIRA_TOKEN`).
   - **Default Enabled State & Policy:** Decide whether the MCP is enabled by default for all workspace members or opt-in per chat.
3. Save — Overseeker seals any shared config values with **AES-256-GCM** using `INSTANCE_SECRET_KEY`.

### Per-User Sealed Credentials (Every Member)
- Each employee opens **Account → Your MCP credentials & device sync** and enters **their own** personal credentials for any org MCP that requires user-level auth.
- Credentials are encrypted at rest with **AES-256-GCM** using per-record nonces and are never readable by other members or written to `audit_events`.

---

## 2. Org Skills (`SKILL.md`) & Plugin Bundles

Beyond raw tools, teams rely on reusable SOPs, coding conventions, and domain prompts packaged as **`SKILL.md`** files and **Plugin Bundles** (grouping skills + MCP presets + instructions into one toggleable unit).

![Settings Skills and Plugins catalog for org-managed SKILL.md definitions and plugin bundles](images/10-settings-skills-plugins.png)

### Creating or Importing Org Skills
1. Open **Settings → Skills & plugins**.
2. Fill in the **Org Skills** form to author a `SKILL.md` directly (slug, display name, description, and Markdown instructions) and click **Save org skill**, **or** import skills automatically from a Git repository in CI via `POST /api/org/skills/import-bundle` so your team's engineering playbooks stay version-controlled.
3. Keep skills **Enabled** so they can be injected into runs and synced onto paired workstations with SHA-256 drift protection.

### Grouping Tools into Plugin Bundles
1. In the **Plugin bundles** section of **Settings → Skills & plugins**, bundle related org skills and MCP servers (for example: *Engineering Starter Pack*, *Data & Analytics Pack*, or *Security Incident Pack*).
2. Assign bundles across the workspace so new hires get an identical, approved AI toolkit on Day 1 instead of hand-editing JSON files on every laptop.

---

## 3. Member Self-Sync & Per-Chat Overrides

- **One-Click Member Sync:** Members open **Account → Your MCP credentials & device sync** to choose which approved org MCPs, skills (`~/.config/opencode/skills/<slug>/SKILL.md`), and plugin bundles to sync to each Open Terminal workstation (unchecked or admin-disabled servers are cleanly removed with their secrets; local devices attach MCP servers per conversation without syncing).
- **Per-Chat MCP Toggle:** Inside any conversation, click **`+` → MCP servers** in the composer bottom bar (or **`⋯` → MCP servers** in the top header / **Overview** in the right Workspace Panel) to toggle individual MCP servers on or off for that specific conversation without changing workspace defaults.
- **Governance Enforcement:** Any tool or MCP pattern blocked by **Settings → Workspace → Governance** takes precedence over individual chat toggles.

---

**Previous:** [← 02 — Chat, Folder Picker, Research & Artifacts](02-chat-and-productivity.md) · **Next:** [04 — Enterprise Security: People, Governance, SSO, SCIM 2.0 & 2FA →](04-enterprise-security-sso-scim-2fa.md)
