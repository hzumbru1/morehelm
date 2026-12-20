# OpenChamber deployment (the complete app composition)

OpenChamber is the app that actually has providers/models, chat, desktop/web/PWA,
mobile, remote machines/SSH, terminal, costs and relay. Overseeker is the
multiuser hub beside it: it owns auth/orgs/roles/audit/quotas and links out to
each per-user OpenChamber instance through the **Workspaces** panel, and it can
now also **provision** those instances itself (one click on the server host:
Docker container + Tailscale serve + generated one-time password) and **sign
the member in** with a one-click hand-off (the password is kept sealed and
replayed over loopback, then the instance's own session cookie is handed to the
browser), while the Open Terminal device panes provide the integrated remote
terminal/files/browser/desktop. This file is the operational entry point for
that hybrid deployment.

## Example standalone setup

A typical host-local OpenChamber container paired alongside an Overseeker hub:

- Container: `openchamber` (Docker, `ghcr.io/openchamber/openchamber:latest`)
- Local: `http://127.0.0.1:3000`
- Tailscale HTTPS: `https://hub.example.ts.net:8443/`
- UI password: generated, stored in `~/.openchamber-password` (mode 600)
- Volumes: `openchamber-config`, `openchamber-data`, `openchamber-ssh`, `openchamber-workspaces`
- Overseeker hub: `http://127.0.0.1:8787` (tailnet root via `tailscale serve`).
  Provisioning needs a valid `INSTANCE_SECRET_KEY` on the hub to seal the
  generated UI password (without it `POST /api/workspaces/provision` answers
  `503` before touching Docker).

## Providers / models

Log in, then **Settings → Providers**. OpenChamber talks to the OpenCode server
bundled in the image; API keys/OAuth, custom OpenAI-compatible providers, model
discovery and per-session model choice live there. **Usage** shows tokens/cost.

## Remote machines / terminal

OpenChamber has **Remote machines / SSH** and a terminal. Add each machine and
use Tailscale SSH or a normal SSH key. Keys/known hosts persist in the container's
SSH volume. The remote terminal is part of the app, not a separate bridge.

## Multiuser

OpenChamber itself is single-user. Two ways to make it multiuser:

1. **From the portal (new):** an owner/admin clicks **Provision OpenChamber** in
   Overseeker's **Workspaces** panel (or `POST /api/workspaces/provision`). Overseeker
   runs an isolated `overseeker-oc-…` container on its own host — four named
   volumes per instance, a loopback HTTP port from `3100+`, a `tailscale serve
   --https` port from `8544+` — inserts the workspace row and shows the generated
   UI password **once**. The instance is then Managed in the panel with
   Start/Stop/Restart and Deprovision (optional data purge). This is the same
   isolation as the scripts below, with less manual work.
2. **With the bundled scripts:** `scripts/openchamber-multiuser/` runs one
   isolated instance per person, each with its own password, data volumes and
   Tailscale HTTPS port:

   ```sh
   scripts/openchamber-multiuser/add-user.sh alice
   scripts/openchamber-multiuser/list-users.sh
   scripts/openchamber-multiuser/remove-user.sh alice [--purge]
   ```

   Credentials are stored in `~/.openchamber/users/<name>.env` (mode 600).

Either way this is per-person isolation, not a shared org/chat space, and the
host running Overseeker must have Docker and a working `tailscale serve`
(macOS: the app-bundle CLI is auto-detected). Portal provisioning is
OpenChamber-only: Open Terminal instances are still added by URL.

## Hybrid flow: Overseeker → workspace links → per-user OpenChamber → Open Terminal panes

The deployed composition, in order:

1. **Overseeker owns auth and orgs** — users register (or sign in with OIDC SSO)
   against Overseeker; it owns org membership/roles, the audit log and monthly
   token quotas. OpenChamber is never the identity system.
