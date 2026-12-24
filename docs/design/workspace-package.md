# Workspace package: export and import (POD-9039)

A workspace can be written out of one server's database as a **package** of rows and files,
and read into another server's database. Both servers can be SQLite or Postgres, in any of the
four pairings. This is the bottom layer of moving a workspace between servers (POD-9038). A
server move uses it for both of its targets: to Podium Cloud (`hosted-target.ts`, POD-9041) and
to one of the workspace's own machines (`machine-target.ts`, POD-9043; see "A server move to a
machine" below). The tests and a development CLI (`apps/server/scripts/workspace-package.ts`)
call it too.

The code is in `apps/server/src/modules/workspace-package/`:

| File | What it holds |
|---|---|
| `format.ts` | The manifest, the records, how values are carried, digests |
| `tables.ts` | The export rule of every workspace and identity table; auto-numbered ids; reset columns; secret checks |
| `exporter.ts` | `exportWorkspace` |
| `importer.ts` | `importPackage`, `abortImport`, `readManifest`, `refuseInstallationSection` |
| `installation.ts` | `importInstallationSection`: the installation section, applied by a move to a machine |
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
| identity `stays` | A person's login, across workspaces: not a workspace's row (a move to a machine carries some of them in the installation section, below) | `identity_user`, `identity_account`, `identity_session`, `identity_verification`, `identity_one_time_code`, `rate_limit` |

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

### Sealed values change their workspace binding (POD-9145)

