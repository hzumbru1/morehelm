# Reply timeline: what a run did, in order

An agent turn is rarely one block of text. It thinks, reads a file, says
something, edits, and says something else. Overseeker keeps that order: the
chat shows text, thinking and tool steps where they happened, both while the
reply streams and after a reload.

## How it is built

`packages/shared/src/message-parts.ts` holds one pure reducer that folds
stream events into an ordered list of parts (`text`, `thinking`, `tool`,
`omitted`). The hub runs it to save the reply and the web app runs it to draw
the live one, so the two agree.

- The text parts, joined, are exactly `messages.content`. Search, export,
  forks, artifacts, titles and context still read `content` alone.
- A step reported while an artifact fence is open is placed after that
  artifact, because splitting the fence would break the artifact card.
- A result goes to the call it answers, even when a compaction note has split
  the reply in between.
- An approval card is not a part. It is shown at the end of the live reply,
  which is the point the run is waiting at.

## What is stored

The steps live in `messages.parts_json` (schema v60) and are returned as
`parts` by `GET /api/conversations/:id/messages`. The column is empty for
replies without steps and for messages saved before v60; those render from
their text, as before.

A run that is stopped, fails, or only runs tools keeps its steps too. When it
wrote no text, its message has empty `content`: it shows in the chat, and is
left out of the Markdown export.

Desktop and browser steps keep only their name and outcome. What the agent
typed or saw there is never stored, not even for the owner, because it can be a
password. The owner sees it while the run is live, and not after a reload.

Other steps include tool arguments and results, so they can hold whatever the
agent read or ran. They sit in the database like message text and checkpoint
pre-images do: not separately encrypted, included in backups, compressed by
retention, and deleted with the message or conversation. They are never
written to audit events or logs.

Limits, so that one noisy tool can't fill the database:

| Limit | Value |
| --- | --- |
| One argument object, result or thinking block | 32,000 characters |
| All steps of one message | 400,000 characters |
| Steps of one message | 500 (later ones are counted, not kept) |

Images, screenshots and other binary data are replaced by a short marker.
Anything shortened is flagged, and the chat says so in the step.

Temporary chats save nothing. Their steps are visible until the tab reloads.

## Shared chats and forks

Someone the chat is shared with sees the same stored steps as the owner, file
contents and command output included. During a live run they also get desktop
and browser steps without arguments or result (see
[computer-use-approvals.md](computer-use-approvals.md)). The same rule is
applied again when stored steps are read or forked, as a second safeguard.

## Tests

`apps/server/test/message-parts.test.ts` covers the reducer, limits and
redaction; `apps/server/test/reply-timeline.test.ts` covers runs through the
real routes, including sharing, forks, branches, archival and backup.
