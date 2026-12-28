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
2. Paste a GitHub link under **Add from a link** (see below), choose **Make one with AI**, choose **New skill** to write one, or use **Add from files** for `SKILL.md` files you already have, **or** import skills automatically from a Git repository in CI via `POST /api/org/skills/import-bundle` so your team's engineering playbooks stay version-controlled.
3. Keep a skill switched **on** so it can be injected into runs and synced onto paired workstations with SHA-256 drift protection.

### Adding Skills and Plugins from a GitHub Link (Owner / Admin)
The **Skills** and **Plugins** tabs share one box, **Add from a link**. Paste a public GitHub link to any of these:

| Link to | What you get |
|---|---|
| A `SKILL.md` file | That skill |
| A folder or a whole repository | Every `SKILL.md` in it, up to 50 |
| A plugin (`.claude-plugin/plugin.json`) | Its skills, its commands as skills, and a plugin that groups them |
| A plugin list (`.claude-plugin/marketplace.json`) | A choice of its plugins, one at a time |
| A `.mcpb` file under a release's Assets | The normal review on the **MCP servers** tab |

1. Choose **Check link**. You see the full text of every skill, the MCP servers a plugin wants and what they run, what is **not** added, and the exact commit it comes from. It warns you about hidden characters, and about links that name a commit or proposed change that someone outside the repository may have written. Nothing is saved yet.
2. Choose **Add**. MoreHelm saves that same commit, even if the repository changed in the meantime. The skills and the plugin are saved together or not at all. If a name is taken, you are asked before anything is replaced.
3. MCP servers a plugin wants are added after that, **turned off**. Open **MCP servers**, choose **Edit** and turn on **Available** to use one. A server you already have under the same name is left as it is.
4. Later, choose **Check for update** next to the skill or plugin. It says **Up to date**, or shows the new version for you to check. A plugin that came without any skills has no update button; paste its link again.

Only text is taken over. Hooks, scripts, agents and other files are listed under **Not added**, so a skill that depends on its own scripts will not fully work. Private repositories do not work, because MoreHelm sends GitHub no sign-in. GitHub limits how many links one server can check in an hour.

> Agents follow a skill's text for everyone in the workspace. Read it before you add it, as you would read a program before you run it.

### Making a Skill with AI
Choose **Make one with AI** on the **Skills** tab. A new chat opens with a message ready to send, and the agent asks what the skill should do. When it answers with a finished skill, the chat shows a card. Owners and admins choose **Review and add** to get the same check as for a link. Other members see that an owner or admin can add it.

### Grouping Tools into Plugin Bundles
1. In **Settings → Apps & tools → Plugins**, choose **New plugin** and bundle related org skills and MCP servers (for example: *Engineering Starter Pack*, *Data & Analytics Pack*, or *Security Incident Pack*).
2. Assign bundles across the workspace so new hires get an identical, approved AI toolkit on Day 1 instead of hand-editing JSON files on every laptop.

---

## 3. Member Self-Sync & Per-Chat Overrides

- **One-Click Member Sync:** Members open **Settings → Apps & tools → MCP servers → On your computers** to choose which approved org MCPs, skills (`~/.config/opencode/skills/<slug>/SKILL.md`), and plugin bundles to sync to each Open Terminal workstation (unchecked or admin-disabled servers are cleanly removed with their secrets; local devices attach MCP servers per conversation without syncing).
- **Per-Chat MCP Toggle:** In any conversation, or before the first message of a new one, click **Tools** in the message box to toggle individual MCP servers on or off for that specific conversation without changing workspace defaults.
- **Check:** In **Settings → Apps & tools → MCP servers**, **Check** connects once from the computer chosen there and lists the tools the server offers, or says why it failed. A command server asks first, because the check runs its command. It switches nothing on and saves nothing. It uses your saved key. Limits: servers added from a `.mcpb` file have no Check button yet, a command check on a connected computer needs a macOS or Linux computer, a web server check there needs `curl`, and servers that only speak the older SSE transport report an error. A first `npx` run may take longer than the 60-second limit; run the check again.
- **Governance Enforcement:** Any tool or MCP pattern blocked by **Settings → Workspace → Governance** takes precedence over individual chat toggles.

---

**Previous:** [← 02 — Chat, Folder Picker, Research & Artifacts](02-chat-and-productivity.md) · **Next:** [04 — Enterprise Security: People, Governance, SSO, SCIM 2.0 & 2FA →](04-enterprise-security-sso-scim-2fa.md)
