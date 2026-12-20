# Production Overseeker update / backup / rollback

These scripts update an **existing per-user Overseeker hub**. They do not run or
replace the installer, change application files out of band, install Node, or
change service definitions.

- macOS / Linux: `update.sh`
- Windows PowerShell 5.1 / PowerShell 7: `update.ps1` (ASCII-only)

The expected repository layout is deliberately strict:

```text
<prefix>/etc/hub.env             Unix environment (optional on Windows)
<prefix>/src/                    clean git checkout and app root; default --source/-Source
<prefix>/data/                   default persistent PGlite directory
<prefix>/backups/                private, timestamped update backups
```

`--source` / `-Source` names the **repository root** (where
`apps/server/package.json` lives; legacy checkouts with
`overseeker/apps/server/package.json` are also accepted automatically). The
source root must be the git top level; a checkout discovered through a parent
directory is not accepted.

## Update

Run from an interactive login session as the same user that owns the hub and its
user service. The checkout must have no modified, staged, or untracked files.
Do not run two updates or an installer concurrently.

macOS / Linux:

```sh
bash "$HOME/.overseeker/src/scripts/update/update.sh" --dry-run
bash "$HOME/.overseeker/src/scripts/update/update.sh"
```

Options:

```text
--prefix DIR   existing installation, default ~/.overseeker
--source DIR   existing repository root, default <prefix>/src
--dry-run      print all actions; do not change files, checkout, or services
--no-pull      build the current commit instead of pulling
```

Windows:

```powershell
$Updater = "$env:USERPROFILE\.overseeker\src\scripts\update\update.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File $Updater -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File $Updater
```

Parameters are `-Prefix`, `-Source`, `-DryRun`, `-NoPull`, and optionally
`-HealthTimeout 60`. The default prefix is `%USERPROFILE%\.overseeker`. Use
`-NoPull` for an intentional offline rebuild; it does not skip backup,
typecheck, build, restart, health check, or failure rollback.

A normal run performs these steps:

1. Validate dedicated paths, the app layout, and the clean git checkout; record
   the full old commit and current branch.
2. Parse `hub.env` with a non-executing parser. It is never sourced, evaluated,
   or printed. Unix requires `DATABASE_URL`; its `PORT` defaults to `8787`.
   Without `hub.env`, Windows uses the installer's `8787` and `<prefix>\data`
   defaults. A custom Windows launcher/task must use the same `PORT` and
   `DATABASE_URL` supplied in `hub.env`; creating that file does not itself
   reconfigure the standard Windows launcher.
3. Acquire a per-prefix update lock and create a private backup directory named
   `<prefix>/backups/<UTC timestamp>-<unique>`.
4. Copy `hub.env` when present and back up the selected database (details below).
5. Run `git pull --ff-only` unless disabled. There is no force pull or merge of
   local edits. Record the new commit.
6. In the app directory (`<source>`, or legacy `<source>/overseeker`), run
   `npm ci --include=dev`, `npm run typecheck`, and
   `npm run build -w apps/web`; require `apps/web/dist/index.html` afterward.
7. Restart only the Overseeker server service:
   - launchd: `gui/<uid>/dev.overseeker.server`;
   - systemd: `systemctl --user`, unit `overseeker-server.service`;
   - Windows: per-user Scheduled Task `Overseeker Server`.
8. Poll `http://127.0.0.1:<PORT>/health`. The default timeout is 60 seconds.
   Unix also accepts `OVERSEEKER_HEALTH_TIMEOUT=1..600`.
