# Admin settings

Workspace and instance administration features: email invitations and admin
password reset, multi-admin instance seats with transfer, per-org IdP defaults
and group→role mapping, Open Terminal provisioning from the portal,
remote-desktop link management in the Workspaces panel, scheduled audit
retention, and a Settings-level quota editor. Settings covers **Members,
Providers, Quota, SSO, Instance**, and the Workspaces panel provisions both
container kinds and manages remote-desktop links.

Schema tables include `org_invites`, `org_oidc_settings`, and
`workspaces.device_id` (with widened workspace kinds).

## 1. Email invitations + admin password reset

**Admin password reset** (`POST /api/members/:userId/password` — sets the
scrypt hash, revokes all of that user's sessions, audited as
`member.password_reset`) is available from Settings → Members via a per-row
**Reset** action (two-step: Reset → new password → Save). The password is
never returned or logged.

**Invitations** are new. `POST /api/members/invites` (owners/admins) creates a
single-use invite; the reply carries the one-time link once:

- Token: 32 random bytes, base64url. Only its **SHA-256 hash** is stored
  (`org_invites.token_hash`); the plaintext token never reaches the database,
  the audit log, or any later response.
- **7-day expiry** (`INVITE_TTL_DAYS = 7`), single-use via `used_at`. Unknown,
  expired, used and revoked tokens all answer `400` without distinguishing
  them. Creating an invite for an email that already has an account
  succeeds — the conflict is only detected at accept time, where redeeming
  such an invite answers `409` (email already registered) and the invite
  stays unused.
- `POST /api/auth/invites/accept` (public, register rate limiter) redeems the
  token with a password: it creates the account + membership in the invite org
  in one transaction, marks the invite used, and issues a session. It bypasses
  the closed-registration gate — the token *is* the authorization.
- The invite link is `/#invite=<token>`, made absolute only from the configured
  `PUBLIC_URL` and never from the request, whose `Host` header the caller
  controls. Without `PUBLIC_URL` the link stays relative (the web app completes
  it with its own origin) and it is not emailed, because the hub does not know
  the address members reach it at. Recovery links follow the same rule, and an
  email-only recovery is refused until `PUBLIC_URL` is set. The login page shows an **Accept invitation** form (password +
  confirm) when an invite token is present, then clears it from the address bar.
- **The token is in the fragment on purpose.** A browser doesn't send a
  fragment, so no hub request log and no proxy in front of the hub ever sees an
  invite or recovery token; the web app reads it locally and posts it in a
  request body. The hub's logger also redacts sensitive query parameters
  (`invite`, `token`, the OIDC `code` and `state`, the workspace hand-off
  token, and friends), which covers links issued before the move — those
  `/?invite=` links still work for their seven days. **Your proxy is the part
  the hub can't fix for you:** if you run nginx, Caddy, Traefik, or a tunnel
  that logs full request lines, an old query-string invite or an OIDC callback
  will be in *its* log in plain text. Turn off query-string logging there, or
  treat those logs as credential-bearing and restrict and rotate them
  accordingly.
- Audited as `member.invite_create` / `member.invite_revoke` /
  `member.invite_accept`, with no token or hash in metadata.
- The Members tab lists pending invites (copy-link is not re-offered — the link
  is only shown once, at creation) and revokes them (two-step).

### Email provider (see [`docs/email.md`](email.md))

The provider is now configurable instead of picked: Settings → Instance →
Email (instance-admin only) saves a generic SMTP provider — host, port,
username, sealed password, TLS mode, from address — with presets for Gmail,
Outlook, SendGrid SMTP and Mailgun SMTP, plus a "Send a test email" action.
`SMTP_URL` / `SMTP_FROM` remain as the environment fallback for
Docker/compose installs (saved UI config wins, then env, then no provider).
Invitations are emailed when a provider and `PUBLIC_URL` are both configured (`emailSent: true`)
and still return the copy/share link as a fallback. The password is sealed
with AES-256-GCM under `INSTANCE_SECRET_KEY`, write-only, never returned,
logged or audited; config changes are audited by provider type only. The
original decision ("which provider ... and who pays for it") is answered by
making it the instance admin's choice per deployment.

