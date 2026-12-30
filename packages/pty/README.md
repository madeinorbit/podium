# @podium/process

The PTY kernel (L2). Everything between a child process's pseudo-terminal and the
bytes a client renders — and nothing about *which* agent is being run.

Extracted from `@podium/agent-bridge` in POD-396 (ADR 8 D4). It is deliberately
**harness-agnostic**: it does not know that Claude Code, Codex, Grok, Cursor or
opencode exist. Behavioral branching on harness identity lives in the harness
adapters and only there.

## What it owns

### Backend — `src/backends/`

`defaultPtyBackend()` uses `Bun.spawn({ terminal })`. The capability is
feature-detected, never inferred from a version alone: a stale Bun in the daemon
once produced `proc.terminal.resize is undefined` on first attach and every
remote terminal rendered black. A Bun too old fails loudly at startup.

`PODIUM_PTY_BACKEND=bun-terminal` may pin the only supported backend.

### Durable host — `src/host.ts`, `src/host-bin.ts`, `src/durable-process.ts`, `src/scope.ts`, `src/abduco.ts`

A durable host is what makes a session survive the daemon. On Linux and macOS it is
podium-host, the Rust crate in `vendor/podium-host/` — the only host Podium spawns
(POD-4986); building or releasing it needs no C compiler. `resolveHostBin()`
picks the binary for a new spawn: `$PODIUM_HOST_BIN` (must answer `version` at feature
level `HOST_FEATURES` = 4 or higher, else resolution fails), then a release's `podium-host`
beside `podium-cli`, then — in a source checkout — the crate built with cargo on first
use and cached by source hash under `~/.cache/podium/podium-host-src`
(`ensureSourceRustHost()`). With none of these the daemon refuses every spawn
(`HOST_UNAVAILABLE`); there is no fallback. `hostSupported()` is the single place the
platform rule lives: on Windows sessions run on the ConPTY backend with no durable host
.

Production daemon code reaches a host only through `DurableProcess`
(`createDurableProcess()` / `durableProcessFor()`, `@podium/process/durable`); the raw
`spawnHostAgent`, `attachHostAgent`, `hostHasSession`, `killHostSession` and
`listLiveHostLabels` stay exported for tests and the adapter. They are async, so process
creation and listing never block the interactive loop; the
`durable-host-sync-async-twins` deletion-audit item guards this boundary at zero.

What already runs is adopted, never restarted. A session a C host started by an older
daemon is located and attached like any other, because both hosts speak the one protocol
in `src/host.ts`: adoption is by socket, not by binary. Every release before POD-4986 ran
its sessions on abduco, and those are adopted too: nothing spawns on abduco any more,
but `createDurableProcess()` carries an adoption-only `abducoAdoptionAdapter()` next to
the host, so locate probes the host's directory first and abduco's second, the census
lists both, and attach, has and kill work (`attachAbducoAgent`, `abducoHasSession`,
`killAbducoSession`, `listLiveAbducoLabels` in `src/abduco.ts`); its create paths refuse.
The native TypeScript client in `src/abduco-client.ts` speaks the released masters'
unix-socket protocol directly. Attachment is size-neutral and requires no abduco
binary on PATH, compiler, vendored source or embedded helper. A named instance still
pins `ABDUCO_SOCKET_DIR`, so its legacy sessions are found where the older daemon put
them. This compatibility layer is marked for deletion once no running abduco session
can remain. The daemon's `--backend abduco` and `PODIUM_DURABLE_BACKEND=abduco` are
ignored with a warning.

On Linux each host is additionally wrapped in a transient `systemd-run --user --scope`
(`src/scope.ts`) so a redeploy's cgroup kill cannot reach it and an agent's CPU/IO
weight sits below the daemon's; `PODIUM_NO_SCOPE=1` turns that off for tests and
non-systemd hosts.

### Framing, redraw, OSC scan — `src/session.ts`, `src/osc-title.ts`, `src/osc-status.ts`

The host keeps [OSC 7501 program status](https://www.superlogical.com/rex/docs/build/program-status)
on every PTY. Set `DurableSpawnOptions.agentStatus` only for a harness with a status
reducer. It enables the host's fixed feature-detection reply, even with no viewer
attached. The option defaults to false. A level 3 host already running stays
attachable and produces no status events.

`createStatusScanner().push(chunk)` returns the complete reports in order.
`DurableAttachment.onStatus` on a host gives a new subscriber the current records
(root id `''` first), then changes from live output and pictures. A tail attachment
can call `requestPicture()` to recover missed reports. Repeated pictures and
historical `replay()` calls do not repeat known reports. Treat decoded text as
untrusted plain text.

`wrapPty` turns raw PTY output into sequenced base64 `AgentFrame`s, and forces
*genuine* repaints: `redraw()` shrinks one row and restores only after the child
emits a frame in response (a timer-based restore races the child's scheduling, the
net size never changes, and no repaint happens), with Ctrl-L for idle shells that
ignore `SIGWINCH` altogether. `createTitleScanner` lifts the OSC 0/1/2 title the
child sets — how agents announce their human-facing name.

Callers must keep PTY-size operations gated on client `viewState`; that gating is
the foundation of visibility behavior and lives with the caller (the daemon), not
here.

## Tests

`src/*.test.ts` plus `test/` — `test/pty-behavior/spec.ts` is the
`Bun.Terminal` behavior matrix. These tests spawn real PTYs: they are
excluded from the unit lane and reap by explicit PID, never `pkill -f`.
