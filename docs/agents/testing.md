# Running tests — which lane, when

Validation guidance for agents working in this repo. Run focused tests during
implementation when they answer a concrete question, then select final checks for the finished
candidate. Avoid repeating broad lanes after each edit or accumulating overlapping checks.

## The normal agent path

At the end of an ordinary runtime-affecting task, run:

    bun run test

This is the lean confidence gate. The root `test` script in `package.json` runs cached,
lock-free typecheck and static checks, including the span-effect lint, then nine exact hermetic
files with one worker: four boot/configuration probes, the Postgres store's three
database-free checks, one screen fetch budget and the wire examples:

| Test file | What it cheaply protects |
| --- | --- |
| `packages/runtime/src/boot.test.ts` | Runtime boot/configuration assembly |
| `apps/server/src/router.setup.test.ts` | Server router construction and required wiring |
| `apps/daemon/src/connection-state.test.ts` | Daemon connection-state startup contract |
| `scripts/test-configuration.test.ts` | Lane membership, exclusions, hermetic setup, generated server shard membership/inputs, engine lists, and the lean gate's own composition |
| `apps/server/src/migrations/pg/schema-parity.test.ts` | The Postgres schema twin matches the SQLite schema table for table, in the native types of each column's class (POD-6978) |
| `apps/server/src/store/dialect-census.test.ts` | Every store query definition builds on the Postgres tables; the ones that still need a Postgres form are listed with their task (POD-6978) |
| `apps/server/src/migrations/pg/chain-parity.test.ts` | The Postgres baseline migration is what the schema twin renders, and the SQLite and Postgres chains name the same changes (POD-6981) |
| `packages/client-graph/src/screen-budgets.lean.test.ts` | The flight deck and the issue page of a small workspace open with a fixed number of fetches and wire instances, so a screen that asks one instance per row fails (POD-7602); the full set of main screens on a 1,000-issue workspace is in `screen-loads.test.ts`, in the client-graph unit lane |
| `packages/protocol/src/wire-golden.test.ts` | Every wire schema still encodes as its committed example, so a changed message is seen in the diff of its example (`bun run fixtures:wire:update`, then read the diff; POD-9264) |

It does not run the package sweep, repository rewrite audits, real processes, PTYs,
ports, browsers, performance probes, or agent CLIs. It deliberately does not take `test:heavy`: this bounded one-worker probe neither waits behind
nor delays heavyweight suites.

On Linux the gate puts its temp files in memory (`scripts/memory-tmp-root.ts`, a directory under
`/dev/shm`, about 80 MB at its peak) and says so in its output. Its daemon and setup files open
databases that sync every commit, and a sync on a disk waits for whatever else the host is
writing: over 80% of those files' time, and time-outs in a different case each time (POD-9234).
Without a memory filesystem that has 512 MB free it uses the default temp root.

**Read the footer, and cite it as what it is** [POD-2728]. The lane runs through
`scripts/test-lean.ts`, which measures `vitest.unit.config.ts` at the start of every run
and closes with the ratio it actually covered:

    ────────────────────────────────────────────────
    LEAN GATE PASSED — this is NOT the test suite.

    Ran 6 of the 955 files vitest.unit.config.ts collects in its `node` project (0.6%), 102 tests executed:
      packages/runtime/src/boot.test.ts — 16 tests
      apps/server/src/router.setup.test.ts — 19 tests
      apps/daemon/src/connection-state.test.ts — 11 tests
      scripts/test-configuration.test.ts — 33 tests
      apps/server/src/migrations/pg/schema-parity.test.ts — 15 tests
      apps/server/src/store/dialect-census.test.ts — 8 tests
    ...

(955 is illustrative — every number in that footer is read back out of the runner's own
JSON report for that run, so it tracks the tree rather than this page. The per-file counts
reconcile against Vitest's `Tests N passed (N)` line directly above them; if they ever
disagree, trust neither and say so.)

**`LEAN GATE INCOMPLETE` means you have no gate result at all**, and it exits non-zero.
The run was narrower than the gate's files — a `--shard`, a `-t` filter that matched nothing,
or a `.skip` sitting in one of them. Vitest exits 0 for all three, which is why this is
checked against what executed rather than against what was asked for. Re-run as plain
`bun run test`; do not report the partial run.

That footer exists because agents were reporting `bun run test` green — correctly, in good
faith — as though the trailing `Tests 76 passed (76)` were a suite result. It is not. Report
a green here as **“lean gate green”**, never as “tests pass”; if a change needs suite-level
evidence, the sweep is `bun run test:full` and the lane map is below. The same runner
**refuses to start** when any of its files is no longer collected by that config — a
gate that had silently narrowed to three files used to exit 0, and one that had lost all
four printed `No test files found, exiting with code 0`.
Docs, copy, fonts, formatting, and generated artifacts may skip it when they cannot affect
runtime; say so in the handoff.

Only add a specialized lane when the diff matches a trigger below. If that specialized lane
already proves the relevant basic wiring, use it instead of `test`; otherwise run the
two commands sequentially on the finished candidate. Rerun affected checks after fixing a
failure or changing the candidate. Once a candidate is green, don't repeat validation without
a new change, failure or unresolved concern. "More confidence" without a concrete risk is not
a reason to add a lane.

## Client data fixtures

A pool without a loader is incomplete: collection `held` and `treeHeld` return `false`, and their status readers return `loading`, even if some rows were seeded. A layout or interaction fixture that supplies every row must declare `fullDevice(new MobxPool(...))`, importing the shared helper from `@podium/client-graph/full-device-fixture`. Use the same helper in Storybook and `apps/web/harness`; do not introduce local overrides of collection completeness.

Tests of on-demand data, missing records, offline behavior or the collections a screen requests use the empty-device harness instead: `mountOnEmptyDevice` in `apps/web/src/test-support/empty-device.ts`, or `openEmptyDevice` in `packages/client-graph/src/test-support/empty-device.test.fixture.ts` for a view model. The real pool, loader and Replica start with policy collections only; the fake server supplies only requested instances. Assert content after `untilIdle()` and, when relevant, the instances in `requestedKeys()`. A screen merely stopping loading is insufficient. See [Frontend data: testing a screen on an empty device](frontend-data.md#testing-a-screen-on-an-empty-device) for setup and known-defect `it.fails` tests.

After tightening fixture behavior, classify new failures before adding `fullDevice`: a fixture that intentionally supplies all data needs the declaration; a screen that never reads its holding accessor needs a fix or an expected-failure test on an empty device. A full fixture must never conceal the latter.

## Disposable VPS lab

For fresh Linux installer, VPS onboarding, machine join, tunnels and upgrade tests, use the
versioned Docker rig at [`tools/vps-lab/`](../../tools/vps-lab/README.md). The entry point is
`tools/vps-lab/lab`; no `vpslab` executable or old issue worktree is required. It provides
Ubuntu 24.04 with systemd as PID 1 and SSH, so tests exercise real user services.

Run the lab on a Linux Docker host. For a shared fleet, obtain host access and slot assignments
from the test issue. Container SSH endpoints are localhost ports `2200 + N` on that Docker
host. Read the README, inspect `tools/vps-lab/lab status`, and acquire `lab:vpsN` before
changing an assigned slot. Record its host, container ID and build on the test issue. `lab up`
recreates the fleet, `reset N` recreates one box, and `down`/`nuke` remove shared state.
Resume a preserved stopped box with
`docker start vpsN` only after coordinating ownership.

Follow [release-testing.md](../release-testing.md) for current setup and upgrade cases. The
saved `walk` runner targets the dev channel and older CLI assumptions; it resets vps1–vps5
and is not a default gate. Lab drills require the matching changed behavior or release test
scope, and follow the same one-validation-command-at-a-time budget above. For multiple
Podium instances on one OS rather than a fresh distro, use [multi-instance.md](multi-instance.md).

## MobX click speed gate

- Every capture first runs the focused structural lane (`bun run speed:structural`): named pool readers and app consumers, six clicks and three single-row deltas at 1×/4×, row calls, derivation bodies and collection elements compared individually against the visible-neighbourhood ratio. Known failures name their fixing issues in `work-pool-screens.json`; correctness and new reader failures remain enforced. `bun run speed:gate -- --structural-only` runs this portion without a production build, timing capture or benchmark lease. Promotion reuses the saved capture.
- Exceptions are exact action/kind/reader entries in `tests/worklist/harness/src/screen-work.expected-failures.json`, each with an owning issue. Passing entries are reported as fixed without failing the gate; retire those entries with the fix so the same scan cannot return under an old exception. A new action, counter kind or reader has no allowance. The report also lists the app consumers and addressed neighbourhood for every step.
- Run `bun run speed:gate` on the designated benchmark host once at the end of each MobX step before landing; skip small fixes and test-only changes. The runner acquires the benchmark lease.
- One minified production build, real Chromium, the fixed 4× corpus: sidebar issue, mission switch, session pane, rename, unrelated visible background feed update; six samples each (ten exceeded the initial calibration budget), median and worst input → actual Paint.
- Only an action median more than 10% above `docs/measurements/click-speed-baseline.json` makes the gate red; background timing starts at feed delivery. Measured noise and total runtime are in the JSON report.
- After the green source lands on `integrate/4286-pilot`, `bun run speed:gate -- --promote` promotes its saved numbers; commit the small baseline JSON, without running the browser again.
- Initial baseline only: `--calibrate` measures two fresh Chromium captures' median spread (the first supplies the baseline); `--plant-delay-ms=50` plants real click-path work and must turn the gate red. Keep all five actions if repetitions need cutting to stay under five minutes.

## Only the wrappers reach the compiler and the runners

Every agent harness this repository is driven from refuses a shell command that calls `tsc`,
`tsgo`, `bun check`, `vitest`, `bun test`, `playwright` or `turbo` directly, in any spelling (`bunx`, `npx`,
`bun x`, a path into `node_modules`), and refuses `bun run typecheck` / `bun run test*` from
inside a package directory. The refusal names the lane to use instead. The judgement lives in
`scripts/agent-command-guard.ts` and is wired as a PreToolUse hook in `.claude/settings.json`
(Claude Code and Grok), as execpolicy rules in `.codex/rules/default.rules` (Codex) and as a
bash permission map in `opencode.json` (OpenCode).

The hook is the early message, not the enforcement. `scripts/typecheck-project.ts` — the one
`typecheck` script every package has — refuses to run unless Turbo started it, and every
package `test*` script takes admission itself, so a bypass that slips past a rule file still
cannot skip the slot budget, the install fingerprint, or the forced flags.

Typecheck is `bun check` everywhere (POD-6251): the TypeScript 7 checker built into the Bun pinned
in `mise.toml`, run per project with `--no-script` forced. It keeps no incremental state and writes
nothing, so Turbo's cache of the task result is the only cache; a full project check is as fast as
`tsc`'s no-change incremental rerun was (all 30 projects in ~28 s on a 7-core box, 0.73 GB peak,
against ~225 s and 5.2 GB for a cold `tsc`). The root `typescript` package is pinned to the exact
version Bun checks with, because editors run it; `scripts/typecheck-project.ts` refuses when the two
differ. Packages that need TypeScript's JavaScript API for AST audits still declare TypeScript 6 as
a library; it does not typecheck the repository.

