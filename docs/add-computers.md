# Add computers to the hub

There are two different kinds of “add a PC”:

1. **Client only** — a phone/laptop that opens the hub or workspace in a browser.
   No agent install. Open the hub URL, sign in, optionally add to Home Screen.
2. **Remote machine** — a PC whose terminal/files/browser/desktop the hub can
   control. The easy path is **pairing**: an owner/admin opens **Devices →
   Add device → Create pairing code** on the hub, and the wizard shows a one-line
   command to run on the PC. It installs **Open Terminal** in `node` mode and
   registers the machine with the hub automatically — no form, no token
   copying. The manual path (install from a repo clone, then type the URL +
   token into the Devices form) still works and is described below.

The hub's own computer is not registered automatically: the hub install also
runs an Open Terminal on this machine, so do not install `node` mode on the same
machine — just register the local Open Terminal once (see
[The hub's own Open Terminal](#the-hubs-own-open-terminal)).

The same steps are in the app: open **Help & legal (?) → Setup & help** in the
sidebar footer (or press `Cmd/Ctrl+K` → **Open Setup & help**) for a setup
checklist and links back to this guide.

Prerequisites on every PC: a route to the hub, and a route from the hub
back to the PC's Open Terminal. The usual answer is Tailscale installed
and signed into the same tailnet on both machines. The PC's route *to*
the hub can instead be the hub's Cloudflare Tunnel hostname (see
[`docs/cloudflare-tunnel.md`](cloudflare-tunnel.md)) — sign-in and pairing
work over it unchanged — but the hub still reaches the node's Open
Terminal at the Base URL the installer prints, so that leg still needs
the tailnet or another address the hub can reach. On macOS and Linux,
pairing needs nothing else: the hub serves the installer and the service
templates it renders, so a bare machine with `curl` can join without a
clone or any GitHub credentials, and that holds for a Docker hub exactly
as it does for a native one. Windows is the exception, because
`install.ps1` clones the public repository in node mode too — the launcher its
Scheduled Tasks run lives in that checkout — so a Windows machine needs Git
installed before the wizard's command can finish. The manual path needs Git
and a clone of the repository on every platform.

## Pair a machine (recommended)

On the hub, an owner/admin opens **Devices → Add device**:

1. Answer **Which folder can agents use?** with a full path on the new
   machine. **Advanced** holds the other choices: giving agents the whole
   computer, internet access, and the **Hub URL**, the address the new
   machine uses to reach this hub. It is prefilled with the address in the
   browser; use the hub's tailnet name/IP or its tunnel hostname if the node
   reaches it differently. When the browser is on a `127.0.0.1` or
   `localhost` address, the Hub URL shows without opening Advanced, because
   other machines cannot use it.
2. Click **Create pairing code**. The wizard shows a one-time code (valid
   10 minutes, single use) and a ready-to-paste command per OS.
3. Run the command on the new machine. macOS/Linux:

   ```sh
   curl -fsSL <hub-url>/install.sh | bash -s -- --mode node --hub <hub-url> --pair-code <code>
   ```

   Windows (PowerShell):

   ```powershell
   irm <hub-url>/install.ps1 -OutFile "$env:TEMP\morehelm-install.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\morehelm-install.ps1" -Mode node -Hub <hub-url> -PairCode <code>
   ```

   The macOS/Linux command carries `--hub` for two reasons, and only one of
   them is the pairing code. Node mode clones no source, so the installer
   also fetches its launchd/systemd service templates from
   `<hub-url>/install/` when they aren't sitting next to the script. It
   checks what came back really is a template before rendering anything,
   because a hub too old to serve those routes answers unknown paths with
   its web page, and it stops early with a message naming the hub rather
   than installing that page as a service.
   Passing `--hub` without `--pair-code` works too, and it's the way to
   re-run the installer later for a repair or an update.

4. The installer installs Open Terminal, starts it, and exchanges the code
   at `POST /api/pair/claim` for a device row in your workspace. The wizard
   flips to **Connected** and the machine appears in Devices, named after
   its hostname (rename it any time with Edit).

If the claim cannot reach the hub (wrong URL, code expired), the install
still succeeds and prints a **pairing string** (`morehelm-pair:…`):
open "Have a pairing string?" in the wizard and paste it to register with
the name, URL and token it carries.

The installer also sets up **OpenCode 2**, which runs the agent, and Node.js if
the machine has none. If that step fails, the device still pairs and its
terminal and files work, but Devices shows "Needs attention" and what to do (the
exact error is under **Details**); re-run the same command to try again. An older
OpenCode 1.x on the machine is left alone and not used.

A new device offers OpenCode's free models at once. To use models that run on
another computer, such as Ollama on a desktop, share them once under
**Settings → Providers & models → Add models → A model for the whole workspace**.
The hub must reach
that model server and have a `PUBLIC_URL` the new device can reach; the device
itself never needs to reach the model server.

Security notes: only the code's SHA-256 hash is stored on the hub; the
claim endpoint is rate-limited per IP and answers one generic error for
unknown or expired codes; mint and claim are written to the audit log
(`device.pairing_mint`, `device.pairing_claim`). The install assets
themselves are public and unauthenticated, which they have to be for a
machine that hasn't joined yet, so the hub serves a closed list of four
files — the two installers and the two templates — rather than anything
that happens to sit in `scripts/install/`. The Docker image ships that
directory, so pairing works the same way in the primary deployment; a
layout someone has stripped of `scripts/` answers those routes with a
plain-text 404, and the manual path below is what's left there. One more
thing worth knowing before you paste a command: the installer and its
templates are code your machine is about to run, so prefer an `https://`
hub URL. Over plain `http://` to a non-local host the installer warns you,
since the templates cross the network in the clear and a tampered one
decides what the installed service runs.

## Add several machines with one key

A **pairing code** joins one machine and lasts 10 minutes. An **enrollment key**
joins several. In **Devices**, open **Add several computers with one key**, create a
key and choose **Download join file**. The same actions are available as an API:

| Call | What it does |
|---|---|
| `POST /api/devices/enrollment-keys` | `{ name, password, totpCode?, expiresInHours?, maxUses? }` returns the key once. Defaults: 24 hours, 5 uses. Limits: 168 hours, 50 uses. |
| `GET /api/devices/enrollment-keys` | Your keys (owners and admins see all), never the key itself. |
| `DELETE /api/devices/enrollment-keys/:id` | Revokes the key. Machines it already added stay. |

A machine claims with `POST /api/pair/claim`, sending `enrollmentKey` in place of
`code`. Treat a key like a password: until it expires, is used up or is revoked,
whoever holds it can add their own computer to your workspace, owned by you, and
sees any work sent to that computer. Removing the creator or recovering their
account revokes their keys. Keys are not included in backups.

### The join file

Put the key in a `morehelm-join.json` and give it to the installer:

```json
{ "version": 1, "hubUrl": "https://hub.example.com", "enrollmentKey": "mhe_..." }
```

Add `cfAccessClientId` and `cfAccessClientSecret` if the hub is behind
Cloudflare Access.

```sh
bash install.sh --mode node --join-file morehelm-join.json
```

```powershell
.\install.ps1 -Mode node -JoinFile morehelm-join.json
```

The installer shows the hub address and asks before joining. With
`--non-interactive` / `-NonInteractive` it does not ask, so only use a file you
made yourself. Delete the file when you are done with it.

Accounts that sign in only through SSO must have signed in within the last
10 minutes to create a key.

## macOS / Linux remote machine (manual)

Clone the repository and run the node installer from the repository root:

```sh
git clone --depth 1 https://github.com/hzumbru1/morehelm.git ~/.morehelm/src
bash ~/.morehelm/src/scripts/install/install.sh --mode node --source ~/.morehelm/src
```

The node installer auto-binds Open Terminal to the machine's Tailscale IPv4.
If Tailscale is unavailable it warns and stays on `127.0.0.1`; in that case
re-run with:

```sh
bash ~/.morehelm/src/scripts/install/install.sh --mode node --source ~/.morehelm/src \
  --terminal-bind "$(tailscale ip -4)"
```

It prints the **device URL** and **token**. The token is also in
`~/.morehelm/etc/open-terminal.env`.

## Windows remote machine

Install Tailscale and sign in. In PowerShell:

```powershell
git clone --depth 1 https://github.com/hzumbru1/morehelm.git "$env:USERPROFILE\.morehelm\src"
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.morehelm\src\scripts\install\install.ps1" -Mode node -Source "$env:USERPROFILE\.morehelm\src"
```

The installer auto-detects the Tailscale IPv4 and binds Open Terminal to it. If
it warns that Tailscale was not found, re-run with:

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.morehelm\src\scripts\install\install.ps1" -Mode node -Source "$env:USERPROFILE\.morehelm\src" -TerminalBind (tailscale ip -4 | Select-Object -First 1)
```

The token is in:

```powershell
Get-Content $env:USERPROFILE\.morehelm\open-terminal.key
```

Find the device URL in the installer output, or use
`http://<tailscale-ip>:18080`.

Windows Firewall blocks the hub until a rule allows it. In node mode on
Tailscale, the installer adds that rule and Windows asks for permission for
that one step. It admits only the hub's Tailscale address (the whole tailnet
range if it cannot tell which that is). If you said no, installed without a
prompt, or bind to another network, add it in an admin PowerShell, with your
hub's address:

```powershell
New-NetFirewallRule -DisplayName "MoreHelm Open Terminal" -Direction Inbound -Protocol TCP -LocalPort 18080 -RemoteAddress <hub-address> -Action Allow
```

## Register the machine in the hub (manual)

Pairing registers the machine automatically. To register by hand instead,
an owner or admin uses the **Devices** form in the sidebar (on a phone, tap
**☰** to open it) → **Add device → Add manually instead**:

1. **Name**: e.g. `Windows desktop`
2. **Kind**: `open-terminal` (the ⓘ hint beside the field explains
   `local` vs `open-terminal`)
3. **Base URL**: `http://<tailscale-ip>:18080` — the device URL the installer
   printed
4. **Token**: the token from the installer

Then click **Add Open Terminal device**. The Terminal, Files, Browser and Desktop panes
enable for that device once its base URL is stored; the stored token is what
lets the hub talk to it, it is write-only, and it is never shown again.

Now open the device's **Terminal**, **Files**, **Browser**, or **Desktop**
pane.

Verify from the hub first if you want:

```sh
curl -H "Authorization: Bearer <token>" http://<tailscale-ip>:18080/files/cwd
```

## Edit, delete or re-key a registered device

Any signed-in member can register a device, but only workspace **owners and
admins** see the **Edit** / **Delete** actions in the **Devices** list (the
server enforces the same rule: a plain member gets `403`, and another org's
device is a `404`).

