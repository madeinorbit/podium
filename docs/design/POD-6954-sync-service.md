# POD-6954: The Sync service

Status: settled with the operator on 2026-12-02 in the Sync design talk (POD-7708, under POD-7368).
It fills in the Sync row of `POD-6954-runtime-design-3.md` and closes the first three open points
of its section 10. Nothing here is built except where a task is named.

Code facts are from `integrate/6951-cloud-hosting` at `52dd10685f`. Each is marked **read** (seen
in the code) or **believed** (inferred, not proven).

## 1. On one page

"Sync" in the code is two things. Only the second is the Sync service.

| Part | What it does | Where it runs |
|---|---|---|
| **The write half** | Every write, from a device or from the server, appends its change to the workspace's change log inside its own database transaction. | Shared code (`packages/sync`, the Authority) in whichever process writes: Application, Machine service, background worker. |
| **The read half, live** | Follows the change log and pushes each new change to every connected device that may see it. | **The Sync service.** |
| **The read half, history** | First load, catch-up after a break, paged reads. | The Application's processes (the `api` role), in a worker thread. |

So the Sync service is small: it holds device sockets, follows the log of the workspaces those
sockets belong to, filters each change per person and sends it. It never writes a record. It does
not know history: a device that is behind catches up by web request and then continues on the
socket.

## 2. Decisions

1. **Sync never writes.** Appending to the change log stays in each writer's transaction, as
   shared code. This is how the code works today (**read**: `Authority.commit`,
   `packages/sync/src/authority/authority.ts`; a transaction that changed a model row and did not
   append is refused by the database).
2. **Device writes go to the service that owns the record,** through the same write entry code
   (ADR 12 D2) in both services. Sync needs no change for this: the reply to a write carries the
   log number of the write, and the device treats the write as confirmed when its own copy has
   reached that number (**read**: `apps/server/src/modules/sync-write/entry.ts`, step 8). Hosting
   the write entry in the Machine service, and telling the device which service owns which
   command, belongs to the Machine service work, not to Sync.
3. **Two connections per device on hosted:** one to any Sync process for saved data, one to the
   workspace's Machine process for requests, terminals, live values and presence. Today one
   socket carries all of it (**read**: `apps/server/src/gateway/client-frame-routing.ts`). The
   second connection is the Machine service's to build. Self-hosted connects both to the one
   process.
4. **First load, catch-up and paged reads stay in the `api` role.** They are the web requests
   `/sync/bootstrap`, `/sync/delta` and `/sync/collections`, answered by a worker thread that the
   `api` role starts (**read**: `apps/server/src/sync/routes.ts`, `apps/server/src/server.ts`
   where `api.syncWorker` starts). No work. The talk first recommended moving them to Sync and
   changed its view: see section 6.
5. **Server code that must react to a change another service made** is not decided here. It is
   taken up with the Machine service. See section 5.
6. **A member's loss of access reaches every process by a signal that names the member.** New
   criterion 11 of POD-7288. See section 4.
7. **Sync is per workspace.** A socket, a log and a device copy belong to one workspace. Views
   across workspaces are the Application's, by web request, until a concrete screen needs them
   live.

No decision was needed for:

- **The signal channel.** One Postgres channel for all workspaces stays; a process drops the
  signals of workspaces it does not follow. Revisit when routing by workspace exists.
- **Several writers.** The log's order is safe for any number of writer processes: every write
  transaction first locks its workspace's `sync_feed` row and takes its numbers under that lock
  (**read**: `WORKSPACE_LOCK` in `apps/server/src/store/executor/pg-driver.ts`; ADR 13, ADR 14
  D4). Sync needs nothing from the Machine service's owner number: it reads what is committed.
- **Self-hosted.** Today one process: a change made in the same process is handed to the follower
  without reading it back (POD-7288). Under the committed design self-hosted splits into the same
  processes as hosted (operator, 2026-12-02), so Sync hears of every other process's writes
  through the local socket adapter POD-7704 builds, exactly as it does through Postgres on hosted.

## 3. What a Sync process holds

All of it can be rebuilt, so a restart costs each device a reconnect and a catch-up by position.

- Per socket: who the person is and their role, the member's access counter at connect
  (section 4), the position sent so far, and a send queue of at most 8 MiB (**read**:
  `apps/server/src/gateway/feed-serving.ts`).
- Per workspace with at least one socket on this process: one position in the log, and one
  subscription to the workspace's wake-up signal (POD-7288). A process holds nothing for a
  workspace it has no socket for.

No process owns a workspace's delivery. Any Sync process can serve any workspace.

## 4. Member access across processes (criterion 11 of POD-7288)

**The gap (read).** Disabling, enabling or removing a member, and changing a member's role, all go
through `UsersRepository.bumpAuthorization` (`apps/server/src/store/users.ts`). It raises the
member's `authzGeneration` in the transaction and, after the commit, calls listeners that live in
the same process (`onAccessChange`). One listener closes the member's open sockets or rewrites
the role they carry (`ClientMux.applyAccessChange`, `apps/server/src/gateway/client-mux.ts`,
wired in `apps/server/src/relay.ts`). A change made through another process never reaches that
listener, so the socket stays open with the old role.

The change log cannot carry this: a member change appends log rows only when it touches records
built from the member's row (machine access, session state), and a workspace may have none
(**read**: `apps/server/src/sync/record-sources.ts`). Criterion 7 of POD-7288 covers shares and
grants, which are log rows.

