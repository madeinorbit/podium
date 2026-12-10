# POD-6954: Multi-process server runtime — design

SUPERSEDED IN PART on 2026-12-02 by `POD-6954-runtime-design-3.md`: the rule "Core keeps nothing in
memory that matters; the room keeps nothing durable", sections 4.1 to 4.6 and the tasks cut from
them no longer apply. Section 4.7 (background work) and the database decisions stay.

Status: draft for operator approval, 2026-11-20. Code facts are from `dev/mw` at `7b0c48a61b`.
Nothing here is implemented. Paths are relative to `apps/server/src` unless they start with
`apps/`, `packages/` or `docs/`.

Lines marked **Decided** were settled with the operator in the design talk of 2026-11-20.
Lines marked **My call** are the author's choices and are open to correction.

## 0. The design on one page

Podium is two systems in one application: a sync system (records, an ordered log, replicas on
every device) and a real-time system (terminals, streams, live readings) where latency decides.
They want opposite things, so they get separate channels.

- **The rule. Core keeps nothing in memory that matters; the room keeps nothing durable.**
  (Decided.)
- **Core is a pool of identical processes.** Any process serves any request, any sync socket and
  any daemon. Postgres is the only authority. No process owns a workspace: no lease, no
  handover, a restart costs a reconnect.
- **The daemon is a sync peer.** A command to a machine is a durable operation row that the
  daemon follows with a cursor; its results and observations are idempotent writes,
  acknowledged after commit. The daemon has no database access and exposes no API: it dials
  out and speaks our protocol. (Decided.)
- **The room is the one meeting point for live traffic**, one per workspace. Clients and
  daemons connect to it with short-lived signed grants from Core. It carries terminal bytes,
  streams, live readings, presence and direct asks to a machine, derives the session and
  machine readings, and holds the keyboard lease. It has no database. (Decided: grants only.)
- **Large bytes go over HTTP and object storage**, never through either socket.
- **Background work is rows with a due time**, claimed by any process with a guarded update.
  No timers per workspace.
- **Coalescing moves to the source.** A value that changes fast and still belongs in the log
  (last active time, draft checkpoint) is coalesced by the daemon or device that produces it,
  not in Core's memory.
- **Usage is assembled in the background** from per-turn token facts and read on request.
  Quota stays a live reading. (Decided.)
- **Transcripts get two stores with different lifetimes:** a chat copy of parsed items (long
  lived; serves history, server features, usage and later search) and a resume state (the raw
  native file, one current copy per session, only while the session can be resumed; upload is
  configurable). The raw-file lake that keeps everything forever goes away. (Decided: server
  copy, configurable resume upload, search deferred to a separate indexer.)
- **One binary, several roles.** Self-hosted runs every role in one process on SQLite. Hosted
  runs a pool per role.

## 1. Intent

Hosted is the primary way Podium will run (operator, 2026-11-16 and 2026-11-20): many
workspaces on a pool of stateless server processes over one Postgres. The data phase (POD-6953)
made the store multi-tenant. This phase makes the server runtime match.

**Goals**

- Any Core process can serve any workspace; adding processes adds capacity.
- A deploy or a crash of any process loses no data and needs no handover.
- Keystroke latency does not depend on the database, on sync fan-out or on Core's load.
- The open-source core is the multi-tenant server. Self-hosted is the same code in one process.

**Non-goals**

- Billing, plans, cloud agent machines, the hosted edition's operations (POD-6955, POD-6956).
- Transcript search. It needs a separate indexer that reads the chat copy out of band and is
  deferred (Decided).
- Direct device-to-daemon connections. A later optimisation, with the room as fallback.

**Anti-goals** (failure even if it works)

- A workspace pinned to one process for its durable state.
- A message bus that carries terminal bytes or entity truth.
- Domain logic that only ships inside daemons, where upgrades are slow, when it could run in
  the room.
- A second source of truth beside the database.

## 2. Constraints from earlier decisions

- **ADR 12 D1 (data homes).** Synced records hold lasting state; the LiveStore holds
  conditions (readings that go stale by themselves) and is never saved; streams are
  subscriptions; one-off answers are request answers. This design changes no home except
  usage (4.9), which moves from a live reading to history read on request, the home ADR 12
  already gives usage history.
- **ADR 13.** The workspace is the partition. No request parameter selects a workspace; the
  server binds it from trusted routing plus verified membership.
- **ADR 14.** One writer per workspace by locking the `sync_feed` row; Postgres upgrades are a
  deploy step. The epic's rule for the later in-process backend (sub-epic map, POD-6969) is
  that Postgres use stays inside a small plain subset: no stored procedures, no extensions.
  `LISTEN`/`NOTIFY` is outside that subset, which is one more reason the wake-up sits behind
  an interface with polling underneath (4.2).
- **ADR 7.** The wire is already classified per message into entity, command, live and bulk
  (`packages/protocol/src/messages/message-class.ts`). Appendix A assigns every type to a
  channel of this design.
- **`docs/agents/server-data.md`.** The database is the only source of truth; no table copies
  in memory.
- **Self-hosted keeps working** from one process, SQLite and a local state directory.

