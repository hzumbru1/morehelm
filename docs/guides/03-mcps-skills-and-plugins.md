# 03 — Org-Managed MCPs, Skills & Plugin Bundles

> **Jump to:** [Org-managed MCPs & per-user credentials](#1-org-managed-mcps--per-user-credentials) · [Org Skills (`SKILL.md`) & Plugin Bundles](#2-org-skills-skillmd--plugin-bundles) · [Member self-sync & per-chat toggles](#3-member-self-sync--per-chat-overrides)

---

## 1. Org-Managed MCPs & Per-User Credentials

MoreHelm lets workspace **Owners** and **Admins** standardize **Model Context Protocol (MCP)** servers across the entire company while keeping every user's personal OAuth/API credentials strictly isolated and encrypted.

### Defining an Org MCP Server (Owner / Admin)
1. Open **Settings → Apps & tools → MCP servers** and choose **Add MCP servers**.
2. Pick a ready-made one, paste the JSON config the server's own guide gives you, choose a `.mcpb` or `.json` file, or enter a command or address.
3. A pasted config or file is shown for you to check first, with what it will run. You also choose whether every computer or only some may use it. Nothing is added until you choose **Add to workspace**.
4. Use **Edit** to change it, make it unavailable, or save settings shared by everyone. MoreHelm seals those with **AES-256-GCM** using `INSTANCE_SECRET_KEY`.

### Per-User Sealed Credentials (Every Member)
- Each member opens **Settings → Apps & tools → MCP servers** and chooses **Your key** on any server that needs one. **Turn on** then puts the server on their computer.
- Credentials are encrypted at rest with **AES-256-GCM** using per-record nonces and are never readable by other members or written to `audit_events`.

---

## 2. Org Skills (`SKILL.md`) & Plugin Bundles

Beyond raw tools, teams rely on reusable SOPs, coding conventions, and domain prompts packaged as **`SKILL.md`** files and **Plugin Bundles** (grouping skills + MCP presets + instructions into one toggleable unit).

![Settings, Apps & tools page on the Skills tab](images/10-settings-skills-plugins.png)

### Creating or Importing Org Skills
1. Open **Settings → Apps & tools → Skills**.
2. Choose **New skill** to write one, or **Add from files** for `SKILL.md` files you already have, **or** import skills automatically from a Git repository in CI via `POST /api/org/skills/import-bundle` so your team's engineering playbooks stay version-controlled.
3. Keep a skill switched **on** so it can be injected into runs and synced onto paired workstations with SHA-256 drift protection.

### Grouping Tools into Plugin Bundles
1. In **Settings → Apps & tools → Plugins**, choose **New plugin** and bundle related org skills and MCP servers (for example: *Engineering Starter Pack*, *Data & Analytics Pack*, or *Security Incident Pack*).
2. Assign bundles across the workspace so new hires get an identical, approved AI toolkit on Day 1 instead of hand-editing JSON files on every laptop.

---

## 3. Member Self-Sync & Per-Chat Overrides

- **One-Click Member Sync:** Members open **Settings → Apps & tools → MCP servers → On your computers** to choose which approved org MCPs, skills (`~/.config/opencode/skills/<slug>/SKILL.md`), and plugin bundles to sync to each Open Terminal workstation (unchecked or admin-disabled servers are cleanly removed with their secrets; local devices attach MCP servers per conversation without syncing).
- **Per-Chat MCP Toggle:** Inside any conversation, click **`+`** in the composer bottom bar (or **`⋯` → MCP servers** in the top header / **Overview** in the right Workspace Panel) to toggle individual MCP servers on or off for that specific conversation without changing workspace defaults.
- **Governance Enforcement:** Any tool or MCP pattern blocked by **Settings → Workspace → Governance** takes precedence over individual chat toggles.

---

**Previous:** [← 02 — Chat, Folder Picker, Research & Artifacts](02-chat-and-productivity.md) · **Next:** [04 — Enterprise Security: People, Governance, SSO, SCIM 2.0 & 2FA →](04-enterprise-security-sso-scim-2fa.md)
