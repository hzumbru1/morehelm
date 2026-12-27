# Usage view

The **Usage & quotas** view (**Sidebar → More → Usage & quotas**) answers two different questions:

- **Quota** — "how much of this workspace's monthly token budget is used?"
  (`GET/PUT /api/usage/quota`, see `src/usage-quota.ts`). Org-wide, current
  UTC calendar month, owners/admins set the limit.
- **Breakdown** — "where did the tokens go?" (`GET /api/usage/summary`, see
  `src/usage-summary.ts`). Totals over a selectable range with breakdowns by
  model, device, user and day. This page documents the breakdown.

These are tokens, not currency: MoreHelm does not bill.

## What is actually recorded

One row per `usage` event a harness emits lands in `usage_events`:

| Column | Notes |
| --- | --- |
| `org_id` | Tenant scope for every query. |
| `conversation_id` | Nullable. |
| `input_tokens`, `output_tokens` | The headline numbers; totals are their sum. |
| `cache_read_tokens`, `cache_write_tokens`, `duration_ms`, `ttft_ms` | Recorded and included in summary totals where applicable. |
| `context_used`, `context_size` | The context level at the agent's last report for that run, and the window it measured against (v43, nullable). Levels are never summed; see the meter section below. |
| `created_at` | ISO-8601 UTC; ranges filter on it. |
| `user_id`, `device_id`, `model` | Added in schema v20. Captured from the run state at accounting time — the run path already knows who ran the turn, on which device, with which model. All nullable. |

### The historical-null caveat

Rows written before v20 have `NULL` for `user_id`/`device_id`/`model`.
Aggregations resolve each dimension as
`COALESCE(event value, conversation value)` — the conversation row still
knows its user, device and (current) model — and whatever is still `NULL`
lands in an explicit **`unknown`** bucket in every breakdown. Unattributed
usage is shown, never silently dropped. Note the fallback's one wrinkle: a
pre-v20 row resolved through its conversation reports the conversation's
*current* model, which may differ from the model the turn actually ran with
if the conversation was re-modelled afterwards. Post-v20 rows are exact.

### There is no run count

`usage_events` has no run id: a single run may emit several `usage` events,
so counting rows would not count runs. The summary therefore reports
`eventCount` (usage records) and the UI labels it "usage records". A true
per-run count would need a run id stamped at accounting time.

## API

```
GET /api/usage/summary?days=7|30|90
GET /api/usage/summary?from=<ISO-8601>&to=<ISO-8601>
```

- `days` defaults to 30 and must be one of 7/30/90; the window ends now.
- `from`/`to` must be given together, `from < to`, at most 366 days apart.
  The window is `[from, to)`. Anything malformed is a `400`, never a
  silently widened range.

Response:

```json
{
  "from": "…", "to": "…",
  "scope": "org" | "self",
  "totals": { "inputTokens": 0, "outputTokens": 0, "totalTokens": 0,
              "cacheReadTokens": 0, "cacheWriteTokens": 0, "eventCount": 0 },
  "byModel":  [ { "key": "…", "label": "…", ...totals } ],
  "byDevice": [ { "key": "<device id>", "label": "<device name>", ...totals } ],
  "byUser":   [ { "key": "<user id>", "label": "<user name>", ...totals } ] | null,
  "byDay":    [ { "day": "YYYY-MM-DD", "inputTokens": 0, "outputTokens": 0,
                  "totalTokens": 0, "eventCount": 0 } ]
}
```

Breakdown rows are sorted by total tokens descending. `byDay` days are UTC
calendar days (the stored timestamps are UTC).

## Scope rules

- The org always comes from the session; no parameter selects an org, and
  another org's rows are never included.
- **Owners/admins** of the org get `scope: "org"`: every row in the org,
  including the per-user breakdown.
- **Members** get `scope: "self"`: the SQL itself filters to rows
  attributable to the caller (`COALESCE(event user, conversation user) =
  caller`). Unattributed ("unknown") rows are *not* shown to members — they
  cannot be proven to be the member's. `byUser` is `null` (not an empty
  list) so the absence is explicit. No query parameter can widen this.

## Web

`UsagePanel` keeps its existing quota block and per-conversation/workspace
totals, and gains a **Breakdown** section: a 7/30/90-day range selector, a
totals line, and tables by model / device / user (only rendered when the
API returns it) / day. Each row carries a simple proportional CSS bar
(share of the largest row in that table) — the repo has no charting
library and none was added.

## Cancelled turns

OpenCode reports a turn's token counts only in the prompt response, so
cancelling used to lose them whenever the agent needed more than a
second to unwind. A cancel during an in-flight prompt now gives the
agent up to ten seconds to answer with its usage before the hub kills
it; the cancel request itself still returns immediately, so only the
turn's terminal event waits, and only for a wedged agent. An agent
that never answers, or crashes before reporting, stays uncounted —
the hub won't invent numbers for a quota somebody is measured
against.

## The context meter describes a run, not a conversation

This is the fact everything below follows from, so it goes first. Every run
starts a fresh agent session — `session/new`, then one prompt built from the
new message plus instructions and attachments — and the hub never replays the
transcript into it. There is therefore no such thing as how full a
conversation is. There's how big the last run got, which is still the number
worth having, because it's what a smaller model would have to carry.