- **Edit** opens an inline form on that row. A `local` device only exposes its
  name. An `open-terminal` device exposes **Name**, **Base URL** and **Token**.
  `kind` is fixed — delete and re-register if you need to switch between
  `local` and `open-terminal`. A Base URL cannot be cleared once set: replace it
  with another absolute `http(s)` URL (this is also how you move a device to a
  new tailnet address). Saving re-computes the device's capabilities, so adding
  the token to a previously URL-only device enables its panes immediately.
- **Token rotation**: the hub stores the token write-only, so the edit form's
  token field always starts blank. Leaving it blank **keeps** the current token;
  typing a value **replaces** it. To rotate an Open Terminal key, change it on
  the device (restart Open Terminal with a new `--api-key`, or edit
  `~/.morehelm/etc/open-terminal.env` on macOS/Linux /
  `%USERPROFILE%\.morehelm\open-terminal.key` on Windows and restart its
  service/task), then use **Devices → Edit → paste the new token → Save**.
  Until both sides hold the same key the Terminal/Files/Browser/Desktop panes
  fail with `401`/`502`; the hub never displays the old or the new token, and
  the token is never written to the audit log.
- **Delete** asks for a second click (**Delete → Confirm**), then removes the
  device row from this workspace. The machine and its Open Terminal keep
  running, and its conversations stay in the workspace; register it again with
  the same URL and token whenever you want it back.