**The mechanism.**

1. A third wake-up signal, next to "new log rows" and "machine nudge" (POD-7688): **member access
   changed**, naming the workspace and the member. Sent after the commit of
   `bumpAuthorization`, as its own statement, like the other two.
2. Each connection remembers the member's `authzGeneration` as read when it was admitted.
3. On the signal, a process that holds a socket of that member in that workspace re-reads the
   member's row (role, disabled, generation) and does what the in-process listener does: close
   the sockets of a member who is disabled or gone, set the new role on the others. The signal is
   a hint; the row is the truth.
4. The wake-up poll (3 s) also reads, in one statement, the generations of the members this
   process holds sockets for, and treats a moved generation the same way. A lost signal is healed
   within the poll interval.

Cost: one signal kind with a member id in its payload, one small read per signal and per poll in
each process. No change to the log, the device protocol or the device.

**Criterion 11 (add to POD-7288).** Two server processes on one Postgres. A member disabled or
removed through process A has their socket on process B closed within the wake-up latency. A role
change through A becomes the role of the socket on B. With the signal dropped, both happen within
the poll interval. Self-hosted single process behaves as before. (Tests.)

**To check in that task.** A comment in `relay.ts` says "sign out everywhere" closes connections
on the same path, but `MemberAccessChange.reason` lists only disabled, enabled, role and removed.
The lane states how a sign-out everywhere reaches a socket on another process.

**Not in that task.** The second listener on the same event (stop the member's sessions, remove
their credentials) is Machine service work and stays in-process for now. The Machine service can
use the same signal later to end terminal access; not designed here.

## 5. Left for the Machine service work

- **Reactions across services.** Server code that reacts to a saved change hears only changes of
  its own process. One case **read**: `relay.ts` re-checks which waiting messages can be
  delivered when a session or issue record changes, on the bus event `oplog.appended`, which is
  emitted only for this process's commits (`apps/server/src/modules/funnel.ts`). Once the
  Application and the Machine service are separate processes, an issue change by the Application
  does not trigger it. Nothing breaks while they are one process. Two ways to solve it were
  named: the writer runs the follow-up itself or calls the other service (what Linear's API
  does), or the reacting service follows the log as Sync does. Not decided. The "draw the line"
  move should list every bus listener that crosses the line.
- **Live access re-check.** When someone's visibility changes, `FeedServing` asks the presence
  and topic code of the same process to re-check that socket's live subscriptions
  (`onVisibilityChanged`, wired in `relay.ts`). With two connections, the Machine service must
  learn of the change itself.
- **Revocation push** (POD-7341) was written for the earlier plan (a room and a call from Core).
  It needs a new brief under design 3.
- **Process roles.** `sync` in `packages/runtime/src/config.ts` means device sockets and machine
  connections. Under design 3 the machine connections move to the Machine service's role.
- **Which commands cross both domains** (bind a session to an issue, the dock shell, start work
  on an issue) is for the "draw the line" move.

## 6. Why history stays out of Sync

Linear runs the same shape, by its own account ("Scaling the Linear Sync Engine", talk by Tuomas
Artman). Writes go to a GraphQL API with no state and many copies; it saves the change and a
"sync action" row. A separate sync server reads the end of that table and pushes to the connected
clients that may see it. Catch-up was inside the sync server at first: a client back after a week
needed tens of thousands of changes, and the server paused everyone's live updates while it
served that one. They moved catch-up to the API, and later made first load and lazy loads a
streaming endpoint there. The sync server "doesn't know about history".

The reply to a Linear write carries `lastSyncId` and the client waits for the feed to reach it
(reverse-engineering write-up, github.com/wzhudev/reverse-linear-sync-engine, chapter 3,
"Executing transactions"). Our receipt does the same.

Neither source says how Linear ends the connection of a removed member. Joining or leaving a team
arrives as an entry in the log, which matches our shares.

## 7. What POD-7288 covers, and task changes

POD-7288 (Sync delivery by log tail) is the live read half of this file: a follower per process
and workspace, subscriptions that follow sockets, no owner, one order, delivery of writes made by
any process including one that holds no socket, a poll that heals a lost signal, rescoping on a
share or grant made by another process, an unchanged device protocol. Nothing in it contradicts
design 3.

| Task | Change |
|---|---|
| POD-7288 | Add build item and criterion 11 from section 4. Nothing else changes. |
| POD-7341 | New brief under design 3 (section 5). |
| "Draw the line" move | Also list the bus listeners and the commands that cross the line (section 5). |
| Machine service tasks | Host the write entry; second device connection; role for machine connections. |

No new Sync task is needed.

## 8. Corrections to other texts

- `POD-6954-runtime-design-3.md`, section 8, says the second connection per device falls away.
  That holds for the room of the earlier plan. Its own table in section 1 has two device
  connections on hosted, and decision 3 above keeps them.
- Same file, section 10: "where device writes are accepted" and "what Sync serves besides live
  changes" are answered by decisions 2 and 4.
- The write entry is a web request served by the `api` role. It was described as "Sync's write
  path"; the write funnel is used by every writer, not only by devices.

## 9. Observation, not decided

After each commit the writing process records whose access moved (`recordAccessMoves` in the
Authority) and keeps a mark of how far that is complete. A process that sees a gap in front of its
own batch, because another process wrote in between, re-reads that range from the log. This is
correct with several writers, and it means the same rows are evaluated more than once. Measure it
in the harness for several processes before changing anything.
