# Records and realtime: two systems, one seam

Status: DECIDED 2026-12-09 (POD-7368). Implementation tasks: see the cloud hosting epic, phase Decided.

Draft 1 was reviewed by two independent reviewers: a challenge against our own code (POD-8040)
and a comparison with similar systems (POD-8041). Both reports are attached to those issues;
section 11 lists what they changed. Code references are to `integrate/6951-cloud-hosting` at
`96ec94408d`.

## 1. The problem

Podium is two applications in one:

- A **traditional web application**: issues, sessions as things people create and organise,
  settings, messages. We chose a sync system for it (records, a change log, a replica on the
  client).
- A **realtime application**: machines run agents, and people watch them. Values arrive at
  machine rate: activity, context use, observation times, metrics, terminal bytes.

Where we had no rule for the second kind, machine-rate values ended up in synced records.

Measured on the operator's install (build of 2026-12-07, 222 live sessions, 24 hours):

| Share of all session record changes | What changed |
|---|---|
| 33% | Agent state observation fields only (`stateObservedAt`, `stateSource`, `stateConfidence`); median gap 6.7 s per working session |
| 32% | Last-active time; median gap 60 s (the throttle) |
| 13% | `draftUpdatedAt` |
| 12% | `queuedMessageCount` |
| about 1% | A real agent state change |

Session records are 86% of all change-log entries. Each entry carries the whole record (about
2 KB) and is delivered to every client of the workspace.

The design has two parts that can be judged and built separately:

- **Part A, stop the writes** (section 3). No new system. Removes about two thirds of session
  record changes.
- **Part B, saved readings** (sections 4 to 8). The server-side half of the live readings the
  client already has.

## 2. The rule

A piece of data has exactly one home. Ask in this order:

1. **Does a notification, a badge, a filter, a list order, sync membership or a durable server
   decision depend on it, for every item?** Then it is a **record**. If only part of it is
   depended on, that part is promoted to a record (rule 5).
2. **Is it a count or a function of records?** Then it is **derived** and stored nowhere.
3. **Would a copy be wrong when read tomorrow?** Then it is a **reading**.
   - Meaningless without its source connected (who holds the keyboard, machine metrics, machine
     online): **memory only**.
   - Otherwise: **saved**, as a last-known value that always carries its observation time and
     whether its source is connected (section 5).
4. **Rate is not a test.** Rate decides the throttle, not the home. A record field may change a
   few times per turn (ADR 15 D6); not at heartbeat rate.
5. **A record value with a fast part is split**: a coarse record field written on events that
   matter, and a fine reading for display. Kubernetes did this for nodes (status object and
   Lease, KEP-589); Home Assistant keeps `last_changed` apart from `last_reported`.

This amends ADR 12 D1 in one point. ADR 12's test stays ("would a saved copy still be right
when read offline tomorrow?"). What is new: the **server** may keep the last-known value of a
reading, and it is always delivered as last-known, never as current, once its source is gone
or it is too old.

| | Records | Readings |
|---|---|---|
| Server storage | Row plus change log; ordered; history | Newest value per key, or nothing. Never a log. |
| Client storage | Replica on disk; works offline | Memory, plus a cache of saved readings on disk shown only as last known |
| Delivery | Sync feed: every change, in order | Topic: current value on subscribe, newest wins, only to watchers |
| Hosted process | Sync service | The workspace's Machine service |

The realtime side also has **streams** (terminal bytes) and **ask and tell** (machine queries
and commands, POD-8009, POD-8010). They do not change here.

## 3. Part A: stop the writes

### 3.1 Agent state

> Sections 3.1 and 3.2 record the December 9 decision. On December 30,
> [POD-9385](POD-9385-agent-state.md) superseded both. Current state and activity
> are saved readings. A stop writes the final values once alongside the status.

- `stateConfidence` is read only by the daemon's own reducer (`packages/harness/src/observer.ts`).
  It stops leaving the machine.
