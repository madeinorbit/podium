/**
 * THE STARTS THAT WAIT FOR A SANDBOX (POD-9344; docs/design/cloud-sandboxes.md 3.3 and 4): what
 * happens to them when the sandbox could not be made, and when it is asked for again.
 *
 * A sandbox that failed before its daemon ever connected will run nothing: the starts in it fail
 * with the sandbox's own sentence, their tasks are put back as after any start that never ran, and
 * the commands that waited for it end. Each start keeps its plan, so `cloud.retry` (the same
 * sandbox made again) and a move to another machine start the same session with its first prompt.
 *
 * Rows only, in the caller's transaction, in whichever process learned of the failure: the control
 * plane's report (an api process) or a cloud job (the background worker).
 */
import type { MachineId } from '@podium/model'
import type { WriteScope } from '@podium/sync'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { SessionRow } from '../../store/types'
import type { SyncCommandWriter } from '../../write-contexts'
import { announceEnded, commandEndedContext } from '../machine-commands/commands'

/** What a session shows for a start whose sandbox could not be made. */
export const sandboxFailureSentence = (reason: string): string => `Couldn't start: ${reason}`

/** Whose write a restart is: the member's command that asked for it. */
export type StartsWriter = SyncCommandWriter

/** One commit of the sessions' system writer, in the caller's transaction. */
async function commitStarts(
  store: SessionStore,
  write: (scope: WriteScope) => Promise<void>,
): Promise<void> {
  const { ledger } = commandEndedContext(store)
  await asSystemWrite(
    async () => await ledger.writes.system('sessions.lifecycle').commit({ write }),
  )
}

const waitsForMachine = (row: SessionRow): boolean =>
  !row.deletedAt && row.status === 'starting' && Boolean(row.startWaitsOn)

/** The sandbox failed before its daemon connected: end what waits for it, with its sentence. */
export async function failSandboxStarts(
  store: SessionStore,
  machineId: MachineId,
  reason: string,
  now: number,
): Promise<void> {
  const waiting = (await store.sessions.sessionsOnMachine(machineId)).filter(waitsForMachine)
  if (waiting.length > 0) {
    // Loaded when first needed: the session start's module brings the session commands with it.
    const { failWaitingStart } = await import('../sessions/clone-start')
    await commitStarts(store, async (scope) => {
      for (const { id } of waiting) {
        // Read again: a task's first start takes the sessions that joined it along.
        const row = await store.sessions.getSession(id)
        if (!row || !waitsForMachine(row)) continue
        await failWaitingStart(
          store,
          scope,
          row,
          sandboxFailureSentence(reason),
          new Date(now).toISOString(),
          { startWaitsOn: row.startWaitsOn ?? null, machineId },
          true,
        )
      }
    })
  }
  const ended = await store.machineCommands.endUnsentOfMachine(machineId, 'failed', reason, now)
  if (ended.length > 0) await announceEnded(commandEndedContext(store), ended)
}

/** The sandbox is made again: start what failed with it. A start that cannot is left as it is. */
export async function restartSandboxStarts(
  store: SessionStore,
  machineId: MachineId,
  writer: StartsWriter,
  now: number,
): Promise<void> {
  const { restartablePlan, restartPlannedStart } = await import('../sessions/planned-restart')
  const failed = (await store.sessions.sessionsOnMachine(machineId)).filter(
    (row) => restartablePlan(row) !== undefined,
  )
  if (failed.length === 0) return
  // The start that makes a task's worktree goes before the ones that wait for its run.
  failed.sort(
    (a, b) =>
      Number(restartablePlan(a)?.afterRun !== undefined) -
      Number(restartablePlan(b)?.afterRun !== undefined),
  )
  await writer.commit({
    write: async (scope) => {
      for (const row of failed) {
        const refused = await restartPlannedStart(
          store,
          scope,
          row,
          machineId,
          new Date(now).toISOString(),
        )
        // Nothing else wrote these rows under this lock: a refusal is the machine's own (a full
        // backlog), and undoes the whole retry.
        if (refused !== undefined) throw new Error(`sandbox retry: ${refused.refused}`)
      }
    },
  })
}
