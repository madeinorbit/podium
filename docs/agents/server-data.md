# Server data

How server code (`apps/server`, `packages/sync`) reads, writes and caches data. Every server change follows this guide. It is the server side of [frontend-data.md](frontend-data.md). The agreed design behind it is `docs/internal/superpowers/specs/2026-10-15-server-data-access-design.md` (POD-6140); the evidence is `docs/internal/pod-6140-research.md`.

POD-6140 removed the server's in-memory copies of tables (the world index, both sync copies, the observation checkpoint map and the issue map; the session map now holds running sessions only). The result is in `docs/measurements/pod-6140-result.md`. New code reads the database and adds no copy.

Machine content is reached through the named machine's daemon; a machine id comes from the caller or its record, never from the server host as a default. `scripts/check-server-host-access.ts` enforces this rule in `bun run test` and CI (`bun run lint:server-host-access`): production server code cannot import local filesystem/process APIs, read OS home/temp/hostname values, use Bun disk/process APIs, or read `hostMachine`/`hostMachineId` outside its reasoned allowlists of installation owners and test infrastructure. An exception must name a file or directory, explain why it needs host access, and remain used; `--probe` demonstrates all five required refusals before the real scan.

## Source of truth

The database is the only source of truth for stored facts. The server never holds a full copy of a table in memory.

Memory may hold only:

| What | Example |
|---|---|
| **Live runtime state** that is not a stored fact. It grows with activity, not with history. | connected daemons, running sessions and their terminals, presence |
| **Declared caches**, under the rules in "Caching" below | Process runtime diagnostics (POD-8707): one aggregate sample per process in `runtime-health.ts`, shared by concurrent operator reads and expired after five seconds, with failed fills discarded. It holds no rows or workspace keys and is never read for admission, writes or anonymous probes; aggregate diagnostics deliberately allow five seconds of staleness rather than invalidating on tenant writes. |
| **Declared caches** | `AccessStopHolds` (POD-7880): the sessions of a workspace with an open access stop, whose input every process holds; filled through `idx_sessions_stopping`, kept in line by local refresh of `session`, declared in `modules/sessions/access-stop-holds.ts`. `DriveVerdicts` (POD-8862): the allows of the live drive check per (session, user, role) of a resident session, so a client app in control types without a statement; dropped by local refresh of `session`, `machine` and `machineAccess` and with a session that leaves the process, declared in `modules/sessions/drive-verdicts.ts` and under "Caching". The general cache layer is built only when a measurement shows the first real need (POD-6150) |
| **Declared write hints**, under rule 7 of "Caching" below: what a recorder last appended, kept only to avoid repeating its own sample, never read as a fact | Phase and concurrency recorder dedupe (POD-8665), declared under "Caching"; the session upsert's `WrittenColumns` went with POD-8153 |
| **One-operation memos**: the read scope, which removes repeated lookups inside one operation and is gone when the operation ends | `withReadScope` and `readScopeSlot` in `apps/server/src/store/executor/read-scope.ts`; the registry memo in `store/repos.ts`, one read of `repos` and `repo_prefixes` per transaction unit (POD-8329; confined to the savepoint frame after a write) and per operation or explicit read scope outside a transaction (POD-8378), invalidated by this process's writes and again at their commit; nothing is held between operations; the settings blob in `store/settings.ts`, read once per operation by every reader of a deployment setting (the fleet update channel, the Connect switch, the sign-in waiver, telemetry consent), never held between operations (POD-8387); the machines an operation found to have no `cloud_machines` row (`store/cloud-machines.ts`), only that absence, which is permanent for a machine that exists: a row that exists is always read live (POD-9527) |

**One way to read a fact.** A memory copy cannot see a save that is still in progress, so during a save the code must skip the copy and ask the database; When every read asks the database, the database already shows the save's own unfinished changes, so there is no special case and nothing to keep in step: grants, machines, pending counts and folder owners have read only the database since POD-6155, and issues since POD-6158.

**Boot** loads live runtime state only. It never loads whole tables.

