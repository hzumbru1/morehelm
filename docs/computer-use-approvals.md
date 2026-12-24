# Computer-use approvals

The hub asks the device's owner before an agent acts on their desktop. That
sounds like a small thing to have to write down, so it's worth being clear
about what came before: the chat's permission card only ever rendered
requests the harness raised, which meant whether anyone was asked depended
on a config file on the device. A device set to allow MCP tools gave the
agent unmediated clicking for a whole run, and the hub neither knew nor
minded. The hub implements the desktop tools itself, though. It sits in the
call path, so it can simply not dispatch until a person says yes, and that's
what it does now.

## What gets asked, and when

Looking follows the conversation toggle. `desktop_status` and
`desktop_screenshot` don't raise a card, because the owner already turned
computer use on for that conversation, and the audit log records the
screenshot either way.

Acting asks once per run. The first `desktop_click`, `desktop_type`,
`desktop_key` or `desktop_scroll` that passes validation and every live
check raises a card in the chat, and the hub holds that tool call open while
it waits. The card names the device, shows the first action exactly as the
hub validated it — the literal text about to be typed gets its own block,
because "the agent wants to type" isn't a decision anyone can reason about —
and says plainly that allowing covers clicking, typing, key presses and
scrolling for the rest of this run, without asking again.

Per-run is the honest granularity on the pixel path. Per-action approval is
unusable, since a modest task is thirty actions and thirty cards teach
people to click Allow without reading. Per-app approval is the granularity
worth wanting, but nothing here knows which app a coordinate lands in; that
has to wait for a backend that can name the app.

Allowing doesn't skip anything else. The hub runs every live check again in
full after the answer — membership, terms, governance, the conversation's
toggles, the device, the grant — and dispatches against the device that
second pass loaded. Later actions in an allowed run run the same checks
before they dispatch. An approval is permission to act, not a promise that
the world held still.

## How a wait can end

Every ending other than an explicit allow means nothing was dispatched.

| Ending | What happens next |
| --- | --- |
| Owner allows | Actions run for the rest of the run, each fully re-checked |
| Owner denies | Actions stay refused for the run; looking still works |
| Ten minutes of silence | Same as a denial, and it sticks for the run |
| Cancel, run finish, toggle-off, archive, device disconnect or delete, member cleanup, governance off | The grant is revoked and the waiting call wakes with "no" |
| Plan mode goes on | The waiting call answers "no" and hub desktop mutations stop immediately; the grant stays for looking. Non-desktop tools in an already-running session are not retroactively changed (see below) |
| The connection carrying the call goes away | The waiter remembers it left (never dispatching a ghost action), the card comes down unanswered, and the run returns to unasked |

Two of those deserve their reasoning. A timeout sticks because re-asking
every ten minutes would train people to dismiss cards without reading them,
and an unattended run shouldn't keep one warm on the off chance. A dropped
connection doesn't stick, because nobody said no — the harness may have
given up on a long call, or a tunnel may have cut it — so the next action
asks again rather than inheriting a refusal no person made. A waiter whose
transport disconnected remembers it left, so even a concurrent approval
never dispatches a ghost action for a call nobody is holding anymore.

Parallel mutating calls arriving while the first action is still waiting on
the card are refused cleanly until the first call resolves, so no unshown
action can ride along behind the action shown on the card. Once the owner
allows the first action, subsequent actions run without asking again.

Switching computer use off revokes the run's grant outright rather than only
the open card. That's what makes the toggle trustworthy mid-run: switching
it back on a moment later can't restore powers the owner just took away,
because turning it on applies to the next run. Archiving a conversation
(soft archive or retention cold archive) and member deprovisioning/cleanup
likewise revoke active grants. The chat reflects the toggle split, offering
off during a run and holding on until the run ends.

Flipping plan mode mid-run is narrower on purpose, and it's worth being
plain about what it does and doesn't stop:
- **What it stops immediately:** Turning plan mode on interrupts any pending
  desktop approval card with "no", clears any desktop approval given earlier
  in the run, and blocks further hub desktop mutating calls (`desktop_click`,
  `desktop_type`, `desktop_key`, `desktop_scroll`) because the hub re-checks
  live conversation state on every call. Looking (`desktop_status`,
  `desktop_screenshot`) keeps working.
- **What it doesn't stop mid-run:** It does not retroactively switch the
  already-running agent session's own mode (`plan` vs `build`), its prompt
  prefix, its already-attached org MCP servers, or non-desktop tools (file
  edits, shell commands). Those take effect on the next run; cancel the
  active run to stop them immediately.
- **Turning plan mode off mid-run:** Never widens a run that started in plan
  mode; it applies to the next run. A denial survives both toggles, since
  flipping switches isn't a way to be asked again.

