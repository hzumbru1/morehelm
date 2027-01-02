# MoreHelm Roadmap & Backlog

Tracked feature and reliability work for MoreHelm. Each entry maps 1:1 to a GitHub Issue so PRs auto-close items with `Closes #<number>` and any contributor can check active priorities in one place.

## Up Next (Reliability & Connectivity)

| Priority | Item | Issue | Status |
|---|---|---|---|
| **P1** | Simplify Add Device flow, deduplicate re-pairs cleanly, and prevent duplicate tunnel loops | [#216](https://github.com/hzumbru1/morehelm/issues/216) | In progress (PRs #217, #218, #220 in review) |
| **P1** | Unified uninstaller for Node service, Desktop app, or both together | [#215](https://github.com/hzumbru1/morehelm/issues/215) | In progress (PR #219 in review) |
| **P1** | macOS 1-click Screen Recording & Accessibility permission onboarding | [#184](https://github.com/hzumbru1/morehelm/issues/184) | In progress (#201, #205 merged) |

## Planned Features & Architecture

| Priority | Item | Issue | Status |
|---|---|---|---|
| **P1** | Per-user persistent Hub Workspaces (auto-sleeping isolated containers) | [#185](https://github.com/hzumbru1/morehelm/issues/185) | In progress (#204 merged; PRs #212, #222 in review) |
| **P1** | Browser agent human-in-the-loop takeover (pause & hand off on login or CAPTCHA) | [#187](https://github.com/hzumbru1/morehelm/issues/187) | In progress (PR #213 in review) |
| **P1** | Download binary and workspace files from any paired device | [#188](https://github.com/hzumbru1/morehelm/issues/188) | Files tab shipped (#203) |
| **P2** | Native Rust desktop node and screen capture inside Tauri (`apps/desktop/src-tauri`) | [#149](https://github.com/hzumbru1/morehelm/issues/149) | In progress (macOS #205 merged; PRs #211, #221 in review) |
| **P2** | Modularize large UI/server files (`Settings.tsx`, `Chat.tsx`, `App.tsx`, `routes/chat.ts`, `routes/mcp.ts`) and adopt stricter TypeScript (`noUncheckedIndexedAccess`) | [#150](https://github.com/hzumbru1/morehelm/issues/150) | In progress (#198 merged) |
| **P2** | Auto-pair config file (`morehelm-join.json`) and reusable enrollment keys for nodes & Desktop app | [#161](https://github.com/hzumbru1/morehelm/issues/161) | Merged (#194, #196, #202); the Desktop app part needs a hands-on check |
| **P2** | System-browser OAuth/SSO sign-in for Desktop app with `morehelm://` deep-link handoff | [#162](https://github.com/hzumbru1/morehelm/issues/162) | Built (#197); needs hands-on check in built Desktop app |
| **P2** | Chat: in-place message edit with `< 1 / 2 >` branch switcher and `↑` shortcut | [#206](https://github.com/hzumbru1/morehelm/issues/206) | Backlog (post-#150) |
| **P2** | Chat: per-turn inline diff review bar (Accept / Revert changed files) | [#207](https://github.com/hzumbru1/morehelm/issues/207) | Backlog |
| **P2** | Workspace: reusable prompt presets, `@`-mentionable knowledge folders, and multi-model compare | [#209](https://github.com/hzumbru1/morehelm/issues/209) | Backlog |
| **P2** | Nested parent → child sub-threads across OpenCode, Claude, Codex, and Gemini (sidebar tree, live status dots, optional git worktree) | [#148](https://github.com/hzumbru1/morehelm/issues/148) | Backlog (post-#150) |
| **P2** | Windows paired-device parity for Git, sandboxed file saves, MCP checks, and project commands | [#229](https://github.com/hzumbru1/morehelm/issues/229) | Backlog |
| **P2** | Files browser: upload, create, rename, delete and filter | [#230](https://github.com/hzumbru1/morehelm/issues/230) | Backlog |
| **P2** | Desktop diagnostics, window position persistence, and prerelease version comparison | [#231](https://github.com/hzumbru1/morehelm/issues/231) | Backlog |
| **P2** | Node-side `morehelm-node` CLI (status, doctor, logs, restart) and log rotation | [#232](https://github.com/hzumbru1/morehelm/issues/232) | Backlog |
| **P2** | Bounded retries for scheduled tasks after transient failures | [#233](https://github.com/hzumbru1/morehelm/issues/233) | Backlog |
| **P2** | Readiness probe (`/api/ready`) and token-gated `/api/metrics` | [#234](https://github.com/hzumbru1/morehelm/issues/234) | Backlog |
| **P2** | Chat and sidebar: bulk archive/delete, sidebar filter, in-thread find | [#235](https://github.com/hzumbru1/morehelm/issues/235) | Backlog |
| **P3** | Optional Sculta 3D engine alongside parametric `build123d` CAD | [#151](https://github.com/hzumbru1/morehelm/issues/151) | In progress (PR #223 in review) |

## How We Keep This Up to Date

1. **New deferred idea or bug:** Create a GitHub Issue (`gh issue create`) and add a single row above linking to `#<number>`.
2. **Starting work:** Link the PR with `Closes #<number>` (or `Refs #<number>` for partial progress).
3. **Finishing work:** Remove completed items from this table (or mark them shipped in release notes) in the same PR that closes the issue.
