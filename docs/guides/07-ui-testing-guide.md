# 07 — Plain-English UI Testing Guide (Checklist)

Use this printable, scannable checklist to test MoreHelm in your browser today. Check **Pass** or **Fail** for each row and jot down anything surprising in **Notes**.

> **Safety reminder:** Don't paste real API keys, passwords, or private tokens into bug notes or screenshots.
> **Automated counterpart:** For repeatable layout & WCAG AA (`4.5:1` / `3.0:1`) verification across all views (`dark` / `oled` / `light`, alternate HCT accents, desktop/tablet/mobile), run `npm run test:ui:layout` and `node --test tests/*.test.ts` from the repository root (see [06 — LLM Testing Playbook](06-llm-testing-playbook.md)).

**Tester:** ______________________ · **Date:** ______________________ · **Hub URL:** ______________________ · **Version:** ______________________

---

## Section 1 — First Login, Security & Cloudflare Tunnel HTTPS

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 1.1 | Open your MoreHelm URL (via Cloudflare Tunnel or reverse proxy). | URL starts with **`https://`**, browser shows a valid padlock/secure connection, and no mixed-content errors appear. | [ ] | [ ] | |
| 1.2 | Sign in on the first run (accept Legal Gate if prompted). | Terms/Disclaimer gate accepts cleanly and lands you in the main workspace without a redirect loop. | [ ] | [ ] | |
| 1.3 | Click your **Account** profile row (bottom-left of sidebar) and verify session/security options. | Active sessions list loads; TOTP 2FA setup option is visible (enable it if testing Full use device sharing). | [ ] | [ ] | |
| 1.4 | Open **Help & legal (?) → Setup & help → AI security advisor** (owner/admin). | Live checks render as `OK`/`WARN` with no secrets displayed. Plain HTTP warning is absent on HTTPS. | [ ] | [ ] | |

---

## Section 2 — Appearance, Collapsible Sidebar, In-Composer Controls & Workspace Panel

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 2.1 | Hover over utility icons in the sidebar header & footer (Search, Notifications, Collapse, Appearance, Help & legal, Log out), then click **Appearance** (palette icon) and test collapsing/re-opening the sidebar. | Hover tooltips appear cleanly; opening **Appearance** suppresses its tooltip so overlays never collide; collapsing the sidebar expands the chat canvas and shows the top-left reopen button. | [ ] | [ ] | |
| 2.2 | Switch between **Dark**, **OLED** (True Black), and **Light** surface modes, click several of the 6 HCT accent presets, and test a custom hex color in both the sidebar **Appearance** popover and **Account → Appearance**. | Surfaces, active indicators, contrast, and text stay crisp and legible; preference persists after page reload. | [ ] | [ ] | |
| 2.3 | Press **`Cmd+K`** (macOS) or **`Ctrl+K`** (Windows/Linux), type `oled` / `dark` / `light`, and select a surface-mode command. | Command Palette opens cleanly, filters actions, switches surface mode immediately, and `Esc` closes it. | [ ] | [ ] | |
| 2.4 | Drag the vertical resize dividers on the **left sidebar**, the collapsible **Right Workspace Panel** (top-right toggle: **Overview**, **Terminal**, **Files**, **Diff**, **Browser**, **Desktop**, **Artifacts**), and **Artifacts Library**; double-click to reset; test `Tab` + `ArrowLeft`/`ArrowRight` + `Enter`. | Panes resize smoothly without clipping/overflow, reset cleanly on double-click or `Enter`/`0`, and remember widths across page reloads. | [ ] | [ ] | |
| 2.5 | Click **+ New conversation**, choose your **Computer**, **Model**, and **Mode** (`Ask first` / `Accept edits` / `Plan` / `Auto`) in the composer bottom bar, type a prompt, and press **Enter**. | Conversation auto-creates and streams smoothly in one step without needing a separate sidebar form. | [ ] | [ ] | |
| 2.6 | Click **`+`** in the composer bottom bar and type **`@`** or **`/`** in the prompt box. | `+` menu offers Attach file, Capture screenshot, Saved assistant, and Temporary chat; **Tools** shows the tool switches; `@` opens skill mentions and `/` opens saved prompts. | [ ] | [ ] | |
| 2.7 | Open **Context inspector** via the top-right **`⋯`** menu (or Right Workspace Panel → **Overview → Inspect context**). | Panel shows what context is included in the prompt (no raw secrets). | [ ] | [ ] | |
| 2.8 | Type a short **Steering note**, save it, and send another message. | Confirmation says the steering note is saved and pinned near the end of every new prompt; the reply respects it. | [ ] | [ ] | |

---

