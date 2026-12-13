/**
 * END A STORED MACHINE COMMAND AS ITS MACHINE WOULD (POD-7674). A test's fake daemon does not take
 * machine commands, so a command it is about stays waiting; this hands it over and ends it with
 * the state and result a daemon reports, in one transaction, running the kind's end handlers as
 * the machine command service does (`announceEnded`).
 */
import type { MachineCommandReportedEnd } from '@podium/protocol/daemon'
import { announceEnded, commandEndedContext } from '../modules/machine-commands'
import type { SessionStore } from '../store'

export async function endCommandAsMachine(
  store: SessionStore,
  id: string,
  ending: {
    readonly state: MachineCommandReportedEnd
    readonly reason?: string
    readonly result?: unknown
  },
  now: number = Date.now(),
): Promise<void> {
  await store.transact(async () => {
    const row = await store.machineCommands.get(id)
    if (!row) throw new Error(`no machine command ${id}`)
    await store.machineCommands.handOver({
      id,
      afterSeq: row.seq - 1,
      epoch: 1,
      bodyJson: row.bodyJson ?? 'null',
      now,
    })
    const ended = await store.machineCommands.endReported(id, row.machineId, {
      state: ending.state,
      reason: ending.reason ?? null,
      resultJson: ending.result === undefined ? null : JSON.stringify(ending.result),
      now,
    })
    if (!ended) throw new Error(`machine command ${id} could not be ended`)
    await announceEnded(commandEndedContext(store), [ended])
  })
}

/** The ids of the open `worktree.free` commands on `machineId` (the host by default). */
export async function openFreeCommands(
  store: SessionStore,
  machineId = store.hostMachine!.id,
): Promise<string[]> {
  return (await store.machineCommands.openOfKind(machineId, 'worktree.free')).map(
    (command) => command.id,
  )
}
