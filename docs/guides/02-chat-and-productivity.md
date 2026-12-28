# 02 — Chat-First Workspace, Appearance, Resizable Panes, Research & Interactive Artifacts

> **Jump to:** [Appearance, collapsible sidebar & resizable panes](#1-appearance-collapsible-sidebar--resizable-panes) · [Chat-First workspace & in-composer controls](#2-chat-first-workspace-in-composer-controls--folder-picker) · [Temporary chats, export & Right Workspace Panel](#3-temporary-chats-markdown-export--right-workspace-panel) · [Research Mode](#4-research-mode) · [Interactive App Artifacts](#5-interactive-app-artifacts--org-share-links) · [Desktop Computer Use](#6-desktop-app-computer-use--internal-code-signing)

---

## 1. Appearance, Collapsible Sidebar & Resizable Panes

MoreHelm's workspace combines a calm, Chat-First layout with sharp `0px` structural geometry, three customizable surface modes, a dynamic HCT single-accent engine, a single collapsible sidebar, and draggable persistent split panes.

### Appearance Popover & Account → Appearance
1. Click the **Appearance** palette icon in the bottom footer of the left sidebar (or open **Account → Appearance**).
2. Choose one of three first-class **Surface** modes:
   - **Dark** — default neutral **Dark Gray 100** (`#161616` background, `#212124` panels)
   - **OLED** — **OLED True Black** (`#000000` background, `#0d0d10` panels)
   - **Light** — crisp daylight white (`#ffffff` background, `#f4f4f4` panels)
3. Pick an **Accent** color from the **6 dynamic HCT accent presets** (**Violet**, **Blue**, **Teal**, **Sage**, **Amber**, **Rose**) or enter any **Custom hex** color using the color swatch or `#rrggbb` input. The HCT engine automatically steps tonal luminance so buttons, focus rings, and selections remain WCAG AA (`>= 4.5:1`) legible in every surface mode.
4. Changes persist in `localStorage` with zero-flash paint and synchronize live across open desktop **Quick Entry** windows and integrated **Terminal** (`xterm`) color palettes.

![Appearance popover in the sidebar footer in OLED True Black mode with 6 dynamic HCT accent presets and custom hex picker](images/16-appearance-oled.png)

> **Keyboard shortcut:** Press `Cmd+K` / `Ctrl+K` to open the **Command Palette** and type `dark`, `oled`, or `light` to run **Switch surface mode to Dark**, **Switch surface mode to OLED**, or **Switch surface mode to Light** directly from the keyboard.

### Single Collapsible Left Sidebar & Hover Tooltips
All navigation lives in one clean, collapsible sidebar (`256px` default, slide-over drawer on mobile `<= 760px`):
- **Top utility strip:** MoreHelm mark (back to chat), **Search** (`⌘K`), **Notifications bell**, and **Collapse sidebar** button — each with an instant hover/focus tooltip.
- **Primary nav:** **+ New conversation** (+ compact **Temp** button for temporary chats), **Devices** (dedicated view with registered count), **Artifacts**, **Automations**, and a collapsible **More** group (**Research**, **Mission Control**, **Linked apps**, **Usage & quotas**).
- **Projects & Chats:** Each project opens to show its chats, and **Open** beside it goes to the project page. **Chats** lists the chats that are in no project, and **Starred** appears on top once you star a chat. Each chat row shows its title, time and device, plus a `⋯` menu (Star, Rename, Share, Export `.md`, Archive/Restore, Delete). **Archived** beside **Chats** shows archived chats, and **Back to chats** returns.
- **Footer:** **Settings**, **Appearance** popover, **Help & legal (?)** menu (**Setup & help**, **License & terms**, **Keyboard shortcuts**), **Account** profile row, and **Log out**.

### Draggable Persistent Resize Handles
Customize pane widths across the app by dragging the vertical resize dividers (`cursor: col-resize`):
- **Workspace sidebar** (`220–420px`, default `256px`)
- **Right Workspace Panel** (**Overview**, **Terminal**, **Files**, **Diff**, **Browser**, **Desktop**, **Artifacts** — `320–760px`, default `476px`)
- **Files tab file list** (`180–520px`, default `260px`)
- **Artifacts Library list** (`220–560px`, default `352px`)

Every resize handle saves your preferred width to `localStorage`, clamps safely to viewport bounds, and supports full mouse & keyboard control:
- **Drag** to resize smoothly.
- **Double-click** the divider to snap back to its default width.
- **Keyboard focus (`Tab`):** press **`ArrowLeft` / `ArrowRight`** (`16px` steps; hold **`Shift`** for `48px` steps), **`Home` / `End`** (min / max width), or **`Enter` / `0`** (reset to default).

---

## 2. Chat-First Workspace, In-Composer Controls & Folder Picker

Opening MoreHelm or clicking **+ New conversation** lands directly on a calm, centered prompt box. Pick your target **Computer**, **Model**, and **Mode** right in the bottom bar of the composer, type your prompt, and press **Enter** — MoreHelm creates the conversation and starts streaming in one step.

![MoreHelm Chat-First New Conversation canvas with unified sidebar and in-composer Computer, Model, and Mode controls](images/04-chat-workspace.png)

### Bottom Control Bar Inside the Composer
- **`+` Menu:** Attach files, **Capture screenshot**, insert a **Saved assistant**, and set **Voice mode** and **Response style**. On the home screen it also assigns a **Project** and starts a **Temporary chat**.
- **Tools button:** Shows what this chat can use, with a switch for each: **Web search** (set for the whole workspace, so its switch only reports it), **Computer use**, **My Chrome**, **MCP servers**, your connected apps, and **Skills and plugin rules**. It is in the chat box and the new chat box. MCP servers and apps start off and stay per chat; skill choices apply to all your chats. The button counts the servers and apps that are on.
- **Computer (`Workstation Mac / acme-api ▾`):** Which computer the agent runs on, its folder, and whether it has a sandbox. A chat stays on one computer, so choosing another starts a new chat there.
- **Model (`Model · Medium ▾`):** Any model from your cloud providers and local servers (**Unsloth Studio**, Ollama, LM Studio, vLLM), and how much the agent should think.
- **Mode (`Ask first ▾`):** What the agent may do without asking.
  - **Ask first:** asks whenever the agent requests permission. New chats start here.
  - **Accept edits:** edits files in the chat's folder without asking, and asks before running commands. It still asks for edits elsewhere, and for `.git`, `.opencode` and `opencode.json`.
  - **Plan:** reads and plans, and changes nothing.
  - **Auto:** edits files and runs commands without asking. On a computer without a sandbox you confirm this first, because the agent can then run anything there.

  Computer use and My Chrome always ask, whatever the mode. OpenCode decides when to request permission, so what it is set to allow on that computer runs without a request in every mode except Plan.
- **On a phone:** one button opens Computer, Model and Mode together.
- **Dictate & Send / Stop:** Click the compact microphone icon for local Whisper (`LOCAL_TRANSCRIBE_URL/CMD`) or browser Web Speech dictation, and press **Enter** or click **↑** to send (**■** to stop).

### Chat Titles
A new chat is first named after your first message. The model that answers then writes a short title of a few words, which replaces it after the first reply. If the model gives none, the first-message name stays. A title you set yourself with **Rename** is never changed. Research chats keep `Research:` in front, and scheduled tasks use the task name.

### Visual Folder Picker, Attachments & Turn Controls
- **Visual Folder Picker:** Click **Computer → Change…** (or **Browse…** in the right Workspace Panel's **Overview** tab) to browse remote directories visually instead of typing paths by hand.

![Visual remote folder picker modal for selecting a project working directory](images/05-folder-picker.png)

- **Paste & Drag-and-Drop Attachments:** Paste screenshots directly from your clipboard (`Cmd+V` / `Ctrl+V`) or drag-and-drop images, logs, and files straight onto the composer box.
- **Slash Prompts & Skill Mentions:** Type `/` for saved prompts or `@` for enabled org skills directly inside the prompt box.
- **Activity Lines & Copy:** Each reply sums up what the agent did in short lines such as "Read 2 files". Click one for the details. **Copy** sits on every message and code block; point at a message (they are always visible on a touch screen) for **Edit** or **Regenerate**, and open **⋯** for **Fork chat**, **Remember** and **Hide**.
- **Keyboard:** When you are not typing, `Escape` stops the run, `Cmd/Ctrl+Enter` accepts the edit on screen and `Cmd/Ctrl+Backspace` rejects it. Press `?` for the full list.
- **Edit & Regenerate Turns:** Use **Edit** on any user turn or **Regenerate** on any assistant reply to rewind and retry, or **Fork chat** to branch from any message.
- **Memory:** On for everyone. When you share a lasting fact or preference, the reply may end with a **Remember this?** card. **Save** keeps it for your future chats; **No** deletes it, and that chat does not suggest the same text again. Nothing is used until you save it. Review, edit, delete or turn memory off in **Account → Memory**. Only you see your memory and its suggestions, also when you share the chat; temporary chats, scheduled tasks and research never suggest any.
- **Projects:** Group related chats with their own instructions, files, and prompts. A new project is private to you. Choose **Share** on its page to let people, groups or the whole workspace use or edit it. Click a project in the sidebar to see its chats, or **Open** beside it for the project page.

---

### A git worktree per chat
When a chat's folder is a git repository, the top bar shows its branch and an **Own worktree** button (the new chat screen has the same choice as a switch; it is off by default). The chat then works in `<repo>/.worktrees/morehelm-<id>` on its own branch `morehelm/<id>`, so chats in the same repository do not overwrite each other. It starts from the last commit: uncommitted changes stay in the main folder.

**Remove worktree** never forces. It refuses while there are uncommitted changes, a commit that is on no branch, or another chat using the folder; it asks before deleting ignored files (such as `.env`); and it keeps the branch if it is not merged. Deleting a chat leaves its worktree and branch in place.

Worktrees are not available on read-only sandboxed computers, or when the repository reaches outside a computer's sandbox folder. A test runner or search tool started in the main folder may also look inside `.worktrees/`.

### Saved project commands
On a project's page, editors can save commands such as "Run tests" or "Start dev server", optionally with the dev server's URL. In a chat in that project, **Run** in the top bar types the command into its own terminal in the chat's folder. A command someone else wrote is shown to you in full first. One command can be set to run when a chat gets its own worktree. See [projects](../projects.md#saved-commands).

## 3. Temporary Chats, Markdown Export & Right Workspace Panel

### Temporary Chats
Need to ask a quick or sensitive question without saving the transcript to the database or sidebar history?
1. Click **Temp** beside **+ New conversation** in the left sidebar (or open **`+` → Temporary chat** on the New Conversation canvas).
2. A status banner confirms the session is **ephemeral** — the transcript lives only in the hub's memory, and clicking **Close & discard** (or letting it sit idle) wipes it. No conversation, message, checkpoint, artifact, notification, or memory rows are written, and the chat never appears in the sidebar, search, or Mission Control.

One honest exception, so nobody has to discover it in the database: token usage metadata does persist. Each run records which org, user, device, and model it used, plus token counts and timing, because quotas that temporary chats could bypass wouldn't be quotas. Those rows carry no prompt or reply text and aren't linked to any conversation.

![Temporary chat mode with in-memory banner and Close and discard control](images/06-temporary-chat.png)

### Slim Top Bar (`⋯`) & Collapsible Right Workspace Panel
Active conversations use a single 44px top header showing your `Computer / Conversation Title` breadcrumb on the left and two quiet controls on the right:
- **Context circle:** The small ring next to the microphone shows how full the model's context is. Click it to see the total, what uses it, and when OpenCode shortens the chat by itself.
- **`⋯` Conversation menu:** Open **Inspect context**, pick a **Working folder**, assign a **Project**, or click **Export (.md)** to download a clean Markdown transcript (including tool outputs and code blocks).
- **Workspace Panel toggle (top-right icon):** Closed by default so reading and chatting stay distraction-free. One click opens a resizable right-side panel (expandable to full width via `⇤` and full-screen on tablets/phones `<= 1024px`) with tabs for:
  - **Overview:** Live run context meter + **Inspect context**, working folder input + **Browse…**, project picker, and quick Artifact list.
  - **Terminal:** Live interactive shell (`xterm.js`) right beside your chat.
  - **Files:** Workspace file tree and live preview (switches to full dual-pane browser when expanded).
  - **Diff:** Working git status, side-by-side diffs, staging, commit, push, and Pull Request prep.
  - **Browser:** Remote browser view on configured Open Terminal devices.
  - **Desktop:** Live JPEG WebSocket desktop stream and controls (opens automatically when enabling **Computer use** mode).
  - **Artifacts:** Live HTML/Markdown/SVG/code previewer.

---

## 4. Research Mode

Use **Research Mode** when you need an agent to gather multiple sources, cross-check findings, and synthesize a structured report with citations.

1. Open **More → Research** in the left sidebar (or press `Cmd/Ctrl+K` → **Open Research**).
2. Enter your research question, choose a depth/scope and target device/model, and start the run.
3. Track live progress, inspect cited sources, and save or export the finished report.

![Research Mode multi-source synthesis workspace](images/07-research-mode.png)

---

## 5. Interactive App Artifacts & Org Share Links

When an AI generates interactive HTML/SVG/JS widgets, dashboards, calculators, or prototypes, MoreHelm previews them live inside the right Workspace Panel's **Artifacts** tab and saves rich artifacts into the **Artifact Library** inside a hardened sandboxed iframe (`sandbox="allow-scripts"`, isolated origin).

1. Click **Artifacts** in the left sidebar to browse all saved interactive apps, documents, sheets, and slide decks.

![Interactive Artifact Library with sandboxed preview and org share links](images/08-artifact-library.png)

2. Open any artifact to interact with it live, inspect its source, export it, or copy an **Org Share Link** so authenticated teammates in your workspace can open and use the tool immediately.

---

## 6. Desktop App, Computer Use & Internal Code Signing

The optional **MoreHelm Desktop** app (Tauri, in `apps/desktop/`) adds native OS workflows on top of the web UI:
- **Global Screenshot-to-Chat (`Cmd/Ctrl+Shift+S`):** Capture a region or window anywhere on your desktop and attach it directly into your active MoreHelm chat (or New Conversation composer).
- **Computer Use & Local Companion:** Switch on **Computer use** under **Tools** in the message box to attach approval-gated desktop tools and watch live in the right Workspace Panel's **Desktop** tab.
- **Free Internal Code Signing & Self-Hosted Auto-Updates:** Companies can sign macOS, Windows, and Linux builds with their **internal PKI CA** (zero Apple/Windows commercial cert fees) and serve Ed25519-signed updates directly from MoreHelm via `MOREHELM_UPDATES_DIR`. Follow [`docs/AGENT-INTERNAL-SIGNING.md`](../AGENT-INTERNAL-SIGNING.md).

---

**Previous:** [← 01 — Setup & Deployment](01-setup-and-deployment.md) · **Next:** [03 — Org-Managed MCPs, Skills & Plugin Bundles →](03-mcps-skills-and-plugins.md)