- `stateObservedAt` has two readers off the machine, and both take the newest of it, the
  last-active time and `since` (`packages/model/src/predicates/agent-computing.ts:71-76` and its
  copy in `packages/client-graph/src/shared/session-facts.ts`). It stops leaving the machine as
  part of agent state; the daemon folds it into the activity time (3.2).
- `stateSource` stays in the record with the state word. The server decides on it: it becomes
  the source of a saved question to the user and drives its dedupe
  (`apps/server/src/modules/interactions/synthesis.ts:77`). It must arrive in the same value as
  the word.
- The daemon compares states without the two observation fields before it reports, and strips
  them from the report. (changed, see section 12)

There is **no observation reading**. The record (word, `since`, `stateSource`) is the one source
for client apps. This closes POD-7367. POD-8033 (report only on a real change, with a 5 minute
refresh) is the interim form; the refresh goes when 3.2 lands. (changed, see section 12)

### 3.2 Last-active time

`lastActiveAt` stays a record field. The server decides on it:

- which sessions a client app holds (`recent` and `noIssue` collections,
  `packages/model/src/records/declarations.ts:249-267`);
- unread, against `readAt` (`sessions/session-state/service.ts:501`,
  `packages/client-core/src/session-values.ts:96`);
- auto-archive (`issues/service/core.ts:509-540`);
- which parked session a mail wakes (`messages/service.ts:1842`).

What changes is **what writes it**: only events that matter. A start or stop, a change of the
state word, a person's input, a message. The 60 second heartbeat no longer writes the record.

The heartbeat feeds a reading instead (`session.activity`, part B): the newest of the last
output time and the last state observation. (changed, see section 12) It is used for the
"active 4 s ago" display and for "is the working state still confirmed".

- **Lists sort by the newer of the record time and the activity reading** (operator decision,
  2026-12-09). A session in a long turn stays at the top while it produces output.
  (changed, see section 12) The reading for every listed row comes from the activity feed (4.6);
  before it arrives and offline, the client's cached copy is used (section 7), then the record
  time.
- **Everything the server decides on reads the record time only**: sync membership, unread,
  auto-archive, mail routing. So these are the same on every client app and offline.
- **Unread gets better.** `values/unread.ts` already notes that the time "ticks every token".
- **"Confirmed computing"** reads the newest of `since`, the record time, and the last value of
  the activity reading. An unknown reading means "use the record times", not "not confirmed".
  The 15 minute rule lives in the one shared predicate.

Until the activity feed exists, the heartbeat keeps writing the record at a longer gap
(5 minutes), so part A does not wait for part B.

### 3.3 Not readings, separate fixes

- `queuedMessageCount` (12%): a count over saved queue rows. Derived; it should not ride the
  session record. Separate task.
- `draftUpdatedAt` (13%): draft typing. ADR 12 D1 already lists draft keystrokes as a live
  stream. Separate task.

## 4. Part B: saved readings

The name stays **live reading** (client) and **topic** (wire).

### 4.1 What becomes a saved reading

| Reading | Today |
|---|---|
| Busy, last output, fine activity time | Columns on `sessions`, hand-wired into `session.condition` (POD-7679) |
| Context use | Server memory only; lost on restart (`live-topics.ts:92-102`) |
| Terminal size | Stored column, in `session.terminalState` (changed, see section 12) |
| Machine last seen | To be checked |

Memory only, unchanged: keyboard holder, gated requests, Concertmaster label, machine metrics,
machine online, link kind and daemon readiness. A saved "online: true" would be false after a
crash.

**Last input and last human input** are a split case (rule 5). The server decides on them
(retiring an offer, `sessions/daemon-lifecycle.ts:693-698`; the offer shown in the record,
`sessions/records.ts:498-500`; stopping a quiet shell and freeing its worktree,
`sessions/stored-activity.ts:92-118`). A person's input is an event that matters and updates
the record. The conversion of terminal activity must keep each of these decisions on a saved,
exact value; its brief lists them one by one.

### 4.2 Declaration

A record declares its live readings next to its synced schema today
(`packages/model/src/records/declarations.ts`, `liveReadings`). A topic gains optional fields.
Sketch: (changed, see section 12)

