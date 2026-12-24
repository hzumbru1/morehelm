# Cowork UX

File tree, edit diffs, plan mode, git awareness, and conversation lifecycle
management for chat — built on the normalized ACP events (tool calls,
permission requests, usage).

## 1. File tree for the conversation's workspace

`apps/web/src/components/ConversationFiles.tsx` renders a lazy file tree
in the right Workspace Panel (**Workspace** toggle in the top-right chat bar → **Files** tab), rooted at
the conversation's `cwd` on its device — or the device user's home when no
cwd is set — and only ever expanding downwards from there. It cannot browse
above the workspace the agent works in.

- Listing and file reads reuse the existing device files API
  (`GET /api/devices/:id/files`, `…/files/content` via Open Terminal
  `GET /files/list`, `GET /files/read`); no new device API was invented.
- Directories load on expand; a clicked file opens in the preview below
  the tree. The tree and git status reload after every run finishes.
- Only `open-terminal` devices offer the files API. A local-device (or
  mock) conversation shows a graceful note instead of the tree — the hub
  has no remote files channel for those devices.

## 2. Edit diffs the user can accept/reject

### The ACP mapping

OpenCode's edit tools surface over ACP exactly as the hub already
normalizes them:

| OpenCode tool | ACP `tool_call` / `tool_call_update` payload (`rawInput`) |
|---|---|
| `edit` | `{ path, oldString, newString, replaceAll? }` — exact-text replacement |
| `write` | `{ path, content }` — create/overwrite a whole file |
| `patch` | `{ patchText }` — OpenCode's patch grammar (add/update/delete hunks) |

The important part is the ordering: OpenCode's edit tool calls
`fileWrite.authorize(target, context, preview)` **before**
`fileWrite.commit(...)` (`edit.ts`), and that authorize step is what the
ACP adapter turns into a `session/request_permission` request
(`packages/cli/src/acp/permission.ts`, options `once` / `always` /
`reject`). The agent only executes the edit after an allow. So the
permission request **is** the accept/reject point — there is no separate
apply step, and no hub-side apply was built:

- **Accept** answers the permission request with the allow-once option
  (`once`); the agent then applies the edit itself.
- **Reject** answers with `reject`; the agent never executes, so the file
  is unchanged.
- **Always allow** answers `always` when the agent offered it.

### What changed to make this visible

- `src/acp/acp.ts` now includes the tool-call id and raw input on the
  `permission.request` stream event (`toolCallId`, `args` — the
  `RequestPermissionRequest.toolCall` is a `ToolCallUpdate`, which carries
  `rawInput`). The shared `StreamEvent` type gained those two optional
  fields.
- `apps/web/src/components/DiffView.tsx` renders the proposal:
  - `edit`: reads the current file via the device files API and renders a
    hand-rolled unified diff (line-LCS, 3 lines of context) of
    current → current-with-replacement. A whole-file fallback (all `-`,
    then all `+`) covers files over 500 lines so the LCS table cannot
    wedge the UI. When the file cannot be read (local device, or the read
    fails), the old/new text is shown instead so the proposal is still
    reviewable. When `oldString` is not found in the current file, the UI
    says so and shows both sides — the file may already have changed.
  - `write`: diffs the current file (or an empty file when it does not
    exist yet) against the proposed content.
  - `patch`: shows `patchText` verbatim — rendering OpenCode's patch
    grammar as a diff would need its parser, and the permission box is
    still the accept/reject point.
- The diff appears in two places: in the permission box (with
  Accept/Reject/Always-allow buttons) and under the tool call in the
  transcript (informational — e.g. when the user previously chose
  "always allow" and no permission request arrives).
- Relative tool paths resolve against the conversation's `cwd`, the same
  way the agent resolves them.

### What was deliberately not built

No hub-side file-write endpoint. Open Terminal does expose
`POST /files/write`, but using it would bypass the approval flow the
agent already enforces (and would need its own apply/reject bookkeeping:
which proposal, which file version it was diffed against, what happens if
the agent also applies it). If a future agent ever reports an edit without
a permission request, that endpoint is the place to add a hub-side apply —
until then the permission flow is the mechanism, and the doc records the
choice.

## 3. Plan mode

