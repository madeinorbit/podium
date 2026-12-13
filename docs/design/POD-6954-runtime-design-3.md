# POD-6954: Server runtime, design 3

Status: committed by the operator on 2026-12-02 in the design talk (POD-7368). Nothing of the
split into services is built yet. This file is the reference for the shape; the tasks follow it.

Under review since the same day: the operator asked the Machine service design talk (POD-7710) to
check first whether the split by domain (section 2) is feasible in today's code. An intermediate
first step is on the table: a plain live room, a separate process between devices and machines
that is the home of live data only and that the server asks for a machine's answers. Until that
verdict is in, sections 2 and 9 describe the target, not yet the order of work.

The inventory is in (POD-7710, `POD-6954-machine-service.md` section 7, commit 6ae8701fff on branch
`issue/7710-machine-service-design-talk`): the DATA can be separated by domain, the ACTIVITIES
cannot today. About half of what crosses the line needs the workspace's owner to run all of it
(the issue git workflow, shipping, message delivery, the credential watcher, the issue assistant,
automations), reactions run on the in-process event bus, and seven commands write issue and
session rows in one transaction. Put to the operator, not decided: draw the line by what the code
needs (a machine, a live session or memory means the owner; database only means any process), and
as a first step run every write of a workspace in its owner.

It replaces these parts of `POD-6954-server-runtime-design.md` (2026-11-20): the rule "Core keeps
nothing in memory that matters; the room keeps nothing durable", sections 4.1 to 4.6, and every
task that was cut from them. Section 4.7 (background work) and the database decisions stay.

The machine connection itself is described in `POD-7667-machine-commands-and-settings.md` and its
rules in ADR 15. Both stay valid under this design.

![Design 3](POD-6954-runtime-design-3.svg)

## 1. On one page

Podium becomes three services and a background worker on one shared database.

| Service | Kind | Owns | Talks to |
|---|---|---|---|
| **Application** | Stateless. Any process serves any request. | Sign-in, users, issues, projects, workflows, settings. It also serves the first load, catch-up and paged reads of saved data. | Clients (web requests), the database, the Machine service (internal API). |
| **Sync** | Stateless. Follows the database. | Nothing of its own. It is the live socket only: it delivers every new saved change to each device that may see it. It never writes. | Clients (one socket for saved data), the database (reads the change log). |
| **Machine service** | Stateful and durable. One process per workspace at a time. | Sessions, agents, machines, terminals, live values. It stores what belongs to that domain. | Clients (requests and live traffic), the database, the daemons (one connection per machine). |
| **Background worker** | Stateless. Own processes, own database connection. | Scheduled jobs. It runs the whole job. | The database; outbound HTTP; the Machine service's internal API. |

The daemon on the customer's machine does the work, decides locally from settings, keeps its own
database and keeps working when the server cannot be reached.

## 2. The split is by domain, not by type of data

A client sends a request to the service that owns the thing it is about.

- Everything about sessions, agents, machines and terminals goes to the Machine service: starting
  and stopping a session, sending a prompt, answering a question, terminal input. The Machine
  service decides and stores.
- Everything about issues, projects, workflows, users and settings goes to the Application.
- Reading saved data has one path for both domains: Sync. A record reaches the devices through
  the change log, whichever service wrote it.
- A device's change to a saved record goes to the service that owns the record, through the same
  write entry code in each. Appending to the change log stays in the writer's own transaction.

Chat systems (Discord, Slack) split by type of data instead: every write goes through the
stateless side and is forwarded to a live owner that only fans out. That fits a chat message, which
is a plain record. A session is a working thing: a process on a machine, a queue of prompts, a
terminal, state that changes fast and where order matters. Systems whose unit is a working thing
give the owner the whole domain (Figma's document process, Cloudflare Durable Objects, Temporal's
shard owner). Splitting it over two services would give two places that both think they know its
state.

## 3. Stateful and durable

Three kinds of service:

- **Stateless:** nothing in memory matters between two requests.
- **Stateful, not durable:** memory is the truth. If the process dies, what it held is gone.
  Today's in-memory wait for a machine's reply is this.
- **Stateful and durable:** one process at a time holds the connections and the working state in
  memory, for speed. Everything that must survive is saved before it is confirmed. If the process
  dies, another loads from the database, machines and devices reconnect, and work continues.

