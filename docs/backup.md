# D1 backup and recovery

The `npm run backup` operator commands below require a source checkout and its
development dependencies, run from the repository root. The npm archive and
standalone macOS app do not include the backup script; installing the local
`shared-memory` CLI separately does not provide it. Snapshot and restore actions
also require the explicitly configured Wrangler access described below.

There are two different recovery paths. D1's provider-managed
[Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) is
always enabled on its production backend; the documented window is seven days
on Workers Free and thirty on Workers Paid (checked 8 November 2026). It is an
in-place database rollback, so it can also roll back credential revocations and
purges. Stop client access and review the desired point before using it. No
Time Travel rollback was performed on the source or personal database here.

The optional operator CLI below creates an **encrypted SQL snapshot outside the
provider**. It uses Wrangler's [D1 export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)
and Node's AES-256-GCM implementation. No new runtime package or Worker binding
is needed. This is a database backup, not a copy of the whole deployed service.

## Create and check a snapshot

Use your own private paths outside the checkout, on a trusted Unix host. Parent
directories must be owner-only; files and keys must have owner-only permissions.
The tool refuses symlink inputs, overwriting an existing output and repository
paths. The key is random, is never printed, and is not a password to memorize.

```sh
mkdir -m 700 -p /PRIVATE/keys /PRIVATE/backups
npm run backup -- keygen --key-file /PRIVATE/keys/memory.key
npm run backup -- snapshot --config config/worker.local.json --database YOUR_DATABASE --key-file /PRIVATE/keys/memory.key --output /PRIVATE/backups/first.smbak
npm run backup -- inspect --input /PRIVATE/backups/first.smbak --key-file /PRIVATE/keys/memory.key
```

Replace the example paths and exact lowercase database name. The database must
be the config's `DB` binding. `snapshot` is a remote operator action requiring
Wrangler access. It exports into a mode-700 temporary directory, encrypts, then
removes that directory on normal completion/failure. A process or host crash
can leave the private temporary export behind; inspect private temporary storage
when recovering from a crash. This is not a secure-erasure guarantee.

The versioned container authenticates its header and ciphertext with a fresh
12-byte nonce and a 16-byte GCM tag. The key is 32 random bytes. The encrypted
payload includes database name, creation time, SQL and its digest. Exported SQL
is limited to 32 MiB; very large histories must use another operator procedure.
`inspect` decrypts/authenticates in memory and prints only metadata. A wrong key
or modified ciphertext cannot produce a prepared restore file.

Store a recoverable copy of the key separately from the backup location. Losing
it loses access to these snapshots. Protect the source host as well: encryption
of this file does not encrypt live D1, app traffic or provider backups.

## Schedule explicitly

For a scheduler use `scheduled`, which chooses a unique timestamped filename:

```sh
npm run backup -- scheduled --config config/worker.local.json --database YOUR_DATABASE --key-file /PRIVATE/keys/memory.key --directory /PRIVATE/backups
```

An operator can run it daily through cron/systemd/launchd on a trusted host. Use
absolute paths to Node, the script and config; ensure scoped Cloudflare access
is available non-interactively. A sleeping/offline host does not back up. Check
exit status, last successful snapshot and available disk space; the command
returns nonzero on failure. It does not install a scheduler, delete old snapshots,
manage retention, send alerts or put a Cloudflare credential in the repository.

No periodic backup job has been enabled on the author's machine or cloud account.
The command is ready for an operator-selected schedule and storage policy.

## Prepare a restore into a new database

```sh
npm run backup -- prepare-restore --input /PRIVATE/backups/first.smbak --key-file /PRIVATE/keys/memory.key --output /PRIVATE/restore.sql
```

The SQL output is plaintext, mode 600, and contains the complete D1 snapshot,
including auth hashes and historical text. The command does **not** execute it.
Only use trusted snapshots. Create a new empty D1 database and a separate operator
config pointing `DB` to it; keep that target's Worker disabled and route closed.
Verify the target name/ID before applying:

```sh
npx --no-install wrangler d1 execute YOUR_NEW_EMPTY_DATABASE --remote --config /PRIVATE/restore-worker.json --file /PRIVATE/restore.sql
```

The prepared SQL imports the snapshot and then revokes all bearer/review/OAuth
connections, clears login state, expires outstanding approvals/proposals and
queues current canonical heads for indexing into a fresh vector backend. Old
credentials are not a supported recovery mechanism. The SQL steps are not an
atomic whole-service transaction; leave access closed if import fails midway.

Before opening a replacement instance:

1. Compare canonical heads, complete version payloads, tombstones and receipts
   with the snapshot; inspect the cutoff time and reconcile later purges/deletions.
2. Reconfigure owner identity, bindings, routes, secrets and GitHub callbacks.
   Recreate OAuth KV and client connections. Verify old credentials are denied.
3. Keep semantic search off until a dedicated fresh Vectorize index is built.
   Verify lexical results and reindex status before enabling it.
4. Rehearse owner approval, a second-client read and revocation. Delete the
   plaintext SQL when no longer needed and establish the next backup schedule.

The archive excludes Worker code/config/secrets, provider KV and Vectorize data.
Restoring a D1 copy alone cannot recover those components. The portable
[collection recovery](recovery.md) format remains available separately and omits
D1 authentication state altogether.

## Observed evidence

Local tests cover authenticated roundtrip, randomized ciphertext, overwrite
refusal, wrong keys, tampering, private permissions, symlinks and restored auth
invalidation. An actual cloud D1 export was encrypted, authenticated and imported
into a new isolated D1 database. Canonical heads, complete version payloads and
receipts matched; restored auth was inactive and a reindex job was pending.
The temporary target was then deleted. No personal service/data was used.
This is D1 recovery evidence, not a completed full-service recovery rehearsal,
independent crypto audit or a measured RPO/RTO. See [verification](verification.md).