## Where the card lives

The request joins the same pending set the harness's permissions use. Mission
Control shows the run waiting on approval, the creator-only permission route
answers it, and the in-app notification's Approve and Deny are the same action
as the chat's buttons rather than a parallel mechanism. A resolved event
clears the card in every tab, including one replaying the buffer later, and a
short line explains endings the transcript wouldn't otherwise account for.

A sharee sees that the run is waiting and which kind of action came first.
They don't see the action itself — the server's redactor drops the whole
first-action object, so typed text, key combos and coordinates never reach a
shared conversation — and they don't get buttons. The answer route is
creator-only behind that, so the UI isn't the boundary. The steps saved with a
reply follow the same rule when a sharee reloads or forks the chat (see
[reply-timeline.md](reply-timeline.md)).

Notification bodies carry the device and the kind of action, and nothing
else. The card in the chat is where the owner reads what would be typed; a
notification travels to lock screens and push services, so the text itself
never goes near one. Web Push still deep-links to the conversation rather
than carrying Approve and Deny actions of its own, because the service
worker has no action handling today and adding one deserves its own look at
what a lock-screen tap should be allowed to do.

## The harness asking too

Two cards for one click would be worse than either card alone, so when a run
actually attached the hub's desktop server and the harness asks permission
for exactly one of its tools, the hub answers allow-once on the owner's
behalf and then asks properly itself. The read-only tools ride along, since
looking already follows the toggle.

The match stays strict, and the strictness is the feature. The server name and
the canonical tool name have to make up the exact spelling OpenCode produces
(`<server>_<tool>`, e.g. `overseeker-desktop_desktop_click`); loose or
invented separator spellings are rejected. The run has to have attached the
hub's server, because a server in a device's own config can call itself
`overseeker-desktop` and name a shell tool `desktop_click`; a title never
counts — neither for auto-allow nor for plan mode's read-only list — since
titles are prose an agent can shape; and only a genuine allow-once option
gets picked, so a harness offering nothing but "always" gets its card shown
instead of a standing grant nobody gave. Plan mode's refusal is checked
first and stands. The loose name matcher elsewhere in the codebase is for
sharee redaction, where a false positive only hides something. Here a false
positive would let a tool run unasked, so the two matchers deliberately
aren't the same code.

## Scheduled runs, and the runs that keep their card

An unattended scheduled run (`scheduled` or `catch_up` fire) doesn't get the
desktop server at all — not the read-only half, and not a card nobody is
there to answer. An unattended agent driving a GUI at 3 a.m. needs its own
consent model, and a locked screen makes it less useful than it sounds.
Attaching the tools anyway would just burn ten minutes of every fire arriving
at a denial. A manual "Run now" of a scheduled task keeps the desktop server
and its approval card, because a person just asked for it interactively.

This conservative default is controlled by a single explicit flag at the
call site so it can be adjusted cleanly if unattended desktop policy evolves.
The flag is explicit rather than inferred from the run's scheduled
task name, because research runs borrow that name as a Mission Control tag.
Queued prompts and research keep their card, since somebody asked for that
work; temporary chats never had computer use in the first place.

## What the audit log records

`device.computer_use_approval_requested` and
`device.computer_use_approval_resolved` carry the conversation, the run, the
request, the canonical first tool, and on resolution the decision, the reason
and how long the call waited. Desktop-access rows now name the run and, when
one covers them, the approval.

Nothing off the screen goes in. Org admins can read audit rows for devices
they aren't allowed to use, so typed text, key combos, coordinates or element
labels would leak document names and messages straight across the isolation
line. The audit log's job is to show that computer use happened, where, and
under whose approval. The owner's transcript has the detail.

## How long a tool call can actually wait

On current OpenCode versions, MCP tool calls can wait long enough for
interactive approval, with an important caveat about intermediary transports:

- OpenCode's current (V2) source gives an MCP tool call a twelve-hour
  timeout, which makes a ten-minute approval wait unremarkable.
- Older V1 documentation describes much shorter ceilings, around sixty
  seconds with a thirty-second figure also appearing. A device running one
  of those versions will give up on the call long before the owner answers.
- A tunnel between the device and the hub can cut a quiet connection on its
  own schedule, whatever either end would have allowed. Cloudflare tunnels
  are the case to watch in a real deployment.

The design degrades gracefully in all three, which is why the hub holds the
call open rather than inventing a "waiting, ask again" result for the agent
to poll. When the connection goes away before anyone answers, the hub
withdraws the card, records a `transport_disconnect` resolution, and returns
the run to unasked. Nothing is dispatched, no card is left standing, and the
agent's next action asks again — by which time the owner may well be looking
at the chat. The worst case is a wasted call and a second card, not a wedged
run or a click nobody approved.

