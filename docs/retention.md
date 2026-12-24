# Conversation retention: cold archival, never deletion

Retention is **off by default**. An org that never sets a window in
Settings → Workspace → Governance keeps every conversation hot forever,
and the daily pass doesn't even visit it.

When an admin does set a window, retention archives and gzip-compresses
conversations that have been inactive longer than that. It never deletes
a chat, an artifact, or a memory — that isn't a configurable option,
it's what the feature is.

## What goes cold, and what doesn't

The compressed payload holds the heavy parts of one conversation:
messages (with their stored [reply steps](reply-timeline.md)),
conversation attachments, checkpoints and their file pre-images, settled queued prompts, finished-run records, and terminal
research runs. Those hot rows are then freed, which is where the space
comes from.

Everything else stays exactly where it was:

- The conversation itself, with its title, device, project, settings,
  and shares. A cold chat still appears in the list (with a
  **compressed** badge) and still matches title search.
- Rich artifacts, their versions, and their org share links. A report
  doesn't stop working, or lose its link, because the chat that
  produced it went quiet.
- Cross-chat memories, including the link back to the chat they came
  from.
- Usage events, because quota accounting has to stay queryable.
- Scheduled tasks and their history, and notifications.

The one thing a cold chat can't do is match message-body search, since
the bodies aren't in the search index while they're compressed. Opening
the chat restores them, and search finds it again from then on.

## Opening a cold chat

There's no restore button to find. Opening, exporting, forking,
attaching to, or prompting a cold conversation restores it losslessly
first — same rows, same order, attachments and checkpoints included.
Scheduled fires and queued prompts go through the same run starter, so a
task bound to a long-quiet chat simply works without anyone opening it.

Merely reading a chat doesn't change its last-updated time, so it won't
jump to the top of the sidebar, and the next daily pass will compress it
again. Sending a prompt does update it, so a chat you're actually using
stays hot.

## When a chat stays hot

The daily pass nominates candidates, then rechecks each one under a row
lock before touching it. A chat is skipped if it was resumed after the
snapshot, if a run is active or still setting up, if a prompt is queued
for it, or if research is running on it. Run starts and archival also
claim a conversation synchronously against each other, so neither can
begin underneath the other; a prompt that arrives mid-archival waits a
moment and then gets the restored chat.

## Backups and deletion

Cold archives live in ordinary tables, chunked so no single row is
large, so hub backups include them and a restore onto another hub
brings them across ready to thaw. Compression adds no new encryption:
messages and attachments were already stored as text in the database,
and this doesn't change who can read it.

Deleting a conversation explicitly is still a real deletion, compressed
copy included. Retention is the thing that never deletes; a person
asking for a chat to be gone gets exactly that.
