# Local PostgreSQL test tools

The Windows disposable-database harness and local backup-helper checks require PostgreSQL **16.15** portable executables in:

```text
tools/postgresql16/pgsql/bin
```

The required files are `initdb.exe`, `pg_ctl.exe`, `createdb.exe`, `psql.exe`, `postgres.exe`, `pg_dump.exe` and `pg_restore.exe`. The harness checks their version before starting its private disposable server.

These binaries are a machine-local prerequisite. Keep `tools/postgresql16/` untracked and out of commits; the project does not redistribute PostgreSQL executables.

From the repository root, run the release-tool checks in a normal, non-elevated Windows PowerShell window:

```powershell
.\tools\test-migration-runner-local.ps1 -ReleaseToolsOnly
```

The wrapper must be started from Windows PowerShell 5.1, using the owner's normal non-elevated account. This is an explicit process-inventory handoff contract, not a documented PostgreSQL or Node.js dependency on PowerShell 5.1: the wrapper captures the process owner SID, non-elevated state, PostgreSQL executable/command-line identity, PID and UTC start time; PowerShell 7 then compares the exact process set and start times against a snapshot no older than 60 seconds. The snapshot protocol currently pins its producer to Windows PowerShell 5.1. Unreadable identities, a changed process set, an elevated token or a different execution identity stop the run. Existing PostgreSQL processes are allowed; the inventory never assumes the process count is zero. No process is stopped or changed.

The process-inventory module uses Windows CIM (`Get-CimInstance Win32_Process`) and .NET process identity APIs. A local PowerShell 7.6.5 capability check found `Get-CimInstance` and `System.Management.ManagementDateTimeConverter` available, but did not query or inspect PostgreSQL processes. That does not prove the complete inventory behaves identically under PowerShell 7. The cached Codex PowerShell process also runs as `CodexSandboxOffline`, which the owner-identity preflight rejects; accepting PowerShell 7 would not make that identity an owner session. No cross-version handoff change is currently enabled.

To exercise only this complete process preflight, without starting PostgreSQL or connecting to a database, run:

```powershell
.\tools\test-migration-runner-local.ps1 -ProcessPreflightOnly
```

The normal test modes use the same preflight, then start the bundled PowerShell 7 runtime in the same Windows account. They retain the execution-identity guard, clear ambient database connection variables, and create only loopback disposable databases. `-ReleaseToolsOnly` verifies the pre-013 baseline and rejection cases, pre/post-013 permissions, and the local custom-format backup/archive checks; it skips the full API integration suite. Do not run the local backup-helper test without `-LocalTestOnly`; that mode is specifically constrained to its synthetic loopback test database.

The full integration harness and `-RestoreHelperOnly` create their unique PostgreSQL data/log directories beneath `%LOCALAPPDATA%\Temp`, outside the repository. `-ReleaseToolsOnly` and `-RestoreHelperOnly` also create a uniquely named synthetic archive folder beneath the private `%LOCALAPPDATA%\BREAK-DISH\ProductionBackups` folder, then remove only that marked folder. They do not open or change an existing production backup. Review and separately approve these local filesystem writes before running those modes. Keep `tools/postgresql16/` local-only and untracked.

The harness records the pre-existing PostgreSQL process inventory before starting. It uses bounded child-process waits and never force-terminates a timed-out process. If a child remains active, its identity is unverified, output cannot be drained, or the disposable server cannot be confirmed stopped with a controlled `pg_ctl -m fast` shutdown, the run fails and preserves the private test environment for owner inspection. Database cleanup uses plain `DROP DATABASE`; it does not use `WITH (FORCE)`, `pg_ctl -m immediate`, or an OS process-kill fallback.

## Local production-backup restore verification

`restore-backup-local.ps1` accepts a custom-format `.dump` archive only from:

```text
%LOCALAPPDATA%\BREAK-DISH\ProductionBackups
```

It starts a new private PostgreSQL 16.15 instance under `%LOCALAPPDATA%\Temp`, bound only to `127.0.0.1` on a dynamically selected port. It restores to a newly created `breakdish_pre013_test` database using one transaction and never uses `--clean` or `--create`. The original archive is opened read-only, hashed before and after, and never moved or rewritten. The helper removes only its marked temporary instance and folder; if it cannot prove ownership or stop the server, it preserves the folder and reports incomplete cleanup.

