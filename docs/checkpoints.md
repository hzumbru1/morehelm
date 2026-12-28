# Checkpoints / rewind

Per-conversation checkpoints of the working directory, so a user can roll
back a run's file changes. One checkpoint is created per run; rewinding to
a checkpoint restores the working directory to the state it had when that
run started — undoing that run and every later one — and flags the undone
runs' messages in the transcript.

Implementation: `apps/server/src/checkpoints.ts` (capture, storage,
rewind), `apps/server/src/routes/checkpoints.ts` (API), capture wiring in
`apps/server/src/routes/chat.ts`, timeline UI in
`apps/web/src/components/Chat.tsx`. Schema version 17 (`checkpoints`,
`checkpoint_files`, and `messages.rewound`).

## Design

A checkpoint is a set of per-file **pre-images**: for every file a run
modifies or deletes, the file's content *before* the run's first change to
it; for every file a run creates, the proven fact that it did not exist.
Pre-images live hub-side in `checkpoint_files.preimage_base64` (base64
TEXT, the same convention as `chat_attachments`). They are never returned
by any API — the list endpoint reports only path, kind
(`modified` / `created` / `deleted`), whether a usable pre-image was
captured, and the reason when it wasn't — and they are never logged.

### Capture points

The hub learns about an agent's file changes from two event kinds —
`tool.call` stream events and `session/request_permission` requests —
which the chat routes hand to the run's `CheckpointTracker`
(`observe(tool, args)`). It handles:

- `edit` (`{path, oldString, newString}`) and `write`
  (`{path, content}`): an entry for the target file. Existing file →
  `modified` with its full pre-image; missing file → `created` (proven
  absence). The first observation of a path wins — a run's `tool.call`
  and its `permission.request` for the same edit collapse into one
  entry, and a second edit of the same file in the same run keeps the
  first pre-image, which is the one a rewind needs.
- `patch` (`{patchText}`): the `*** Add File:` / `*** Update File:` /
  `*** Delete File:` headers are parsed and each named file is captured
  the same way. `*** Move to:` renames are not parsed (see Limitations).

A pre-image is only worth storing if it predates the edit, and the
observation points alone cannot guarantee that: OpenCode announces a
tool call with an *empty* `rawInput` and only sends the arguments in a
later `tool_call_update` that effectively races the tool's own
execution, so a read issued at observation time can return the file's
new content. The primary
pre-image source is therefore a **run-start snapshot**: before the
harness starts, the hub walks the conversation's working directory
through the device files API and records file contents (bounded by the
checkpoint caps plus walk limits; `.git` is skipped — git changes are
reconciled separately). When the snapshot decides a path — content
recorded, or proven absence on a complete walk (the nearest listed
directory has no entry leading to the path, so a path outside the root
or through a link proves nothing) — it wins. Anything it
does not cover (files beyond the caps, trees too large to walk fully)
falls back to a read at observation time, which is exact for agents
that report calls ahead of execution and degrades honestly otherwise.

Capture reads run on the run's dedicated checkpoint queue — never
behind transcript persistence, which can lag a streaming run by
seconds — in event order, and the checkpoint is finalized when the run
finishes. Capture can never break a run: every failure — unreachable
device, unreadable file, cap exceeded — degrades to an
*uncheckpointed* entry (path + reason), and a failure to create the
checkpoint row at all just leaves the run uncheckpointed.

Two kinds of device expose the file access capture needs.
`open-terminal` devices are read through their files API
(`GET /files/read`). A `local` device's runs execute in the hub process
itself, so its file access is the hub's own filesystem. The workspace
is the conversation's working directory when it carries one — a
directory on the hub's own filesystem, verified to exist when the
conversation is created or changed — and the hub's working directory
when it does not: the snapshot walks it, capture reads from it,
reconciliation runs `git status` in it, and a rewind writes back into
it. Every local operation is jailed to that
root, lexically and by real path, so `..` segments and symlinks cannot
carry a read, write, or delete outside it; a path that escapes degrades
to an uncheckpointed entry on capture and a not-restored report on
rewind, exactly like an unreadable device file. Runs on an
open-terminal conversation with no working directory (`cwd` unset)
still resolve absolute tool paths; relative ones are resolved against
the conversation's `cwd` exactly the way the diff view resolves them,
and git reconciliation (below) is skipped because the workspace root
is unknown.

### Post-run reconciliation (git)