```ts
liveReadings: {
  'session.activity': {
    schema: SessionActivityLive,
    saved: {
      table: 'session_activity',
      staleAfterMs: 15 * 60_000,
    },
    source: { report: 'sessionActivity', minGapMs: 60_000, atOnce: ['busy'] },
  },
}
```

- `saved` absent means memory only.
- `staleAfterMs`: after this age the value is delivered as last-known. (changed, see section 12)
- `source.minGapMs`: the daemon's smallest gap between reports of this kind.
  (changed, see section 12) It is the only throttle (section 4.4).
- `source.atOnce`: fields whose change is reported at once, whatever the gap.
  (changed, see section 12) A flip of `busy` must not wait behind a timestamp throttle.

### 4.3 Storage

Relational, like the rest of the application (operator decision): typed columns, no generic
key/value table.

- **One table per saved topic**: `session_activity`, `session_context_use`,
  `session_terminal_size`. (changed, see section 12) One row per record. Not one wide row per
  session: a wide row would be rewritten at the rate of its fastest topic.
- Columns: the record id (primary key, foreign key with cascade), the topic's fields as typed
  columns, `observed_at`. (changed, see section 12)
- Each saved topic declares a flat saved schema. Context use on the wire is a nested value with
  five states; only used, capacity, status and time are saved, not every branch as a nullable
  column.
- Sessions are tombstoned before they are deleted, so the cascade fires late.
  (changed, see section 12) Readers filter on the tombstone.
- Migrations are written by hand for both dialects, as today. (changed, see section 12) A test
  checks that each declaration and its table match.
- Never captured by the sync triggers. A lint keeps these tables out of the capture list and
  keeps new saved-reading columns off synced tables.
- A save does not take the workspace write lock of design 3: it orders against nothing. (changed, see section 12)
- Readings for a session that is not starting or live are dropped, as today
  (`daemon-lifecycle.ts:803-808`). (changed, see section 12)

### 4.4 Write path

Draft 1 claimed that a daemon restates its values on every reconnect. That is false: on a
reconnect with the same epoch the daemon deletes what the server confirmed
(`apps/daemon/src/db/machine-reports.ts:310-321`) and never resends an equal value. So the
server must not hold a value it has confirmed but not saved.

1. The daemon produces a value report: newest per key, an equal value sends nothing, the
   declared smallest gap, `atOnce` fields excepted.
2. The server process that holds the machine's connection applies the batch. It already runs
   one transaction per batch to record "saved through". The reading's row is upserted in that
   transaction, guarded by `WHERE observed_at < excluded.observed_at`, so a late or duplicate
   batch cannot write over a newer value. (changed, see section 12)
3. Then it confirms the batch, and pushes the value to current watchers.

There is no pending write on the server. A crash, a takeover and a rollout with two processes
need no special case; the report service's existing handling applies.

A value too fast for this (more than about one per 10 s per session) is not a saved reading.
(changed, see section 12) It goes as a memory-only live value. (changed, see section 12)

### 4.5 Read path and liveness

Every system compared pairs a last value with a liveness signal (AWS IoT shadow `connected`,
MQTT Last Will, Home Assistant "unavailable" against "unknown", the Kubernetes node controller).
Draft 1 had none.

- A reading is delivered in one of three states: **live**, **last known** (with its time), or
  **never**. The client type already has them: `Reading<T>` is `known` or `{known: false,
  last?}` (`packages/client-core/src/live/live-store.ts:45-57`).
- A saved reading is **live** only while its machine is connected and the value is younger than
  `staleAfterMs`. (changed, see section 12) Otherwise the subscriber gets it as last known.
- When a machine disconnects, its readings turn last-known in one step, from the machine's
  condition. No write per session.
- Server code reads a saved reading through one function that applies the same rule. It never
  reads the raw columns.
- ADR 15 D2 says the server runs no timer about a session; idle and hibernate timing move to
  the daemon. No table readers are built for work that is leaving the server.

### 4.6 The activity feed for lists

