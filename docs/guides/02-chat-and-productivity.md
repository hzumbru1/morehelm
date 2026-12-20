# 02 — Chat, Appearance, Resizable Panes, Research & Interactive Artifacts

> **Jump to:** [Appearance, tooltips & resizable panes](#1-appearance-left-rail-tooltips--resizable-panes) · [Chat workspace & folder picker](#2-chat-workspace-folder-picker--attachments) · [Temporary chats, export & Diff/PR](#3-temporary-chats-markdown-export--diff--pr) · [Research Mode](#4-research-mode) · [Interactive App Artifacts](#5-interactive-app-artifacts--org-share-links) · [Desktop Computer Use](#6-desktop-app-computer-use--internal-code-signing)

---

## 1. Appearance, Left-Rail Tooltips & Resizable Panes

Overseeker's workspace uses a sharp `0px` operations layout with customizable surface modes, a dynamic HCT accent engine, immediate rail hover tooltips, and draggable persistent split panes.

### Appearance Popover & Account → Appearance
1. Click the **Appearance** palette icon near the bottom of the left navigation rail (or open **Account → Appearance**).
2. Choose one of three first-class **Surface** modes:
   - **Dark** — default neutral **Dark Gray 100** (`#161616` background, `#212124` panels)
   - **OLED** — **OLED True Black** (`#000000` background, `#0d0d10` panels)
   - **Light** — crisp daylight white (`#ffffff` background, `#f4f4f4` panels)
3. Pick an **Accent** color from the **6 dynamic HCT accent presets** (**Violet**, **Blue**, **Teal**, **Sage**, **Amber**, **Rose**) or enter any **Custom hex** color using the color swatch or `#rrggbb` input. The HCT engine automatically steps tonal luminance so buttons, focus rings, and selections remain WCAG AA (`>= 4.5:1`) legible in every surface mode.
4. Changes persist in `localStorage` with zero-flash paint and synchronize live across open desktop **Quick Entry** windows and integrated **Terminal** (`xterm`) color palettes.

![Appearance popover on the left rail in OLED True Black mode with 6 dynamic HCT accent presets and custom hex picker](images/16-appearance-oled.png)

> **Keyboard shortcut:** Press `Cmd+K` / `Ctrl+K` to open the **Command Palette** and type `dark`, `oled`, or `light` to run **Switch surface mode to Dark**, **Switch surface mode to OLED**, or **Switch surface mode to Light** directly from the keyboard.

### Left-Rail Hover Tooltips
Hovering or focusing any icon in the far-left navigation rail displays an immediate right-side tooltip (**Chat**, **Workspaces**, **Mission Control**, **Scheduled**, **Research**, **Artifacts**, **Search**, **Notifications**, **Account**, **Settings**, **Appearance**, **Log out**). For popover triggers like **Appearance**, the tooltip automatically suppresses while the popover is open so overlays never collide.

### Draggable Persistent Resize Handles
Customize pane widths across the app by dragging the vertical resize dividers (`cursor: col-resize`):
- **Workspace sidebar** (`220–480px`, default `268px`)
- **Chat side drawers** (**Files**, **Diff / PR**, and **Artifacts** — `260–680px`, default `384px`)
- **Files tab file list** (`180–520px`, default `260px`)
- **Artifacts Library list** (`220–560px`, default `352px`)

Every resize handle saves your preferred width to `localStorage`, clamps safely to viewport bounds, and supports full mouse & keyboard control:
- **Drag** to resize smoothly.
- **Double-click** the divider to snap back to its default width.
- **Keyboard focus (`Tab`):** press **`ArrowLeft` / `ArrowRight`** (`16px` steps; hold **`Shift`** for `48px` steps), **`Home` / `End`** (min / max width), or **`Enter` / `0`** (reset to default).

---

## 2. Chat Workspace, Folder Picker & Attachments

Click **New conversation** in the left sidebar (picking your target **Device** and **Model** first) to open the main workspace.

![Overseeker main chat workspace with sidebar devices, projects, model selector, and composer](images/04-chat-workspace.png)

### Key Composer Features
- **Visual Folder Picker:** Click the working-directory picker in the composer to browse remote directories on the selected workstation instead of memorizing paths.

![Visual remote folder picker modal for selecting a project working directory](images/05-folder-picker.png)

- **Paste & Drag-and-Drop Attachments:** Paste screenshots directly from your clipboard (`Cmd+V` / `Ctrl+V`) or drag-and-drop images, logs, and files straight into the composer.
- **Voice Dictation:** Click the microphone icon in the composer to dictate prompts hands-free (uses browser speech recognition when supported).
- **Edit & Regenerate Turns:** Hover over any previous prompt to **Edit & resend** (branching from that point) or **Regenerate** the assistant's reply with a different model.
- **Per-Chat MCP Overrides:** Toggle individual org-approved MCP servers on or off for the active conversation without changing your workspace defaults.
- **Projects:** Group related conversations in the **PROJECTS** section of the sidebar with shared instructions and context.

---

## 3. Temporary Chats, Markdown Export & Diff / PR

### Temporary Chats
Need to ask a quick or sensitive question without saving the transcript to the database or sidebar history?
1. Click **+ Temporary chat** in the left sidebar.
2. A purple banner confirms the session is **ephemeral** — the transcript lives only in the hub's memory, and closing the chat (or letting it sit idle) discards it. No conversation, message, checkpoint, artifact, notification, or memory rows are written, and the chat never appears in the sidebar, search, or Mission Control.

One honest exception, so nobody has to discover it in the database: token usage metadata does persist. Each run records which org, user, device, and model it used, plus token counts and timing, because quotas that temporary chats could bypass wouldn't be quotas. Those rows carry no prompt or reply text and aren't linked to any conversation.

![Temporary chat mode](images/06-temporary-chat.png)

### Markdown Export & Git Diff / PR Pane
- **Export Conversation:** Open the conversation menu (`...`) and choose **Export Markdown** to download a clean `.md` transcript (including tool outputs and code blocks).
- **Diff & PR Pane:** While working on a repository folder, open the right-hand **Diff** drawer to review unstaged/staged file diffs side-by-side, author a commit message, or prepare a Pull Request without leaving Overseeker.

---

## 4. Research Mode

Use **Research Mode** when you need an agent to gather multiple sources, cross-check findings, and synthesize a structured report with citations.

1. Click the **Research** icon in the far-left navigation rail.
2. Enter your research question, choose a depth/scope and target device/model, and start the run.
3. Track live progress, inspect cited sources, and save or export the finished report.

![Research Mode multi-source synthesis workspace](images/07-research-mode.png)

---

## 5. Interactive App Artifacts & Org Share Links

When an AI generates interactive HTML/SVG/JS widgets, dashboards, calculators, or prototypes, Overseeker saves them into the **Artifact Library** and renders them inside a hardened sandboxed iframe (`sandbox="allow-scripts"`, isolated origin).

1. Click the **Artifacts** icon in the far-left rail to browse all saved interactive apps and documents.

![Interactive Artifact Library with sandboxed preview and org share links](images/08-artifact-library.png)

2. Open any artifact to interact with it live, inspect its source, or copy an **Org Share Link** so authenticated teammates in your workspace can open and use the tool immediately.

---

## 6. Desktop App, Computer Use & Internal Code Signing

The optional **Overseeker Desktop** app (Tauri, in `apps/desktop/`) adds native OS workflows on top of the web UI:
- **Global Screenshot-to-Chat (`Cmd/Ctrl+Shift+S`):** Capture a region or window anywhere on your desktop and attach it directly into your active Overseeker chat.
- **Computer Use & Local Companion:** Streamline local workstation pairing and desktop automation with explicit user consent controls.
- **Free Internal Code Signing & Self-Hosted Auto-Updates:** Companies can sign macOS, Windows, and Linux builds with their **internal PKI CA** (zero Apple/Windows commercial cert fees) and serve Ed25519-signed updates directly from Overseeker via `OVERSEEKER_UPDATES_DIR`. Follow [`docs/AGENT-INTERNAL-SIGNING.md`](../AGENT-INTERNAL-SIGNING.md).

---

**Previous:** [← 01 — Setup & Deployment](01-setup-and-deployment.md) · **Next:** [03 — Org-Managed MCPs, Skills & Plugin Bundles →](03-mcps-skills-and-plugins.md)