## 2. Multi-admin instance seats / seat transfer

`GET/POST/DELETE /api/admin/admins` + `POST /api/admin/admins/transfer`
(instance admin only). The first-registered behaviour is unchanged: the first
account ever registered claims the initial seat
(`ensureFirstInstanceAdmin`).

- **Grant** by `userId` or `email` (global email lookup; the target must
  already have an account). Granting an existing holder is `409`.
- **Revoke** refuses the last seat holder (`409`).
- **Transfer** atomically grants the target and revokes the caller in one
  transaction (`400` when the target is the caller). The caller loses the seat
  in the same step — the panel warns about that before confirming.
- Audited as `instance_admin.grant` / `instance_admin.revoke` /
  `instance_admin.transfer`.
- UI: **Settings → Instance**, an "Instance admins" section under the settings
  form (list with "you" badge, grant-by-email, two-step revoke, two-step
  transfer).

## 3. Per-org IdP defaults and group→role mapping

`GET/PUT /api/org/oidc` (owners/admins), table `org_oidc_settings`
(org PK, nullable `issuer`, `default_role`, `group_role_mapping_json`).
The deployment still has **exactly one IdP** (`OIDC_*` / Settings → Instance);
there is no multi-IdP support. What an org records is how *its* members are
provisioned through that one IdP:

- **`issuer`**: the org's preferred IdP issuer. A **guard, not a second IdP**:
  when an SSO login's verified issuer does not match the recorded issuer, the
  user is not joined to that org (they fall back to a personal org).
- **`defaultRole`**: the role SSO-provisioned members get when no group mapping
  matches (falls back to the deployment `OIDC_ROLE`). `null` = deployment
  default.
- **`groupRoleMapping`**: `[{ group, role }]` pairs (≤ 50, first-entry-wins
  dedupe). The IdP's **`groups` claim** is matched at provisioning time; the
  highest-privilege matching role wins (owner > admin > member).

**Assumption (documented here and in `src/org-oidc.ts`):** the IdP releases a
`groups` claim holding an array of group-name strings. A space-separated
string is also accepted. Any other shape (numbers, objects, a
differently-named claim such as `roles`/`memberOf`) yields no groups rather
than a guess.

**The mapping applies at provisioning only.** An existing member's role is
never changed by a later login — roles are managed in Settings → Members.
Changing the mapping does not retroactively re-role anyone, which keeps an
IdP group change from silently demoting an org owner on their next login.

Role resolution order: group mapping → org default role → deployment
`OIDC_ROLE`. Env-only deployments are unaffected (no row = deployment
behaviour). UI: **Settings → SSO** (issuer, default role, mapping editor).
Audited as `org.oidc_update` with the changed field names only.

## 4. Open Terminal provisioning from the portal

`POST /api/workspaces/provision-open-terminal` (owners/admins), mirroring the
OpenChamber provisioner (`src/open-terminal-provisioner.ts`, same
`CommandRunner`, port discovery bases 3100/8544, `tailscale serve` publishing,
readiness probe with a 60 s budget):

- Image `ghcr.io/open-webui/open-terminal:latest` — configurable via the
  stored `openTerminalImage` setting (Settings → Instance) → `OPEN_TERMINAL_IMAGE`
  env → built-in default. Container `overseeker-ot-<org>-<id>`, container port
  **8000**, single home volume `<name>-home:/home/user`, env
  `OPEN_TERMINAL_API_KEY=<generated token>`, `--restart unless-stopped`.
- Creates **both** a `devices` row (kind `open-terminal`, loopback baseUrl,
  token sealed in `config_json` under `INSTANCE_SECRET_KEY`) and a `workspaces`
  row (kind `open-terminal`, public URL, `device_id` = device row id). Returns
  `{ workspace, device, token }` — the token is shown once (copy button); no
  route returns it again. `503` before docker when `INSTANCE_SECRET_KEY` is
  missing/invalid, with no rows left behind.
- Lifecycle (`start`/`stop`/`restart`/`deprovision`) dispatches by row kind to
  the OT provisioner; OT deprovision also deletes the linked device row.
  Audited as `workspace.provision` + `device.create` (and the lifecycle
  actions), with no token in metadata.