At run start the hub snapshots the working directory's git status
(`GET /git/status` through a device's API, or `git status` run by the
hub itself for a local device); at run end it snapshots again. A file whose git status
*appeared or changed* across the run, and that no observed tool call
recorded, changed through an unobserved path — a shell command, a build
step, a subprocess. It is recorded as a **post-hoc** uncheckpointed entry
(`capture = 'posthoc'`): the name is known, but there is no pre-image.
Open Terminal cannot return a file's pre-run content after the fact (its
`git/show` serves commit diffs, not file contents), so even a file that
was tracked and clean before the run cannot be given a pre-image this
way — reconciliation exists so these changes are *visible and reported*,
not silently missing. Files that were already dirty with the same status
before the run are skipped: their dirt predates the run. Reconciliation
is skipped entirely when either snapshot is unavailable or the directory
is not a git repository.

### Caps

Concrete, per checkpoint:

| Cap | Value | Effect when exceeded |
| --- | --- | --- |
| Per-file pre-image | 256 KiB (262,144 bytes) | That file is uncheckpointed (`per-file checkpoint cap`); the run continues |
| Total pre-images | 2 MiB (2,097,152 bytes) | Further files are uncheckpointed (`checkpoint size cap`) |
| Files recorded | 200 | Further files are counted in one overflow entry, not recorded individually |

Two device-side limits interact: Open Terminal's read endpoint refuses
files over 1 MiB — the local filesystem access mirrors the same 1 MiB
read limit — and non-text (binary) files cannot be read as UTF-8 at
all. Both become uncheckpointed entries with the reason recorded, never a
failed run.

## Rewind semantics

`POST /api/conversations/:id/checkpoints/:checkpointId/rewind`:

- Tenancy: the conversation is loaded org-scoped and the checkpoint must
  belong to that conversation, that org, and the conversation's current
  device. Anything else is a 404 — a foreign checkpoint is
  indistinguishable from a missing one.
- A live run on the conversation is a 409: rewinding files under a
  running agent would race its writes.
- The affected set is the target checkpoint and every later checkpoint of
  the conversation. **Rewinding to checkpoint N undoes runs N..latest.**
- Per affected file, the *earliest* entry decides (later entries describe
  states after earlier undone changes, so their pre-images are never
  substituted):
  - captured pre-image → written back through the device's file access
    (`POST /files/write` on an Open Terminal device, a jailed
    filesystem write on a local one; this also resurrects files the
    runs deleted);
  - proven absence (the file was created by an undone run) → removed
    through the same access (`DELETE /files/delete`, or a jailed
    unlink locally; already-gone counts as success);
  - uncheckpointed → reported in `notRestored` with its reason, and the
    file is left exactly as it is.
- File operations run per file and failures are collected, not fatal: the
  result (`{restored, deleted, notRestored, messagesRewound}`) names
  every affected file in exactly one bucket. A rewind is never a silent
  partial success. The action is audited (`checkpoint.rewind`, counts
  only — never file contents or paths in the audit metadata beyond the
  checkpoint/conversation ids).
- Messages: every message after the target run's prompt (the checkpoint's
  `user_message_id` anchor) is flagged `rewound = 1`; messages at or
  before it are un-flagged, so the flag always describes the current
  rewind point and a later rewind to a newer checkpoint un-strikes the
  messages in between. Messages are **never hard-deleted**: the UI renders
  them struck through and dimmed with a `rewound` badge, and the next
  prompt simply continues the conversation from the rewound point. (The
  agent's own session history is not rewound — checkpoints cover files
  and the hub's transcript flags, not the agent's internal context.)
