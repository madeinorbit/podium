# Machine command status

A machine command a person can cause or should know about has a status.
Use the effect record. If a natural record already changes with the command, use it instead.
A message or session row can be that record. Say so in a comment at the kind's declaration.
A kind adds no status table, record kind, sync code, timer, or wait in a server process.
The mechanism creates and settles status in the command's transaction. The api and machine roles are separate
processes. A request reads rows, creates a machine command, or asks a machine query.

## What to write

Use `defineCommandStatus` from `@podium/protocol/command-status`. Export the declaration from
`packages/protocol/src/command-status/index.ts` so every client app knows it.
This declaration is copied from `packages/protocol/src/command-status/worktree-free.ts`.
Its result types, shortfall names, and detail limit are defined in the same file.

```ts
export const worktreeFreeStatus = defineCommandStatus<Result, Shortfall>({
  kind: 'worktree.free',
  title: 'Remove worktree',
  running: 'Removing the worktree',
  done: (result) => {
    if (result.outcome === 'gone') return 'The worktree was already gone'
    if (result.branch) return `Worktree removed; branch ${result.branch} kept`
    return result.head
      ? `Worktree removed; commit ${result.head.slice(0, 12)} is kept by another ref`
      : 'Worktree removed'
  },
  cancel: 'before-start',
  shortfall: (result) =>
    (SHORTFALLS as readonly string[]).includes(result.outcome ?? '')
      ? (result.outcome as Shortfall)
      : undefined,
  detail: (result) => {
    if (result.outcome === 'refused' && result.reason) return [result.reason]
    if (result.outcome !== 'kept-dirty' || !result.changes?.length) return undefined
    const shown = result.changes.slice(0, CHANGES_SHOWN)
    const more = result.changes.length - shown.length
    return more > 0 ? [...shown, `… and ${more} more`] : shown
  },
  reasons: {
    'kept-dirty':
      "Stopped. The worktree has unsaved changes and was kept. Remove it with 'discard changes', or resume.",
    'in-use': 'A session is still running in the worktree. End it, then remove the worktree again.',
    refused:
      'Git would not remove it. See the detail; remove it by hand if it is not a linked worktree.',
    'repo-busy': 'The repository was busy; try again.',
    'git-locked': 'Git is locked by another process. Wait for it to finish, then try again.',
    'git-failed': 'Git could not remove the worktree. See the detail and try again.',
    'park-failed':
      'The session could not be stopped, so the worktree was kept. Try stopping it again.',
    'shell-removal-refused':
      'The worktree was removed, but a shell could not be removed from its machine.',
  },
})
```

`shortfall` marks a successful machine result as failed when it falls short for the person.
Choose `cancel`: `never`, `before-start`, `any-time`, or `abandon`.
`abandon` allows stopping the wait after hand-over only while the machine is offline.
It ends the record `unknown`; the machine may still do the work.

In `apps/server/src/modules/issues/worktree-free-command.ts`, `defineCommandKind` has a
`status` block. These fields are copied from it:

```ts
    view: worktreeFreeStatus,
    about: (body): EffectTarget => ({ kind: 'issue', id: body.issueId }),
    supersede: true,
    ended: releaseFreedShells,
```

`view` names the shared declaration. `about(body, machineId)` chooses the record's target and
who sees it. It may return `undefined` when a natural record already carries the status.
For a person's direct request, add `status.request`: `input` validates input,
`allowed` checks live permissions, and `build` returns machine, partition, and body or a refusal.
Use the supplied context's store and modules. `createMachineCommand` writes the record by default.
For a server-only kind, `status.allowed` controls access to its existing records.
`ended` is optional database work before settlement; here it retires redundant shells.

The daemon handler is `apps/daemon/src/runtime/worktree-free-command.ts`.
It returns its result and named reason. It has no progress stages.
The shared mechanism has no command progress API yet; do not add a per-kind substitute.
Authors add no client models, status strip, or command line verbs to show status.

## Reasons and waiting

A reason is a name in the declaration's `reasons` or in `COMMAND_REASONS` in
`packages/protocol/src/command-status/reasons.ts`. Its text says what happened and what to do.
Put changing detail in the result. `detail` selects the lines a person needs.
Never put error output, paths, or other free text in the reason.

Never write "offline" or "queued" to the database. A pending record and the machine's online
value tell the client app which text to show. Reconnecting changes no status record.
Cancellation sets the record's cancel request and cancels its command in one transaction.
After hand-over, a cancel request is not proof the machine stopped.

## Cleanup and volume

Set `supersede: true` when a newer attempt replaces older ended statuses of the same kind on
the same target. It removes them in the new record's transaction and leaves open records alone.
Choose `record: 'on-trouble'` for frequent, server-decided commands that almost always succeed.
It writes only an already-ended failed or unknown record. With `supersede`, a later success
also clears earlier trouble. A person's request normally needs the default `record: 'always'`.

## Tests and command line

A new kind tests every end state and its text, including shortfalls and named reasons.
Keep its machine offline, then reconnect. Restart the server between creation and result.
Cancel before and after hand-over, under the declared rule. Exercise separate api and machine
processes so the result never depends on which process accepted the request.

Use `podium issue remove-worktree <ref> --wait[=seconds] --json` for the worked example.
`--wait` defaults to 60 seconds; `--json` prints one object with the record and status text.
Without `--wait`, creation prints the id and status and exits 0. Follow that record id with
`podium command show <id> --wait`; cancel with `podium command cancel <id>`.
List records with `podium command list --issue <ref>` (or `--session <id>` / `--machine <id>`).
A status read exits 0 for succeeded, 1 for failed/cancelled/expired/unknown, or 75 if still open.
A wait timeout leaves the command running. Usage errors exit 2. List and accepted cancel exit 0;
an accepted cancel does not mean the command has ended.