2. **Workspace links** — an owner/admin registers the reachable URL of each
   per-user OpenChamber instance in Overseeker's **Workspaces** panel
   (top bar) or with `POST /api/workspaces`:

   ```sh
   # owner/admin cookie in $COOKIE
   curl -s -b "$COOKIE" -H 'content-type: application/json' \
     -d '{"name":"Alice OpenChamber","kind":"openchamber","url":"https://hub.example.ts.net:8444/","scope":"user"}' \
     http://127.0.0.1:8787/api/workspaces
   ```

   Use `scope: "user"` to keep a person's instance link personal to its creator,
   or `"org"` to share it with every member. Overseeker stores only name, kind and
   URL: a URL with userinfo (`user:pass@host`) or a credential query key is
   rejected with `400` on purpose — **never put the UI password in the link**.

   Or skip the manual instance entirely: the same panel's **Provision
   OpenChamber** form creates the container on the Overseeker host, inserts the
   row and returns the UI password once (`POST /api/workspaces/provision`, see
   below); the password is kept sealed for one-click sign-in. Provisioned rows
   show **Managed** + **Single sign-on** badges, a live status badge and
   Start/Stop/Restart/Deprovision controls.
3. **Open signs a managed instance in; external links keep their own login** —
   a **managed** (portal-provisioned) OpenChamber opens with one click: the card's
   **Open** goes to `GET /api/workspaces/:id/open`, which decrypts the sealed UI
   password, `POST`s it to the container's loopback `/auth/session`, re-issues the
   returned `oc_ui_session` value as a browser cookie named for the instance's
   public HTTPS port (cookies are host-scoped, not port-scoped) and redirects to
   the workspace URL — the member lands already signed in. The password itself
   appears exactly once, in the provision reply, and is kept sealed only for
   this hand-off (AES-256-GCM under `INSTANCE_SECRET_KEY`; never in the API,
   audit log or a log line, and it cannot be revealed again). An **external**
   add-by-URL OpenChamber has no stored credential: its card opens that app in a
   new tab and the member signs in there with the instance's own password
   (script-created instances: `~/.openchamber/users/<name>.env`). Overseeker does
   not proxy OpenChamber or share its `wb_session` cookie; each container is
   isolated with its own config/data/SSH/workspace volumes.
4. **Open Terminal panes for remote desktop** — the integrated remote control is
   Overseeker's device panes, not a workspace link: register the Open Terminal
   host as an `open-terminal` device (see [`docs/add-computers.md`](add-computers.md)), then use
   **Terminal**, **Files**, **Browser** and **Desktop** (live JPEG stream with a
   screenshot fallback) for that machine. Add one `open-terminal` workspace link
   only for convenience if members should open the Open Terminal web UI
   directly.

So: **Overseeker = accounts/orgs/audit/quotas + links + provisioning + remote
panes; OpenChamber = the OpenCode workstation UI per person.** A managed instance
is signed in by Overseeker's cookie hand-off, but the session stays OpenChamber's
own; an external link is a plain browser navigation.

## One-click provisioning (Overseeker-managed containers)

The registry also provisions. An owner/admin calls
`POST /api/workspaces/provision {name, scope?}` (or uses the panel form) and
Overseeker, running **on the same host as Docker and Tailscale**:

- picks a free loopback HTTP port from `3100+` (`docker ps` mappings) and a free
  Tailscale HTTPS port from `8544+` (`tailscale serve status`), resolving the
  tailnet DNS name from `TAILSCALE_DNS_NAME` / `tailscale status --json` / the
  hostname;
- generates a 32-byte base64url UI password and runs
  `docker run -d --name overseeker-oc-<org>-<id> -p 127.0.0.1:<http>:3000 -e
  OPENCHAMBER_UI_PASSWORD=… ` with four per-workspace volumes, then
  `tailscale serve --bg --https=<https> <http>`;
- requires a valid `INSTANCE_SECRET_KEY` (AES-256-GCM key, 32 bytes as hex or
  base64) **before** running anything, so the generated password can be sealed
  for the one-click sign-in; without it the route answers `503` and creates
  nothing;
