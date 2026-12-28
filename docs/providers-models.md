# Providers & models

**Settings → Providers** lists each device's providers and models, lets
owners/admins store provider API keys sealed on the hub, supports local
providers (Ollama, LM Studio, vLLM, Unsloth Studio, and other
OpenAI-compatible endpoints) as first-class picker options per device, and
lets each conversation carry a per-session model that the hub applies when
its ACP session starts — for local and remote runs alike.

## Model value

A model is exactly the value the ACP agent advertises: `<provider>/<model>`,
e.g. `anthropic/claude-sonnet-4-5`. There is no translation layer. It is
stored on `conversations.model` (nullable; `NULL` = the device's default) and
can be set at creation (`POST /api/conversations`) or changed later
(`PATCH /api/conversations/:id`, `null` clears to the default). The value is
shape-validated on write; availability is checked at run start, when the
agent's advertised options are known.

## How model selection actually works in ACP

`session/set_model` never stabilised and was removed from the ACP protocol
artifacts (see the Agent Client Protocol RFD updates: "The never-stabilized
`session/set_model` API … [has] been removed … Agents should continue to
expose model selection through Session Config Options"). The real mechanism:

1. `session/new` returns `configOptions`, including a `model` select option
   (`{id: "model", type: "select", currentValue: "<provider>/<model>",
   options: [{value, name}]}`).
2. The hub applies the conversation's model with `session/set_config_option`
   (`{sessionId, configId: "model", value}`) right after `session/new`,
   before the first prompt, and verifies the returned `currentValue`.
3. The request is skipped when `currentValue` already equals the model.
   When the agent advertises no model selector, or the value is not among its
   options, the run fails fast with a single `error` event — it never
   silently runs the device default instead. The applied model is recorded in
   `AcpDiagnostics.model`.

With OpenCode (`opencode acp`), `session/new` advertises the device's
available models (for example `currentValue: "anthropic/claude-sonnet-4-5"`),
and `session/set_config_option` switches to the conversation's selected model
(for example `anthropic/claude-sonnet-4`). Select options can be flat or
grouped (`{group, name, options}`); the hub flattens both shapes.

Open Terminal's `POST /agents/{provider}/sessions` also accepts a `model`
field, but only its `claude_code` adapter consumes it; the opencode adapter
ignores it. So for OpenCode the hub sets the model over ACP itself, which it
already drives — no device-side change was needed.

## Discovery

`GET /api/devices/:deviceId/providers` returns `{deviceId, providers,
defaultModel, error?}` where each provider is `{id, name, available, error?,
models: [{id, name}]}`.

- **Local device** — the hub spawns a transient `opencode acp` probe
  (`apps/server/src/acp/discover.ts`, 20 s timeout) and reads the model
  config option from `session/new`. The probe receives the org's stored
  provider keys as environment variables (below), so it lists what local
  runs can actually use. Alongside it, the hub reads the host's OpenCode
  auth listing to detect a ChatGPT subscription sign-in (see "ChatGPT
  subscription"); the response then carries a `chatgpt` field and the
  `openai` row an `auth` annotation.
- **Remote device** — the hub calls the device's existing Open Terminal
  `GET /agents?provider=opencode` (auth: the stored device token, Bearer;
  `x-user-id: <orgId>`; 30 s timeout). No new device API was invented.
  A 404 from an older Open Terminal returns `200` with an `error` note
  ("this device does not support agent discovery"); any other device error
  (including an unreachable device) is likewise a `200` with an `error`
  note, not a 5xx — the UI fires this request when a conversation form
  mounts, so a failure status would pollute the browser console every time
  a device is down.

Discovery failure is a `200` with `providers: []` plus a human `error`
field, so the UI can say why the list is empty instead of failing the page.
Without any provider credential, OpenCode offers **no models at all**
(`session/new` fails: "No models are available") — configuring at least one
provider credential or local endpoint is required for model availability.

## Default models

A new chat that names no model uses the first of these that the computer
offers and the workspace rules allow:

1. the person's own default (Account, "Default model")
2. the workspace default (Settings → Providers & models, owners and admins)
3. whatever the computer's agent is set to

A workspace with an allowed-models list keeps its rule that a chat without a
model gets the first allowed one, unless a default is allowed too. A model that
is not on the list cannot be saved as a default. When the rules change later,
Settings and the composer say that the saved default is skipped and what is
used instead.

A default whose model server is known to be down is skipped like a missing one.
When the computer or its agent does not answer, the first allowed default is kept: not
knowing is no reason to start with another model, and the run checks it anyway.

- `GET /api/default-model` returns `{org, user, allowedModels, shared}`. `shared`
  lists the shared models the person may use, so they can be chosen without a
  computer. `PUT /api/default-model` and
  `PUT /api/org/default-model` take `{model}`, or `{model: null}` to clear, and
  answer 403 for a model the workspace rules do not allow.
- The provider listing carries `chatDefault: {model, source, missing}`, so the
  composer can name the default and say when one was skipped.
- The composer sends the default it shows. When a new chat, temporary chat,
  research run or scheduled task names no model, the server fills it in. A
  shared default needs no answer from the computer; for any other it waits at
  most 3 seconds.
- The chat or task keeps its model: changing a default never changes existing
  ones. When only the first allowed model is left, a task saves no model and
  follows the rules at each run. A task that runs in an existing chat uses that chat's model.

## Provider credentials

`provider_credentials` (org_id, provider, env_var, secret_ciphertext) holds
one sealed key per provider per org. Sealing is AES-256-GCM under
`INSTANCE_SECRET_KEY`, the same pattern as the OIDC client secret
(`apps/server/src/settings.ts`): the API is write-only — `GET
/api/providers/credentials` lists `{provider, envVar, hasCredential,
updatedAt}` only; the secret is never returned, logged, or audited (audit
actions `provider.credential.set` / `provider.credential.delete` carry only
provider + env var). `PUT` seals with the instance key first and answers
`503` when no key is configured, writing nothing. Owners/admins write; any
org member may list. The env var defaults to the provider's usual variable
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, …);
an explicit `envVar` in the PUT body overrides it.

**Local runs** inject *all* of the org's stored provider keys into the
`opencode acp` child environment, so the device default works too — matching
`opencode auth login` behaviour.

## Remote credential delivery

**Remote runs use a delivered key, or the device's own.** There is no
environment-variable channel into a remote agent process: Open Terminal
0.18.9's agent session create (`open_terminal/agents/sessions.py`, `Start`)
takes `request_id`, `cwd`, `model`, `resume`, `instructions` and
`approval_mode` — no `env` field — and the agent inherits the Open Terminal
server's environment. (`identity()` strips provider variables only when a
per-user filesystem is in play, i.e. multi-user mode; in the usual
single-user setup the strip does not happen, but the hub still has no way to
set the server's environment per session.) The channel that does exist is
the device files API: `POST /files/write` (Bearer auth, verified live
against Open Terminal 0.18.9), and OpenCode v2.4.5 reads a provider API key
from its config file — `~/.config/opencode/opencode.json`,
`provider.<id>.apiKey` — on every fresh `opencode acp` spawn. Verified
end-to-end with a throwaway Open Terminal server, a throwaway home and a
fake key: the file written through `/files/write` made a fresh agent spawn
advertise the provider's models, and removing the key made them disappear
on the next spawn (the config is re-read per process, not cached).

Delivery is explicit, per device and provider, from Settings → Providers
(`POST /api/devices/:deviceId/providers/credentials/:provider/deliver`,
owners/admins; `DELETE …/deliver` removes it):

- The hub decrypts its sealed key in memory for the call only and writes it
  into the device's `opencode.json` by read-modify-write: the existing file
  is read first (missing = start from `{}`), only the one
  `provider.<id>.apiKey` field is set, and everything else is preserved. A
  file that is not valid JSON is never clobbered — delivery refuses with 422.
- A device-owned key is never overwritten. When the file already holds an
  `apiKey` for the provider, delivery answers 409 — unless that key is the
  one this org previously delivered (see below), which is the key-rotation
  case. A device user's own `opencode auth login` key is therefore never
  destroyed or silently replaced.
- What the hub records is `device_provider_credentials` (org, device,
  provider, env var, a hash of the delivered key, timestamps). The hash is
  keyed with `INSTANCE_SECRET_KEY`, so a copy of the database alone is not
  enough to guess a short key. Changing that key makes delivered entries read
  as changed on the device until they are delivered again with force. Removal deletes
  the field only when the on-device value still hashes to the delivered key;
  if the device user replaced it meanwhile, removal answers 409 instead of
  deleting their key. The plaintext is never logged, returned or audited
  (audit actions `provider.credential.deliver` /
  `provider.credential.undeliver` carry only provider + device).
- The write response body is discarded without parsing: overwriting a file
  answers with a patch of the previous content, which can carry fragments of
  the device user's own keys. The file read transiently brings the device's
  config content into hub memory; it is parsed, merged and discarded inside
  `src/device/credentials.ts` and no caller ever sees it.

**Scope limits — read these before relying on delivery.** The config file is
global to the device user, so a delivered key is device-wide and persistent
until removed: it is *not* scoped to one org, conversation or run. Every run
on that device (and the device user's own OpenCode runs) sees it, and a
second org delivering a different key for the same provider to the same
device gets a 409 while the first delivery stands. Per-run
write-and-restore was considered and rejected: the agent reads the config
once at spawn, concurrent turns and orgs share the same file, and a hub
crash mid-run would leave the key on disk. Clearing the hub-stored key does
*not* remove delivered copies — remove them per device first (the delivery
rows survive so the Providers tab can still offer Remove). A remote device
with no delivered key and no own key offers no models for that provider,
exactly as before; `opencode auth login` on the device remains the fallback.

**Per-device credential status** in the Providers tab comes from discovery,
not from reading secrets off the device: `GET
/api/devices/:deviceId/providers` carries a `credentials` array (`hubStored`,
`delivered`, `deliveredAt`, `deviceModels`) where `deviceModels` counts the
models the device currently offers for the provider. A provider with models
but no delivery is using a key its own user configured.

## Forcing delivery past drift (hub wins)

The hash guards above create a lockout when a delivered entry **drifts**:
the device user edits the delivered key/entry in place, its hash no longer
matches the delivery record, and from then on delivery refuses (the entry
is now "device-owned") *and* removal refuses (it "changed since
delivery") — the hub's delivery record can never be cleared and the hub's
value can never be re-established.

The escape is a per-incident **force** ("hub wins"):
`?force=true` on the existing deliver/remove endpoints (all three
delivered-config surfaces — provider credentials, MCP servers, local
providers; owners/admins only, the same gate as delivery itself):

- **Forced delivery** overwrites the drifted/device-owned entry with the
  hub's value. For MCP and local providers it also removes a deprecated
  `mcp.<name>` / legacy `provider.<id>` entry for the same name —
  leaving one in place would keep the device user's entry in effect and
  the "forced" delivery would silently not win. Afterwards the delivery
  record is rewritten with the new value's hash, so the drift state is
  cleared honestly: a following plain removal works again.
- **Forced removal** deletes the drifted entry anyway and clears the
  delivery record — the way to unstick a record whose on-device value
  will never match again.
- Both are audit-logged with the usual deliver/undeliver actions, with
  `forced: true` in the event metadata. In Settings → Providers, a 409
  from any of the six operations offers exactly this retry ("Send
  anyway" / "Remove anyway") next to the refusal message — force is
  always a deliberate click on a specific incident, never a default.
- **Force never relaxes the shape guards.** A config that is not valid
  JSON, or whose relevant entries are not objects, still refuses (422)
  with the file untouched, forced or not: force reconciles drift in a
  file the hub can model; it does not rewrite a file it cannot.

There is deliberately no inverse "adopt" (device-wins import): the hub
never reads a device-owned value into its own store.

## Version tolerance

Mature sync/config systems treat version skew as normal: Kubernetes'
supported version-skew policy keeps components working across a defined
skew window and only refuses outside it. MoreHelm applies the same
rule to hub↔device interactions — **warn and continue wherever the
interaction can safely proceed; hard refusal only where proceeding
would corrupt state or mislead**:

| Interaction | Mismatch | Behaviour |
| --- | --- | --- |
| ACP provider/model discovery (local device) | Agent's ACP protocol version ≠ hub's | **Warn and continue** (softened): discovery proceeds exactly like the run path, which always recorded the reported version and continued; the mismatch is surfaced as a `warnings` entry on the discovery response and shown under the model picker. Refusing used to fail the device's whole model list over a skew the run itself tolerated. |
| ACP run session | Same | Continue (unchanged): the reported version is recorded in run diagnostics; the SDK's own session-level guards are the agent SDK's, not hub-imposed. |
| Device pairing / Open Terminal API | OT version differences | No version gate exists: the hub uses the file/agent APIs as documented and reports real errors as they occur (unchanged). |
| Delivered-config merge | On-device entry drifted (hash mismatch) | Refuse (409) by default — proceeding silently would destroy the device user's own value — with the explicit force override above. Not a version check: a consent boundary, not a compatibility one. |
| Backup restore | Backup schema version ≠ hub schema version | **Hard refusal** (kept): restoring across schema versions would write rows the current code cannot interpret — state corruption, not skew. |
| Handoff tokens | Token format version unparseable | **Hard refusal** (kept): an unparseable format cannot be honoured at all; there is no degraded mode to continue in. |

## ChatGPT subscription

OpenCode can sign in to OpenAI with a ChatGPT Plus/Pro plan instead of an
API key ("Sign in with ChatGPT", `opencode auth login` → OpenAI → the
ChatGPT sign-in). The OAuth credential lives in the device's own OpenCode
credential store, renews itself there, and is per-machine — copying it to
another machine signs one of them out. Once a device is signed in, its
OpenCode serves the plan's models (the Codex backend's catalog) under the
`openai` provider id, and those models flow through discovery like any
others. MoreHelm detects, labels, and provides guided setup for this
sign-in; the hub never performs, holds or moves the sign-in itself.

**Detection** (local devices only) runs alongside the discovery probe:
`opencode auth list --format json --standalone` with the same
secret-free child environment as the probe and no injected keys
(`apps/server/src/acp/auth-list.ts`). `--standalone` is load-bearing:
without it the CLI defers to the device user's managed OpenCode
service and fails outright when that service already owns its port —
the common case on a machine whose user runs `opencode serve
--service` themselves — while a private standalone server reads the
same credential store without touching the user's service. (Caught by
live verification against the real CLI; the fixture tests cannot
reproduce the managed-service behaviour.) The listing is structural — one entry per integration with
its connections' `method` (`oauth` / `key` / `external`), active first —
and carries no secrets (the secret-bearing command is `auth export`,
which the hub never runs). The parser keeps only integration ids and
methods; account labels are dropped at parse time and never logged,
returned or stored. For the `openai` integration an `oauth` connection
is a ChatGPT sign-in (OpenCode's OpenAI OAuth methods are the ChatGPT
ones). Any detection failure yields no state at all: the response omits
the `chatgpt` field rather than claiming "not connected".

**Labelling.** `GET /api/devices/:deviceId/providers` for a local device
carries `chatgpt: {connected, active, deviceApiKey}`, and the `openai`
provider row carries `auth: {kinds, active}`. When the sign-in is the
active OpenAI login, the provider's display name becomes "OpenAI
(ChatGPT subscription)" everywhere the name renders — the model picker
included — because those models are plan usage: this app records token
counts for them like any run (quotas are token-based), but no per-token
dollar cost exists or is assigned for them anywhere. When the device
holds both logins and the API key is the active one, the name is left
alone and the dormant sign-in is surfaced in `auth` and in the Providers
tab: the two kinds are never silently conflated.

**Hands-off, verified against OpenCode v2.4.5** (throwaway home, dummy
credentials): the *active* connection decides which catalog OpenCode
serves (OAuth active → the plan's models; key active → the API catalog).
Neither a delivered `provider.openai.apiKey` in `opencode.json` nor an
injected `OPENAI_API_KEY` environment variable displaces an active OAuth
login's catalog, so hub credential delivery and local key injection
cannot silently shadow a subscription. Delivery also structurally
cannot touch the credential: it reads and writes only the device's
`opencode.json`, while the OAuth credential lives in OpenCode's own
credential store, which no hub code path reads or writes (pinned by
test: a delivery's file requests are the config path only).

**Guided connect** (Settings → Providers & models → Add models) explains the
device-local sign-in, gives the variant for the device — `opencode auth
login` → OpenAI → "Sign in with ChatGPT" in a browser, or the headless
ChatGPT sign-in the same command offers when the device has none — and
offers a Check again that re-runs discovery so the user sees the models
appear. The hub does not run the sign-in: it is the device user's own
account and browser session.

**Scope limits.** Detection exists only for the local device: no
existing hub-to-device channel can run the auth listing on a remote
device, and reading a remote credential store directly would move token
values across the wire, so a remote device gets the guided connect and
the discovery re-check without a detected state (its models still appear
once it signs in — they always did). Only OpenAI's OAuth login is
recognised as a subscription; other providers' OAuth logins are not
labelled as one.

## MCP connector management

Owners/admins define MCP servers
once on the hub and deliver them per device into the device's OpenCode
config, so the agent there can use their tools. Local servers run a command
on the device; remote servers are reached over HTTP.

**Config shape.** OpenCode's current config shape
(`https://opencode.ai/config.json`) is `mcp.servers.<name>`:

```json
{
  "mcp": {
    "servers": {
      "filesystem": {
        "type": "local",
        "command": ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        "environment": { "API_TOKEN": "..." }
      },
      "jira": {
        "type": "remote",
        "url": "https://jira.example.com/mcp",
        "headers": { "Authorization": "Bearer ..." }
      }
    }
  }
}
```

The direct `mcp.<name>` shape in older docs is deprecated in that schema
(and `opencode mcp list` on v2.4.5 ignores it); the hub never writes it.
Enabled is the absence of a key, not an `enabled` field. The hub only ever
delivers enabled servers, so it omits the key; a disabled server's entry
comes off the device instead of being written back with `"disabled": true`. `cwd`,
`timeout`, `oauth` and friends are not managed by the hub — the delivered
entry is exactly the hub definition, nothing else.

**Hub storage.** `mcp_servers` (org, name, type, command/URL in the clear,
sealed environment/headers, enabled flag) holds one definition per org and
server name. The command/URL are shown in the list; environment variables
(local) and headers (remote) are sealed with AES-256-GCM under
`INSTANCE_SECRET_KEY` exactly like provider credentials — the API reports
only whether any are stored, never a value, and they are decrypted in memory
for one delivery call only. A definition's `enabled` flag is org-wide;
delivering pushes the current flag to the device.

**Delivery.** Explicit, per device and server, from Settings → Providers
(`POST /api/devices/:deviceId/mcp/:name/deliver`, owners/admins;
`DELETE …/deliver` removes it), over the same files-API read-modify-write
channel as credential delivery:

- The existing file is read first (missing = start from `{}`), only the one
  `mcp.servers.<name>` entry is set, and everything else is preserved. A
  file that is not valid JSON — or whose `mcp` / `mcp.servers` is not an
  object — is never clobbered; delivery refuses with 422.
- A device-owned server is never overwritten. When the file already holds an
  entry for the name — under `mcp.servers` or as a deprecated direct
  `mcp.<name>` entry — delivery answers 409, unless that entry is the one
  this org previously delivered (see below), which is the update case
  (re-deliver after editing the definition, or after toggling it off/on). A
  device user's own MCP server is therefore never destroyed or silently
  replaced.
- What the hub records is `device_mcp_servers` (org, device, name, type,
  keyed hash of the canonical delivered entry, enabled flag, timestamps) — a
  hash identifies the delivered entry without carrying its secrets. Removal
  deletes the entry only when the on-device value still hashes to the
  delivered one; if the device user changed it meanwhile, removal answers
  409 instead of deleting their server. The plaintext environment/headers
  are never logged, returned or audited (audit actions
  `mcp.server.set` / `mcp.server.delete` / `mcp.server.deliver` /
  `mcp.server.undeliver` carry only the name, type and device).
- Deleting a definition, disabling it, or changing its target takes the
  delivered entry off every device the hub can reach, right then. A device
  that's off, disconnected, or holding a hand-edited entry keeps its delivery
  row, marked stale with the reason, so Apps & tools can still offer to
  sync it away (`definitionDeleted` in the status) and the retry described below can
  still find it. The hub won't deliver a disabled server at all: writing
  `"disabled": true` used to be the documented way to turn one off on a
  device, and it left the plaintext secrets sitting in that device's config.

**Scope limits — read these before relying on delivery.** The config file is
global to the device user, so a delivered server is device-wide and
persistent until removed: it is *not* scoped to one org, conversation or
run, and a second org delivering a different server with the same name to
the same device gets a 409 while the first delivery stands. Delivery is
only for `open-terminal` (remote) devices; a local device runs its agent on
the hub host and uses the hub host's own OpenCode config, which the hub
does not manage. Remote servers that need OAuth login cannot be delivered
from the hub — run `opencode mcp auth` on the device instead. Clearing a
stored environment/headers map from the UI is not offered: edit replaces
the map when new values are entered and keeps the stored ones when the
field is left blank; delete the definition and recreate it to clear them.

**Per-device MCP status** in Settings → Apps & tools comes from the hub rows, not
from reading the device config: `GET /api/devices/:deviceId/mcp` carries
one row per hub definition (plus surviving deliveries of deleted
definitions) with `enabled`, `selected`, `delivered`, `deliveredEnabled`,
`deliveredAt`, and `credentialsStale` with its reason when the device is
still holding credentials the hub has changed. A server the device user
configured by hand only shows up as a 409 when delivery is attempted — the
hub does not inventory device-owned servers.

**Each device has its own selection, and sync reconciles to it.** The owner
checks servers per device in Settings → Org MCP Servers
(`PUT /api/devices/:deviceId/mcp/selection`, one checkbox at a time, never a
whole list a stale tab could send back), and `POST …/mcp/sync` makes the
device match: selected, enabled servers that still point at the target the
owner chose get delivered, and every other hub-delivered entry comes off —
disabled, deleted, unchecked, or suspended by a target change. Removal
deletes the entry, plaintext environment and headers included; it doesn't
flag it disabled and leave the secrets there. An entry the device user edited
by hand isn't deleted behind their back, either. Sync reports it as skipped,
marks it stale, and a forced sync (`?force=true`) is the owner's explicit
override. A selected server the hub can't validate right now — DNS is down, a
secret won't open — keeps its entry and goes stale instead, because a
transient outage on the hub shouldn't delete working config from somebody's
desktop.

Selections are bound to the target exactly like chat opt-ins, tombstones
included, so repointing a name drops it out of every device's chosen set until
the owner checks the new target themselves. Entries delivered before
selection existed aren't seeded as chosen. The hub can't prove which target
the owner saw when they landed, so the status shows them as "on the device,
not selected" and one checkbox keeps them; otherwise the next sync takes them
off.

**Stale credentials get retried, and runs won't use them.** Rotating or
deleting a personal credential, disabling a server, deleting it, or changing
its target all try every device holding the entry immediately. Whatever the
hub can't reach is marked stale with the reason, and that state is visible in
the device status and in Settings rather than being a warning shown once and
forgotten. The hub retries when the owner reconnects the device and again
before any run starts on it — that second check is the one that matters for a
desktop that was asleep for a week, since nothing about waking up tells the
hub anything. If an entry still can't be fixed, the run doesn't start with
credentials the owner already revoked; the error names the server and the
reason, and a sync (forced, when the entry was hand-edited) clears it.
Deselecting a server counts as revoking it, and so does an entry
delivered before per-device selection existed, since the hub can't prove
which credentials that copy holds — a boot-time pass flags any clean
delivery that isn't in its owner's current selection with an enabled
definition behind it. A server nobody revoked that the hub merely
couldn't check, because its DNS now answers privately or its stored
secrets won't open, is a different kind of stale: it's shown and
retried, a forced sync takes it off, but it doesn't block the device.
The marker itself commits in the same transaction as the change that
caused it, and a delivery already in flight rechecks the definition,
the selection and the credentials under the same lock before it records
itself, so neither a crash nor a slow sync can leave a revoked entry
looking clean.

**A local device has no MCP or skill sync, and the hub says so.** Syncing one
used to record delivery rows and report a success count without writing a
file anywhere. Writing the hub host's own `opencode.json` isn't the missing
implementation, either: that file is global to the hub's OS account, so an org
stdio command delivered there would load in every hub-local run regardless of
the operator flag below, of the conversation's opt-ins, and of whose run it
is. Hub-local runs already get MCP servers per conversation and skills in the
prompt, both consent-checked at run start, so both sync routes refuse a local
device with that explanation.

Skill sync honours the member's opt-out the same way the prompt builder does.
Skills they've disabled — or all of them, when they've opted out wholesale —
aren't delivered, and the prune pass takes delivered copies out of OpenCode's
discovery directory, so pressing the combined sync button can't quietly undo
the opt-out for device runs. A copy the device user edited by hand is the
exception, as it is for MCP entries: the sync reports it as skipped rather
than deleting their version, and a forced sync is what removes it. The chat picker shows up whenever skills *or*
plugin rules exist, since the opt-out controls both.

**Plan mode attaches no MCP server, and stops the run if the agent
reaches for one.** A hub-local run doesn't attach org servers in plan
mode at all, and it doesn't even resolve DNS for them. There's no
reliable way to classify an MCP server's tools as read-only from the
hub: the names are the server's own (`github_create_issue` matches no
verb list, and a server can call a write tool `read` if it likes), and
ACP gives the hub no per-tool capability it could trust instead. A
remote run's OpenCode still loads whatever its own config holds, so
the ACP guard is an allowlist of the read and search tools OpenCode
actually ships, rather than a denylist of mutating verbs or a list of
plausible names — a guessed name like `read_file` or `search` isn't a
built-in, it's a free name a custom tool file can claim. The guard
reads tool updates as well as announcements, since an agent may report
a call for the first time in its terminal update. The one exception is
the hub's own desktop server, namespaced, whose read-only half is
classified by the code that serves it — the route refuses the mutating
tools itself — and even that only counts when the run actually
attached it, so a server in a device's config can't borrow the name.

Two limits are worth stating plainly, because the headline used to
claim more than the code can do. On a remote device, OpenCode may
still *start* a server from its own config when the session opens —
the hub has no per-run switch for that file, and rewriting a global
config around each run would race every other run on the machine. And
a tool-call notification isn't a gate when the device lets tools run
without asking: where the agent requests permission, cancelling the
request really does stop the tool, but an auto-allowing device reports
the call as it starts, so the hub stops the turn and tears the session
down without being able to promise the tool did nothing first. The
error says exactly that and names the tool. OpenCode's own plan mode,
which the hub applies whenever the agent offers it, is the layer that
keeps its built-in write tools off; the guard is the backstop for
everything else. If a server shouldn't even start on a device, take it
off that device's selection and sync.

**An opted-in server attaches, or the run doesn't start.** The picker marks a
server the hub won't run hub-locally, with the reason, and it keeps a disabled
server visible while a chat has it switched on so the member can switch it
off. On a device chat the picker explains that the device's own selection
governs instead of pretending its checkboxes do something. Server-side, a
local server the operator hasn't allowed, a disabled or deleted definition,
an unopenable secret and a remote URL that fails validation all refuse the
prompt before any message or quota is spent. Running anyway with the tools
quietly missing was the bug; running without a server is still available, as a
choice the member makes with the reason in front of them.

**The two operator flags.** Both are exact `=1` opt-ins, both default off, and
neither is something an org admin can change from inside the app.

| Flag | What it allows | Why you'd leave it off |
|---|---|---|
| `MOREHELM_ALLOW_HUB_LOCAL_ORG_MCP=1` | Org-defined `local` (stdio) MCP servers attach to hub-local chat runs, so their command runs on the hub host as the hub's OS account, with the member's merged personal credentials in its environment. | Org admins aren't instance admins. With this on, anyone who can define an org MCP server can get a command executed on the hub by a member who opts in. Leave it off unless the hub is single-user or every org admin is already trusted with the host. Devices are unaffected either way: a local server synced to a member's own machine runs there. |
| `MOREHELM_MCP_ALLOW_PRIVATE=1` | Remote MCP URLs may resolve to private, loopback and link-local addresses, which is what a LAN or tailnet MCP server needs. | It's the SSRF boundary for remote MCP. With it on, an org admin can point a server at the hub's own admin ports, the cloud metadata address, or anything else the hub can reach, and the rebinding limit below applies to all of it. Turn it on when your MCP servers genuinely live on your network and your org admins are trusted. |

Neither flag changes plan mode, and neither one makes a local device syncable.

**Consent is bound to the target, not the name.** A member's per-chat
opt-in and their personal sealed credentials both pin a hash of the whole
execution target — type, command, URL, and the org environment/headers
members never see (an HMAC under `INSTANCE_SECRET_KEY`, so the pin leaks
none of it). If an admin repoints the name, edits the hidden environment,
or deletes and recreates the server, the opt-in suspends and the personal
credentials are dropped until the member chooses the new target
themselves; toggling some other server doesn't quietly re-consent, and
forks don't carry MCP choices at all. Opt-ins stored before this binding
existed read as off.

**Remote URLs fail closed, with one honest limit.** Chat, delivery, sync
and credential resync all revalidate a remote server's URL right before
use: DNS that errors, answers nothing, or touches a blocked range refuses
the server with the reason shown, including definitions stored before
validation existed. Saving stays lenient about a hostname that simply
doesn't resolve yet. What validation can't do is pin the connection —
OpenCode resolves the hostname again when it connects, on the hub or on
the device, and neither ACP nor its config file can carry a pinned IP
with the right SNI/Host. Split-horizon or fast-flipping DNS can therefore
still show the hub a public answer and the connector a private one.
Closing that window for real means proxying MCP traffic through the hub;
until then, treat remote MCP hostnames as admin-trusted and keep
`MOREHELM_MCP_ALLOW_PRIVATE` off on multi-tenant hubs.

**Test coverage.** The config shape above matches the
`https://opencode.ai/config.json` schema and OpenCode's `mcp add` writer
(which writes `mcp.servers.<name>`). The merge/remove ownership rules are
covered by unit tests (`test/mcp.test.ts`) and the deliver/remove/tenancy
paths by route tests against the fake Open Terminal server
(`test/providers.test.ts`, "mcp connector management"). Live tool loading on
a device depends on the configured MCP server command or remote endpoint
being reachable from that device.

## Local providers

Ollama, LM Studio, vLLM, and any other OpenAI-compatible endpoint can be a
first-class provider option per device, with its models in the same picker
as the cloud providers. Endpoints are per-device and loopback by default —
a device's loopback endpoint is never sent to another device.

**Kinds and defaults.** `ollama` (`http://127.0.0.1:11434`), `lmstudio`
(`http://127.0.0.1:1234`), `vllm` (`http://127.0.0.1:8000`), and `custom`
(any OpenAI-compatible `/v1` server, with an explicit model list). A blank
base URL in the form means the kind default for a built-in kind; a custom
endpoint needs a URL and its model ids. Base URLs are normalised
(`http(s)` only, no credentials, host required, trailing slashes stripped)
and the path is kept as entered. A custom provider id must not collide with
a built-in local id (`ollama`/`lmstudio`/`vllm`); colliding with a *cloud*
provider id is allowed and shadows that provider's picker row for the
device.

**Hub storage.** `device_local_providers` (org, device, provider, kind,
base URL, stored model list for custom endpoints, optional sealed API key,
delivery fields, timestamps; one row per org/device/provider id) holds
the configuration. Built-in kinds discover their models live, so their
stored list is empty; a custom endpoint's stored list is the single source
of truth everywhere (display == delivered map). Endpoint writes are
audited as `local.provider.set` / `local.provider.delete` /
`local.provider.deliver` / `local.provider.undeliver` with only the
provider, kind, device and a `hasApiKey` boolean in the metadata.

**API keys for endpoints that require one.** Most local servers are
keyless, though some OpenAI-compatible endpoints require a `Bearer` API key.
The endpoint form takes an optional key: it is sealed with AES-256-GCM
under `INSTANCE_SECRET_KEY` exactly like a provider credential
(`api_key_ciphertext`, schema v12), write-only — never returned by any
API, logged or audited; the list reports only `hasApiKey`. In a PUT, a
string replaces the key, `null`/`""` clears it, and omitting the field
keeps the stored key. The key is decrypted in memory only, in three
places: the hub's discovery probe sends it as `Authorization: Bearer …`;
a local run carries it inside the injected config entry (below); a
delivered entry carries it into the device config the same way. When the
stored ciphertext cannot be decrypted (rotated instance key), the
endpoint is probed and run keyless, so it fails with the endpoint's own
401/authentication error rather than a hub error.

**Discovery.** `GET /api/devices/:deviceId/providers` merges the configured
endpoints into the agent-reported list (`apps/server/src/local-providers.ts`,
`mergeLocalProvidersIntoDiscovery`). The hub probes the endpoint directly
(6 s per request, 10 s overall per row), sending the endpoint's stored API
key as a `Bearer` header when it has one — without it an auth-requiring
endpoint answers 401 and the row reports `available: false` with "answered
HTTP 401" — following OpenCode's own rules:
Ollama reads `/api/tags` then `/api/show` per model and keeps only models
whose capabilities include `completion`; LM Studio reads `/api/v1/models`
(the OpenAI-compatible `/v1/models` only lists *loaded* models) and keeps
`llm`/`decision` types; vLLM checks `/health` then `/v1/models` and keeps
models with `owned_by === "vllm"`; a custom endpoint reads `/v1/models`.
An unreachable endpoint is a provider row with `available: false` and a
human error, never a discovery failure; an endpoint that answers with no
models is an empty provider row, not a crash. A configured row *replaces*
the agent-reported row for the same provider on a local device (the
configured endpoint is authoritative — a run sees it through the agent
environment below); on a remote device it is appended only when the device
does not already offer that provider. A rows-load failure never fails
discovery. `POST /api/devices/:deviceId/local-providers/:provider/discover`
(local devices only) probes one endpoint on demand and returns its models
— a failed probe is a 200 with an `error` field — so a custom endpoint's
model list can be filled from the endpoint instead of typed by hand.

**Model facts, and the rule behind them.** A probe keeps what the server
stated, labels which number is which, and leaves a fact absent rather than
guessing it. Absence means unknown everywhere this data travels — in
`ProviderModel` (`packages/shared/src/model-facts.ts`), in the picker, in
anything that later budgets against a window — and a missing fact must never
quietly become a default, a neighbour's value, or a zero somebody might
divide by. If you're building on this and a fact you want isn't there, the
honest move is to say the server didn't report it and let the feature degrade,
not to fill the gap.

Context is three numbers, because one model entry routinely carries three and
only one describes what a request gets. `context.served` is the window the
model is loaded at right now, and it's the only one that may become a limit a
harness compacts against, a meter denominator, or a budget. `context.ceiling`
is the most the server says it could allocate. `context.native` is what the
weights were trained for, which servers run far below and occasionally past.
Beside them sit `loaded`, `vision`, `reasoning` (with `effortLevels` when the
server named any) and `quantization`, each present only when stated in a shape
the hub understands.

For a `/v1/models` entry the served order is llama.cpp's `meta.n_ctx`, then
`context_length`, then vLLM's `max_model_len`, which despite the name is the
served window. For example, an endpoint entry may report
`context_length: 549120` beside `max_context_length: 8192` and
`native_context_length: 1048576`, where reading the cap first once showed a
half-million-token model as "8k ctx". A ceiling below the served window
doesn't survive at all, since the allocation sitting next to it already
disproved it and "549k loaded · 8k max" helps nobody. An unloaded model gets
no served window whatever its entry claims, because nothing is allocated for
it. One honest limit remains: an OpenRouter-style proxy means a maximum by
`context_length`, and the hub can't tell that payload apart from a local
server's, so a custom endpoint pointing at such a proxy gets the maximum
where a local server would give the loaded window.

Each kind answers from its own surface. Ollama's `/api/ps` says who's loaded
and at what window, while `/api/show` gives the training window (read through
`general.architecture`, so a vision tower's key can't win by listing first),
the capability list and the quantization. A failed `/api/ps` and an empty one
are different answers, and the probe keeps them apart: failure leaves `loaded`
absent, an empty list honestly says nothing is loaded. LM Studio's
`loaded_instances` answers loaded directly, the smallest instance window is
served, and `max_context_length` stays a ceiling even when it's all an
unloaded model offers. A vLLM list is a list of what's running, so its models
are loaded at `max_model_len` and the probe reads nothing else, because vLLM
volunteers nothing else. Custom entries are read field by field — `loaded` or
`status.value`, `architecture.input_modalities`, `quant` or `meta.ftype`,
`display_name` — with every fact naming its source in the code.

Discovery may also ask a custom endpoint for `/props`, which is where a
llama.cpp-shaped engine describes the one model it holds. That's an opt-in on
the probe (`includeModelProps`) that discovery sets and the pre-run probe
deliberately doesn't, because a run waiting on an answer shouldn't spend a
second request on picker detail. The `model_alias` has to match a listed id
exactly, any failure leaves the models as `/v1/models` described them, and
only two facts may cross: vision and reasoning effort. The rest of `/props`
is a chat template, a filesystem path, sampler defaults and a media marker,
none of it the hub's to forward, and an allowlist is how that stays true when
the payload grows a field. Context doesn't cross either, since `/v1/models`
already carries the engine's `n_ctx` and a second source only creates a
disagreement nobody can adjudicate.

Metadata is untrusted input that lands in pickers and dialogs, so strings lose
their control characters, a quantization past 80 characters is rejected whole
rather than truncated into a different quantization, and effort levels have to
look like levels (`low`, `xhigh`) with at most eight of them. A server that
lists one id twice gets the smallest window anyone claimed, since a request
can land on either instance; facts with no safe direction — loaded, vision,
quantization, the training window — drop entirely when entries disagree,
because the hub doesn't know and absence is how it says that. Nonsense numbers
don't become windows either: fractions below one, zero, negatives and anything
past a hundred million tokens are discarded rather than clamped.

The picker shows one labelled number per option ("549k loaded", "256k max ·
not loaded"), since a native dropdown row has no room for the story and a bare
"256k ctx" was the original bug. The chosen model gets the full line in the
right Workspace Panel's **Overview** tab and on the New Chat composer, Settings lists every fact, and a
model whose server said nothing says exactly that. The wording lives in pure
helpers in shared, tested from the server suite, because the web app has no
test runner and these sentences are behaviour.

**Captures guard the field semantics.** `apps/server/test/fixtures/model-facts.json`
holds read-only captures from a live Unsloth Studio, a live Ollama and a live
llama.cpp, sanitised where a payload carried a template or a path, plus LM
Studio and vLLM shapes that are labelled as documented rather than captured
because neither was running to ask. When you touch a probe, capture first and
code second: a failure against a documented shape is a prompt to go get the
real payload, not proof about a server. And if a server starts volunteering a
new field, it needs a capture showing what the field meant on a model whose
truth you knew some other way — the name alone isn't evidence.

**Local runs.** A local run receives the device's endpoints through the
agent environment: the hub injects `OPENCODE_CONFIG_CONTENT` (a JSON
document `{providers: {<id>: <entry>}}`) into the ACP child's `extraEnv`
in `resolveHarnessOptions` (`apps/server/src/routes/chat.ts`), for the
discovery probe and for runs. Built-in entries carry only
`settings: {baseURL: <origin>/v1}`; a custom entry also carries `name`,
`package: "@opencode/ai/providers/openai-compatible"` and its explicit
`models` map. An endpoint with a stored API key carries it in the same
`settings` object as `settings.apiKey`: with OpenCode's `openai-compatible`
provider, the turn completes with `settings.apiKey`, while a keyless entry
fails with "provider authentication required" and `options.apiKey` is not
honoured. OpenCode layers that document over
the user's real config — it does not replace it — so a non-default
endpoint works with no manual `opencode.json` edit. Default loopback
endpoints work with zero config even without it. Two facts worth knowing
if this is revisited: OpenCode v2.4.5 ignores the `OLLAMA_HOST`
environment variable, and there is no `OPENCODE_CONFIG` variable or
`--config` flag in v2.4.5.

Before building that document the hub probes each custom endpoint once,
so a model whose server reported a served window (`context.served`, never a ceiling or a native window) carries
`{limit: {context: N}}` in the models map instead of `{}`. That matters
because OpenCode is what decides when to compact and how much history to
send, and a guessed window either compacts far too early or runs into a
hard refusal mid-task. The shape comes from OpenCode's own published
schema (`Config.ModelEncoded`, where `limit.context`, `input` and
`output` are all optional integers) and was spiked against the installed
v2.4.5: `{limit: {context: 549120}}` loads and lists fine, while a bogus
limit field drops the provider entirely. Only `context` is written,
since the hub knows nothing about an endpoint's output cap.

The probes run in parallel under a 3 s overall deadline each, with the
endpoint's stored key and the usual SSRF pinning. The deadline covers the
whole probe rather than just the fetch, because DNS resolution has no
timeout of its own and a dead `.local` name can sit in the resolver for
tens of seconds before a socket exists to time out. Every configured
custom endpoint gets probed, including powered-off ones and ones this run
won't use — the document describes the device's endpoints, and the
builder isn't told which model the run selected — so the deadline is what
keeps that cheap: a shelf of dead endpoints costs one deadline in
parallel, not one each, and even a cloud-model chat on a device with a
hanging custom endpoint waits at most 3 s for it. Narrowing the probe to the selected provider would mean threading that
provider down from the chat route and remains a possible future optimization.
Every probe fails soft — an endpoint that's down, hanging past the
deadline, answering 401, or simply not reporting a served window leaves
its models at `{}`, exactly as before, and no default is ever invented. Nothing is persisted, so the
next run probes again and a model reloaded at a different context is
picked up rather than fought. Built-in kinds aren't probed here at all:
their entry is just a base URL and OpenCode discovers their models (and
LM Studio's loaded instances) itself.

**Remote runs.** A remote device's agent only sees an endpoint once it is
delivered into that device's OpenCode config
(`POST /api/devices/:deviceId/local-providers/:provider/deliver`,
owners/admins; `DELETE …/deliver` removes it), over the same files-API
read-modify-write channel as credential and MCP delivery
(`apps/server/src/device/local-providers.ts`). The delivered entry is the
v2 shape `providers.<id>.settings.baseURL` (custom entries also carry the
`@opencode/ai/providers/openai-compatible` package and their models map),
with `settings.apiKey` alongside when the endpoint has a stored key —
written in plaintext into the device config, exactly like credential
delivery writes `provider.<id>.apiKey`, since the config file is the only
hub-to-device channel. Changing only the key marks the delivery stale
(the delivered hash covers the whole entry, key included) until it is
re-delivered.
Ownership mirrors credential/MCP delivery: 409 when the device already
holds its own entry for the provider — under `providers.<id>` *or* the
legacy `provider.<id>` shape — unless it hashes to this org's previously
delivered entry, which is the update/re-deliver case. Removal is guarded
by hash and answers 409 when the on-device entry changed since delivery.
Deleting the endpoint row refuses 409 while a delivery stands. Reconfiguring
an endpoint while it is delivered does not touch the device; the list
reports `deliveredStale` until it is re-delivered. The hub never probes a
remote device's loopback — a remote endpoint the device does not offer is
reported as "not delivered to it yet", and a delivered one the device
still does not offer as "delivered but the device offers no models — is
the server running on the device?".

**Context size on a remote device.** OpenCode 2.4.5 gives a model without
`limit.context` a size of 200,000, reports that to the hub and compacts by it
(checked with a real `opencode acp` and a throwaway home). A delivery carries
no size, because the model can be loaded again at another one at any time.
Instead the hub updates the size right before each run
(`refreshDeliveredContextSizes`, `apps/server/src/device/local-providers.ts`):
it runs one `curl` for `/v1/models` on the device (`POST /execute`, address
and key passed as environment variables), writes the loaded size as
`limit.context`, and takes it out again when the model is not loaded.

- Only Unsloth and custom endpoints the hub delivered are checked, and only
  the one the run uses. A chat without a chosen model checks all of them.
- Only an entry that is exactly what the hub wrote is changed. If the
  computer's owner edited it, even just the size, it stays as it is. If the
  file changes while the model server is being asked, nothing is written until
  the next run.
- `delivered_sha256` then holds three fingerprints, `<settings>+<entry before
  the last write>+<entry after it>`. The delivery is not shown as out of date,
  and the hub still knows its entry when the answer to a write got lost.
- A failed check never fails the run and changes nothing.
- Runs by somebody the device is shared with do not write to it.
- It needs a POSIX shell and `curl` on the device, so on Windows the size
  stays unknown.
- A model that loads only when the run starts gets its size on the next run.

A workspace-shared model is asked by the hub itself, for the model the run uses.

A reported size of exactly 200,000 counts only for a cloud provider in
OpenCode's catalog (`reportedContextSize`). For anything else the meter says
the size is unknown.

**Model values with slashes.** Model ids may contain slashes (LM Studio
keys look like `qwen/qwen4-35b-a3b`, so the picker value is
`lmstudio/qwen/qwen4-35b-a3b`). `parseModelRef` splits on the *first*
slash only, and the existing `session/set_config_option` path applies a
local model exactly like a cloud one.

**Scope limits — read these before relying on delivery.** Delivery is
device-wide and persistent, exactly as with credentials and MCP servers:
a delivered endpoint is not scoped to one org, conversation or run, and
the config file is global to the device user. A custom provider id
colliding with a cloud provider id shadows that cloud provider for the
device. The `credentials` array in `GET /providers` may include local
provider ids (from discovered model ids) with `hubStored: false`; the
Settings UI filters that section to hub-stored rows only.

**Test coverage.** The probe rules, merge/remove ownership, Bearer API key
sealing/delivery, key-only staleness, and route paths are covered by unit
tests (`test/local-providers.test.ts`) and route tests against the fake Open
Terminal server (`test/providers.test.ts`, "local providers"). With
OpenCode's `OPENCODE_CONFIG_CONTENT` injection, local endpoints (Ollama,
LM Studio, vLLM, Unsloth Studio, and auth-requiring OpenAI-compatible
servers) appear in discovery and accept `session/set_config_option` model
selection. Live end-to-end inference against a specific local runtime
(including remote delivered endpoints and vLLM) depends on the runtime and
model installed on that machine.

## Why `opencode serve` was not used

OpenCode's server mode exposes `GET /api/model` and `/api/provider` (Basic
auth, username `opencode`, password = the per-start random server password)
to list models — but `opencode serve` needs a managed long-lived server per
device with its own password and port, unreachable on remote devices through
the existing Open Terminal connection. ACP config-options discovery returns
the same catalog over channels the hub already has. Two quirks worth knowing
if this is revisited: `/api/provider` can return `[]` even when `/api/model`
lists models (providers must be derived by grouping models), and Bearer auth
with an empty username does not work — only Basic `opencode:<password>` (or
the equivalent `?auth_token=` query).

## Web UI

- **New Chat & active chat composer** — a model select in the bottom bar of
  the chat composer (for both new conversations and open chats), grouped by
  provider, with the device default marked; hidden while the harness is not
  OpenCode. Changing it on an open chat PATCHes the conversation and applies
  from the next run (disabled while a run is in flight). A stored model the
  device no longer offers still shows, marked "(no longer offered)"; the next
  run fails fast with the reason. Each option carries one labelled context
  number, the chosen model gets its full fact line in the right Workspace
  Panel's **Overview** tab beside the run context meter (see `docs/usage.md`),
  and a switch the last run certainly wouldn't have fit asks first without ever
  blocking.
- **Settings → Providers & models** (owners/admins) opens with **Models on
  your computers**: for each of the person's own computers, the models
  grouped by where they come from (a model server, a key sent from MoreHelm,
  the computer's own setup, a workspace share), or one sentence on what is
  wrong with the hub's exact reason under Details. A stored key the computer
  lacks shows there with **Send to computer** (deliver) and, once sent,
  **Remove from computer**, plus **Send again** when the stored key is newer
  than the copy sent (`updatedAt` against `deliveredAt`). At most three
  computers are checked at once, because a browser allows six connections per
  site and one that does not answer holds its request for 30 seconds. Below
  are the workspace-shared servers and the saved API keys, each only when
  there are any. **Delete key** clears a stored key (two-step confirm).
- **Add models** asks where the models come from, then shows only that form:
  a model server on a computer (with Scan), a server shared with the whole
  workspace, an API key (provider + key + optional env var), or a ChatGPT
  sign-in.
- **Add models → A ChatGPT sign-in** — per computer: the detected sign-in
  state for a local device (connected and active / connected but not the
  active login / not connected / could not check), the sign-in steps for the
  device (browser or headless variant), and a Check again that re-runs
  discovery. A
  subscription-active OpenAI provider is named "OpenAI (ChatGPT
  subscription)" in the model selects as well; a dormant sign-in is
  called out under the computer, never merged into the active API-key
  login's identity.
- **Model servers** (local providers) are listed under their computer (base
  URL, models, sent / changed since it was sent / not sent for remote
  devices, endpoint errors) with Edit, Share, Find models (discover, local
  devices), Send to computer / Send again / Remove from computer (remote
  devices) and Delete, which a sent server offers once it is removed from
  the computer. The model select in the
  composer also surfaces an unavailable provider's error directly beneath it.

## Unsloth Studio

On a remote computer, the models in a sent Unsloth entry follow what Studio
lists: the hub asks through the computer when its owner opens the model
picker, and before a chat. A model downloaded later needs no typing and no
second send. A custom endpoint keeps the models that were typed in.

Unsloth Studio is a first-class local provider kind (`unsloth`, default
`http://127.0.0.1:8888`) with Bearer API key support (`sk-unsloth-...`, stored
sealed under `INSTANCE_SECRET_KEY`).

- **Live model discovery:** On local devices, MoreHelm queries
  `<origin>/v1/models` live (preserving namespaced model IDs such as
  `unsloth/gemma-3-27b-it-GGUF` and forwarded IDs such as `ollama/qwen3:8b`) so
  the picker reflects what Studio currently serves rather than a stale manual
  list. A soft-fail `<origin>/api/capabilities` handshake surfaces optional
  version and endpoint flags (`chat`, `embeddings`, `transcription`, `images`,
  `serverToolsAdvertised`).
- **Remote devices:** Because the hub cannot reach a remote device's loopback,
  remote delivery uses the OpenAI-compatible provider entry with the manually
  entered model list.
- **Tool-execution fence:** MoreHelm **never** sends `enable_tools` (or
  `enableTools`) to a model server. Tools always run on the user's device,
  under device ownership, approvals, and audit logging.
- **What stays Studio's job:** Downloads, quantization fit, KV tuning, engine
  choice, and loading/unloading models stay inside Unsloth Studio. If Studio
  exposes compatible transcription or embeddings endpoints, you can point
  `LOCAL_TRANSCRIBE_URL` at Studio separately; MoreHelm does not load or
  unload models on your behalf.

## Scope & limitations

- The hub never performs a provider OAuth flow itself: a ChatGPT sign-in
  happens on the device, in the device user's own browser/session, and is
  only detected and labelled (see "ChatGPT subscription"). Per-provider
  usage limits are not enforced separately from workspace/user token quotas.
- A model change mid-run applies to the *next* run; the in-flight run keeps
  its model.
- The live database schema is maintained in `apps/server/src/db.ts`.