Please don't "fix" the meter into a conversation meter by estimating tokens
from transcript length. Character counts aren't tokens, the transcript isn't
what the agent holds, and a confident percentage built on both errors is worse
than an honest unknown. If history replay is ever added, the
meter should be revisited then, with real readings to design against.

**Where the numbers come from.** The agent's `usage_update` carries `used` and
`size`, and the harness now streams each reading as a `context` event for the
live meter while keeping accounting to one `usage` event at the end. Context
is a level rather than a total, so the recorded value is the latest reading,
not the largest: a run that compacted ends smaller than its peak, and a meter
stuck at the moment before the compaction is stuck at exactly the moment it
most needs to move. Token counts still take the largest report, since those
sources are cumulative and arrive out of order. Schema v43 adds
`usage_events.context_size`, nullable, for the window the agent measured
against. `context_used: 0` still means the agent never said, and the API
translates it to null.

Context also left the aggregates. `GET /api/usage` used to sum `context_used`
across runs, which produced a number that grew forever and meant nothing at
any point; it now sends `contextUsed: 0` for shape compatibility, and the
Usage panel doesn't render it. Nothing may sum a level.

**The endpoint.** `GET /api/conversations/:id/context` returns the latest
recorded row's `{ used, size, model, recordedAt }`, all nullable. The latest
row wins even when it reported no context, because serving an older run's
reading as the current one would report stale data. Visibility is the conversation's own gate, so a sharee reading the
transcript can read its meter and a stranger gets the same 404 as for a
conversation that doesn't exist.

**The circle.** The small ring next to the microphone shows the same reading.
Clicking it lists what the last prompt was made of, from the Context Inspector's
snapshot. Those parts are estimates (characters divided by four); "Everything
else" is the reported total minus them, and is left out when the total belongs
to another run. It also says when OpenCode compacts by itself: with default
settings at 85% of the window it was told, or 16,000 tokens before the end if
that comes first (read from OpenCode 2.4.5). When it was not told a size, the
circle says that instead of naming a level.

**The time.** Every prompt (chat, temporary chat, scheduled task, research)
carries one line with the current date, weekday, time and time zone. It uses
the browser's time zone, the task's own for a scheduled task, and the hub's
otherwise, which includes prompts that waited in the offline queue. The line is
listed in the Context Inspector and is never stored in the message.

**Reading it.** The conversation context inspector (under the right Workspace Panel's **Overview** tab and `⋯` → **Context inspector**) clears the live reading as soon as a new
run is submitted (ephemeral chats included), shows live readings during the
run, then refetches the recorded one when the run ends (guarded so a slow
post-run fetch can never clobber a newer run's readings). Recorded readings
say **"last reported run"** with its timestamp, because the endpoint cannot
know whether a later run simply reported nothing. The denominator is the
size the hub read from the model server for that run, then the window the
agent reported (unless it is OpenCode's stand-in of 200,000, see
`docs/providers-models.md`), then the window a probe finds that run's model
loaded at now, and otherwise there isn't one — a numerator alone is
still worth showing, while a percentage invented from a ceiling or a
training window isn't. When the recorded run used a different model than the
one now chosen, the meter names that model rather than quietly adopting the
reading. Unknown renders as plain text, not an empty bar that looks like
zero.

**Switching to a smaller model.** The picker asks before a switch the last
reported run wouldn't have fit, and only on certainty, because a dialog that
cries wolf on unknowns teaches people to click through the real one. A
target loaded too small (`served`) warns; a target with no served window
warns only when the run exceeds a stated `ceiling`; a native training window
is not a hard bound and never triggers a warning on its own; a target that
stated neither `served` nor `ceiling`, or a last run nobody measured, never
warns. The dialog offers "Switch anyway" and "Keep current model", and it
never blocks. Its wording carries the fresh-session fact on purpose, since
switching doesn't truncate a transcript the hub doesn't replay — it changes
how much room the next run gets, and the agent may compact sooner or the
server may refuse a run that size.

## Compaction

The hub advertises `clientCapabilities.session.compaction` at initialize,
because the protocol forbids an agent from sending `compaction_update`
without it, and the installed SDK supports the update in its stable v1 types.
A compaction shows live in the chat while it runs, then lands as a system note
in the transcript, once, in the order things happened. A reply normally
persists as one message at the end of a run, so text streamed before the
compaction flushes as its own segment first, on the run's write chain;
otherwise the note would sit above a reply it happened in the middle of. If
an artifact/markdown fence is open when compaction finishes, the split is
deferred until the fence closes (or the run ends) so a compaction note never
bisects a fenced artifact. Temporary chats get the same note and the same
fence-aware split, in memory only, with the per-run retained transcript cap
staying cumulative across compactions.

Numbers ride along only when context reports actually bracketed the
compaction on both sides. The harness holds a finished compaction for one
beat in case the bracketing report follows, and flushes it before any other
transcript event, so order never pays for the wait. The agent's summary is
nowhere in any of this: chunks are dropped in the harness, the note is the
hub's own words, and a summary the model wrote for itself isn't transcript a
user can trust or edit. That also keeps the sharee redactor simple, since a
context or compaction event is only token counts and a status.

The protocol wiring is verified end to end against a test ACP agent that
requires `clientCapabilities.session.compaction` before sending
`compaction_update` events — covering repeated upserts, dropping agent
summaries, and context levels falling after compaction. Whether a live run
emits a compaction note depends on whether the connected OpenCode version
emits `compaction_update` notifications when compacting.