## 3. Approaches

1. **One owner process per workspace for everything** (lease, fencing, handover; the per-tenant
   container proposal in `docs/cloud/multitenant-cloudflare-architecture.md` is the same
   shape). Closest to today's code, where one service graph hangs off one store. Rejected:
   heavy work and keystrokes share one event loop, every deploy is a mass handover, and one
   busy workspace cannot spread.
2. **Stateless processes with a bus for everything.** Rejected: a third stateful system, and
   terminal bytes put constant load on it.
3. **The operator's architecture document, options 0 to 3** (one server per tenant; everything
   through a realtime process with RPC to Core; shared database with a writing realtime
   process; two daemon links with one client socket). Rejected for the reasons given in the
   design talk: the latency-critical process either carries sync fan-out, or needs database
   credentials and a seat next to Postgres, or mixes a sync delta with keystrokes on one
   socket.
4. **Option 4 of that document, finished** (chosen). Core plus sync on one side, a narrow live
   room on the other. Two changes to the document's version, both because hosted now starts
   on Postgres: Core is stateless from day one (its sockets hold only a cursor), and the
   daemon's control link is the sync protocol, not an in-memory request and reply socket.

Prior art: Linear for the durable side (mutations in, an ordered log out, catch up by cursor);
Figma's multiplayer and Cloudflare Durable Objects for the room; Graphile Worker, pg-boss, Oban
and River for jobs in the database.

## 4. The design

### 4.1 Roles

| Role | Does | State it may hold |
|---|---|---|
| `api` | HTTP: commands, queries, bootstrap, pages, grants, agent CLI calls | none |
| `sync` | Client sync sockets and daemon durable links: tails the log, pushes deltas and operations, takes daemon facts | a cursor and scope per socket |
| `worker` | Claims and runs job rows | none |
| `room` | Live sockets of clients and daemons per workspace | sockets, bounded buffers, readings, presence, keyboard lease |
| `migrate` | Applies database upgrades at deploy | none |

`api`, `sync` and `worker` together are **Core**. All roles are in one binary; the composition
root chooses which run. Self-hosted runs all of them in one process. Hosted runs Core as one
pool (the three roles may be split later, when measured) and `room` as its own pool.

### 4.2 Core and the durable channel

**Binding.** Every HTTP request and socket is bound to one workspace at the edge of Core: the
client's selector (already sent: header, socket query, `/w/<slug>`) names the workspace, the
verified sign-in names the account, and the membership row authorizes. The bound workspace
selects `StoreDatabase.workspace(id)`; a request never names a workspace again. Detail is
POD-6960's.

**No per-workspace objects that outlive a request.** A request builds what it needs from the
store, runs its transaction and ends. Today's per-workspace service graph (`SessionRegistry`)
is replaced by request-scoped services over the store and by job rows. This is the largest
change in existing code: nothing correct may depend on an in-memory session, machine or
settings object. Read caches are allowed only as declared caches keyed by workspace and
version.

**Client sync.** Unchanged in protocol: bootstrap and pages over HTTP, deltas over the sync
socket, catch-up by cursor. What changes is the delivery: a `sync` process holds, for each
workspace with at least one socket on it, the last delivered sequence, and on a wake-up reads
the log rows after it and pushes them through each socket's scope. Per-workspace write
serialisation (ADR 14 D4) keeps the sequence gap-free and in commit order, so "rows after my
cursor" is complete.

**Wake-up.** The code depends on one interface: "tell me when workspace W has new log rows".

- Self-hosted: an in-process event after commit.
- Hosted: Postgres `LISTEN`/`NOTIFY` on one dedicated connection per process (a pooler in
  transaction mode cannot carry `LISTEN`), with the notify sent after the write transaction
  commits, not inside it. A commit that contains `NOTIFY` takes a global lock, which
  serialises such commits under load.
- Safety net in both: a poll every few seconds for workspaces with open sockets. The signal
  carries no data; a lost one only delays delivery until the poll.
- Later, if measured: a broker or a log reader behind the same interface.

### 4.3 The daemon as a sync peer

The daemon holds one durable link to Core (a socket to any `sync` process) and one live link
to its workspace's room.

**Down: operations.** A command that must happen once is an operation row: workspace, target
machine, kind, payload, operation id, state. The daemon follows its machine's operations with
a cursor, exactly as a client follows a feed. Today's effect records (ADR 12 D5) are the same
idea and become the general mechanism. Latency is commit plus wake-up plus push, tens of
milliseconds.

- **Sequence.** (My call.) Each machine has its own operation sequence, allocated in the
  workspace's write transaction under the `sync_feed` lock, so it is gap-free and in commit
  order like the feed's.
- **No request waits for a machine.** (My call.) A command returns when its operation is
  accepted. The outcome is the operation record's status, which reaches devices through sync
  (ADR 12 D5: the status follows the effect). Server work that needs an operation's result (a
  completion on a machine's login, a model probe) is a job that is re-scheduled by the
  transaction that commits the result fact.
