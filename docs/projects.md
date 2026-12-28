# Projects

Projects group conversations with custom instructions and shared files, synced
via the hub. A project is private to the person who creates it until they
share it.

## What a project is

A project groups conversations and carries:

- a **name** and an optional **description**;
- **custom instructions** — system-prompt-style guidance applied to every
  run of every conversation in the project;
- **files** — project-level attachments, shared as context with every
  conversation in the project.

Any workspace member may create a project. Deleting a project unassigns
its conversations — they are kept and become ungrouped — and deletes its
project attachments. It never deletes conversations.

## Who can open a project

The owner is the person who created the project. They choose **Share** on the
project page to give access to people, workspace groups, or everyone in the
workspace:

| | Can use | Can edit | Owner |
|---|---|---|---|
| See the project, its instructions, files, prompts and knowledge | yes | yes | yes |
| Start chats in it, or move own chats into it | yes | yes | yes |
| Change its name, instructions, files, prompts and knowledge | | yes | yes |
| Share it, change who has access, delete it | | | yes |

- If several shares apply to one person, the highest level counts. Leaving a
  group ends the access that came from the group.
- Workspace admins do **not** see other people's private projects. The audit
  log, which admins can read, does record project names and who a project was
  shared with, never instructions or file contents.
- Someone without access gets the same 404 as for a project that does not
  exist. Someone whose level is too low gets a 403.
- Chats stay private to the person who started them. Sharing a chat does not
  give access to its project. What the agent already wrote in the chat stays
  readable there.
- If access is taken away, the person keeps their chats, but the next run no
  longer gets the project's instructions, files, prompts or knowledge.
  Scheduled tasks keep running, in a chat outside the project.

**Projects without an owner** are managed by workspace owners and admins, who
can then do everything the owner could. There are two kinds:

- *Made before schema 63.* The hub did not record who made them. On upgrade
  they are shared with the whole workspace at "Can use", because only owners
  and admins could change them before. One thing is stricter: members could
  also change the project's prompts, and now need "Can edit" for that. An
  admin can set "Everyone in the workspace" to "Can edit".
- *Their owner left the workspace.* The project loses its owner instead of
  being deleted, so shared projects keep working and private ones do not
  become unreachable. This does mean that admins can open the private projects
  of someone who left. Coming back to the workspace does not return ownership.

Every route and background path decides through
`apps/server/src/project-access.ts`. `test/project-access.test.ts` checks each
project route for each kind of person.

## Data model

`apps/server/src/db.ts`:

- `projects(id, org_id, owner_user_id, name, description, instructions, created_at, updated_at)`.
  `owner_user_id` is NULL for a project without an owner (schema 63).
- `projects.commands_json` (schema 68): the saved commands, a JSON list of
  `{id, name, command, previewUrl?, setup?, updatedBy}`.
- `project_shares(id, org_id, project_id, user_id, group_id, level, created_by, created_at)`
  (schema 63): one row per person or group; both NULL means the whole
  workspace. `level` is `use` or `edit`. Both are part of backups. Restoring a
  backup from before schema 63 shares its projects as the upgrade does.
- `conversations.project_id` (nullable; NULL = ungrouped, behaves exactly as
  before).
- `chat_attachments.project_id` (nullable) and `conversation_id` became
  nullable, with a scope check that exactly one of the two is set — an
  attachment belongs to one conversation or one project, never both, never
  neither. Project attachments reuse the conversation-attachment storage
  (bytes as base64 TEXT), limits and magic-byte checks.

## API

`apps/server/src/routes/projects.ts`:

- `GET /api/projects` → `Project[]` the caller can open, with
  `conversationCount` / `attachmentCount`, `access` (`use`, `edit` or
  `manage`), `shared` and `ownerUserId`; `POST /api/projects {name, description?, instructions?}`
  (name ≤ 200 chars, description ≤ 2,000, instructions ≤ 20,000);
- `GET /api/projects/:id`, `PATCH /api/projects/:id` (any of
  `name`/`description`/`instructions`/`commands`; `null` or `''` clears a
  description/instructions value; `commands` replaces the whole list), `DELETE /api/projects/:id`;
- `GET /api/projects/:id/conversations` → the project's conversations;
- `POST /api/projects/:id/attachments`, `GET …/attachments`,
  `GET …/attachments/:attachmentId`, `DELETE …/attachments/:attachmentId` —
  the same upload rules and shapes as conversation attachments, scoped to
  the project instead. Project attachments are never referenced by a
  message, so deleting one needs no transcript guard;