## Caches, the span-effect lint, and runs that die

**The typecheck cache is shared across worktrees.** `scripts/typecheck.ts` keys one Turbo cache
by the repository's common git dir, so a fresh worktree can reuse existing results. The default
base is an absolute `XDG_CACHE_HOME`, then the user's `.cache` directory; temporary storage is
only a fallback when neither is usable. The wrapper also honors `TURBO_CACHE_DIR`. See
`scripts/shared-cache-dir.ts` for the path selection. Re-running to "warm it up" is unnecessary.
Run `bun run typecheck` or `bun run typecheck -- --filter <package>` and let Turbo pick the set.
A checkout installed before the move to TypeScript 7 needs `bun run deps:repair`, not
`setup:worktree`: the frozen reconcile leaves a dangling `.bin/tsserver` behind, and the topology
census refuses the gate on it.

**Use cached validation by default.** For a concrete missing cache input, file the gap and use
`bun run typecheck -- --uncached-because="<missing input>"` as a one-off exception. Generic
`TURBO_FORCE`, `--force` and write-only `--cache` flags bypass that accounting and are refused
without a reason.

**The span-effect lint** (`bun run lint:span-effects`, spec §6 rule 19: nothing a caller outside
this process can observe inside a transaction body) is part of `bun run test`. It runs
there and not only in CI because work lands by local fast-forward, so most changes never meet CI.
A cache hit replays the result; a change to its inputs runs the lint again. When it fires, read
[docs/gates/pod-3332-span-effect-lint.md](../gates/pod-3332-span-effect-lint.md). The failure
text names the span, the path and the two ways out.

**The wrappers limit compiler concurrency and host admission.** `scripts/typecheck.ts` caps
compilers within a run; `scripts/validation-admission.ts` bounds concurrent admitted runs by
slots and a memory budget. Let those wrappers select the limits rather than bypassing them.

**Exit 144 with an empty log has occurred under host memory pressure.** The interrupted run
is no validation result, and that exit code alone does not establish a source error or the
cause of termination. Retry the affected lane; if it recurs, inspect the host and runner
diagnostics before attributing it to the change.

## Exhaustive command and ownership map

### Lean, package, and selection lanes

| Command | Tests live in / selection rule | Also executed by | Run when |
| --- | --- | --- | --- |
| `bun run test` | Cached lock-free workspace typecheck, then `scripts/test-lean.ts`: the exact files above via the `node` project in `vitest.unit.config.ts`, with a footer built from the runner's own tally, a refusal if any of them is no longer collected, and a non-zero exit if the run executed less than all of them | `test:agent` compatibility alias | Default end-of-task gate for ordinary runtime code |
| `bun run test:agent` | Exactly the same command and scope as `test` | Alias only | Compatibility only; prefer the conventional `bun run test` |
| `bun run test:full -- --full-because="<reason>"` | Cached typecheck, then package-owned `*.test.*` / `*.spec.*` under `apps/*`, `packages/*`, `scripts/*`, and `tests/worklist`; one Turbo `test` task per owner; server expands to five shards; exclusions come from `vitest.unit.config.ts`. **A bare `test:full` is refused**: it prints every task the sweep would run and the focused lane that usually answers instead, and runs only once the reason is stated (same shape as `--uncached-because`) | `oracle` as its `unit` component; CI `unit-tests` | Scheduled CI, merge batches, release validation, or explicit request—not ordinary agent work |
| `bun run test:unit -- --full-because="<reason>"` | The exhaustive package sweep without the leading typecheck; same refusal | `test:full` tail | Compatibility/diagnosis only; prefer `test:full` when a full sweep is intentionally required |
| `bun run test:file -- <test files...> [vitest args]` | Exactly the named files. Integration/process files (including server integration and PTY files) use the root integration config before package unit routing; `tests/e2e` uses that config with only the named files. Server/web unit files use `bun --bun`, mobile uses Node, and `*.bun.test.ts` uses `bun test`. Groups run sequentially with admission. Extra arguments (`-t <pattern>`, `--reporter`) go to vitest. A missing file, a Vitest file excluded by its config, or a named Vitest file executing zero tests exits non-zero. Collection is checked before execution to refuse extra files | No parent command | A regression or a new test needs exact evidence from named files — this replaces every hand-rolled vitest command |
| `bun run test:lane -- <lane> [vitest args]` | One named lane from `scripts/test-lanes.ts`: `node`, `normalized-wire`, `server`, `server-contracts`, `server-store`, `server-store-pg`, `server-services`, `server-boundary`, `server-normalized-wire`, `web`, `mobile`, `worklist`, `worklist-native`, `scripts`, `integration`, `acceptance`, `e2e`. `--list` prints them with their admission class; heavy lanes take `test:heavy` and build the clients first. An e2e path filter replaces the default `tests/e2e` directory filter; `-t` alone retains the directory. Named files get the same collection and execution checks as `test:file` | No parent command | A change matches one lane's trigger and you need that lane with a filter or name pattern |
| `bun run test:lane -- worklist [paths or vitest args]` | Worklist fixtures, diagnostics, product regressions and native renderer tests through `tests/worklist/vitest.config.ts`, with happy-dom and the work measurement plugins. `test:file` routes worklist files to this same config; `worklist-native` remains a compatibility name | `test:full` via `@podium/worklist-tests#test`; CI unit sweep | Worklist fixture, reader, join, lifecycle or work-measurement changes; prefer bounded named files while working |
| `bun run test:web` | `apps/web/**/*.{test,spec}.*` through `apps/web/vitest.config.ts` | `test:cached`; full `test:full` | A broad web package change where a few exact tests cannot represent the risk |
| `bun run test:mobile` | `apps/mobile/**/*.{test,spec}.*` through `apps/mobile/vitest.config.ts` | `test:cached`; full `test:full` | A broad mobile package change |
| `bun run test:cached` | The web and mobile package tasks above | No parent command | A deliberately cross-client change; never as generic confidence |
| `bun run test:affected` | Turbo package tasks for changed package sources and dependents; root/process files are uncovered | No parent command | Optional package-wide checkpoint when the selected set is known to be useful; not a mandatory agent gate |
| `bun run test:related -- <files>` | Unit tests reachable in Vitest's import graph from the named files; root `node` and `normalized-wire` projects | No parent command | A regression needs exact unit evidence or the user explicitly asks for focused tests |
| `bun run test:changed` | Same projects, selected from files changed since `HEAD` | No parent command | Optional diagnosis only; do not run automatically after edits |
| `bun run test:watch` | Same projects in non-terminating watch mode, one worker | No parent command | Human-requested test-driven iteration only |
| `bun run test:bun:unit` | Exact file `packages/runtime/test/sqlite.bun.test.ts` using `bun:test` | Full `test`; `test:bun` | Focused runtime SQLite changes |

### Shared Postgres Core processes

Use `apps/server/src/**/*.core-process.bun.test.ts` for behavior that has to survive a Core
crash, work through any Core endpoint, or run once when multiple workers compete for work.
This covers job claims and recovery, sync delivery and reconnects, and daemon operations
and facts. Keep ordinary store and single-process wiring checks in their existing lanes.

```bash
bun run test:file -- apps/server/src/core-cluster.core-process.bun.test.ts
```

