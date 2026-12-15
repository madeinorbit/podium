# POD-8488: the multi-process load run

A 90-minute run of the hosted shape under realistic load: one hour of steady state, then a write
burst with the wake-up signal on and off, a rolling deploy of each pool, a `kill -9` of a machine
process and a Postgres restart. It measures capacity per workspace and sizes the hosted pools
before launch. Run on 2026-12-15 at `8dfd156288` (base `integrate/6951-cloud-hosting`
`78fc2c746d`). Time, statements and CPU only: no memory figure (operator decision).

## Summary

- **No confirmed write was lost** across the disruptions. The driver's ledger was read back from
  the database: 1,000 session names, 1,748 issues with their titles, 3,218 comments, 4,078
  prompts, 1,996 mails, 200 automations started, and 90,391 machine reports saved. 0 missing.
- **Every active workspace was served again** after every disruption: both machines linked,
  three client apps attached, three feeds open. It took 0.02 s after an api deploy, 2 s after a
  Sync deploy, 1 to 7 s after a machine deploy, and 7 s after a `kill -9`. The Postgres
  restart took 31.7 s from initiation to confirmed recovery, including detection and
  replacement of crashed processes.
- **Steady state, 50 active of 500 workspaces:** keystroke echo p50 6.3 / p95 24.6 / p99 184 ms;
  prompt accept to daemon receipt p50 190 / p95 507 ms; Sync delivery p50 5 / p95 13 / p99 35 ms
  from the api's answer. Each machine process carried 17 active workspaces at 43 % of a core.
  Postgres averaged 0.63 of a core and 1,760 statements a second.
- **Five findings filed.** A Postgres restart crashes most server processes (POD-8861). Every
  keystroke reads Postgres twice (POD-8862). Sync feeds miss about 0.5 % of changes (POD-8889).
  Keystrokes typed during a machine handover are lost (POD-8890). The job lag figure reads 56
  years for jobs due at once (POD-8891).
- **Recommended sizes:** 20 active workspaces per machine process (one dedicated vCPU), 500 feed
  sockets per Sync process, and 100 active workspaces per api process. **Postgres for 1,000
  active workspaces: 16 dedicated vCPUs behind PgBouncer.** The current `PS_5` (1/16 vCPU) is far
  short. The cost driver per workspace is its running sessions.

## How the run was made

**Command** (docs/agents/testing.md, "The many-workspace harness"):

```bash
PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \
  apps/server/src/test-support/many-workspaces/load.ts --out=/tmp/load-run
```

**Hardware.** One agent VM to itself: 16 × AMD EPYC 7351P cores, Linux, Bun 1.4.4. CPU
is split so that no part borrows from another: Postgres 0-3 (docker `--cpuset-cpus`), the
nine server processes 4-11, the harness (router and ten driver threads) 12-15 (`taskset`).
So **Postgres had 4 cores and the whole server fleet 8**.

**Postgres.** 17 (`postgres:17-bookworm`) in a container of its own, data on a disk volume
(not tmpfs, so commits pay their fsync), `shared_buffers=2GB`, `pg_stat_statements`,
`log_lock_waits` at `deadlock_timeout=200ms`. The processes tag their statements
(`PODIUM_DATABASE_QUERY_TAGS=1`), as hosted processes do.

**Processes.** 2 api, 3 machine, 2 Sync and 2 worker-only processes, with the test router in
front (`router.ts`: sticky per workspace for the machine pool, round robin for api, `/feed`
spread over Sync).

**Workspaces.** 500 provisioned; 50 active, 450 idle (provisioned, never visited). An active
workspace has:

- **two machines** (fake daemons with the production report sender), each holding **ten
  running sessions**: 20 sessions per workspace, 1,000 in all;
- **terminal output** for every session a client app has attached (a real daemon sends output
  only for watched sessions, POD-7760), at the rate of a recorded agent session
  (`load-trace.json`, below);
- **agent-state and activity reports** for all twenty sessions, as a daemon sends them: the agent
  state at each turn's start and end, the activity facts at those edges and at most once a
  minute while active, one batch in flight per machine;
