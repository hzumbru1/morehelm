# Remote agent execution

A conversation bound to an `open-terminal` device runs its OpenCode ACP
session **on that device**, through Open Terminal's native agent API, instead
of always spawning `opencode acp` on the hub. The hub stays the control
plane: the browser still talks to the hub's SSE stream, permission answers
and cancel still go through the hub, and usage is still recorded per org.

## How it works

```
browser ──SSE/REST──► hub (Fastify) ──REST+WS──► Open Terminal (device)
                          │                          │
                     AcpHarness                 opencode acp
                     (ACP v1, SDK)              (piped stdio)
```

1. **Route** — `POST /api/conversations/:id/prompt` loads the conversation's
   device (org-scoped; a missing or foreign device is 404) and resolves the
   harness transport *before* reserving quota or storing the user message, so
   an unconfigured device fails fast with nothing left behind
   (`src/routes/chat.ts:resolveHarnessOptions`). Mock and `local`-device runs
   keep the previous hub behaviour.
2. **Transport** — `AcpHarness` no longer spawns a child directly; it runs
   against an `AcpProcess` interface (`src/acp/acp.ts`). The default is the
   local child (`spawnLocalAcpProcess`); a remote run injects a factory
   (`src/acp/remote.ts`) that connects to the device. All ACP protocol code
   (initialize, session/new, prompt, updates, permissions, usage, cancel,
   close) is shared, so a remote turn behaves exactly like a local one.