9. Move Open Terminal to the pinned version (`OPEN_TERMINAL_VERSION` in the
   updated checkout's installer — the source of truth). The step reads the
   installed version with `uv tool list`, reports current vs target, and
   skips when they already match; otherwise it runs
   `uv tool install --force 'open-terminal==<pin>'` and restarts only the
   Open Terminal service/task so the new version takes effect. It is
   deliberate and visible, never a floating upgrade: there is no
   `uv tool upgrade` anywhere in the update flow. A failure in this step
   is warned about loudly but never rolls the (already healthy) hub
   back.

The Open Terminal service/task is otherwise **not** stopped, restarted, or
reconfigured, and any PostgreSQL server service is left alone. The scripts
do not upgrade Node.

### Failure and rollback

A pull, install, typecheck, build, restart, or new-version health failure starts
rollback. Rollback stops only the Overseeker server, checks out the old commit
(and restores its original branch ref when there was one), restores the saved
environment, restores the database, rebuilds, restarts, and checks health again.
The process exits **nonzero even when rollback succeeds**, so automation cannot
mistake a rolled-back update for a successful update.

If rollback itself fails, the error is explicit. Keep the server stopped until
the database state is understood, inspect the service logs, and use the backup;
do not hide the failure by rerunning an update repeatedly. The update lock is
released in a finally/exit path. After a crash, verify that no updater is still
running before removing a stale **empty** `<prefix>/.update-lock` directory
(`rmdir` on Unix, non-recursive `Remove-Item -LiteralPath` on Windows).

Dry-run is read-only but still requires an existing valid installation and clean
checkout. It does not test the remote, npm, PostgreSQL credentials, the service
manager, or health endpoint.

## Database backup behavior

### PostgreSQL (`postgres://` or `postgresql://`)

Requirements: `pg_dump` and `pg_restore` on `PATH`, with versions compatible with
the server and sufficient database privileges. The URL is passed directly to the
client tools; it is never included in updater output. Native client diagnostics
go to the private `postgres.log` inside the backup rather than the terminal.

The initial consistent online dump is custom-format `postgres.dump`. During
rollback the updater first writes `failed-postgres.dump`. If that preservation
dump fails, it refuses to overwrite the failed database. Otherwise it runs:

```text
pg_restore --clean --if-exists --exit-on-error --dbname=<URL> postgres.dump
```

This is a logical restore, not filesystem snapshots or point-in-time recovery.
Roles, tablespaces, extensions, and other cluster-global prerequisites must
already exist. `--clean` drops objects represented in the dump; review extra
objects created by a failed migration before considering the failed dump
disposable. The PostgreSQL service itself is never managed by this script.

### Persistent PGlite (`pglite:`)

The URL parser matches the server's accepted `pglite:` forms and resolves the
data directory against the app working directory. The directory must already
exist and pass overlap checks: it cannot be a root/profile, contain the
installation or source, or live inside the source or backups. Relative PGlite
paths are supported but absolute paths are recommended for production.

The updater stops only the Overseeker server and copies the directory with
metadata to `pglite/` in the backup. On Unix it restarts the old server while
npm/build run, then restarts it again for the new build. On Windows the server
stays stopped through npm/build because Node/native module files can be locked.
Only one server process may use a PGlite directory at a time.

During rollback, any current data directory is **moved**, not deleted, to
`failed-pglite/` in the backup. The saved `pglite/` directory is then copied to
the verified original location. `failed-pglite/` therefore retains data written
by the failed version. On Windows, a recorded child Node process is stopped only
after its PID and command line are verified as this app; the updater never kills
a process merely because it owns port 8787.

`:memory:`, empty, and unknown database URLs are refused because there is no
persistent data to restore.

## Backup contents and retention

Depending on database type, a backup contains:

```text
update.meta            old/new commit, timestamps, completion/rollback status
hub.env                saved environment, when present; secret material
postgres.dump          initial PostgreSQL logical dump
postgres.log           private PostgreSQL client diagnostics
pglite/                initial PGlite directory copy
failed-hub.env         configuration observed during rollback, when present
failed-postgres.dump   failed new PostgreSQL state, preserved before restore
failed-pglite/         failed new PGlite directory, moved aside before restore
```

Unix creates the backup directory as mode 700 and environment/client artifacts
as mode 600. Windows makes a best-effort current-user-only ACL and warns if ACL
hardening fails. Backups contain secrets and user data regardless of ACLs:
include them in the host's normal encryption/access-control policy.

Backups are kept after both success and rollback. There is **no automatic
pruning**. Monitor disk use and remove old backups only through a separate,
reviewed retention policy after verifying the paths. The old commit is recorded,
but the backup is not a source archive; keep the corresponding git objects and
remote history available.

## Manual restore after a failed rollback

Automatic rollback is preferred. Manual restoration must use code/schema from
the same old commit as the database backup. Stop the Overseeker server before
restoring PGlite or PostgreSQL, preserve the current failed state under a new
name/path, and do not delete anything until recovery is verified.

### Unix PGlite example

Set `BACKUP` to one exact reviewed backup directory and `DATA` to the configured
PGlite directory. The following moves rather than deletes failed data:

```sh
PREFIX="$HOME/.overseeker"
BACKUP="$PREFIX/backups/20260102T030405Z-abc12"  # replace with the actual name
DATA="$PREFIX/data"                              # or the configured PGlite path

# macOS
launchctl bootout "gui/$(id -u)/dev.overseeker.server"
# Linux instead: systemctl --user stop overseeker-server.service

mv "$DATA" "$BACKUP/manual-failed-pglite"
cp -a "$BACKUP/pglite" "$DATA"
cp -p "$BACKUP/hub.env" "$PREFIX/etc/hub.env"

# macOS (the bootout above unloaded it)
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.overseeker.server.plist"
# Linux instead: systemctl --user start overseeker-server.service

curl -fsS "http://127.0.0.1:8787/health"  # use the configured PORT
```

The destination passed to `mv` must not already exist. Confirm that the service
is actually stopped before moving its data. If `DATA` was a symlink, review its
target rather than assuming the example path is correct.

### Windows PGlite example

```powershell
$Prefix = "$env:USERPROFILE\.overseeker"
$Backup = "$Prefix\backups\20260102T030405Z-abc12"  # replace with actual name
$Data = "$Prefix\data"                              # or configured PGlite path

Stop-ScheduledTask -TaskName 'Overseeker Server'
# Ensure the launcher and its Node child are stopped. The updater normally
# verifies run\server.pid and the child command line before stopping an orphan.

Move-Item -LiteralPath $Data -Destination "$Backup\manual-failed-pglite"
Copy-Item -LiteralPath "$Backup\pglite" -Destination $Data -Recurse
if (Test-Path -LiteralPath "$Backup\hub.env") {
    Copy-Item -LiteralPath "$Backup\hub.env" -Destination "$Prefix\etc\hub.env" -Force
}
Start-ScheduledTask -TaskName 'Overseeker Server'
Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8787/health'
```

The move destination must not already exist. Do not use this example while the
server or a Node child still has the data directory open.

### PostgreSQL example

First stop Overseeker, dump the current failed database to a **different** file,
then restore the initial dump using the configured URL and suitable privileges:

```sh
pg_dump --dbname='postgres://USER:PASSWORD@HOST/DB' --format=custom \
  --file="$BACKUP/manual-failed-postgres.dump"
pg_restore --clean --if-exists --exit-on-error \
  --dbname='postgres://USER:PASSWORD@HOST/DB' "$BACKUP/postgres.dump"
```

Use the same commands with paths and quoting appropriate to PowerShell on
Windows. Do not paste real credentials into shared logs or shell history. Start
Overseeker and verify `/health` after the restore.

## Operational limits

- One host, one per-user Overseeker server, one configured database. There is no
  multi-host coordination, leader election, replication, or high availability.
- Updates and PGlite copies involve downtime; this is not a zero-downtime or
  blue/green deployment mechanism.
- No automatic backup rotation, remote/off-host copy, disaster-recovery drill,
  database role provisioning, or PostgreSQL point-in-time recovery.
- No Open Terminal, Node.js, operating-system, service-definition, or installer
  updates. Those remain separate administrative tasks.
- Rollback cannot guarantee application compatibility if an operator manually
  changes unrelated configuration or external dependencies during an update.
- A successful health check verifies this local server endpoint only, not every
  device, UI workflow, or external integration.

## Tests

From the app checkout:

```sh
node --test tests/update-scripts.test.ts
```

The Node built-in tests cover Bash syntax, safe environment parsing, Unix
PGlite/PostgreSQL dry-runs, secret redaction, unsafe paths/dirty checkout,
backup retention after success, and health failures with fake
service/npm/curl/PostgreSQL commands. The rollback tests verify old data is
restored and failed new PGlite/PostgreSQL data is retained. No real live update
or service operation is run.

The PowerShell file is always checked for ASCII-only content and narrow removal
operations. If `pwsh` is available, its parser is also invoked. Otherwise that
parser test is explicitly skipped; validate on Windows PowerShell 5.1 or
PowerShell 7 before relying on a Windows production update.