- No `recreate()`: `POST /api/admin/system/update` stays OpenChamber-only.
- UI: **Workspaces → Provision Open Terminal** (name/scope, one-time API key
  block). Provisioned OT cards open at their URL directly (no SSO hand-off —
  the key is an API key, not a UI login) and show the same lifecycle buttons
  as OpenChamber cards.

## 5. Remote-desktop link management

New workspace kind **`remote-desktop`** (schema v6 widens the kind check).
`POST /api/workspaces` accepts an optional `deviceId` **only** for this kind
(`400` otherwise; `404` when the device is unknown or belongs to another
org). The link also carries a URL (required, as for every kind) as the
fallback.

- The panel's add form shows a device select (devices with a desktop
  capability) when `remote-desktop` is chosen. **Open desktop** on such a card
  opens the device's live desktop pane in the app (`App` passes
  `onOpenDeviceDesktop` → `setSelectedDeviceId` + `setPane('desktop')`); a
  remote-desktop link without a device is a plain link to its URL.
- `workspaces.device_id` is also used by provisioned Open Terminal rows to
  link their device row. Deleting a device clears `device_id` on its links
  (the rows are kept, falling back to their URLs).
- RBAC/audit follow the existing workspace-link patterns (`workspace.create`
  metadata includes `deviceId` only when set).

## 6. Scheduled audit retention

`startAuditRetentionScheduler(db, options)` in `src/audit.ts`, started **only**
in `src/index.ts` (not in `buildApp`, so test apps don't leak timers) and
stopped in shutdown. The boot prune is kept.

- Default interval **24 h** (`AUDIT_RETENTION_INTERVAL_MS` env override;
  `<= 0` disables). The effective window is re-resolved every tick via
  `resolveEffectiveAuditRetentionDays`, so a saved Settings → Instance change
  applies without a restart.
- A run never overlaps itself (`running` flag — a slow prune delays the next
  tick rather than piling runs up). Each run logs the pruned count
  (`onPrune(deleted, days)`; default a console line).
- The interval is `unref`d, so the timer alone never keeps the process alive.

## 7. Settings-level quota editor

**Settings → Quota** (owners/admins) reuses the existing `GET/PUT
/api/usage/quota` — a UI surface, not a new quota model. It shows used /
remaining / period start and edits the monthly token limit (blank = no cap).
The Usage panel keeps working unchanged.

## Routes added/changed

| Route | Who | Notes |
| --- | --- | --- |
| `POST /api/members/invites` | owners/admins | create invite; returns link once |
| `GET /api/members/invites` | owners/admins | list (no tokens) |
| `DELETE /api/members/invites/:id` | owners/admins | revoke |
| `POST /api/auth/invites/accept` | public | redeem token + password → session |
| `POST /api/members/:userId/password` | owners/admins | pre-existing server route; UI added |
| `GET/POST/DELETE /api/admin/admins` | instance admin | seats |
| `POST /api/admin/admins/transfer` | instance admin | atomic transfer |
| `GET/PUT /api/org/oidc` | owners/admins | per-org IdP defaults + mapping |
| `POST /api/workspaces/provision-open-terminal` | owners/admins | OT container + device row |
| `POST /api/workspaces` | owners/admins | `deviceId` for `remote-desktop` only |
| `PUT /api/admin/settings` | instance admin | gains `openTerminalImage` |

## Tests

Server tests in `apps/server/test/` cover each surface:
`invites.test.ts`, `instance-admins.test.ts`, `org-oidc.test.ts`,
`audit-scheduler.test.ts`, `open-terminal-provision.test.ts`,
`remote-desktop.test.ts`, and `email.test.ts`.

Operator verification notes:

- Test SMTP delivery against your real mail provider using **Send a test
  email** in **Settings → Instance → Email**.
- Verify Open Terminal container provisioning against your Docker + Tailscale
  host (unit tests exercise command construction and database rows with a
  fake command runner).
- Verify live IdP `groups` claim mapping against your OIDC provider after
  configuring **Settings → SSO**.