## Section 3 — Local Models (Ollama / Unsloth Studio) & Device Discovery

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 3.1 | Click **Devices** in the left sidebar and pair/connect a computer running **Ollama** or **Unsloth Studio** (if available). | Device appears online in the **Devices** view and is selectable in the chat composer's **Computer** picker. | [ ] | [ ] | |
| 3.2 | Go to **Settings → Providers & models**, click **Add models → A model server on a computer**, then **Scan for model servers** (or enter its address and click **Save**). | Discovers reachable local model servers (e.g., Unsloth Studio on `:8888`, Ollama on `:11434`) or cleanly reports none found. A server you add shows under its computer, where **Send to computer** (remote computers) or **Find models** (the hub's own computer) makes its models available. | [ ] | [ ] | |
| 3.3 | Select a discovered local model from the bottom bar of the chat composer and send a test chat prompt. | Response streams back from your local model server without crashing or hanging. | [ ] | [ ] | |

---

## Section 4 — Device Sharing (*Look* vs *Full use* + Revoke Mid-Run)

> Requires **two accounts**: Account A (device owner) and Account B (teammate).

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 4.1 | As Account A, share a device with Account B using **Look**. | Account B sees the device labeled **Look** and can inspect status without terminal/edit/credential powers. | [ ] | [ ] | |
| 4.2 | As Account A, upgrade/grant **Full use** (terminal, agent, edits, and access to credentials stored on that device). | UI displays the disclosure (*"Full use is the same as sitting at this machine signed in as you."*) listing exposed device capabilities (MCP servers, provider credentials, local providers) without exposing raw secret values, and requires your current password (plus 2FA code if enabled). | [ ] | [ ] | |
| 4.3 | As Account B, verify **Full use** works on the shared device. | Account B sees **Full use** and can run an allowed task/terminal command on the device. | [ ] | [ ] | |
| 4.4 | **Revoke mid-run:** While Account B is actively using the shared device, Account A revokes access. | Access terminates promptly and Account B can no longer run commands or send actions to that device. | [ ] | [ ] | |

---

## Section 5 — Activepieces, Tool Search, Web Search & MCP Import Preview

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 5.1 | Open the **Activepieces (Self-Hosted Connector Hub)** panel. | Panel loads cleanly with org toggle and setup hint (`docker compose --profile activepieces up -d`). Note: **Microsoft 365 OAuth still requires your own Entra ID app registration.** | [ ] | [ ] | |
| 5.2 | If Activepieces is running, save your MCP endpoint URL and probe it. | Read/write tool counts populate accurately; disconnecting wipes the connection cleanly. | [ ] | [ ] | |
| 5.3 | Open a chat and test **Per-chat Tool Search**. | Searching for a keyword (e.g. `outlook` or a known tool name) returns matching tools without exposing unrelated secrets. | [ ] | [ ] | |
| 5.4 | Check **Built-in Web Search** settings (owner/admin). | Provider/URL can be viewed and updated; saved API keys are never echoed back in plain text. | [ ] | [ ] | |
| 5.5 | Test **`.mcpb` / `mcpServers` JSON Import Preview**. | Pasting valid JSON shows a dry-run preview of what would be imported; invalid JSON shows a clear validation error without mutating saved MCPs. | [ ] | [ ] | |

---

## Section 6 — Deployment / Container Control-Plane Honesty Check

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 6.1 | As owner/admin, check **Settings → Instance** / system runtime status panel. | Shows exact version, Node.js version, database backend (`postgres` or `pglite`), and Docker availability. | [ ] | [ ] | |
| 6.2 | If running inside Docker without a mounted Docker socket: | UI clearly states the hub is running as a **control plane only** (no Docker socket mounted), and does **not** falsely claim container provisioning, image pulls/updates, hub-local OpenCode chat, or hub-local git will work on the hub itself. | [ ] | [ ] | |
| 6.3 | Confirm there is no misleading plain-HTTP banner when behind HTTPS. | No plain-HTTP warning appears when `PUBLIC_URL` uses `https://` behind a trusted proxy/tunnel. | [ ] | [ ] | |
| 6.4 | Open **Settings → Workspace → Governance** and inspect the conversation retention field. | Retention explains lossless cold archival / gzip compression (off by default; never deletes chats, artifacts, or memories; opening a compressed chat restores it). | [ ] | [ ] | |

---

## Summary Roll-Up

- **Total passed:** ____ / 28
- **Total failed:** ____ / 28
- **Top follow-ups / bugs to file:**
  1. _(fill in)_
  2. _(fill in)_
  3. _(fill in)_

---

**Previous:** [← 06 — LLM-Friendly Testing & Verification Playbook](06-llm-testing-playbook.md) · **Index:** [Back to All Guides](README.md)