The release-tools-only harness tests this helper with a generated synthetic 001–012 archive, including invalid path, corrupt archive, unsupported remote-target argument, restore-time failure, rollback and cleanup cases. Run from the repository root in a normal, non-elevated Windows PowerShell window:

```powershell
.\tools\test-migration-runner-local.ps1 -ReleaseToolsOnly
```

After the synthetic restore checks pass, the owner may verify the actual existing archive with:

```powershell
.\tools\restore-backup-local.ps1 -ArchivePath "$env:LOCALAPPDATA\BREAK-DISH\ProductionBackups\<existing-backup-filename>.dump"
```

Replace the placeholder with the existing archive's exact filename. The helper emits only a sanitized result and aggregate counts. It does not connect to production or require `DATABASE_URL`.

The custom archive was created without owner and ACL restoration. This test verifies database structure and data restoration, but it does not recreate production role memberships, object ownership, grants or other PostgreSQL permissions. Treat role and permission recovery as a separate, documented recovery requirement.

## Encrypted project source snapshot

`backup-project-encrypted.mjs` creates an encrypted source snapshot from the current working tree, including eligible modified, untracked and selected ignored project files. It creates separate encrypted packages under `D:\BREAK_DISH\Project_Backups`, `Master_Plans`, `Approved_Designs` and `Recovery`. The archive manifest records the source branch/commit, relative paths, sizes, SHA-256 hashes and categorized exclusions. Age decryption is streamed into an in-memory verifier; plaintext archives are not extracted onto D:. This is a source backup only and never connects to PostgreSQL or creates a database dump.

The utility excludes credentials/private-key files and ambiguous credential-bearing text, `.git`, dependency caches, local PostgreSQL data/runtime, age build/download trees, temporary folders and previous backup outputs. It fails closed on content it cannot classify, source links/reparse points, destination ACLs that are too broad, destination collisions, insufficient capacity or age-tool integrity failures. It never adjusts drive permissions or overwrites an existing artifact. A report with `noFilesWritten: true` means the backup did not happen.

After the destination ACL has been reviewed outside the utility and a fresh preflight passes, use an ordinary non-elevated PowerShell 7 window at the project root:

```powershell
node .\tools\backup-project-encrypted.mjs --preflight-only
node .\tools\backup-project-encrypted.mjs --create
```

The first command is read-only. The second re-runs source and drive checks, requires an interactive owner confirmation and age encryption passphrase entry, writes uniquely named artifacts without replacement, then verifies decryption and every archived file hash before reporting success. Keep the passphrase outside the project and the drive; losing it makes the encrypted archives unrecoverable. Do not put it in command history, environment variables, a manifest, or logs. Use Windows Safely Remove Hardware only after the utility has exited and Windows reports that the drive can be ejected.

A verified source snapshot does not include or prove a PostgreSQL database backup. Production export, PITR and database restore are separate workstreams requiring their own authorization and verification. Do not call full disaster recovery tested until a separate isolated restore succeeds.

## Venue workbook import preparation

Use `prepare_venue_directory_import.py` to validate the owner-supplied venue workbook locally. It reads only the `Venues` sheet; other workbook sheets are not treated as instructions or import data. The default is read-only and prints aggregate counts only:

```powershell
python .\tools\prepare_venue_directory_import.py .\input\venue-directory.xlsx
```

The report checks required fields, UK postcode shape, exact normalized name/postcode and address/postcode duplicates, shared postcodes, and missing source URLs. These checks do not verify that an address, venue, table count or table availability is current. All exported candidates remain unverified and ineligible for public listings. The optional `--write-private-draft` mode writes the complete source-preserving draft only beneath `%LOCALAPPDATA%\BREAK-DISH\VenueImportDraft`, after checking that the folder has no reparse points and its ACL is limited to the current owner, SYSTEM and local Administrators. It never writes into the repository or OneDrive and never overwrites an existing draft. Review the draft privately before any later, separately approved import into the shared PostgreSQL database.
