# Prompt queue (offline and busy)

Prompts sent to an **existing** conversation whose device is currently
offline/unhealthy are queued instead of failing, and run automatically
when the device comes back.

## Behavior summary

- **Conversation creation fails fast.** Creating a conversation on an
  `open-terminal` device whose OpenCode agent is unavailable returns 400 at
  creation time (see [`docs/remote-execution.md`](remote-execution.md)).
- **Prompts to an existing conversation queue when offline.** When the
  device is unhealthy at send time, the prompt is stored in the offline
  queue and the send succeeds as "queued".
- **Scheduled tasks fail visibly.** Scheduled fires call `startRun` directly
  rather than the prompt route, so a fire targeting a down device fails
  visibly and is recorded on the task instead of being silently queued.

## When a prompt queues

`POST /api/conversations/:id/prompt` (the normal send endpoint):

1. The conversation is resolved org-scoped as always (another org's
   conversation is a 404).
2. If a run is already active for the conversation, the send is a 409
   unless the body carries `whileBusy: "queue"` (the web composer does),
   in which case it queues behind the reply. See below.
3. The hub checks the conversation's device health with the same cached
   agent-health probe that backs conversation creation and
   `GET /api/devices/:deviceId/health` (60 s cache, 15 s probe timeout;
   see `src/device/agent-health.ts`). A health verdict exists only for
   `opencode` conversations on `open-terminal` devices. The mock
   harness, local devices, a missing device and an unparseable device
   config have no verdict and keep their exact previous send behaviour.
4. Healthy (or no verdict): the run starts immediately through the
   normal path — no queue hop. The response is the usual
   `202 { ok: true, queued: false, conversationId, messageId }`.
5. Unhealthy: the prompt is validated exactly as a normal send (text or
   attachments required; attachment ids must belong to the
   conversation, else 404), stored, and the response is
   `202 { ok: true, queued: true, conversationId, queuedPrompt }`.

Callers can opt out per send with `queueIfOffline: false` in the prompt
body (a non-boolean value is a 400). The web UI uses the default, so a
send to a down device surfaces as a queued prompt, never an error toast.

### Stored payload

`queued_prompts` (schema v18) stores one row per queued prompt: org,
conversation, queuing user, device, the prompt **text** and
**attachment ids** (the payload a normal send accepts), status,
enqueue time, expiry time and resolution time. Model, working
directory and plan mode are *not* snapshotted: they are the
conversation's stored settings and apply at drain time, exactly like a
scheduled fire into a bound conversation. Project instructions/files
likewise resolve at drain time through the normal run path.

## Queue semantics

- **Per-conversation FIFO.** Items for one conversation run oldest
  first (enqueue timestamp, then insertion order for same-millisecond
  enqueues).
- **Expiry: 24 hours from enqueue.** An item that is still queued at
  its expiry is marked `expired` and is *not* silently dropped:
  - the queue list keeps the item with status `expired`;
  - a system message is inserted into the conversation ("Queued prompt
    expired after 24 hours and was not sent…");
  - the owner gets a `run_failed` notification.
  Expiry is applied by the drain sweep and opportunistically by the
  queue list endpoint, so the list is truthful even between sweeps.
- **Cancellation.** `DELETE /api/conversations/:id/queued-prompts/:queueId`
  cancels a still-queued item. Only the user who queued it, or an org
  owner/admin, may cancel (any other org member gets 403; another org
  gets 404 with the conversation). Cancelling deletes the row; the
  response returns the removed item with status `cancelled`. Until the
  delete, the item is visible in the list with status `queued`.
  Cancelling an already-resolved item (expired/failed/started) is a
  409.
- **Listing.** `GET /api/conversations/:id/queued-prompts` returns the
  conversation's visible items, oldest first: `queued`, plus the
  terminal records a user should see (`expired`, `failed`). `started`
  items leave the list — the run's own user message replaces them in
  the transcript. The list is server-side state, so queued prompts
  survive a page reload.

## Behind a running reply

A queued prompt goes out as the next turn as soon as the reply ends (the
drain runs for that conversation then, without waiting for the scheduler).

- **Stop pauses the queue.** Cancelling a run marks the conversation's
  `queued` items `paused`; nothing is sent until the person asks. Paused
  items expire after 24 h like any other.
- **Send now.** `POST /api/conversations/:id/queued-prompts/:queueId/send`
  (creator only) resumes the queue with that item first. If a reply is
  running it is stopped first: ACP has no way to add input to a running
  `session/prompt`, so there is no mid-turn steering, and the button reads
  **Stop and send now**.
- Per-send `effort` and `responseStyle` are not stored; a queued turn uses
  the defaults.
- Temporary chats have no queue.

## Drain loop

`startOfflineQueueScheduler` (src/offline-queue.ts) follows the
scheduled-task scheduler's pattern: an interval loop (default 30 s,
`OFFLINE_QUEUE_INTERVAL_MS`, `0` disables) plus a boot sweep ~1 s after
start, non-overlapping ticks, unref'd timers, started only from the
real entrypoint path (`buildApp` with `offlineQueueScheduler: true`,
set by `src/index.ts`). Tests drive `drainQueuedPrompts` directly.

Each sweep:

1. Expires due items (above).
2. Groups queued items by conversation, oldest first. Per conversation:
   - if the run registry has a live run for the conversation, skip it
     this tick (one run at a time per conversation);
   - re-check device health (the same cached probe); still unhealthy →
     skip;
   - start the **oldest** item through the chat routes' `startRun` —
     the exact path interactive and scheduled prompts use, so quota
     reservation, the run registry, Mission Control, checkpoints and
     run notifications all apply unchanged — and mark it `started`.
   - At most one start per conversation per sweep; the next item waits
     for a later tick, which also keeps one-run-at-a-time when a run
     outlives a sweep. Because health is cached for 60 s, a recovered
     device can take up to ~90 s to drain (one cache TTL + one tick).

### Quota at drain time

Quota is enforced by `startRun` at drain time, not at enqueue time (a
queued prompt reserves nothing). If the start is refused with 429
(monthly quota exhausted) or 409 (a run is already active, or the
finite-quota org already has an active run), the item **stays queued**
and is retried on a later tick at the normal cadence — it is never
dropped for quota, and the sweep does not spin. Any other start failure
is permanent (device deleted/config broken, attachment gone): the item
is marked `failed` with the reason, stays visible in the queue list,
and a system message in the conversation says a queued prompt could
not be sent.

## UI

In the chat view, queued items render in the transcript as pending
user messages:

- `queued` and `paused`: a badge saying what it is waiting for, with
  **Send now** (**Stop and send now** during a reply) and **Remove**;
- `expired`: an "Expired — not sent" badge;
- `failed`: a "Could not send — \<reason\>" badge.

Sending while the device is down appends the queued item (from the
send response) instead of starting a stream or showing an error; the
list is re-fetched with the conversation on load and after each run
finishes, so a drained item is replaced by its real run messages.

## Audit

Enqueue writes `chat.prompt_queued`; cancel writes
`chat.prompt_queue_cancel`. The drain's runs write the usual
`chat.prompt` audit rows through `startRun`.
