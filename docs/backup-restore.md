# Hub backup & restore

Instance-admin only, in **Settings → Instance → Backup & restore**
(`POST /api/admin/backup`, `POST /api/admin/backup/restore`). Both operations
are audited (`backup.download`, `backup.restore`, `backup.restore_failed`,
`backup.reauth_failed`) with table/row counts only — never archive contents
or submitted credentials.

An admin session alone isn't enough for either operation. Sessions live
30 days, so the hub asks for fresh proof: accounts with a local password
re-enter it, plus a two-factor or recovery code when two-factor is enabled
(each code authorizes one action). Single-sign-on-only accounts have
neither, so for them the session itself must come from the last ten
minutes — sign out, sign in again through the identity provider, then take
or restore the backup. That's the honest limit there: the hub can't ask an
identity provider to re-challenge, so a cookie stolen minutes ago would
still work, while one stolen days ago won't. Attempts are rate-limited per
user and IP.

## Format

A single JSON document (no compression, no extra tooling needed to inspect):

```json
{
  "format": "overseeker-backup",
  "formatVersion": 1,
  "manifest": {
    "schemaVersion": "18",
    "createdAt": "2026-…Z",
    "appVersion": "0.2.0",
    "tables": 33,
    "rows": 1234
  },
  "tables": { "users": [ { "id": "…", "...": "…" } ], "...": [] }
}
```

- The table and column lists are **derived from the live schema**
  (`information_schema`) at export/validation time, not hand-maintained, so
  new tables/columns are included automatically. Generated columns (the
  full-text `search_vector`s) are excluded — Postgres recomputes them.
- Every durable application table is exported, including
  `instance_settings`. Transient credential tables are absent entirely:
  `sessions`, `oidc_states` (raw OIDC state, nonce and PKCE verifier),
  `oidc_totp_challenges`, and `workspace_handoff_tokens`. Pairing codes
  split by row: unclaimed codes are live credentials and never travel,
  while claimed ones are spent hashes that record who registered each
  device, so they stay — a pre-v25 restore needs them to give a paired
  device back to its owner rather than the org owner.
  Attachments/files that live outside the database are **not** included.
- Values are JSON scalars (text, integers, nulls). Bigints travel as strings.

## The INSTANCE_SECRET_KEY requirement (read this)

Sealed secrets are exported **as-is, still encrypted** (AES-256-GCM under
`INSTANCE_SECRET_KEY`): provider credentials, the Web Push (VAPID) private
key, OIDC client secrets, email passwords, sealed workspace passwords,
delivered-credential material, and similar rows.

- A backup is therefore only **fully restorable on a hub running the same
  `INSTANCE_SECRET_KEY`**. The restore enforces this up front (see Restore
  semantics, point 2): every sealed value in the archive must decrypt with
  the restoring hub's key, or the restore is refused with a `400` naming
  the cause and the remedy — before any live row changes. Without that
  check, a wrong-key restore would "succeed" and leave every sealed value
  silently undecryptable until an admin re-entered those secrets.
- The key itself is **never in the archive**. Back the key up separately and
  treat the archive as sensitive anyway: it contains password hashes and
  everyone's conversations, even though sessions and other transient
  credentials are never in it.

## Restore semantics

1. **Confirmation.** The UI requires typing `RESTORE`; the API requires
   `confirmation: "RESTORE"` in the request body.
2. **Validate first, touch nothing.** The archive is fully validated against
   the live schema before any row changes: format and `formatVersion`,
   manifest, schema version no newer than this hub (see below), no unknown
   tables or columns, and every value matching its column's type and
   nullability. A same-version archive must still match the live schema
   exactly — a missing table there is corruption, not age.
   Corrupt JSON, truncated archives and wrong types are all rejected the
   same way: `400`, live data fully intact. The same pre-flight also checks
   the sealed secrets (point 5 of the key requirement above): a backup
   sealed under a different `INSTANCE_SECRET_KEY` — or restored on a hub
   with none configured while the archive holds sealed values — is refused
   here, with the remedy in the error message.
3. **One transaction.** The wipe + load runs inside a single database
   transaction on both drivers (real Postgres via `pg`, embedded PGlite),
   so any failure mid-import — e.g. a duplicate primary key that passed
   shape validation — rolls the whole restore back and the hub keeps its
   pre-restore data. Before the transaction starts the server also takes an
   in-memory snapshot of current data; it is never written to disk or
   returned and is discarded when the request ends (the transaction rollback
   is the actual guarantee; the snapshot is defence-in-depth for the failure
   path). Restore during a quiet/maintenance window: concurrent writers are
   not locked out by anything beyond the transaction itself.
4. **Older backups restore into newer hubs.** The backup taken right
   before an upgrade is exactly the one an operator needs after it, so it
   works: a table the archive predates restores empty, a column it predates
   gets that column's live default (or NULL), and after the load the hub
   re-runs its idempotent migration script inside the same transaction,
   so data backfills like device owners apply to restored rows instead
   of leaving them on pre-upgrade rules — and a migration that fails
   over the restored rows rolls the whole restore back. This rests on the schema history staying additive — no dropped
   or renamed tables or columns. Where a `NOT NULL` column added since has
   no default the validator can honestly invent, the restore refuses and
   names the column rather than guessing. A backup from a **newer** hub is
   still refused: upgrade this hub first. Rows that violate a constraint
   added since the backup (a duplicate under a new unique index, say) fail
   the load transaction and roll back cleanly; restore that archive into a
   hub on its own version, fix the rows, and upgrade.
5. **Sessions are invalidated.** The transient tables listed above are
   wiped and **not** restored, and an older archive that still contains
   them has those rows dropped during validation. After a successful
   restore every user — including the admin who restored — must sign in
   again. The `backup.restore` audit event is written into the restored
   database after the transaction commits, with the archive's own schema
   version.

## Limits

- Restore upload body limit: 64 MiB. Archives over 500,000 total rows are
  rejected during validation.
- Very large hubs should prefer a database-level backup (`pg_dump` /
  copying the PGlite data directory while stopped); this feature is a
  portable, logical backup for upgrades, moves and disaster recovery of
  small-to-medium hubs.
