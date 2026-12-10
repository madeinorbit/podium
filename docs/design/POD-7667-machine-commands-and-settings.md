# Machine commands and settings between server and daemon — design

- **Status:** Draft for the operator, 2026-12-01. Not yet built, not yet reviewed.
- **Issues:** POD-7667 (daemon responsibility move), fundamentals phase POD-7669
- **Rules it follows:** [ADR 15](../adr/0015-server-and-daemon-work-split.md) (work split between
  server and daemon)
- **Builds on:** [ADR 12 D5](../adr/0012-one-home-per-write.md) (desired state on the record;
  one-shot effects with a status), and the command model that both candidate designs of
  2026-11-24 arrived at independently (attached to POD-7368)

## 0. On one page

The server needs two ways to get something done on a machine. Both must survive a broken link,
a server restart and a daemon restart.

- **A setting** is configuration for the machine. Only the newest one counts. Examples:
  "hibernate sessions after 30 idle minutes", "watch these branches". The operator's word
  "policy" means a setting of this kind.
A third thing is kept apart from both, by the operator's decision of 2026-12-01: **desired
state**, which says what one session should be (running, hibernated or stopped). The server
keeps it on the session record, as today. Each change of it reaches the machine as a machine
command.
- **A machine command** is a piece of work that happens once. Examples: merge this branch, write
  this file, stop this turn.

In both cases the server hands the whole thing to the daemon. The daemon stores it in its local
database, does the work with the link up or down, and reports the outcome. Today server code
does the work and steers the daemon step by step.

```
 Server                               Daemon
 ──────                               ──────
 stores the setting or command        stores it in its local database
   (database)                  ──►    before acting
                                      does all the steps itself
 stores the outcome            ◄──    reports the outcome
   (database)                         (kept until the server confirms)
```

The server keeps nothing about this in memory. Everything it needs to continue after a restart is
in its database, and everything the daemon needs is in the daemon's database.

## 1. Names

The operator accepted these four on 2026-11-24, and this design keeps them:

| Name | Meaning |
|---|---|
| Machine command | The server wants something done on a machine. It must happen once. |
| Machine query | The server wants an answer now. Nothing changes. |
| Report | The machine tells the server something that must not be lost. |
| Live value | A fast value that may be lost, because the next one replaces it. |

Added on 2026-12-01:

| Name | Meaning |
|---|---|
| Setting | Configuration for a machine, such as the hibernation policy. Only the newest counts. |
| Desired state | What one session should be: running, hibernated, stopped. Already the name of the field on the session record. Not a setting. A change of it travels as a machine command. |

Added on 2026-12-02, to make the list complete. ADR 15 keeps only the terms its rules use; the
full list lives here.

| Name | Direction | Meaning |
|---|---|---|
| Report, event kind | machine → server | Something that happened. Each one must arrive once. |
| Report, value kind | machine → server | A stored state. Only the newest must arrive. |
| Stream | both ways | Ordered live bytes: terminal output and keyboard input. Not saved. |
| File transfer | both ways | Large bytes. They go through file storage, never through the link. |
| Server call | machine → server | The machine asks the server and waits for the answer, for example an agent that runs a `podium` command in its session. |
| Job | server only | Scheduled work in the server's own database, run by the background worker. No machine is involved. |

A command that must happen now or not at all (interrupt, kill, take over the keyboard) is still a
machine command. It carries a latest start time a few seconds ahead (`startBy`); if the machine
has not taken it by then, it expires and the person is told the machine is offline. There is no
separate "instant command".