A per-conversation flag (`conversations.plan_mode`, schema version 5;
`Conversation.planMode` in the shared types), set at creation or by
PATCH, toggled from the **Mode** selector (**Build** / **Plan**) in the chat
composer's bottom bar. It applies from the next run, like the model picker.

### The mechanism (real, not a prompt hack)

OpenCode advertises a `mode` session config option in `session/new`
(`{ id: "mode", category: "mode", type: "select", … }`), with one value
per agent — including `plan`, the built-in Plan agent
(`packages/core/src/plugin/plan.ts`): a read-only agent whose instructions
say to plan, not implement, and whose permissions deny `edit` everywhere
except its own `~/.opencode/plan` directory. The hub applies plan mode
with the same `session/set_config_option` mechanism as the model picker
(`src/acp/acp.ts:applyPlanMode`, `configId: "mode", value: "plan"`,
right after `session/new`, before the first prompt). The run's
`AcpDiagnostics` records `planMode` and `planModeMechanism:
"config-option"`.

Two backstops cover agents that do not offer a usable `mode` option:

1. **Prompt prefix** — when no `mode` option (or no `plan` value) is
   advertised, the hub prepends a plan-only instruction to the prompt
   (`PLAN_MODE_PROMPT_PREFIX`) and records mechanism `"prompt+guard"`.
   The run does not fail: the guard below still holds.
2. **Server-side guard** — while plan mode is on, the hub checks every
   tool announcement, tool update and permission request against an
   allowlist of the read and search tools OpenCode actually ships
   (`read`, `grep`, `glob`, `list`, `todowrite`, …), plus the hub's own
   namespaced desktop read tools when the run attached them. Anything
   else fails the run with the tool named, and a permission request for
   one is answered as cancelled without ever being shown. An allowlist
   rather than a verb denylist, because a server in a device's own
   config names its own tools and `github_create_issue` matches no verb
   list; only real built-in names, because a guessed one is a free name
   a custom tool file can claim. Blocked attempts are counted in
   `diagnostics.planModeBlocked`.

   The guard's limit is worth knowing. Where the agent asks permission,
   cancelling really does stop the tool. Where a device's OpenCode
   allows tools without asking, the notification is a report: the hub
   stops the turn and tears the session down, but the call may already
   have started, and a server in that device's config may have started
   with the session. Plan mode on a device therefore can't promise that
   nothing ran — see providers-models.md for the full statement, which
   the picker repeats in short.

The mock harness ignores plan mode (its only tool is a read).

## 4. Git awareness

`GET /api/devices/:id/git?path=` (new route in `src/routes/devices.ts`,
next to the files proxy, same org-scoping and error mapping) proxies
Open Terminal's `GET /git/status?root=…`
(`open_terminal/utils/git.py:status`, driven by
`git status --porcelain=v2 --branch`):

```json
{ "isRepo": true, "branch": "feature/x", "upstream": "origin/feature/x",
  "ahead": 2, "behind": 1, "root": "/…/work",
  "files": [{ "path": "src/a.ts", "status": "modified",
              "staged": false, "unstaged": true,
              "additions": 10, "deletions": 2 }] }
```

The git bar at the top of the file-tree pane shows the branch, ↑ ahead /
↓ behind, and the changed-file count; expanding it lists the changed files
with status badges and line counts, and a click opens the file in the
preview. Read-only: Overseeker does not run commits or other mutating git commands
through this endpoint — it only runs `git status` and `git diff --numstat`
on the device.