> From client wire version 9 this feed also carries public agent state and its
> liveness. For a live session use the feed's time. For a stopped session use
> its final activity time. The older maximum-of-two-times rule below is retired.

Sorting by the newer of record and reading needs the fine activity time for every row of a
list, not only for rows on screen. That is a whole-list delivery, and it is its own mechanism:
a topic today is one shared value per key (`apps/server/src/gateway/topic-routing.ts`).

This is the shape Discord and Slack use for "latest activity per channel": a snapshot for the
whole list on connect, then small changes, and a client cache for a fast start. (Discord:
initial state in the connect payload, reduced updates for servers the client is not looking
at. Slack: counts for all channels at boot. Stated partly from memory; see the POD-8041 report
for what was verified.)

- **Scope: running sessions only.** A session that is not starting or live has no reading newer
  than its record. The set is bounded by what runs, not by history (222 on the operator's
  install).
- **One feed per workspace**, filtered per subscriber by the record access check.
- **Snapshot, then batched changes** (about one batch per second, coalesced per session id).
  An entry is a session id, the fine activity time and busy. (changed, see section 12)
- **Removal is explicit**: an entry leaves when the session stops, is deleted, or the viewer
  loses access.
- **A position** on the feed, so a refused batch or a short reconnect resends only what
  changed, not the whole map.
- **Held while a list is mounted.** The sidebar is always mounted, so in practice every open
  client app holds it. The saving against sync is the entry size (tens of bytes against about
  2 KB), no change log, and no disk write per change.

Other readings (context use, terminal size) stay per record and are watched only where shown. (changed, see section 12)

## 5. Where the two systems meet

1. **Identity.** A reading is keyed by a record id.
2. **Access.** Decided from the records, by the check that decides whether the viewer may see
   the record. Open point: when access changes during a subscription, the process serving the
   topic must learn of it. (changed, see section 12) Today that is one process; on hosted the
   Machine service must be told (already listed as open in the Sync design, section 5).
   (changed, see section 12)
3. **Lifecycle.** Deleting the record deletes its readings (cascade). (changed, see section 12)
   A topic for a deleted record closes.
4. **Promotion.** An event that matters is written as a record change by the daemon's report
   (an `event` report or a state field). The server does not watch readings on a timer to
   promote them.
5. **Order between the two feeds.** A reading can arrive before its record or after its
   deletion. The client keeps a reading only for a record it holds.
6. **Client model.** One model object per record; a screen reads record fields and readings
   from the same object, and a reading always says whether it is known.

## 6. Processes

Design 3 already gives a client app two connections on hosted: the sync feed to the Sync
service and the live connection to its workspace's Machine service. Machines and watchers of
one workspace meet in that process. This is one of two accepted patterns (a process per group:
Figma, Slack channel servers, Discord guilds; the other is a broker with pub/sub). It fits
because the process exists.

Points this design adds to the Machine service talk (POD-7710):

- A routing step that finds the workspace's current Machine service; after a reconnect the
  client resubscribes and gets current values.
- A person in several workspaces holds one live connection per open workspace. A view across
  workspaces gets saved values by web request, not live readings.
- The client's connection condition is one state today (`live-store.ts:68-83`). With two
  connections it needs a rule per combination: sync up and live down means fresh records with
  last-known readings.
- Sign-out and member removal close both connections.
- Self-hosted relays both through the main process; the live protocol does not know which it
  talks to. (changed, see section 12)

Parts A and B do not wait for the Machine service: with one server process, that process holds
the machine connections and serves the topics. (changed, see section 12)

## 7. Client

Nothing new is needed for the split itself: the replica and model pool hold records, the
LiveStore holds readings, both declared once per record.

- The session model gets one derived "activity time": the newer of the record time and the
  reading's last value. The "most recent" pickers and sorters (about 60 call sites) read that.