- `GET /api/projects/:id/sharing` → `{workspace, people, groups,
  availableGroups}`; `PUT /api/projects/:id/sharing {workspace, people,
  groups}` replaces the whole list. `workspace` is `use`, `edit` or `null`;
  `people` is `[{userId, level}]`; `groups` is `[{groupId, level}]`. All three
  are required.

Unknown/foreign projects are 404, like unknown/foreign conversations.
Audit: `project.create` / `project.update` / `project.delete` (names and
counts only — never instructions or file contents) and `project.share` (the
new list of levels, user ids and group ids). Conversation assignment
is audited as `conversation.update` with the `projectId`.

Conversations: `POST /api/conversations` accepts an optional `projectId`
(unknown, foreign or not shared with the caller = 404); `PATCH /api/conversations/:id` accepts
`projectId` (an id to assign/move, `null` to remove) alongside
`model`/`cwd`/`planMode`.

## Saved commands

Editors save named one-line commands on the project page, each with an optional
dev server URL. In a chat in the project, **Run** types one into a terminal of
its own, in the chat's folder, on the chat's computer. One command may be
marked to run when a chat gets its own worktree. **Open preview** fills the
address of the in-app browser; you press **Open**. On Windows the line is
written for Command Prompt, the shell the terminal opens (`%ComSpec%`); Windows
PowerShell 5 rejects it and runs nothing.

- Only people with `edit` can change commands. Text with line breaks, control,
  bidirectional or zero-width characters is refused.
- `updatedBy` is set by the hub to whoever last changed the command text. A
  command someone else wrote is shown in full and runs only when you accept
  that exact text, every time.
- `POST /api/conversations/:id/commands/:commandId {approved?}` → `{input}`,
  or 409 `{approve}`. Only the chat's owner, with full access to its computer;
  refused on read-only computers and outside a sandbox folder. The hub runs
  nothing itself, and nothing is ever read from files in the repository.
- A command's terminal lives as long as the workspace panel: closing the panel
  or leaving the chat ends it, like the plain terminal. On a computer that is
  the hub itself there is no in-app browser, so no preview.

## How project context reaches the agent

In `POST /api/conversations/:id/prompt` (`routes/chat.ts`), before quota
or the user message is stored:

1. The conversation's project (if any) is loaded with the access of the
   person running the turn. A missing project, or one they can no longer
   use, means "no project" rather than a failed turn.
2. The project's instructions are prepended to the prompt as a delimited
   block (`[Project instructions for "<name>" …] … [End of project
   instructions]`), ahead of the user's text. The stored user message keeps
   the raw text — the prefix exists only for the agent run.
3. The project's attachments are loaded oldest-first, capped at
   `PROJECT_ATTACHMENTS_PER_RUN` (8), and sent to the agent ahead of the
   turn's own attachments, through the same conversion as turn attachments
   (images as `image` blocks when supported, text as `resource` blocks or
   inline text, PDFs as their extracted text). A corrupt project PDF fails
   the prompt with a clear error and nothing stored, exactly like a turn
   attachment.

The `chat.prompt` audit row gains `projectId` and `projectAttachmentCount`
when applicable — never instruction text or file contents. Conversations
with no project behave exactly as before.

## Web UI

- **Projects** section in the sidebar (`components/Projects.tsx`): create a
  project, click a project to show its chats, and **Open** its page. Each
  project says whether it is private or shared.
- **Project page** (same file): edit and delete the project, edit custom
  instructions, attach/list/download/delete project files, and view its
  chats. Delete is two-step, like devices. **Share** opens the sharing dialog
  (`components/ProjectSharing.tsx`). Controls a person may not use are hidden
  or read-only.
- **Chats** section (`components/ConversationList.tsx`): chats in no project,
  or in a project this person's list does not have. Starred and archived
  chats show a project badge.
- **Chat header** (`components/Chat.tsx`): a Project picker that assigns,
  moves or removes the conversation (applies from the next run, like the
  model picker).

## Scope & limitations

- Project instructions travel as a prompt prefix, not an ACP system-prompt
  field: ACP `session/prompt` has no system-prompt slot, and the prefix
  keeps the mechanism identical for local and remote runs (and visible in
  the mock harness's echo).
- Project files are capped at 8 per run (oldest first); the panel still
  lists every file. A run that hits the cap runs with the oldest files.
- The transcript does not show which project files/instructions were
  included in a run — the project panel is the record.
- Model selection and working directory remain per-conversation rather than
  per-project.
- Projects do not support templates, external share links, sharing outside the
  workspace, or passing ownership to someone else.
