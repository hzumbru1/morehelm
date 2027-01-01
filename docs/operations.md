# Operations & workspace readiness

Upgrade checks, container readiness waiting after a recreate, one shared
OpenChamber per org, and chat attachments in MoreHelm's native chat. Schema
additions: `chat_attachments`, `messages.attachments_json`.

## 1. Upgrade checks (OpenChamber / OpenCode / Open Terminal)

Checks only — nothing is ever pulled, installed or restarted by a check.
An instance admin runs one on demand (`POST
/api/admin/system/upgrade-check`, audited as `system.upgrade_check` with
component names only) and sees the last result in **Settings → Instance →
Effective runtime** (`GET /api/admin/system` carries `upgradeCheck`, `null`
until a check runs; `GET /api/admin/system/upgrade-check` returns the last
result or `{ checkedAt: null, components: [] }`). A scheduled check is
opt-in: `UPGRADE_CHECK_INTERVAL_MS` (default `0` = off) starts an
in-process timer in `src/index.ts` only, following the audit-retention
scheduler pattern (`src/upgrade-check.ts: startUpgradeCheckScheduler` —
non-overlapping runs, `unref`d, stopped on shutdown). The last result lives
in memory only; a restart clears it until the next check.

How each upstream's latest version is determined:

| Component | Latest version source | Installed version source | Release/changelog link |
|---|---|---|---|
| OpenChamber | Latest GitHub release of `openchamber/openchamber` (`tag_name`, `html_url`) | Tag of the effective provisioning image (Settings → Instance → `OPENCHAMBER_IMAGE` → built-in default) | The release's `html_url` |
| OpenCode | Latest GitHub release of `anomalyco/opencode` | `opencode --version` on the hub host | The release's `html_url` |
| Open Terminal | Latest GitHub release of `open-webui/open-terminal` (`tag_name`, `html_url`) | Tag of the effective provisioning image (Settings → Instance → `OPEN_TERMINAL_IMAGE` → built-in default) | The release's `html_url` |

Notes and limits:

- **OpenCode repository:** `sst/opencode` redirects (`301 Moved
  Permanently`) to `anomalyco/opencode`, so the checker queries
  `anomalyco/opencode` directly.
- **GitHub releases API:** The checker uses the unauthenticated GitHub
  releases API rather than the GHCR tags API (which requires registry token
  auth). The anonymous 60 requests/hour limit comfortably covers on-demand
  and daily scheduled checks; rate-limited lookups are reported per
  component instead of failing the whole check.
- **A floating `latest` image tag cannot be compared**: when the effective
  image tag is `latest` (the built-in default for both images), `upToDate`
  is `null` with a note — pull the image to get the newest build. Pin a
  version tag in Settings → Instance to get a real comparison.
- **OpenCode is usually not installed on the hub** (remote runs use the
  OpenCode installed on each device), which is reported as "not installed"
  with the latest version alongside it, not as a check failure.
  Per-device OpenCode versions are **not** probed — that is still a manual
  check on the device (`opencode --version`; the agent-health probe only
  reports availability). A remote device running an old OpenCode is not
  flagged by this check.
- **Applying an update is still explicit**: the check never triggers
  `POST /api/admin/system/update`. That route (pull + recreate) is unchanged.

## 2. Readiness wait after a recreate

An Open right after `POST /api/admin/system/update` recreates a container
could previously fail transiently (`502`) because the hand-off did not wait for
container readiness.

Two readiness waits work together:

- **`recreate()` waits during update.** The provisioner's recreate polls the
  loopback `GET /` until it answers below 500 (60 s budget, rollback on
  timeout) — covered by `test/update.test.ts` ("reports ready only after
  bounded loopback polling").
- **`GET /api/workspaces/:id/open` waits before hand-off.** To prevent
  transient `502` responses after a restart or concurrent update, the open
  route polls `http://127.0.0.1:<httpPort>/` with the same below-500 rule, a
  **30 s** budget and 500 ms between attempts
  (`OPENCHAMBER_OPEN_READINESS_TIMEOUT_MS`, injectable probe/sleep for
  tests), before performing the login. On timeout it answers **502** with a
  distinct error — `workspace_not_ready` for browser navigations
  (`/?open_error=workspace_not_ready`), "the OpenChamber instance is
  still starting; wait a few seconds and open it again" for API callers —
  so the panel can tell "still starting" apart from a failed sign-in. No
  login attempt is made before readiness, and `system.update` audit
  behaviour is unchanged.

## 3. Shared org workspace

Alongside per-user isolation, one OpenChamber per org:
`POST /api/workspaces/provision-shared` (owners/admins) provisions exactly
like `POST /api/workspaces/provision` — same container, Tailscale publish,
sealed UI password returned once — but always org-scoped, and **at most
one per org**: while the org already has a managed org-scoped OpenChamber
row (provisioned by MoreHelm, `container_name` set, `owner_user_id`
NULL), a second call is a `409` ("this org already has a shared
OpenChamber workspace…"). A personal (`user`-scoped) provision does not
block it, and the check only looks at managed rows — external add-by-URL
links never count. The shared provisioning core is factored out of the
`/provision` route into `provisionOpenChamberWorkspace` in
`src/routes/provision.ts`, so both routes run identical code; the shared
call is audited as `workspace.provision` with `shared: true` in metadata.

Visibility reuses the existing rules with no new mechanism: an org-shared
row (`owner_user_id` NULL) is visible to every org member, and opens
through the existing one-click sign-in hand-off (`GET
/api/workspaces/:id/open`, now with the readiness wait above). The
Linked apps page has a **Shared app** form (name only) next to
Provision OpenChamber, and shared rows carry a "Shared app" badge.
Deprovisioning the shared row frees the slot — a new shared provision
then succeeds.

## 4. Chat attachments

Native chat accepts any file on a prompt:

- **Upload** — `POST /api/conversations/:id/attachments`
  (`{ filename, mimeType, dataBase64 }` → metadata only). JSON base64,
  not multipart: the server has no multipart plugin and a JSON body needs
  no new dependency. Limits: **20 MB decoded per file**
  (`MOREHELM_MAX_ATTACHMENT_MB`, at most 100), 5 MB per picture, 10 MB per
  Office file, 5 MB per project file, and **10 attachments per prompt**
  (`MOREHELM_MAX_ATTACHMENTS_PER_PROMPT`, at most 20); any file is accepted.
  The stored type is decided from the content, never taken on trust: pictures
  (`png/jpeg/gif/webp`), text, PDF, Office and ZIP keep their type when the
  content matches it, other text up to 100 KB is stored as `text/plain`, and
  everything else as `application/octet-stream`. The upload route carries a
  per-route body limit sized to the file limit; a reverse proxy in front of
  the hub must allow about a third more than that. A pasted text over 10,000
  characters is sent as a text file, and the composer warns when the files
  take more than a quarter of the model's known context.
- **Storage: the database.** Bytes live in `chat_attachments.data_base64`
  (base64 TEXT), following the existing convention that durable values are
  TEXT columns. A PGlite/Postgres backup covers attachments, there is no
  second store to lose or permission, and no on-disk path to serve safely.
  The size caps bound the bloat, but backups grow with them: a restore is
  limited by `MOREHELM_RESTORE_BODY_LIMIT_BYTES` (256 MB by default). A future move to on-disk storage under
  the install prefix would only change `src/routes/attachments.ts` and
  `src/db.ts`.
- **Transcript** — the prompt stores the attachments' metadata on the user
  message (`messages.attachments_json`, never the bytes), so `GET
  /api/conversations/:id/messages` shows them and the panel renders image
  thumbnails (lazy `GET
  /api/conversations/:id/attachments/:attachmentId`) and file chips.
  `GET /api/conversations/:id/attachments` lists metadata;
  `DELETE …/:attachmentId` removes an attachment only while no message
  references it (a referenced one is part of the transcript, `400`).
- **Prompt** — `POST /api/conversations/:id/prompt` accepts an optional
  `attachmentIds` array (validated against the conversation/org; unknown
  or foreign ids are `404` with nothing stored). Text is optional when
  attachments are present (an attachments-only prompt sends the default
  "Please look at the attached file(s) and help with them."). Before quota
  or the user message, a PDF's text is extracted (`src/pdf.ts`, pure-JS
  `pdf-parse` — no shell-out, no `pdftotext`); an encrypted, corrupt or
  otherwise unreadable PDF fails the prompt with a `400` naming the file
  and nothing is stored. Extracted text is capped at **20,000 characters**
  (first **100 pages** rendered), with a truncation note, so a huge PDF
  cannot blow up the prompt. The audit row records `attachmentCount`,
  never content.
- **Files on the agent's computer** — ZIPs and `application/octet-stream`
  files are also saved as `.morehelm-files/<attachment id>/<name>` in the
  chat's folder (the home folder when it has none) on the computer the agent
  runs on, and the prompt names the path. The folder carries its own
  `.gitignore`. A file already there is not sent again, and nothing removes
  the folder: delete it when you no longer need the files. If a file that only
  exists this way cannot be saved, the prompt fails with a `409` and nothing is
  stored. See `src/attachment-files.ts`.
- **To the agent (the real ACP mechanism)** — `session/prompt` in the ACP
  SDK accepts `string | ContentBlock | ContentBlock[]`, and the prompt
  capabilities the agent advertises at `initialize`
  (`agentCapabilities.promptCapabilities`) decide what is sent
  (`src/acp/acp.ts: buildPromptBlocks`, `promptCapabilities` now recorded
  in run diagnostics). Text-only prompts are unchanged (a plain string).

  | Attachment | Agent advertises the capability | What the agent receives |
  |---|---|---|
  | Image | `promptCapabilities.image` | `{ type: 'image', data: base64, mimeType }` block |
  | Image | no image support | Reference line in the text ("was not sent… does not advertise image support") |
  | Text file | `promptCapabilities.embeddedContext` | `{ type: 'resource', resource: { uri: 'morehelm://attachments/…', mimeType, text } }` block |
  | Text file | no embedded support | Content inlined into the text block (truncated at 8,000 chars, with a note) |
  | PDF | `promptCapabilities.embeddedContext` | Extracted text (capped at 20,000 chars / 100 pages) as a `{ type: 'resource', resource: { uri: 'morehelm://attachments/…', mimeType: 'application/pdf', text } }` block |
  | PDF | no embedded support | Extracted text inlined into the text block (truncated at 8,000 chars, with a note) |
  | PDF with no extractable text | — | Reference line only ("no text could be extracted … may contain only scanned images") |
  | Other | — (no mechanism) | Reference line only — the bytes live in MoreHelm's database, which the agent cannot reach |

  Limitations, stated plainly: a PDF's *bytes* never reach the agent —
  only its extracted text, capped as above; a PDF with no extractable text
  (scanned images only) reaches the agent as a reference line, and an
  encrypted or corrupt PDF fails the prompt outright with a clear error
  instead of being sent. An agent without image support never sees the
  image pixels; text inlining is truncated. Local and remote runs behave
  identically here — the harness is shared, so a remote run's attachments
  travel over the same ACP prompt blocks. The mock harness ignores
  attachments.

## 5. Email provider (configurable)

See [`docs/email.md`](email.md) for the full guide (per-preset setup, env
fallback, precedence, security, troubleshooting).

The instance admin picks the deployment's SMTP service in Settings →
Instance → Email (generic SMTP + Gmail/Outlook/SendGrid/Mailgun presets, sealed
password, send-a-test-email action), or sets `SMTP_URL`/`SMTP_FROM` in the
environment for Docker/compose installs. Saved UI config wins, then env, then
no provider (invites keep working via the copy/share link). Invitations are
emailed when a provider is configured and still return the link as a fallback.

## Test coverage & operational notes

`apps/server/test/operations.test.ts` covers upgrade-check probes, the
scheduler and routes, the open readiness wait, shared provisioning, and
attachment routes and prompt wiring; `apps/server/test/pdf.test.ts` covers
PDF text extraction and error handling.

Operational notes:

- **Attachment capabilities:** Image and embedded `resource` prompt blocks
  depend on the connected agent's advertised `promptCapabilities`; scanned
  image-only PDFs with no extractable text fall back to a reference line.
- **Orphaned uploads:** An attachment uploaded to a conversation and never
  referenced by a prompt remains in `chat_attachments` until explicitly
  removed (`DELETE /api/conversations/:id/attachments/:attachmentId`) or
  until its conversation is hard-deleted (see [`docs/cowork-ux.md`](cowork-ux.md)).
- **Live external probes:** Upgrade checks and SMTP sends use stubbed
  transports in unit tests; verify live GitHub release lookups, Docker
  container readiness, and SMTP delivery in your deployment environment.
