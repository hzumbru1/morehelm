# Prompt library / slash commands

Saved prompts: reusable composer templates invoked by typing `/name` in
the chat composer. A prompt lives at **user scope** (private to its
owner) or **project scope** (attached to a project), and its body may
contain `{{variable}}` placeholders.

## Data model

Schema version 19 (`apps/server/src/db.ts`):

- `saved_prompts(id, org_id, user_id, project_id, name, body, description,
  created_at, updated_at)` with a CHECK that exactly one of
  `user_id` / `project_id` is set — a row is one scope or the other,
  never both, never neither.
- `name` is the slash-command trigger: 1–64 characters matching
  `[A-Za-z0-9][A-Za-z0-9_-]*` (a single token; no spaces or punctuation
  that would collide with composer syntax). Stored as typed; uniqueness
  is **case-insensitive**.
- Uniqueness scope: per `(org, owner)` for user prompts, per project for
  project prompts — enforced by pre-checks in the routes (409) and by
  two partial unique indexes (`lower(name)`) as the race backstop. The
  same name may exist in different scopes/projects, and a user prompt
  and a project prompt may share a name (in the composer picker, the
  caller's user prompts are listed first).
- `body` ≤ 20,000 characters, `description` ≤ 500 (optional).

Deleting a project deletes its saved prompts (like its files); its
conversations are unassigned as before. Saved prompts are included in
hub backups automatically (the backup format is derived from
`information_schema`, not a hand-maintained table list).

## Scopes and permissions

- **User prompts are private to their owner.** Every user-scope query is
  keyed on `(org_id, user_id)`: another user — including an org admin in
  the same org — cannot list, read, update or delete them; the routes
  answer 404, exactly like scheduled tasks and notifications. They are
  never returned to anyone else by any endpoint, including the combined
  composer read.
- **Project prompts follow the project rules** in `docs/projects.md`:
  any org member may view a project, and projects have no owner/admin
  edit gate (any org member may manage a project), so any org member may
  list, create, update and delete a project's prompts. A project in
  another org is indistinguishable from a missing one (404).

Audit: `saved_prompt.create` / `saved_prompt.update` /
`saved_prompt.delete`, with the name and scope (and project id) in the
metadata — never the body.

## API

`apps/server/src/routes/prompts.ts`:

- `GET /api/prompts` → own user prompts; `POST /api/prompts
  {name, body, description?}`; `PATCH /api/prompts/:id` (any of
  `name`/`body`/`description`; `null` or `''` clears the description);
  `DELETE /api/prompts/:id`.
- `GET /api/projects/:id/prompts`; `POST /api/projects/:id/prompts`;
  `PATCH /api/projects/:id/prompts/:promptId`;
  `DELETE /api/projects/:id/prompts/:promptId`.
- `GET /api/conversations/:id/available-prompts` → `{ prompts }`: the
  one list the composer needs — the caller's own user prompts plus, when
  the conversation belongs to a project, that project's prompts
  (user prompts first, then project prompts, each name-sorted). The
  conversation lookup is org-scoped: a foreign conversation is a 404,
  and another user's prompts are never included.

Duplicate names are a 409; invalid names/bodies are a 400; unknown or
foreign ids are a 404; anonymous calls are a 401.

## Composer behaviour (web)

In `apps/web/src/components/Chat.tsx`, backed by the pure helpers in
`packages/shared/src/prompts.ts` (`slashCommandQuery`,
`filterSavedPrompts`, placeholder helpers):

- **Trigger:** the picker opens only while the *entire* composer draft
  is `/` followed by name characters (`[A-Za-z0-9_-]`) — the `/` must be
  the first character of the input, and typing a space, a newline, or
  any other character closes the picker and makes the draft ordinary
  text. (Chosen over "after whitespace anywhere" so a `/` typed
  mid-sentence — a path, a fraction — never hijacks the composer.)
- The list is filtered by case-insensitive substring match on the name
  and shows each prompt's name, description, and a scope badge
  (`Mine` / `Project`).
- **Keyboard:** ↑/↓ move the highlight, Enter or Tab inserts the
  highlighted prompt, Escape dismisses the picker for that exact draft
  (typing more reopens it). Mouse click also inserts. This mirrors the
  composer's existing Enter-to-send handling, which the picker
  intercepts only while it is open.
- Selecting a prompt **replaces** the draft with the prompt body.
  Sending afterwards is exactly a normal send.

### Placeholders

Body placeholders are `{{name}}` (letters/digits/underscores/spaces
inside the braces; unclosed or empty braces are literal text). The
shipped behaviour is **insert-and-select**: after insertion, the first
placeholder (braces included) is selected in the textarea so the user
types over it; remaining placeholders stay in place and can be clicked
or tabbed to and typed over the same way. No fill-in popover is shown.
The shared helpers also expose full substitution
(`substitutePromptPlaceholders`, which leaves unsupplied placeholders
verbatim) for future use; the composer does not substitute today — what
the user sees in the composer is exactly what is sent.

## Management UI

- **User prompts:** Account panel → "My prompts"
  (`apps/web/src/components/Account.tsx`).
- **Project prompts:** the expanded project view → "Project prompts"
  (`apps/web/src/components/Projects.tsx`).

Both use the shared `SavedPromptManager`
(`apps/web/src/components/SavedPrompts.tsx`): list, create form,
inline edit form, two-step delete, with server validation errors
(duplicate name, bad name syntax, length limits) surfaced verbatim.

## Tests

`apps/server/test/prompts.test.ts`: user CRUD + validation +
case-insensitive uniqueness, same-org privacy (including an admin),
project visibility/edit gating and cross-org 404s, per-project
uniqueness, project deletion removing prompts, the combined
available-prompts read (grouped/ungrouped, no leaks), and unit tests
for the shared placeholder/slash/filter helpers.

## Deferred

- No fill-in popover for placeholders (insert-and-select shipped
  instead); `substitutePromptPlaceholders` is ready if it is wanted.
- No prompt sharing links, cross-org prompts, or per-prompt usage
  counts.
