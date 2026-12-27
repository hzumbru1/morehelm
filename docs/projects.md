# Projects

Projects group conversations with custom instructions and shared files, synced
via the hub and org-scoped.

## What a project is

A project groups conversations and carries:

- a **name** and an optional **description**;
- **custom instructions** — system-prompt-style guidance applied to every
  run of every conversation in the project;
- **files** — project-level attachments, shared as context with every
  conversation in the project.

Any org member may create, edit and delete projects (the same members may
prompt in them); there is no owner/admin gate. Deleting a project unassigns
its conversations — they are kept and become ungrouped — and deletes its
project attachments. It never deletes conversations.

## Data model

Schema version 11 (`apps/server/src/db.ts`):

- `projects(id, org_id, name, description, instructions, created_at, updated_at)`.
- `conversations.project_id` (nullable; NULL = ungrouped, behaves exactly as
  before).
- `chat_attachments.project_id` (nullable) and `conversation_id` became
  nullable, with a scope check that exactly one of the two is set — an
  attachment belongs to one conversation or one project, never both, never
  neither. Project attachments reuse the conversation-attachment storage
  (bytes as base64 TEXT), limits and magic-byte checks.

## API

`apps/server/src/routes/projects.ts`:

- `GET /api/projects` → `Project[]`, with `conversationCount` /
  `attachmentCount`; `POST /api/projects {name, description?, instructions?}`
  (name ≤ 200 chars, description ≤ 2,000, instructions ≤ 20,000);
- `GET /api/projects/:id`, `PATCH /api/projects/:id` (any of
  `name`/`description`/`instructions`; `null` or `''` clears a
  description/instructions value), `DELETE /api/projects/:id`;
- `GET /api/projects/:id/conversations` → the project's conversations;
- `POST /api/projects/:id/attachments`, `GET …/attachments`,
  `GET …/attachments/:attachmentId`, `DELETE …/attachments/:attachmentId` —
  the same upload rules and shapes as conversation attachments, scoped to
  the project instead. Project attachments are never referenced by a
  message, so deleting one needs no transcript guard.

Unknown/foreign projects are 404, like unknown/foreign conversations.
Audit: `project.create` / `project.update` / `project.delete` (names and
counts only — never instructions or file contents). Conversation assignment
is audited as `conversation.update` with the `projectId`.

Conversations: `POST /api/conversations` accepts an optional `projectId`
(unknown/foreign = 404); `PATCH /api/conversations/:id` accepts
`projectId` (an id to assign/move, `null` to remove) alongside
`model`/`cwd`/`planMode`.

## How project context reaches the agent

In `POST /api/conversations/:id/prompt` (`routes/chat.ts`), before quota
or the user message is stored:

1. The conversation's project (if any) is loaded org-scoped. A missing row
   degrades to "no project" rather than failing the turn (delete unassigns
   first, so this should not happen through the API).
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
  project, click a project to show its chats, and **Open** its page.
- **Project page** (same file): edit and delete the project, edit custom
  instructions, attach/list/download/delete project files, and view its
  chats. Delete is two-step, like devices.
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
- Projects are org-scoped and do not support templates, external share links,
  or cross-org sharing.