Synced records are built from the model tables. Every synced record kind is declared once in `@podium/model` (`records/declarations.ts`: fields and parts, links, collections); the server's record builders register against those declarations, and a collection rule compiles to SQL with `@podium/sync/collections`. The collection fetch (`POST /sync/collections` and the first download, POD-7085) reads each rule through `CollectionsRepository` (`store/collections.ts`): one prepared statement per shape of a declared rule, every value bound, every shape planned by the query-plan audit. A data migration that rewrites
them must bump every affected kind's `sync_kind.generation` in the same migration, in every
workspace that has a feed: "Kind generations" under [Workspaces](#workspaces) has the statement.
Boot does not repair the sync log. Historical upgrades that require service logic
use the normal write funnel and a durable completion receipt.

**Two migration chains** [POD-6981, design `docs/design/POD-6958-postgres-store-design.md`
§2.7]. SQLite migrates at boot from `apps/server/src/migrations/drizzle/`; Postgres has its
own chain in `apps/server/src/migrations/pg/drizzle/`, starting from one baseline generated
from the Postgres schema twin and never edited by hand. On hosted Postgres migrating is a
deploy step, `podium server migrate --database <url>`; a server only checks the ledger and the
schema floor at boot ("The schema window" under [Workspaces](#workspaces)). The migrator waits
at most `--lock-timeout` (5 s) for a lock live traffic holds and exits 75 when it gives up,
having applied nothing; the deploy runs it again. The baseline is named after the newest SQLite migration it covers, so **every new
SQLite migration changes the Postgres chain too**:

1. Edit `apps/server/src/migrations/schema.ts` and its twin `migrations/pg/schema.ts`
   (`bun run schema:pg -- --check <table>` shows what the generator would write).
2. `bun run migration:new <name>` writes the SQLite migration and then the Postgres side:
   until the baseline is frozen it regenerates the baseline in place; after the freeze it
   writes a Postgres migration under the same folder name.
3. A migration written by hand with `drizzle-kit generate` (`--custom` for a data
   migration) does not touch the Postgres chain: run `bun run migration:pg-baseline`
   yourself before the freeze, or write the Postgres twin under the same folder name
   after it. `chain-parity.test.ts`, in the lean gate, fails until the chains agree, and
   its message names the command.

Until the first hosted database exists the baseline is regenerated in place. Once a hosted
database has applied it, set `PG_BASELINE_FROZEN` in `apps/server/src/migrations/pg/chain.ts`
in the same commit; from then on regenerating it is not allowed, and every change is a
migration in both chains under the same folder name. The generation bump rule above applies
to both chains.

## Workspaces

One server database holds one or more workspaces, and no statement reads or writes a workspace it was not built for [POD-6959]. A self-hosted install has one workspace, `local` (`SELF_HOSTED_WORKSPACE_ID` in `apps/server/src/self-hosted-workspace.ts`, the only place outside the migrations that spells it). Hosted Podium keeps many workspaces in one Postgres database, named by the `ws_` ids podium-cloud mints. A workspace id is the `WorkspaceId` brand (`packages/model/src/ids/brands.ts`). It is minted with `asWorkspaceId` in three places only: the self-hosted composition, hosted routing and test support. It never comes from a request. The isolation comes from the rules below. There is no row-level security.

**Every table has one class.** `apps/server/src/store/workspace-manifest.ts` lists every table with its class and the reason: `workspace` (every row belongs to one workspace), `identity` (the identity package's tables, unchanged), `install` (one per database: what the installation is, its upgrade marks, own secrets and background job queue), `transient` (change capture inside one transaction, engine bookkeeping) or `derived` (search indexes scoped through their source table). A new table gets its line there in the same change, or `store/workspace-manifest.test.ts` fails. `meta` and `server_secrets` hold install keys only; the install secrets of `server_secrets` are sealed under `install_vault_key`'s data key, not a workspace's `vault_key`. A workspace's own keys (settings, model catalogs, its secrets) live in `workspace_meta` and `workspace_secrets` (`store/settings.ts` and `store/server-secrets.ts` are the pattern).

**Every workspace table leads its keys with `workspace_id`.** The column is `text NOT NULL` with no default. The primary key, every unique constraint and every index start with it, and an `ON CONFLICT` target names it first. Foreign keys are composite, `(workspace_id, issue_id)` → `issues (workspace_id, id)`, declared with `workspaceRef` (`apps/server/src/migrations/branded-ref.ts`), which refuses a key that does not lead with the workspace. So no row can reference a parent in another workspace, on either engine. A workspace is its own key space: two workspaces may hold the same issue id, repository id or machine id, and natural keys are unique per workspace (issue numbers `(workspace_id, repo_id, seq)`, label names, repository prefixes, profile names). The seven AUTOINCREMENT ids stay global numbers with `UNIQUE (workspace_id, id)` beside them. A number that counts per workspace, such as an issue number, is allocated inside the workspace's write transaction, never from a database sequence. `migrations/workspace-keys.test.ts` checks the keys and indexes on both engines' schemas. The rearch audit forbids `tenant_id` anywhere and counts workspace tables without `workspace_id` (expected zero).

**A repository is built for one workspace.** `StoreDatabase` (`apps/server/src/store.ts`) owns the one database: the executor, migrations, lifecycle, the global repositories, `provisionWorkspace(id)` and `workspace(id)`. `database.workspace(id)` returns that workspace's `SessionStore`, every repository of it built from the workspace's `WorkspaceQueries` (`store/executor/sync-drizzle.ts`). The handle carries the workspace, and its bound views fill the `workspaceId` placeholder of every statement, so call sites pass no workspace. A caller value named `workspaceId` is refused (`CallerWorkspaceValueError`). Every workspace shares one prepared statement per definition. Every transaction records a `StoreContext` (`store/executor/executor.ts`): a workspace's, or `GLOBAL_CONTEXT`. A workspace transaction joins only work of its own workspace (`CrossWorkspaceStatementError`), and a global transaction refuses a workspace statement (`WorkspaceStatementInGlobalTransactionError`). `provisionWorkspace` creates the workspace's `sync_feed` row before its first write: on Postgres that row is the workspace's write lock (How queries execute, item 4), and a write in a workspace without one fails.

**Three kinds of definition** (`packages/sync/src/adapters/sqlite/prepared.ts`, typed for the server in `store/executor/sync-drizzle.ts`):

| Kind | What it may touch | Runs on | Who may use it |
|---|---|---|---|
| `prepared`, `preparedFamily` | workspace tables, each constrained to the workspace; install tables too | a `WorkspaceDb` | every repository of a workspace |
| `preparedGlobal` | install tables only: its `t` is typed `GlobalTables`, so `t.issues` does not compile | any store handle | the files `GLOBAL_REPOSITORY_FILES` in `store/workspace-manifest.ts` lists, each with its reason (the provisioning insert in `store/database.ts`, the install keys of `meta` read by the settings, issues and machine-record repositories, the update recovery checkpoint) |
| `preparedAcross` | a `SELECT` over many workspaces | the fleet handle (`fleetDb`) only | a fleet job that finds the workspaces with work, then does the work through each `database.workspace(id)`. It is made with an entry of the allowlist, and nothing writes across workspaces |

A global context may write only `meta`, `server_secrets`, `install_vault_key` (the install vault's wrapped data key, POD-8454), `jobs` (the background job rows, keyed by workspace; see [Background jobs](#background-jobs)), `counted_limits` (account and pairing budgets, POD-7831), `member_window_presence` (operational window leases, keyed by workspace and member), `workspace_usage` (storage readings and accepted upload reservations, POD-8505), the workspace lifecycle's install tables, and the provisioning insert of a workspace's `sync_feed` row.

**The cross-workspace allowlist** (`store/cross-workspace-allowlist.ts`) lists every statement that may touch more than one workspace, or a workspace's rows from outside it, with its file, name, reason, the index that serves it and the owning issue. Among them: the provisioning insert (`provisionWorkspaceFeed`, `INSERT INTO sync_feed … ON CONFLICT (workspace_id) DO NOTHING`, global because the row it inserts is the row the workspace's lock takes), the background jobs' due scan (`JOB_DUE_SCAN`, one bounded read of `jobs` over every workspace through `idx_jobs_due (lane, due_at)`), and a restricted runner's scan of its workspaces (`JOB_DUE_SCAN_OF_SET`, through `idx_jobs_due_workspace (lane, workspace_id, due_at)`). A raw `SELECT` outside the definition registry is listed as `raw-read` with its exact SQL. Migrations are raw SQL outside the registry and stay off it. A fleet read that needs a range across workspaces declares its own index, `(due_at, workspace_id)` style, in its entry.

**What checks it.** Each check catches what the others cannot:

- the type rule (`store/workspace-scope.type-test.ts`): a global definition sees only install tables, a workspace definition needs a `WorkspaceDb`, and a caller cannot pass `workspaceId`;
- the source guard (`store/workspace-scope-guard.test.ts`): no table imported from a schema module outside the bindings, the migrations and tests; `preparedGlobal` only in the listed files; `preparedAcross` only with an allowlist entry; `asWorkspaceId(` only where a workspace is minted; no `'local'` workspace literal outside `self-hosted-workspace.ts` and the migrations;
- the scope audit (`store/workspace-scope-audit.test.ts`): it builds every registered definition and every censused raw statement and reads its SQL. Every workspace table a statement touches, in joins, subqueries and CTEs too, must be constrained by a top-level `AND` term `workspace_id = :workspaceId`, or joined to a table that is. A term under `OR` does not count. An insert must take `workspace_id` from the placeholder. A global definition touches no workspace table, and a cross-workspace one is a `SELECT` with an allowlist entry. A definition file carries the marker comment `// workspace-scoped (POD-6959)`, and a file without it fails;
- the two-workspace tests: two workspaces over one database (`openWorkspaceStores`, `test-support/workspace-stores.ts`) seeded with the same ids and natural keys and different content (`test-support/workspace-seeds/`). The group files (`store/*.workspace.test.ts`, `store/conversations/conversations.workspace.test.ts`) check every repository method: a read sees only its own workspace, and a write in one leaves the other's rows exactly as they were. `store/workspace-isolation.test.ts` is driven by the repositories a `SessionStore` builds and by the manifest. It fails by name on a repository it does not exercise and on a workspace table no seed fills in both workspaces. For the feeds, `describeTenantFeed` in `packages/sync/src/adapters/sqlite/sync-repository.suites.ts` proves a write in one workspace never reaches the other's feed. Like every store test they run on both engines (rule 9) unless `apps/server/test-store-engines.json` lists them; several are still `pending` there for Postgres.

**How to scope a repository**, and a new definition in one:

1. Import `inWorkspace`, `sameWorkspace` and `WORKSPACE` from `./executor/sync-drizzle`. Scope the shared predicate helpers first, so one edit covers every definition built on them.
2. `inWorkspace(t.x, …conditions)` is `x.workspace_id = :workspaceId AND …`, one flat `AND`. It takes an undefined condition, and `inWorkspace(t.x)` replaces a bare `.from()`. A join or a correlated subquery uses `sameWorkspace(a, b)`. An uncorrelated `IN` / `NOT IN` subquery gets its own `inWorkspace`. In a raw `sql` fragment write `alias.workspace_id = ${WORKSPACE}` in each scope.
3. Inserts: `workspaceId: WORKSPACE` in `.values()`, in every row of a many-row insert, and never in an upsert's `set` (the audit refuses that). When values and set share one object, spread it: `{ workspaceId: WORKSPACE, ...shared }`.
4. The constructor takes `WorkspaceQueries` and reads `queries.db`. A repository over install tables only takes `GlobalQueries`, uses `preparedGlobal`, and its file goes on `GLOBAL_REPOSITORY_FILES`. A package repository that cannot import the server's types declares a structural port with `db: WorkspaceHandle<…>`, as `SyncQueries` does.
5. A test or helper that builds a repository by hand builds it from `workspaceQueries(base, id)` and opens its transactions through that same runner: a workspace statement inside a global transaction throws.
6. Every full-row read (`select()`, `getTableColumns`, a bare `.returning()`) now carries `workspace_id`. Map it out before a row reaches a wire payload or a record value. Payloads do not change.
7. Add the marker comment, run `store/workspace-scope-audit.test.ts` and read its lines, then cover the file in its group's two-workspace test. Aim one workspace's deletes and updates at ids both workspaces hold: that is the case an unscoped `WHERE` gets wrong. A new repository or workspace table also needs an exercise in `store/workspace-isolation.test.ts` and rows in its group's seed, or that test fails by name.

A Postgres form (`dialectPrepared`) names its workspace the same way, with `t.<table>.workspaceId` from the binding.

**Change capture.** How each engine captures is in rule 9 and How queries execute, item 5. What the workspace adds: every source on a workspace table in `sync/record-sources.ts` declares `workspace_id` as its first key, so the captured row names its workspace on both engines. The drain refuses a captured row of another workspace with `ForeignCaptureError` (`sync/record-source.ts`) instead of appending a change to the wrong feed. The store's `SyncRepository` is built for the same workspace, so the change rows land in that workspace's feed in the same transaction.

**Caches are per workspace.** A cache, write hint, snapshot or memo filled from a workspace table lives on an object built for one workspace (a repository or a service of one `SessionStore`), or has the workspace in its key. Repositories are built per workspace, so their state is per workspace by construction: the per-operation loaders, the settings blob of `SettingsRepository` among them. A module-level map or slot filled from workspace rows keys by `(workspaceId, key)`. Member ids, session ids and machine ids are unique only within a workspace, so a key made of one of them alone can collide across workspaces. `store/workspace-caches.test.ts` holds each cache to this with the same key in two workspaces; a new cache gets a case there. The perf principal digests (`modules/perf/principal.ts`) hash `(workspace, principal)` for this reason. The table-write announcer (`store/table-writes.ts`) belongs to each workspace store too, so only that workspace's listeners drop and re-read after an announcement.

**Kind generations.** `sync_kind` is keyed `(workspace_id, kind)`. A data migration or boot repair that rewrites the model rows of some kinds bumps each kind in every workspace that has a feed, in the same migration. It starts at 1 where a workspace had none. `kindGenerationBump(kinds)` in `apps/server/src/sync/kind-tokens.ts` writes the statement, the same text on both engines:

```sql
INSERT INTO sync_kind (workspace_id, kind, generation)
SELECT feed.workspace_id, bumped.kind, 1
FROM sync_feed AS feed, (SELECT 'session' AS kind UNION ALL SELECT 'issueProjection') AS bumped
WHERE true
ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1
```

(`WHERE true` settles SQLite's parse of an upsert over a `SELECT`.) A bump that names one workspace, or no workspace, is wrong: on a hosted database it would leave the other workspaces' clients on stale records.

**The schema window** [POD-8484, `apps/server/src/migrations/schema-window.ts`]. During a rolling
deploy two consecutive builds, N and N+1, serve one database side by side for minutes, in every
role, and a rollback starts N on the database N+1 migrated. So **N and N+1 must both run on the
database after N+1's migrations.** Client apps and daemons are not part of this rule: an older
one gets the update notice.

- **Expand-only by default.** A migration adds tables, columns with defaults and indexes; N
  ignores what it does not know (`bun run audit:expand-only` checks it).
- **The schema floor.** Every build carries `SCHEMA_LEVEL`. The install table `schema_floor` holds
  one row, the database's floor (no row is 0). A booting server refuses a database whose floor
  is above its level, and one that lacks a migration it defines; it serves a database with
  migrations it does not define and logs them. On Postgres the ledger records each migration's
  class (`expand`, `contract`, `backfill-job`) next to its name.
- **A contract step** (a drop, a rename, a rebuild, a rewrite N still reads or writes) ships a
  release after the code that stopped needing what it removes. That earlier release raises
  `SCHEMA_LEVEL`; the contract migration carries the line `-- podium:contract` and raises the
  floor to the level its build carries, with the statement `schemaFloorRaise(level)` writes (the
  same text on both engines). The build before it still starts; the one before that refuses.
- **A data migration** (INSERT, UPDATE or DELETE on a table it did not create) rewrites rows
  that N keeps writing in the old shape while N+1 runs. It is one of two things:
  - **(a) a contract step**: `-- podium:contract` and the floor raise, so it ships a release
    after the code that writes the new shape and nothing writes the old shape any more; or
  - **(b) a backfill job**: the migration carries `-- podium:backfill-job` and only schedules a
    job (an `INSERT INTO jobs`); the job rewrites the rows after the deploy, through the store,
    and bumps the kind generations itself. Write the job so a row N writes in the old shape
    during the deploy is still found (run it again, or make the read accept both shapes).

  A job row needs no mark (an older runner skips kinds it does not know). A reviewed exception
  that writes no row old code writes (a new key) goes in the chain's `dmlExemptions` in
  `scripts/audit-expand-only-migrations.ts`, with its reason. The gate fails anything else.
- **The wire between processes** follows the same rule: a shape read from the other build
  accepts fields it does not know and drops them; a kind it does not know is refused with a
  typed answer the caller treats as not available here. Job kinds, machine command kinds and
  bodies, the machine query pipe, wake-up signals and change-log record kinds are the surfaces;
  each has a two-builds test, listed in `docs/agents/testing.md` under "Two builds on one
  database".

**A process serves many workspaces.** No start option, plugin hook or role names one workspace
(POD-8095): a hosted process starts with none loaded, and loads each on its first request,
socket or job. Two rules follow:

- Reach workspace state only through the composition of your request, socket or job, never
  from a variable of the process. A web route calls `workspaceOf(request)`; a client socket
  frame reads the socket's hold; a job handler gets its workspace's store and API services
  from the runner for that run.
- A web handler gets the data composition (`DataComposition`: the store, the identity, the
  files, the api services) and never the registry: nothing a request runs reaches the live part
  ([Two compositions](#two-compositions)).

Before and after (design POD-8084, section 2.3):

| Handler | Before | After |
|---|---|---|
| HTTP route | closes over the `store`, `registry` and `identity` of `startServer` | `workspaceOf(c.req.raw)`: its `store`, `identity`, `files` |
| tRPC procedure | `ctx.registry`, `ctx.repos`, `ctx.users` | `ctx.workspace`, the data composition the edge bound; machines through `ctx.machineQueries` |
| Client socket frame | the closure's `registry.clientGateway` | the socket's hold: `socket.data.hold.workspace.registry` |
| Background job | the one registry's `ctx.modules` | `ctx.store` and `ctx.services` for the job's workspace in the worker |
| Plugin | `register({ modules, bus })` of the one workspace | `workspaceOf(request)` in its routes; `onWorkspace` and `onMachineWorkspace` per workspace |

`bun run lint:workspace-scope` refuses the names of the one-workspace process in the server's
sources (`REMOVED_NAMES` in `scripts/check-workspace-scope.ts`).

**Process-level state is listed.** A top-level binding or `static` field in the server and in `packages/runtime`, `logger`, `model`, `sync` and `harness` that holds anything a process fills (a `new Map()`, an empty or written literal, a `let`, a call outside the pure-factory allowlist) has an entry in `apps/server/src/process-state.ts`: its key, its verdict and, when it holds workspace data, the name of its two-workspace case in `store/workspace-scope.test.ts`. `bun run lint:workspace-scope` finds a new one and refuses it until it is listed. It does not prove how an entry is keyed: the named case does.

**Repairs of old installs run at the start of the install, never in a load.** A workspace load writes nothing a migration could have written, and reads no `data_migration:` receipt. The repairs that remain (`repairOldInstall` in `apps/server/src/installation.ts`) run once per start of a self-hosted install, behind their receipts. A hosted workspace was never such an install. So the data move tool (cloud-requirements R10, POD-8152) must take its source from an install that has started once on the current version: an older source can still hold data these repairs have not reached.

## Rules

Each rule has the reason for it and an example from this repository.

1. **Prepared once.** Every query is defined and prepared once, then reused. It is never rebuilt per call or per transaction.
   - Why: building a query in JavaScript costs far more than running it.
   - Example: preparing sessions-by-id once cut each call from 256.6 µs to 28.8 µs, so about 89% of the call was query building (POD-3854). Every repository query is now a module-level definition that takes its tables from the binding and names its workspace (see [Workspaces](#workspaces)), such as `const sessionById = prepared((db, t) => db.select().from(t.sessions).where(inWorkspace(t.sessions, eq(t.sessions.id, param(t.sessions.id, 'id')))).prepare())` in `apps/server/src/store/sessions.ts` (there through the `sessionsWhere` helper), called as `sessionById(this.db).all({ id })`: the workspace handle `this.db` fills `workspaceId`, so the caller passes only the id (POD-6147, POD-7015).
   - How: the helpers are in `packages/sync/src/adapters/sqlite/prepared.ts`. A comparison value is `param(column, 'name')`, so the column's encoder still applies; a `.values()`/`.set()` entry is `sql.placeholder('name')`. A query whose text varies by call (optional filters, a patch with varying keys, an `IN` list) is a `preparedFamily` keyed by a finite shape, never by a value; an `IN` list is keyed by `inListSize(n)` (0, 1, then powers of two) and padded with `inListValues`, so the number of SQL texts does not grow with list length.
   - Transactions: the store hands every repository ONE drizzle instance over the executor's ambient client, which routes each statement to the current transaction when it runs. A query prepared once is therefore valid inside and outside transactions; never build a per-transaction instance.
2. **No query inside a loop.** Data for a set of rows is loaded with one query per table (`… WHERE id IN (…)`), then joined in the operation.
   - Why: a query per row makes the statement count grow with the data.
   - Two standard tools: drizzle's relational queries (`with`) when an operation loads rows with their children, and a per-operation `dataloader` (the DataLoader pattern, on the read scope) when many call sites each ask for one row by id.
   - Example: `buildProjectionPass` (`apps/server/src/modules/sessions/view.ts:204`, POD-3855) loads issues, grants and queue counts for all sessions in one pass into a `ProjectionPass`. `view.projection-pass.test.ts` pins the same statement count at 5, 50 and 200 sessions.
   - **When the operation knows its set up front**, add a repository method that takes the ids (`getSessions`, `listForResources`, `automations.ownersOf`) and call it once before the loop. This is the first choice: it is plain, and the count is visible in the code.
   - **When many call sites each ask for one row by id** (a `mayRead(id)` callback, a resolver walking links), use a per-operation loader: `operationLoader` in `apps/server/src/store/executor/operation-loader.ts`, built on the standard `dataloader` package. Define it once as a field of the repository that owns the rows, expose a `loadX(id)` method, and call `invalidate()` from every write of those rows. Loads asked for in the same tick become one `IN (…)` query (split per 500 keys) per execution context (the root, a span's transaction unit, a post-commit drain: a batch runs in its first caller's context, so it never mixes them, POD-6197), and a row already loaded is reused for the rest of the operation. The operation opens the scope with `withReadScope` (`read-scope.ts`); outside an explicit scope each load is one live read, so nothing is shared by accident. Examples: `SessionsRepository.loadSession` (capability → principal, `apps/server/src/capability-principal.ts`) and `GrantsRepository.loadForResource` (every issue query handler runs in one read scope, `modules/issues/registry.ts`, so the per-row `mayRead` checks of a listing are one grants query). A loop that awaits each `mayRead` in turn batches nothing; ask for the set together (`Promise.all`) first, as `tree` does. A loader is a one-operation memo, never a cache.
   - **When one operation asks the same question in several phases** (an access check before its write span, a projection inside it, a reprojection or publication after it), the loader can memoise for the whole OPERATION: declare it with `perOperation: true` (`operation-loader.ts`). An operation is one daemon frame or one tRPC call; `withOperation` (`apps/server/src/store/executor/operation-scope.ts`) is opened at the daemon-frame dispatch (`live/gateway/daemon-mux.ts`) and on the base tRPC procedure (`trpc.ts`). It is a lifetime of its own, not a read scope, because read-scope slots assume nothing in their scope writes. Its memos end when the operation's function settles: work it left running (a timer, an unawaited effect) sees no operation and reads afresh, and nothing is shared with the next operation. Such a loader must be EXACT across writes, so its rows are written only through the repository, which calls `invalidate()` after every write and again after every commit of a write (subscribe it to the repository's `CommittedRows`). Every memo hit is checked against that version. Inside a write span that has written those rows, later reads go to a memo on the span's frame, so a savepoint rollback takes them with it. `GrantsRepository.loadForResource`/`loadForResources` are the first user (POD-6189: the session and relay paths read the same session's grants three to five times per operation); `SessionsRepository.loadSession` the second (POD-6210: the access check before a write to a parked session and the restore of that session for the write read its row once). `UsersRepository.earliestAdmin` and `SettingsRepository.getSettingsFor` follow (POD-6218): every session projection without an explicit reader acts as the earliest admin, and the runtime-event paths read that member's settings, so one runtime event asked for the admin about four times and its settings twice; now one statement for the admin's row and one read of each settings table per operation. `UsersRepository.get` (an account by id, every authorization's principal) is a per-operation loader too, and `earliestAdmin` hands it the admin's row. A memo shares a repeated key, never a different one: when a later phase will ask another key, an earlier phase asks for it too, in the same read. The grants loader reads every resource kind in one statement, and `loadForResourcesOfKinds` asks for several kinds at once; a session's access check and its published projection also read the session's own grants, which the publication's visibility pass asks for (POD-6217). Tests: `store/operation-loaders.test.ts` (read-your-writes across the span boundary, rollback, no reuse across operations).
   - **When the operation loads rows together with their children**, use drizzle's relational queries (Relational Query Builder v2 in drizzle-orm 1.0.0-rc.4): declare the relations once with `defineRelations(schema, (r) => ({ … }))`, pass them as `relations` when the drizzle instance is built, and read with `db.query.<table>.findMany({ with: { <children>: true } })`, which loads the parent and its children in one statement. The store does not declare relations yet; the first operation that needs this adds the declarations next to the schema and the `relations` option to the store's drizzle instance, and confirms the generated SQL with the query-plan audit (rule 3) and rule 9 (on SQLite it aggregates the children with JSON functions).
3. **Indexed lookups.** Every column used to look rows up has an index. The planner's statistics are kept current (`PRAGMA optimize` at boot and on a timer).
   - Why: without an index, a lookup reads the whole table; without statistics, the planner guesses.
   - Example: `messages.from_issue` had no index and `listLedger` asked `from_issue = ? OR (to_kind, to_id) = (...)`, so it scanned the whole `messages` table and sorted it in a temporary table. POD-6148 added `idx_messages_from_issue` and wrote the read as a `UNION` of one SELECT per arm, each reading its own index newest first, merged without a sort. `ANALYZE` had never run on the live database (research §3); the store now runs it at boot and `PRAGMA optimize` hourly (`refreshPlannerStatistics` in `apps/server/src/migrations/store-lifecycle.ts`). A table analysed while it held a few rows kept those statistics as it grew, and the planner scanned it as if it were still tiny (POD-6223: the runtime-event drain read all of `podium_events`); each refresh now drops the statistics of every table analysed below `PLANNER_STATISTICS_ROW_FLOOR` rows, so the planner treats it as large and takes its indexes.
   - Mostly-NULL columns: a column that is NULL in most rows (a soft-delete `deleted_at`, `issues.parent_id`) is indexed only over its other rows (`WHERE col IS NOT NULL`). ANALYZE counts each NULL as its own value, so a full index reads as a few rows per key, and `col IS NULL` seeks it and walks every live row (POD-7034: 36 statements on the operator's database). An IN list multiplies the per-key estimate by its length, so at a few hundred keys on such a column the planner prefers a scan; name the index with `INDEXED BY`. The audit plans every query again under a stored copy of the operator's `sqlite_stat1` (`test-support/operator-planner-statistics.ts`, refreshed at each release), each IN-list family at every padded size up to the largest its callers pass, and fails on an `IS NULL` walk, or on a scan or sort that its statement does not have in the modelled picture and no list explains.
   - Derived values: when a lookup needs a value derived from several tables, store it as one column on the row and index it. On SQLite, keep it with triggers created by the same migration, which also backfills it. On Postgres, fold maintenance into the input write through `captureWrite`, from the same declaration; never add an application read/repair after each input. Every writer of an input, including dynamic SQL and later migrations, then keeps it in the same transaction, and no operation's statement count changes. The first is `sessions.asks_user` (POD-7104): whether a session waits for the user, from the state it stopped in and its offer, computed by the view `session_asks_user` and sought by the "asking" collection through `idx_sessions_asking`, a partial index on the column itself, so the literal `asks_user = 1` is an equality seek and needs no `INDEXED BY`. `migrations/session-asks-user.ts` declares its inputs and expression and renders the complete SQLite view and triggers; `store/session-asks-user.test.ts` compares those with the installed schema and holds the column to the JavaScript rule on both engines. On Postgres, `sync/asking-pg.ts` folds the value into session VALUES/SET and updates sessions in a sibling CTE for offer/checkpoint writes, overlaying RETURNING on the statement snapshot (including removed and moved keys). This adds no statement or round trip. The write census refuses a trigger input without maintenance, and the capture corpus compares every session flag after each write, including deletes and cascades. `collection-sql.ts` reads the indexed column on both engines, frozen to the migration's clauses.
   - How: `apps/server/src/store/query-plan-audit.test.ts` runs `EXPLAIN QUERY PLAN` on every repository query and fails on a table scan or a temporary B-tree sort that is not explained. It also plans every query under statistics from one-row tables (dropped by the refresh) and from tables at the floor and at a million rows, which must plan no query worse than the defaults: a read ordered by `id` needs an index whose order after its equality columns is `id`, because real statistics prefer the index with more equality columns and then sort (POD-6224: the runtime replay went through `(kind, subject, ts)`, whose `ts` is the agent's clock, and sorted the session's whole history; `(kind, subject, id)` serves it). An OR across different columns defeats an index; write one SELECT per arm. A literal in a partial index's condition must stay a literal in the query (a bound parameter cannot prove the condition), and the query must name the index with `INDEXED BY`: SQLite costs a walk of a partial index as a walk of the whole table, so it prefers any seek on another index (POD-6173, `openChat` in `store/messages.ts`). A key prefix is a range, `key >= prefix AND key < prefixUpperBound(prefix)` (`store/prefix-range.ts`), never `LIKE ?`, which reads every row. A new allowlist entry needs a reason that is bounded by something other than the amount of work. SQL handed straight to a database handle (`db.prepare(sql)`, the sync worker's `iterate(db, sql)`) is no repository query, so the same test censuses it in the server's and the sync package's source (`rawSqlSites` in `test-support/prepared-census.ts`, POD-6227): each raw statement is either planned like a repository query (`RAW_SQL_PLANNED`, with why it is raw) or exempt with a reason (`RAW_SQL_EXEMPT`: the drivers, migrations, the phone replica's own database). New SQL belongs in a repository; a raw statement fails the census until it is listed.
4. **Work in SQL.** Filtering, sorting, joining and counting happen in SQL, never by loading rows into JavaScript and working on them there.
   - Why: rows loaded into JavaScript cost memory and main-thread time for every row, needed or not.
   - Example: "which issue owns this folder" used to build and sort a row for every issue, several times per machine every five seconds, to pick one owner of a directory (POD-5941). Since POD-6155 one indexed query (`IssuesRepository.worktreeOwnerCandidates`) returns only the issues whose worktree could contain the folder, and `modules/issues/folder-owner.ts` ranks those few.
5. **Read only what is needed.** Select the columns that are used. Lists come in pages with a limit and a cursor. Never load a whole table.
   - Why: the cost of a read must follow what the caller needs, not how much data exists.
   - Example: `listLedger` caps its answer with `boundedLimit(q.limit, 200, 500)` (`store/messages.ts`). The RPC listings (`issues.list`, `tree`, `graph`) still load a full repository listing and filter it in memory, with no limit or cursor (research §5); new listings must not copy them.
6. **SQL lives in repositories.** Services ask by intent ("active issues visible to user U, next page") and never compose queries themselves.
   - Why: when all SQL is in one place, it can be prepared, indexed, counted and later moved to another engine without touching services.
   - Example: `MessagesStore.listLedger({ issueId, sessionId, limit })` (`store/messages.ts`) is an intent: "the delivery ledger for this issue or session". The caller does not know which columns or indexes answer it.
7. **Short transactions.** One operation is one short transaction with as few round trips as possible. Nothing inside it waits on the outside world.
   - Why: writes run one at a time, so a long transaction holds up every other write; on a remote database each round trip costs a network trip.
   - Example: `Authority.commit` (`packages/sync/src/authority/authority.ts:227`) authorizes, writes and appends the change in one transaction, and broadcasts only after the commit. On Turso a round trip was about 95 ms, and 371 statements sent one by one took 37 s against 0.22–0.88 s sent together (POD-3251).
   - Message commands to a running session admit the message, durable turn, delivery command and receipt in the same write (POD-8335). Only the explicit database-only admission port may run there; context providers that may contact a machine prepare after commit, and parked-session wake/spawn keeps that boundary too. The server never waits on its view of the agent's phase.
8. **Statement counts are pinned.** Tests fix how many statements each operation runs, so the count cannot grow with the amount of data.
   - Why: a query added inside a loop is invisible in review and on small test data; a pinned count fails at once.
   - Example: `apps/server/src/store/prepared-loop-scaling.test.ts` counts query construction and execution at drizzle's prepare step, so a rebuilt query or a per-row query fails the test. `view.projection-pass.test.ts` (rule 2) pins a count across sizes.
   - How: `expectConstantStatements(pin, expected)` in `apps/server/src/test-support/statement-count.ts` runs one operation at a small and a large data size (default 5 and 200 rows), counts every statement at the driver seam (`probeStatements`), and asserts both counts equal `expected`. On failure it lists each query with its count at both sizes and marks the ones that grew. Pin the operation as production composes it, with a `check` that proves it did real work. Prove the pin armed with `expectArmed(pin, expected, plant)`: `plant` spies on something on the operation's path and adds one read per fixture row, and the pin must then fail with growth, so the fixture's size reaches the operation and the operation runs inside the counted window. An operation that opens its own connection (the sync worker) is counted through the pin's `count` hook (`sync-feed.statement-count.test.ts`). A loop you find but cannot fix inside the operation gets a sub-issue of POD-6140 and an `it.skip` naming it. The pinned operations: `store/statement-count.test.ts` (the harness, shown failing on a planted loop), `capability-principal.test.ts`, `modules/sessions/view.projection-pass.test.ts`, `modules/issues/registry.statement-count.test.ts`, `feed-visibility.statement-count.test.ts`, `store/message-delivery-statement-count.test.ts`, `modules/messages/delivery-flush.statement-count.test.ts`, `modules/messages/transcript-echo.statement-count.test.ts`, `daemon-frames.statement-count.test.ts`, `relay.host-sample.statement-count.test.ts`, `modules/sessions/records.statement-count.test.ts`, `grant-reads.statement-count.test.ts` (a rename, an issue update and a daemon frame on a session with an issue read their grants once, POD-6217) `steward.subscriptions.statement-count.test.ts` (a steward poll over 5 and 200 subscriptions that cannot match it: same statements, same subscription rows read, POD-6208), and, since POD-6227: `session-create.statement-count.test.ts` (in process and tRPC `sessions.create`), `default-principal.statement-count.test.ts` (a runtime event reads the earliest admin and its settings once, POD-6218), `mail-send.statement-count.test.ts` (tRPC `messages.send`, the agent relay's `messages.send` and `issues.mailSend`), `sync-feed.statement-count.test.ts` (a client `hello`, and bootstrap and delta on the sync worker and in process), `daemon-frames.metadata.statement-count.test.ts` (`agentFrameBatch`, `title`, `hostMetrics`, the `machineInventory` report), `daemon-frames.results.statement-count.test.ts` (every `*Result` frame, and the conversation discovery of `scanResult` and `conversationsChanged`) since POD-6763, `sync/record-builders.statement-count.test.ts` (a record builder's `build(ids)` for issue projections and dependency edges: one read per table at 5 and 200 issues), and, since POD-7085, `sync/first-download.history.test.ts` (the browser's first download without its issue stubs, on the startup corpus at history x1 and x10: the same statements and the same records, every statement of the policy set and of what it comes with planned on an index; `docs/measurements/collection-fetch-history.md`), and, since POD-7431, `modules/issues/service/deck.scope.test.ts` (a flight deck beside 5 and 200 unrelated missions: the same statements and the same fetched rows, the checkpoints of its selected sessions only; the statement count alone cannot see a whole-table read in one statement, so the pin also compares rows), and, since POD-7575, `sync/session-record-bytes.test.ts`: a byte budget, not a statement count. `countResultBytes` (`test-support/statement-count.ts`) weighs the rows each statement hands back at the driver seam, so it sees a read that stays one statement but carries a whole JSON document per row. `session` records built over 1 KB and 64 KB checkpoints read the same bytes, because a record reads only its checkpoint's turn state, provider time and thread id (`recordFactsOf`), not the whole checkpoint (about 11 KB live).
9. **One query, two engines.** The store runs on SQLite (self-hosted, desktop) and on Postgres (hosted), from the same repositories ([ADR 14](../adr/0014-postgres-store.md)). A definition is written once for both wherever the builder can say it; only where the engines differ does it carry two forms.
   - Why: hosted Podium runs on Postgres and is the primary target; self-hosted stays on SQLite. A query that only one engine can run either breaks hosted or forks the repository.
   - How: a definition is `prepared((db, t) => …)` and takes its tables from `t`, never from `migrations/schema.ts`, so the same text builds on each engine's own drizzle dialect and tables (`bindingFor` in `store/executor/binding.ts`). Prefer the portable form: an `IN (…)` list (`inListOf` + `inListValues`) over `json_each` on a bound list, `onConflictDoUpdate` naming every column over `INSERT OR REPLACE`, `.returning({ id })` over `last_insert_rowid`, an explicit key over `rowid`, a JSON document changed in TypeScript and written whole over `json_set`. Where the engines really differ (a JSON field read, `COLLATE NOCASE`, `julianday`, `json_group_array`, an `INDEXED BY` hint, search), write both forms with `dialectPrepared` (`store/executor/dialect-prepared.ts`), which type-checks that both arms take the same inputs and return the same rows. `store/dialect-census.test.ts` (lean gate) builds every definition on Postgres and flags computed text without `COLLATE "C"` in a compared or ordered position.
   - Values: repositories see the same values on both engines. Postgres stores native types (`timestamptz(3)`, `json`, `boolean`, `bigint`, text `COLLATE "C"`), and the driver converts them back to ISO strings, JSON text and numbers. So a timestamp is written in `toISOString()` form (the Postgres leg's strict mode refuses anything else), JSON compared as text is written `CAST(… AS TEXT)`, and external text has no U+0000.
   - Writes on a source table of a synced record go through `captureWrite` (`sync/capture-pg.ts`): on SQLite it is the builder as it is (the triggers capture), on Postgres the same write with its capture rows in one statement. The write census in `sync/capture-pg.test.ts` refuses any other Postgres write on a source table.
   - Tests: a store test runs on both engines (`bun run test:lane -- server-store-pg` is the Postgres leg) unless `apps/server/test-store-engines.json` lists it as SQLite-only with the reason. A statement pin counts the same on both engines (`expectConstantStatements` takes the engine); a different count is written `{ sqlite, pg }` with its reason. Plans: `store/query-plan-audit.test.ts` on SQLite, `store/query-plan-audit.pg.test.ts` on Postgres.
   - Example: `worktreesOfSessions` in `apps/server/src/store/user-layout.ts` used to match ids with `in (select value from json_each(…))` over a JSON string; a plain `IN (…)` list says the same in SQL both engines run.

## One at a time across server processes

A workspace's requests are served by any number of server processes, so a decision that work for one key runs once cannot rest on anything in one process's memory: a map of what is running, a flag, a "last done" time (POD-8100, the first of the group POD-7832). It rests on the workspace write lock. Every write transaction of a workspace takes it at its start: on Postgres `begin('write')` locks the workspace's `sync_feed` row, on SQLite `BEGIN IMMEDIATE` holds the file's one writer. Two write transactions of one workspace never overlap, on either engine, in any number of processes, and a read inside one sees every commit made before it began. So the read a decision rests on runs inside the transaction, then the write:

```ts
await store.transact(async () => {
  const row = await repo.get(id)          // read under the workspace lock
  if (!canDo(row)) return refuse(row)     // decide: join or refuse with a message
  await repo.write(next(row))             // write
})
```

- **Nothing slow inside.** No machine, provider, file store or network call: the transaction holds the whole workspace's write lock. Work outside the database runs after the commit, as a machine command or a job.
- **The loser joins or refuses, never loops.** It reads the row once more and either answers with what is already there (the wish is met) or refuses with a message that names the state. A lost race is an outcome, not a thrown error.
- **An install table needs the one-statement form.** `jobs`, `meta`, `server_secrets` and `member_window_presence` are outside the workspace lock: decide in the write itself, `UPDATE … WHERE revision = ?` or `INSERT … ON CONFLICT DO NOTHING RETURNING`, and read how many rows it changed.

No lock table, advisory lock, `FOR UPDATE` of your own or timer for this.

The composer hot path uses a guarded statement (POD-8113): read the draft row and
the database clock together outside a transaction, apply the model's arbitration,
then update with the revision just read, or insert with `ON CONFLICT DO
NOTHING`. A write that changes no row reads once more and refuses with the stored
document; it never reapplies the stale decision. Ordinary typing is one root
write. A draft appearing, clearing, or moving its coarse `listed_at` uses the
existing record-feed commit to drain the session record's change capture. No
session object or draft document is held in memory. Arrival order belongs to each
client connection's frame queue; competing connections arbitrate through the row.
A clear keeps the empty row and its revision with `listed_at` NULL, omitted from
lists and replay. Recovery updates that empty row at its expected revision, or
inserts if the composer never had a row. This prevents a stale edit from matching
a reused revision after a clear and a new draft.

The mutation receipt is the first guard built this way. `MutationLedger.apply` (`packages/sync/src/mutation-ledger.ts`) reads `applied_mutations` as the first statement of the unit, then runs the body and records the receipt in it, so a client app's retry that reaches another process replays the first answer. A body that cannot run inside a write transaction (it waits for a machine or changes a session in memory) uses `applyUnfenced`, which is once per process only, until its owner task gives it a row of its own. Tests: `effect-once.ts` (twice in one process; a transaction that fails before its commit, then a new instance) and `expectEffectOnceAcrossProcesses` (`effect-once-processes.ts`; for a client request the roles `{ 0: 'api', 1: 'api', 2: 'machine,worker' }`, the trigger sent to the two `api` processes), with a scenario in `effect-once-scenarios.ts`.

Credential identity binding follows the same rule (POD-8111). `bindHomeLogin` and the default-home branch of `recordFoundLogins` read the owner's existing credential inside `store.transact`, then bind or insert it with its placements and audit event. Both run after an inventory report commits, in the machine process. Concurrent reports, including a link hand-over between service instances, find the first credential and attach to it or create nothing. No process-local identity queue or new uniqueness index is needed.

### Follow-up work that must not be lost

Some writes cause more work: a close parks the closer's sessions and frees the worktree. If the
process that made the write runs the follow-up after the commit, from memory, a restart right
after the commit loses it, and two processes can run it at once (POD-8114).

- **First choice: write the follow-up in the reason's transaction.** When the follow-up is rows
  and machine commands only, write them in the same transaction as the reason. The issue close is
  the example: `IssueCrud.update`'s `afterWrite` calls `IssueSessionRows.stopClosedIssue` on the
  close's own writer. That call parks each running session of the closer (its row and its
  `session.park` command) and asks "free if unused" for the worktree. The close and its parks
  commit together or not at all. A second close reads the issue already closed and parks
  nothing. A machine process delivers the stored commands; no process keeps a tail of its own.
- **Otherwise, a job keyed by what must not run twice at once.** Use a job when the follow-up
  needs a call outside the database (a machine query, a provider, the file store), or more work
  than one transaction should hold. Declare the kind (`defineJobKind`, a refs file, a line in
  `server-kinds.ts`). Schedule it inside the transaction that creates the reason
  (`scheduleJob(database, KIND, { workspaceId, key })`). The job row then exists exactly when the
  reason committed.
- **The handler reads the row again first.** When the reason is gone, it does nothing. Every
  write it makes is safe to repeat.
- **What the job guarantees:** one holder per key; a reason that arrives during a run makes the
  job run once more; a dead holder's row is due again after `holdMs`. **Not guaranteed:** that
  the handler runs only once.
- **Bound each run.** A kind that is not `held` must end inside its hold: say what bounds a run
  (`maxItems`, and `'more'` only while work remains).
- **Keep the payload replaceable.** A later schedule replaces the payload, so put nothing in it
  that a later reason may not overwrite. Read it from the row the reason changed (the close's
  `closedByUserId`, not a "closed by" argument).

Tests: the scenario `issues.close-park` (`test-support/issue-close-scenarios.ts`) runs the real
`issues.close` request in two `api` processes at once. `modules/issues/close-parks-once.test.ts`
covers a repeat, a rolled-back close, a new instance, a second closer, 30 sessions, and two
workspaces.

### An effect outside the database, one at a time

A call to a provider, a machine or the file store cannot run inside the write transaction, so the
lock cannot guard it. A job's hold can (POD-8106; the ChatGPT token renewal,
`modules/credentials/chatgpt-plan/renew-job.ts`, is the first):

- **The effect lives in a job keyed by the thing it must not run twice for.** The handler reads
  the row; done already, it finishes; else it makes the call, saves the result with a revision
  check, and finishes.
- **A caller that needs the result now** schedules the job due now and waits, bounded, for the
  row to change. It never makes the call itself. It waits as `awaitEffect` does
  (`modules/effects/await.ts`): it subscribes to the workspace's local refresh first, then
  reads, reads again on each refresh naming its row, and has one timer, the bound, after which
  it reads once more. A result that is no client record must publish a named off-feed wake-up
  after its commit, as effects (`effect`) and credentials (`credential`) do; no polling loop.
- **Declare the kind `held: true` with a short `holdMs` (15 s) when a request waits for it.** The
  runner renews the hold while the run lives; a dead holder is replaced within the hold, which is
  shorter than the caller's wait.
- **The cost, say it in your feature's brief:** a request that needs the result needs a living
  background worker. When the wait ends and the row is still unclaimed (no holder, the same
  attempt as right after the schedule), log an error and say in the refusal that the background
  worker did not take the job.
- **Check `ctx.signal` before you send an outside call; never pass it to a call that was sent.**
  The signal also fires on every orderly stop, and an aborted call is not un-sent: await the
  answer and save it with the revision check, even if the run's finish is then refused.
- **Guarantee:** one call in flight per key. **Not guaranteed:** exactly one call ever. Say for
  your case what a repeat after a crash costs (for the renewal: one more call with a refresh
  token OpenAI may already have replaced).

Chat uploads (`modules/files/upload-move-job.ts`, POD-8109) use the pending upload row's
nullable `move` (`claiming` / `releasing`) and one held `files.upload-move` job per upload.
The worker copies outside the transaction, checks the row through a hold-guarded checkpoint,
then deletes the source. Its final checkpoint saves the panel entry and clears `move`
together. Requests begin every file in one write and wait once, outside any enclosing write,
for at most 20 seconds. They subscribe to the existing workspace job wake-up; move commits
publish that signal too, because a release's final row write creates no client record.
Synced sends select this prerequisite only for held uploads. The entry first checks the
receipt in its normal locked write; a replay skips the prerequisite. A fresh file send leaves
that empty unit, commits the claim's row/job write, waits outside every write, then re-enters
the receipt/message transaction. Inside that transaction the claim seam accepts only the
completed row/panel state and never waits. A timeout queues no message and records no receipt,
so the same send id can retry. No residency ownership changes here.
There is no polling loop. A healthy send adds the worker wake-up and completion signal
latency; a send or launch with files needs a background worker. Delivery reads return
`moving` to the existing retry path. A claiming file is kept during draft compensation;
if the draft was purged, the worker returns the bytes to pending. The worker header names
the accepted hung-delete window after a database partition.

## Background jobs

Background work is a row in the install table `jobs` (POD-7291; POD-6954 design 4.7), keyed by
workspace, kind and job key. `store/jobs.ts` holds the statements, `modules/jobs/` the kinds
registry, scheduling and the runner.

- **Scheduling** (`scheduleJob`) is an upsert inside the caller's transaction: the earlier due
  time wins, the payload is replaced, and the workers are woken after the commit (wake-up signal
  `job`). A schedule made while the row is held goes to `pending_due_at`, so the run in progress
  cannot lose it.
- **The claim** is one guarded `UPDATE` on the database's clock: due, not held, the lane
  matching. No advisory lock and no workspace write lock; scheduling, claims and renewals write
  no change-log row. While held, `due_at` is the end of the hold, so a dead holder's row comes
  due again by itself.
- **The finish** is guarded by holder and attempt. A handler that writes finishes through
  `ctx.commit(write, outcome)`, so its last write and the finish commit together or not at all.
  A run is short (one batch, `maxItems`); work left over returns `'more'`.
- **The due scan** reads one bounded page per poll (with jitter), alongside one bounded
  per-kind lag aggregate (POD-8485). The lag read includes kinds and workspaces at capacity;
  neither read names an idle workspace.
- **Where they run.** Lane `worker` runs in a worker-only process, or, in a self-hosted server
  with no role list, in one supervised background worker child (`background-worker.ts`), for every
  workspace of the database. A run that acts as a request of its workspace would asks for that
  workspace's api services (`ctx.services`, POD-8471): the data composition's in a server
  process, built by `worker-services.ts` in the child; database writes, machine commands and
  machine queries only. The worker also runs lane `identity` when it has separate identity
  database connections. Processes serving API or machine traffic never run jobs in production.
- **Mail delivery and scheduled automations** run on lane `worker` even when every machine is
  asleep (POD-8471, POD-8473). The worker checks for an overlapping run against the previous
  session's saved status. A fresh start saves the occurrence, issue, session, first turn,
  `session.run` command and next deadline in one checkpoint. A machine receives its waiting
  commands when it connects.
- **Connect scans and steward notices** run on lane `worker` (POD-8477). Saving a machine
  link schedules that machine's scan in the same transaction. An offline scan ends without
  a retry. The next connection schedules it again. A successful scan saves its listing with
  its run key. The steward reads running sessions from the database and sends notices through
  the workspace's message service, even with no machine process running.
- **Auto-archive and landing** run on lane `worker` (POD-8475). The worker checks the
  owner's read and the current issue or stopped session before archiving. A landed
  issue closes with the closer's park commands and the job finish in one transaction.
  A disconnected machine receives its commands when it connects.
- **Canceled server operations** keep live cancellation in the self-hosted machine child
  (POD-8479). Their `operations.cleanup` retry runs on lane `worker`, reading terminal rows
  and installation files only. A supervisor or server-move release without durable proof
  becomes `cleanup.status: needs-attention`; the worker never replays a live cancel hook.
  Scheduling the kind on a hosted deployment throws.
- **Asking a machine.** The worker never hands a job to another process, but may reach a
  machine through the link holder: a run's `ctx.machineQueries.ask` passes the question to the
  process that holds the machine's link (`machine_links`, POD-8030) and only the answer comes back.
- **Writing records.** A job's store comes with its workspace's ledger composition
  (`ledger-composition.ts`, POD-7755): the records, feed visibility, the Ledger and its write
  contexts, the hooks on the store's write funnels and the command-ended settlers, the one wiring
  the relay is built on too. A run holds its workspace's store for its time and no longer
  (POD-8296): a server process's runner takes a `job` hold on the data host, the background
  worker child's on its own host of job stores (`recordWritingStores`). So a job, and every
  handler it runs (a Stop's record ending with its command), writes records in the background
  worker child or a worker-only process exactly as in a serving process, and a process keeps no
  store of a workspace whose jobs are done; devices get them from the serving edge's log tail. Without it a write to a synced table is refused
  (`UndrainedChangeCapture`).
  A `JobRunner` has no store of its own to fall back on: `workspaceStore` is required, and tests
  take `testRunner` or `runJobNow` (`test-support/jobs.ts`), whose store has its change log
  attached and its ledger composed. A plain `openTestStore()` captures nothing until its log is
  attached, so a job tested on one passed while production refused it (POD-9189).

A new kind defines itself with `defineJobKind` in its module and is loaded by
`modules/jobs/server-kinds.ts`. Its tests use `test-support/jobs.ts`: run it once, run it twice,
crash between an outside effect and the finish, and verify the bounded work.

Attention pushes (`notify.attention-push`, POD-7342) are scheduled by the session repository
inside the state write, because their transition rule needs the prior state. The worker reads
the current session and member routes, then checks `member_window_presence` by the database
clock. Devices check their own window lease through the existing presence socket every 20
seconds while visible; the database renews its 90-second expiry only in its last 30 seconds,
so each visible window writes at most once a minute. The edge remembers the last successful
renewal on that socket and skips the statement until a minute has passed; it never uses that
timestamp to answer whether the member is visible. One operational row per workspace/member keeps
each window's expiry, so hiding one window cannot erase another edge's window. Updates prune
expired windows, write no change-log row, and take no workspace write lock.

A Concertmaster's opened ask (`reaction.concertmaster.ask-attention`, POD-8408) watches
inserts of `concertmasterEntry`, so any process may write the ask. The worker re-reads the
entry, its session and the feature, claims one notification fact per ask in the job's finish,
then pushes like an attention push, gated on window visibility. Clients draw the open ask from
its synced row.

Inbox notice pushes (`reaction.notices.push`, POD-7939) watch inserts of `inboxNotice` only.
The job commits with the new notice; duplicates, reads and resolutions schedule no new send.
The worker re-reads the open notice, recipient preferences and current channel routes. Like
attention pushes, it finishes immediately after at most two sends and permits only two claimed
attempts, so a crash after a send can duplicate it once. Inbox pushes do not depend on window
visibility. Projector-lag housekeeping and its notice writes run on the worker without machine
links.

## One at a time across server processes

### Rate limits

A limit that protects an account counts in the database; a flood limit on an unauthenticated
route stays per process (the hosted front, Caddy, generated from `FRONT_CONTRACT`, enforces
request body sizes per path at the edge, not a rate).

Account sign-in lockouts and pairing budgets use the install-class `counted_limits` table
(POD-7831), outside the workspace write lock. One atomic upsert counts an attempt and sets any
lock, and one indexed read checks it. Pairing keys include their workspace. The primary key is
`(scope, key)` and `window_start` moves in the upsert so the existing windows still start on the
first attempt. Identifier failures have no expiry before success or lock; finite windows and
locks have a `due` deadline. Deadline triggers on both engines schedule `limits.expire` in that
same statement, one job per scope. The upsert orders its scopes so counter rows and job rows
are always locked in the same order. The background worker removes at most 100 expired rows
of that scope per run and reschedules
at the next deadline. No timer owns a budget or its cleanup. Memory-capacity eviction is no
longer needed and cannot lift a lock.

better-auth uses its own `rate_limit` table on both engines, including SQLite. This retains the
library's atomic consume and request-window semantics without translating its adapter to the
account lockout table.

`registerLocateProofRoute` (`locate-proof-route.ts`) keeps its unauthenticated flood window per
process: a database write for every probe would turn a flood into database load. Its configured
budget therefore applies to each process; the hosted front (Caddy) has no rate limit to bound a
flood at the edge.

A guard that lives in one process's memory does not hold when a workspace is served by several
processes (api, machine, Sync, background worker). Decide inside the write transaction for
database rows; for files, the file store is the guard.

- **Files.** The database cannot guard a file. Use `put(key, bytes, { ifAbsent: true })` or
  `{ ifMatch: etag }` and handle `BlobConditionFailed` (the condition was refused: read again,
  then join or refuse) and `BlobBusy` (another process kept the key busy past the store's wait:
  nothing was written, try the step again). Never "check, then write" in your own code, and never
  hold a database transaction open across storage I/O. Both adapters keep the conditions between
  processes: object storage through the provider's conditional requests, the local state
  directory through `link` and a per-key lock file (`packages/blob-store/src/local.ts`, header).
  The local store's limit: one host, one local file system mount; a network mount (NFS, SMB)
  needs object storage ([configuration.md](../configuration.md#podium_file_storage_)).

### Which tool for which need

| Need | Use | Established by | Code to copy |
| --- | --- | --- | --- |
| Follow-up work that must run once per key, now or later | A job keyed by what must not run twice, scheduled in the reason's transaction | POD-7291, POD-8114 | `modules/jobs/schedule.ts` (`scheduleJob`) |
| An action on a machine, once and in order | A machine command: its id, and its partition for order | POD-8062, POD-8064 | `modules/sessions/park-command.ts` (`sessionPartition`) |
| A decision that rests on rows | Read and write inside the write transaction | POD-8100, POD-8111 | `packages/sync/src/mutation-ledger.ts` (`MutationLedger.apply`) |
| One thing made once | A unique row: `INSERT … ON CONFLICT DO NOTHING`, then read it | POD-8113 | `modules/credentials/vault.ts` (`insertVaultKeyIfAbsent`) |
| One call outside the database in flight per key | A held job (`held: true`, a short `holdMs`) | POD-8106 | `modules/credentials/chatgpt-plan/renew-job.ts` |
| Files | The file store's conditions (`ifAbsent`, `ifMatch`) | POD-8128 | `packages/blob-store/src/local.ts` |

**The rule.** Nothing in one process's memory makes work for a key wait or drops a second
caller: no "running" set or map, busy flag, in-flight counter, promise tail or saved
in-flight promise, and no `KeyedMutex`. `bun run lint:process-guards`
(`scripts/check-process-guards.ts`, part of `bun run test`) finds such a field by its shape,
whatever its name, in the server and in every package it runs. Each one that stays is listed in
`apps/server/src/process-guards.ts` with one of eight reasons (the order of one link, this
process's own work, coalescing, a cache fill, waiting for a machine, this process's own links,
a projection of stored rows, or owned by a named task) and a `why`. For coalescing and link
order the `why` names the stored value or fenced write that makes a second process harmless.
An entry the check no longer finds fails as stale: whoever moves or renames the code updates it.

## Reactions

Server code that must run because a record was saved is a **reaction** (POD-7842; POD-7833
design). There are three kinds of follow-up to a saved change, and only three:

| Kind | When to use it | How it survives |
|---|---|---|
| **Reaction** | Something must happen once because a record changed, and nothing else in the database says it is owed. | A job row saved in the same transaction as the change. |
| **Local refresh** | A process must bring its own memory or sockets in line with saved data. | No row: the process hears the workspace wake-up and re-reads what changed (POD-7843). |
| **In-process event** | A live happening that is not a saved change (a machine connected, a terminal produced output). | It does not: losing it must be harmless. |

If the work can be worked out again from the rows as they are now and must run where live state
is, it is a local refresh. If it is owed once and only the change says so, it is a reaction.

**Declaring one.** A feature declares its reaction once, at module load, with `defineReaction`
(`modules/reactions/define.ts`), and adds its module to `modules/reactions/server-reactions.ts`,
which the ledger composition imports, so every process that writes knows every reaction:

```ts
defineReaction({
  id: 'locks.release-for-ended-session',
  description: 'Release the locks a session held once it has ended.',
  on: { kind: 'session', sources: [{ table: sessions, ops: ['u', 'd'] }] },
  key: 'record', // default; or 'workspace', or a function of the change
  run: async (ctx) => { /* reads ctx.store as it is now; ctx.recordId, ctx.op */ },
})
```

- `on` names a record type (a synced kind), or a list of them. Without `sources` every change of
  a record of the kind matches; with it, only changes of those source tables (`record-sources.ts`)
  by those operations (`i`, `u`, `d`). A source entry may also name `columns`: an update then
  matches only when one of them changed (an insert or a delete always counts). The registry adds
  them to the capture's named columns (`sync/capture-columns.ts`), so the change capture writes
  which of them changed into `sync_capture.changed`, from the comparisons it already makes: no
  extra statement, and a source no reaction names columns on captures exactly as before. A column
  the record does not read is refused at definition, since a change of it is never captured. No
  old values, and no fields inside a JSON column: that column is one column.
- `when` optionally checks whether the current record can owe work, using the value the
  commit already built. It is a pure predicate: no reads or effects. Housekeeping uses it to
  skip open issues, live sessions and unread personal state at creation; the job still reads
  current policy and rechecks eligibility when it runs. The value is not saved in the job.
- A reaction is the job kind `reaction.<id>`, with its retry, parking, lanes and diagnostics.
  Its payload is `{ recordKind, recordId, seq, op, depth }`: the newest change that scheduled it.
- **No caller names a reaction.** The Authority's commit hands every appended row to the
  reactions port after the append, in the commit's transaction (`modules/reactions/schedule.ts`):
  a rollback takes the job rows with it. A commit that touches no watched record type issues no
  extra statement; one that does issues exactly one, `jobs.scheduleMany`, whatever the number of
  rows, and one job wake-up after the commit.
- **Coalescing** is the job table's: one row per (workspace, reaction, key). A burst is one run
  that started after its last change; `delayMs` makes it due that much later.

**The handler** (design D7) is one function, safe to run twice, bounded (`maxItems`), with short
transactions and its last write and its finish in one (`ctx.commit`). It reads the rows as they
are now: it gets no values and no "before". It runs on lane `worker`, in the background worker.

**Reactions that write** (design D11) schedule reactions too, themselves included. A write that
changes nothing schedules nothing (the capture fires on a changed column only). Inside a
reaction's handler the rows it schedules carry its depth plus one; past depth 8 a row is saved
due 10 minutes later, an error names both reactions, and the runner's `loopBraked` counter rises.
Tests settle with `expectReactionsSettle` (`test-support/reactions.ts`), which fails after 20
runs, and list what a write saved with `scheduledReactions`.

**Writes that bypass the write path** (design D12). A write to a source table outside a Ledger
commit is refused at commit (`UndrainedChangeCapture`, or the deferred key on Postgres). So a
repository method that writes one either runs the write through the change-log hook
(`throughChangeLog`, `store/change-log-commit.ts`), safe for any caller, or takes a `WriteScope`,
which only a commit mints. `sync/capture-census.test.ts` fails on a public method with neither,
unless it is listed there with why no caller can be refused. A data
migration captures nothing by design: a migration that writes a table a reaction watches carries
a line `-- reactions: none, because …` or `-- reactions: scheduled below`
(`migrations/reactions-census.test.ts`). Two named exceptions schedule a job themselves:

1. A table no record is built from (`jobs`, `machine_commands`), or a change that writes no log
   row (a member's access): the repository function that is the table's one write funnel
   schedules the job in its transaction. Never a service or a command.
2. A reaction that needs a value from before the change: the repository write that knows it
   saves the job with the value in its payload, in its own transaction.

## Local refresh

Some state lives only in a process: which waiting messages may be deliverable, which sockets a
machine holds. When any process saves a record that state depends on, every process must bring
its own memory in line. `modules/local-refresh` (POD-7843) does that: `localRefreshOf(store)`
is one feed per workspace store per process. It hears the workspace wake-up, reads the names
(record type, id, log number) of the log rows after its in-memory position, one read per
wake-up shared by all listeners, and calls `on(kinds, listener)` with `{ kind, ids }`, or with
`{ kind, all: true }` when its position fell out of the retained log. The writer's own process
is told the same way; there is no separate path for "my own commits". Work that is owed once,
whatever happens to the process, is a reaction (above), not a local refresh.

1. **Re-read.** A listener is told which records changed, never what they hold. It reads them.
2. **Load at start.** The feed starts at the log head. A listener loads its own state when it
   registers; nothing is replayed to it.
3. **Harmless to lose.** A wake-up can be late, repeated or lost (the 3-second poll heals it),
   and a restarted process starts over. A listener's own sweep, or the next change, is its
   retry, and a listener that throws stops no other.

## Saved readings

Declare a reading whose last value must outlive a process as `saved` in
`@podium/model` (`records/declarations.ts`). The session has three such readings.

| Topic | Table | Machine report |
|---|---|---|
| `session.activity` | `session_activity` | `sessionActivity` |
| `session.contextUse` | `session_context_use` | `sessionContextUse` |
| `session.agentState` | `session_agent_state` | `sessionAgentState` |

For `session.agentState`, the saved shape (`SessionAgentStateSaved`) includes private
request and error content. The live shape (`SessionAgentStateLive`) carries the kind of
request and the error fields including `errorDetail`. Only the saved shape has `contentJson`. Use `presentOf` or `presentOfAll` in `modules/live-readings/session-now.ts` to read
the state, activity time and last completed turn together. Read the stored request
through its interaction. A changing detail line (`session.agentDetail`) is a private,
watched topic only. It has no saved table.

1. **Storage.** One typed table per reading, written by hand in `migrations/schema.ts` and
   `migrations/pg/schema.ts`: the saved schema's fields, the record key, `observed_at` (the
   reporting machine's time of the value), `machine_id` and `saved_at` (the database clock).
   The saved schema is flat: each field a string, a number, a boolean or an enum of strings,
   or one of those nullable. The declaration refuses anything else at load. The table is no
   record source: a save writes no change-log entry and no capture, and no collection reads
   it. `store/saved-readings.schema.test.ts` holds the table to its declaration on both
   engines, and fails if server code other than the repository (`store/saved-readings.ts`),
   the schema and the install manifests names it.
2. **Writing.** `SavedReadings.saveReading(topic, id, value, observedAt, machineId)`
   (`modules/live-readings/saved-readings.ts`) runs in the machine report batch's
   transaction. It is one upsert. The row is replaced when another machine reported the value
   or when `observed_at` is later; then `saved_at` takes the database clock. A late value,
   a repeated one, or a batch two processes both apply writes nothing. The daemon stamps
   `observedAt` on every value of a source kind as `max(now, last + 1 ms)` (`nextObservedAt`
   in `apps/daemon/src/db/machine-reports.ts`), so a clock stepping back or a daemon restart
   still moves forward. There is no age rule: a quiet session's value stays true for hours.
3. **Reading.** `readSavedReading` and `readSavedReadings` read any number of records in one
   statement, which also reads the reporting machine's `machine_links` row (POD-8030). The answer is `undefined` when the
   value was never observed or the record is gone or deleted. Otherwise it is
   `{ state, value, observedAt }`. The state is `live` when the session runs (`starting` or
   `live`) on the machine that reported the value and that machine is linked: its row names a
   holder, or, when the row names this process, this process holds the daemon link now (its
   own row is written a moment after the link changes). Otherwise it is `lastKnown`. A session that does not run reads its resting value (`session.activity`:
   busy and active cleared, its times kept). Use the helpers above to read a session across a stop.
4. **Delivery.** `savedReadings.producer(topic)` is the topic producer. The subscribes that
   arrive in one turn are answered with one read, and each value frame carries `state` and
   `observedAt`. After a commit that saved a value, `changed(topic, id)` announces it on the
   workspace wake-up signal `saved-reading` (in-process, the local socket, or the Postgres
   channel `podium_saved_reading`). Every process that holds the key reads it again and sends
   it to its watchers; a process that does not hold it reads nothing. When the signal's
   transport reconnects, every held key is read again, one statement per topic. When a
   machine's link goes down or comes back, here (`machine.conditionChanged`) or in another
   process (the link holder announces each write of its rows on the wake-up signal
   `machine-link`, Postgres channel `podium_machine_link`), `machineLinkChanged` reads the
   held keys of that machine again, one statement per topic, and sends those whose state
   changed. It writes nothing. The only memory is, for each held key, what it last sent. It is forgotten when the last
   subscriber leaves.
5. **The offer hidden by input.** Input after an offer hides it: `reportActivity` sets
   `offers.input_seen_at` when the merged last input is newer than the offer, in the session
   write's change-log commit, so client apps get one change of the session record. Every read
   of the offer treats the row as absent from then on, and a new offer starts with it null.
6. **A new saved reading.** Declare it; add its table to both schemas and a migration; add
   its statements to `store/saved-readings.ts` and its entry to `TABLES` in
   `modules/live-readings/saved-readings.ts`. Its report kind is
   `defineSavedReadingKind(topic)` (`modules/live-readings/kind.ts`). The report mechanism
   refuses an unknown, deleted or other-machine record before `apply`, and the kind drops a
   report for a session that is not `starting` or `live`. A reading with its own merge or
   more duties writes the long form with the same drops (`session.activity`:
   `reportActivity` in `modules/sessions/daemon-lifecycle.ts`). An agent state reported
   late can advance final values after a stop. Its save triggers `session.agentStateSaved`
   inside the transaction and `session.agentStateChanged` after commit. React there instead
   of waiting for a change of the session record.

7. **The activity feed (POD-8049).** One feed per workspace tells every open client app the
   activity time, busy flag, agent state and liveness of each visible running session, without one topic key per
   session (`gateway/activity-feed.ts`; frames `activityFeed*` in `@podium/protocol`). Each
   process that holds a subscriber runs batches through the topics' rate gate
   (`gateway/rate-gate.ts`, trailing, one per second). A batch reads the named sessions, or
   the whole running set, in ONE statement (`readRunningActivity`: `sessions` with
   `session_activity`, `session_agent_state` and `machine_links`), prepares ONE visibility batch, and sends each
   subscriber one frame with its changed entries and explicit removals. Its inputs
   (`gateway/activity-feed-sources.ts`) are the `saved-reading`, `machine-link`, `visibility`
   and `member-access` signals, and local refresh `session`. A lost `saved-reading` signal is
   healed at the transport's reconnect from `saved_at` (the database clock, never a machine's
   `observed_at`), with a 10 s overlap. Nothing polls. Its memory is delivery state, not a
   table copy: per subscriber the ids it was sent and owes, and per process the ids of the last
   120 batches, for a resume. All of it goes with the last subscriber.

8. **Sync cost.** A state or activity report for a running session creates no session
   change-log entry. The stop writes the final values in the same change as the status.
   Other facts such as a new offer or an interaction still have their own effects. Keep
   `store/session-change-log.test.ts` green on both engines. See the
   [state design](../design/POD-9385-agent-state.md#7-sync-cost).

## Caching

1. **The default is no cache.** Add a cache only after a fresh measurement shows the need. The order is: build it correct, measure, then fix.
2. **One interface.** Every cache sits behind one interface: get, get many, set, delete by key. The first implementation is an in-process LRU; a Redis implementation can replace it later without touching callers. The cache layer itself (POD-6150) is built when the final measurement shows the first real need, not before.
3. **Declared.** Each cache is registered with:
   - what it holds;
   - its key;
   - an entry limit;
   - the committed table writes that remove its entries.

   A test proves that a write removes the entry.
4. **Removed key by key, after commit.** A write removes only the entries it changed, and only once its transaction has committed. Never throw the whole cache away on a write. (The raw copy of `change_latest` that POD-6156 removed was dropped whole on every append and read again in full on the next visibility check; the visibility anchors now build the model records a batch names by key. POD-6771 also removes the durable copy; current values never come from the log.)
5. **Never read inside a save.** A save always reads the database.
6. **Never a whole-table copy.** There is no exception for small tables: with several users or tenants, "small" is multiplied, and several processes cannot share one in-memory copy.
7. **A write hint is declared like a cache.** A write hint is memory of what a row holds, used only to decide how a write is shaped. It never answers a read and never replaces a value; on a miss the write does the full work. It is registered here with what it holds, its key, its entry limit, what forgets it, and **the writers it assumes**; a change that adds a second writer of a table must check this list. The session upsert's `WrittenColumns` (POD-6234) assumed one writer process and went when session rows came to be written column by column (POD-8153, "Sessions: who writes which column" below). No store watches another connection's commits: the repos registry (POD-8378) and the settings blob (POD-8387) hold no read between operations, so the next read is the database's on both engines, and the SQLite foreign-commit check (`PRAGMA data_version`, POD-7704) went with the settings snapshot it served.

   The machine process's phase recorders (POD-8665) retain only their own last successful append: `SessionActivityHistory` holds a phase by session id in an LRU capped at 4,096 entries; `AgentConcurrencyHistory` holds one count per recorder. Eviction, recorder replacement and process restart forget the hints. They describe each recorder's own stream, never another writer's rows: another machine recorder and the worker's closing `ended` sample are independent. Every history read still queries `podium_events`. `ObservationDedupe` stages appends in the current transaction unit and promotes them only after commit; dead savepoint registrations reveal the earlier live hint, and a batch rollback forgets all its staged hints. Both recorder tests prove savepoint and batch rollback followed by retry.

8. **The drive verdicts (POD-8862)** are a cache of the machine process, declared in `modules/sessions/drive-verdicts.ts` with the table of the kinds the live drive check reads. Measured need: the POD-8488 load run read the machines and the acting machine grants once per keystroke (51,744 grants and 52,745 machines selects for 51,746 keystrokes, about 45% of the active workspaces' statements), and echo followed Postgres load.
   - What it holds: the ALLOW of `authorizeDrive` for one person on one resident session, with the owner and machine id it was judged on. A denial is never held; a refused frame reads in full every time.
   - Key: (session id, user id, role), one instance per workspace's session lifecycle.
   - Limit: 4,096 entries per workspace, least recently used first out; an evicted entry is a miss, which costs today's full read.
   - Filled: by the full read on a miss; `requestControl` always reads in full and fills. A fill lands only if no drop that could reach its key ran during its read, and only after the local refresh has read its position.
   - Removed after commit, by local refresh: `session` drops the named sessions' entries (owner, machine id, a move, deletion); `machine` the entries on the named machines (custody edge, cloud fence); `machineAccess` the named (member, machine) pairs (revocation, supersession, every machine grant edge, a member's role, disable and removal, the cloud fence); `all: true` everything. Also a session leaving the process (`evictResident`), and a hit whose resident session no longer has the owner or machine judged.
   - The window this gives: a revoked person is refused once this process's local refresh has heard the commit (the wake-up, healed by its poll), the member-access follower's window; there is no time-based expiry.
   - Tests: `drive-verdicts.test.ts` (each kind, `all`, the fill-after-drop race, denials, the limit), `drive-verdicts.refresh.test.ts` (another store commits each change; zero statements for the second and later frames, both engines), `store/workspace-caches.test.ts`.

## Sessions: who writes which column

A session row is written by an api process (a request: rename, archive, move to an issue) and by the machine process that runs the session (what the machine reports), at the same time, on any engine (POD-8153; design POD-8105). Neither process may overwrite what the other wrote, so a session row is **never written whole after its insert**: every later write is `UPDATE sessions SET <the columns it changes> WHERE id = ? AND deleted_at IS NULL [AND its condition] RETURNING …` (`SessionsRepository.updateColumns`), one statement, its outcome a value (`updated`, `absent`, `condition-failed`).

**Each column has one owner**, in `apps/server/src/modules/sessions/session-columns.ts` (`SESSION_COLUMN_OWNER`, held complete by its type and a test):

| owner | written by | columns |
|---|---|---|
| `creation` | the insert only (`insertSession`) | id, owner, agent kind, model, effort, account, login harness, origin, conversation id, durable label, created at, spawned by, workflow run and step, agent profile, delegation, creator attribution |
| `request` | a request, by row (`modules/sessions/session-rows.ts`, `SessionRows`) | name, name source, archived, work state, concertmaster, issue id, the desired state and its revision, force and who asked |
| `machine` | the machine process that runs the session | status, exit, spawn failure, agent state and asks-user, activity times and counters, colour, observed model/effort/mode, launch posture, auth, drivers, requested driver/model/effort, resume, conversation binding, stop, OOM, terminal size, last resumed, observed revision, lifecycle failure, title and its lock |
| `both` | either, each with a condition (`BOTH_COLUMN_CONDITIONS`) | machine id and cwd (moved together, on the machine the writer knows), handoff target, credential, birth ref (issue, letter, draft), the stop request (`stopping_json`), a login switch the next start places (`pending_conversation_move_json`, POD-8118) |
| `tombstone` | the delete and restore statements | deleted at, deleted by issue, deletion source |

**The rule.** A request statement never names a `machine` column, except the one named exception in `REQUEST_STATEMENT_EXCEPTIONS` (restoring an issue's sessions), with its condition; a test reads every `UPDATE` of `sessions` in the store and fails on any other. A machine write that changed a `request` column is not written: it is logged as an error once per session and column, and the object keeps the row's value.

**The final values** (POD-9451). `final_activity_at`, `final_turn_finished_at` and `final_state_json` say how a session's activity stood when it last stopped. While it runs they say nothing about now: the activity feed does. `SessionsRepository.updateColumns` adds them itself, from the saved readings, to every write that takes `status` from `starting` or `live` to `hibernated` or `exited`, so a stop sets the status through it and through nothing else (`store/sessions.final-values.test.ts` scans for any other). A report that arrives after the stop moves them forward (`moveFinalValues`). The rule is `finalValuesAfter` in `@podium/model`. The same write clears the state when a session goes `live`, and sets `starts_with_prompt` with every `starting`.

**What a session does now** (POD-9453). The session's row and record say nothing of a running agent, and a report of it writes no change-log entry. Server code asks `presentOf` (`modules/live-readings/session-now.ts`): the saved readings of a session that runs, the final values of one that stopped, as `agentState`, `activityAt` and `turnFinishedAt`. For many sessions it is `presentOfAll` or `withPresent`, one statement for all of them; session facts (`SessionFacts`) carry the answer already. A reaction to a change of the state subscribes to `session.agentStateSaved` (in the report's transaction) or `session.agentStateChanged` (after the commit), never to the session's record. `sessions.agent_state_json`, `agent_state_live`, `last_active_at` and `working_ms_total` are retired columns of the release before: nothing reads them.

**The machine side** (`SessionRepository.writeColumns`) diffs what it commits against the **committed baseline** (what the row held after this process's last commit or install), never against the draft's origin, and writes only the columns that differ. A `both` group goes in its own statement with a compare-and-set condition; a failed condition installs the row's value into the object and the baseline. A new session is `insertSession`; an existing row given to `insertSession` is an error.

**The birth ref is allocated once, across processes**: the row is claimed by a statement that matches only while it has neither ref (`claimRef`), the letter or draft number is taken only after the claim matched, and the ref is written with the same condition. Two allocations at once give one ref and use one letter or number.

**The machine process follows its resident sessions' rows** (`apps/server/src/live/session-follower.ts`, `SessionFollower`). It listens on the workspace's local refresh (`modules/local-refresh`; the wake-up, healed by its 5 s poll; no timer of its own), skips the changes its own session writes committed and the sessions not resident here, reads the rest in one statement on the sessions' write turns, and installs their `request` and `both` columns into the object and its committed baseline. It registers before the resident sessions are read at boot. A row that moved to another machine or became a tombstone drops the resident copy (`SESSION_COLUMN_REACTIONS`, `live/session-column-reactions.ts`). On a `Session` those fields are read-only: session code shows them and never decides on them. **A nudge never implies the follower has seen the transaction that caused it**: a handler that needs a request-owned value reads the row, or calls `SessionFollower.catchUp` first.

**A new column** gets an owner in `session-columns.ts` (the type fails until it has one). A `request` column gets a method in `SessionRows`; if the machine process acts on it, a reaction in `SESSION_COLUMN_REACTIONS`, and the session record source watches it (a test holds that).

## Two compositions

A workspace has two compositions in a server process (designs POD-8084 and POD-8105):

- **The data composition** (`DataComposition`, `composeData` in `apps/server/src/workspace-composition.ts`): the store, the ledger, the identity, the files, the member credentials and the api services (`ApiServices`). Every process that serves the workspace builds it, whatever its roles. A request reaches only this one: the edge binds the request to it (`Context.workspace`), and `familyState(ctx)` hands a family its store and services.
- **The live composition** (`LiveComposition`, `composeLive` in `apps/server/src/live/live-composition.ts`): the `SessionRegistry`, its resident `Session` objects, terminals, daemon links and client sockets, the effects runner and the session follower. Only a process with the `machine` role builds it, on the data composition it holds.

**No door leads from a request to the live composition** (POD-8190). The request context has no registry and `familyState` no live part, and the boundary check below refuses any file the api roots reach that imports `live/`. So a request in any process, an api process or a combined self-hosted one, does what it does through rows. It writes rows, and the machine process follows them. It creates a machine command when the machine must act. Or it asks a machine query (`ctx.machineQueries`), which is passed to the process that holds the machine's link. In a process with the `machine` role, a query of a machine it holds goes to its own link holder's answer in the process (`MachineQueryRelay.here`), never to its registry.

**One named seam** is left: the self-hosted server's update rollout (`UpdateRollout`, `modules/updates/update-rollout.ts`; POD-8160 option c). Server updates and operations run only in the single self-hosted process. It builds the rollout once at its start (`startLiveInstallation`) and hands it to requests as `Context.updateRollout`. Every process without the `machine` role has none, and those procedures refuse there with `SELF_HOSTED_ONLY_MESSAGE` (`updateRolloutOf`).

**A new request that changes a session** takes these parts, all in one commit:

1. A registration (a `sync.submit` family, or a tRPC route over it) whose handler writes the row through `services.sessionRows.<method>` (`modules/sessions/session-rows.ts`). A new `request` column gets its method there.
2. Only if the machine must act: `createMachineCommand(store, …)` (`modules/machine-commands/commands.ts`) in the same transaction ([command-status.md](command-status.md)).
3. One `SESSION_COLUMN_OWNER` line (`modules/sessions/session-columns.ts`) for each new column ([Sessions: who writes which column](#sessions-who-writes-which-column)).
4. One `API_SURFACE` row (`apps/server/src/api-surface.ts`) with its verdict. Its entry goes in `API_DRIVEN`, and its write cases go in `test-support/api-alone-inputs.ts`, so the api-alone harness drives it on an api process and a combined one (docs/agents/testing.md, "The api-alone harness").
5. If the machine process must react without a command: a reaction in `SESSION_COLUMN_REACTIONS` (`live/session-column-reactions.ts`), which the session follower runs when it installs the column.

## What a request may import

A process with only the `api` role never holds a workspace's session objects: no `SessionRegistry`, no resident `Session`, no terminal, no daemon link (design POD-8105). The code that serves its requests is held to that by `scripts/api-boundary.ts`, which `bun run test` runs as `lint:api-boundary` (and `bun run lint:boundaries` with the rest):

- **The roots.** `apps/server/src/api-services.ts` (the services a request reaches), `workspace-composition.ts` (the data composition), `router.ts` (every tRPC procedure), and every file under `gateway/`. The walk follows every import TRANSITIVELY, type imports included, from the TypeScript AST.
- **`live/` is the live part**: the live composition, the session follower, and since POD-8185 the client and daemon frame routers (`live/gateway/`). A reached file that imports a file under `live/` fails (`api-live-reach`), and so does a computed `import(x)` or `require(x)` in a reached file (`api-computed-import`): the walk cannot follow it.
- **Module state.** A top-level `let`, `new Map(` or `new Set(` in a reached file is shared by every request of the process, whatever its workspace (`api-module-state`). A constant lookup table (declared `ReadonlyMap`/`ReadonlySet`, or built from a non-empty argument, not exported, never changed in its file) is not listed.
- **No `EventBus` in an api service.** No constructor of a member of `ApiServices` takes the bus, as a parameter or as a property of its parameter's declared type (`api-event-bus`). A listener that must hear an api process's change hears it from the change log in the machine process.

**The api services** (`ApiServices`, `apps/server/src/api-services.ts`) are built once per workspace and process by `composeData`, on the data composition's ledger, and are the data composition's `services`. A live composition passes the same set to its registry, which registers the sync families it still serves on `services.syncWrite` and dedupes through `services.mutations`: an api process and the machine process's relay arm reach one entry with one set of services. A registration written against `ApiServices` (since POD-8186: `sessions.rename`, `sessions.title`; since POD-8157 a person's read mark and snooze, by row in `SessionUserState`: `sessions.markRead`, `sessions.markUnread`, `snoozes.set`, `snoozes.clear`, `records.sessionUserState.*`, and the query `snoozes.list`) is served by every process; a tRPC procedure reads them as `familyState(ctx).services`. A member typed by a workspace package (`@podium/…`) passes the EventBus rule: no package imports the server.

**No exception to the import rule or the bus rule** (POD-8190): `api-live-reach`, `api-computed-import` and `api-event-bus` have no allowlist, so nothing can be added to make a new import pass. Read the row, create a machine command or ask a machine query instead. Only `api-module-state` has a list (`scripts/api-boundary-allowlist.ts`, a ratchet: an entry that matches nothing fails too), and each entry says why its state is per process by nature.

**What makes it true at run time** is the live census (`live/live-census.ts`): every named live constructor counts itself, and a file under `live/` arms a timer only through `liveTimeout`/`liveInterval`. `/operator/version` reports it as `process.liveCensus` on hosted (`/version` on self-hosted), beside `registriesConstructed`. The api-alone harness (docs/agents/testing.md, "The api-alone harness") reads it before and after every request it drives, and after a sweep of every read.

## How the server talks to a machine

There is no request a server process sends a machine and waits for in memory: the request broker and its `*Request`/`*Result` frame pairs are gone (POD-8079, the last task of the machine design POD-8058). A server process reaches a machine in one of three ways:

- **A machine command** (`modules/machine-commands`, [command-status.md](command-status.md)) when the machine must change something: a row in `machine_commands`, written in the same transaction as the reason for it, delivered by whichever process holds the machine's link, delivered again after a reconnect or a restart, and ended by the machine's report. Nothing waits on it in memory; the caller reads the row.
- **A machine query** (`modules/machine-queries`, POD-8022) when the server only needs to read something on the machine: asked once by any server process, passed over the pipe between server processes to the link holder, refused at once (`machine-offline`) without a link, never saved and never asked again.
- **A machine report** (`modules/machine-reports`) when the machine says something by itself: saved in order and applied by the machine process.

A few frames on the link carry a `requestId` for another reason: the daemon asks the server (the agent command relay, a command's start material and its files), a client app answers a daemon (the browser-open flow), the server move's own transport (POD-8122), and the update path. `apps/server/src/request-broker-absence.test.ts` lists each with its reason, fails on a new request/result pair or a new map of pending answers in server code, and fails on a stale entry. Do not add an entry to make a new frame pass: make the work a machine command or a machine query.

## The server move and its two targets

`modules/server-transfer` moves the server to one of the workspace's machines or to Podium
Cloud (POD-9041). `ServerTransferInput.target` names which: `{kind: 'machine', machineId}` or
`{kind: 'hosted', origin, grantSha256, moverMemberId}`. Everything that differs between them
sits behind `MoveTarget` (`target.ts`): `machine-target.ts` and `hosted-target.ts`. The driver
in `service.ts` keeps the parts they share: the lock, the journal, the fence, the endpoint
handoff to every machine, recovery. Do not add `if (hosted)` to the driver; add a method to the
interface.

- **Every step is in the journal before it runs.** `SERVER_MOVE_STEPS` (`types.ts`) is the list;
  `hosted-move.test.ts` crashes at each step and recovers, against a fake Podium Cloud that runs
  the real package import. A new step fails that test until it has a crash case.
- **No secret in a journal, operation, log or error.** The import grant is sealed under the
  install vault in `.server-transfer/hosted-credentials.json` by the `machines.moveServer` route
  and named by its SHA-256 everywhere else; recovery opens it from there. The vault key goes to
  Podium Cloud sealed to its handover key (`@podium/runtime/vault-key-handover`), never as a file.
  The hosted move test greps the state directory for both after every case.
- **The hosted routes are POD-9040's** (`/import/v1/begin`, `/parts/:index`, `/status`,
  `/vault-key`, `/finish`, `/abort`); the client is `hosted-client.ts`, the wire types are
  `@podium/protocol`'s `workspace-import.ts`. Before `finish` the move can abort; once
  `status` answers `finished` it can only go forward.

## How queries execute

1. **Async everywhere.** Every data call is awaited through the store interface (POD-3221). The executor (`store/executor/executor.ts`) owns transactions, savepoints and post-commit work on both engines; the driver (`store/executor/driver.ts`) is the seam where an engine plugs in.
2. **The engine is chosen once, from the store's location** (`storeEngineFor`, `store-database.ts`): a file path is SQLite, a `postgres://` URL is Postgres. The server takes the URL from `PODIUM_DATABASE_URL` (environment only). The store-lifecycle port (`migrations/store-lifecycle.ts`) holds each engine's boot and maintenance steps, so nothing below the store asks which engine it is on.
3. **On SQLite** (`store/executor/bun-driver.ts`): one connection on the server's main thread (`readConcurrency: 0`), so rules 5 and 7 keep each query short, and every write runs one at a time. The file may have a SECOND WRITER, another server process on its own connection (`PODIUM_STORE_SECOND_WRITER=1`, POD-7704). Both take the file's lock with `BEGIN IMMEDIATE` at `busy_timeout` 0: a held lock fails at once and the scheduler retries it asynchronously (1 ms, then 2 ms; up to 5 s on the server, 30 s on the second writer), so the server's event loop never sleeps on the lock. The second writer leaves 5 ms after each of its write transactions so a waiting server always gets a turn. It runs none of the file's boot, refuses a file at another migration head, and waits while the server reinstalls the change capture.
4. **On Postgres** (`store/executor/pg-driver.ts`, `pg-types.ts`; POD-6958 design 2.3, 2.4): a pool of connections, reads in parallel, and **one writer per workspace**: a write transaction runs at READ COMMITTED and first locks its workspace's `sync_feed` row, so writes of one workspace run one at a time and different workspaces write in parallel. The same lock statement refuses a suspended workspace (POD-8490) and, for a process that holds the workspace live, a workspace another process took over: the row's `live_epoch` must still be the owner number this process took it at (`WorkspaceOwnershipLost`, POD-8469). The row names the live holder (`live_holder`, `live_address`): a live load takes it with one compare-and-set from the holder its check read, and a clean close clears it (`store/live-holder.ts`). SQLite reads the same columns inside its write lock before the first write. Neither check adds a statement. `BEGIN` and the lock go out with the transaction's first statement, and a write outside any transaction is one pipelined unit (`BEGIN; lock; statement; COMMIT`). Each statement waits for the network, so rule 7 matters more here: about 2.6 ms per round trip on hosted (POD-6992 counts them).
5. **Engine differences that reach query code:**
   - On Postgres a failed statement aborts the whole transaction, and its commit is refused (`PgTransactionAbortedError`). Code that catches an expected failure, such as a unique violation, inside a transaction catches it inside a nested transaction (`createOrJoinTransaction` opens a savepoint when nested) or a batch.
   - On Postgres only `int8` is converted to a number. A `numeric` result comes back as a string: `sum()` over a bigint column and `avg()`, for example. A Postgres arm casts it (`::bigint`, `::float8`) or the fragment declares `.mapWith(Number)`.
   - Change capture: SQLite captures with triggers; Postgres captures in the write statement (`captureWrite`). On both, a transaction that leaves capture rows undrained cannot commit, once the store has attached its capture (`StoreDatabase.attachChangeLog`); before that (the boot, a test store with no change log) nothing a write captured reaches a commit.
   - On Postgres every statement is prepared, and Postgres keeps one generic plan per statement, costed for the tables as they were when it was made. A transaction that grows the tables (an import, a backfill, a seed) gets no new statistics before it commits, so the driver re-plans: each time a write transaction's written rows double from `replanRowsWritten` (128), it pipelines `DISCARD PLANS` with its next statement (POD-7587). A generated CTE whose cost depends on the planner narrowing it early, such as the asks_user value, is `MATERIALIZED`, so a low row estimate cannot make it compute over the whole table. `scripts/server-data-bench/large-transaction.ts` measures one large transaction against batches.
6. **Workspace wake-up** (`store/workspace-wake-up.ts`; POD-7292, POD-6954 design 4.2). A process that serves a workspace's sockets learns that the workspace has new log rows through `StoreDatabase.wakeUps.subscribe(workspaceId, callback)`. The signal carries no data: a woken subscriber reads the rows after its own cursor. The store publishes after the commit of every change-log append, from a post-commit effect, so no caller publishes. On a SQLite file the signal goes over a local socket (`store/workspace-wake-up-local.ts`, POD-7704): a Unix domain socket in a `wake-up` folder beside the file (a named pipe on Windows), served by the store that booted the file and relayed to every second writer connected to it; the payload is the workspace id and the signal, and nothing else. Only an in-memory test store keeps an in-process event. On Postgres it is `LISTEN` on one dedicated connection per process and `NOTIFY` sent after the commit as its own statement, never inside a write transaction (`store/workspace-wake-up-pg.ts` is the only file that names them; a guard test holds that). The ids of one event-loop turn go out in one statement. The listener connects to `PODIUM_DATABASE_DIRECT_URL`, or to the store's URL when that is unset. Set the direct URL whenever `PODIUM_DATABASE_URL` is a transaction pooler, because a pooler cannot carry `LISTEN`. A poll heals lost signals on both engines. Every `PODIUM_WAKE_UP_POLL_MS` (default 3,000) it reads, in one statement, the feed heads of every subscribed workspace and the nudge counters of every machine whose daemon socket the process holds (the `WAKE_UP_POLL` allowlist entry; POD-8303). It also runs once after each listener reconnect.

### Statement tags

With `PODIUM_DATABASE_QUERY_TAGS=1` (hosted; [configuration.md](../configuration.md#podium_database_query_tags--which-workspace-and-route-a-statement-is-for)) the Postgres driver names who caused each statement, so the database console can group load by process role, route and workspace (POD-8545, `store/executor/query-tags.ts`). SQLite never tags.

- **The comment.** Every statement the driver sends for a caller, the workspace lock included, ends with a [SQLCommenter](https://google.github.io/sqlcommenter/spec/) comment placed before any trailing semicolon, where PlanetScale reads it: `SELECT … WHERE id = $1 /*role='api',route='trpc.issues.list'*/`. Keys are sorted; each key and value is URL-encoded and a `'` is escaped with a backslash, so no value can end the comment. A statement that already holds a comment is sent as written. The driver's own control statements (`BEGIN`, `SET LOCAL`, `COMMIT`, savepoints) carry none.
- **`role`**: `api` (an HTTP request, entered at the workspace edge), `machine` (a socket's frames, `gateway/ws-server.ts`), `worker` (a job run, `modules/jobs/runner.ts`), or `sync` (the Sync process). Outside every entry it is the process's role list joined with `+` (`api+machine+worker` on a self-hosted server).
- **`route`**: `trpc.<procedure>` (a tRPC call, `trpc.ts`), `http <entry path>` (another HTTP route, the edge's `WORKSPACE_ENTRY_POINTS` row), `socket <kind>`, `job.<kind>`, or `-` outside every entry. Routes come from code, never from data: no id, name or slug.
- **The workspace is not in the text.** Each transaction names it in `application_name` (`podium:<workspace id>`), set by `SELECT set_config('application_name', $1, true)` in the pipeline of its `BEGIN`: one prepared statement whatever the workspace, no round trip of its own, and it ends with the transaction, so a pooled connection carries nothing to the next client. A single statement outside any transaction autocommits with no `application_name`. The workspace is the transaction's (its frame or root statement), else the log context's.
- **Why not in the text.** postgres.js prepares a named statement for each distinct text on each connection and keeps it for the connection's life, so a workspace id in the text multiplies a connection's prepared statements by the workspaces it serves, and each first use of a text on a connection costs a Parse round trip. The measurement decided it (POD-8545): the many-workspace harness with 50 workspaces on one 16-CPU VM, two runs per variant, each process's figures taken before the machine pool restarts (`MANY_WORKSPACES_STATEMENT_FIGURES=1`, `pg-statement-figures.ts`). Prepared statements are the distinct texts per pooled connection; latency is the wall time of each pipeline that carried a caller's statement, so it includes `BEGIN` and the lock; RSS is the server process's. Postgres's own backend memory was not measured.

  | Variant | Process | Prepared per connection (mean / max) | p50 ms | p95 ms | RSS MB |
  |---|---|---:|---:|---:|---:|
  | off | machine | 142 / 147 | 2.54 | 9.91 | 382 |
  | off | api | 58 / 64 | 1.84 | 11.47 | 351 |
  | off | sync | 12 / 12 | 1.94 | 9.26 | 206 |
  | off | worker | 40 / 42 | 1.39 | 5.87 | 209 |
  | role + route, workspace in `application_name` (chosen) | machine | 181 / 187 | 2.78 | 10.07 | 391 |
  | role + route, workspace in `application_name` (chosen) | api | 76 / 84 | 1.92 | 13.44 | 371 |
  | role + route, workspace in `application_name` (chosen) | sync | 12 / 12 | 1.84 | 8.85 | 205 |
  | role + route, workspace in `application_name` (chosen) | worker | 105 / 115 | 1.60 | 6.96 | 215 |
  | role + route + workspace in the text | machine | 826 / 883 | 3.78 | 11.66 | 402 |
  | role + route + workspace in the text | api | 223 / 348 | 2.61 | 13.30 | 395 |
  | role + route + workspace in the text | sync | 186 / 239 | 2.62 | 9.93 | 207 |
  | role + route + workspace in the text | worker | 423 / 486 | 2.00 | 6.98 | 225 |

  Against role and route alone, the workspace in the text multiplied a machine connection's prepared statements by 4.6 (sync 15.5, worker 4.0, api 2.9) and raised the machine pool's p50 by 36 % and its p95 by 16 %. The rule was: more than 2× the prepared statements or more than 10 % on p95 keeps the workspace out of the text. It is out of the text.
- **What role and route cost.** A route in the text multiplies prepared statements too, by the routes that run a statement shape: 1.3× on machine and api connections, 2.7× on a worker connection (every job kind prepares its shapes anew). In these three-minute runs the api and worker p95 rose 17 % and 19 % over no tags, machine and sync stayed within 2 %: each new text's first run on a connection costs a Parse and Describe round trip, a cost a long-running pool pays once. Measure again with `MANY_WORKSPACES_STATEMENT_FIGURES=1` before routes become finer than one per procedure or job kind.

## What a change must show

| A change that… | must show | automatic check |
|---|---|---|
| adds or changes a repository query | it is prepared once (rule 1) | `apps/server/src/store/prepared-guard.test.ts`: a source census of per-call builders (with an explicit allowlist) and a runtime preparation count (POD-6147) |
| adds or changes a lookup | the query-plan audit passes: the query is served by an index (rule 3) | `apps/server/src/store/query-plan-audit.test.ts`: `EXPLAIN QUERY PLAN` of every `prepared`/`preparedFamily` definition, with explicit lists for accepted sorts, small tables, whole-table reads (POD-6172) and query-shape debt (what is left needs full-text search, POD-5617) (POD-6148) |
| adds or changes an operation that reads or writes | its statement count is pinned by a test and does not grow with data (rule 8) | `expectConstantStatements` in `apps/server/src/test-support/statement-count.ts` (POD-6149) |
| adds a cache | a measurement that shows the need, its declaration, and a test that a write removes the entry | added with the cache layer, POD-6150 |
| removes an in-memory copy | before the copy is deleted, proof that the answers did not change: for the folder → issue lookup, both sync copies, the issue map and the session map, a test that runs old and new over the benchmark corpus and edge-case fixtures and compares (the issue map and the session map also at runtime in development builds); for the smaller copies, the existing tests plus new focused tests. After, the benchmark against the parent commit, the two runs interleaved | benchmark added by POD-6146 |