`test:file` runs these files as their own serial Bun group with one focused validation
slot (1,000 MB admission charge). Run one cluster at a time and keep the default of two
Core processes on the shared host. Register new Core process test files in the explicit
`test:bun` roster. Each Core boots its own HTTP and WebSocket listener, store connection
pool, sync worker, and background worker. Postgres uses one disposable clone per cluster
from the [Postgres test harness](#postgres-store-lane). SQLite runs two Cores on one
temporary database file and state directory (POD-7704): the first boots the file and serves
its local wake-up socket, and the second opens it as a second writer
(`PODIUM_STORE_SECOND_WRITER=1`). So competition and cross-process failover assertions run on
both engines.

On a shared Linux validation VM with the Postgres container already running, the smoke file
took 19.1 s (7.0 s for SQLite, 7.2 s for Postgres, and 4.6 s for the exit check). While the
Core children were active, the test process tree peaked at 853 MiB summed RSS, sampled
every 100 ms, within the 1,000 MB admission charge. The shared Postgres container peaked
at 62 MiB above its starting memory during the run.

Import `startCoreTestCluster` from `apps/server/src/test-support/core-test-cluster.ts`.
Set `postgresProcesses` in its options for a different Postgres process count.
Use `client(index)` for authenticated tRPC and `route(index)` for HTTP and WebSocket URLs.
Use the route's `clientHeaders` for raw requests and socket reconnects. Every Core route
uses the same browser device sign-in, including after a restart. `enrollDaemon(index)`
pairs a test machine through that Core. `connectDaemon(index, daemon)` opens an authenticated
socket to the chosen Core with the enrolled key. Close the socket when the test is done.
`kill(index)` sends `SIGKILL` and waits for the child to exit. `start(index)` reopens a killed
slot on the same database. `setWakeUpsDropped(index, true)` drops the workspace wake-up
signals that Core receives: the in-process event on SQLite, the notifications on Postgres.
Its poll still wakes subscribers, so a test can show that a dropped signal is healed.
Toggling the gate back returns the number of signals dropped. `watchWakeUps(index)`
subscribes that Core to its workspace's wake-ups and counts them; `reach(n)` waits for the
count to reach `n`. Pass `wakeUpPollMs` to `startCoreTestCluster` for a poll short enough
for a test. Close the cluster in `finally` to stop the
remaining children before dropping the database. `close()` reports unrequested exits with
the Core process output.

### The api-alone harness

`apps/server/src/api-alone.core-process.bun.test.ts` (POD-8185; harness in
`apps/server/src/test-support/api-alone.ts`) runs, on both engines, a process A with only the
`api` role, a process M with only the `machine` role holding the workspace with a daemon linked,
a second api process B on the same database (a write in it must wake a wait on A), and a
combined reference process C on a copy of the database (copied once, after the fixtures are
seeded). Every row of `API_SURFACE` (`apps/server/src/api-surface.ts`) in the driven set
`API_DRIVEN` is sent to A and to C with the same input. The row fails when A's live census
(`/version` `process.liveCensus`) shows a live constructor built or a `live/` timer armed before
or after it, or when A's and C's answers, the rows each wrote or their change-log entries differ after normalization (times, `seq`, and ids
each world minted, named by creation order so a later case's read of a started session or task
compares too). Before it compares, the harness waits for the effect records the request wrote to
run: on M for A's world, in C for C's. Tables the processes write on their own are named in `BACKGROUND_TABLES`; in a
table a request also writes, a process's own rows (a job's) are named in `BACKGROUND_ROWS` and
its own stamps (a sign-in's last use) in `BACKGROUND_COLUMNS`. A tRPC write that takes a
`mutationId` gets one in its cases: the route mints its own per process otherwise.

After the driven set, the harness sweeps every query procedure of the served router (input
from its schema) and every `GET` route of `API_SURFACE` through A and C (`sweepEveryRead`): a
5xx or no answer on A that C did not give too fails, as does a route with verdict e that A
serves, and A's census must still show nothing live. It sends no mutation: without its inputs
it would run.

```bash
bun run test:file -- apps/server/src/api-alone.core-process.bun.test.ts
```

**Adding a row** is done by the task that converts the entry point, in the same commit:

1. Add the entry to `API_DRIVEN` in `api-surface.ts` (one line). A tRPC query needs nothing
   more: the harness builds its input from the procedure's input schema and the fixtures
   (`sampleOf`: required keys only; `sessionId`, `machineId`, `workspaceId` get the fixtures').
2. A write (a mutation or a `sync:` registration) also gets its cases in
   `apps/server/src/test-support/api-alone-inputs.ts`: one per branch that changes what it
   reaches (`startNow`, `archived: true`, a parent-branch change, a credential with running
   sessions, a repository on an online machine), not only a minimal input. An answer that holds
   the answering process's own values (`perf.*`: its rings, counters, id and roles) names those
   keys in the case's `perProcess`, with the reason; the harness compares everything else.
   A branch both processes could break the same way (the same 500) names what each must show in
   the case's `expect`: given its answer and its added rows, it returns what is missing.
3. Run the file. A failing row is reported by entry and case with every difference; fix the
   conversion, never the row's mark. `api-surface.census.test.ts` fails when a driven write has
   no case, or a case names an entry that is not driven.

`api-surface.census.test.ts` also fails when a procedure, a `sync.submit` registration, a route
or a socket has no row in `API_SURFACE`, or a row names none; a new entry point gets its row
(verdict a to f, owner for b to f) in the commit that adds it.

### Server package shards

The generated `apps/server/test-shards.json` is the authoritative file roster. Each shard is
independently Turbo-cached inside the server aggregate used by `bun run test:full`. The
package scripts (`bun run --cwd apps/server test:store`) still exist for Turbo; from a session
use the `test:lane` form, which is the same command with admission taken from the root.

| Command | Tests live in / config | Also executed by | Run when |
| --- | --- | --- | --- |
| `bun run test:lane -- server-contracts` | Generated contracts roster; `apps/server/vitest.contracts.config.ts` | Server aggregate → full `test:full` | Request/response contracts, schemas, command parsing, validation |
| `bun run test:lane -- server-store` | Generated store roster; `apps/server/vitest.store.config.ts` | Server aggregate → full `test:full` | Database access, migrations, repositories, durable state |
| `bun run test:lane -- server-store-pg` | The store roster less `apps/server/test-store-engines.json`'s two lists, on Postgres; `apps/server/vitest.store-pg.config.ts` | CI job `store-pg` only; not in `test:full` | A store change that must hold on Postgres, or a file you move off the pending list (see [Postgres store lane](#postgres-store-lane)) |
| `bun run test:lane -- server-services` | Generated services roster; `apps/server/vitest.services.config.ts` | Server aggregate → full `test:full` | Server service logic without a real process boundary |
| `bun run test:lane -- server-boundary` | Generated boundary roster; `apps/server/vitest.boundary.config.ts` | Server aggregate → full `test:full` | Routers, auth boundaries, external-facing composition |
| `bun run test:lane -- server-normalized-wire` | Generated normalized-wire roster; `apps/server/vitest.normalized-wire.config.ts` | Server aggregate → full `test:full` | Normalized wire encoding and its bounded benchmark guard |
| `bun run test:lane -- server` | The whole-package config (every file the five shards split between them) | No parent command | Diagnose a suspected shard/configuration discrepancy only |

### Postgres store lane

`bun run test:lane -- server-store-pg [files]` runs the store shard on Postgres
[POD-6980, design `docs/design/POD-6958-postgres-store-design.md` §2.10]. It is a
specialized lane like `server-store`: run it for a store change that must hold on Postgres,
one lane at a time, never stacked, and never as part of `bun run test` (the lean gate starts
no database). Name files to run a few; with no files it runs the whole Postgres leg.

**What it runs.** Every store-shard file except the two lists in
`apps/server/test-store-engines.json`: `sqliteOnly` (the file tests SQLite itself; each entry
gives the reason) and `pending` (meant for both engines, not yet passing on Postgres). Making
a file pass on Postgres means deleting it from `pending`; the list is empty when the Postgres
store is complete (POD-6994). A new store test file runs on both engines by default:
`openTestStore()` opens a whole store on a fresh clone of the run's template, and a file that
tests the executor or driver directly gets the leg's engine from `openEngineHarness()`
(`store/executor/harness.ts`) or `createPgStoreExecutor`. A file outside the store shard that
must also hold on Postgres (a boot-wiring file, a server started on a Postgres URL) is listed
under `beyondStoreShard` with the reason. `bun scripts/server-test-shards.ts --write`
automatically retains portable files there when import changes move them out of the store
cache shard; a move back removes the override. SQLite-only and pending exclusions apply in
every shard. Cache affinity does not decide which database engines a test must cover.
`src/store/test-store-engines.test.ts` and the lean configuration gate refuse an entry that
is not a server-shard file, a SQLite-only entry without a reason, conflicting lists, and a
`beyondStoreShard` entry that is a store-shard file, is missing or has no reason. The lean
gate also re-derives the server manifest and Turbo inputs, so a complete but stale roster
fails before it can silently change the Postgres leg. Every store-shard file is on the leg
unless a list names it, so one that fails on Postgres fails the leg by name. To see which
pending files pass now, run the leg with `PODIUM_TEST_STORE_PG_LEG=pending`.

**Shards.** The whole leg runs longer than a test VM's 50-minute run limit, so run it there
as four shards, one after another: `PODIUM_TEST_STORE_PG_SHARD=1/4 bun run test:lane --
server-store-pg`, then `2/4`, `3/4` and `4/4` (POD-7604). Every leg file is in exactly one
shard; the isolation pair is always in shard 1, together. The files are dealt round-robin in
path order (`pgLegShard` in `test-support/test-store-engines.ts`), so a directory's files
spread over the shards. Named files and the shard switch do not mix: a named file outside
the shard is not collected. CI runs the whole leg in one job.

**Workers and the tmpfs.** The local test server keeps its data on a 2,048 MiB tmpfs. Each
worker holds the clones of its file, about 13 MB each, until they are dropped: a test's own
at the test's end when nothing still uses them, the rest at the file's end. A whole-leg run
peaked at 1,246 MB at four workers (about 300 MB a worker), so the harness budgets 320 MiB
a worker, and a lane on an otherwise idle server runs at most **six workers**
(`PODIUM_TEST_WORKERS=6`). Under the host lock, each run reserves its full worker budget
until teardown has dropped its databases. A new lane compares its budget with the space
actually free **minus every live reservation**, so two lanes cannot both claim the same
headroom before creating clones. This is conservative: existing clones still count against
free space in addition to their run's reservation. A lane that does not fit refuses before
executing tests, naming the reserved space and a worker count that fits (or asking it to
wait for other runs to finish). Running out mid-run instead fails tests with
"No space left on device". The numbers live in `pg-test-host.ts`
(`PG_TEST_TMPFS_MIB`, `PG_TEST_TMPFS_MIB_PER_WORKER`); a larger tmpfs is a new container
settings generation. CI's service container has the same 2 GB tmpfs (`ci.yml`, job
`store-pg`) and runs two workers, a 640 MiB budget, so it fits; the start check reads only
the local container's disk, so it does not run there.

**How it gets Postgres.** The config's globalSetup (`src/test-support/pg-test-host.ts`):

- *Locally:* one container per host, `podium-test-pg` (`postgres:17-bookworm`, glibc
  collation, data on a 2 GB tmpfs, `127.0.0.1:56432`, password `podium-test`, durability
  settings off). The lane starts it when it is missing or stopped and leaves it running, so
  lanes in every worktree share it. Starting it and building templates happen under a host
  lock file, `~/.cache/podium/<host>/test-pg.lock`; admission and teardown use it too.
  Reservations live beside it in `test-pg-runs.json`, recording each owner's pid,
  template and worker count. A second lane waits there ("waiting for … test-pg.lock")
  and then reuses the container. Free the memory with
  `docker rm -f podium-test-pg` when no lane is running. `PODIUM_TEST_PG_PORT` moves the
  port; a container with other settings is refused, not replaced.
- *CI, or your own server:* `PODIUM_TEST_PG_URL=postgres://…/postgres` skips Docker and the
  lock. The server must allow 500 connections (`max_connections`), as a new container does: a
  store a test leaves open keeps its pool until the file ends (two workers peaked at 255), and
  at Postgres's default of 100 unrelated tests fail with "sorry, too many clients already".
  The lane refuses a server with a lower limit before it runs a test. CI sets it through
  `POSTGRES_INITDB_ARGS`.
- *Template:* one database per migration-chain digest, `podium_tpl_<digest>`, built once by
  the real Postgres runner (`migrations/pg/index.ts`, POD-6981) and never connected to, so
  every clone starts at the head of the chain with its ledger. A test that needs a database
  without the store schema (it creates its own tables, or migrates the database itself)
  takes `emptyPgTestDatabase()` instead of a clone. Before building a template, local
  admission drops completed templates that no live reservation owns and unfinished
  builds. Templates belonging to live runs survive even if their workers have not yet
  created clones. A configured external server skips this host-specific pruning.
- *Per test:* every database is a `CREATE DATABASE … TEMPLATE … STRATEGY FILE_COPY` clone,
  named `t_<run>_<pool>_<pid>_<n>`. Each worker has one (`pgWorkerDatabase()`), and
  `openTestStore()` clones one per store, so two stores never share rows, as two
  `':memory:'` SQLite stores do not. A clone made in a test or its `beforeEach` is dropped
  when that test ends; one made in `beforeAll` or at module scope when the file ends
  (`pg-test-worker-setup.ts`); the lane's teardown drops what a killed worker left, and the
  next lane reclaims reservations and databases of dead owners, preserving any with active
  connections. A live owner's reservation never expires with age. For databases left by
  an older harness without reservations, a live worker pid or connection protects the
  run; unknown names have a 12-hour grace period. While unreserved runs may still be in
  use, local admission refuses and leaves all templates intact.

**The engine switch.** The globalSetup sets `PODIUM_TEST_STORE_ENGINE=pg`. `openTestStore()`
then opens its store from the clone's URL (and refuses a file path: that test is SQLite-only),
the pre-migrated SQLite image is not installed, and `expectConstantStatements(pin, n)` pins
`n` on both engines. A count that differs by design is written
`{ sqlite, pg, reason }`; failure messages on Postgres name the engine.

**Writing a test that runs on Postgres** [POD-6979]:

- *A failed statement ends the transaction.* Postgres aborts the whole transaction on any
  statement error (later statements fail with `25P02`), where SQLite carries on, and the
  driver refuses the commit with `PgTransactionAbortedError`. A test or repository that
  expects a statement to fail inside a transaction catches it inside a nested transaction
  (a savepoint) or a batch.
- *Fake timers after the pool connects.* postgres.js opens a connection through
  `setTimeout(connect, 0)` and flushes its socket writes on `setImmediate`. Install fake
  timers only after the store has connected (the harness warms its pool), and leave
  `setImmediate` real (`toFake` without it).
- *Placeholders are `$n`.* Raw SQL in a two-engine test is written once per engine; no
  SQL is translated at runtime.

**Two workers.** Focused lanes default to one worker. The isolation pair
(`src/store/pg-test-isolation-{1,2}.test.ts`, which proves two workers of one run see
different databases) needs two and skips with one:
`PODIUM_TEST_WORKERS=2 bun run test:lane -- server-store-pg`. CI sets it.

**CI.** Job `store-pg` in `.github/workflows/ci.yml` runs the whole leg against a
`postgres:17-bookworm` service container, on pull requests that touch the store,
migrations, sync, the harness or the lane files, and on every merge-group run.
The same job then runs the Bun suites that need a store on Postgres:
`server.postgres.bun.test.ts` (the server started on a Postgres URL), and the sync worker's
`worker.bun.test.ts` and `bootstrap-worker.bun.test.ts` under `PODIUM_TEST_STORE_ENGINE=pg`.
Run those locally the same way:
`PODIUM_TEST_STORE_ENGINE=pg bun run test:file -- apps/server/src/sync-worker/worker.bun.test.ts`.

**Measured cost** (2026-11-16, a shared 7 vCPU development host, load average 80 to 220 during the
runs, harness commit after `bddcd1b1e0`; the leg held only the five harness files):

| What | Measured |
| --- | --- |
| Container memory, idle | 42 MiB (`docker stats`); 47 MB of data on tmpfs (template, `postgres`, `template0/1`) |
| Container memory under the lane (two workers, whole leg) | 60 to 86 MiB cgroup `memory.current`, sampled every 250 ms |
| Each live database | 7.9 MiB of tmpfs (40 clones held at once) |
| Each open connection | 1.7 MiB |
| Clone (`FILE_COPY`) | 15 to 18 ms one at a time; 8 at once in 70 ms |
| Drop (`WITH (FORCE)`) | 9 ms each |
| globalSetup, container running and template built | 70 ms |
| Cold start (container absent) | Docker run plus initdb about 4 s when the Docker daemon answers promptly; one run under load average 220 waited 4 minutes for the daemon to create the container |
| Lane wall time, same two database-free files, three interleaved rounds | `server-store` 7.0 to 7.8 s, `server-store-pg` 6.5 to 8.5 s: no overhead above the noise |

**Store files on Postgres** (2026-11-17, the same host, load average 6 to 9, branch
`issue/6995-two-engine-vertical-slice`): `read-watermarks.test.ts` and `quota-history.test.ts`
(26 tests, 28 stores opened) through the two-engine slice's store
(`test-support/pg-slice-tables.ts`), three interleaved rounds, one lane at a time:

| What | `server-store` | `server-store-pg` |
| --- | --- | --- |
| Lane wall time | 10.5, 15.8, 15.5 s | 13.1, 14.6, 14.5 s |
| Vitest `tests` time (both files) | 0.66 to 0.72 s | 3.6 to 4.2 s |
| `quota-history.test.ts` / `read-watermarks.test.ts` | 0.55 to 0.58 s / 0.11 to 0.14 s | 2.8 to 3.5 s / 0.74 to 0.79 s |

For a few files the lane's wall time is transform and import, and Postgres adds nothing above
the noise. The tests themselves take 5 to 6 times as long: most of it is the store each test
opens (a template clone, the slice's DDL, a pool connecting, a drop at the end, about 100 ms
against about 15 ms on SQLite), not the statements. That is above the design's estimate of 1.5
to 3 times, and it falls where a file opens many stores. Re-measure on a whole-shard run once
the leg holds more files (POD-6981 replaces the slice's DDL with the migrated template).

### Explicit process, browser, rewrite, and performance lanes

| Command | Tests live in / exact selection | Also executed by | Run when |
| --- | --- | --- | --- |
| `bun run test:integration` | Patterns and explicit files in `vitest.integration.config.ts`: `*.integration.*`, `*.pty.test.*`, process/daemon/server boot suites; then `test:acceptance` if Vitest is green | `oracle`; CI oracle matrix | Changed real process, PTY, podium-host, daemon/server boot, updater process, or agent-bridge behavior |
| `bun run test:acceptance` | Exact file `scripts/loop-split-load.integration.test.ts` via `vitest.acceptance.config.ts` | Successful `test:integration` | Loop-split load scheduling or its acceptance threshold |
| `bun run test:e2e` | Non-browser `tests/e2e/**/*.test.{ts,tsx}` selected through `vitest.integration.config.ts` | `oracle`; CI oracle matrix | A changed full-stack server↔daemon↔client flow cannot be covered at one boundary |
| `bun run test:machine-updates` | The nine files its line in `package.json` names: `scripts/machine-update*.integration.bun.test.ts` (control, authority, boot confirmation; independent Unix-socket supervisors, role processes and native helper), and the update and recovery paths around them: `grant-artifact-delivery` (a 100 MiB signed feed artifact), `legacy-cli-update`, `legacy-daemon-rollback`, `desktop-payload-startup` and `existing-client-recovery` (its two old-release cases skip without checkouts of those releases in `PODIUM_LEGACY_020_ROOT` and `PODIUM_LEGACY_030_ROOT`) | No parent command | Supervisor machine update ownership, authorization, staging, handover and recovery; `podium update`; installation leases; recovery of a revoked or older client |
| `bun run test:native-machine-updates` | `scripts/native-machine-update.integration.ts`; real Linux Tauri/WebKitGTK, private signed debug ELF versions, HTTPS feed and zero-role parent; builds its own isolated compiled supervisor; requires Rust/Xvfb/OpenSSL | No parent command | Native supervisor command transport, signature refusal, installation, shell death/restart and artifact confirmation; excludes packaged AppImage/FUSE, macOS and Windows |
| `bun run test:multi-instance` | Exact runtime files `multi-instance-runtime`, `state-root-runtime`, `named-dev-release`, `customer-upgrade-skew` and `rehearse-upgrade` (`scripts/*.integration.bun.test.ts`), exact managed-account file `scripts/managed-account-spawn.integration.test.ts`, and `scripts/install-sh.test.sh` | `oracle`; CI oracle matrix | Instance identity, state roots, ports, CLI routing, ownership, lifecycle, installer, named-instance release publishing |
| `bun run test:release-rollout` | `scripts/release-rollout.ts`: builds the previous releases from their own commits and this checkout's commit, starts a hub and a second machine on the old one, and updates both through `updates.start`. Passes when the old server refuses a release that states it cannot link, the second machine is healthy and tracked on the new release while the server still runs the old one, the server updates last, and the same daemon and supervisor processes then use its live directory. Default: the last stable and the last edge tag; `-- --from <commit>` (repeatable) names others. Compiles the CLI only, without web clients or native helpers, so it starts no agent sessions. Needs committed changes, the release tags and a network address besides loopback; a missing or unbuildable previous release fails it | `release.yml`, job `rollout`, which `publish` needs | **Required** before a stable or edge release is published, and by hand before a dev build goes to a fleet, with `--from` the commit that fleet runs. Also after changing how a daemon or supervisor dials, the daemon wire versions, or the update rollout. Never on a workstation that runs a live Podium: use an agents VM. About 2.5 minutes per previous release (103 to 156 s on a 16-CPU VM, 2026-12-22) |
| `bun run test:browser -- --suite <stem>` | Named `tests/e2e/browser/<stem>.browser.e2e.ts` via `tests/e2e/playwright.config.ts` | Full browser command/CI project matrix | Only when the requested behavior requires a real browser interaction; scope to the changed surface |
| `bun run test:browser` | Every `tests/e2e/browser/*.browser.e2e.ts`, across requested Playwright projects | CI browser matrix (non-blocking) | Scheduled browser census or explicit full-browser request; never normal agent validation |
| `bun run test:chat-scroll` | `scripts/chat-scroll-check.ts`: a fixed subset of the chat scroll recording harness (`apps/web/harness/chat-scroll-recording.ts`), one run each: Chromium desktop at 5000 rows (up-loaded, up-paging-fast, read-while-streaming, send-while-up, font-swap, hide-show) and 300 rows (up-loaded, up-paging-fast), Chromium Pixel (fling, width-change, return-to-tail), WebKit iPhone (send-while-up, width-change, font-swap, up-paging-normal, up-paging-log150, up-paging-fast-composer, return-to-tail). Fails on a limit in `apps/web/harness/chat-scroll-thresholds.ts` (reader movement, lost rows, blank rows at rest, writes during input, frame cost as a ratio to 300 rows, long frames); a limit listed as known open there, with its filed issue (`KNOWN_OPEN`), is printed as KNOWN OPEN and does not fail the run | No parent command; not in the lean gate | **Required** for any change to `packages/client-core/src/react/use-dom-transcript-scroll.ts`, `apps/web/src/features/chat/TranscriptWindow.tsx`, `use-transcript-scroll.ts`, `conversation-presentation.ts` (window and paging), `TranscriptFeed.tsx` (scroller, row keys), `Minimap.tsx`, or the transcript layout rules in `apps/web/src/styles.css`. Runs only on an agents VM (`remote-lane <vm> <issue> run bun run test:chat-scroll`), about 7 minutes on a 16-CPU agents VM (340 s of recording in ten runs before return-to-tail (Pixel, WebKit) and WebKit up-paging-normal joined, 2026-12-18, plus about 25 s of build); it uses the VM's Chromium and WebKit library caches (see `apps/web/harness/chat-scroll-recording.md`) |
| `bun run test:bun` | The files the `test:bun` line in `package.json` names, all under Bun's own runner: `apps/daemon/test/**`, the daemon's SIGKILL tests (`apps/daemon/src/*.integration.bun.test.ts`), the two IndexedDB files in `apps/web/harness/` (real Chromium), `packages/runtime/test/sqlite.bun.test.ts`, `scripts/lifecycle.integration.bun.test.ts`, `scripts/vite-model-configs.bun.test.ts` and every `apps/server/src/**/*.bun.test.ts` (the [Core process files](#shared-postgres-core-processes), hosted and self-hosted server starts, the Sync child and worker threads). | `oracle`; not in CI. CI's `store-pg` job runs four of its files | Bun-runner, compiled-daemon, worker isolation or lifecycle changes, and server behavior that spans processes. Name the affected files with `test:file`; the whole group takes 110 minutes (888 tests, 6,612 s one file after another on a 16-CPU agents VM, 2026-12-27) and needs Postgres in Docker and Playwright's Chromium |
| `bun run test:smoke:agents` | Real-agent files selected by `vitest.agent-smoke.config.ts` and `vitest.smoke-requirements.ts` | No parent; deliberately excluded from oracle | Only on explicit human request after changing real CLI adapters; spends credentials/quota |
| `bun run test:rearch` | Runs the `audit:rearch` baseline check, then exact file `scripts/rearch-audit.test.ts` via `scripts/vitest.rearch.config.ts` | No default/package parent | Only rewrite migration/audit implementation or baseline changes; never ordinary product work |
| `bun run test:perf:frontend` | Frontend large-state benchmark in `apps/web/vitest.frontend-perf.config.ts` | CI unit job | Large-state rendering/projection work or scheduled performance monitoring |
| `bun run test:perf:sync` | Sync scaling benchmark in `packages/sync/vitest.perf.config.ts` | No parent command | Explicit sync scaling investigation on a bounded/dedicated host; deliberately quadratic |
| `bun run test:live:s3` | `packages/blob-store/src/s3.live.test.ts` via `packages/blob-store/vitest.live.config.ts`: the blob store contract against a real S3-compatible bucket | No parent; `*.live.test.ts` is excluded from every unit lane | Only with a scratch bucket's `PODIUM_FILE_STORAGE_*` credentials in the environment, after changing the S3 adapter; fails rather than skips without them |
| `bun run perf:typing` | `tests/e2e/typing-latency-bench.ts` against a live environment | No parent command | Typing/terminal latency work only |
| `bun scripts/validation-admission.ts focused --label idle-chats -- bun --conditions=@podium/source apps/daemon/src/test-support/idle-chats-bench.ts` | What idle sessions cost the daemon's main thread (POD-9290): 54 Claude chats, 25 of them without their transcript, and 3 terminal sessions whose transcript is gone, after a second daemon restart; about a minute, prints one JSON line. On a quiet agents VM: `utilizationPct` about 2, `looksPerSec` 0, `startOversPerSec` 0. Above 5, or any looks or start overs, an idle session does work again | No parent command | How the daemon follows, looks for or polls a session's files changes, or before a release that changes the daemon |
| `bun run oracle` | Sequential `typecheck`, full `test:full`, `test:integration`, `test:e2e`, `test:multi-instance`, `test:bun` from `scripts/oracle.ts` | No parent command | Rewrite phase boundary, release candidate, or explicit request; never a normal merge gate |

**Every `*.bun.test.ts` has a command.** Vitest never collects these files, so one that no
`test*` script in a `package.json` names runs nowhere. `scripts/test-configuration.test.ts`, in
the lean gate, fails for such a file anywhere in the repository. Prefer an ordinary
`*.test.ts`: every Vitest lane but mobile already runs under Bun. Keep `bun:test` for what needs
Bun's own runner, and add the file to the script whose trigger fits it. Every Bun test file is
typechecked by the `@podium/scripts` project, the one that knows `bun:test`.

#### Claude state recordings

When checking a new Claude Code version, use this **opt-in lab run** on a machine with
a signed-in `claude`, Bun and Git. It spends model quota and is outside the gate and CI.
Each scenario starts a fresh Haiku session with a one-line prompt, one session at a time.

    bun run test:agent-status -- permission
    bun run test:agent-status -- sdk-background-command

Use the fixture name without `.json` from
[`status/`](../../packages/harness/src/adapters/claude-code/__fixtures__/status/).
The `sdk-` prefix selects stream JSON. Other names select the terminal. Omit the name to
run all 18 in order. The command compares state words and task changes, ignores timing and
repeated detail updates, and exits nonzero on a difference. It leaves the fixtures untouched.

To replace a reviewed recording, run `bun run test:agent-status -- --update permission`.
The recorder uses a temporary project and Claude home for trust, transcripts and plans.
Only `trust-dialog` includes the startup dialog. Each `at` is milliseconds since launch.
Inspect the redacted JSON, including base64 OSC messages, before committing.
Run `bun run test:file -- scripts/agent-status/record.test.ts` to check the fixtures and
redaction offline.

`bun run test:agent-status:daemon -- permission restart-command` runs the same Claude in the
terminal of a whole Podium of its own and prints each state as the server reads it. It also
restarts the daemon (`restart-*`), sends a message to a waiting agent and checks the titles. Omit
the names to run all, about ten seconds to a minute each. The `chat-` names run Claude behind the chat
driver, with the app's Stop and permission answer; in `chat-own-*` Claude goes on by itself when its
command ends. `--watched` plays an open terminal, and
`--claude <binary>` tries another version. Linux only.

#### Bun test files run by hand

These are the only exceptions, listed as `MANUAL_BUN_TESTS` in that check. Run each with
`bun run test:file -- <file>`.

| File | Why no command runs it | Run when |
| --- | --- | --- |
| `packages/pty/test/host-windows.bun.test.ts` | Real ConPTY and named pipes: every case skips outside Windows. Run it in the [Windows sandbox](boat-windows.md) | podium-host, its Windows transport or `durable-process.ts` changes |
| `scripts/native-client-registration.integration.bun.test.ts` | Builds the desktop app and drives it in WebKitGTK under Xvfb. Skips without `PODIUM_NATIVE_CLIENT_REGISTRATION=1`, a `CARGO_TARGET_DIR` and a 0.2.0 checkout in `PODIUM_LEGACY_020_ROOT` | The desktop registration bridge or its sign-in recovery changes |
| `tests/e2e/picture-catchup.browser.bun.test.ts` | Runs a real Claude session: it bills a model and copies the account's login. Skips without `PODIUM_E2E_REAL_AGENTS=1` | Only on explicit human request, after a screen catch-up change |

Files named `*.bench.test.ts` are excluded from generic package-owned and root node-unit
collection. A dedicated project may explicitly re-add a bounded guard such as the server's
normalized-wire benchmark. A benchmark that intentionally amplifies a known cost curve is not
merge-gate evidence merely because Vitest can collect it; give it an explicit performance lane
with the host budget appropriate to its measured peak.
The agent-smoke reporter prints ran-versus-skipped totals for each CLI. A CLI's
viability case starts a real turn and resumes it with retained context; an
installed but unauthenticated or broken binary runs and fails rather than being
reported as absent. The lane also fails when all five viability cases skip, or
when any CLI loses its registered case. Runner operators must explicitly choose
which authenticated binaries to install; absence remains a visible per-CLI skip.

Keep model-output quality evaluations out of this release viability lane. The
former Claude brevity evaluation intermittently produced four sentences against
a three-sentence prose contract despite successful start, turn, and resume; that
is stochastic instruction compliance, not evidence that the CLI transport works.
The lexical response-contract behavior remains protected by deterministic tests.

### What the integration lane needs from its machine

The lane starts real programs, so a bare machine fails it in ways that look like product faults
(POD-9259). Each need below names itself when it is missing:

- **Chromium.** Three files start it: `apps/web/test/app-sheet-layers.integration.test.ts`,
  `tests/e2e/live-connection.integration.test.ts` and
  `tests/worklist/harness/browser/runtime-pool.integration.test.ts`. Playwright's Chromium must be
  installed with its system libraries. Without root, unpack them below
  `~/.cache/podium-chromium-deps/root` (`apt-get download`, then `dpkg -x`); the files find them
  there through `scripts/chromium-library-env.ts`.
- **The v0.1.0 commit.** `scripts/docker-update-e2e-real-release.test.ts` reads files of the
  published release, whose commit is on no branch. In a clone without tags run
  `git fetch https://github.com/madeinorbit/podium.git tag v0.1.0`.
- **A systemd user manager.** `scripts/topology-migration-live.integration.test.ts` starts private
  systemd managers, and each needs a cgroup its user may write. A Podium session has one. From an
  ssh login the file asks the user's own manager for a scope (`systemd-run --user --scope`, with
  `Delegate=yes`), so `/run/user/<uid>` must be there. If it is not, the file's eight cases skip and
  say so, and the run does not cover the unit migration; root starts the manager with
  `systemctl start user@<uid>.service`.
- **Short socket paths.** A machine without `/run/user/<uid>` keeps host sockets under the state
  directory, and a socket path may have 107 bytes. A test that nests its state directory gives its
  daemon a short `PODIUM_HOST_SOCKET_DIR`.

### The many-workspace harness

`apps/server/src/test-support/many-workspaces/` (POD-8183) is a script, not a test file. It
starts the hosted deployment shape on one Postgres database: `machine` processes, `api`
processes, a Sync process and a worker-only process, with a test router in front (`router.ts`,
the reference for the platform's router). Then it drives N provisioned workspaces through it,
each with a fake daemon and a client. It prints `PASS`/`FAIL` lines and `NUMBER` lines, and it
writes `<out>/result.json`. Run it only on an agent VM: at 50 workspaces it takes about seven
minutes and eight server processes.

```bash
PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \
  apps/server/src/test-support/many-workspaces/run.ts hosted --workspaces=50 --out=/tmp/mw-out
# The self-hosted control (one ordinary server, SQLite, one workspace):
PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \
  apps/server/src/test-support/many-workspaces/run.ts self-hosted --out=/tmp/mw-out-m
```

Options are `--machines=2`, `--apis=2`, `--commands=20` and `--idle-ms=<the servers' idle
time>`. A failed run keeps its process logs and names their folder. Run with
`--workspaces=200`, the restart step is the thundering start (scenario i of POD-8096): the load
gate, live loads per workspace and the event-loop stalls.

`proof.ts pairing` exercises first enrollment on hosted Postgres. Use at least two workspaces.
Even-numbered drivers use a code minted before the servers start, bound to the database's
installation ID. Odd-numbered drivers sign in and request a code from the API. Each daemon
pairs through the router and reconnects with its key. The API builds no live registry.
The load and restart scenarios still start with enrolled machines so their timings exclude pairing.

`proof.ts <scenario>` (POD-8096) runs one isolation or failure scenario on the same shape:
`c` cross use with ids the caller lacks, `d` the same ids in several workspaces, `f` a held
write, `g` a deploy (SIGTERM) and a move back by drain, `h` kill -9, `j` 600 dials with a
wrong machine key, `k` noisy neighbours on one process, `l` two machine processes on one
workspace. Each starts its own deployment; `--workspaces=N` and `--out=<folder>` apply. The
order of holder marks and link rows comes from a `harness.audit` table that the run installs with
triggers in its own database.

`pools.ts <scenario>` (POD-8487) runs the same shape with pools: 2 api, 2 machine, 3 Sync and
3 worker-only processes, 50 workspaces. The router spreads `/feed` over the Sync pool.

```bash
PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \
  apps/server/src/test-support/many-workspaces/pools.ts a --out=/tmp/pools-a
```

The scenarios:

- `a`: delivery across Sync processes. Every workspace has one feed on each Sync process, and
  every feed must carry every change of the log in order.
- `b`: member access. A disable and a role change through api process 1 reach every Sync
  process: with the member-access signal, without it, and for the disable with every wake-up
  dropped, so only the polls remain.
- `c`: one Sync process is killed and one is stopped. Their feeds must resume elsewhere by their
  position, healing over `/sync/delta` at each reconnect as a client app does.
- `d`: 1,000 mixed jobs, a recurring kind among them. Each must run once per due time.
- `e`: a worker is killed, paused, and stopped both within its stop grace and past it, in the
  middle of a run.
- `f`: lane `identity` runs on two workers with identity seams.
- `g`: the access re-reads of POD-6954-sync-service.md section 9 are counted with several writer
  processes.

Jobs are counted by a run ledger in the database: a `harness.job_events` trigger and one mark row
per finished run (`ledger-jobs.ts`). Each run takes one to five minutes on an agent VM.

`lifecycle.ts` (POD-8501) runs the life of one workspace beside another on one `machine`, one
`api`, one Sync and one worker-only process with S3 storage (the in-process fake): suspend, lift,
then delete and purge. It checks the closes, the answers, the jobs, the daemon's saved reports,
a stale command, the purge (A's rows down to the tombstone, its objects gone, the platform hook
called once) and the refusal to provision A again, and B's rows in every table that carries
`workspace_id` (the list comes from the table manifest). Run it on an agent VM with
`bun run test:workspace-lifecycle`; a run takes about 20 seconds.

`load.ts` (POD-8488) is the multi-process load run, a benchmark that sizes the hosted pools. It
needs the coordinator's go and one agent VM to itself (hold that VM's lane lock for the whole
run). It starts 2 api, 3 machine, 2 Sync and 2 worker-only processes on a Postgres container
of its own (`podium-loadrun-pg`, data on a disk volume, removed at the end), and provisions 500
workspaces. 50 of them are active, and the other 450 stay idle. Each active workspace has two
fake daemons with ten running sessions each. The three attached sessions stream terminal output
at the rate of `load-trace.json`, a recorded agent session. Three client apps type into one
session each and time the echo. Prompts, mail, automations, issue writes and renames go through
the api pool. After a one-hour steady state the run does a write burst with the wake-up signal
on, then off. Then it does a rolling deploy of each pool, a `kill -9` of one machine process and
a Postgres restart. At the end it reads every confirmed write back from the database. The run
takes about 1 h 30 min. It writes the raw measurements to `<out>/raw.json` first and the figures
to `<out>/result.json`; `--summarize=<out>` computes the figures again from `raw.json`. The
report of the first run is docs/measurements/POD-8488-load-run.md.

```bash
PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \
  apps/server/src/test-support/many-workspaces/load.ts --out=/tmp/load-run
```

The shape and phases can be changed: `--active`, `--idle`, `--threads`, `--warmup-s`,
`--steady-s`, `--burst-s`, `--settle-s` and `--skip-disruptions`. A smoke run uses
`--active=4 --idle=6 --steady-s=90`. By default the run pins CPUs with `taskset` and
docker's `--cpuset-cpus`: Postgres gets cores 0-3, the server processes 4-11 and the harness
12-15. Use `--no-pin` on a VM with fewer cores, or change the sets with `--cpus-pg`,
`--cpus-servers` and `--cpus-harness`. `--pg-url=<admin url>` uses a Postgres server you
started instead of the container. `--keep-pg` stops every harness process but keeps the
measured database (and its harness logs) for inspection; without it the run drops the database
and removes its container and logs.

### The api process proof

The proof that an `api` process holds no session, terminal or machine connection (POD-8169).
**Run it for release validation and for any change to what `apps/server/src/live/` may be
reached from** (the boundary in `scripts/api-boundary.ts`, the roots it walks, a request
handler that starts to need a live object). Run it only on an agent VM, one command at a time.

```bash
bun run test:api-process-proof -- --out=/tmp/api-proof
```

The command first compares the harness sender with the real daemon sender and its SQLite
outbox: one batch in flight, replay of unconfirmed reports and newest-value coalescing.
The surface and scenarios run on Postgres, then SQLite. C0's isolated TCP fixture and
100 KiB/s reader run alongside the correctness checks; they use no database or workspace
server. C0 must pass and finish before C6/C7's timing probes: the command asserts that
barrier and fails if it misses. Every C0 byte, rate and disconnect check is retained.
`run.json` records the overlap, barrier, each part's start/finish and its own duration.
The command fails if a part fails or the total exceeds 30 minutes. PostgreSQL C1–5 results are in
`scenarios-pg/result.json`, C6/C7 in `scenarios-pg-latency/result.json`.
`--engine=pg` or `--engine=sqlite`
runs a diagnostic subset and marks the report incomplete. Real-daemon and fresh-installer
evidence, and the deliberately broken boundary fixture, are recorded separately on the issue.

1. **The surface run**, `apps/server/src/api-process-proof.core-process.bun.test.ts`. It skips
   unless `API_PROCESS_PROOF=1`. It starts the api-alone processes (two api processes A and B
   on Postgres, one on SQLite, a machine process M, the reference C) with the test router in front, and
   sends at least one real request to **every** row of `API_SURFACE`: the driven rows with their
   api-alone cases, the other tRPC and `sync.submit` rows with an input sampled from their
   schema, each HTTP row with a request of its own, each socket by dialling it. Agent-only
   commands use the fixture agent's private relay control and are labelled `agent-control`;
   their logical responses are counted separately from routed HTTP responses. A generated
   input must get a successful application answer: equal validation refusals do not establish
   coverage. Procedures with a deliberate product refusal have an explicit fixture asserting
   the exact status and message against an existing record. Each answer is
   compared with C's. A verdict-d row is sent again with M stopped and must answer its refusal.
   A verdict-e path must be served through the router and refused by each api itself. After
   the run, every api's private IPC census must show nothing built, zero loaded live
   compositions, and their heaps no `Session`,
   `SessionRegistry`, `DaemonMux` or `ClientMux`. A row it cannot drive is listed, with its
   reason, in `SURFACE_EXCEPTIONS` (`test-support/api-process-proof/surface-rows.ts`). A row with
   neither a request nor an exception fails the run.

   This fixture simulates the daemon, including its utility-command results; it proves API
   routing, saved commands and database equivalence. Actual agent execution, file writes and
   repository operations need the separately recorded real-daemon lab proof.
   A second paired fixture machine receives the five handoff commands, reads back the exported
   fixture package and starts the simulated target PTY; it owns the later uninstall command.
   The updater checks the source-checkout outcome. After the offline phase, M and C both
   restart and restate their daemon inventories before the final differential writes.

   ```bash
   API_PROCESS_PROOF=1 API_PROCESS_PROOF_OUT=/tmp/api-proof \
     bun run test:file -- apps/server/src/api-process-proof.core-process.bun.test.ts
   ```

   `API_PROCESS_PROOF_ROWS=<entry>,<entry>` drives only those rows, to repeat a family after
   its fix. `API_PROCESS_PROOF_ENGINE=pg|sqlite` selects one engine. The run prints a `ROW`
   line per row, checkpoints `surface-<engine>.partial.json` after each row, and writes
   `surface-<engine>.json` when the run finishes.

2. **The scenarios**, `apps/server/src/test-support/api-process-proof/scenarios.ts`, a script
   on the many-workspace deployment. It runs scenarios 1 to 7: lost updates, mixed load against
   a serial replay, killing an api process, killing a machine process, restarting every
   process, a stop's time to the daemon, and the session list for 222 sessions. Scenarios 1, 2
   and 5 run on the self-hosted shape on SQLite too. After each scenario every api process is
   checked as in step 1.

   C2 and C3 keep fifty session chains in flight. Their hosted api fixtures set
   `PODIUM_WORKSPACE_HTTP_REQUESTS=50`, including C3's replacement api and C2's replay,
   so every chain can reach the write path even through one surviving api. This
   correctness workload has an explicit admission budget; other scenarios retain
   the production default of eight. HTTP refusals before tRPC are recorded with
   their actual status, error code and JSON body rather than a transform error.

   Scenario 1 offers twenty agent-state changes per second for sixty seconds, with the real
   daemon's sending shape: one batch in flight and only the newest waiting value per session.
   Every rename must survive, the newest state must be saved within the acknowledgment
   deadline, and no values may remain pending. The report records offered and coalesced
   changes, sent and saved values, maximum acknowledgment time and final drain time.

   ```bash
   PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \
     apps/server/src/test-support/api-process-proof/scenarios.ts all --out=/tmp/api-proof
   ```

   A single scenario is `scenarios.ts 4` (Postgres) or `scenarios.ts 1 --engine=sqlite`.

3. **C0's slow reader**, `test-support/api-process-proof/slow-reader.ts`. The production
   send pump runs in a separate TCP machine fixture process, and the deployment router sends
   its 50 MiB bootstrap to a raw client that reads at 100 KiB/s. It checks every chunk in
   order and no disconnect, and writes `slow-reader.json`. This isolates the transport;
   the fixture generates bootstrap data and runs no database or ClientMux. `--smoke` uses
   4 MiB at 512 KiB/s for diagnosis and marks that result outside the acceptance shape.


## The `@podium/server` lane is generated — regenerate it when you add a test

`@podium/server`'s `test` task is an aggregate over five independently cached shards
(`contracts`, `store`, `services`, `boundary`, `normalized-wire`) [POD-520]. Shard
membership AND the per-file Turbo input globs are **derived from the real import
closure**, so `apps/server/test-shards.json` and `apps/server/turbo.json` are generated
files: never hand-edit them, and never coarsen the globs to directories (that costs most
of the cache benefit). After adding, moving, or deleting any `apps/server` test file:

    bun scripts/server-test-shards.ts --write

`scripts/server-test-shards.test.ts` recomputes both files on every default run and fails
on any difference — including the inverse check that no `apps/server` file can change
without some shard's key noticing. It fails as a plain array diff, so a red naming server
test paths means the `--write` above, not a broken test.

Iterating on one shard: `bun run --cwd apps/server test:contracts` (likewise `test:store`,
`test:services`, `test:boundary`, `test:normalized-wire`; `test:unsharded` runs the old
whole-package shape).

Two mechanisms underneath that lane change how a server test behaves:

- **Store tests clone a pre-migrated database** [POD-523]. A globalSetup builds one schema
  image keyed by the migration manifest and every store test clones it, so a changed
  migration is a lane-level input that invalidates all five shards, not just `store`.
- **The `contracts` shard reuses one Vitest runner** [POD-527]: `isolate: false` for the
  files a static scan clears, the rest still forked, and an after-file leak guard that
  fails the offending file by name with the global/env key that moved. A contracts failure
  naming a moved key is that guard, not a flake. Do **not** stress reuse with a whole-shard
  `--sequence.shuffle.files`: it replaces Vitest's project-first sequencer, breaks the reuse
  chain, and exercises reuse *less* than the default order. Shuffle the reused project alone
  (`--project server:contracts:reused --sequence.shuffle.files`).

Measurements and rationale: [POD-520 cache shards](pod-520-server-test-cache-shards.md),
[POD-523 pre-migrated store fixture](pod-523-pre-migrated-store-fixture.md),
[POD-527 runner reuse](pod-527-runner-reuse.md).

## Two builds on one database

The schema window (POD-8484; `docs/agents/server-data.md`, "The schema window") has one test
per surface two consecutive builds share. Run the ones a change touches; a change to a surface's
shape (a new job kind, command kind, pipe field, wake-up signal, record kind) or to a migration's
class runs its test:

| Surface | Test | Lane |
|---|---|---|
| Schema floor, boot check, ledger class, migrate lock timeout (Postgres) | `apps/server/src/migrations/pg/runner.test.ts`, "the schema window" | `bun run test:lane -- server-store-pg apps/server/src/migrations/pg/runner.test.ts` |
| Schema floor (SQLite) | `apps/server/src/migrations/schema-window.test.ts` | `bun run test:file -- <path>` |
| Contract and data-migration marks | `scripts/audit-expand-only-migrations.test.ts`, and `bun run audit:expand-only --probe` | `bun run test:file -- <path>` |
| Job kinds | `apps/server/src/store/jobs.test.ts`, "two consecutive builds on one jobs table" | `bun run test:file -- <path>` (both engines) |
| Machine command kinds and bodies | `apps/server/src/modules/machine-commands/machine-commands.test.ts`, "two consecutive builds" | `bun run test:file -- <path>` |
| The pipe between processes | `apps/server/src/modules/machine-queries/pipe.test.ts`, "two consecutive builds" | `bun run test:file -- <path>` |
| Wake-up signals | `apps/server/src/store/wake-up-two-builds.test.ts` | `bun run test:file -- <path>` |
| Change-log record kinds and fields | `packages/sync/src/change-log.test.ts`, "rows written by the next build" | `bun run test:file -- <path>` |

`audit:expand-only` runs in CI (with `migration:check`), not in the lean gate; run it on a
migration change.

## Shared-host resource guard

The shared forked Vitest configuration defaults to at most two workers and keeps one worker available as the floor. This is the safe default for a shared development host, so a test run leaves headroom for the live Podium instance and other agent sessions. Set `PODIUM_TEST_WORKERS=<positive integer>` to choose another ceiling, or `PODIUM_TEST_WORKERS=auto` to restore Vitest's CPU-count default on a dedicated CI/test host. `fileParallelism` remains enabled.

Three admission classes, and the shape of each follows what it is protecting:

- Typecheck, related/changed probes, focused web/mobile/package tests, and direct package
  tests take one of a fixed number of **validation slots**, and are charged against a
  **memory budget**. They must never wait behind a heavyweight suite, so this is a counting
  semaphore rather than a lock: the point is to cap parallelism, not to serialize. The slot
  count is the smaller of half the host's cores and the budget divided by the cheapest run
  (floored, minimum one); `PODIUM_VALIDATION_SLOTS` sets it outright as a positive integer, or
  `off` on a dedicated host with nothing else to protect. The budget defaults to half the
  memory ceiling the process lives under — the tightest cgroup `memory.max` on its ancestry
  (a Podium session on a systemd host is inside `podium-sessions.slice`), else physical RAM —
  and `PODIUM_VALIDATION_BUDGET_MB` sets it outright. Each admitted run is charged its class's
  cost (a typecheck is one 1GB checker, a focused lane 1GB; see `VALIDATION_COST_MB`), and a
  run whose cost would push the live holders over the budget waits even when a slot file is
  free. So on an 8-core box with a 4GB slice the pool has four slots but admits two
  runs, not four. A run that finds no room **queues** and prints one line to
  stderr; it is never refused. The slots are files under
  `~/.cache/podium/<hostname>/validation-slots` (override with
  `PODIUM_VALIDATION_SLOT_DIR` for deliberate isolation), independent of task `TMPDIR`. The
  budget is per user and host — every worktree under `.claude/worktrees/*` competes for the same cores
  and therefore for the same slots. A slot whose holder process is gone, or whose lease
  expired, is reclaimed by the next run that wants it.
- Full package, integration, acceptance, E2E, browser, performance, agent-smoke,
  multi-instance, and full Bun lanes hold `test:heavy`.
- Watch holds only the singleton `validation:watch` lease and forces
  `PODIUM_TEST_WORKERS=1`; a second watcher is refused.

A slot is one worker: the pool sets `PODIUM_TEST_WORKERS=1` for a focused run whose caller did
not choose a limit, so a lane forks what it was charged for. A caller that sets the variable
(including `auto`) keeps its own value. A typecheck is not a vitest run and is left alone.

Batch, do not fan out: every vitest invocation against `apps/server` pays a fixed cost before
any test runs — transforming and importing the server graph — and holds its slot for the whole
run. Three `test:file` calls for three files pay that three times; one call naming all three
pays it once.

Both leases renew while their child runs, terminate the child if renewal fails, and release
only leases the invocation opened. `PODIUM_VALIDATION_RESOURCE_HELD` lets a child of a heavy
or watch wrapper reuse that one parent lease without reacquiring it. An intentionally
manual outer `test:heavy` remains caller-owned.

A hand-rolled Vitest or Playwright invocation that bypasses package scripts still skips the
heavy lease and can race other heavy work — and it shares the fixed default port 8799 with any other
Playwright run on the host (lease does not cover that). Prefer the package script when
you can. One-suite verification belongs on the lane (POD-536) so build, selection,
and exit status stay correct:

    bun run test:browser -- --suite <stem> --project=chromium-pixel

If you must bypass the lane, build first so webServer does not start against empty
dist (POD-535):

    bun scripts/browser-lane.ts --build-only
    bunx playwright test --config tests/e2e/playwright.config.ts --project=chromium-pixel <suite>

Use the equals form of `--project` (space form swallows the next arg). If dist is
missing, webServer fails fast with that build-only command rather than a deep
module-not-found.

The wrapper renews each 30-minute lease every 10 minutes while the child runs. If renewal
fails, it terminates the child rather than allowing an unbudgeted test to continue; an
interrupted process still has the 30-minute TTL as the recovery path.

Automatic heavy/watch lease acquisition is identity-gated on `PODIUM_SESSION_ID`, because the
advisory lock names its holder by session and cannot record one otherwise. CI and
other non-session runs retain the safe worker default but do not serialize against live sessions;
a dedicated host can opt out explicitly with `PODIUM_TEST_WORKERS=auto bun run test:full`.

**Validation slots are NOT identity-gated.** A slot's holder is a process on this machine, so it
needs no session to name it — and a run started from a bare shell burns exactly the same cores.
Every focused/typecheck run on the host is counted, session or no session.

A human running validation in a terminal without `PODIUM_SESSION_ID` therefore still queues for a
slot, but takes no automatic heavy budget lease and can still collide with an agent's heavy run.
On the shared host, run heavyweight validation from a Podium session or coordinate a manual
`test:heavy` hold.

### One lane at a time, inside your own session

Ordering is still yours to enforce. Run only the end-of-task gate selected above and, when a
concrete risk requires it, its one specialized lane—**one after another, each to completion**.
Do not background a lane and start the next (`&`, a second terminal, parallel tool calls), and
do not overlap typecheck with a test run.

Overlapping does not finish sooner on a host shared with a live Podium instance and every
other agent session; it multiplies the peak. The worker ceiling and the `test:heavy` lease
were both sized on the assumption that one session contributes one heavy run at a time, and
a CPU-starved run fails in timeout shapes that read like real regressions — costing a second
full run to disprove.

Never run two heavy things concurrently to save time. If a second heavy run genuinely has to
happen, submit it from another session and let `test:heavy` serialize it — it waits for the
lease and starts when the host is free, which is the outcome you wanted anyway.

## Selection caveats

`test:changed` and `test:related` are optional diagnostic tools, not required workflow steps.
They see only Vitest's import graph in the root `node` and `normalized-wire` projects; they do
not cover web/mobile package configs, process lanes, browser tests, or `bun:test`. They also
cannot discover a filesystem read. For example, changing `docs/TELEMETRY.md` does not select
`packages/telemetry/src/docs-drift.test.ts`; explicitly name that reader if its contract is the
thing being changed.

`test:affected` uses package ownership. It refuses uncovered runtime files rather than pretending
they are green, but that refusal is guidance to choose the relevant explicit lane—not an
instruction to run the full sweep. Inert prose such as ordinary Markdown, `LICENSE`, and `NOTICE`
is ignored. Its base is the closest merge base among the upstream, `origin/main`, and
`origin/project/*`; override with `--base=<ref>` when necessary.

Delivery changes must run driver conformance explicitly [POD-4387]. Focused lanes select only
the tests for files they changed, so `terminal-driver.conformance.test.ts` is in nobody's
changed set when delivery moves underneath it — which is how a `queued`-where-`accepted`-
belongs drift passed every per-lane gate. Touching any of `apps/daemon/src/runtime/terminal-driver.ts`,
`packages/agent-runtime/src/delivery-queue.ts`, `packages/agent-runtime/src/drivers/terminal/injection.ts`,
or `packages/agent-runtime/src/turns.ts` additionally requires:

    bun run test:file -- apps/daemon/src/runtime/terminal-driver.conformance.test.ts

`test:related`/`test:changed` do not satisfy this: they are optional diagnostics over the import
graph, not the contract gate. The corpus is the evidence legacy paths are safe to remove.

Always invoke Vitest through repository scripts. A hand-rolled invocation bypasses admission,
hermetic setup, lane exclusions, and exit-status safeguards.

## Invariants

- **No lane may pass empty** [POD-2728]: every explicit file list in this repository has
  to fail when it collects nothing, because a list that disagrees with the filesystem is
  a manifest bug, not a green. `scripts/test-configuration.test.ts` pins
  `passWithNoTests === false` on all five server shards and pins the lean gate's
  refusal-and-footer behaviour in `scripts/test-lean.ts`. The lean gate was the one
  exception until POD-2728; do not reintroduce `--passWithNoTests` there.
- **A gate reports what ran, not what it asked for** [POD-2728]: "empty" includes a run
  that collected every file and then executed nothing, which is what a `-t` filter that
  matches nothing produces — Vitest marks each such file `passed` and exits 0. Count
  executed assertions from the runner's own report; never let a scope list stand in for
  a result. The first fix for this issue got this wrong and printed a confident green
  over a run of zero tests.
- **Lane membership is guarded**: `scripts/test-configuration.test.ts` asserts the
  package-owned scopes, normalized-wire serialization, hermetic setup, worker caps,
  heavy-lane split, and package.json script shape. Every new package test needs a real
  config and matching Turbo task/input audit. If you add a test that spawns processes/PTYs/servers, name it so a lane pattern catches it
  (`*.integration.test.ts`, `*.pty.test.ts`, `*.smoke.test.ts`) or add it to the
  explicit lists in `vitest.integration.config.ts` (and its mirror exclusion in
  `vitest.unit.config.ts`).
- **Tmp hygiene**: never a bare `mkdtemp` without cleanup in tests. Per-run TMPDIR
- **Root exclusions remain load-bearing**: `vitest.unit.config.ts` still excludes
  integration/e2e/PTY/agent-smoke and named heavy suites, while normalized-wire remains
  a separate serialized project; package configs reuse that exclusion list.
  containment exists (`test-hermetic-env.ts`) but it is a backstop, not a license —
  pair every `mkdtempSync` with `rmSync(..., { recursive: true, force: true })` in
  an afterAll/finally.
- **Tests never inherit the hosting instance**: `test-hermetic-env.ts` scrubs the
  session relay vars AND the instance-identity vars (`PODIUM_INSTANCE`, port/agent-home
  overrides), so a suite launched from inside a live (possibly named) instance runs as a
  hermetic throwaway. For a live-like isolated deployment, use a named instance
  ([docs/agents/multi-instance.md](multi-instance.md)) instead of hand-rolled
  `PODIUM_PORT`/`PODIUM_STATE_DIR` overrides.
- **Tests never reach the real Podium Connect**: `test-hermetic-connect.ts` turns it off and
  replaces its address, in every test and its child processes. A test that builds a child
  environment without `PODIUM_*` spreads `TEST_CONNECT_ENV` into it; a test of Connect sets both
  variables to its own fake.
- **CI runs the oracle without its Bun group: unit + typecheck + integration + e2e +
  multi-instance** [POD-295]. CI installs with `--ignore-scripts`; real PTYs use Bun.Terminal and
  Podium builds its vendored podium-host with cargo, and the abduco attach client (kept only to
  adopt older sessions) with cc, on first use. Agent-smoke is NEVER in CI
  (it bills real LLM quota) and
  runs only on explicit request.
- **The oracle is the rewrite's behavioral contract** [POD-295]: `bun run oracle`
  runs all six lanes locally in one command (sequentially — the heavy lanes bind
  fixed ports). The lane set lives in `scripts/oracle.ts`; a drift guard in
  `scripts/test-configuration.test.ts` pins it against the CI matrix and the
  package.json scripts, so a lane cannot fall out of CI silently. The Bun group
  (`test:bun`) is the one lane CI does not run, so only the oracle runs all of it
  (POD-9249). The oracle is reserved for
  rewrite phase boundaries, release validation or explicit requests. Taking a merge lock
  does not require the oracle; choose the default or focused checks by the triggers above.
