# Workspace package: export and import (POD-9039)

A workspace can be written out of one server's database as a **package** of rows and files,
and read into another server's database. Both servers can be SQLite or Postgres, in any of the
four pairings. This is the bottom layer of moving a workspace between servers (POD-9038). Moving
the package between hosts, grants, HTTP routes and the move driver are later tasks. Today the
only callers are the tests and a development CLI (`apps/server/scripts/workspace-package.ts`).

The code is in `apps/server/src/modules/workspace-package/`:

| File | What it holds |
|---|---|
| `format.ts` | The manifest, the records, how values are carried, digests |
| `tables.ts` | The export rule of every workspace and identity table; auto-numbered ids; reset columns; secret checks |
| `exporter.ts` | `exportWorkspace` |
| `importer.ts` | `importPackage`, `abortImport`, `readManifest` |
| `package-io.ts`, `directory.ts` | Where a package lives: memory (tests) or a directory |
| `../../store/workspace-package.ts` | The statements: page reads, batch inserts, self-references, id blocks, implied jobs |

## The package

A package is a **manifest** (`manifest.json`) and **numbered parts** (`parts/000000`, …).

A part is either rows or the bytes of a file:

- A **rows part** holds newline-separated JSON records. `["r", table, [values]]` is a row.
  `["f", table, column, key, value]` sets a self-reference after all the rows of its table are
  in. Values follow the table's column order. `workspace_id` is never carried: the importer
  writes its own.
- A **file part** holds the raw bytes of one file, or one chunk of a file larger than a part.

A rows part is closed at 8 MiB (`PART_BYTES`). No part is larger than 16 MiB (`MAX_PART_BYTES`);
the exporter refuses a single row above that size, naming the row.

The manifest carries:

- the format name and version, the package id, the workspace id and the creation time;
- the schema level (`SCHEMA_LEVEL/<newest migration>`; both migration chains must agree);
- the source's feed identity (feed id and epoch);
- each table's columns with their carriers, its row count and digest, and the range of its
  auto-numbered ids;
- each file class's file count and bytes;
- every part's kind, length and SHA-256, plus for a file chunk its key, class, offset, size and
  whole-file SHA-256;
- the vault's check value (below).

The SHA-256 of the manifest is the package's identity. An import that stopped resumes only with
the same manifest.

### How values are carried

Every column has a **carrier**, taken from the table's Postgres twin. Both engines read and
write the same form:

| Carrier | Carried as |
|---|---|
| `int` | A JSON number below 2^53, otherwise decimal text. Both engines read it as text. |
| `real` | A JSON number |
| `bool` | `true` / `false` (SQLite 0/1, Postgres boolean) |
| `text` | A string |
| `json` | The document's text as a string, byte for byte (Postgres stores `json` text unchanged) |
| `time` | ISO text as `toISOString()` writes it; `''` and U+FFFF stand for Postgres `-infinity` and `infinity` |
| `ms` | Epoch milliseconds (the identity package's timestamps) |
| `bytes` | Lower-case hex |

NULL is JSON null whatever the carrier.

A table's **digest** is the sum, modulo 2^256, of the SHA-256 of each carried row's JSON. A sum
does not depend on reading order, so the importer can keep it across parts in its progress row
and compute it on the target in any order. It is the same on either engine for the same rows.

## What travels

`tables.ts` gives every workspace table a rule (`EXPORT_RULES`) and every identity table one
(`IDENTITY_RULES`):

| Rule | Meaning | Tables |
|---|---|---|
| `rows` | Every row of the workspace travels | Almost all |
| `feed` | The import starts a new feed (ADR 13) | `changes`, `sync_feed`, `sync_kind`, `sync_access_moves` |
| `handed` | Handed over beside the package | `vault_key` |
| `live` | The source's running processes; meaningless elsewhere | `machine_links` |
| `rebuilt` | Derived; rebuilt on the target | `transcript_fts_keys` |
| identity `rows` | The workspace's memberships, their history, revision and invitations | `identity_membership`, `identity_membership_event`, `identity_workspace_revision`, `identity_invitation` |
| identity `stays` | A person's login, across workspaces | `identity_user`, `identity_account`, `identity_session`, `identity_verification`, `identity_one_time_code`, `rate_limit` |

Tables of class `install`, `transient` or `derived`, and tables of origin `legacy`, are never
exported. If the exporter meets a table the manifest marks `planned` or `workspaceColumnPending`,
that is an error, not a skip.

Rows tables are written in the import order: parents before children, the reverse of the
workspace purge's order. The purge's order is held to every foreign key.

**Coverage tests** (`tables.test.ts`) check both directions: a new workspace or identity table
without a rule fails by name, and so does a rule for a table the manifest no longer has. The
round-trip generator (`test-support/workspace-package-fill.ts`) fills every exported table and
fails by name on any table it leaves empty.

### Ids

**Auto-numbered ids** (`AUTOINC_TABLES`, manifest `idgen: autoinc`) are numbered across the
whole database, so they would collide in a database that holds other workspaces. At begin, the
importer reserves a block of ids for each such table on the target. It then shifts every id, and
every column that names one (`AUTOINC_REFERENCES`), by the block's offset. One of those columns
is the steward's cursor in `steward_state`.

**Self-references** (a column naming a row of its own table) are written NULL with the rows,
then set by the `f` records once all the table's rows are in.

**Reset columns** (`RESET_COLUMNS`) travel as the source has them, but the importer writes, and
verifies, the reset value. `conversation_segments.indexed_bytes` is reset to 0, so the
transcript indexer rebuilds transcript search from the imported transcript files.

**Derived columns** travel as stored: `sessions.asks_user` (POD-7123) and
`issue_panel_artifacts.artifact_id`. Postgres's writers keep them consistent with their inputs.
SQLite's triggers derive them again on insert, and the result is the same for a consistent
source.

## Secrets and the vault

No secret travels in plain text. Workspace secrets travel sealed under the workspace's vault
data key; tokens travel as hashes. The exporter refuses a row still holding a plain-text value
(`PLAINTEXT_CHECKS`), naming the row and what seals it, never the value.

**The vault data key does not travel.** The package carries only its check value:
`vaultCheckValue(dataKey, "workspace-package\0" + packageId)`, made for this package and
useless for any other. The caller hands the key to `importPackage` separately. The importer
refuses a key whose check value differs (`vault-key`) before it writes anything. At finish it
checks the key again, wraps it with this server's vault key provider and stores it.

A secret never reaches a command row, a journal, a log, argv or an error text. Refusals name
rows and columns, never values. The development CLI reads and writes the data key through a file
(mode 0600), never argv.

## Export

`exportWorkspace({ database, workspaceId, files, vault, writer, progress })`:

1. **Refuses unless the workspace is fenced.** It needs the transfer fence or a suspension of
   level `suspended`. It refuses a workspace that is `importing`, deleting or deleted.
2. **Reads the rows in one consistent read** (`StoreDatabase.readWorkspaceConsistently`).
   - On Postgres this is one `REPEATABLE READ READ ONLY` transaction.
   - On SQLite a read lease opens no transaction, so consistency rests on the fence: only job
     kinds marked `runsWhileSuspended` run on a suspended workspace (usage measure, the purge,
     identity changes). None of them writes an exported table during an export under the
     transfer fence.
   - Each table is read in keyset pages (`PACKAGE_PAGE`) by its primary key from the
     workspace's first row, and never scans other workspaces' rows. The pages go through the
     query builder, so the engine treats them as reads.
3. **Reads the files** through the storage interface, outside any transaction. Each file goes
   out in part-sized chunks, with its whole-file digest.
4. **Writes the manifest last.** The result is `{ manifest, digest }`.

Memory holds one page and one part: the process never holds a table.

## Import

`importPackage({ database, reader, files, vaultKey, accounts?, progress? })`:

1. **Checks before writing anything.**
   - The manifest must parse, with this format and version.
   - Its schema level must be this build's; otherwise it is refused, naming both levels.
   - Its tables must be exactly this build's exported tables.
   - Every part must be present, with its length and SHA-256.
   - The handed vault key must match the check value.
   - The workspace id must not exist here, unless it is being imported from the same package.
2. **Begin** (`WorkspaceLifecycle.beginImport`).
   - The workspace is provisioned with a new feed identity and an empty change log, born under
     the suspension kind **`importing`** (migration `workspace-importing-suspension`).
   - An existing id is refused (`workspace-exists`). An id being imported from another package
     is refused (`another-package`).
   - In the workspace's system write, the importer reserves the id blocks and writes the
     progress row (`workspace_meta` key `workspace_import.v1`; the exporter leaves it out).
3. **The parts**, in order from the progress row's next part.
   - A rows part is one system write, in batches of `INSERT_BATCH` (500) rows, and moves the
     progress row with it. A repeated part finds the progress row already past it and writes
     nothing, so the import is idempotent per part and resumable at any part.
   - A file is streamed to storage outside any transaction, and every chunk and the whole file
     are verified by digest. The progress row then moves past it. A repeated file is put again,
     with the same bytes.
4. **Finish** (`WorkspaceLifecycle.finishImport`):
   - It checks the received rows' digests against the manifest. It re-reads the target's rows
     and checks them against the digests of what was written; a mismatch names the table and
     the differing columns. It counts the files per class.
   - It checks the vault key again, then wraps and stores it.
   - It schedules the jobs the rows imply (below).
   - It deletes the progress row and discards any capture.
   - It lifts `importing`.

Derived search needs no extra step:

- Person-memory and conversation search (SQLite FTS5) are kept by `AFTER INSERT` triggers, so
  the importer's inserts index them.
- Postgres search is an index over the imported columns.
- Transcript search is rebuilt by the indexer from the imported transcript files, starting
  from the reset `indexed_bytes`.

Memory holds one part (at most 16 MiB) and one batch. The progress row holds two digests per
table.

### The feed

The import has its own feed identity and an empty change log. A client app that kept a
position in the source's feed meets a different feed id. The feed refuses its position
(`feed-identity-mismatch`), and the client app loads from the start. The feed test
(`workspace-package.test.ts`) checks the new identity and the empty log.

### Jobs the rows imply

The job runner does nothing for rows that have no job. At finish, each case in
`IMPLIED_JOB_CASES` (`store/workspace-package.ts`) runs one
`INSERT INTO jobs … SELECT DISTINCT … ON CONFLICT DO NOTHING` over the imported rows, due now:

| Job kind | From the rows of | When (one job per) |
|---|---|---|
| `messages.deliver` | `messages` | Stored mail to a session or issue (per recipient) |
| `housekeeping.message-expiry` | `messages` | Stored mail that expires or waits |
| `housekeeping.queued-messages-expiry` | `queued_messages` | Any queued input (per session) |
| `sessions.queued-input` | `queued_messages` | Any queued input (once) |
| `housekeeping.automation-fires` | `automations` | Enabled with a next run (per automation) |
| `housekeeping.issue-auto-archive` | `issues` | Done or closed, not archived or deleted |
| `housekeeping.session-auto-archive` | `sessions` | Stopped, not archived |
| `housekeeping.worktree-gc` | `issues` | Closed with a worktree |
| `housekeeping.steward-poll` | `podium_events` | Any event (once) |
| `issues.finish-landing` | `issues` | Landed, not closed or deleted |
| `credentials.expiry` | `credentials` | An expiry, not revoked |
| `credentials.sign-in-expire` | `credential_sign_in_attempts` | Any attempt (per attempt) |
| `credentials.chatgpt-attempt-expiry` | `chatgpt_sign_in_attempts` | Any attempt |
| `files.pending-upload-expiry` | `pending_uploads` | Any (once) |
| `files.upload-move` | `pending_uploads` | A move in progress (per upload) |
| `files.artifact-upload-expiry` | `artifact_uploads` | Any (once) |
| `files.orphan-audit` | `sync_feed` | Always (once) |
| `blob.delete-due` | `blob_deletions` | Any (once) |
| `machine-commands.expire` | `machine_commands` | An open command (once) |
| `machine-commands.purge` | `machine_commands` | A finished command |
| `machines.pairing-code-expiry` | `machine_pairing_codes` | Any (once) |
| `quota-history.prune` | `quota_windows` | Any (once) |
| `identity.invitation-expiry` | `identity_invitation` | Any (once) |
| `machine.revoke-after-uninstall` | `machine_commands` | A succeeded uninstall whose machine is not revoked yet (per machine) |
| `cloud-machine-reconcile` | `cloud_machines` | Any cloud machine (once) |
| `reaction.locks.release-for-ended-session` | `locks` | A lock held by an exited session (per session) |
| `reaction.interactions.close-for-ended-session` | `pending_interactions` | An asked or answered question of an exited session (per session) |
| `reaction.sessions.activity-close-for-ended-session` | `sessions` | An exited session whose last activity sample is not `ended` (per session) |
| `reaction.credentials.terminal-exited` | `sessions` | An exited session with an open sign-in attempt or a running login attempt (per session) |
| `reaction.concertmaster.record-delivered` | `messages` | A person's confirmed message to a Concertmaster session that has no entry for it (per message record) |
| `reaction.concertmaster.ask-attention` | `concertmaster_entries` | An ask that is open, or whose notice is still open (per entry) |

Reactions (`reaction.<id>`) are job rows that the commit owing them writes. A workspace at
level `suspended` runs none, so a reaction the export's fence caught is owed again on the new
home. Each case keys its job as the reaction keys its record (a composite id is escaped as
`joinKeyParts` and `messageRecordRowId` escape it). Its payload is the reaction payload with
`seq` and `depth` 0. Every handler re-reads its rows and is safe to run twice. An operator's or
the system's lock holder has no session row and is never released by these cases. The other
reactions are listed with reasons: the housekeeping deadlines and `messages.recheck-after-move`
only schedule jobs that the rows imply themselves, and `notices.push` is a push at the moment a
notice is created.

Every other job kind is listed in `NOT_IMPLIED_JOB_KINDS` with the reason the import does not
schedule it. The reasons fall into four groups:

- **Seeded when the workspace is provisioned.** `beginImport` calls `seedHousekeepingJobs`, as
  for every new workspace: `usage.measure`, the recurring prunes and `projector-lag`.
- **Armed by what happens next on the new home.** A machine connecting, a person asking, a new
  event to notify.
- **Nothing in a package for them to do.** Examples: sealing plain-text secrets (refused at
  export), the purge of a deleting workspace (never exported), the source host's own
  operations.
- **Outside this layer.** The separate identity database. A cloud machine's lifecycle call to
  the control plane is not re-issued; the implied reconcile corrects observed power, and the
  move driver decides about a wish in flight.

A test holds the two lists to the kinds the server defines, in both
directions, so a new job kind must be placed in one of them. The round trip checks that the
implied jobs exist. The real-rows test runs `messages.deliver` and
`housekeeping.automation-fires` on the target and sees a waiting message delivered and a due
automation fire.

### Accounts

A membership names a person's account (`identity_membership.account_id`), and people are not
the workspace's. The optional `accounts` binding maps a source account id to the target's. By
default the id is kept.

- On a SQLite target, people live in the same database. The importer refuses a membership
  naming an account the target lacks (`account-missing`), before writing that part.
- On Postgres, people live in a separate identity database, so no check is possible here. The
  move driver must bind accounts before it imports.

### Abort

`abortImport({ database, workspaceId, files })` removes everything an import wrote:

1. `startImportAbort` adds a `deletion` suspension at level `deleting` (reason "import aborted").
2. The workspace purge's own statements (`purgeWorkspaceRows`) delete its rows.
3. Its files are deleted until a listing comes back empty, outside any transaction.
4. `forgetAbortedImport` drops the feed and frees the id.

Plugin hooks (`onWorkspacePurged`) are **not** called: an import that never finished created
nothing in a plugin.

## Refusals

Every refusal is a `WorkspacePackageRefusal` with a code. A refused import writes nothing.

| Code | When |
|---|---|
| `not-fenced` | Export: the workspace can still change (no transfer fence, no suspension), is being deleted, or does not exist |
| `importing` | Export: the workspace is still being imported |
| `row-too-large` | Export: one row is larger than a part may be |
| `unknown-file` | A stored file under a root the package does not know, a file that vanished or changed while read, a file part of the wrong class |
| `format` | Not a manifest of this format or version, another table list, a bad record, a row of the wrong width |
| `schema-level` | Another schema level; both levels are named |
| `part-missing` / `part-digest` | A part missing, or not matching its length and digest |
| `workspace-exists` | The id exists here and is not being imported |
| `another-package` | The id is being imported from a different package |
| `vault-key` | No key, or a key whose check value differs |
| `account-missing` | A membership names an account the target lacks (SQLite) |
| `incomplete` / `verify` | Finish found parts missing, or rows or files that differ (naming the table and the columns) |

## Development CLI

`apps/server/scripts/workspace-package.ts` runs `export`, `import` and `abort` against a
database path or URL and a state directory. It requires `PODIUM_DEVELOPMENT=1`. Run it on
copies, never on a live instance. The usage is in the file's header. A package without a vault
check value has no data key: `export` writes no key file and `import` needs none. Refusals,
the package's and the lifecycle's, print as one `refused (<code>): …` line with exit code 1. The
server's typecheck covers the file.

## Tests and measurements

| Acceptance | Where |
|---|---|
| Round trips on all four engine pairs; every table filled; counts and digests, files, no dangling ids, reset columns, implied jobs | `workspace-package.test.ts` "round trip" (SQLite pair on every run; all four pairs on the Postgres leg) |
| Vault opens; wrong key refused; search finds a known word; a queued message and a due automation delivered by the background worker's jobs | "on real rows" |
| Two workspaces with the same ids in one database stay apart | "keeps two workspaces … apart" |
| A client app's old log position loads from the start | "gives the import a feed of its own" |
| Ten kills at random parts resume to equal digests; ten aborts leave no row or file | "a killed import" |
| Refusals; nothing written | "a refused import writes nothing" |
| A 2,000,000-row table in fixed batches, heap flat; a reference-size SQLite → Postgres import timed | "at scale" (`PODIUM_PACKAGE_SCALE=1`, Postgres leg; the reference size also `PODIUM_PACKAGE_REFERENCE=1`, about 5 GB of disk); the times are in `docs/measurements/pod-6959-workspace-upgrade.md` |
| Coverage of tables, identity tables, auto-numbered ids and job kinds | `tables.test.ts` |