## Upgrading and rolling back a local installation

This section covers only the local SQLite database (default `~/.shared-memory-mcp/memory.db`,
or the path in `--db`, `SHARED_MEMORY_DB` or `SHARED_MEMORY_HOME`). It is separate from the
D1 procedures above and does not cover cloud rollback. The step-by-step copy,
checkpoint and rehearsal rules are in [offline recovery](recovery.md#local-sqlite-upgrade-rehearsal-and-return-to-a-previous-copy);
this is the operator checklist built on them.

There is no `backup`, `restore` or `downgrade` command for the local database. The
`npm run backup` tool above is D1-only. A local backup is a plain file copy of the
closed database, and a rollback is placing a fresh copy of it back. Do not
invent a restore command, and do not try to open an upgraded database with the old version.

### Before

1. Note the installed version (for example `"version"` in the package's `package.json`;
   the CLI has no `--version` flag) and keep the old package and its Node runtime until you accept the upgrade.
2. On the **new** version, run `shared-memory self-test` (add `--json` for machine output). It uses a
   temporary in-memory fixture, never opens your database or keystore, and checks Node, SQLite and local MCP startup.
3. Stop Studio, `review`, every MCP stdio server and any scheduled client, and prevent restarts. If
   you cannot establish exclusive shutdown, stop here.
4. Make the backup as described in [recovery](recovery.md#local-sqlite-upgrade-rehearsal-and-return-to-a-previous-copy):
   `PRAGMA wal_checkpoint(TRUNCATE)` with a SQLite tool (check no busy readers, all frames checkpointed),
   close it, confirm no `-wal` remains, copy the closed file to private storage, record its SHA-256 and run
   `PRAGMA integrity_check` on a separate copy. Treat the copy as sensitive plaintext. Do not copy only the main
   file while `-wal` still holds data.
5. Optionally, with the **old** version, also run `shared-memory export --out before.json` (full history,
   versions and purge tombstones). This is a logical export for reading and comparison, not a restore command.
   Note that most CLI commands, `export` and `status` included, open the database and run the schema
   initialization of the version you use, so never run them with the new version against the only copy.
6. Rehearse on a copy first: `shared-memory --db /PRIVATE/candidate.sqlite status`, then the checks below.

### Upgrade

There is no separate migration command. Opening a database with the new `LocalDb` initializes it
(`init()` in `local/db.mjs`): the first command or server start after the upgrade applies it. Most statements
use `CREATE ... IF NOT EXISTS` to add tables, triggers and indexes (for example the lexical index,
attestation, per-collection capacity `memory_collection_settings`, key-revocation thresholds, local usage and
vector tables). The one replacement is the `memory_commit_guard` trigger: a
database from 0.8.0 keeps the old fixed capacity guard, which is dropped and recreated in one batch to read
`memory_collection_settings`. In that same batch the upgrade finishes 0.8 purge redaction:
unsigned receipts with a purged digest, matching deleted head and purge tombstone,
no retained versions and no purge attestation have their actor replaced with `purged`.
This is irreversible on the upgraded copy. Start with a fresh copy of the pre-upgrade backup
if an earlier candidate has already replaced the guard. Legacy receipts stay unsigned.
Reopening an upgraded file changes no rows or schema. The SQL under `src/memory/migrations/` is for the cloud/D1
schema and is not what the local CLI applies.

### Verify

Run each against the upgraded copy first (`--db`), then the live path:

```sh
shared-memory status
shared-memory verify --strict       # exit 1 if tampered; --strict also fails on unsigned or partly signed receipts
shared-memory verify-evidence       # fact links and witnesses, exit 1 on drift
shared-memory doctor
shared-memory history FACT_ID
shared-memory facts
```

Legacy unsigned receipts make `verify --strict` fail by design; use plain `verify` to check signed
receipts against stored facts and read the unsigned count. Compare facts, deleted facts and purge
tombstones with `before.json` or the old output, and check client grants. A restored database needs
a new explicit local pin even if the keystore is reused ([anchors](trust-anchors.md)).

### Roll back

1. Stop every process that opens the database. Keep the upgraded file for investigation; do not delete it.
2. Copy the **intact pre-upgrade backup** to the selected restore path, check its SHA-256 and
   `PRAGMA integrity_check` on that copy, and point the **old** version at it (`--db` or `SHARED_MEMORY_DB`).
3. Run the old version's `status` and `verify`, and check facts and client access before reconnecting clients.

Returning to the copy loses every write, approval, deletion and purge made after it was taken. That
includes credential or key revocations: after a rollback a key or client you revoked later may be
active again, and a deleted fact may reappear. Review and reconcile later changes by hand
before reopening access, re-revoke what must stay revoked, and do not merge histories automatically.
The copy also does not recover the keystore, passphrases, external signers or trust anchors.

### Evidence

`test/memory/upgrade-rehearsal.test.mjs` upgrades a copy of the 0.8.0 schema (hash-checked
`test/fixtures/legacy/0001_bootstrap-v0.8.0.sql`) with fictional data on native SQLite, reopens it and
returns to a fresh copy of the snapshot. It is local test evidence only: not run on real user databases, not
across every intermediate version, and not covering an interrupted migration, concurrent processes,
old-binary startup, external keys or cloud. Shell commands above were checked against
`shared-memory --help` and the source, not run against a personal database.