A sealed value names its workspace in its authenticated data (`vault-envelope.ts`, the
workspace-bound form), and a move can change the id: a self-hosted `local` becomes a hosted
`ws_` id, and a hosted workspace moved back becomes `local`. So the importer opens each sealed
value with the handed key under the **source** id (the manifest's `workspaceId`) and seals it
again under the **target** id, in memory, before its row is written. The opener never accepts
another id: every self-hosted workspace is `local`, so accepting the source's id would give
every moved workspace the same binding.

- **Which columns.** `SEALED_COLUMNS` (`modules/workspace-package/sealed.ts`) names them:
  `workspace_secrets.value` (the settings secrets, the fingerprint key, the session tool token
  key and the machine upload token key), `credential_secrets.ciphertext`/`nonce`/`key_id` (agent
  logins and keys, bound to the credential's type and version) and
  `chatgpt_sign_in_attempts.sealed_*` (a ChatGPT sign-in's nonce and verifier). `tables.test.ts`
  holds every exported column whose name says it is sealed to this list or to
  `NOT_VAULT_SEALED` (`carried_sign_ins.sealed`, sealed with a key from the old sign-in token,
  not the vault). At run time a value sealed under the workspace's data key in any other column
  is refused (`sealed`), so a new secret column cannot be forgotten.
- **Repeatable.** A value that already opens under the target's id is left as it is. A move that
  keeps its id (the server move to a machine, `local` to `local`) re-seals nothing.
- **Fail closed.** A value that opens under neither id, one sealed under another data key, or a
  sealed value without a handed key stops the import (`sealed`), naming the table and column.
  Nothing is skipped or written unopened.
- **Verified.** Sealed bytes no longer compare between source and target. As each value is
  opened from the package (whose bytes the part digests verify against the source's), its
  keyed digest (HMAC under a key derived from the data key, over the table, the row's key and
  the opened value) is summed per table into the progress row. Once every part is in, before
  `beforeFinish` and before the workspace opens, every stored sealed value is opened under the
  target's id and the sums are taken again; they must be equal (`verify`, naming the table and
  the counts). `ImportResult.sealed` gives the count per table. Only sums and counts are kept.

A secret never reaches a command row, a journal, a log, argv or an error text. Refusals name
rows and columns, never values. The development CLI reads and writes the data key through a file
(mode 0600), never argv.

## The installation section (POD-9043)

A server move to one of the workspace's own machines moves a self-hosted installation, not only
its workspace. What the installation needs beyond the workspace travels as a small, explicit
**installation section** of the package: the manifest's `installation` field names its tables
(with their digests), its parts and the install vault's check value. Its rows are `r` records
in parts of their own, after the workspace's rows.

**Only a move to a machine reads it.** `importPackage` refuses a package that carries a section
(`installation`) unless its caller passes `installation: 'applied'`, which only the machine
target's import does (`modules/server-transfer/target-import.ts`). Every other import, the
hosted import included, refuses it before it writes anything. The hosted import's `begin` route
refuses it earlier still, before it opens anything (`refuseInstallationSection`, POD-9040). The exporter writes a section only when its
caller asks for one, and only from a SQLite server.

**Secrets in the section are sealed to the target as the vault key is.** Each secret value is
sealed for the trip under the install vault's data key, bound to its table, column and row
(`installationSealName`). The install vault's data key does not travel in the package; it is
handed over beside it, with the move's other keys, and the section carries only its check value
(`vaultCheckValue(key, "workspace-package-installation\0" + packageId)`). The target opens the
sealed values with the handed key, stores the key wrapped by its own outside key file, and reads
it back before it lifts anything. The exporter refuses an install secret the install vault has
not sealed yet (the job `secrets.seal` seals it), naming the key, never the value.

**Applying it** (`importInstallationSection`) happens on the target's fresh database, offline,
before the workspace is imported (a membership names a person, so people come first). It checks
every row against its table's digest and the handed key against the check value, then in ONE
transaction: writes the people, their logins, sign-ins and one-time codes; replaces the fresh
database's own `meta` and `server_secrets` keys that the section owns; stores the install vault's
data key; reads every table back; advances the Connect identity's generation by one (so Connect
tells the new server from the fenced old one); and marks the database with the package's digest
(`meta` key `server_move_installation_v1`), so a repeat is a no-op. A database that already holds
people, or another package's section, is refused.

### Every identity and install table, decided

`tables.ts` (`INSTALLATION_RULES`) holds one rule per identity and install table of the manifest.
It is typed complete: a new table of either class does not compile until it is decided, and
`tables.test.ts` checks both directions against the manifest.

| Table | Rule | Why |
|---|---|---|
| `identity_user` | section | The people who sign in to this installation; their memberships (workspace rows) name them |
| `identity_account` | section; `access_token`, `refresh_token`, `id_token` sealed | Each person's login methods: the password hash, so every person signs in with their old password; an OAuth link's tokens are sealed for the trip |
| `identity_session` | section | The client apps' sign-ins (token hashes only), so a signed-in client app stays signed in |
| `identity_one_time_code` | section | One-time codes, by hash only: among them the relocation claims the source mints for each connected browser just before the fence, with which the browser signs in at the new server's address (a cookie of the old address is not sent to the new one) |
| `identity_verification` | stays | Short-lived e-mail verification links whose value is the live token; one pending during the move is asked for again |
| `rate_limit` | stays | Request budgets of the source server's endpoints; the target counts its own |
| `identity_membership`, `identity_membership_event`, `identity_workspace_revision`, `identity_invitation` | workspace | The workspace's own rows: in the package's workspace part |
| `meta` | section, key `installation_identity` only | The Connect identity's public half, its generation advanced by one on the target. Every other key marks the source database's own upgrades and boot imports, which the target's fresh database sets for itself |
| `server_secrets` | section, keys `installation.privateKey`, `updates.signingKey`, `identity.signingSecret`, `updates.signingKeyAnchor`, `integrations.linearApiKey`; every value sealed | The Connect identity's private key; the update signing key and its public anchor, so update checks of the new server verify with the same key; the identity signing secret, so a client app's sign-in cookie stays valid; the Linear integration's key, a setting. The three the install vault seals are sealed twice and opened once |
| `install_vault_key` | handed | The install vault's data key, wrapped by the source's outside key: handed over beside the package and wrapped again by the target's |
| `counted_limits` | stays | Account and pairing budgets of the source's processes |
| `member_window_presence` | stays | Window leases of client apps connected to the source's processes |
| `workspace_state` | stays | The target's lifecycle writes its own row when the import provisions the workspace |
| `workspace_usage`, `workspace_upload_charges` | stays | Storage readings: the target's `usage.measure` job measures the imported workspace again |
| `workspace_suspensions` | stays | Suspensions the source's service set (the move's own fence among them); the import sets and lifts its own |
| `workspace_lifecycle_events` | stays | What the source server did to the workspace; the target records the import |
| `schema_floor` | stays | The database file's schema floor; the target's database is migrated fresh to the same schema level |
| `jobs` | stays | The source's background queue; the importer schedules the jobs the rows imply and the target seeds its own |
| `member_invites`, `user_credentials` | stays | Legacy rows read once by the source's boot identity import, which ran there |
| `__drizzle_migrations`, `schema_version` | stays | The migration ledgers of the source's database file |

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

During a server move the source keeps just the rows and manifest on disk. The portable write
fence covers both export and upload. Each attempt to send a file part reads its range from
the original workspace store and verifies the file size, part length and SHA-256 against the
manifest. A missing file or a mismatch aborts the move. Standalone exports still write all
parts and use the same manifest format.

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
   - Each sealed value is re-sealed to the target's id before its row is written ("Sealed
     values change their workspace binding" above).
   - Once every part is in, every stored sealed value is opened under the target's id and
     checked by keyed digest, before `beforeFinish`.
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
| `sealed` | A sealed value that opens under neither the source's nor the target's id, is sealed under another data key, comes without a handed key, or sits in a column the package does not class as sealed |
| `account-missing` | A membership names an account the target lacks (SQLite) |
| `incomplete` / `verify` | Finish found parts missing, or rows or files that differ (naming the table and the columns) |
| `installation` | The package carries an installation section and the import is not a move to a machine; or, applying a section: none in the package, a database that already holds people, an install secret still in plain text at export |

## A server move to a machine (POD-9043)

A self-hosted server moves to one of the workspace's machines with the same package as a move to
Podium Cloud. No path copies `podium.db`, and no fixed size limit applies: the preflight checks
free space against the workspace's measured size.

| Step | Source (`machine-target.ts`) | Target's daemon (`apps/daemon/src/server-transfer.ts`) |
|---|---|---|
| preflight | Measures the workspace from the database, write-ahead log and file listing. The source needs room for rows and the manifest. The target needs room for the full package and the server it becomes. | Answers its free space for the bytes asked |
| stage | Prepares a RESERVATION: a move manifest with no package | Takes the lock, refuses too little space (both figures), opens the candidate listener every machine probes |
| final-stage (fenced) | Exports the package with its installation section, aborts the reservation, and prepares the package's stage under a new transfer id (as a changed copy always did); streams the package's manifest, then every part, over the chunk leg | Writes the stream in order; a part of no bytes is made, not sent; a chunk sent again is compared |
| final-validate | Sends the workspace and install vault keys in the validate request; asks again while the answer is `importing` | Checks the keys against their check values, then runs the server's `importServerMove` (`modules/server-transfer/target-import.ts`), injected at the entry points: a fresh database at this build's schema level (migrating it seeds the self-hosted workspace; `clearSeededWorkspace` removes those rows on the offline file so the package's workspace takes the free id), the installation section, the workspace and its files into a candidate folder inside the stage, the server assignment moved to this machine. A refusal is reported before the commit, and the move aborts |
| promote | Sends no keys; asks again while the answer is `promoting` | Lists the candidate's files once, then moves each into the state folder, a live original moved aside into the stage first; renames only, each safe to repeat. On a machine the server once left, the journal of that move away follows into the same backup, after the files: until then it still refuses to start the retired server. Then the config, the restart into a server and the serving proof. The work runs on after the answer (`promoting`, with how the server's start goes); a target that crashed on the way runs it again when it is asked again |

**How long the switch takes** (POD-9224). A first start loads the whole workspace, so nothing
puts a time limit on it. The target's supervisor answers how the start goes (`serverStart`: the
last boot step, how long ago, how often the server ended), its daemon passes that on, and the
source asks every few seconds, also after a lost link. The move ends by proof: the server serves,
or it refused to start or ended three times (`commit-uncertain`, with the reason). The source keeps
the last thing it learned in its journal (`newServer`), and the move screen says it in plain words.