What hasn't been proven is the live version of any of this. The tests drive a
fake desktop and real sockets, including a client that abandons a waiting
call, but nobody has yet watched a real OpenCode on a real device wait out a
slow answer over Tailscale, let alone over a tunnel, or checked what a V1
device does with the call it gave up on. That belongs in the same hands-on
sitting as the rest of the computer-use GUI pass, and the ten-minute figure
should be tuned against what it finds rather than defended as a principle.

One more limit is worth stating plainly. The prompt guidance tells the agent
that a denial sticks, that it shouldn't look for another route to the GUI,
and that it should take a fresh screenshot after a long wait because the
screen can change while a person decides. Guidance is guidance. The gate is
what stops the dispatch, and the re-checks after an allow are what keep the
answer honest; neither depends on the model behaving well.

## Conventions for whoever builds on this next

This gate is meant to be extended — per-app cards once a backend can name
the app, foreground consent, a helper that dials out — so the rules it
follows are worth writing as rules rather than leaving them to be inferred
from the code. Each one exists because the alternative fails in practice.

**The hub asks, in the call path.** If the hub implements a tool, the hub
holds the call open and asks. Never move a decision into the harness's
configuration, a prompt, or the web UI alone, because all three can be
absent, misconfigured or bypassed while the call still goes through. A
grant with nobody to ask fails closed; "couldn't ask" is not an allow.

**The order is validate, check, ask, check again, dispatch.** Validation
comes first so the card shows the exact action that would happen. The live
checks run as one unit, twice, because splitting them into "the checks
that matter before" and "the ones worth repeating" is how one quietly
stops being repeated. If you add a check, add it to that unit. If you add a
tool that acts, it goes through the same gate; a new mutating tool that
skips it is the whole bug coming back.

**State lives with the grant, in the registry.** That's what makes the
endings honest: cancel, finish, disconnect, delete, member cleanup and
governance already funnel through revocation, so a pending wait wakes with
"no" without every caller remembering a card might be open. If you add a
way for access to end, route it through revocation rather than adding a
flag the gate has to poll. The chat routes only bind a host that carries
events into a run's stream, and tests stub those same two calls.

**Silence and refusal stick; a dropped connection doesn't.** A denial or a
timeout refuses actions for the rest of the run while looking keeps
working, and the agent is told not to retry. Only a person can make that
decision, so transport failures return the run to unasked. Keep that
asymmetry if you add endings, and give every ending a reason from the
closed list in the shared types, because the UI, the audit log and the
agent's error message all read it.

**One card, one pending set.** Parallel mutating calls arriving while a card
is waiting are refused cleanly until the first call resolves, so the card
always matches what would dispatch. The request joins the run's existing pending permissions, so Mission Control, the
creator-only answer route and notification buttons keep working without a
parallel mechanism, and a resolved event clears every tab including a
replaying one. Don't build a second place to answer; a pane or a helper
that wants to surface a card should link to the conversation.

**Names are matched strictly when a match grants something.** The loose
matcher is for redaction, where a false positive only hides something.
Anything that allows, skips a card or widens scope matches whole names
exactly, requires the hub's server to have been attached to that run, and
never trusts a title. Plan mode's refusal is checked before any
convenience.

**The audit log gets a closed list.** Conversation, run, request, canonical
tool, decision, reason, wait. Org admins can read audit rows for devices
they can't use, so nothing off the screen goes in — no typed text, keys,
coordinates, element labels, window titles or app content. The same goes
for notification bodies, which travel to lock screens: device and kind of
action only. Sharee redaction drops whole objects rather than fields, so a
new field can't leak by being forgotten.

**Failure messages teach the fix.** The agent reads these, and so does
whoever debugs them later. Say what didn't happen, whether asking again
could ever help, and what still works. "Desktop access revoked" on its own
sends a model into a retry loop and a contributor into the wrong file.

**Tests prove the device received nothing.** An error message isn't the
claim; an empty action log on the fake desktop is. Drive endings through
the real routes that cause them where you can, because a state machine
that's only ever poked directly can't prove those callers reach it, and
keep the race test's shape when you touch the checks: flip the world at the
exact await between the answer and dispatch, and watch the call still stop.

Finally, deferred policy defaults (such as approval defaults, standing grants,
and scheduled computer use) stay deliberately narrow until explicitly changed.
Where this code picks one — scheduled runs getting no desktop server is the
clearest case — it says so at the call site and keeps the choice to one flag
rather than a shape that's hard to revisit.