- inserts the `openchamber` row (`https://<tailnet>:<https>/`) with the password
  sealed in `workspaces.secret_ciphertext` **only** after both commands succeed
  (a failure cleans up and answers `502`/`503`, no row), and returns
  `{workspace, password}` — the reply is the only time the plaintext is returned;
  it is never in the row, the API lists, the audit log or a log line.

Lifecycle: `POST /api/workspaces/:id/{start|stop|restart}` (owners/admins, or the
owner of a personal row) and `POST /api/workspaces/:id/deprovision` (owners/
admins; `{purge: true}` also deletes the four data volumes). Only
Overseeker-provisioned rows accept these — an external add-by-URL link answers
`400` and keeps its ordinary Edit/Delete. `GET /api/workspaces` adds
`containerName`/`httpPort`/`httpsPort`/`provisioned` and a live `status` from
`docker inspect`. Actions are audited as `workspace.provision`/`start`/`stop`/
`restart`/`deprovision` and the sign-in as `workspace.open`, never with the
password.

```sh
# owner/admin cookie in $COOKIE
curl -s -b "$COOKIE" -H 'content-type: application/json' \
  -d '{"name":"Alice OpenChamber","scope":"user"}' \
  http://127.0.0.1:8787/api/workspaces/provision
# → {"workspace":{...,"containerName":"overseeker-oc-…","httpPort":3100,
#     "httpsPort":8544,"provisioned":true,"status":"running"},
#    "password":"<shown once — copy it now>"}
```

### One-click sign-in (`GET /api/workspaces/:id/open`)

**Open** on a managed card is a full-page navigation (same tab) to
`GET /api/workspaces/:id/open`, so a member who can see the row is signed in
without typing the password:

1. the server decrypts `workspaces.secret_ciphertext` in memory — the ciphertext
   and the plaintext never leave the process;
2. it `POST`s `{"password": …}` to
   `http://127.0.0.1:<httpPort>/auth/session` over **loopback** (never through
   the public URL, so it does not need Tailscale to be reachable from the host);
3. it copies the returned `oc_ui_session` / `oc_ui_session_<port>` value into an
   HttpOnly browser cookie named for the instance's **public HTTPS port**
   (`oc_ui_session_<httpsPort>`, or unsuffixed `oc_ui_session` when the URL has no
   port), because cookies are host-scoped, not port-scoped; `Secure` follows the
   session-cookie rule (`PUBLIC_URL` is `https://`, or `COOKIE_SECURE=1`), and
   `Max-Age` is 12 hours;
4. it `302`s to the workspace URL, where the browser is already signed in.

Failures: an external add-by-URL link or a managed row with no usable sealed
credential is `409` (deprovision and provision again to seal a new password), an
unknown/foreign/invisible row is `404`, anonymous is `401`, and a refused or
unreachable login is `502`. A browser navigation (`Accept: text/html`) is
redirected back to the app with `/?open_error=<code>` — the `?sso_error=` pattern
— and the Workspaces panel explains it; API callers keep the JSON status. Every
hand-off is audited as `workspace.open` with the workspace as target and no
password, ciphertext or session token.

