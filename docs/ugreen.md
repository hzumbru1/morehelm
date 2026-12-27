# MoreHelm on a UGREEN NAS

This runs the MoreHelm hub on a UGREEN NAS with the **Docker** app in UGOS Pro.
The NAS keeps your chats, accounts and settings. Agents run on the computers you
pair with it, not on the NAS.

> **Not tested on a UGREEN NAS yet.** The file below was tested with Docker on
> another machine. If you try it, please
> [open an issue](https://github.com/hzumbru1/morehelm/issues) and say which
> model you have and how it went.

## What you need

- A UGREEN NAS that can run the Docker app from App Center, with about 1 GB of
  free memory. Intel, AMD and ARM models use the same file.
- A free [Tailscale](https://tailscale.com) account. It gives MoreHelm a private
  `https://` address that works at home and away. No port is opened on the NAS or
  your router.

## 1. Set up Tailscale

In the [Tailscale admin console](https://login.tailscale.com/admin):

1. Open **DNS**. Note your tailnet name, such as `tail1234.ts.net`. Turn on
   **MagicDNS** and **HTTPS Certificates**.
2. Open **Settings → Keys** and generate an auth key. Leave **Reusable** and
   **Ephemeral** off. It is used once, for the first start.

Install Tailscale on the computers and phones you want to use MoreHelm from, and
sign in with the same account.

## 2. Make a secret key

MoreHelm uses this to encrypt the passwords and keys you save in it. On a Mac or
Linux computer, run:

```sh
openssl rand -hex 32
```

On Windows, run this in PowerShell 7:

```powershell
[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
```

Keep a copy somewhere safe, such as a password manager. Without it, saved keys
cannot be read and backups cannot be restored.

## 3. Create the project

1. On the NAS, open **Docker → Project → Create**.
2. Name it `morehelm` and paste in
   [`deploy/ugreen/docker-compose.yml`](../deploy/ugreen/docker-compose.yml).
3. Replace the three values in `<...>`:

   | Value | Use |
   | --- | --- |
   | `<TAILSCALE_AUTH_KEY>` | The auth key from step 1 |
   | `<YOUR_TAILNET>` | The part of your tailnet name before `.ts.net`, such as `tail1234` |
   | `<64_HEX_CHAR_SECRET>` | The secret from step 2 |

4. Deploy it.

## 4. Sign in

1. On a device with Tailscale on, open `https://morehelm.<YOUR_TAILNET>.ts.net`.
   The first visit can take a minute while the certificate is made.
2. Create the first account straight away. It becomes the owner, and sign-ups
   close after that.
3. Go to **Devices → Add device → Create pairing code** and run the command it shows
   on each computer you want agents to work on. See
   [add-computers.md](add-computers.md).

## Updating and backups

- **Back up:** use **Settings → Instance → Backup & Restore** in MoreHelm, and
  keep the secret key with the backup.
- **Update:** back up, change the version in the `ghcr.io/hzumbru1/morehelm` line
  to one from the [releases page](https://github.com/hzumbru1/morehelm/releases),
  and deploy the project again. Your data is kept.
- Your data is in a Docker volume, normally called `morehelm_data`. If the NAS
  offers to delete volumes when you remove the project, say no.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| The `tailscale` container says `/dev/net/tun` is missing | The NAS does not offer the network device Tailscale needs. Please open an issue with your model and UGOS version. |
| The `tailscale` container keeps restarting | The auth key is wrong, used or expired. Make a new one, update the project and deploy it again. |
| The address does not open | Check that Tailscale is on, and that `morehelm` is listed under **Machines** in the admin console. If it is listed as `morehelm-1`, remove the old entry, rename the new one to `morehelm`, and restart the project. |
| The page has a certificate error | Turn on **HTTPS Certificates** (step 1), then restart the project. |
| The page opens but sign-in fails | `PUBLIC_URL` must match the address in your browser exactly. |

Restart the whole project, not one container: MoreHelm shares Tailscale's network
connection.