3. **Device API** — `src/device/open-terminal.ts` speaks Open Terminal
   0.18.9's agent endpoints (`open_terminal/agents/router.py`):
   - `POST /agents/opencode/sessions` `{request_id, cwd?}` with Bearer auth
     plus `x-user-id` (org id) and `x-session-id` (conversation id). The
     device spawns the agent with piped stdio and returns the resolved
     working directory, which the harness uses for `session/new` (never the
     hub's cwd; omitted `cwd` means the device user's home).
   - `WS /agents/sessions/{sid}/connect` — first frame
     `{"type":"auth","token":…}` (the key is never in a URL), then
     hub→device `{"type":"input","sequence":N,"data":"<jsonl line>"}` with
     strictly increasing sequences, device→hub
     `{"type":"output","sequence":N,"data":"<jsonl line>"}` acked per frame,
     and a final `{"type":"exit","code":…,"error":…}`. The connect carries
     the same `x-user-id`/`x-session-id` scope headers, or the device
     answers 404. The auth frame may carry a `cursor` (last output sequence
     consumed); the device replays buffered output after it, which is how a
     re-attach after a dropped socket loses no output (see
     [Reconnect](#reconnect--resume) below).
   - `DELETE /agents/sessions/{sid}` stops the agent process. The hub calls
     it when the run ends (including cancel), so a turn never outlives its
     chat run.
4. **Scoping** — sessions are owned per (org, conversation) on the device:
   one agent turn per conversation (a second concurrent turn is 409 on the
   device, and the hub already refuses a second prompt with 409), and
   another org's sessions answer 404. The device token is decrypted in
   memory only and never appears in a URL, response, log or audit row.
5. **Working directory** — a conversation may carry a `cwd` (absolute path
   on its device; see [Per-conversation working directory](#per-conversation-working-directory)
   below). The hub passes it to the session create; the device resolves it
   (home when omitted) and returns the resolved directory, which the harness
   uses for `session/new`. A directory deleted after the conversation was
   written fails the turn with the device's 400, never silently runs
   elsewhere.
6. **Agent health** — creating a conversation on an `open-terminal` device
   probes the device's agent first (see [Agent discovery/health](#agent-discoveryhealth)
   below), so a device that cannot run OpenCode fails at creation with a
   clear 400 instead of mid-turn. The Devices panel badges the same probe.

## Reconnect / resume

When the WebSocket to a remote device's agent session drops mid-turn, the
transport (`src/acp/remote.ts`) re-attaches to the **same** device session
instead of ending the turn. The device keeps a peer-less session (and its
output buffer) for up to an hour, so this is a resume, not a restart:

- The re-attach authenticates with `cursor` = the last output sequence the
  hub consumed, and the device replays every buffered output frame after it.
  Output the hub already consumed is never duplicated (it is at or below the
  cursor); output the device sent but the hub never received is replayed.
- Input the hub sent but the device never acked is replayed in order on the
  new socket. The device de-duplicates by sequence — a frame at or below its
  `input_sequence` is acked, never re-written — so a replayed JSON-RPC
  request can neither be lost nor executed twice. The hub never skips a
  sequence: it keeps one monotonically increasing counter across re-attaches.
- Retries are bounded: 3 re-attaches with 500 ms / 1 s / 2 s backoff and a
  5 s open timeout per re-attach. When the budget is spent, the run fails
  cleanly with one `error` event ("connection to the device agent session
  was lost and could not be re-established…") followed by `done` — never a
  hang. A dropped socket is not reported to the harness as an error while a
  re-attach is still possible, since the harness treats any such error as
  fatal. A fresh prompt after a failed turn starts a new device session as
  usual (the failed run deletes its session on shutdown).
- Deterministic failure: a mid-turn transport loss now always surfaces as
  the run's `error` event. `src/acp/acp.ts` throws a recorded transport
  failure when the prompt never settles instead of ending with a silent
  `done`; a cancel still reports no error.

This relies on Open Terminal 0.18.9's agent session semantics: idempotent
session creation by `request_id`, `cursor` replay in the WebSocket `connect`
handler, input de-duplication by sequence on receive, and the 1-hour
peer-less session reaper.

## Per-conversation working directory

A conversation carries an optional `cwd` (`conversations.cwd`, nullable),
set at creation (`POST /api/conversations`, `{cwd}`) or changed later
(`PATCH /api/conversations/:id`, `{cwd}` or `{cwd: null}` to clear). It
applies from the next run: each prompt passes it to the device session
create — for a local device, the hub's own ACP session starts in it. A
local device accepts a `cwd` on the same terms: it must name an existing
directory on the hub's own filesystem, and the canonical (real) path is
what is stored.

**The default workspace folder.** A conversation created without a `cwd`
(opencode harness) does not run in the device user's home or the hub's own
working directory: it stores the device's **default workspace folder**,
created on demand — `~/.morehelm/workspace` on the hub for a local device
(`MOREHELM_WORKSPACE_DIR` overrides it), or `<device
home>/.morehelm/workspace` on an open-terminal device (seeded with a
`.morehelm-workspace` marker file through the device's file API).
Keeping a dedicated default workspace separate from the user's config
directory ensures every conversation has an explicit, predictable root. The
resolved folder is stored as the conversation's `cwd`, so run spawning, the
checkpoint jail, the composer's `+` → **Working folder** picker, and the right Workspace Panel's **Overview** tab all show and use it
exactly like an explicit directory. Clearing a `cwd` with `{cwd: null}`
returns the conversation to the same default.
The default is best-effort: when the folder cannot be established
(the device's file API cannot create it, the hub cannot create it
locally), creation still succeeds with a `NULL` cwd — the legacy
meaning below — rather than failing over a default the user never
asked about. Mock conversations never touch a filesystem and get no
default.

`NULL` therefore survives only on conversations created before this
default existed (and mock conversations): for those, `NULL` = the
device user's home on an open-terminal device, the hub's working
directory on a local one. Nothing re-roots an existing conversation
retroactively — its checkpoint history was captured under the legacy
root and keeps rewinding against it (checkpoints store their own
capture-time cwd; see docs/checkpoints.md).

Validation is server-side, in two layers:

- **Shape** (`src/routes/conversations.ts:parseConversationCwd`): the value
  must be an absolute path on the device (POSIX `/…`, or a Windows
  drive-letter path `C:\…`/`C:/…`), at most 1024 characters, with no NUL
  and no `..` segment — a path must never escape by traversal. Relative
  paths are rejected even though the device would resolve them against its
  home, so the stored value is always unambiguous. Local devices share
  this layer: a relative path would resolve against the hub process's
  own working directory, the same ambiguity.
- **Existence**: for an open-terminal device (`resolveConversationCwd`)
  the hub calls the device's existing `GET /files/list?directory=…`
  (Open Terminal answers 404 for a missing directory or a file) and
  stores the device-resolved canonical path it returns. For a local
  device (`resolveLocalConversationCwd`) the hub stats the path on its
  own filesystem and stores the real path; a path that exists but is
  not a directory is a 400 of its own. Either way, a missing directory
  is a 400 naming the path and any other verification failure is a 400
  saying the directory could not be verified, so a write never stores
  an unconfirmed directory.

The composer's `+` → **Working folder** picker and the right Workspace Panel's **Overview** tab let you view or change the directory for remote and local conversations (and the centered New Chat composer offers it before your first message for `open-terminal` and `local` devices).

## Agent discovery/health

`GET /agents?provider=opencode` on the device is the probe
(`src/device/agent-health.ts:checkOpenTerminalAgentHealth`): Open Terminal
spawns the agent CLI and reports `available: false` with a human `error`
when it is not installed or cannot start — including "No models are
available", when OpenCode is installed but has no provider credential on
the device, since a turn would fail there anyway. An older Open Terminal
without the agents endpoint answers 404 and is reported as unsupported
rather than down.

- **At creation** (`POST /api/conversations`, `open-terminal` device +
  `opencode` harness only): an unavailable agent is a 400 naming the device
  and the reason (`OpenCode is not available on device "…": …`). Mock
  conversations are not probed (they never touch a device), and local
  devices keep their existing failure mode (the run fails at spawn).
- **In the UI**: `GET /api/devices/:deviceId/health` returns
  `{deviceId, agentAvailable, error?}` (200 with `agentAvailable: false`
  when the agent is down, so the panel can badge it instead of showing a
  failed request; 404 for a missing/foreign device, 400 for an
  unconfigured or local device). The Devices panel turns this into one state per
  computer (Ready, Offline or Needs attention) with what to do next, and
  keeps the raw error under Details. The new-conversation form uses the same
  wording (`apps/web/src/device-state.ts`).
- **Bounded**: one probe is capped at 15 s (the device caches discovery for
  30 s, but a cold probe spawns the agent CLI and can take seconds), and
  results are cached in memory for 60 s per (device, org, provider) with
  in-flight de-duplication, so creating conversations or loading the panel
  does not re-probe a device every time. The cache holds no token. The
  warm cache is trusted deliberately: a device that dies inside the 60 s
  window can still pass conversation creation, and the failure then
  surfaces cleanly at prompt time rather than at creation — the accepted
  trade-off for not re-probing on every create.

## Security model and known limitations

Deliberate postures, recorded so they are not re-derived or re-reported
as defects:

- **A device token is full shell access as the device's user.**
  Open Terminal runs commands, a terminal, a file browser and a desktop
  stream with the privileges of the OS user that runs it; there is no
  filesystem jail in single-user mode, and the hub treats a paired
  device as fully trusted with that user's authority. That is the
  security model: the trust boundary is the pairing decision (and the
  token's secrecy), not per-action sandboxing. Protect device tokens
  like shell passwords; unpair a device to revoke its access.
- **Device browser navigation is unrestricted.** The browser
  pane on a device can navigate anywhere the device's user could open
  in a browser; there is no navigation allowlist. Same trust boundary
  as the terminal: whoever can drive the pane already holds the device
  user's full authority.
- **A hub crash can orphan a device-side agent session (accepted
  limitation).** Graceful shutdown cancels every live run and closes
  its ACP session (`RunRegistry.cancelAll`), and while the hub lives a
  dropped connection is reconnected and the session resumed. But if
  the hub process dies ungracefully (SIGKILL, power loss), it cannot
  close the agent sessions it had open on devices — and Open Terminal
  exposes no list-sessions endpoint the restarted hub could use to
  find and reap them (its agents API is create / status-by-id /
  delete-by-id / connect only, verified against 0.18.9). An orphaned
  agent process therefore keeps running on the device, holding its
  working directory and consuming device resources, until Open
  Terminal restarts or the session ends device-side. Hub-side nothing
  is corrupted: the conversation keeps whatever was persisted before
  the crash, and a scheduled-task fire interrupted this way is
  recorded as a hub-restart orphan. One partial self-heal does exist:
  creating a new agent session for the same conversation makes Open
  Terminal silently reap the stale session it replaces — but there is
  still no way to enumerate or reap orphans on demand.

## Related features & scope

- **Model selection & provider credentials:** A conversation carries an
  optional `model` (`<provider>/<model>`, e.g.
  `anthropic/claude-sonnet-4-5`), set at creation or in the chat composer's **Model** picker, and
  the hub applies it with ACP `session/set_config_option` right after
  `session/new` — local and remote runs alike (see
  [`providers-models.md`](providers-models.md)). Provider keys stored on the
  hub are injected into local runs; a remote run uses a key delivered to the
  device's OpenCode config (Settings → Providers & models, per device and provider),
  or the credentials its own user configured with `opencode auth login`.
- **Mock stays test-only**, and `local` devices run on the hub.

## Tests

`apps/server/test/remote-acp.test.ts` drives the whole flow against a
fake Open Terminal agent server backed by the real fake ACP agent
(`test/fixtures/fake-acp-agent.mjs`): a happy remote turn (events stream,
permission round-trip, usage row, persisted assistant message, remote
session deleted afterwards, second prompt starts a fresh session), cancel,
a local device never contacting the device, a rejected device token
failing conversation creation, and a deleted device answering 404. The
fake mirrors the real relay closely: it
buffers output per session and replays from the auth cursor, de-duplicates
replayed input by sequence (acking without re-writing), and answers
`GET /agents` and `GET /files/list` — so the suite also covers a socket
drop mid-turn resuming on the same session, repeated drops failing cleanly
with a fresh prompt still working, a conversation created with a working
directory (and the device session created in it), cwd validation (missing /
relative / traversal / local device) and PATCH, the no-agent creation gate,
and the health endpoint.