A machine query only asks. It exists because its question and its answer must not be saved: the
answer can be large or private (a file's content, a folder listing), it is useless once nobody
waits for it, and asking again is free.

"Direct ask" was used for a machine query in the chat of 2026-12-02; it is not a term.

Names that were tried and dropped: "order" and "operation" for a machine command ("operation"
is also taken by an existing server module), "fact" for a report, "reading" for a live value.
This design does not say "job" for a machine command: a job is background work on the server,
and shipping has its own jobs.

## 2. What exists today

- **Desired state with a revision.** A session record carries `desired` (running, hibernated,
  stopped), a `revision` and an `observed_revision`. The lifecycle controller acts when the
  revision is ahead, after each commit and when a daemon attaches. It has no timers
  (`apps/server/src/modules/sessions/lifecycle-controller.ts`). This is a setting in all but
  name.
- **Effect records.** A one-shot effect is a stored record with the status `pending`,
  `running`, `succeeded`, `failed`, `cancelled`, `expired` or `unknown`
  (`packages/model/src/entities/effect.ts`, `apps/server/src/modules/effects/`). A server
  process runs it, and the runner keeps "which runs are live" in memory.
- **Shipping jobs.** One feature already hands a whole piece of work to the daemon, with an
  identity that guards against a repeat and a journal on the machine
  (`packages/protocol/src/messages/shipping.ts`, `apps/daemon/src/shipping/journal.ts`).
- **A report store on the daemon.** Runtime events wait on the machine until the server confirms
  it has stored them (`apps/daemon/src/runtime-event-outbox.ts`).

**The gap.** Apart from shipping, the executor is server code. It calls the daemon several times
per action and waits in between, with the waiting calls held in server memory
(`apps/server/src/modules/daemon-request.ts`). A dropped link leaves a half-done step. This is
what ADR 15 D5 rules out.

## 3. Settings

Settings are configuration only. A session's desired state is not a setting (section 4).

### What a setting is

A setting is one whole value for one scope and one key.

| Part | Meaning |
|---|---|
| Scope | A machine, or one session on a machine |
| Key | Which feature it belongs to, for example `lifecycle`, `hibernation`, `git-watch`, `auto-continue` |
| Value | The whole value. Each feature defines its own shape |
| Revision | A number the server raises on every change |

Each feature defines its own key and value. The delivery below is shared by all of them.

### Delivery

1. **The server stores the value** on the record it belongs to, with its revision.
2. **After the commit, the server sends** scope, key, revision and value to the machine.
3. **The daemon stores it** in its database, then acts on it. A revision that is not newer than
   the stored one is ignored.
4. **The daemon reports** the revision it has acted on, with "done" or a refusal and its reason.
   The server stores that as the observed revision.
5. **On every connect the daemon lists what it holds**: scope, key, revision and acted-on
   revision for each setting. The server answers with every setting that is newer or missing,
   and names the ones that no longer exist.

A setting is "pending" exactly when its revision is ahead of the observed revision. That is read
from the database, so any server process can continue after a restart. The daemon's list is the
whole report: there is no separate queue, and what the server has not confirmed is sent again on
the next connect.

### Behaviour

- **Link down:** the daemon keeps acting on what it has stored.
- **Two quick changes:** only the newest revision matters. The daemon may skip the older one.
- **No secrets** travel in a setting. A setting names what is needed, and the daemon fetches the
  secret when it uses it.

### What moves onto it

- **Hibernation policy** per machine, with the per-session facts the daemon cannot see: pinned,
  held open by a viewer, issue closed, messages waiting.
- **Branches to watch** per machine.
- **Auto-continue** per session.

## 4. Machine commands

### What a machine command is

A new, thin row. The effect record cannot be the command: a server process runs an effect, no
effect id reaches the machine, effects also cover work that never touches a machine, and a
message to an agent is not an effect at all. So an effect or a message keeps the state the user
sees, and points to its command.

| Field | Meaning |
|---|---|
| `id` | Chosen by whoever creates it, from the thing it serves, for example the effect's id. Creating the same id twice does nothing the second time. |
| `machine`, `seq` | The target, and a running number per machine with no gaps, given in the creating transaction. |
| `kind` | What to do, from a fixed list. |
| `partition` | Commands with the same partition run one at a time, in number order: for example one session, or one repository. |
| `body` | Small (at most 64 KB). It names large data and secrets; the daemon fetches them when it runs. |
| `on_behalf_of` | The member it is for. Used to check permission again at hand-over. |
| `start_by` | Optional. A command not handed over by then expires and never runs. |
| `run_if` | Optional condition the machine checks with its own facts before it starts, for example "turn T is still running". This is how a late interrupt is skipped. |
| `state`, `result` | See below. |

### States

```
waiting ──► received ──► running ──► succeeded
   │            │           ├──────► failed (with a reason)
   │            │           ├──────► skipped (run_if was false)
   │            │           └──────► unknown (with a reason)
   ├──► cancelled   ├──► cancelled
   ├──► expired     └──► unknown (machine deleted, or its database replaced)
   └──► failed (permission ended at hand-over)
```

`unknown` is an outcome, not an error. The machine crashed in the middle of a command that is not
safe to repeat, or the machine is gone. Nothing is retried silently.

### Doing it once: numbers, not lists

- The daemon keeps one mark: "commands received up to N". It stores a command and raises the
  mark in one transaction. A command at or below N is a repeat and is ignored.
- The server keeps per machine the last number given out, the highest number sent, and the mark
  the daemon reports.
- On every connect the daemon states its mark, and the server sends what comes after it.
- No table of seen identities grows on either side.

### Epochs, as in sync

Each machine's command history has an epoch: a number the server gives out and only raises. A
command's position is (epoch, number), the same pair sync uses for its feed.

The server starts a new epoch when the daemon's history is not the one it knows: the daemon's
database has a different id, or its mark went backwards. That happens when a cloud machine is
recreated with an empty disk, when a backup is restored, or when the state folder is deleted. The
server then ends the commands of the old epoch that were sent and not finished as `unknown`, and
continues with new numbers. Such a command is never sent a second time. Anything that arrives
with an older epoch afterwards is refused, including a second copy of the same machine.

This is the usual practice for such a link: a sequence number alone cannot tell a repeat from a
history that started over. Kafka pairs a producer epoch with its sequence numbers, Postgres starts
a new timeline after a restore, and Raft has terms.

### After a crash on the machine

Each kind of command declares what happens to a command found running at the next start:

- `repeat`: running it again is harmless;
- `check`: look at the result in the world, for example "is the commit there", then finish or
  report;
- otherwise the result is `unknown`.

### The result

The daemon stores the final state and queues the result report in one database transaction. The
result travels as a report: it waits on the machine until the server confirms it. The server
applies it with a guarded update, so a repeated report changes nothing.

### Limits

| Where | Limit | When full |
|---|---|---|
| Waiting commands per machine | 500 | A new command is refused, and the user sees why at once |
| Sent and not yet received | 64 | The server stops sending until the daemon's mark moves |
| Body and result | 64 KB each | Larger data is named, not carried |
| Ended commands on the server | kept 7 days | Removed by the maintenance pass |
| Reports waiting on the machine | none | They collect until the disk is full. Running agents keep going while the machine is offline. |

Decided by the operator on 2026-12-01: 7 days, and no limit on waiting reports.

### What stays a machine query

A question that changes nothing and wants an answer now stays a request with a reply, for example
"git status" or "list this folder". If the link drops, the question is simply asked again.

### Desired state travels as a command

Each change of a session's desired state is one machine command. It is a command and not a
setting because it is an action with a result, it needs the permission check at hand-over, and
it must keep its order with the other commands of the same session, such as a message for the
agent.

Commands of one session run in the order they were made. If a resume and then a stop are asked
for while the machine is offline, the session is resumed and then stopped. That is correct, only
wasteful. If a newer wish arrives while an older command is still open, the feature may ask for
the older one to be cancelled; the cancel request is stored and reaches the machine also after a
broken link.

A rule that lets a newer command replace an older one that has not started was considered and
left out. It is an optimisation, and it is not simple: a command can sit between the two (resume,
then a message for the agent, then stop), and removing the resume would change what the message
means. It is looked at again with the resume task (POD-7680), with the real cases.

### What moves onto it

- A session's desired state: start, stop, hibernate, wake and resume. The daemon runs all steps
  of a resume itself.
- Stopping a turn, with one result from the daemon.
- Retiring a closed issue on a machine: stop its sessions and free its worktrees.
- The effect kinds that act on a machine today (merge, file write, scans, cloning a repository)
  and the delivery of a message to an agent. Each keeps its own visible state and points to its
  command.

## 5. What both need from the daemon

A local database (POD-7685). It gives the two things hand-written files do not give cheaply:

- **Two writes that belong together happen together.** "Result stored" and "report queued" are one
  transaction.
- **One place to look after a restart.** Settings held, commands held and reports waiting are
  tables.

Tables this design needs:

| Table | Holds |
|---|---|
| `settings` | scope, key, revision, value, acted-on revision |
| `machine_commands` | number, id, kind, partition, body, state, result; and the mark |
| reports | what waits for the server's confirmation: events in order, values as the newest only |

## 6. The daemon database needs real plumbing

The server's database has upgrade machinery built over a long time
(`docs/data-and-upgrades.md`). The daemon's database needs the same level, and it changes one
assumption: today the update path treats a machine without a server as holding no database and
never checks its updates against one. With this design every machine holds one.

What the server has, and the daemon database therefore needs:

1. **A numbered, forward-only chain of migrations**, recorded in the database, run at start
   before anything else.
2. **Refusal to open a newer database** with older code, with a clear message.
3. **The update check before the swap.** A release declares its migrations. A machine declines an
   update that could not open its database, before anything is replaced.
4. **Expand first, contract a release later.** The existing audit must cover the daemon's chain.
5. **A snapshot before a migration**, with a disk space check, and a way back.
6. **Rehearsal** of a new version against a copy of real state, and test fixtures of old
   databases.

Extra points that only the daemon has:

- **Sessions keep running across a daemon restart.** A migration must be quick.
- **More than one program may write.** It has to be checked which programs besides the daemon
  write durable state today.
- **Existing files must move over without loss**, also on a machine that skips several releases.
- **Windows** and **cloud machines** (a new machine image means a new daemon version) must be
  covered.

## 7. How it travels

Settings, machine commands and their reports are new message types on today's connection between
daemon and server. Feature code does not build those messages. It calls small functions:

- on the server: "this setting changed", "create this command";
- on the daemon: "the current setting for this key", "run this kind of command".

A command created in one server process must reach a daemon connected to another. The existing
wake-up signal between server processes is used for that. Which program holds the daemon's
connection can change later underneath these functions. That decision is still open and this
design does not depend on it.

## 8. Old daemons

A daemon says on connect whether it understands settings and machine commands. For a daemon that
does not, the server keeps using today's path for that feature. The update path itself stays as
it is, so an old daemon can always be told to update. How long the second path lives depends on
the oldest daemon version we support, which is not decided.

## 9. Not decided here

- How the server is cut into programs, and which one holds the daemon's connection.
- The oldest supported daemon version.
- Which commands may wake a sleeping cloud machine.
- This design moves the executor of ADR 12 D5 to the daemon for work on a machine. If accepted, it
  is recorded as an amendment to ADR 12.
