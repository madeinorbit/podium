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
`build` runs inside the create's unit of work, in any process, an api process included: it
reads and writes rows only, through the context's `writer` and `now`. Other row work belongs
there too; `session.interrupt` withdraws a queued send in the same transaction. A build can
answer without a machine (`RequestAnswered`): the record ends at once and no command exists.
`recordResult` is a result the record carries from creation, for the end to read.
For a server-only kind, `status.allowed` controls access to its existing records.
`ended` is optional database work before settlement; here it retires redundant shells.

The daemon handler is `apps/daemon/src/runtime/worktree-free-command.ts`.
It returns its result and named reason. It reports no steps.
Authors add no client models, status strip, or command line verbs to show status.

## Steps of a long command

A command that runs for minutes can say which step it is at. The daemon handler calls
`context.progress('downloading')`; the declaration names each step and its line:

```ts
  stages: {
    downloading: 'Downloading the installer',
    installing: 'Installing',
  },
```

`progress` never throws and never waits. A step name is at most 64 characters. The daemon
sends at most one step per command every 2 seconds, the newest, as the value report
`machineCommandProgress`. The server writes it to the running record's `stage`, so each new
step is one change-log row. The command's end drops a step that has not been sent yet. A step
the reader does not know shows by its name after the running line.
Steps are coarse names only. Percentages, bytes and log lines are a live value of the record,
built with the first kind that needs one. Do not put them in a step.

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
Choose `record: 'on-request'` for a kind that a person asks for through `status.request` and the
server also creates by its own id. Only the request writes a record; the server's own commands
get none. `session.interrupt` uses it for access stops.

## Keeping an older record shape

A kind whose record result and error codes are older than its declaration maps the command's
end itself, with the declaration's `outcome(command, record, machineName)`. It reads the
command's state, reason and result, and the record's result and cancel request. It returns the
record's end, or `undefined` for the shared mapping. `sessionInterruptStatus` is the example.
New kinds do not need it.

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