- **three client apps**, each signed in on its own, with its `/client` socket and a feed kept
  as a client app keeps it (resume by position, heal over `/sync/delta`), each attached to and
  controlling one session and **typing** into it: lines of 15–50 keystrokes 120–280 ms apart,
  Enter, a pause of 8–25 s (about 1.4 keystrokes a second per client app);
- through the api pool: a **prompt** (`sessions.sendText`) about every 60 s and a **mail**
  (`messages.send`) about every 120 s to a running session, an **issue write** (create, title
  change or comment) about every 30 s and a **session rename** about every 60 s;
- **four one-off automations** due through the steady hour, each starting a session on a
  machine.

**The output rate** (`load-trace.json`, timing and sizes only): a Claude Code 2.1 TUI turn
(Sonnet 5.5) recorded with `script --log-timing` at 120×40: while the agent works it writes
11.9 times a second (spinner and status repaints, ~1.2 KB/s); an answer of 2,529 characters
rendered as 20,513 bytes (8.1 bytes a character); idle it writes nothing. Its timeline (busy
turns, assistant text sizes, tool calls) is that of a real 2.4-hour worker agent session
(a Podium issue agent's transcript, 2026-11), busy 99.9 % of the time. Each session starts at a
random point of the timeline. Mean ≈ 1.2 KB/s per attached session.

**Phases.** Setup, 2 min warm-up, **60 min steady state** (`pg_stat_statements` reset at its
start), then a 2 min write burst through the api pool (100 closed-loop writers: issue writes
and renames) with the wake-up signal on, then 2 min with it off (process-hooks.ts suppresses
wake-up sends and readers fall back to their polls), 1 min recovery, then the disruptions
with 2 min of settling after each: a **rolling deploy** of the api, Sync, worker and machine pools in turn
(a new process, then the old one stopped with SIGTERM and dropped from the router once gone),
a **`kill -9`** of the machine process holding the most active workspaces (then a replacement),
and a **Postgres restart** (`docker restart`: fast shutdown, every connection ends, as at a
failover). A process that exits on its own is started again, as the platform's restart policy
would, and recorded.

**What is timed.**

- *Keystroke echo*: client app sends a keystroke → machine process → daemon (which echoes it
  at once, as a terminal does) → machine process → the same client app.
- *Prompt / mail accept-to-daemon receipt*: the api's answer to `sessions.sendText` /
  `messages.send` → the daemon receives the `session.deliver` command.
- *Sync delivery*: the api's answer to a write → the change on each of the three client apps'
  feeds (also from the send). A write that a newer write to the same row replaced before every
  feed carried it is counted as superseded (feeds carry the newest value), not missing.
- *Automation*: due time → the daemon receives the `session.run` that starts it.
- *Job lag*: the jobs table's oldest due-and-unclaimed age per lane, from each process's
  `/version` runtime figures (POD-8485).
- *Event-loop delay p99* per process (`/version`, a histogram reset each minute), sampled every
  15 s; the driver threads' own loop delay is reported so a slow driver cannot pass for a slow
  server.
- *Statements a minute* per workspace: the operator route's `statementsLastMinute` summed over
  every process, each minute.
- *Postgres*: the container cgroup's CPU, `pg_stat_activity` connections and lock waiters
  (every second, those whose query touches `sync_feed`), `pg_stat_statements`, and the lock
  waits Postgres logged.
- *What each client app saw*: every socket close and its code, failed opens, feed resumes,
  reloads and heals, API errors, keystrokes not sent (not attached) or not echoed within 30 s.

**The ledger.** Every write the driver had confirmed is read back from the database at the end:
session names, issue titles and comment counts, each machine's saved report position
(`machine_report_heads.saved_through`), the `messages` row of every prompt and mail, and an
`automation_runs` row with outcome `spawned` for each automation due at least two minutes
before the run ended (all 200 scheduled for this run). The readback checks durable state at
the end of the run. For mutable names and titles, it accepts the last confirmed value or a
later attempted value that superseded it. Comments are checked by count per issue, and
machine reports by the saved position per machine.

## Steady state (60 minutes, 50 active and 450 idle workspaces)

What the driver produced in the hour: 760,333 keystrokes (4.2 a second per workspace), 659 MB of
terminal output in 6.45 million frames (1.2 KB/s and 11.9 frames a second per attached session),
59,600 machine reports, 3,010 prompts, 1,474 mails, 5,962 issue writes, 2,979 renames and 200
automations.

| Figure | p50 | p95 | p99 | max |
| --- | --- | --- | --- | --- |
| Keystroke echo (ms) | 6.3 | 24.6 | 184 | 3,637 |
| Prompt accept → daemon receipt (ms) | 190 | 507 | 1,535 | 2,979 |
| Mail accept → daemon receipt (ms) | 187 | 492 | 1,333 | 2,746 |
| Automation due → daemon `session.run` (ms) | 540 | 1,513 | 2,722 | 2,919 |
| Sync delivery, from the api's answer (ms) | 5 | 13 | 35 | 62,929 |
| Sync delivery, from the send (ms) | 64 | 156 | 404 | 62,991 |
| Api write, send → answer (ms) | 61 | 147 | 372 | 1,960 |
| Machine report batch, send → saved (ms) | 74 | 279 | 805 | 1,727 |

1.4 % of keystrokes took more than 100 ms to echo and 0.34 % more than a second, with no socket
closed. Each keystroke is authorized against Postgres before it reaches the daemon (POD-8862).
Sync delivery: 95 writes (214 feed deliveries, about 1 in 200) were never carried by one or more
open feeds within 60 s, and 27 deliveries took 5 to 63 s (POD-8889).

**Job lag** (oldest due and unclaimed row per kind, from each process's runtime figures, sampled
every 15 s): mean 0.3 to 1.7 s, max 5.5 s (`housekeeping.projector-lag`). By kind, mean / max:
`messages.deliver` 0.5 / 2.1 s, `sessions.queued-input` 0.6 / 1.9 s,
`housekeeping.automation-fires` 0.5 / 1.2 s, the prune kinds 0.5 / 1.0 s. `housekeeping.steward-poll`
read about 1.8 × 10¹² ms in 56 of 239 samples: rows due at once carry `due_at = 0` (POD-8891).

**Each process** (CPU in % of one core; event-loop delay p99 from the process's own histogram,
which is reset each minute; 239 samples):

| Process | CPU mean | CPU max | Loop p99 median (ms) | Loop p99 max (ms) |
| --- | --- | --- | --- | --- |
| machine-0 (17 active workspaces, 408 sessions) | 43.6 | 95.5 | 6.2 | 44.9 |
| machine-1 (17, 408) | 43.9 | 90.7 | 6.3 | 61.0 |
| machine-2 (16, 384) | 41.9 | 89.8 | 6.1 | 61.5 |
| api-3 | 13.9 | 48.2 | 7.0 | 34.8 |
| api-4 | 13.9 | 51.0 | 6.3 | 32.1 |
| sync-5 (75 feeds) | 5.6 | 13.9 | 2.3 | 24.3 |
| sync-6 (75 feeds) | 5.6 | 13.2 | 2.2 | 24.8 |
| worker-7 | 12.9 | 76.4 | 2.9 | 39.9 |
| worker-8 | 12.7 | 75.9 | 2.9 | 51.6 |

The sessions in memory include each workspace's four automation sessions. The harness itself
used 0.85 of a core. Its driver threads' loop delay p99 had a median of 1.7 ms and a max of 39 ms.

**Postgres** (4 cores):

| Figure | Value |
| --- | --- |
| CPU (container cgroup) | mean 63 % of one core, max 188 % |
| Statements a second | 1,759 |
| Commits a second | 825 |
| `NOTIFY` a second | 17.7 |
| Connections (9 processes) | mean 93, max 99; at most 12 active at once |
| Backends waiting on a lock whose query touches `sync_feed` | 2,040 waiter-seconds in the hour (0.57 on average, at most 9) |
| All lock waiters | 2,166 waiter-seconds |
| Lock waits over 200 ms (logged, whole run) | 688: 536 on `sync_feed`, 126 on a transaction id, 26 on `jobs`; acquired after p50 289 / p95 746 / max 2,126 ms |

**Statements a minute** (the operator route's `statementsLastMinute`, summed over every process,
for 60 minutes):

- **Per active workspace: 1,191** (max 2,088 in one minute).
- **Per idle workspace: 4.3** (max 48). All 450 idle workspaces had some: housekeeping jobs.
- Loop time per active workspace: 395 ms a minute.

These are workspace-attributed statements from the operator route. The Postgres total above
comes from the database-wide counter.

**Where the statements go** (`pg_stat_statements` over the hour):

| Statement | Calls | Total time | Mean |
| --- | --- | --- | --- |
| The write fence: `WITH locked AS (SELECT suspended_level FROM sync_feed WHERE workspace_id = $1 FOR UPDATE) …` | 112,568 | 1,613 s | 14.3 ms |
| The same fence with `live_epoch` (machine process writes) | 93,726 | 477 s | 5.1 ms |
| Job claim (`update jobs set due_at …, holder …`) | 71,915 | 118 s | 1.6 ms |
| Grants read (keystroke authorization) | 760,317 | 103 s | 0.14 ms |
| Machine row read (keystroke authorization) | 776,106 | 68 s | 0.09 ms |
| `podium_events` insert | 25,018 | 14 s | 0.57 ms |

Two statements per keystroke, about 512 a minute per active workspace, are **43 % of the
statements attributed to active workspaces**. They make up about 6 % of statement time.
The `sync_feed` fence is 85 % of statement time. Each write transaction of a workspace takes
that row lock, so a workspace's writes run one at a time (docs/workspace-write-lock.md).
The active workspaces here averaged about 16 commits a second. The fence statement timing
includes time waiting to acquire the lock. A throughput cap would require measuring lock hold time.

## Write throughput with the wake-up signal on and off

For 120 s per arm, 100 closed-loop writers (issue writes and renames) ran through the api pool
on top of the steady load. In the off arm, the harness dropped 20,219 wake-up sends at the
transport. Readers relied on their polls (5 s for wake-ups, 3 s for the job runner). The
database-wide sampled rate of statements calling `pg_notify` was 3.1/s during that phase.

| Figure | Signal on | Signal off |
| --- | --- | --- |
| Confirmed writes a second | **114.6** | **133.4** |
| Failed burst writes | 0 | 0 |
| Write send → answer p50 / p95 (ms) | 857 / 1,258 | 742 / 1,092 |
| Sync delivery from the answer p50 / p95 (ms) | 7 / 21 | 2,717 / 4,873 |
| Prompt accept → daemon receipt p50 / p95 (ms) | 1,256 / 1,854 | 3,369 / 5,905 |
| Keystroke echo p50 / p95 / p99 (ms) | 9.7 / 47 / 101 | 6.5 / 42 / 82 |
| Postgres CPU (% of a core) / statements a second | 217 / 8,778 | 172 / 7,703 |
| `NOTIFY` a second | 101 | 3 |
| api CPU (each of 2) | 96 % | 97 % |
| machine CPU (mean of 3) / Sync CPU (each of 2) | 71 % / 34 % | 54 % / 7 % |

In both arms the ceiling was the **two api processes**, which were saturated. Postgres was not:
it used about half of its 4 cores. Turning the signal off raises throughput by 16 %, because
nothing is sent and nothing reads after a wake-up. The price is delivery latency: Sync deliveries
and prompts wait for the next poll, seconds instead of milliseconds. So the signal is worth
keeping. The ledger found no missing confirmed writes for the run.

## The disruptions, and what each client app saw

Every phase lasted until 2 minutes after its last step. The client view counts aggregate socket,
feed and API events across the 50 workspaces' 150 simulated client apps and 100 simulated machines.

| Disruption | Steps | All served again | What the client apps saw |
| --- | --- | --- | --- |
| **Rolling deploy, api** | each: new process up in 1.8–2.0 s, old one stopped in 0.4 s | 9–20 ms after old process stopped | Connections stayed open and all 472 API calls succeeded. Echo p99 27 ms. |
| **Rolling deploy, Sync** | stop 10.0 s each (drain) | 2.0 s | 188 feed closes `1012 service_restart`, all 188 resumed by position (`feedResume`, no full reload) and healed over `/sync/delta`. 80 dials refused `503 server_stopping` meanwhile (the test router drops a process only once it has exited), retried. Sync p99 518 ms, max 3.1 s. No keystroke lost. |
| **Rolling deploy, worker** | stop 0.2–0.3 s | 4 ms | Connections stayed open and all 470 API calls succeeded. Job lag max 1.0 s. |
| **Rolling deploy, machine** | stop 0.5–5.5 s each | 1.0–7.0 s | 153 client and 102 machine closes `4503 workspace_moved`, every one redialled and served by the new holder. **141 keystrokes lost** (sent, never echoed) and 748 not sent while detached (POD-8890). Echo p99 1.4 s. Prompt p99 5.4 s. No api failure. |
| **`kill -9` of a machine process** (17 active workspaces on it) | then a replacement | 7.0 s | 51 client and 34 machine closes `1006`, all back on another process. **21 keystrokes lost**, 229 not sent. Echo p99 365 ms. No api failure, no ledger loss. |
| **Postgres restart** (fast shutdown, 4.3 s) | 5 of 9 processes crashed (1 api, 2 Sync, 2 machine) and were started again (POD-8861) | 31.7 s from restart initiation, including 10.0 s after the replacement processes were routed back in | 150 client, 150 feed and 100 machine closes `1006`. 900 failed opens (`502 upstream_unreachable`) and 3,105 failed feed dials while the crashed processes were down. 52 api calls failed during the phase. Feeds resumed by position and healed (159 heals). **214 keystrokes lost**, 5,808 not sent. Prompt p95 16.7 s, max 30 s. Sync p95 10.3 s. No ledger loss. |

The missed Sync deliveries tracked in POD-8889 also occurred during each disruption phase.
The driver counted 27 during the api deploy, 8 during the Sync deploy, 5 during the worker
deploy, 12 during the machine deploy, 10 around the machine kill, and 14 around the Postgres
restart. These are counts of deliveries to individual feeds.

The Postgres restart crashed 7 of 9, 5 of 9, 4 of 9 and 5 of 9 processes in four runs. The
first smoke recorded no process crashes. The cause is an uncaught `TypeError` in postgres.js
3.4.7 `nextWrite` after a connection closes (POD-8861). The harness waited 10 s after the database restarted
before replacing the crashed processes. Once the router included their replacements, every
active workspace was served within about 10 s. Without process replacement, the run's second
smoke stayed down. PlanetScale documents that connections drop on both ports during a
Postgres failover (podium-cloud `docs/planetscale-postgres.md`).

## Recommended sizes

Every figure below assumes the active workspace of this run: two machines, 20 running sessions
busy nearly all the time, 3 attached and streaming, 3 people typing, and the write rates above.
That is a heavy workspace, so treat the sizes as conservative. Idle workspaces do not load a
machine process at all.

- **Workspaces per machine process: 20 active** on one dedicated (performance) vCPU, with a hard
  cap of 25. At 17 active, a machine process averaged 43 % of a core. Its busiest 15 s reached
  90–96 %, and its loop delay p99 stayed at 6 ms median and 61 ms max. At 20 the mean is about
  51 % and the peaks reach a full core. Beyond 25 the peaks would hold the loop past 100 ms, which
  shows directly in keystroke echo. Shared-CPU machines (a fraction of a vCPU guaranteed) are
  not suitable for this pool. Place and drain by the process's `liveWorkspaces` and loop delay
  (`/version` `process.load`).
- **Sockets per Sync process: 500 feed sockets** on one vCPU. 75 feeds cost 5.6 % of a core at
  steady state (about 0.075 % each), so 500 is about 37 %. The burst raised Sync CPU about
  6-fold (34 % for 75 feeds), which 500 feeds can absorb only when not every workspace bursts at
  once. Sync work is per change × feed, so fewer feeds are needed per process if workspaces write
  more. A Sync deploy drains for 10 s per process.
- **Api processes: 1 per 100 active workspaces**, at least 2. At steady state the pool cost
  0.56 % of a core per active workspace. Under the burst, each api process saturated at about
  57 confirmed writes a second, so size the pool for peak write rate, not for the workspace
  count.
- **Worker processes: 2** (for continuity across a deploy) up to about 1,000 workspaces. 500
  workspaces cost 26 % of a core in total, and job lag stayed under 6 s.
- **Postgres for 1,000 active workspaces: 16 dedicated vCPUs, behind PgBouncer.** Scaled linearly
  from 50 active workspaces, 1,000 need about 12.6 cores of Postgres CPU on average, 35,000
  statements a second and 16,500 commits a second. 16 vCPUs keep the mean near 80 %. Bursts like
  the one above add about 1.5 cores per 115 writes a second. Connections run about 11 per server
  process. At these sizes 1,000 active workspaces need about 50 machine, 10 api, 6 Sync and 2–4
  worker processes, around 750 connections, so the pooled port (6432) is required. The
  `sync_feed` lock waits are per workspace and do not grow with the workspace count. Fixing
  POD-8862 removes about 43 % of the statements attributed to active workspaces and about
  6 % of statement time. The estimated core count is driven primarily by the remaining work.
  Commit volume needs fast, durable disks. Disk I/O was outside the run's measurements.
  At the measured CPU rate, the configured `PS_5` (1/16 vCPU, podium-cloud `infra/platform.ts`) would
  saturate before about 5 active workspaces.

## Cost per workspace (for the billing plan, POD-8430)

Per active workspace-hour at this load:

| Resource | Use |
| --- | --- |
| Machine process CPU | 0.025 vCPU-hours (2.5 % of a core) |
| Postgres CPU and activity | 0.013 vCPU-hours, 71,000 workspace-attributed statements, 59,000 commits |
| Api CPU | 0.006 vCPU-hours |
| Sync CPU | 0.002 vCPU-hours (3 feeds) |
| Worker CPU | about 0.001 vCPU-hours |

**The cost driver per workspace is its running sessions.** Each running session sends machine
reports, and when a client app watches it, a stream of terminal output. Together these drive
the machine process, by far the largest CPU share. Typing (two statements a keystroke until
POD-8862) and api writes drive Postgres. Managed Postgres vCPUs cost several times compute
vCPUs, so the Postgres share likely dominates the bill. An idle workspace costs no machine-process
time and 4.3 statements a minute. So bill by session-hours or active workspace-hours, not by
provisioned workspaces.

## Failures seen, and where each is filed or explained

| What | Where |
| --- | --- |
| A Postgres restart crashes 4–7 of 9 server processes (postgres.js `nextWrite` on a closed socket) | **POD-8861** (under POD-7696) |
| Every keystroke reads grants and the machine row; echo depends on database latency | **POD-8862** (under POD-7824) |
| About 0.5 % of changes never reach some open feeds within 60 s, and some arrive up to 63 s late | **POD-8889** (under POD-7696) |
| Keystrokes typed during a machine handover are lost (141 per machine-pool deploy, 21 per kill, 214 per Postgres restart) | **POD-8890** (under POD-7696) |
| Job lag reads about 1.8 × 10¹² ms for rows due at once (`due_at = 0`) | **POD-8891** (under POD-7696) |
| 52 api calls failed during the Postgres restart | The phase included a 4.3 s Postgres restart and the crash and replacement of one api process. The driver recorded errors for these calls. The ledger found no missing confirmed writes. |
| 80 feed dials refused `503 server_stopping` during the Sync deploy | Explained: the test router keeps a stopping process in its pool until it exits. Each dial was retried on the other process within the 2 s it took to serve every feed. |
| 900 failed opens and 3,105 failed feed dials at the Postgres restart | Explained by POD-8861: the crashed processes were unreachable until started again. |
| 4503 and 1006 closes in the machine disruptions | Expected: the workspace moved, or its process died. Every one was redialled and served. |
| The keystroke echo p99 of 184 ms at steady state, with outliers to 3.6 s | POD-8862 (database reads on the echo path). The driver's own loop p99 was 1.7 ms median and 39 ms max, so it is not the driver. |

Two harness defects that the smokes found were fixed in this branch. A client app that lost its
socket during a reattach never reopened (driver.ts, `scheduleReopen`). The run's figures were
computed from memory and overflowed the stack on a million samples; `raw.json` is now written
first, and `--summarize=<out>` computes the figures again from it.

## Reproducing it

On an agent VM with 16 cores, docker and the repository's toolchain, holding the VM's lane lock:

```bash
PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \
  apps/server/src/test-support/many-workspaces/load.ts --out=/tmp/load-run
```

It takes about 1 h 30 min, prints `PASS`/`FAIL`, `MARK` and `NUMBER` lines, and writes
`<out>/raw.json` (29 MB) and `<out>/result.json`. It removes its Postgres container and volume
at the end. The options are in docs/agents/testing.md, "The many-workspace harness".
