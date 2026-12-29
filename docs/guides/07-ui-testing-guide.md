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
| 1.3 | Click your **Account** profile row (bottom-left of sidebar → **Settings → Account → Security & sessions**) and verify session/security options. | Active sessions list loads; TOTP 2FA setup option is visible (enable it if testing Full use device sharing). | [ ] | [ ] | |
| 1.4 | Open **Help & legal (?) → Setup & help → AI security advisor** (owner/admin). | Live checks render as `OK`/`WARN` with no secrets displayed. Plain HTTP warning is absent on HTTPS. | [ ] | [ ] | |

---

## Section 2 — Appearance, Collapsible Sidebar, Composer, Queue & Projects

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 2.1 | Hover over utility icons in the sidebar header & footer (Search, Notifications, Collapse, Appearance, Help & legal, Log out), then click **Appearance** (palette icon) and test collapsing/re-opening the sidebar. | Hover tooltips appear cleanly; opening **Appearance** suppresses its tooltip so overlays never collide; collapsing the sidebar expands the chat canvas and shows the top-left reopen button. | [ ] | [ ] | |
| 2.2 | Switch between **Dark**, **OLED** (True Black), and **Light** surface modes, click several of the 6 HCT accent presets, and test a custom hex color in both the sidebar **Appearance** popover and **Settings → Account → Preferences**. | Surfaces, active indicators, contrast, and text stay crisp and legible; preference persists after page reload. | [ ] | [ ] | |
| 2.3 | Press **`Cmd+K`** (macOS) or **`Ctrl+K`** (Windows/Linux), type `oled` / `dark` / `light`, and select a surface-mode command. | Command Palette opens cleanly, filters actions, switches surface mode immediately, and `Esc` closes it. | [ ] | [ ] | |
| 2.4 | Drag the vertical resize dividers on the **left sidebar**, the collapsible **Right Workspace Panel**, **3D Studio Chat rail**, and **Artifacts Library**; double-click to reset; test `Tab` + `ArrowLeft`/`ArrowRight` + `Enter`. | Panes resize smoothly without clipping/overflow, reset cleanly on double-click or `Enter`/`0`, and remember widths across page reloads. | [ ] | [ ] | |
| 2.5 | Click **`+ New chat`**, choose your **Computer**, **Model** (test provider filter pills & Favorites), and **Mode** (`Ask first` / `Accept edits` / `Plan` / `Auto`) in the composer bottom bar, type a prompt, and press **Enter**. | Conversation auto-creates and streams smoothly in one step. Sending a follow-up mid-run adds it cleanly to the **Queued prompts tray** (`Steer`, `↑`/`↓`, `Edit`, `Cancel`). | [ ] | [ ] | |
| 2.6 | Hover a project row in the sidebar **PROJECTS** list, click **`⋯`**, and test **Rename…** and **Delete project…** (cancel or confirm on a test project). | `⋯` menu opens cleanly without jitter; **Delete project…** shows a clear confirmation dialog and removes the project while preserving its chats. | [ ] | [ ] | |
| 2.7 | Click **`+`** in the composer bottom bar, type **`@`** / **`/`**, open **Context inspector** (`⋯` menu), and verify auto-save memory (`Saved to memory · Undo` chip). | Menus open cleanly without overlapping; Context inspector shows zero raw secrets; **Undo** removes an auto-saved memory immediately. | [ ] | [ ] | |

---