Caveats: the cookie is only sent if the browser reaches **Overseeker and the
instance under the same hostname** (open Overseeker at its Tailscale HTTPS root,
not `127.0.0.1`, or the hand-off cookie will not go to the instance's port). The
password is never re-displayed: a rotated/invalid `INSTANCE_SECRET_KEY`, a
hand-edited row or a pre-hand-off row needs a re-provision, and an **external**
OpenChamber link keeps its own login page (Overseeker stores no credential for
it). The hand-off is a cookie transfer, not a proxy: traffic to OpenChamber still
goes straight to the container.

Limits: host-local Docker + Tailscale (no remote Docker/Kubernetes, no Open
Terminal provisioning), the image resolved from **Settings → Instance** (stored
`openchamberImage`, then `OPENCHAMBER_IMAGE`, then the built-in
`ghcr.io/openchamber/openchamber:latest`; the runtime panel can pull it and the
instance admin can **update** the managed containers on demand — see
[Updating OpenChamber](#updating-openchamber) — but nothing is automatic or
scheduled, and external links are never touched), no
health wait or restart policy, one-time password with no reveal/reset route
(lost → deprovision and provision again; the sealed copy at rest is only so the
hand-off works), and **no SSO into external OpenChamber links** — the
add-by-URL instances still have their own login page. "Never stored in
plaintext" refers to Overseeker (database, audit, API); the container itself
holds the password as its `OPENCHAMBER_UI_PASSWORD` env value, so host Docker
access is equivalent to knowing the password. The data volumes survive a plain
deprovision and are only removed with `{purge: true}`.

Verification (run from the repository root):

```sh
npm test -w apps/server        # includes workspaces, provision, open hand-off, settings, update, and e2e suites
npm run typecheck
npm run build -w apps/web      # the panel ships in the built SPA
```

To verify against a running hub with Docker and Tailscale configured:

- Confirm `GET /api/workspaces` returns links scoped to the signed-in member
  (another org receives `[]`), and `GET /api/audit` records
  `workspace.create`/`update`/`delete`/`open` and
  `workspace.provision`/`start`/`stop`/`restart`/`deprovision` with no
  password or session token values.
- Confirm **Open** on a managed card (`POST /api/workspaces/:id/open-token`
  followed by `GET /api/workspaces/:id/open?hand-off=<token>`) returns `302`
  to the workspace URL and sets `oc_ui_session_<httpsPort>`; external links
  answer `409`, and failed browser navigations redirect to
  `/?open_error=<code>`.
- Confirm `POST /api/admin/system/update {image}` recreates managed
  containers with the same container name, loopback port mapping, named data
  volumes, and `OPENCHAMBER_UI_PASSWORD` while keeping the `tailscale serve`
  rule intact, and that deprovisioning with `{purge: true}` removes the
  container, volumes, and serve rule cleanly.

`apps/server/test/update.test.ts` and the recreate cases in
`apps/server/test/system.test.ts` cover the update and lifecycle paths
hermetically with a fake command runner.

## Updating OpenChamber

For an **Overseeker-managed** instance the portal does the whole update:

- **From the portal:** the instance admin saves the target image in
  **Settings → Instance** (or passes one explicitly), pulls it with
  **Effective runtime → Pull** (`POST /api/admin/system/pull`), then confirms the
  separate primary action **Update OpenChamber image and recreate managed
  workspaces** (`POST /api/admin/system/update {image}`). Every selected
  Overseeker-provisioned `openchamber` row is recreated with the **same container
  name, loopback port mapping, four named data volumes and UI password** — only
  the image changes — and the `tailscale serve` rule is left in place, so the
  workspace URL and the one-click sign-in keep working. The reply lists the
  `updated` workspaces and any `failed` ones (a docker exit code, or a row with
  no usable sealed credential); a partial failure still answers `200`. External
  add-by-URL links and Open Terminal rows are never touched. The update is
  audited as `system.update` (image, counts, failed names only) and the panel
  warns that each workspace is briefly offline. A recreated container boots
  asynchronously, so an **Open** in the first seconds can briefly answer `502` —
  retry. Nothing here is automatic or scheduled; the pull button only stages the
  image.
- **By hand on the host** (e.g. for a standalone `openchamber` container):

  ```sh
  docker pull ghcr.io/openchamber/openchamber:latest
  docker rm -f openchamber
  # re-run the docker run command with the same volumes and OPENCHAMBER_UI_PASSWORD
  ```

Volumes preserve config, sessions, SSH keys and workspaces (a managed update
also keeps them, because the recreate removes and re-runs the container against
the same four named volumes). Pin an image tag for reproducible updates.
