/**
 * WHAT FOLLOWS A CLONE ONTO ANOTHER MACHINE, NAMED BY THE CLONE'S ID (POD-8115).
 *
 * A start that needs a repository on a machine that lacks it creates `repo.clone`
 * (`ensureRepoOnMachine`), and what follows the clone is written in the clone's end handler, in
 * the transaction that ended it, wherever it ended. Which flow the clone serves is named by its
 * id, from a CLOSED set of prefixes kept in this file, never by free text and never by a map one
 * process filled: a new caller is a design change and a line here.
 *
 * `repo.clone` has a status, so its command id is its record's (`effect:<effect id>`, POD-8015):
 * the follow-up is spelled in the effect id.
 *
 * | flow                         | effect id                                  | owner    |
 * |------------------------------|--------------------------------------------|----------|
 * | a new session's first start  | `eff_clone-start_<session id>_<run number>`  | POD-8115 |
 * | a branch transfer            | `eff_clone-branch_<session id>_<run number>` | POD-8071 |
 * | a session handoff            | `eff_clone-handoff_<move id>`                | POD-8072 |
 * | a deleted sandbox's return   | `eff_clone-return_<machine id>_<run number>` | POD-9333 |
 *
 * A prefix is added with the code that creates it: no flow here waits on a clone nothing creates.
 *
 * THE RUN NUMBER makes one id name one run of one start (POD-8058 rule 3c): the session row's
 * lifecycle revision when the start was written, so a start asked for again (a new revision)
 * clones under a new id. An id that already names an ENDED clone is a broken invariant.
 */
import type { MachineId, SessionId } from '@podium/model'
import {
  type CommandEndedContext,
  effectIdOfCommand,
  type MachineCommandView,
} from '../machine-commands'

/** A session's start a clone serves: its first start, or the branch transfer of an issue's start. */
export type CloneOfStart = {
  /** `start`: a new session's first start; `branch`: the branch transfer of an issue's start. */
  readonly kind: 'start' | 'branch'
  readonly sessionId: SessionId
  readonly run: number
}

/** The flows a clone can serve, by its id: a start, or a session's move (its own id is unique). */
export type CloneFollowUp =
  | CloneOfStart
  | { readonly kind: 'handoff'; readonly moveId: string }
  | { readonly kind: 'return'; readonly machineId: MachineId; readonly run: number }

/** How the clone and its registration ended, for the flow that follows it. */
export type CloneOutcome = { readonly repoPath: string } | { readonly failed: string }

const PREFIX = {
  start: 'eff_clone-start_',
  branch: 'eff_clone-branch_',
  handoff: 'eff_clone-handoff_',
  return: 'eff_clone-return_',
} as const

/** The effect id of the clone a flow needs. */
export function cloneEffectId(followUp: CloneFollowUp): string {
  if (followUp.kind === 'handoff') return `${PREFIX.handoff}${followUp.moveId}`
  const of = followUp.kind === 'return' ? followUp.machineId : followUp.sessionId
  return `${PREFIX[followUp.kind]}${of}_${followUp.run}`
}

/** The flow a clone's command id names, or `undefined` for a clone no flow waits on. */
export function cloneFollowUpOf(commandId: string): CloneFollowUp | undefined {
  const effectId = effectIdOfCommand(commandId)
  if (effectId === undefined) return undefined
  if (effectId.startsWith(PREFIX.handoff)) {
    const moveId = effectId.slice(PREFIX.handoff.length)
    return /^mov_[0-9a-f-]{36}$/.test(moveId) ? { kind: 'handoff', moveId } : undefined
  }
  for (const kind of ['start', 'branch', 'return'] as const) {
    if (!effectId.startsWith(PREFIX[kind])) continue
    const rest = effectId.slice(PREFIX[kind].length)
    const cut = rest.lastIndexOf('_')
    if (cut <= 0) return undefined
    const run = Number(rest.slice(cut + 1))
    if (!Number.isSafeInteger(run) || run < 0) return undefined
    const of = rest.slice(0, cut)
    return kind === 'return'
      ? { kind, machineId: of as MachineId, run }
      : { kind, sessionId: of as SessionId, run }
  }
  return undefined
}

/** Whether a command id names a clone a session start waits on (a client's "Cloning"). */
export const isCloneOfStart = (commandId: string): boolean => {
  const followUp = cloneFollowUpOf(commandId)
  return followUp?.kind === 'start' || followUp?.kind === 'branch'
}

/**
 * THE ONE SWITCH, in the clone's ending transaction: the flow the id names goes on with the
 * repository's path, or ends with the reason. Database only; nothing here throws for an expected
 * case (the flow's own functions answer a missing row, a row that moved on and a refused next
 * command as outcomes).
 */
export async function afterClone(
  command: MachineCommandView,
  ctx: CommandEndedContext,
  outcome: CloneOutcome,
): Promise<void> {
  const followUp = cloneFollowUpOf(command.id)
  if (followUp === undefined) return
  // Loaded when first needed: this file is loaded with the clone kind by every role, and the
  // session start's module brings the session commands with it.
  switch (followUp.kind) {
    case 'start': {
      const { continueStartAfterClone } = await import('../sessions/clone-start')
      await continueStartAfterClone(command, ctx, followUp, outcome)
      return
    }
    case 'branch': {
      const { continueTransferAfterClone } = await import('../issues/branch-transfer')
      await continueTransferAfterClone(command, ctx, followUp, outcome)
      return
    }
    case 'return': {
      const { returnCloneEnded } = await import('../cloud/return')
      await returnCloneEnded(command, ctx, outcome)
      return
    }
    case 'handoff': {
      const { continueMoveAfterClone } = await import('../sessions/handoff/move')
      await continueMoveAfterClone(command, ctx, followUp.moveId, outcome)
      return
    }
  }
}