Graceful states, never errors: a directory that is not in a repo reports
`isRepo: false` ("Not a git repository"); a local/mock device has no git
channel (400 from the proxy, shown as "git is only available for
open-terminal devices" in the UI's unavailable state); an unreachable
device is a 502 through the usual device-proxy mapping.

## 5. Archiving and deleting conversations

Conversations have two lifecycle transitions: **archive** is a reversible
soft-hide state, and **delete** is permanent and unrecoverable.

**Archive** (`POST /api/conversations/:id/archive`, schema v24
`conversations.archived_at`): the conversation keeps everything —
messages, checkpoints, run history, artifacts — but leaves the default
list (`GET /api/conversations` excludes archived; `?archived=true`
lists only them), and prompting it is a 409 ("this conversation is
archived; restore it before sending new prompts") rather than a
silent auto-restore — a scheduled task bound to an archived
conversation records that refusal as its fire outcome. Restore
(`POST …/restore`) returns it to the active list. Archive and restore
are idempotent, and any org member may do either, like the other
conversation settings (the same members may already read and prompt
every org conversation). In the UI the conversation list has an
Active/Archived switch, each row's ⋯ actions offer Archive/Restore,
and an open archived conversation shows a banner with a Restore
button and a disabled composer.

**Hard delete** (`DELETE /api/conversations/:id`): permanent, in one
transaction, refused with 409 while a run on the conversation is live
or still saving. The cascade — stated in the UI's two-step
confirmation before it runs, never silent:

- **Deleted with the conversation:** its messages (with their stored
  [steps](reply-timeline.md)), checkpoints and their file entries, conversation-scoped attachments, queued
  prompts, and finished-run records.
- **Kept, unlinked:** stored rich artifacts (documents, sheets,
  slides) — they survive with `conversation_id` and
  `source_message_id` nulled, per the schema v22 rule that artifacts
  outlive the chat like the files an agent writes; the Artifacts
  library simply loses the (already stale-tolerant) conversation
  link. Usage events are also kept — they are org-level aggregates.
- **Scheduled tasks:** a task *bound* to the conversation is unbound
  **and disabled** — leaving it enabled would silently switch it to
  creating a fresh conversation per fire, a behaviour change nobody
  chose. Its history rows (`scheduled_task_runs`) are kept with the
  conversation link nulled.

**Permissions.** Overseeker conversations are org-shared (any member can
read, prompt, and reconfigure org conversations), so deletion follows a
shared-workspace model: **the creator or an org owner/admin may delete; any
other member gets a 404** — the same response as a foreign-org conversation,
so delete permissions are never leaked via 403. Archive and restore remain
available to any org member.

Archive, restore and delete are audited (`conversation.archive`,
`conversation.restore`, `conversation.delete` — the delete event
carries the title, so the log still says what was destroyed).
Tests: `apps/server/test/conversation-lifecycle.test.ts` (permission
matrix, cascade completeness, audit, live-run refusal, archived
prompt refusal).

## Files

- `packages/shared/src/index.ts` — `Conversation.planMode`,
  `permission.request` gains `toolCallId`/`args`, `GitStatus` /
  `GitFileStatus`
- `apps/server/src/db.ts` — schema version 5, `conversations.plan_mode`
- `apps/server/src/routes/conversations.ts` — `planMode` on create/PATCH
- `apps/server/src/harness.ts` — `HarnessStartInput.planMode`
- `apps/server/src/routes/chat.ts` — passes `planMode` into the run
- `apps/server/src/acp/acp.ts` — `applyPlanMode`, prompt-prefix fallback,
  mutating-tool guard, permission `args`
- `apps/server/src/device/open-terminal.ts` — `getOpenTerminalGitStatus`
  (`GET /git/status`)
- `apps/server/src/routes/devices.ts` — `GET /api/devices/:id/git`
- `apps/web/src/api.ts` — `updateConversation({ planMode })`,
  `getDeviceGitStatus`
- `apps/web/src/components/DiffView.tsx` — hand-rolled unified diff +
  `DiffPreview` (new)
- `apps/web/src/components/ConversationFiles.tsx` — cwd-scoped file tree
  + git bar + preview (new)
- `apps/web/src/components/Chat.tsx` — Plan toggle, Files pane, diffs in
  the transcript and permission box, Accept/Reject
- `apps/web/src/App.tsx` — keeps the list's `planMode` copy in step
- `apps/web/src/styles.css` — cowork pane / git bar / diff styles
- `apps/server/test/fixtures/fake-acp-agent.mjs` — advertises a `mode`
  config option (`build`/`plan`), `edit` scenario
- `apps/server/test/cowork.test.ts` — plan-mode persistence, ACP plan
  mode + guard, permission args, git proxy

## Tests

`apps/server/test/cowork.test.ts` covers the server behaviour: plan-mode
create/PATCH/validation/foreign-org 404; the ACP harness switching to
`[mode plan]` via the config option, failing a plan-mode edit tool call
with a clear error, letting the same edit run with plan mode off, and
permission requests carrying `toolCallId` + `args`; and the git proxy
(status shape, non-repo, foreign device, local device).
`apps/server/test/conversation-lifecycle.test.ts` covers archive/restore/delete
permissions, cascades, audit records, live-run refusal, and archived prompt
refusal.