**When the switch stays open**, the source stays paused, because the new server may be running:

| What the screen says | What a person does |
|---|---|
| Still starting | Nothing. The move finishes by itself. After five minutes without a boot step the screen says so; restarting Podium on the new computer is then safe, and the move goes on |
| The new computer cannot be reached | Bring it back online. The move goes on by itself |
| The new server did not start | Read `podium logs server` on the new computer, fix the cause, then press **Check the new server** or restart Podium on the new computer. Either starts it again |

An old server that restarts meanwhile serves nobody, its web address answers "not found", and it
asks the new computer again as soon as that connects. `podium move-recover` on the old computer
says how it stands.

**An update of the paused server** (POD-9233), by the installer or `podium update`, brings its
database to the new build's schema at the next start, with the usual backup. The change capture
comes off for the migrations and goes back on, so the paused server still refuses writes, and it
serves again from that database if the move is undone. The package is not touched: the new
server's proof is compared with the schema level in the package's manifest, never with the level
the old server has reached since.

There is no way back from here in the product: the new server may have run. A move an earlier
version left hanging goes on the same way once the new computer runs this version.

The move's wire is version 2 (`SERVER_TRANSFER_FORMAT_VERSION`, daemon capability
`server-move.v2`): the manifest names the package by its manifest's digest and length, its parts'
count and length, the workspace and the free space the target needs; a chunk names its part
(`manifest` or an index). The proof's feed identity is the candidate's own.

