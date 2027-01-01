# MoreHelm Roadmap & Backlog

Tracked feature and reliability work for MoreHelm. Each entry maps 1:1 to a GitHub Issue so PRs auto-close items with `Closes #<number>` and any contributor can check active priorities in one place.

## Up Next (Reliability & Connectivity)

None currently open — recent reliability items have shipped (see Planned Features below).

## Planned Features & Architecture

| Priority | Item | Issue | Status |
|---|---|---|---|
| **P2** | Nested parent → child sub-threads across OpenCode, Claude, Codex, and Gemini (sidebar tree, live status dots, optional git worktree) | [#148](https://github.com/hzumbru1/morehelm/issues/148) | Backlog |
| **P2** | Native Rust desktop node and screen capture inside Tauri (`apps/desktop/src-tauri`) | [#149](https://github.com/hzumbru1/morehelm/issues/149) | Backlog |
| **P2** | Modularize large UI/server files (`Settings.tsx`, `Chat.tsx`, `App.tsx`, `routes/chat.ts`, `routes/mcp.ts`) and adopt stricter TypeScript (`noUncheckedIndexedAccess`) | [#150](https://github.com/hzumbru1/morehelm/issues/150) | Backlog |
| **P2** | Auto-pair config file (`morehelm-join.json`) and reusable enrollment keys for nodes & Desktop app | [#161](https://github.com/hzumbru1/morehelm/issues/161) | Backlog |
| **P2** | System-browser OAuth/SSO sign-in for Desktop app with `morehelm://` deep-link handoff | [#162](https://github.com/hzumbru1/morehelm/issues/162) | Backlog |
| **P2** | On-demand MCP tool discovery (`search_tools` meta-tool) inside hub connector proxy for large toolsets | [#163](https://github.com/hzumbru1/morehelm/issues/163) | Backlog |
| **P3** | Optional Sculta 3D engine alongside parametric `build123d` CAD | [#151](https://github.com/hzumbru1/morehelm/issues/151) | Backlog |

## How We Keep This Up to Date

1. **New deferred idea or bug:** Create a GitHub Issue (`gh issue create`) and add a single row above linking to `#<number>`.
2. **Starting work:** Link the PR with `Closes #<number>` (or `Refs #<number>` for partial progress).
3. **Finishing work:** Remove completed items from this table (or mark them shipped in release notes) in the same PR that closes the issue.