- **Delivery class per kind.** (My call; ADR 3 D4 already has the distinction.) `queued`:
  waits for an offline machine up to a deadline the kind declares, then fails with a stated
  reason (spawn, a prompt sent to a queue, clone, credential install). `now`: accepted only
  while the machine's lease is held and dropped if not delivered within seconds (kill,
  interrupt, daemon log level, anything whose late arrival is wrong). An operation can be
  cancelled while undelivered.

**Up: facts.** The daemon reports results and observations as idempotent writes with a stable
id (operation id, report id, item id). Core acknowledges after commit. The daemon keeps a fact
until it is acknowledged. This already exists for runtime events ("retained until their durable
server commit") and becomes the rule for every durable fact.

**Proactive facts instead of asks.** Facts the server needs for its own work are reported
before anyone asks: inventory, home directory, repository origins, harness versions, finished
transcript items, token use per turn. The server reads its tables.

**Coalescing at the source.** Today session activity is held in server memory and flushed to
the row and the log every 12 seconds (`modules/sessions/lifecycle.ts:316`,
`publishedLastActiveAt` in `store/sessions.ts`). Core can no longer hold it. The producer
coalesces:

| Value | Producer | Rule |
|---|---|---|
| Last active time | daemon | on real events, at most once every few seconds |
| Agent state (working, waiting, idle) | daemon | each transition once |
| Context use | daemon | at turn end |
| Conversation summary (last message time, count) | daemon | at turn end |
| Draft checkpoint | the typing device | when typing pauses, on blur and on send |

**Machine connectivity.** "Online" for durable decisions (can this start be delivered now) is a
lease row per machine, renewed by the `sync` process that holds the daemon's durable link and
expired by time. Only transitions are written to the log: "online" by the process that takes
the lease, "offline" by that process on a clean disconnect and otherwise by a job that finds
the expired lease. "Online" as shown on screen is the
room's reading of the daemon's live link (4.4). A session start waits for both links: bind on
the durable link, stream on the live link.

**Agent CLI calls** (`podium issue …` inside a session) are plain HTTP from the daemon to
`api` with the agent's credential. The agent relay frames go away.

**Additions from the second review (2026-11-20).**

- **Exactly once on the machine.** The daemon persists its operation cursor and each
  operation id before it executes. A crash between executing and reporting yields the result
  "outcome unknown" for that operation, never a second execution; the kind declares what the
  server does with an unknown outcome.
- **Bounded wait, as the one exception to "no request waits".** An HTTP command may wait a
  few seconds for its operation's result row, woken by the wake-up interface and holding no
  transaction, and then returns the result or "accepted, still running". Compound commands
  (worktree, then spawn, then prompt) are a chain of operations driven by jobs, not one long
  request.
- **Lease fencing.** The machine lease has a generation. "Offline" is written only by the
  holder of the current generation or by the expiry job, and every expiry comparison uses the
  database clock, so a late write from a process that lost the link cannot mark a connected
  machine offline.
- **Keep the workspace lock short.** Machine leases and job leases live in tables outside the
  feed and are written without the `sync_feed` lock. The daemon batches the coalesced values
  of all its sessions into one fact per interval, so a hundred sessions cost one commit, not a
  hundred. Job handlers do slow work outside a transaction and commit in one short one.
- **One frame stays as it is: the daemon update notice and grant.** A daemon below the floor
  version cannot follow operations, so it could never be told to update. The legacy update
  frames are exempt from conversion permanently.
- **Self-hosted only kinds** (server move, endpoint change, dev artifact probe) keep a direct
  in-process request path; they exist only where server and daemon link share one process.

### 4.4 The room

**Unit: one room per workspace.** (My call.) A client is in one workspace per tab, so it holds
one live socket. A daemon enrolled in two workspaces holds one live socket per workspace,
matching its two machine rows. The alternative, a room per machine, gives a daemon exactly one
socket but makes a client hold one per machine it looks at.

**Routing.** A room is found by workspace id (consistent hashing at the load balancer, or the
platform's own room primitive). Two nodes briefly believing they host the same room costs
streams that do not meet until a reconnect; it cannot corrupt anything, because the room holds
no authority. This is why affinity is cheap here.

**What the room holds and does**

- Sockets and bounded send buffers; no silent loss of terminal bytes (a gap forces a replay or
  a snapshot).
- Terminal fan-out and the attach snapshot (today's `PictureCache`).
- The keyboard lease and viewport arbitration.
- Presence rooms.
- Topics: subscription counts, demand signals to daemons (start or stop producing), rate
  limits, and the readings themselves.
- **Derivation of session and machine readings** from daemon frames: `session.condition`,
  `session.terminalState`, `machine.condition`; the live reply preview (`turnPreview`, folded
  today in `modules/sessions/turn-preview.ts`) and assistant activity (`headlessActivity`),
  both from the daemon's fine events.
- **Draft keystrokes.** The room sequences a session draft's revisions between the typing
  devices and the daemon's scraped composer, echoes them, and sends the daemon the text to
  inject. The lasting checkpoint is written to Core by whoever typed: the device, or the
  daemon for text typed in the terminal. This is today's server code moved into the room
  process, not new logic in the daemon. (My call: daemons upgrade slowly; the room upgrades
  with us.)
- Policies that depend on who is watching: session priority, parking an idle terminal,
  reclaiming attachments.
- Direct asks to a machine (4.6), as request and reply between two sockets of the room.
- An HTTP face for file assets a browser loads by URL, forwarded to the daemon in the room.

**What the room never does:** read or write the database, decide entity truth, or keep
anything that must survive its restart.

**The live socket is open whenever the app is in the foreground**, because session and machine
readings arrive on it. Each subscription is on demand, as the LiveStore already does per
reading.

**Core does not read live traffic.** Values Core takes from the stream today (title, model,
mode, colour, the scraped native draft) arrive on the durable link, coalesced.

**Core does not read from the room.** It has one narrow, signed, fire-and-forget call into
it, for revocations and account events (see the additions below).

**Additions from the second review (2026-11-20).**

- **The room does not produce readings for sessions no connected daemon holds.** Today a
  stopped or parked session answers from its row (stored size, last input, status, exit code:
  `modules/sessions/live-topics.ts:14-20,96-112`), and a machine's reading carries its last
  seen time. Those values are lasting state and live in the synced record, written on
  transitions. The device merges record and live reading; the room publishes only for sessions
  and machines that are live in it.
- **Gaps in terminal output must be detectable.** Today daemon frames carry no offset, the
  server assigns the sequence, and the daemon replays nothing (a redraw is a picture request).
  The daemon stamps each output frame with an absolute byte offset per binding generation;
  the room asks for a picture on a mismatch; picture requests after a room restart are rate
  limited so they do not arrive for every watched session at once.
- **Routing changes must move everyone.** A change in the routing only moves new connections,
  so a daemon's long-lived socket could stay on the old node while clients land on the new
  one. Grants carry a routing epoch; a node that is no longer the target for a workspace
  closes that workspace's sockets with "moved", and a daemon reconnects when its refreshed
  grant names a new epoch.
- **One narrow call from Core to the room exists after all:** signed, fire-and-forget,
  addressed by workspace. It carries revocations (4.5) and account events. Core still never
  reads from the room.

### 4.5 Grants

Core issues short-lived signed grants; the room verifies them with Core's public key and calls
nobody. (Decided: grants only.)

- **Client grant:** workspace, member, role, and the sessions and machines the member may
  watch or use, with the allowed actions (view, use, manage) and, for direct asks, the allowed
  roots per machine. A screen asks for one grant for what it shows; a worklist of 200 sessions
  is one grant with 200 ids. (My call:) lifetime five minutes, refreshed at half time while
  the screen is open.
- **Daemon grant:** workspace and machine, issued on the durable link, one hour, refreshed at
  half time. A daemon whose durable link drops keeps its live link until the grant runs out.
- **Outages.** Open streams survive a Core or database outage for the rest of their grant: up
  to five minutes for a viewer, up to an hour for a daemon. A longer outage ends viewing; the
  agents keep running on their machines. Longer grants trade revocation speed for outage
  tolerance (6.2).
- **Enforcement on open streams,** not only at the handshake: a subscription ends when its
  grant expires without a refresh.
- **Revocation** is as fast as the client grant lifetime. A push from Core to the room is not built
  until a requirement appears.
- **The daemon is the last check:** it fences input by binding generation and refuses a direct
  ask outside the roots it has registered.

**Additions from the second review (2026-11-20).** A five-minute bearer grant would have made
revocation slower than today, where a rights change revalidates live rooms at once, and it
would now cover keyboard input and file reads.

- **Revocation is pushed.** When membership, a session grant or a machine enrolment changes,
  Core calls the room (4.4) with the member or machine and the room ends the affected
  subscriptions and input at once. Grant expiry remains the backstop if the push is lost.
- **Shorter life for power.** `view` scopes live five minutes; `use` and `manage` scopes about
  one minute.
- **Bound to the connection.** A grant names the workspace as its audience and a key the
  connection proves it holds, so a leaked grant or asset URL cannot be replayed on another
  connection or workspace. Asset URLs are single-purpose and expire in seconds.
- **The daemon verifies the member's grant itself.** The room forwards the signed grant with
  each direct ask and each control request; the daemon checks signature, scope and expiry. A
  compromised room node then cannot read files or type on the machines it hosts.
- **Login scope.** A grant also lists the provider logins whose quota the member may see
  (4.8).
- **Fresh ids.** A session created after a grant was issued needs a new grant before it can be
  attached; the client asks for a delta grant as part of opening the session, and that request
  counts in the spawn-to-attach latency budget.
- **Replacing scopes on an open socket:** a refreshed grant replaces the socket's scopes
  whole; subscriptions outside the new scopes end.

### 4.6 Request and reply with a machine

Today the server proxies and validates about 100 request and reply kinds over the daemon's
socket, correlated in memory (the kinds live in `modules/machines/rpc.ts`; `modules/daemon-request.ts` correlates
them). Each gets one home:

| Kind of ask | Home | Examples |
|---|---|---|
| Must happen once | operation row, result as a fact | spawn, kill, send prompt, answer, configure, clone, credentials, file write, shipping, approvals, update grant |
| Server needs it for its own work | proactive fact, else an operation with a result | inventory, origins, model probe, server-side completion on a machine's login, assistant turns, a session snapshot after a stream gap, a server-driven clone |
| A person wants an answer now, nothing changes | direct ask through the room | browse folders, list a directory, read a file, changed files, GitHub lists, transcript pages from the machine |
| Large bytes | object storage | uploads, handoff packages, resume state |
| Acts on the server's own install | self-hosted only | server move, endpoint change, dev artifact probe |

A wire type that serves both a person and the server (`githubCliRequest`,
`runtimeSnapshotRequest`) splits by caller: the person's read is a direct ask, the server's is
an operation. The server's roughly twenty transcript-tail readers (`relay.ts`,
`modules/superagent/service.ts`, `server.ts`) read the chat copy (4.10) instead of asking the
machine.

For direct asks the server is no longer in the path, so its checks move: the grant states what
the member may touch on that machine, and the daemon enforces it. (My call: Core is not a room
peer. No case found so far needs a streamed immediate answer for Core itself.)

**Addition from the second review.** One of today's server checks cannot move into a grant:
for a file read inside a session, the server computes the allowed path from the session's
transcript (`modules/machines/rpc.ts:1807`) and the daemon trusts it
(`apps/daemon/src/file-access.ts:29`). The daemon computes it from its own copy of the
transcript instead; until it does, session-scoped file reads stay mediated by Core as
operations.

### 4.7 Background work

A job is a row: workspace, kind, key, due time, lease holder, lease expiry, attempt.

- **Claim:** one guarded update, "set the lease to me where the row is due and its lease is
  empty or expired"; the database lets exactly one process win. The effects runner's claim
  (`store/effects.ts:340`) is the same technique in a simpler form, a guarded update from
  `pending` to `running` with no due time or lease; the job table adds those. It works on
  SQLite. (My call:
  guarded update everywhere; `FOR UPDATE SKIP LOCKED` only as a measured optimisation on
  Postgres.)
- **Crash:** the lease expires and another process claims. Handlers are safe to run twice.
- **Finish:** the handler's writes and the row's removal or re-schedule share one transaction.
- **Recurring work** is one row per workspace and kind with its next due time. A workspace
  nobody is connected to costs nothing until a row is due.
- **Replaces:** the janitor's twelve jobs and its global lease, the localhost maintenance
  route, the effects sweep that treats rows it does not hold as crashed, the per-registry
  timers (about twenty), and boot recovery per workspace.
- **Telegram:** one long poll per bot token is one leased job; webhooks later.

**Additions from the second review.**

- Jobs are claimed with jitter and, when measured, partitioned by a hash of the workspace so
  all workers do not race for the same rows.
- The poll fallback of 4.2 is one batched read of feed heads per process, not one query per
  workspace; it needs an entry in the cross-workspace allowlist.
- A notify sent after commit still commits by itself under the same global notify lock;
  batching several workspaces into one notify per tick is the first mitigation to measure.
- Fan-out reads the new rows once per workspace per wake-up and scopes them per socket in
  memory, as the in-process broadcast does today.

### 4.8 Live readings, placed

| Topic | Today's producer | New producer | Channel |
|---|---|---|---|
| `session.condition` | server | room, from daemon frames | live |
| `session.terminalState` | server | room | live |
| `machine.condition` | server | room, from the daemon's live link | live |
| `machine.metrics`, `machine.processes`, `checkout.changed` | daemon | daemon | live |
| `account.quota` | server sampler over daemons | each daemon publishes, on demand, the plan windows of the logins it holds; the room fans a machine's reading out to the members whose grant covers that machine's logins | live |
| `account.usage` | server, transcript scan while watched | removed as a topic (4.9) | durable, on request |
| `account.events`: open URL and its result | server relays the daemon | daemon | live |
| `account.events`: attention | server | derived on the device from the synced agent state (my call; else the narrow publish of 6.2) | durable |
| `account.events`: relocation, log level | server | self-hosted and operator tools (6.2) | — |

Quota stays a condition (ADR 12 D1): "used up until 15:00" ends by itself, and a saved copy is
wrong exactly when it cannot be refreshed. Quota history (the chart) is separate, lasting
data: the daemon reports a sample as a fact at most every 15 minutes while it is sampling
anyway, into the existing history table.

**Addition from the second review: pushes to closed apps.** ntfy and Telegram pushes are sent
by Core only when no window is visible (`modules/notify/service.ts:359`); visibility moves to
the room, and a device cannot raise attention while its app is closed. The push stays a Core
job triggered by the agent-state fact. Suppression uses a short presence lease per member,
"a window is open", renewed by the device over HTTP while visible and kept outside the feed
(my call; the alternative is to drop the suppression).

### 4.9 Usage

(Decided.) The daemon reports token use per finished turn as a durable fact of its own. It
does not depend on the transcript proposal of 4.10, which is on hold. A job rolls the facts into hourly buckets per account. The
usage screen reads the buckets on request. No transcript scan on demand, and it works with the
machine offline. Cost uses the same facts.

### 4.10 Transcripts

**ON HOLD (operator, 2026-11-20).** The transcript changes are to be discussed again before
anything is built. This section records the proposal as it stood; it is not approved. Work
that depends on it (4.9 usage as written, the server's transcript readers, the lake's
retirement) waits with it.

**Measured** (appendix B): the raw native files are two to three times larger than what a chat
shows; the rest is second copies of the same content and logged requests. No server feature
needs raw bytes; all of them parse items first.

**Chat copy.** (Decided: keep a server copy; my call on shape and retention.)

- The daemon parses its harness's transcript and sends each finished item once, with a stable
  id and sequence, as a durable fact. Items carry text, tool calls, tool results, reasoning
  where the harness exposes it, and token use.
- Storage is an append-only log per conversation in two tiers: Postgres holds one index row
  per item (conversation, sequence, id, kind, time, token use) and the open tail's bodies for
  fast tail reads; object storage holds closed, compressed segments of a few megabytes under
  the workspace prefix.
- A single tool result is capped; the remainder stays on the machine and is fetched by direct
  ask.
- Everything is kept by default. The retention limit is a workspace admin setting, as is
  deletion. Storage cost is not a reason for plan tiers: a year of chat content for the
  heaviest measured user is about 8.5 GB compressed.
- It serves: chat history with the machine offline, older versions after a harness replaced
  its file, the assistant's and agents' transcript tools, recaps, answer delivery, interaction
  menus, the credential-switch tail, usage and cost, export and deletion, and later the search
  indexer.

**Resume state.** (Decided: configurable.)

- A harness resumes only from its own native file. Parsed items cannot rebuild it.
- One current copy of the native file per session in object storage, replaced as it grows,
  deleted a grace period (30 days, my call) after the session is archived.
- One workspace setting, with a per-machine override: `off` (never leaves the machine);
  `on move and for hosted machines` (default); `continuous` (survives the loss of any
  machine).
- Session handoff uses it in place of today's chunked machine-to-machine copy.

**What goes away:** the raw-file lake (`packages/sync/src/mirror.ts`, `lake-parted.ts`, the
mirror read frames, the lake conversion), and the server's in-memory transcript buffer as a
source of history.

**The cost of this choice:** the daemon parses. A harness format change needs a daemon update,
where today it needs a server update. The parsers already live in `packages/harness` and run
in both places.

### 4.11 Bulk

Uploads, artifacts, handoff packages, resume state and chat-copy segments go over HTTP to
object storage with signed URLs from Core, under the workspace prefix (POD-6963, nearly done).
Nothing large crosses the sync socket or the room, except terminal output, which is the room's
purpose.

### 4.12 Self-hosted

One process runs `api`, `sync`, `worker` and `room` over SQLite and a local blob store. The
wake-up is an in-process event, grants are still issued and verified (same code, same key),
and the daemon still holds two links, both to the same process. Operations, jobs and the chat
copy use the same tables. A self-hosted install that has a machine of its own keeps it
(POD-7225 makes it optional).

### 4.13 Failure behaviour

| Failure | Effect |
|---|---|
| A Core process stops | Its sockets reconnect to any other process and resume by cursor. Leased jobs are re-claimed after expiry. Open terminals are unaffected. |
| All of Core stops | Saved data stays visible on devices. Commands, sync and new grants pause. Live streams continue until their grants expire. |
| A room node stops | Clients and daemons reconnect; terminals repair by replay or snapshot from the daemon. Commands and durable facts are unaffected. An accepted prompt is never re-run. |
| Postgres unavailable | No durable acceptance; daemons keep unacknowledged facts and resend. Live streams continue until grants expire. |
| A wake-up is lost | Delivery waits for the next signal or the poll. |
| A daemon's durable link drops | Operations wait as rows; the machine's lease expires and it reads as offline for new starts. |
| A daemon's live link drops | The room marks the machine unreachable for viewers; durable work continues. |

## 5. What this does to the planned work

The five sub-epics were cut before this design. Proposed re-cut; nothing below is filed.

| Existing | Becomes |
|---|---|
| POD-6960 Workspace context and authorization | Binding at Core's edge, the hosted switch, the host-local trust paths; plus grants (issue, verify, scopes) |
| POD-6961 Workspace placement and routing | No durable placement any more. Becomes the room: process, routing by workspace, moved derivations and policies, the two client and two daemon links, connection readings for two links |
| POD-6962 Fleet-safe background work | The job table and claim; janitor, effects sweep, timers and boot recovery turned into jobs; the wake-up interface |
| POD-6963 Shared user file storage | Unchanged; the lake part is superseded by 4.10 |
| POD-6974 Server state directory files | Unchanged |
| POD-7218 Server-side machine access | In flight; a precondition |

New work packages:

1. **Stateless Core:** remove the per-workspace service graph and every correctness dependency
   on in-memory session, machine and settings objects. The largest item; needs a census first.
2. **Operations and facts:** the daemon's durable link as a feed of operations and idempotent
   facts with acknowledgement after commit; the machine lease; conversion of the
   request-and-reply kinds per 4.6 (appendix A).
3. **Coalescing at the source** (4.3 table).
4. **Usage from turn facts** (4.9).
5. **Transcript chat copy and resume state; lake retirement** (4.10).

Suggested order: 1's census and POD-6960 binding first; then 2 with POD-6962; then 5's chat
copy, because the server's transcript readers must move to it before 1 can finish; then the
room (POD-6961) with grants; 3 and 4 alongside once 2 exists.

## 6. Left open

### 6.1 To the builders

- The exact operation and job table shapes, and whether operations reuse the effect tables.
- Room routing mechanics on the chosen platform, and the room's attach-snapshot format.
- Grant encoding, key rotation, and the refresh cadence.
- Chat-copy segment size and the tool-result cap (measure).
- Which of the three Core roles are split into their own pools, and when (measure).

### 6.2 For the operator, later

- Whether Core gets the one narrow "publish an event to an account" call to the room
  (log-level tool, attention), or attention is derived on the device and the tool is dropped
  on hosted.
- The default retention limit, if any, and whether a plan tier ever uses it.
- Grant lifetimes: five minutes for viewers and one hour for daemons are the author's
  starting values. Shorter revokes faster; longer survives longer outages.
- Old daemons. The author's call is a floor version and no long-lived second path: each
  conversion of 4.6 ships with the daemon version that speaks it, hosted refuses older
  daemons with an "update" notice, and self-hosted updates its daemons with the server as
  today. Keeping today's in-memory request path alive for old daemons would contradict 4.2.

## 7. Risks

- **The in-memory session world is deep.** 183 `Map` and `Set` fields across `modules/`
  (counted in the POD-6959 design, section 2.8, on branch
  `issue/6959-workspace-partitioned-data-model`), a 5,734-line composition root, and residency logic. Work package 1 is
  where the estimate can be most wrong.
- **Operation latency for prompts.** Tens of milliseconds are added to "send". Measure before
  converting the send path; it is the one command people feel.
- **Version skew.** Daemons on user machines upgrade slowly. The design assumes a floor
  version per conversion (6.2); if that is not acceptable, work package 1 grows by the old
  path it must keep.
- **Two links to keep in step.** Bind on the durable link, stream on the live link; a session
  must not accept input before both exist.
- **Grant size and refresh load** for large worklists.
- **`NOTIFY` under write load.** The interface is swappable for this reason; measure early.
- **Daemon-side parsing** moves harness format risk to daemon releases (4.10).

## Appendix A. Every wire message, placed

D = durable channel (HTTP and sync socket for clients; the durable link for daemons).
L = live room. B = bulk. S = self-hosted only. — = goes away.

**Server to client**

- D: `feedDelta`, `feedRescope`, `feedResyncRequired`, `feedResume`. (`metadataDelta` leaves
  with the old wire.)
- L: `attached`, `terminalOutcome`, `outputFrame`, `transcriptDelta`, `controllerChanged`,
  `geometry`, `agentExit`, `sessionDraftChanged`, `headlessActivity`, `turnPreview`,
  `sessionOpenUrl`, `sessionOpenUrlResult`, `presenceRoomState`, `presenceRoomDelta`,
  `presenceRoomClosed`, `topicSnapshot`, `topicUpdate`, `topicEvent`, `topicClosed`.
  (`hostMetricsChanged` is already replaced by a topic.)
- Both connections: `welcome`, `pong`.
- 4.8 and 6.2: `attentionEvent`, `setLogLevel`. S: `serverRelocation`.

**Client to server**

- Both connections: `hello`, `ping`.
- L: `attach`, `detach`, `input`, `resize`, `requestControl`, `viewportRequest`,
  `redrawRequest`, `tabRelease`, `presence`, `viewState`, `transcriptSubscribe`,
  `transcriptUnsubscribe` (live lines; history comes from the chat copy over HTTP),
  `sessionOpenUrlCallback`, `sessionOpenUrlDismiss`, `presenceSubscribe`,
  `presenceUnsubscribe`, `presenceUpdate`, `topicSubscribe`, `topicUnsubscribe`.
- L for keystrokes, D for the checkpoint: `setSessionDraft`, `draftEdit`.

**Server to daemon**

- D as operations: `spawn`, `reattach`, `kill`, `stealWriter`, `sessionBindingRetire`,
  `sessionAccessRefresh`, `credentialExportRequest`, `credentialInstallRequest`,
  `credentialRemoveRequest`, `oauthLoopbackRequest`, `oauthLoopbackCancel`,
  `homeEnsureRequest`, `homeRemoveRequest`, `conversationPrepareRequest`, `repoOpRequest`,
  `dirOpRequest`, `fileWriteRequest`, `handoffExportRequest`, `handoffImportRequest`,
  `handoffBindingFinalizeRequest`, `workspaceExportRequest`, `workspaceImportRequest`,
  `workspaceCleanRequest`, `harnessExecRequest`, `headlessTurnRequest`, `headlessInterrupt`,
  `headlessBind`, `modelProbeRequest`, `updateGrant`, `approvalExecRequest`,
  `shippingJobRequest`, `shippingEvidenceRequest`, `shippingRepairApplyRequest`,
  `runtimeStageAttachmentRequest`, `runtimeSendRequest`, `runtimeDurableSendRequest`,
  `runtimeInterruptRequest`, `runtimeAnswerRequest`, `runtimeLifecycleRequest`,
  `runtimeDraftRequest`, `runtimeConfigureRequest`, `setDaemonLogLevel` (class `now`),
  `codexCompleteRequest`, `scanRequest`, `scanReposRequest`; and the server's own uses of
  `githubCliRequest` and `runtimeSnapshotRequest`.
- D as acknowledgements: `agentObservationAck`, `agentObservationRebindAck`,
  `sessionResumeRefAck`, `sessionResumeRefConflict`, `runtimeEventAck`,
  `runtimeQueueDrainAbandonedAck`, `headlessTurnAck`.
- L: `input`, `resize`, `redraw`, `runtimeWatch`, `topicWatch`, `draftTarget`,
  `sessionPriority`, `closeClientTerminal`, `reclaimAttachments`, `sessionOpenUrlCallback`,
  `sessionOpenUrlDismiss`.
- L as direct asks from a person: `browseDirsRequest`, `dirListRequest`, `fileReadRequest`,
  `fileAssetRequest`, `githubCliRequest`, `runtimeSnapshotRequest`, `runtimeHistoryRequest`,
  and `transcriptRead` for the remainder of a capped tool result. The server's own
  `transcriptRead` callers read the chat copy.
- B: `imageUploadRequest`, `handoffChunkReadRequest`, `handoffImportChunk`.
- —: `agentRelayResult` (agent CLI calls become HTTP), `usageRequest` (4.9),
  `agentQuotaRequest` (a daemon topic), `quotaHistoryRequest` (a server table),
  `inventoryRequest` (a proactive fact), `memoryBreakdownRequest`,
  `reclaimDiskEstimateRequest` (already a topic), `transcriptMirrorRead` (4.10).
- S: `serverTransferPrepareRequest`, `serverTransferChunkRequest`,
  `serverTransferValidateRequest`, `serverTransferPromoteRequest`,
  `serverTransferAbortRequest`, `serverTransferInspectRequest`,
  `serverTransferAcknowledgeRequest`, `serverEndpointProbeRequest`,
  `serverEndpointCommitRequest`, `serverEndpointResumeRequest`, `devArtifactProbeRequest`.

**Daemon to server**

- Every `…Result` follows its request above.
- D as facts: `inventoryReport`, `machineDiagnostic`, `machineHarnessVersion`, `updateStatus`,
  `daemonLogBatch`, `bind`, `agentExit`, `spawnError`, `reattachFailed`,
  `durableSessionCensus`, `sessionResumeRef`, `sessionCwd`, `sessionGitActivity`,
  `sessionAuth`, `conversationsChanged`, `agentObservation`, `agentObservationRebind`,
  `runtimeEvent`, `runtimeInteractionAsked`, `runtimeQueueDrainAbandoned`,
  `headlessTurnEvent`, `oauthLoopbackCallback`.
- D, coalesced at the source (4.3): `title`, `agentState`, `agentModel`, `agentMode`,
  `agentColor`, `agentContext`, `nativeDraft`.
- D over HTTP: `agentRelayRequest`.
- L: `driverSelected`, `geometryApplied`, `agentFrame`, `agentFrameBatch`,
  `agentObserverLiveConfirmation`, `transcriptDelta`, `runtimeFineEvent`, `hostMetrics`,
  `topicPublish`, `sessionOpenUrl`, `sessionOpenUrlResult`.
- Needed on both links: `bind`, `agentExit`, `agentState`, `agentContext`. The class table
  stays total with one class per type, so each gets a second, live frame type for the room
  (my call), which the room uses for its readings between the durable transitions. On the
  durable link each transition is still sent once.

## Appendix B. Measurements (2026-11-20, one very heavy user)

Native transcript files on the operator's machine. Codex is a one-in-five file sample scaled
up. The classifier sorts by block type and was not checked against each harness's parser.

| Harness | Raw | Text | Tool calls | Tool results | Reasoning |
|---|---|---|---|---|---|
| Claude Code | 3.0 GB | 3.7% | 4.6% | 12.4% | 7.2% |
| Codex | 3.6 GB sampled, about 18 GB in total | 16.5% (upper bound) | 2.4% | 12.5% | 10.9% |

The remainder is not envelope. Claude Code: logged API requests 26%, attachments 16%, a second
richer copy of tool results (`toolUseResult`) 13%, file-history snapshots 2%. Codex:
`item_completed` events that repeat the response items 33.5%, turn context 4.6%, compacted
histories 3.6%, token counts 3%.

| Kept for | Raw files | Chat content | Text only | Chat content, compressed about 4:1 |
|---|---|---|---|---|
| 7 days | 2.2 GB | 1.0 GB | 0.4 GB | about 0.25 GB |
| 30 days | 6.3 GB | 2.8 GB | 1.0 GB | about 0.7 GB |
| 90 days | about 19 GB | about 8 GB | about 3 GB | about 2 GB |
| 1 year | about 75 GB | about 34 GB | about 12 GB | about 8.5 GB |

The 90-day and 1-year rows extend the 30-day rate where the files do not reach back that far.
The server's raw-file lake on the same machine is 30 GB.