## Section 3 — Built-In Agent Browser, Rich Office Suite & 3D Studio

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 3.1 | In an active chat, open the Right Workspace Panel → **`Browser`** tab, navigate to `https://example.com`, test **`Take over`** → **`Hand back to agent`**, and toggle **`Remote iframe`**. | Live streamed viewport updates cleanly; **`Take over`** accepts mouse/keyboard input; **`Remote iframe`** switches smoothly; zero frames persist in chat history. | [ ] | [ ] | |
| 3.2 | Open a chat artifact in the right-panel **`More ▾ → Artifacts`** pane and click **`Share`**, **`Comments`**, or **`Work with AI live`**. | Single clean header (no duplicate `Close` bar or empty Changed files clutter); unstored artifacts promote seamlessly and open live collab/comments. | [ ] | [ ] | |
| 3.3 | In **Artifacts**, open a **Document**, edit inline using the formatting ribbon (Block style, font, **B/I/U**, color, alignment, table), test **`Comment / @ai`**, and export **Word (`.docx`)**. | Formatting applies smoothly with zero layout break on desktop & mobile; exported `.docx` opens cleanly in Word/LibreOffice with styling intact. | [ ] | [ ] | |
| 3.4 | In **Artifacts**, open a **Spreadsheet**, test formatting ribbon (`$`/`%`, bold, colors, column resize), formulas (`=SUM(...)`), multi-sheet tabs, **Range → Chart**, and export **Excel (`.xlsx`)**. | Formulas calculate cleanly; chart renders offline; exported `.xlsx` opens with formulas, headers, and formatting intact. | [ ] | [ ] | |
| 3.5 | In **Artifacts**, open a **Slide Deck**, edit a slide inline, switch layout/theme, add Speaker Notes, test **`Present`** mode (`←`/`→`/`Esc`), and export **PowerPoint (`.pptx`)**. | Slide filmstrip and 16:9 canvas edit smoothly; full-screen Present mode navigates cleanly; exported `.pptx` opens with theme & notes intact. | [ ] | [ ] | |
| 3.6 | Open a **3D model** in **3D Design Studio**, test **Cutaway / Flip**, **Bounds**, drag the Chat rail resize handle, and click **`Hide chat` / `Show chat`**. | 3D canvas stays responsive; Chat rail composer chips never overlap; Markdown tables scroll horizontally; **`Hide chat`** expands canvas to 100%. | [ ] | [ ] | |

---

## Section 4 — Subscriptions, One-Click Remote MCP Apps & Local Models

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 4.1 | Open **Settings → Providers & models** and inspect **Your subscriptions** (Claude, Codex, Gemini) and **Add models → A model server on a computer** (Ollama / Unsloth Studio). | Subscription cards show accurate owner-only status and newline-separated PowerShell-safe setup commands; local server scan discovers reachable servers (or fails fast cleanly if a device is offline). | [ ] | [ ] | |
| 4.2 | Open **Settings → Apps & tools → Apps** and inspect **One-click connect (no Client ID needed)** (Notion, Linear, Atlassian, Figma, Sentry, Stripe, Custom Remote MCP URL) and **Add an app** (Slack / GitHub pre-filled links). | One-click cards and expandable custom HTTPS MCP URL form render cleanly; Slack and GitHub show **`Open setup (pre-filled) ↗`** links next to Step 2's callback URL. | [ ] | [ ] | |
| 4.3 | Test **`.mcpb` / `mcpServers` JSON Import Preview** in **Settings → Apps & tools → MCP servers** and **Per-chat Tool Search** in a chat. | Pasting valid JSON shows a dry-run review with computer allow-list options; Tool Search returns matches without exposing secrets. | [ ] | [ ] | |

---

## Section 5 — Device Sharing (*Look* vs *Full use*) & Desktop Live Stream

> Device sharing requires **two accounts**: Account A (device owner) and Account B (teammate).

| # | What to do | What should happen | Pass | Fail | Notes |
| --- | --- | --- | :---: | :---: | --- |
| 5.1 | As Account A, share a device with Account B using **Look**, then upgrade to **Full use** (confirming password + 2FA if enabled), then **Revoke** mid-run. | **Look** restricts terminal/edit/credential powers; **Full use** displays the explicit capability disclosure and works for Account B (without ever exposing Account A's personal Claude/Codex/Gemini subscriptions); **Revoke** terminates access promptly. | [ ] | [ ] | |
| 5.2 | Enable **Computer use** and open **More ▾ → Desktop** on a paired computer (including testing a machine without live capture permission if available). | Live stream connects cleanly — or, if screen capture is unavailable/times out after 10s, surfaces plain-English macOS/Windows guidance with **`Retry live stream`** and **`Switch to Screenshots`** fallback instead of hanging forever. | [ ] | [ ] | |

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

- **Total passed:** ____ / 26
- **Total failed:** ____ / 26
- **Top follow-ups / bugs to file:**
  1. _(fill in)_
  2. _(fill in)_
  3. _(fill in)_

---

**Previous:** [← 06 — LLM-Friendly Testing & Verification Playbook](06-llm-testing-playbook.md) · **Index:** [Back to All Guides](README.md)