- The target checkpoint is stamped `rewound_at` (cleared on the
  conversation's other checkpoints) so the timeline can show where the
  conversation was last rewound to.

`GET /api/conversations/:id/checkpoints` lists checkpoints oldest first,
each with its summary counts (modified / created / deleted /
uncheckpointed) and per-file entries.

## UI

The Chat timeline renders a checkpoint entry right after the user message
that started its run: timestamp, change counts, any uncheckpointed count,
an expandable file list (each uncheckpointed file shows its reason), and
a **Rewind** button. Rewind is two-step: the first click arms the entry
("Undo this run and every later run's file changes?") with Confirm /
Cancel; confirming calls the API and shows the full result — restored and
removed counts plus every not-restored file with its reason. Rewound
messages render struck and dimmed. The button is disabled while a run is
live (the server also refuses with 409).

## Coverage and limitations — the honest list

What checkpoints **do** capture, on an open-terminal or local device:

- Files changed through the agent's `edit`, `write`, and `patch` tools,
  with full pre-images read before the change is applied, subject to the
  caps above.

What they do **not** capture:

- **Shell-made changes.** Files written by `bash` / terminal commands or
  subprocesses (code generators, `sed -i`, build outputs) never pass an
  observation point. When git status is available they appear after the
  run as post-hoc uncheckpointed entries — visible, named, and reported
  as not-restored by a rewind — but their pre-run content is
  unrecoverable through the device API, so a rewind cannot restore them.
  In a non-git working directory they are not even named.
- **Local devices run in the hub's working directory — unless a
  working directory is chosen.** A local conversation may set a `cwd`
  (an existing directory on the hub's own filesystem); its runs then
  execute there, and that directory is the checkpoint workspace.
  Without one, its runs execute in the hub process's own working
  directory, and that directory is the workspace. The snapshot walk's
  bounds apply to it as to any workspace (a very large hub directory
  yields a partial snapshot and observation-time reads, like an
  oversized device tree). Files outside that directory are outside
  the jail — a tool call naming one is recorded uncheckpointed, and a
  rewind never touches it.
- **Binary and oversized files** (see Caps), and files the device read
  endpoint truncates or refuses.
- **Renames** (`*** Move to:` in a patch, `mv` in a shell): the source
  path's pre-image is not recorded. A renamed-away file shows up, at
  best, as a git post-hoc entry.
- **Changes made outside a run** (the user editing files between runs,
  another tool, a scheduled process): checkpoints only span their own
  run. A rewind writes back the pre-image regardless of what changed
  since — rewinding over later manual edits is possible and is the
  user's explicit choice via the two-step confirm.
- **The race at the observation edge.** Pre-images are read when the hub
  observes the tool call, before it relays any permission answer. For
  tool calls an agent executes without a permission round-trip
  (auto-approved), the read races the agent's own write; an agent that
  writes in the same instant could leave the checkpoint holding the
  post-change content. In practice the ACP `tool_call` report precedes
  execution and the read is a local device call, but the guarantee is
  best-effort, not transactional.
- **Directory structure.** Empty directories created or removed by a run
  are not tracked; only files are.
- **The agent's context.** Rewinding flags hub messages and restores
  files; it does not (and cannot) rewind the agent's internal session
  state. The next run starts a fresh ACP session, as every run does.

## Tests

`apps/server/test/checkpoints.test.ts`: tracker capture bookkeeping
(modify/create/delete, dedupe, per-file and total caps, no-files-API
devices, git reconciliation), the list endpoint's shape (including that
pre-image content never appears in it), a full rewind (restore modified,
resurrect deleted, remove created, undo later checkpoints, message
flags, flag recomputation on a second rewind), uncheckpointed reporting,
cross-org 404s, the live-run 409, checkpoint creation/finalization
through a real mock-harness run, and the local filesystem access
(round-trips, jail enforcement including symlink escapes, listing,
`git status`, snapshot parity). `apps/server/test/checkpoints-local.test.ts`:
the end-to-end local-device path — a local device's checkpoint access
captures real pre-images from the hub's filesystem and the rewind route
restores the files on disk.

## The card under a reply

When a reply changes files, a card under it shows how many files and
lines changed, with two actions for the chat's creator:

- **Review** shows each file before and after the reply.
- **Undo** puts back this reply's files only, after you confirm. A file
  the reply created is deleted. Your messages stay as they are.

This is separate from **Rewind**, which also undoes every later reply
and marks the messages as rewound.

**Later changes.** If a file changed after the reply (you, another
reply, or anything else), Undo says so and lets you keep those changes
or overwrite them. The hub checks again when you confirm, and leaves
alone any newly changed file you were not told about.

**Other chats.** Undo waits while another of your chats is running in
the same folder. If one changed a file while this reply was running,
Undo treats it like a later change and asks first. Chats of other
people who share the device are not checked this way.

**What it cannot do.** Files changed by shell commands, and files with
no saved copy (too large, not text, or a device without a files API),
cannot be undone; the card and the undo result name them. Line counts
are left out when they cannot be measured. To show the card, the hub
saves what the reply left in each file, under the same size limits as
the copy from before. Replies from before this feature have no card.
An edit you make by hand while the reply is still running cannot be
told apart from the reply's own.

**API** (creator only): `GET /api/conversations/:id/checkpoints/:checkpointId/changes`
and `POST .../undo` with `{ "overwrite": ["/path"] }`.