**Client apps after the move.** Every client app keeps its sign-in: the people, their sign-ins
and the identity signing secret travel, and a browser connected at the fence gets its relocation
claim as before. Every client app reloads from the start: an imported workspace has a new feed
identity (ADR 13), so a client app's old log position is not continued. That is expected.

**What stays on the source**: the tables decided `stays` above, the source's own key file, and
its logs, journals and backups.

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
| A self-hosted source moved to a hosted id: a pairing code mints, the agent credential opens, the session tool token and upload keys work, none opens under the source id; every sealed column re-sealed and checked; a value under neither id refused | "a move to another workspace id re-seals every sealed value" |
| A client app's old log position loads from the start | "gives the import a feed of its own" |
| Ten kills at random parts resume to equal digests; ten aborts leave no row or file | "a killed import" |
| Refusals; nothing written | "a refused import writes nothing" |
| A 2,000,000-row table in fixed batches, heap flat; a reference-size SQLite → Postgres import timed | "at scale" (`PODIUM_PACKAGE_SCALE=1`, Postgres leg; the reference size also `PODIUM_PACKAGE_REFERENCE=1`, about 5 GB of disk); the times are in `docs/measurements/pod-6959-workspace-upgrade.md` |
| Coverage of tables, identity tables, auto-numbered ids and job kinds | `tables.test.ts` |
| Server move to a machine: every sign-in, the update signing key, the Connect identity and the install secrets kept; a rerun changes nothing; a wrong install key refused; a package with an installation section refused by the hosted import | `modules/server-transfer/target-import.test.ts` |
| Server move to a machine, in process with the real daemon handlers: the vault keys move and no copy of them is left; a crash of the source at every step, then recovery | `tests/e2e/server-transfer-vault-key.e2e.test.ts` |
| The target daemon: the stream, the import, both vault keys, promotion and a crash at each of its points | `apps/daemon/src/server-transfer.test.ts` |
| Real processes in containers, including a package over 512 MiB (G2) and a source restart under the fence (G8) | `tests/acceptance/server-transfer` (`PODIUM_DOCKER_TRANSFER=1`) |
