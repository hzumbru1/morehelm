# Scheduled tasks

Scheduled tasks are hub-side scheduled prompts: a task stores a prompt,
a target (device, model, project, working directory, plan mode — or one
bound conversation), and a cron schedule in the owner's timezone. The
hub fires the prompt unattended when the schedule comes due, through
exactly the machinery an interactive prompt uses. There is no separate
"scheduled runner": a fire creates (or reuses) a conversation and calls
the chat routes' own run starter, so quota reservation, the device
health gate, the run registry, Mission Control, and the
`run_finished` / `run_failed` / `approval_needed` notifications all
apply unchanged.

Tasks are **personal**: a task belongs to one user in one org, fires
with that user's identity, and is charged to that user's org quota.
Other members of the same org cannot see or manage it (every route is
scoped to the session's org *and* user; foreign ids answer 404).

A task can also be started by a webhook, or run just once at a set time:
see [Outside automation](automation.md).

## Data model (schema v15)

`scheduled_tasks` — one row per task:

| Column | Meaning |
| --- | --- |
| `name`, `prompt` | The task name (also the fresh conversation's title) and the prompt text fired each time. |
| `device_id`, `model`, `cwd`, `plan_mode`, `project_id` | The fresh-conversation target: device, optional ACP model, optional working directory, plan mode, optional project. |
| `conversation_id` | Bound-conversation mode (below); null means fresh. |
| `harness` | `opencode` (or `mock` where the mock harness is enabled). |
| `cron`, `timezone` | Five-field cron expression and the IANA timezone it is evaluated in. |
| `enabled` | Disabled tasks keep their row and history but never fire on schedule (Run now still works). |
| `next_run_at` | The next fire instant (UTC), recomputed after every fire and on schedule edits; null while disabled or when the pattern has no future occurrence. |
| `last_run_at`, `last_outcome`, `last_error` | Snapshot of the most recent fire, for the list view. |

`scheduled_task_runs` — one row per fire (the task's history): fire
time, kind (`scheduled` / `catch_up` / `manual` / `webhook`), status (`running` /
`completed` / `failed` / `cancelled` / `skipped`), the conversation the
fire ran in, and the error when the fire failed before or during start.
A fire's row starts as `running`; its terminal outcome is reconciled
from the durable `finished_runs` row the chat routes write when the run
ends, so history survives restarts and `finished_runs` pruning.

`finished_runs.scheduled_task_name` snapshots the firing task's name
(like notifications do), so Mission Control can tag scheduled runs even
after the task is renamed or deleted.

## Target modes

- **Fresh conversation (default).** Each fire creates a new conversation
  titled with the task's name, carrying the task's device, model,
  project, cwd, and plan-mode settings, created through the normal
  conversation path (device lookup, open-terminal health gate, and cwd
  verification included).
- **Bound conversation.** The task points at one existing conversation
  owned by the task's owner. Fires post the prompt into that
  conversation, which keeps its own device, model, project, cwd, and
  plan settings — the task's stored target fields are ignored. Binding
  someone else's conversation is a 404. If the bound conversation is
  deleted, fires fail visibly with that reason (below) until the task is
  edited or deleted.

## Schedules and timezones

The agent is told the current date and time in the task's timezone.

Schedules are five-field cron expressions, evaluated with
[croner](https://github.com/Hexagon/croner) in the task's stored IANA
timezone. The web UI offers presets — hourly, daily at HH:MM, weekdays,
weekly — that compile to cron via `compileSchedulePreset` in the shared
package; the stored value is always the cron expression, and a raw cron
field is available for anything the presets do not cover.

DST behaviour (pinned by tests in `test/scheduled-tasks.test.ts`):

- A daily 09:00 task in `America/New_York` fires at 09:00 local
  year-round: 14:00Z under EST, 13:00Z under EDT.
- A time that does not exist on spring-forward day (e.g. 02:30 on
  2026-03-08 in New York) fires at the first valid instant after the
  gap (03:00 EDT).
- A time that occurs twice on fall-back day (e.g. 01:30 on 2026-11-01)
  fires **once**, at its first (EDT) occurrence.
- A pattern with no occurrence at all (e.g. `0 0 30 2 *`, February 30)
  is accepted but never fires; its `next_run_at` stays null.

The scheduler ticks every 30 s by default
(`SCHEDULED_TASKS_INTERVAL_MS`; `0` disables it) from `buildApp` when
the entrypoint enables it, and sweeps once shortly after boot.

## Catch-up policy

Fire times are not made up in bursts. After any fire — and on the first
sweep after the hub starts — the task's `next_run_at` is recomputed as
the next occurrence **after now**, however many occurrences were missed
while the hub was down. A sweep therefore fires a due task at most
once; a fire that lands more than two minutes after its scheduled
instant is recorded with kind `catch_up` so the history shows it was a
recovery fire, not an on-time one.

## Failure behaviour

A fire can fail before a run exists: the device was deleted, an
open-terminal device is offline or unhealthy, the org's monthly quota
is exhausted, a concurrent-run quota applies, or the bound conversation
is gone. None of these are silent and none are retried automatically:

- the fire is recorded in the task's history as `failed` with the
  reason, and snapshotted onto the task (`last_outcome` / `last_error`);
- the owner receives a `run_failed` notification ("Scheduled run failed
  — <task name>") through the normal notification plumbing, linked to
  the conversation when one was created;
- the fire is written to the audit log (`scheduled_task.fire`, like
  create/update/delete).

A task whose previous run is still in flight when the next fire comes
due is **skipped** (history status `skipped`, "the previous run of this
task is still in progress") — two runs of one task never overlap. If
the hub restarts mid-run, the orphaned history row is closed out as
`failed` ("the hub restarted while this run was in flight") on the next
sweep instead of blocking the task forever.

## Approvals while unattended

Scheduled runs are unattended, and nothing auto-approves for them. If a
scheduled run hits a permission request, it waits exactly like an
interactive run: the owner gets the usual `approval_needed`
notification and can approve or deny from the notification center or
the conversation, and the run stays blocked until someone answers or
the run is cancelled — the same behaviour as an interactive run left
open at a permission prompt. Plan for this when scheduling prompts that
may ask to write files or run commands: either the task's device/agent
setup avoids permission prompts for the work involved, or someone will
need to answer them.

## API

All routes require a session and are scoped to the caller's org and
user (foreign or unknown ids answer 404):

| Route | Meaning |
| --- | --- |
| `GET /api/scheduled-tasks` | List the caller's tasks (with device/project/conversation display names). |
| `POST /api/scheduled-tasks` | Create. Body: `name`, `prompt`, `deviceId`, `cron`, `timezone`; optional `harness`, `model`, `cwd`, `planMode`, `projectId`, `conversationId`, `enabled`. Without a `model`, the task saves your [default model](providers-models.md#default-models). |
| `GET /api/scheduled-tasks/:id` | One task. |
| `PATCH /api/scheduled-tasks/:id` | Update any field; explicit `null` clears `model`/`cwd`/`projectId`/`conversationId`. Changing the schedule or re-enabling recomputes `next_run_at` from now. |
| `DELETE /api/scheduled-tasks/:id` | Delete the task and its history. |
| `POST /api/scheduled-tasks/:id/run-now` | Fire immediately (kind `manual`) through the same path, enabled or not; returns the recorded run. |
| `GET /api/scheduled-tasks/:id/runs` | Fire history, newest first (`?limit=`, default 50, max 100). |

Validation mirrors conversation creation (the same field parsers):
unknown device/project/conversation references answer 404, an invalid
cron expression or timezone answers 400, and a bound conversation must
belong to the caller and agree with the task's device.
