# ADR 15 — Work split between server and daemon

- **Status:** Proposed, 2026-12-01. The rules were worked out with the operator in the design
  talk (POD-7368). They have not yet been checked against the code.
- **Issue:** POD-7368 (runtime design talk), under POD-6954 (multi-process server runtime) and
  POD-6951 (multi-tenant cloud hosting)
- **Builds on:** [ADR 3 D8](0003-command-security.md) (permission is checked when a command is
  applied), [ADR 7](0007-plane-inventory.md) and
  [ADR 7 Amendment 2](0007-plane-inventory-amendment-2.md) (planes and live topics),
  [ADR 10](0010-harness-adapter-and-driver-boundary.md) (where code for one agent product lives),
  [ADR 12 D1](0012-one-home-per-write.md) (where each kind of data lives)
- **Narrows:** [ADR 7 Amendment 2 D22](0007-plane-inventory-amendment-2.md) (see "Relation to
  earlier decisions")
- **Reverses:** one anti-goal of the POD-6954 design, section 1 (see the same section)

## Context

Podium has a server and, on every machine that runs agents, a daemon. Today the server takes
part in many things that happen on the machine. It receives frequent observations, works out
state from them, runs timers about sessions and terminals, and coordinates steps the daemon
then carries out.

This has three costs:

- **The link is chatty.** Much of the traffic exists only so that the server can decide
  something about the machine that sent it.
- **The link has to be up.** When it drops, work on the machine stalls or goes wrong, and things
  are lost or done twice.
- **It does not fit hosting.** Hosted Podium is the primary target (operator, 2026-11-16): many
  workspaces on several server processes. Every decision the server makes about a machine is
  state that those processes must share.

The operator set the direction on 2026-12-01: the daemon becomes smarter. For example,
hibernation is decided and carried out on the machine, from a policy the server sets, and the
result is reported back.

This is the usual split between a control plane and a data plane. The server is the control
plane: it decides what should happen. The daemon is the data plane: it does the work. The
property this record takes from that pattern is that the data plane keeps working correctly
when the control plane cannot be reached.

This record gives the rules for that split. It does not decide how the server is cut into
processes or how a command travels. It holds general rules only: which features break them, and
in which order they are fixed, is tracked in the issue tracker.

## Terms

- **Command:** something the server wants done on a machine. It must happen once.
- **Setting:** a value the daemon needs in order to decide. Only the newest one counts.
- **Report:** something the daemon tells the server that must not be lost.
- **Live value:** a fast-changing value that may be lost, because the next one replaces it.
- **Live pipe:** the path that carries live values to whoever is watching (the stream plane of
  ADR 7).
- **Link:** the connection between a daemon and the server.

## Decisions

Each decision names the sign by which a feature that breaks it can be found.

### D1 — Intent goes down, facts come up

The server sends commands and settings. This includes every setting the daemon needs to make
its decisions: if a pinned session must not be hibernated, the daemon is told that it is
pinned. The daemon reports what happened.

Behaviour that may change is a setting, not fixed daemon code. The daemon holds the mechanics,
such as how to hibernate a session. The server sends the numbers and choices, such as after how
long.

*A feature breaks this when* the daemon asks the server what to do next, or when changing a
threshold needs a new daemon version.

### D2 — Decide where the facts are

The daemon decides what depends on the machine's state right now: whether an agent is idle,
whether a process is alive, whether an agent is ready for the next prompt, when a session is
hibernated or woken.

The server decides what depends on people, permissions, the workspace or other machines.

Two consequences:

- The server runs no timer about a session, a terminal or an agent. It times only two things:
  "have I heard from this machine", and commands it has not yet handed over.
- The server does not work out a machine status of its own. It shows the last report, plus
  "link up" or "link down since".

One exception: starting and deleting a cloud machine stays with the server, because a stopped
machine has no running daemon to decide.

*A feature breaks this when* the daemon sends data up only so that the server can decide
something about that same machine, when the server runs a timer about a session, terminal or
agent, or when the server derives a machine status.

### D3 — Interpret where the data already is

Where raw data has to be turned into meaning, the place is chosen in this order:

1. If the daemon needs the result for its own decisions, the daemon interprets. Agent state is
   the main case: the daemon needs it to decide readiness and hibernation.
2. Otherwise, if the full data leaves the machine anyway, the server interprets it. A fix is
   then one server release, and stored data can be read again.
3. Otherwise the daemon interprets, so that the data does not have to be sent only to be
   interpreted.

Whatever the daemon interprets reaches the server in a fixed, versioned format, because many
daemon versions talk to one server.

*A feature breaks this when* a chatty stream exists only so that the server can work something
out, or when the daemon carries reading code for one agent product although the server receives
the same data in full.

### D4 — It works with the link down

Everything on the machine behaves correctly with the link down for an hour. Running agents keep
running, the daemon keeps making its decisions, and reports wait on the machine until the link
is back.

*A feature breaks this when* something on the machine stalls or goes wrong because the server
cannot be reached.

### D5 — Whole commands, not steps

The server sends one command, such as "start this session with this setup". The daemon runs every
step and reports one result: done, failed with a reason, or unknown. "Unknown" is for a step
that cannot safely be repeated and whose outcome was lost in a crash. The server does not
supervise the steps.

*A feature breaks this when* one user action needs several round trips between server and
daemon.

**Live control is the closed exception (POD-8123).** A few changes to a machine are worthless
later and want their answer now, so they are not machine commands: nothing of them is saved.
The list is closed: typed terminal input, and `desktop.act` (a click, a key, a screenshot on a
session's desktop). Each travels as live control on the machine query transport
(`machineControlKind`), which enforces three properties for every such kind: it is sent at most
once (no retry on a time-out, a reconnect or by the relay between server processes); any doubt
after the send is answered `unknown`, "The action may have happened"; and it is refused at once
when no server process holds the machine's link, never queued. Adding a kind to the list needs
those three properties and a written reason why a machine command does not fit.

### D6 — Send changes and whole values, at the rate needed

- The daemon watches constantly and reports only a change a person would act on. A stored
  value changes a few times per agent turn, not many times a minute.
- State travels as a whole value that replaces the last one, and counters travel as totals.
  The server does not add up increments. Only real events, such as a message, travel as an
  ordered list.
- Fast values go through the live pipe, and only at the rate the watcher asks for. A list of
  fifty sessions needs slow updates; the one open session needs fast ones.

Both size and frequency limit what may be stored: every change to a stored record is kept and
sent to every device in the workspace.

*A feature breaks this when* the server adds up, filters or slows down what a daemon sends, or
when a stored record changes many times a minute.

### D7 — Trust goes one way

The daemon runs on a machine the customer controls. The server believes the daemon about what
happened on that machine. It never relies on the daemon for who may do what, for limits, or for
anything that is billed. Where a figure must be trusted, the server receives the full data or
measures it itself.

*A feature breaks this when* a permission, a limit or a bill depends on a number that only the
daemon produced.

## Consequences

- **Permission at hand-over.** D4 and D7 together mean the server checks permission at the last
  moment it controls, which is when it hands a command to the daemon. After that it can only
  cancel. This applies ADR 3 D8 to the link.
- **The daemon gains logic.** Hibernation, readiness, timers and the reduction of raw
  observations move to the machine. The daemon therefore has to be easy to update, and its
  report formats become a contract between versions. D1 (behaviour as settings) and D3 (the
  server interprets what it receives in full anyway) keep the amount of such logic small.
- **The server loses state.** Every timer and every derived machine status that leaves the
  server is state its processes no longer have to share.
- **Less traffic.** Streams that exist only to feed a server decision go away.

## Relation to earlier decisions

- **ADR 7 Amendment 2 D22** says of the daemon: "Nothing samples or tails without demand."
  Under D2 the daemon observes what its own decisions need, whether or not anyone is watching.
  Demand from a watcher governs what is sent through the live pipe, not what the daemon
  observes. D22 is narrowed in that sense.
- **ADR 7 D3** has the server debounce terminal titles that change at spinner rate. Under D6
  the daemon does that before reporting.
- **ADR 7 D4** delivers agent state both live and as a stored field. That stays. D3 names the
  daemon as the place where the state is worked out, and D6 limits how often the stored field
  changes.
- **ADR 10** decides in which package the code for one agent product lives. D3 decides on which
  side that code runs. The two do not conflict.
- **POD-6954 design, section 1**, lists as an anti-goal "domain logic that only ships inside
  daemons, where upgrades are slow, when it could run in the room". This record reverses it for
  logic that depends on the machine's own state. The concern behind it, slow daemon upgrades,
  is kept by D1 and D3.

## Not decided here

- **One writer per value.** Proposed rule: if both sides have an opinion about a value, those
  are two values, each with one writer, so that a reconnect never has to pick a winner. The
  operator is not convinced it is needed. ADR 7 D3 already models titles this way.
- **How a command travels**, and how the server is cut into processes.
- **Which figures are billed**, and where each of them is measured (D7).
