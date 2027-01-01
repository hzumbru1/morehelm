# 03 — Subscriptions, One-Click Apps, Org MCPs, Skills & Plugin Bundles

> **Jump to:** [Your subscriptions (Claude, Codex, Gemini)](#1-your-subscriptions-claude-codex--gemini-cli) · [One-click Remote MCP Connect (OAuth 2.1 DCR) & Apps](#2-one-click-remote-mcp-connect-oauth-21-dcr--app-connectors) · [Org MCPs, `.mcpb` allow-lists & sealed credentials](#3-org-managed-mcps-mcpb-allow-lists--per-user-credentials) · [Org Skills (`SKILL.md`) & Plugin Bundles](#4-org-skills-skillmd--plugin-bundles) · [Member self-sync & per-chat toggles](#5-member-self-sync--per-chat-overrides)

---

## 1. Your Subscriptions (Claude, Codex & Gemini CLI)

If you already pay for a personal **Claude** (Pro/Max), **ChatGPT / Codex**, or **Google Gemini** subscription, MoreHelm lets you optionally pair those CLIs directly on your own computer — with **zero** CLI credentials ever uploaded to or stored on the hub.

![Settings Providers and models view showing Your subscriptions for Claude, Codex, and Gemini CLI alongside cloud and local model servers](images/17-subscriptions-providers.png)

### How Personal Subscription Pairing Works
1. Open **Settings → Providers & models** and look at **Your subscriptions** at the top of the page.
2. Each subscription shows its live status on your paired computer (`Active`, `Sign in needed`, or `Not set up`):
   - **Claude** (`claude-agent-acp` using your local `claude` login)
   - **Codex** (`codex-acp` using your local `codex login`)
   - **Gemini** (native `gemini --acp` using your local Google account login)
3. Click the setup command copy box for any card (newline-separated two-line commands safe for **Windows PowerShell 5.1**, PowerShell 7, CMD, macOS zsh, and Linux bash) and run it on your computer. After signing in, re-run **Connect this computer** (or click **Refresh**) if it does not show up immediately.
4. Once active, switch seamlessly between **OpenCode**, **Claude**, **Codex**, and **Gemini** in the chat composer — even mid-conversation, with compact delta context handoffs!

> **Strict owner-only privacy:** Personal CLI subscriptions belong strictly to the user who paired that computer. Other workspace members — even teammates with access to a shared computer — never see or invoke your personal Claude, Codex, or Gemini CLI logins.

---

## 2. One-Click Remote MCP Connect (OAuth 2.1 DCR) & App Connectors

Connect popular SaaS tools directly into MoreHelm chats from **Settings → Apps & tools → Apps** with hub-terminated OAuth 2.1 tokens sealed at rest (`AES-256-GCM`) so raw access/refresh tokens never reach agent processes.

![Settings Apps and tools Apps tab showing One-click Remote MCP Connect cards and pre-filled OAuth app setup](images/18-one-click-mcp-apps.png)

### One-Click Connect (No Client ID Needed)
For Remote MCP servers supporting **OAuth 2.1 Dynamic Client Registration (RFC 9728 / RFC 8414 / RFC 7591)** with **PKCE (`S256`)** and **RFC 8707 resource indicators**, workspace owners/admins can connect in one click without manually registering an OAuth developer app:
- **Built-in 1-click connectors:** **Notion**, **Linear**, **Atlassian (Jira & Confluence)**, **Figma**, **Sentry**, and **Stripe**.
- **Custom Remote MCP URL…:** Expand the custom form to register any `https://` OAuth 2.1 Remote MCP endpoint (strict SSRF-validated public HTTPS only, zero embedded credentials).

### Pre-Filled Manual OAuth Setup Links
For providers that still require creating your own OAuth app in their developer console (such as **Slack**, **GitHub**, **Google Workspace**, and **Microsoft 365**):
1. Click **Add an app** and pick the provider.
2. In Step 2 (next to MoreHelm's callback URL), click **`Open setup (pre-filled) ↗`**:
   - **Slack:** Opens a pre-filled Slack App Manifest with MoreHelm's required scopes and your hub's exact callback URL.
   - **GitHub:** Opens a pre-filled GitHub OAuth App creation form.
   - **Google Workspace & Microsoft 365:** Opens the provider's developer console directly alongside exact copy-ready callback URLs.
3. Paste the resulting Client ID and Client Secret (sealed with `AES-256-GCM`) and click **Connect**.

### Large Toolsets
Every tool an app offers takes up room in the model's context. When an app, or the hub-hosted MCP servers together, offers more tools than its share of 40, MoreHelm gives the agent a **search tool** and a **call tool** instead of the full list, and it looks up what it needs. All the tools stay available, and the same rules apply: changes still ask for your approval, and Plan mode still blocks them.

The 40 is split evenly between the apps turned on for the chat, but never below 8 each; all hub-hosted MCP servers count as one app. To change it, set `MOREHELM_MCP_TOOL_LIST_LIMIT` on the hub; `0` always lists every tool. Other MCP servers, such as those running on your own computer, are not affected.

---

## 3. Org-Managed MCPs, `.mcpb` Allow-Lists & Per-User Credentials

MoreHelm lets workspace **Owners** and **Admins** standardize **Model Context Protocol (MCP)** servers across the entire company while keeping every user's personal OAuth/API credentials strictly isolated and encrypted.

### Defining an Org MCP Server & `.mcpb` Device Allow-Lists (Owner / Admin)
1. Open **Settings → Apps & tools → MCP servers** and choose **Add MCP servers**.
2. Pick a ready-made starter catalog entry (including Context7, Hugging Face, Unsloth Docs, and Unsloth Studio), paste the JSON config from a server's docs, upload a **`.mcpb`** bundle or `.json` file, or enter a command/URL manually.
3. Pasted configs and `.mcpb` bundles are shown in a dry-run review screen displaying every command and argument they will run. Choose whether **every computer** or only **specific allowed computers** (`.mcpb` device allow-list) may run it. Nothing is saved until you click **Add to workspace**.
4. Use **Edit** to adjust settings, toggle availability, or store workspace-shared secrets sealed with **AES-256-GCM** using `INSTANCE_SECRET_KEY`.

### Per-User Sealed Credentials (Every Member)
- Each member opens **Settings → Apps & tools → MCP servers** and chooses **Your key** on any server that requires a personal credential, then clicks **Turn on** to sync it to their paired computer.
- Credentials are encrypted at rest with **AES-256-GCM** using per-record nonces and are never readable by other members or written to `audit_events`.

---

## 4. Org Skills (`SKILL.md`) & Plugin Bundles

Beyond raw tools, teams rely on reusable SOPs, coding conventions, and domain prompts packaged as **`SKILL.md`** files and **Plugin Bundles** (grouping skills + MCP presets + instructions into one toggleable unit).

![Settings Apps and tools page on the Skills tab](images/10-settings-skills-plugins.png)

### Creating or Importing Org Skills
1. Open **Settings → Apps & tools → Skills**.
2. Paste a GitHub link under **Add from a link**, choose **Make one with AI**, choose **New skill** to write one, use **Add from files** for existing `SKILL.md` files, or import skills automatically from a Git repository in CI via `POST /api/org/skills/import-bundle`.
3. Keep a skill switched **on** so it can be mentioned with `@` in chats and synced onto paired workstations with SHA-256 drift protection.

### Adding Skills and Plugins from a GitHub Link (Owner / Admin)
The **Skills** and **Plugins** tabs share **Add from a link**. Paste a public GitHub link to:

| Link to | What you get |
|---|---|
| A `SKILL.md` file | That skill |
| A folder or repository | Every `SKILL.md` in it, up to 50 |
| A plugin (`.claude-plugin/plugin.json`) | Its skills, commands as skills, and a plugin grouping them |
| A plugin list (`.claude-plugin/marketplace.json`) | A choice of its plugins, one at a time |
| A `.mcpb` release asset | Standard security review on the **MCP servers** tab |

1. Click **Check link** to inspect the full text of every skill, any MCP servers a plugin requests, what is **not** added (hooks/scripts are excluded), and the exact pinned commit SHA (with warnings for hidden characters or untrusted PR commits).
2. Click **Add** to save that exact commit atomically. Any MCP servers requested by a plugin start **turned off** until an admin explicitly turns **Available** on.
3. Click **Check for update** later to review new commits before updating.

> Agents follow a skill's text for everyone in the workspace. Read it before adding it, as you would review code before running it.

### Making a Skill with AI & Grouping into Plugin Bundles
- Click **Make one with AI** on the **Skills** tab to draft a `SKILL.md` interactively in chat, then click **Review and add**.
- Open **Settings → Apps & tools → Plugins → New plugin** to group related skills and MCP servers (e.g. *Engineering Starter Pack* or *Security Incident Pack*) so new teammates get an approved toolkit on Day 1.

---

## 5. Member Self-Sync & Per-Chat Overrides

- **One-Click Member Sync:** Open **Settings → Apps & tools → MCP servers → On your computers** to choose which approved org MCPs, skills (`~/.config/opencode/skills/<slug>/SKILL.md`), and plugin bundles sync to each Open Terminal computer (unchecked or admin-disabled servers are cleanly removed along with their delivered secrets).
- **Per-Chat Tools Toggle:** In any chat or new chat, click **Tools** in the composer bottom bar to turn individual MCP servers and connected Apps on or off for that conversation without changing workspace defaults.
- **Check:** Click **Check** on a server in **MCP servers** to test connectivity from a chosen computer and inspect its available tools without saving changes.
- **Governance Enforcement:** Any tool or MCP pattern blocked under **Settings → Workspace → Governance** overrides individual chat toggles.

---

**Previous:** [← 02 — Chat-First Workspace, Agent Browser, Rich Office Suite & 3D Studio](02-chat-and-productivity.md) · **Next:** [04 — Enterprise Security: People, Governance, SSO, SCIM 2.0 & 2FA →](04-enterprise-security-sso-scim-2fa.md)
