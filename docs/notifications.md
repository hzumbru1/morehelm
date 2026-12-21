# Mission Control + Notifications

The hub-level view of live agent activity, and the notification system that
tells a run's owner when a run finishes, fails, or needs an approval —
in-app, by Web Push, and as desktop OS notifications.

## Mission Control

`GET /api/activity` returns one feed for the signed-in user across **every
org they belong to** (membership is the tenancy filter; there is no
org parameter to get wrong):

- `live` — current runs, sourced from the in-memory **run registry**
  (`apps/server/src/runs.ts`). The chat routes register a descriptor when a
  run starts and unregister it when it finishes; the descriptor's accessors
  close over the real `RunState`, so Mission Control reads the same state
  the chat machinery drives — there is no parallel tracking table to drift.
  Status is derived: `waiting_approval` when at least one ACP permission
  request is unanswered, else `finishing` once the run's terminal event
  arrived, else `running`.
- `recent` — finished runs from the last 24 h, from the durable
  `finished_runs` table (written once per run as it finishes), with the
  outcome (`completed` / `failed` / `cancelled`) and names joined at read
  time. Rows are pruned opportunistically after 7 days.

The web view (left sidebar → **More → Mission Control**) groups live runs by device,
polls every 5 s, highlights waiting-on-approval rows, and deep-links each
row into its conversation. Live runs do not survive a hub restart (they are
in-flight process state); finished history does.

## Notifications

Schema version 14 (`apps/server/src/db.ts`) adds:

- `notifications(id, user_id, org_id, type, title, body, conversation_id,
  data_json, read_at, resolved_at, created_at)` — per-user rows; the three
  types are `run_finished`, `run_failed`, `approval_needed`. Only the run's
  owner is notified. A cancelled run creates no notification (the canceller
  already knows).
- `notification_preferences(user_id, run_finished, run_failed,
  approval_needed, push_enabled, updated_at)` — one row per user; an absent
  row means the defaults: all three events on, push off.
- `push_subscriptions(id, user_id, endpoint UNIQUE, subscription_json, …)` —
  one row per browser subscription.
- `finished_runs(…)` — see Mission Control above.

The chat routes create notifications at the two moments a run needs or
leaves its owner: a `permission.request` event creates `approval_needed`
(chained into the run's serialized write queue, so it lands in event
order), and run finish creates `run_finished` / `run_failed`. Creation
honours the per-event preference; failures are logged, never fatal to the
run.

The web bell (app chrome) polls `GET /api/notifications` every 30 s, shows
the unread count, and offers mark-read (single + all) and deep links.

### Approval actions

An `approval_needed` notification stores in `data_json` the permission's
request id, tool, and offered options, plus the allow-once / reject option
ids picked with the same heuristics the chat UI uses (explicit
once/allow-once, else a non-always allow, else first; reject/deny by id or
label, else last).

`POST /api/notifications/:id/act { decision: 'approve' | 'deny' }` answers
through `RunRegistry.answerPermission`, which is the chat route's own
closure: drop the request from the run's pending set, call the harness
run's `respondPermission`, and resolve the notification. There is no second
approval path. Answering through any surface (chat pane, notification,
another client) resolves the notification (`resolved_at`), as does the run
ending; acting on a stale approval answers **409** and resolves it, so the
buttons disappear on refetch instead of erroring forever.

### Preferences

`GET`/`PUT /api/notifications/preferences`, surfaced in **Account →
Notifications**: three per-event toggles plus the push master switch.
Preferences are per user, not per org.

## Web Push (PWA)

The hub holds a VAPID keypair, resolved in this order
(`apps/server/src/notifications.ts`):

1. the stored pair — public key in the `vapid` instance setting, private
   key sealed (AES-256-GCM under `INSTANCE_SECRET_KEY`) in
   `vapid.privateKey`;
2. the `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` environment pair;
3. a pair generated on first use and stored as in (1) — only when
   `INSTANCE_SECRET_KEY` is configured, because an unstored private key
   would orphan every subscription on restart.

With none available, push is disabled and
`GET /api/notifications/push/public-key` reports `enabled: false` (the
in-app center is unaffected). The subject is `VAPID_SUBJECT` when set,
else derived from `PUBLIC_URL` (an https origin verbatim; an http origin
becomes `mailto:overseeker@<host>`, because web-push accepts only an
https: URL or a mailto: as the subject), else
`mailto:overseeker@localhost`. The private key is never returned by any
API and never committed.

Opt-in is per browser: Account → Notifications → **Subscribe this browser**
asks the browser permission, subscribes with the public key, and stores the
subscription (`POST /api/notifications/push/subscriptions`); subscribing
also turns the push master switch on. Push only ever follows a created
in-app notification and only when the user's `pushEnabled` preference is
on. The payload is `{ title, body, type, notificationId, url }` with
`url = /?c=<conversationId>`; the service worker's `push` handler shows it
and `notificationclick` focuses an open app window and navigates it to the
deep link (or opens a new window). Subscriptions whose push service
answers 404/410 are deleted (permanent: never retried); other send
errors are treated as transient and retried with bounded backoff
(3 attempts, 250 ms doubling) before being logged, with the
subscription kept. Push failures never reach the run path.

## Desktop shell

When the Tauri app runs with a hub configured, a poller
(`apps/desktop/src-tauri/src/notify.rs`) fetches unread notifications every
30 s with the **keychain session token** (native sign-in) and surfaces new
ones as OS notifications via `tauri-plugin-notification`. The first poll
only seeds the seen set. On macOS, activating the app (dock icon /
notification click → `RunEvent::Reopen`) shows and focuses the main window
and navigates it to the newest notification's `?c=` deep link.

Known limit: sessions that exist only in the webview cookie store — the
"continue without signing in" path and OIDC hand-offs — cannot be read by
the shell, so those users get in-app + push notifications but no OS ones.

## Operator verification notes

- **Web Push delivery:** Verify push subscription, delivery, and
  click-through in a real browser/PWA over HTTPS with a reachable
  `PUBLIC_URL` (headless test environments do not provide a push service).
- **Desktop OS notifications:** Verify OS notification display and click
  focus/deep-linking in a logged-in desktop GUI session (see the desktop GUI
  checklist in [`docs/desktop-shell.md`](desktop-shell.md)).
