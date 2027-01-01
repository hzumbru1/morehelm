# 02 — Chat-First Workspace, Agent Browser, Rich Office Suite & 3D Studio

> **Jump to:** [Appearance, sidebar & resizable panes](#1-appearance-collapsible-sidebar--resizable-panes) · [Chat-First workspace, queue/steer & memory](#2-chat-first-workspace-in-composer-controls--folder-picker) · [Private chats & Right Workspace Panel](#3-private-chats-markdown-export--right-workspace-panel) · [Built-In Agent Browser](#4-built-in-controllable-agent-browser--human-takeover) · [Research Mode](#5-research-mode) · [Chat Artifacts, Rich Office Suite & 3D Studio](#6-chat-artifacts-live-team--ai-co-editing-rich-office-suite--3d-studio) · [Desktop App & Computer Use](#7-desktop-app-computer-use--internal-code-signing)

---

## 1. Appearance, Collapsible Sidebar & Resizable Panes

MoreHelm's workspace combines a calm, Chat-First layout with three customizable surface modes, a dynamic HCT single-accent engine, a single collapsible sidebar, and draggable persistent split panes.

### Appearance Popover & Settings → Account → Preferences
1. Click the **Appearance** palette icon in the bottom footer of the left sidebar (or open **Settings → Account → Preferences**).
2. Choose one of three first-class **Surface** modes:
   - **Dark** — default neutral **Dark Gray 100** (`#161616` background, `#212124` panels)
   - **OLED** — **OLED True Black** (`#000000` background, `#0d0d10` panels)
   - **Light** — crisp daylight white (`#ffffff` background, `#f4f4f4` panels)
3. Pick an **Accent** color from the **6 dynamic HCT accent presets** (**Violet**, **Blue**, **Teal**, **Sage**, **Amber**, **Rose**) or enter any **Custom hex** color using the color swatch or `#rrggbb` input. The HCT engine automatically tunes tonal luminance so buttons, focus rings, and selections remain WCAG AA (`>= 4.5:1`) legible in every surface mode.
4. Changes persist in `localStorage` with zero-flash paint and synchronize live across open desktop **Quick Entry** windows and integrated **Terminal** (`xterm`) color palettes.

![Appearance popover in the sidebar footer in OLED True Black mode with 6 dynamic HCT accent presets and custom hex picker](images/16-appearance-oled.png)

> **Keyboard shortcut:** Press `Cmd+K` / `Ctrl+K` to open the **Command Palette** and type `dark`, `oled`, or `light` to switch surface modes directly from the keyboard.

### Single Collapsible Left Sidebar & Project `⋯` Menu
All navigation lives in one clean, collapsible sidebar (`256px` default, slide-over drawer on mobile `<= 760px`):
- **Top utility strip:** MoreHelm mark (back to chat), **Search** (`⌘K`), **Notifications bell**, and **Collapse sidebar** button — each with an instant hover/focus tooltip.
- **Primary nav:** Promoted accent **`+ New chat`**, compact **`Private`** (eye-off icon for ephemeral chats), **`Devices`** (live `ready / total` count & status dots), **`Artifacts`**, **`Automations`**, and a collapsible **`More`** group (**Research**, **Mission Control**, **Linked apps**, **Usage & quotas**).
- **Projects & Chats:** Click a project to expand or collapse its chats (collapsed projects show a rolled-up status dot when a run is active or waiting). Hovering a project row exposes a **`⋯` action menu** with **Open project**, **New chat in project**, **Rename…**, and a red danger **Delete project…** (with confirmation explaining that chats stay in your Chats list while project files are removed). **Chats** lists ungrouped conversations with 12px provider/brand icons, `Draft` badges, inline double-click/`F2` rename, hover metadata tooltips, and a `⋯` menu (Star, Rename, Share, Export `.md`, Archive/Restore, Delete). **NEEDS YOU** surfaces runs waiting on approval or human browser takeover.
- **Footer:** **Settings** (with a warning status dot when setup needs attention; **Account** lives as a tab inside Settings), **Appearance** popover, **Help & legal (?)** menu (**Setup & help**, **License & terms**, **Keyboard shortcuts**), **Account** profile row, and **Log out**.

### Draggable Persistent Resize Handles
Customize pane widths across the app by dragging the vertical resize dividers (`cursor: col-resize`):
- **Workspace sidebar** (`220–420px`, default `256px`)
- **Right Workspace Panel** (`320–760px`, default `476px`)
- **3D Design Studio Chat side-rail** (`clamp(360px, 31vw, 480px)` default, resizable `320–680px`, plus a 1-click **`Hide chat` / `Show chat`** toggle)
- **Files tab file list** (`180–520px`, default `260px`)
- **Artifacts Library list** (`220–560px`, default `352px`)

Every resize handle saves your preferred width to `localStorage`, clamps safely to viewport bounds, resets on double-click, and supports keyboard resizing (`Tab`, `ArrowLeft`/`ArrowRight`, `Shift+Arrow`, `Home`/`End`, `Enter`/`0`).

---

## 2. Chat-First Workspace, In-Composer Controls & Folder Picker

Opening MoreHelm or clicking **`+ New chat`** lands directly on a calm, centered prompt canvas with three starter prompt cards. Pick your **Computer**, **Model**, and **Mode** right in the composer bottom bar, type your prompt, and press **Enter** — MoreHelm creates the conversation and starts streaming in one step.

![MoreHelm Chat-First New Chat canvas with unified sidebar, starter prompt cards, and in-composer Computer, Model, and Mode controls](images/04-chat-workspace.png)

### Bottom Control Bar Inside the Composer
- **`+` Menu:** Attach files, **Capture screenshot**, insert a **Saved assistant**, set **Voice mode** or **Response style**, assign a **Project**, or start a **Private chat**.
- **Tools button (with live pill count):** Toggle **Web search** (workspace-configured), **Computer use**, **My Chrome**, **MCP servers**, connected **Apps**, and **Skills & plugins**. MCP servers and apps stay per-chat; skill toggles apply across your chats.
- **Computer (`Workstation Mac / acme-api ▾`):** Choose the paired computer and folder. Switching computers starts a new chat on the chosen machine.
- **Model (`Model · Medium ▾`):** Filter by provider with brand-icon filter pills, star **Favorites**, search across cloud providers, local servers (**Unsloth Studio**, Ollama, LM Studio, vLLM), and personal subscriptions (**Claude**, **Codex**, **Gemini**), and pick **Reasoning Effort**.
- **Mode (`Ask first ▾`):** Choose what the agent may do without asking (hovering previews each option cleanly):
  - **Ask first:** asks whenever the agent requests permission (default for new chats).
  - **Accept edits:** edits files inside the chat folder without asking, and asks before running commands or touching `.git`, `.opencode`, or `opencode.json`.
  - **Plan:** reads and plans only; changes nothing.
  - **Auto:** edits files and runs commands without asking (confirms first on unsandboxed computers).
- **Queue & Steer (while a run is active):** Send follow-up messages into the attached **Queued prompts tray** right above the composer — reorder (`↑`/`↓`), **Edit** back into the composer, **Cancel**, or click **Steer / Send now** to redirect the agent cleanly.
- **Offline & Browser Dictation:** Click the microphone icon for **100% offline native dictation** in MoreHelm Desktop (local speech engine on macOS/Windows/Linux, zero audio leaves your machine) or local Whisper (`LOCAL_TRANSCRIBE_URL/CMD`) / Web Speech in the browser.
- **Narrow & Mobile Composer:** In narrow panes (such as 3D Studio's chat rail) and phones, container queries switch the composer into a compact, zero-overlap control chip automatically.

### Visual Folder Picker, Attachments, Worktrees & Auto-Save Memory
- **Visual Folder Picker:** Click **Computer → Change…** (or **Browse…** in **More ▾ → Overview**) to browse remote directories visually instead of typing paths by hand.

![Visual remote folder picker modal for selecting a project working directory](images/05-folder-picker.png)

- **Paste & Drag-and-Drop Attachments:** Paste screenshots directly (`Cmd+V` / `Ctrl+V`) or drag-and-drop any file onto the composer, from a computer or a phone (up to 20 MB each). Pictures, text, PDF, Office files and the text inside a ZIP go straight to the agent. ZIPs and every other type (`.stl`, `.exe`, audio…) are also saved in a `.morehelm-files` folder inside the chat's folder, which git ignores, so the agent can open them.
- **Slash Prompts & Skill Mentions:** Type `/` for saved prompts or `@` for enabled org skills directly in the prompt box.
- **Activity Lines, Quote-to-Side-Chat & Turn Controls:** Replies summarize work in compact auto-expanding work logs with elapsed time; highlight any text in a reply to **Quote** or **Ask in side chat**; use **Edit**, **Regenerate**, **Fork chat**, or slim 1-line **Checkpoint · Rewind** strips to branch cleanly.
- **Intelligent Auto-Save Memory:** Clean lasting facts and preferences save automatically by default (with a quiet inline **`Saved to memory · Undo`** chip on the message) while strictly filtering out secrets, credentials, and prompt injections. Private chats and scheduled tasks never auto-save. Prefer manual review before saving? Toggle **Require approval** or edit/delete memories anytime under **Settings → Account → Browser & memory**.
- **Git Worktree per Chat:** When a chat's folder is a git repo, toggle **Own worktree** so each chat runs on its own isolated branch (`<repo>/.worktrees/morehelm-<id>`) without clobbering uncommitted changes in the main folder. **Remove worktree** safely refuses if there are uncommitted changes or detached commits.
- **Saved Project Commands:** Editors on a project page can save commands (e.g. "Run tests", "Start dev server") that launch with one click via **Run** in the top bar (always shown in full first when written by a teammate).

---

## 3. Private Chats, Markdown Export & Right Workspace Panel

### Private (Temporary) Chats
Need to ask a quick or sensitive question without saving the transcript to the database or sidebar history?
1. Click **`Private`** beside **`+ New chat`** in the left sidebar (or **`+` → Temporary chat**).
2. A status banner confirms the session is **ephemeral** — the transcript lives only in hub memory, and clicking **Close & discard** wipes it. No conversation, message, checkpoint, artifact, notification, or memory rows are saved. Token usage metadata (org, user, device, model, token counts — never prompt or reply text) is still recorded so workspace quotas remain enforceable.

![Private temporary chat mode with in-memory banner and Close and discard control](images/06-temporary-chat.png)

### Slim Top Bar (`⋯`) & Single-Header Right Workspace Panel
Active conversations use a single 44px header with a `Computer / Conversation Title` breadcrumb, inline **Context circle**, **`⋯` menu** (**Inspect context**, **Working folder**, **Project**, **Export (.md)**), and the **Workspace Panel** toggle. The right panel uses a single header (zero duplicate `Close` sub-headers) with primary tabs:
- **`Changes`** (with modified file count): git status, side-by-side diffs with high-contrast `+N -M` pills, `+ New branch`, tonal sparkle **`Write message`**, stage/commit/push, and PR prep.
- **`Terminal`** (with live dot): interactive `xterm.js` shell right beside your chat.
- **`Files`**: workspace file tree, live preview, and direct file save.
- **`Browser`** (promoted primary tab with live dot): Built-In Controllable Agent Browser (see below).
- **`More ▾`**: **`Overview`** (context meter, **Inspect context**, working folder, project), **`Side chat`** (parallel scratchpad chat with quote handoff), **`Desktop`** (Computer Use live stream / Screenshots), and **`Artifacts`** (live preview, Rich Office editors, Team+AI co-editing & Share).

---

## 4. Built-In Controllable Agent Browser & Human Takeover

MoreHelm includes a **Built-In Controllable Agent Browser** right inside the **`Browser`** tab of the Right Workspace Panel — powered by your existing Chrome, Chromium, Brave, or Edge via Chrome DevTools Protocol (CDP), with **zero Chrome extension sideloading** and **zero Playwright binary downloads**.

![Built-in Controllable Agent Browser pane in the Right Workspace Panel with URL toolbar, live interactive viewport, and Remote iframe switcher](images/19-agent-browser.png)

### How It Works
- **9 Built-In `morehelm-browser` MCP Tools:** When you ask the agent to open, inspect, click, scroll, type, read console logs, screenshot, or hand over a web page, MoreHelm automatically attaches run-scoped MCP tools (`browser_open_url`, `browser_read_page`, `browser_click`, `browser_type`, `browser_scroll`, `browser_select`, `browser_console_logs`, `browser_request_takeover`, `browser_screenshot`) with Plan-mode write blocking and strict SSRF URL guards.
- **Live Interactive Stream & Animated Cursor:** Watch the agent navigate in real time over SSE JPEG frames with a reduced-motion-safe cursor indicator, Back/Forward/Reload/URL bar, and an ephemeral Console drawer.
- **`Take over` ↔ `Hand back to agent` Loop:**
  - Click **`Take over`** at any time to take direct mouse, scroll, touch, and keyboard control (including a touch keyboard bar on iPhone/Safari) — then click **`Hand back to agent`** when done.
  - Whenever the browser encounters a **CAPTCHA**, login screen, or **2FA challenge**, MoreHelm never tries to bypass it — the agent pauses automatically, surfaces a **`Needs you`** amber takeover banner, and resumes only after you solve it and hand control back.
- **Strictly Ephemeral & Private:** Browser frames, screenshots, DOM snapshots, console logs, and typed text are **never** written to the database, conversation timeline (`parts_json`), or audit logs, are redacted from conversation sharees, and run in an isolated ephemeral profile directory deleted immediately on close. Password fields are redacted on read and blocked from agent typing.
- **Remote Iframe Fallback:** Switch the segmented toggle at the top of the pane from **`Agent browser`** to **`Remote iframe`** anytime if you prefer embedding a remote dev preview URL directly.

---

## 5. Research Mode

Use **Research Mode** when you need an agent to gather multiple sources, cross-check findings, and synthesize a structured report with citations.

1. Open **More → Research** in the left sidebar (or press `Cmd/Ctrl+K` → **Open Research**).
2. Enter your research question, choose a depth/scope and target device/model, and start the run.
3. Track live progress, inspect cited sources, and save or export the finished report.

![Research Mode multi-source synthesis workspace](images/07-research-mode.png)

---

## 6. Chat Artifacts, Live Team + AI Co-Editing, Rich Office Suite & 3D Studio

MoreHelm turns AI-generated documents, spreadsheets, slide decks, interactive HTML/SVG apps, and 3D CAD models into full live collaborative workspaces — right inside **Chat's right-panel `Artifacts` pane** AND in the dedicated **Artifact Library** (sidebar → **Artifacts**).

### Seamless Chat Right-Panel Collaboration & Auto-Promotion
Open **More ▾ → Artifacts** beside any chat to preview artifacts live with zero clutter. Clicking **`Share`**, **`Comments`**, **`Work with AI live`**, **`Allow workspace co-editing`**, or a native Office export automatically promotes an inline chat artifact into a stored, versioned artifact so you never lose work.

![Chat right-panel Artifacts workspace with live Team and AI co-editing controls, Share button, formatting ribbon, and inline Comments panel](images/20-chat-artifacts-collab.png)

### Live Team + AI Co-Editing & `@ai` Comments Across Every Artifact Kind
- **Real-Time Multi-User + AI Rooms:** Enable **Allow workspace co-editing** to edit documents, spreadsheets, slides, HTML/SVG apps, charts, and 3D models live alongside teammates AND glowing **`AI` virtual peers** showing live activity pills (e.g. `AI · Editing B2:D6`, `AI · Rewriting section 2`).
- **Conflict-Free Merges & 1-Click Undo:** AI edits merge through LWW cell merging (for sheets) and 3-way line merging (for docs/slides/HTML/SVG/3D) while automatically snapshotting a pre-AI checkpoint for **1-click Undo** — so teammates editing other cells or paragraphs at the same instant never lose changes.
- **Anchored Comments & `@ai`:** Click any document paragraph, drag-select text, select a sheet range, pick a slide, or click-to-pin `(x%, y%)` coordinates on an interactive HTML/SVG app or 3D model surface to leave a comment or trigger **`@ai`** in **`Live co-edit`** or **`Review first`** mode.
- **Org Share Links:** Click **`Share`** to copy a workspace-authenticated share link, rotate the token, or stop sharing at any time.

### Rich Office Editor Suite (100% Offline, AI-Readable & Native Office Exports)
- **Rich Documents (`.docx` & `.pdf`):** Edit directly on the page with a Google-Docs-style formatting ribbon — Undo/Redo, Block styles (`Title`, `H1`–`H3`, `Quote`, `Code`), offline font stacks (`Sans`, `Serif`, `Editorial`, `Mono`), font size, **B / I / U / S**, inline code, validated links, text & highlight colors, alignment, lists/checklists/tables, and **`Page` / `Full width`** toggle — while staying 100% Markdown-compatible for AI co-editing and exporting cleanly to styled **Word (`.docx`)** and **PDF**.

![Artifact Library displaying the Rich Document Editor with formatting ribbon, Live Team and AI co-editing, Share, and Word/PDF export](images/08-artifact-library.png)

- **Rich Spreadsheets (`.xlsx` & `.csv`):** Edit with a formatting ribbon — Undo/Redo, fonts, **B / I / U / S**, text & fill colors, alignment, wrap text, freeze header row, non-destructive number formats (`$` Currency, `%` Percent, decimals, `1,234` Number, Date), drag-to-resize columns, sort A–Z/Z–A, multi-cell TSV copy/paste, **Range → Chart** (offline SVG Bar, Line, or Pie charts), multi-sheet tabs, real Excel formulas (`=SUM(...)`, `=AVERAGE(...)`, `=IF(...)`, with DDE/formula-injection neutralization), and styled native **Excel (`.xlsx`)** export.

![Artifact Library displaying the Rich Spreadsheet Editor with formatting ribbon, formulas, multi-sheet tabs, and native Excel export](images/21-rich-sheet-editor.png)

- **Rich Slide Decks (`.pptx` & `.pdf`):** Visual slide studio featuring a collapsible slide filmstrip (`+ Slide`, duplicate, reorder, delete), formatting & layout ribbon (**Deck themes**, layouts: `Title`, `Title & Content`, `Two Columns`, `Big Stat / Callout`, `Blank`, fonts, sizing, colors, alignment), direct editable 16:9 slide canvas, collapsible **Speaker Notes**, keyboard-driven full-screen **`Present`** mode (`←`/`→`/`Space`/`Esc`), and styled native **PowerPoint (`.pptx`)** export.

![Artifact Library displaying the Rich Slides Editor with slide filmstrip, theme and layout ribbon, editable canvas, and PowerPoint export](images/22-rich-slides-editor.png)

- **Interactive HTML/SVG Apps:** Sandboxed iframe preview (`sandbox="allow-scripts"`, isolated `null` origin) with **`Preview | Code | Diff`** mode switcher, version history diffing, responsive **`Desktop | Tablet | Phone`** viewport switcher, 1-click sandboxed **`Pop out`**, runtime error strip with **`Fix error with agent`**, and **`Install as app`**.

### 3D Design Studio
Inspect and iterate on parametric 3D models (`STL`/`OBJ`/OpenSCAD/CAD artifacts) in an interactive Three.js studio:
- **Viewport & Inspection:** Shading modes, cutaway plane with **`Flip`** toggle, toggleable 3D **`Bounds`** wireframe with live `W × D × H mm` HUD dimensions, explode slider, and 3D surface pin comments (**`Ask agent about pin`**).
- **Parameters & Resizable Chat Rail:** Adjust model parameters and click **`Rebuild`** or **`Ask agent to refine`**. Drag the vertical resize splitter between the 3D canvas and Chat rail (`clamp(360px, 31vw, 480px)` default, persisted) or click **`Hide chat` / `Show chat`** to expand the 3D viewport to 100% width.

![3D Design Studio with interactive viewport, cutaway and bounds controls, parameter panel, and resizable Chat side-rail](images/23-model3d-studio.png)

---

## 7. Desktop App, Computer Use & Internal Code Signing

The optional **MoreHelm Desktop** app (Tauri, in `apps/desktop/`) adds native OS workflows on top of the web UI:
- **One-Click Computer Setup:** Click **Set up this computer** on macOS or Windows (with single upfront `-AcceptAll` UAC elevation on Windows) to install Open Terminal, OpenCode, and firewall rules automatically.
- **100% Offline Native Dictation:** Built-in native local dictation (`speech.rs`) works offline across macOS, Windows, and Linux with zero cloud audio upload.
- **Quit-Hold Protection & Pop-Out Windows:** Desktop warns before quitting while runs are active, supports non-throttled pop-out chat windows, and discovers Windows WSL2 environments automatically.
- **Global Screenshot-to-Chat (`Cmd/Ctrl+Shift+S`):** Capture a region or window anywhere on your desktop and attach it directly into your active MoreHelm chat.
- **Computer Use & Live Desktop Stream:** Switch on **Computer use** under **Tools** to attach approval-gated desktop tools and watch live in **More ▾ → Desktop**. If a machine lacks live screen-capture permissions or takes longer than 10 seconds to send a first frame, MoreHelm surfaces clear platform guidance (macOS Screen Recording permission or Windows interactive session) with 1-click **`Retry live stream`** and **`Switch to Screenshots`** fallback instead of hanging.
- **Free Internal Code Signing & Self-Hosted Auto-Updates:** Companies can sign macOS, Windows, and Linux builds with their **internal PKI CA** (zero commercial cert fees) and serve Ed25519-signed updates directly from MoreHelm via `MOREHELM_UPDATES_DIR`. Follow [`docs/AGENT-INTERNAL-SIGNING.md`](../AGENT-INTERNAL-SIGNING.md).

---

**Previous:** [← 01 — Setup & Deployment](01-setup-and-deployment.md) · **Next:** [03 — Subscriptions, Apps, Org MCPs, Skills & Plugin Bundles →](03-mcps-skills-and-plugins.md)