- **A cache of saved readings on disk** (operator decision). It is a cache, as in Discord's
  and Slack's clients: it makes a cold start and an offline list look right at once, and the
  server's snapshot replaces it on connect. Nothing is decided from it.
  - A cached value is never `known`; it fills `last`. `Reading` gains the observation time of
    `last` (today it has only `since`).
  - A cached row exists only with its replica record and is deleted in the same transaction
    (deleted record, access removed, replica rebuilt).
  - It sits under the per-person storage root with the sign-out erase (POD-6908).
  - Written behind, in batches, not once per feed batch.
  - Times are shown from the cache; flags such as busy are not.
  - A live value always replaces the cached one.

## 8. Order of work

No legacy paths: each step moves a value completely; an old daemon is told to update.

Part A:
1. Agent state: stop sending `stateConfidence` and `stateObservedAt`; compare without them. (changed, see section 12)
2. Last-active: the record is written on events that matter; the heartbeat goes to a 5 minute
   gap until step 4.

Part B:
3. The declaration fields, the lint, the table test, the one read function with liveness.
4. Terminal activity moves onto it (`session_activity`), including the fine activity time.
5. The activity feed, the derived activity time on the client, and the client cache; the
   heartbeat stops writing the record.
6. Context use, then terminal size. (changed, see section 12)

Separate: `queuedMessageCount`, `draftUpdatedAt`.

## 9. Costs

- **A second home to explain.** The rule in section 2 must be written into ADR 12 with a lint.
- **Not in step with records.** A client can see a record and a slightly newer or older
  reading. Anything that must be exact is a record.
- **No history.** Past values of a reading cannot be inspected. An opt-in debug trace per topic,
  outside the database, can be added if needed.
- **Coarser list order.** A session in a long turn sorts by its last event, not its last output. (changed, see section 12)
- **Self-hosted SQLite** has one writer either way; the gain there is the change log and the
  client traffic, not fewer writes.

## 10. Operator decisions (2026-12-09)

1. Lists sort by the newer of the record time and the activity reading.
2. The client keeps a cache of saved readings on disk.
3. One table per saved topic with typed columns; no key/value table.
4. `lastActiveAt` stays a record field written on events; the heartbeat leaves the record.

## 11. What the reviews changed

| Draft 1 | Now | Why |
|---|---|---|
| `lastActiveAt` becomes a reading with a whole-list topic | Stays a record, written on events; the heartbeat is a reading | Sync membership, unread, auto-archive and mail routing depend on it |
| Observation fields become a reading | No observation reading; two fields stay on the machine, `stateSource` stays in the record | `stateSource` drives a saved decision; the others have no real reader |
| The server throttles the save in memory | Save in the batch transaction; the daemon's gap is the only throttle | A daemon does not restate on reconnect; a confirmed, unsaved value would be lost |
| Three-part test with write rate | Five rules; rate is not a test | Rate sorted the state word, keyboard holder and drafts wrongly; no compared system uses it |
| No liveness | Three states, `staleAfterMs`, machine connection (changed, see section 12) | A saved "busy" would survive a dead machine |
| Collection topic as an option on a topic | Its own mechanism, the activity feed, for running sessions only | Per viewer, needs removals and a position |
| One table per record kind | One table per saved topic | Wide-row rewrites |
| Server jobs read the tables | Not built | ADR 15 D2 moves those timers to the daemon |
| "Linear has no answer" | Removed | Linear has a non-persisted property kind (third-party write-up, delivery unverified) |

Not verified by the reviewers: Kafka compaction, Discord read states, Figma cursor handling,
how Linear delivers ephemeral properties, and the Postgres row-rewrite cost (stated from general
knowledge). Not checked: phone push notification rules beyond the client attention code.

## 12. Changed at briefing (POD-8043, reviewed in POD-8053)

These decisions supersede the marked passages above. Checked against the landed reports of
POD-8052, POD-8051, POD-8050 and POD-8045 on 2026-12-10; the remaining implementation tasks had
not landed a report. The storage and delivery differences below describe what POD-8050 built.

1. **Three fields excluded from comparison.** Agent state is compared without
   `stateConfidence`, `stateObservedAt` and `stateSource`: hook and poll can alternate while
   observing the same phase. Only the first two stay on the machine. The record's `stateSource`
   is the source at the last real change (POD-8052).

