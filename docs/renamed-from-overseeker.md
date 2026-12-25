# Moving from Overseeker to MoreHelm

MoreHelm was called Overseeker up to version 0.7.0. This page is for people who
installed it under the old name. New installs can skip it.

The database does not change with the name: accounts, chats and settings stay,
and backups made with Overseeker can be restored in MoreHelm. Back up first
anyway ([backup-restore.md](backup-restore.md)).

| Before | Now |
| --- | --- |
| `github.com/hzumbru1/overseeker` | `github.com/hzumbru1/morehelm` |
| `ghcr.io/hzumbru1/overseeker` | `ghcr.io/hzumbru1/morehelm` |
| `~/.overseeker` | `~/.morehelm` |
| `OVERSEEKER_*` settings | `MOREHELM_*` (the hub still reads the old names, and says so when it starts) |
| `dev.overseeker.*`, `overseeker-*.service` | `dev.morehelm.*`, `morehelm-*.service` |
| `overseeker://` links | `morehelm://` |
| `X-Overseeker-Signature` on audit webhooks | `X-MoreHelm-Signature` |

## Hub without Docker (macOS and Linux)

1. Stop and remove the old services.

   macOS:

   ```sh
   for s in server open-terminal; do
     launchctl bootout "gui/$(id -u)/dev.overseeker.$s"
     mv "$HOME/Library/LaunchAgents/dev.overseeker.$s.plist" "$HOME/.overseeker/"
   done
   ```

   Linux:

   ```sh
   systemctl --user disable --now overseeker-server overseeker-open-terminal
   ```

2. Move the folder, and leave a link behind. Chats remember full paths, and
   some may point into the old folder.

   ```sh
   mv ~/.overseeker ~/.morehelm
   ln -s ~/.morehelm ~/.overseeker
   ```

3. Point the settings at the new folder and names:

   ```sh
   sed -i.bak -e 's/OVERSEEKER_/MOREHELM_/g' -e 's#/\.overseeker/#/.morehelm/#g' ~/.morehelm/etc/*.env
   ```

4. Get the MoreHelm source and run its installer in hub mode, as in
   [scripts/install/README.md](../scripts/install/README.md). It keeps the
   existing settings and database, and sets up the new services.

## Docker Compose

Compose names volumes after the project, so tell it to keep the old one. Add
this to `.env` before the first `docker compose up` with the new files:

```sh
COMPOSE_PROJECT_NAME=overseeker
POSTGRES_USER=overseeker
POSTGRES_DB=overseeker
```

Skip a line you already have. For a single container, keep your `-v` volume
name and change only the image to `ghcr.io/hzumbru1/morehelm`. On HexOS and
TrueNAS, keep the paths, database user and database name of your current file.

## Paired computers

On macOS and Linux, do steps 1 to 3 above on each computer, then run the
installer again in node mode as described in
[add-computers.md](add-computers.md#updates). On Windows, remove Overseeker with
the steps in [scripts/install/README.md](../scripts/install/README.md) and pair
the computer again.

## Desktop app

Install MoreHelm from the
[releases page](https://github.com/hzumbru1/morehelm/releases/latest) and sign
in again. It is a separate app, so Overseeker does not update to it and can be
removed.
