# Multiple independent instances

A Podium instance is an operational identity, not just a display name. The identity selects
the state, native-agent home, endpoints, durable terminal namespace, installed bundle, CLI
command, and supervisor units used by every process in that deployment.

Instance IDs must match `[a-z][a-z0-9-]{0,31}`. `default` preserves all pre-instance paths,
ports, command names, durable labels, and service names.

## Install two named instances

Install each release under an explicit identity:

```bash
curl -fsSL https://github.com/madeinorbit/podium/releases/download/edge/install.sh \
  | sh -s -- --channel edge --instance blue
curl -fsSL https://github.com/madeinorbit/podium/releases/download/edge/install.sh \
  | sh -s -- --channel edge --instance green

podium-blue setup
podium-green setup
```

The installer creates identity-bound commands. `podium-blue` always exports
`PODIUM_INSTANCE=blue` before entering the blue bundle; the green command does the same for
green. Installing or updating one named instance never replaces the other instance's bundle
or command.

For source runs or an unbound `podium` binary, select the identity in either form:

```bash
podium --instance blue status
PODIUM_INSTANCE=green podium status
```

`--instance` may appear anywhere in the argument list and wins over `PODIUM_INSTANCE`.
Duplicate selectors and invalid IDs are rejected.

## Namespace map

| Resource | Compatibility instance (`default`) | Named instance (`blue`) | Explicit override |
|---|---|---|---|
| State | `~/.podium` | `${XDG_STATE_HOME:-$HOME/.local/state}/podium/blue` | `PODIUM_STATE_DIR` |
| Installed bundle | `${XDG_DATA_HOME:-$HOME/.local/share}/podium` | `${XDG_DATA_HOME:-$HOME/.local/share}/podium-instances/blue` | `XDG_DATA_HOME` at install time |
| Command | `podium` | `podium-blue` | run an unbound binary with `--instance` |
| Native-agent `HOME` | the operator's `HOME` | `<state>/agent-home` | `PODIUM_AGENT_HOME` or config `agentHome` |
| Server port | `18787` | stable ID-derived port | `PODIUM_PORT` or config `port` |
| Hook port | `45777` | next port in the ID-derived triplet | `PODIUM_HOOK_PORT` or config `hookPort` |
| Agent relay port | `45778` | final port in the ID-derived triplet | `PODIUM_AGENT_RELAY_PORT` or config `agentRelayPort` |
| Durable terminal label | `podium-<session>` | `podium-blue-<session>`; IDs over 17 bytes use a stable hashed component | none |
| Durable socket root | `<user runtime dir>/hosts/default`, else `~/.podium/hosts/default` | `<user runtime dir>/hosts/blue`, else `<state>/hosts/blue` (the bounded instance component); a socket too long for that: `/tmp/pd-<stable-key>/hosts` | `PODIUM_HOST_SOCKET_DIR` (the instance directory is appended) |
| abduco socket root (adoption only) | abduco's default | state runtime root when it fits, otherwise `/tmp/pd-<stable-key>` | `ABDUCO_SOCKET_DIR` |
| Codex hook socket | state runtime root | state runtime root when it fits, otherwise `/tmp/pd-<stable-key>` | explicit daemon socket path |
| Parent unit | `podium.service` | `podium-blue.service` | none |
| Server child | parent-supervised process | parent-supervised process | none |
| Janitor | server-owned worker thread | server-owned worker thread | none |
| Daemon child | parent-supervised process | parent-supervised process | none |

Named endpoint triplets are deterministic and non-overlapping for ordinary IDs. Set all three port
overrides when an operator needs a fixed allocation.

Linux exposes 108 bytes in `sockaddr_un.sun_path`, of which 107 are usable by the
pathname because the final byte is the terminating NUL. The user runtime dir is
`$XDG_RUNTIME_DIR`, or `/run/user/<uid>` on Linux when it exists. A durable label
keeps its instance component to at most 17 bytes, so longer instance IDs use a
deterministic 17-byte component; the podium-host socket directory uses the same
component. That budget was sized for the abduco socket layout (the short runtime key,
`abduco/<user>/`, the label, and `@<hostname>`) and stays fixed, because the label is how
a restarted daemon finds a session's running host.

macOS exposes 104 bytes, 103 usable, and has no user runtime dir, so a named instance's
state directory is too deep for most of its podium-host sockets there. A Linux container
without `/run/user/<uid>` is in the same place. A podium-host socket whose path does not
fit is bound in `/tmp/pd-<stable-key>/hosts` instead (POD-9269), which must be the user's
own directory with mode 0700. This is decided per socket: one that fits stays where it is,
and a restarted daemon looks in every one of these directories. A path below an explicit
`PODIUM_HOST_SOCKET_DIR` that cannot fit is refused with the instance ID, the measured byte
length, and the platform's limit before the host is launched.

Nothing starts sessions on abduco any more (POD-4986), but sessions an older release
started there are adopted through the abduco attach client. That is why a named instance
still pins `ABDUCO_SOCKET_DIR` to the root in the table: its abduco sessions are found
where the older daemon put them.

A collision — a rare hash collision, an explicit one, or another instance already on the default
triplet — is handled differently per port, because the two kinds of port are dialed by different
people:

- **Server port**: bind fails and the process refuses to start. It is dialed from outside Podium
  (browsers, other machines, bookmarks), so a different port serves nobody.
- **Hook and agent-relay ports**: the daemon binds an ephemeral port instead of failing, and
  raises a machine diagnostic naming the port, the fallback, and the overrides above. They are
  dialed only by sessions Podium itself launches, and it writes the address into their settings
  and environment at spawn — so sessions spawned after the move are fine, and sessions spawned
  before it were already lost to whatever else is answering on that address. Refusing to start
  would instead cost the whole daemon: the machine reads offline, its folders cannot be browsed,
  and no agent can be placed (POD-1229). Restart the affected sessions, or set the overrides and
  restart the daemon, to get back on a stable port.

Each state root contains `instance.json`. A process refuses a root already marked for another
identity. A named instance also refuses to adopt a non-empty unmarked directory unless
`PODIUM_ADOPT_STATE=1` is set for an intentional migration.

## Operate one instance

Use the bound command for every lifecycle action:

```bash
podium-blue status
podium-blue logs
podium-blue stop
podium-blue channel edge
podium-blue update
```

Status and logs consult only blue's state and parent-owned components. Stop addresses only
`podium-blue.service`; that parent stops its server and daemon children, and the server closes
its janitor worker. An update swaps only blue's bundle and hands supervision to blue's successor
parent.

The same commands for `podium-green` operate green. For deterministic automation, set explicit
server, hook, and relay ports rather than relying on derived ports.

An instance whose `config.json` is in a paired mode (`daemon`, `client`, `supervisor`) has no
server of its own: a direct `podium` command there dials the server its `serverUrl` names, with
that instance's own CLI sign-in (POD-9037). Any other instance, including one with no mode
chosen, keeps dialling its local port.

## Route commands from an agent session

A spawned agent receives `PODIUM_INSTANCE`, `PODIUM_SESSION_INSTANCE`,
`PODIUM_SESSION_ID`, and an instance-owned relay URL. This keeps its issue, spec, workflow,
mail, session, and agent CLI calls attached to the runtime that owns the process.

Selecting a different instance while an inherited relay belongs to the current session fails
instead of silently sending the command to the wrong server. Crossing that boundary must be
explicit:

```bash
PODIUM_NO_RELAY=1 podium-green issue ready
# equivalent with an unbound binary:
PODIUM_NO_RELAY=1 podium --instance green issue ready
```

`PODIUM_NO_RELAY=1` discards the inherited session relay and uses the selected instance's
direct server endpoint. It is the intentional operator escape hatch, not a sharing default.

## Explicit sharing

Independence is the default. These configurations deliberately relax parts of it:

- Give two identities the same `PODIUM_AGENT_HOME` (or config `agentHome`) to share native
  agent credentials and history while leaving Podium databases and endpoints separate.
- Set the same `PODIUM_HOST_SOCKET_DIR` to share a durable-host socket location.
  Each instance still gets its own subdirectory and instance-qualified durable labels.
- Configure a daemon's `serverUrl`, or join it with a token, to attach that daemon to a
  different coordinating server.
- Select the same instance ID and state root when multiple processes are intentionally parts
  of one deployment. Two different IDs cannot share a marked state root.

Record shared paths and endpoints as operator configuration; they are outside the isolation
guarantees below.

## Runtime acceptance proof

From a dependency-complete source checkout, run:

```bash
bun run test:multi-instance
```

The command combines four layers:

1. `multi-instance-runtime.integration.bun.test.ts` starts blue and green as concurrent real
   all-in-one processes. It proves distinct state markers and endpoints; disjoint issue
   reads and writes; rejected inherited cross-instance routing; disjoint session ownership;
   and that stopping blue leaves green's server, hook, and relay alive.
2. `named-dev-release.integration.bun.test.ts` publishes an approved development release through
   a detached Git snapshot under a named identity. It proves client packaging does not write
   instance-derived host units into that snapshot before the release integrity fence runs.
3. `managed-account-spawn.integration.test.ts` drives the real Node PTY spawn path and proves
   the child receives blue's instance/session identity and exact durable label.
4. `install-sh.test.sh` installs default and named bundles into a temporary home and proves a
   named install/update target cannot overwrite the default bundle or command, and that the
   named identity reaches the `install-finish` handoff that configures it.

The runtime lane also includes `legacy-daemon-rollback.integration.bun.test.ts`.
It runs two plain-service launcher fixtures concurrently, applies a signed bundle whose
executable exits before main, and verifies three failed boots, restoration of each retained
bundle, and delivery of the durable rollback reason. The small acknowledged transport is a
fixture; fleet terminal-state and explicit operator retry behavior are covered by the update
service unit tests.

The process test uses explicit temporary roots and six reserved ports, so it can run alongside
an operator's normal Podium instance without reading or stopping it.

## Security boundary

These guarantees prevent Podium processes, CLIs, session relays, lifecycle commands, and
updates from accidentally reading, mutating, stopping, updating, or routing into another
identity. They are not a hostile-process sandbox. Instances running as the same OS user can
still deliberately open one another's files or loopback ports with ordinary shell tools.

For mutually untrusted operators or agents, run each instance under a different OS account,
container, or VM and apply filesystem and network policy at that boundary.