2. **The refresh goes with the fields.** The 5 minute agent-state refresh was deleted in
   POD-8052. Instead the daemon folds the observation time of a working or compacting agent into
   activity time, never for a replayed state. The last-active gap became 5 minutes in that same
   task; POD-8051 releases a waiting final value at stop, without waiting out the gap.

3. **Heartbeat names events.** It is the time of runtime events the daemon sends, with a gap in
   the sender, not a periodic heartbeat timer. No session timer or polling loop is added to the
   server to produce it.

4. **Report moved times too.** Terminal activity was reported only when a flag flipped. The
   activity-times task reports a flip and a submitted input at once, and a time that only moved
   at most once per 60 s. POD-8050 supplied storage and delivery; this reporting change remains
   POD-8054. The sender owns the gap; the saved-topic declaration names the report kind, and rate
   does not choose between saved and memory-only readings.

5. **No age rule yet.** There is no `staleAfterMs`: a reading reported on change does not age.
   Live means its machine is connected and its session runs on the reporting machine; otherwise
   it is last known. POD-8050 reads the machine-link row with the value, with the link holder's
   own connection taking precedence over its own row. An age rule comes with the first periodic
   source.

6. **Agent output is not activity time.** The fine activity time excludes raw terminal output
   of an agent. Working-state observations and meaningful runtime events advance it; a long
   working turn can still move in a list without a session-record write. Shell output keeps its
   terminal-activity meaning.

7. **Schema first.** Migrations start in `schema.ts` and are produced by the repository's
   scripts for both engines; a schema test ties each saved table to its declaration. POD-8050
   built `session_activity` with typed columns and a `(workspace_id, session_id)` primary key,
   without a foreign key. Purging the session explicitly deletes the reading; tombstone reads
   return no value.

8. **Access follows the records.** Access changes reach subscriptions through
   `TopicRouting.revalidateSubscribers`, driven by the member access follower; there is no
   `onVisibilityChanged`. The `api` and `machine` roles are separate processes: an api process
   has no resident session objects, terminals or daemon links. Requests read or write records,
   create a machine command or ask a machine query (POD-8153, POD-8102).

9. **Context use has two resolutions.** It keeps its rich live path. A coarse saved measurement
   is added beside it under rule 5, so the last observation survives a restart without replacing
   the open session's rich live value (POD-8046).

10. **Keep the final time.** When a session leaves the running set, its record takes its final
    activity time; a final value that arrives after the stop is still applied. POD-8051 already
    releases the waiting last-active report at stop. POD-8050 keeps a stopped session's saved
    reading as last known and reads its busy and active flags as false.

11. **Order within a reporting machine.** Its observation time is strictly increasing per key;
    only a later value from that machine replaces its row, while another machine's value
    replaces it regardless of clock order. Session times are merged by taking the later time.
    The server stores its own `saved_at`, and save and confirmation share the report batch's
    transaction, with no separate workspace-lock exemption. POD-8050 built cross-process delivery
    through `saved-reading` and `machine-link` wake-up signals: subscribers reread changed held
    keys, and all held keys on transport reconnect. It does not use a `saved_at` catch-up cursor
    or a machine clock to catch up processes; a lost signal is healed on reconnect or the key's
    next change.

12. **Input hides an offer durably.** "An offer is hidden once input followed it" decides sync
    membership. POD-8050 writes that fact once as `offers.input_seen_at`, on the offer row; it is
    not a reading. The hidden row remains until a turn retires it, and every record reader treats
    it as absent.

13. **Liveness travels in each feed entry.** The activity feed carries liveness per entry,
    beside the fine time and busy. The client does not infer an entry's liveness from its
    machine's condition. Last-known times may help order and display; last-known busy is not
    shown as current.

14. **Two things stay out.** Terminal size stays on its existing path: moving it is not needed
    for this design's write reduction. `queuedMessageCount` needs its own design for deriving
    and delivering a count from queue records, rather than a saved reading.