- Each edit and delete is audited as `device.update` / `device.delete` with the
  device name, kind and changed field names only — never a token value.

## The hub's own Open Terminal

The hub was installed with its own Open Terminal:

- Base URL: `http://127.0.0.1:18080`
- Token on macOS: `grep OPEN_TERMINAL_API_KEY ~/.morehelm/etc/open-terminal.env`
- Token on Windows: `%USERPROFILE%\.morehelm\open-terminal.key`

Add it once with the same **Devices** form (kind `open-terminal`, name e.g.
“This machine”, base URL above, that token) — the installer prints the same
values at the end of a hub install, and the app does not seed the device itself.

**Docker hub?** If the hub itself runs in Docker (see
[`docs/docker.md`](docker.md)), `127.0.0.1` from the hub's point of view is
the app container, not this machine, and the pairing wizard won't save you
from that on its own. The installer registers the address it picked on the
host — the Tailscale IPv4 when Tailscale is up, `127.0.0.1` when it isn't —
and nothing checks whether the hub can reach it, so the loopback case
produces a device that looks paired and never answers.

Be explicit instead. Append `--terminal-bind "$(tailscale ip -4)"` to the
wizard's command, or use the host's LAN IP if there's no tailnet, and the
claim carries an address both the container and your browser can reach.
That second part counts, because the Browser pane loads the device directly.
Registering `http://host.docker.internal:18080` by hand can work for the hub
itself — the compose file maps that name to the host inside the container —
but only when Open Terminal is listening on an interface the container can
reach, and your browser can't resolve the name at all, so the Browser pane
stays broken for that device. The token is the same one above either way.

## Linked apps vs devices

- **Devices** = remote control (terminal/files/browser/desktop) of a machine.
- **Linked apps** = the OpenChamber chat/agent UI. Provision one from
  **Linked apps → Provision OpenChamber**; you do not install OpenChamber on each
  PC. Clients just open the workspace URL, with one-click SSO for managed
  instances.
- OpenChamber can also add **Remote machines / SSH** itself if you prefer its
  own terminal over Open Terminal.

## Updates

Re-run the node installer on that PC, without a pairing code — the code was
single-use, and the device row it created is already there. On macOS and
Linux that's `curl -fsSL <hub-url>/install.sh | bash -s -- --mode node --hub
<hub-url>`, which fetches the current installer and templates from the hub
you've just updated. On Windows, re-run `install.ps1 -Mode node`; it
fast-forwards the checkout first. Either way the installer rebuilds the
launcher, restarts the Open Terminal service or task, and keeps the token
and data, so the hub doesn't need telling anything.
On macOS/Linux the hub's managed OpenChamber update is
**Settings → Instance → Update OpenChamber image and recreate managed apps**.

## Who can open Settings

The **Settings** button is offered to workspace owners/admins (for
**Settings → Members**) and to the deployment's **instance admin** — the first
account that registered on the server, a deployment-wide seat independent of the
org role. An instance-admin-only account opens Settings straight on
**Settings → Instance** and never calls the member-administration routes;
device Edit/Delete still requires the workspace owner/admin role.

- **Settings → Members** (workspace owners/admins): list the workspace's
  members, add an account with a temporary password, change roles and remove
  memberships.
- **Settings → Instance** (instance admin only): server-wide OIDC/SSO (issuer,
  client ID, write-only client secret, scopes, redirect URI, SSO role and
  auto-provisioning), audit-retention days and the OpenChamber provisioning
  image, plus a runtime panel (versions, effective image and its source,
  Docker/Tailscale availability, database driver) and the image
  pull/update actions. A workspace owner who does **not** hold the instance
  seat sees **Members** only: the Instance tab is hidden and the API answers
  `403` for them.
- A plain **member** sees neither Settings nor Audit; they can still add
  devices, open Help and use their chats, terminals and linked apps.

In the Desktop app (Windows and macOS), choose **Join with morehelm-join.json…**
on the setup screen. It asks which folder agents may use unless you tick
whole-computer access, shows the hub address, and switches the app to that hub
only after you confirm. The app never picks up a join file on its own.