The Machine service is the third kind. The rule for its memory: **it may hold only what can be
rebuilt.** That is the connections themselves, caches, and positions. Anything else is in the
database or on the machine (the daemon's database, reports that wait there until confirmed).

The session and machine code is therefore NOT rewritten to hold nothing in memory. It gets a
durability pass: every item it holds in memory is either saved or shown to be rebuildable when a
machine reconnects and reports. The list of in-memory state exists (POD-7287).

## 4. One owner per workspace: the lease

A service that stores must be the only one for its workspace. A row in the database says so:

> Workspace W is handled by process P, until time T, owner number N.

- P renews the row every few seconds while it serves W.
- Routing reads the row to send W's devices and machines to P.
- If P dies, it stops renewing. After T another process takes W and raises the number.
- Every write of the Machine service carries its owner number. The database refuses a write with
  an old number, so a process that froze and woke up cannot write over the new owner's work.
- An idle workspace has no row and no owner. It costs nothing until someone connects or a job is
  due.

Takeover is: take the lease, load the workspace from the database, accept the reconnecting
machines and devices. A machine reports its sessions and their agent state after it connects
(POD-7684, POD-7682), and reports that waited on the machine arrive then.

Any process can become the owner of any workspace. Ownership is a role taken at run time, not a
fixed assignment.

## 5. How the services talk to each other

- **Shared database.** Each service writes its own domain's tables. All writes of a workspace go
  through the workspace's write lock (ADR 14 D4), so its change log has one order.
- **Application to Machine service: an internal API.** It is the same API the client uses for
  session requests; the Application is one more caller. The call is routed to the workspace's
  owner through the lease. Example: "start work on this issue" is a call from the Application;
  the Machine service creates the session and saves it.
  - Every call carries an id, so a repeat after a timeout does not do the work twice.
  - A call that must not be lost is made from a job. The background worker repeats it until the
    Machine service has answered. This covers the moment an owner is restarting.
- **Everything to devices: Sync.** Sync follows the change log (POD-7288). No service sends a
  saved change to a device itself.
- **The change notice between writers** ("workspace W has new log rows") has one interface and two
  adapters. Hosted: Postgres `LISTEN`/`NOTIFY`, coalesced. Self-hosted: a Unix domain socket in the
  server's state folder that behaves like the Postgres one in everything the code above it can see
  (POD-7704). Hosted is the primary use; self-hosted is kept as close to it as possible, so all
  code above the adapter is the same. Changes are read from the database in ordered batches.
- **Machine service to daemon: one connection per machine.** Down: machine commands, machine
  queries, settings. Up: reports, live values, streams. Large files go over HTTP through file
  storage. Names and guarantees are in `POD-7667-machine-commands-and-settings.md`.

## 6. What the saved messages are still for

Machine commands, reports, settings and the daemon's database solve problems of the connection
and the machine: a machine that is off or asleep, a connection that drops, a server process that
dies in the middle. This design does not remove those problems, so all of them stay.

What changes is how much goes through them. A request to a machine may stay an in-memory request
inside the Machine service, because the machine is connected to that same process. It becomes a
saved machine command only when it must survive a restart or wait for an offline machine. A
command that must happen now or not at all is a machine command with a latest start time a few
seconds ahead.

## 7. Self-hosted

Self-hosted splits into the same processes as hosted: Application, Sync, Machine service and the
background worker run as processes of their own on the one host and talk through Unix socket
adapters where hosted uses the network and Postgres (operator, 2026-12-02; an earlier version of
this file said "one process", which was wrong). The change notice between writers is the first
such adapter (POD-7704). The lease has one candidate per workspace and always succeeds. Hosted is
the primary use, and self-hosted is kept as close to it as possible: the code is the same, only
the adapters and the number of hosts differ. Which process starts and watches the others is part
of the Machine service design talk.

## 8. What falls away from the 2026-11-20 plan

- Rewriting the session and machine services as request-scoped code with nothing in memory.
- A live room without a database, and a second connection per MACHINE to reach it. A machine has
  one connection, to the Machine service. A device on hosted still has two: one to Sync for saved
  data and one to its workspace's Machine service for requests and live traffic.
- Turning every one of the 64 request kinds into a saved command (61 in `modules/machines/rpc.ts`,
  two in `modules/hosts/service.ts`, one in `modules/memory/lake.ts`; counted by POD-7710).
- A shared "machine reachable" record that every process must agree on. The owner knows.

## 9. The moves to get there

1. **Draw the line in the code.** For every module and table: Application or Machine service.
   Everything still runs in one process afterwards.
2. **Devices get updates from the database** (POD-7288). Makes Sync independent of who wrote.
3. **Background worker and jobs** (POD-7704, POD-7291 and the tasks after it).
4. **Finish the durable machine connection:** generic report kinds, the remaining moves of work to
   the daemon (ADR 15).
5. **Durability pass on the Machine service** (section 3).
6. **The internal API** between the Application and the Machine service, replacing today's direct
   calls inside one process.
7. **Lease and routing:** one owner per workspace, a router that sends a workspace's connections to
   it, takeover when a process stops.
8. **Run the services as separate processes on hosted.**

Moves 2 to 4 are under way. Move 1 comes first of the new ones, because 5 to 7 depend on where
the line runs.

## 10. Open points

- **Server code that reacts to a change made by another service.** Today such reactions hang on
  events inside one process. Example: message delivery is re-checked on an event that fires only
  for this process's own commits, so an issue change made by a separate Application process would
  not trigger it. Deferred to the Machine service work. The move "draw the line" must list every
  such listener and every command that crosses the line.
- **Process roles in code today** (`PODIUM_SERVER_ROLES`: api, sync, worker) put the daemon
  connections into the sync role. Under this design they belong to the Machine service.
- **Routing on the hosting platform:** it must be able to send a connection to one specific
  process. Not checked.
- **Views across workspaces,** such as notifications from all of a person's workspaces: a
  connection to each owner, or a small feed outside any workspace.
- **Whether the owner-number check can ride on the workspace write lock** that every write already
  takes. Believed, not verified.
- **Which request kinds become saved commands** and which stay direct (decision POD-7366), and
  what happens to effect records (POD-7294).
- **Generic report kinds:** designed in the talk of 2026-12-02, not yet confirmed.
- **Execution history** (transcript items, completed turns, delivery receipts) is a fourth kind
  of data beside saved records, live values and streams. Where it is stored and how it is read
  is the transcripts decision (POD-7329), still on hold.

## 11. Settled in the Sync design talk (POD-7708, 2026-12-02)

The detail is in `POD-6954-sync-service.md`, next to this file. The runtime design session (POD-7368)
keeps both files current.

- Sync never writes. It is the live socket only, one per workspace a device has open.
- Device writes go to the service that owns the record (section 2).
- The first load, catch-up and paged reads stay with the Application. A heavy catch-up must not
  pause everyone's live updates.
- A change of a member's access reaches that member's sockets on every process through its own
  signal (added to POD-7288).
- Views across workspaces belong to the Application, by web request.

## 12. Settled in the Machine service design talk so far (POD-7710, 2026-12-02)

- The live room IS the Machine service: Application and Sync hold nothing in memory; the Machine
  service holds working state and saves what matters before it confirms it.
- One connection per machine's daemon, for saved messages and live traffic together. The
  supervisor's separate small connection stays as it is.
- Agent phase stays saved; fine detail (active tools, context use, machine metrics, presence)
  stays live.
- Self-hosted splits into processes too (section 7).

Its own file, `POD-6954-machine-service.md`, is on branch `issue/7710-machine-service-design-talk`
while the talk runs.

## 13. Where the pattern comes from

One owner per unit that also stores the unit's state: Figma (one process per open document),
Cloudflare Durable Objects (one instance per id; their guidance names a tenant's workspace as a
unit), Temporal (one owning server per shard, with a number that rises on every change of owner).
A stateless side for accounts and ordinary records next to it: all of them, and Discord and Slack.
Coder, the nearest product to Podium, chose differently: identical replicas with no owner that
forward traffic to each other.

Sources (read on 2026-12-02; the ones marked second-hand were not confirmed from the company's
own text):

- Figma, one process per document: <https://madebyevan.com/figma/how-figmas-multiplayer-technology-works/>.
  How it saves documents (checkpoints and a journal): second-hand.
- Figma, other data through Postgres and a separate system: <https://www.figma.com/blog/livegraph-real-time-data-fetching-at-figma/>
- Cloudflare Durable Objects: <https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects>
- Temporal, a stateless front that routes to the owner of a shard: <https://docs.temporal.io/temporal-service/temporal-server>.
  The owner number on a shard: second-hand.
- Discord, a process per community and a separate API: <https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users>,
  <https://docs.discord.com/developers/events/gateway-events>. That messages are created over HTTP: second-hand.
- Slack, channel servers and gateway servers: <https://slack.engineering/real-time-messaging/>
- Coder, replicas with no owner: <https://coder.com/docs/admin/networking/high-availability>,
  <https://coder.com/docs/admin/infrastructure/architecture>
