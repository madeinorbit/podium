# Disposable server-transfer acceptance

This opt-in lane proves server moves between three fresh Linux containers: source, target, and an unrelated observer daemon. Each machine launches one real top-level Podium parent, which owns and reconciles its server and daemon children throughout promotion and source retirement. Every machine has separate named state and agent-home volumes, shares only a private Docker network and a fixture coordination volume, and never mounts the operator's Podium state. There is deliberately no edge proxy: the browser client begins at `source:18787`, the candidate is probed at `target:18787`, and both the client and observer must move directly to that target address.

Run it from a dependency-complete checkout:

```bash
PODIUM_DOCKER_TRANSFER=1 bun run test:acceptance:server-transfer
```

The lane runs the G1-G12 matrix as thirteen fresh Compose projects (G4 has two transport variants):

1. **G1 — success:** writes an issue and workspace files before the move, holds the package's first chunk (the source is fenced and the package already cut) and proves a write is refused then, then proves exact configured port, authenticated candidate reachability, imported state without the refused write, target health, direct observer URL persistence/reconnection, browser-client relocation, source daemon reconnection, and live shell continuity. It then checks that the old address tells a machine, and nobody else, where the server went (POD-9199).
2. **G2 — large package:** as G1 with a 600 MiB workspace file, larger than the 512 MiB the old file copy allowed; the target holds the file at its full size (POD-9043).
3. **G3 — delayed promotion:** holds the promote request and proves generic operation projection shows `fence` done and `cutover` running without a recovery ask, while the source rejects writes.
4. **G4a — dropped promote reply:** lets promotion happen but drops its reply, then proves `commit-uncertain`, generic recovery, target proof reconciliation, and safe retirement.
5. **G4b — dropped promote request:** drops the first request and proves recovery sends a byte-identical promote object before converging.
6. **G5 — crash after promotion:** kills the source's machine process after promote (its parent stays up) and proves that it starts again for recovery, target control reconnection, durable commit-before-ack ordering, and generic recovery convergence.
7. **G6 — cancellation:** cancels while the target's reservation is held (the last step a cancel can undo) and proves the operation history, journal, target cleanup, source writability, active agent, and shell all converge safely.
8. **G7 — validation retry:** corrupts only the first validation result, proves a failed move, then succeeds through a new operation linked by `retryOf`.
9. **G8 — source restart under the fence:** kills the source after the target accepted a package chunk; the source boots for recovery with a `source-fenced` journal, the recovery ask aborts the move, the target drops its stage, the source serves again, and a new move succeeds.
10. **G9 — desktop continuity:** repeats a live move with a pre-existing `SocketHub` client connected directly to the source and proves the relocation frame makes it connect directly to the target, reattach to the same session, and execute input after the backend changes.
11. **G10 — pre-promote reclaim:** injects a one-shot failure after sealing but before promotion, proves the source is writable and cleanup complete, then succeeds through a linked retry.
12. **G11 — server restart during the copy:** kills the source server while the target's reservation is held and proves the move ends as failed with the reason (an orderly stop closes the machine links first), that the target drops its stage once it is back, and that the next move succeeds without another restart (POD-9201).
13. **G12 — machine process crash after the validation:** kills the source's machine process alone, before the fence, and proves that the same move goes on and ends moved.

The source, target, and observer supervisors publish process/config/journal summaries into the coordination volume so assertions do not cross-mount either machine's state. A test-only `codex` executable runs the repository's keyecho fake-agent jig; no real agent CLI, credentials, network model call, or LLM quota is used. The command exits successfully with an explicit `SKIP` when opt-in is absent or Docker is unavailable.
