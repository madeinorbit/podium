/**
 * A sleep is two short job runs separated by a machine command. Its end, like a
 * provider's, arrives in a different process. The cloudMachine record carries
 * status for this internal command. A daemon can veto a stale idle decision.
 */
import type { MachineId } from '@podium/model'
import { PrepareSleepBody } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import { createMachineCommand, MACHINE_COMMANDS_NUDGE } from '../machine-commands/commands'
import { defineCommandKind, onCommandEnded } from '../machine-commands/kinds'
import { nudgeMachine } from '../machine-nudges'
import { scheduleCloudMachineJob } from './jobs-refs'
import { type IdleSleepDue, idleStillCurrent } from './power'

const KIND = 'cloud.prepareSleep'
// The cloudMachine record carries the command's status and failure sentence.
defineCommandKind({ kind: KIND, schema: PrepareSleepBody })

export const prepareId = (id: MachineId, generation: number) => `prepare-sleep:${id}:${generation}`

/** The last revocable point. The preparation and delivery barrier commit together. */
export async function orderSleep(
  store: SessionStore,
  machineId: MachineId,
  generation: number,
  idle: IdleSleepDue | undefined,
  now: number,
) {
  const row = await store.cloudMachines.get(machineId)
  if (row?.powerDesired !== 'asleep' || row.generation !== generation || row.operationRef) return
  const blocked = idle
    ? !(await idleStillCurrent(store, row, idle))
    : await store.machineCommands.hasOpen(machineId)
  if (blocked) {
    await store.cloudMachines.setDesired(machineId, 'awake', generation)
    return
  }
  const id = prepareId(machineId, generation)
  await store.cloudMachines.setOperation(machineId, generation, {
    kind: 'preparing-sleep',
    ref: id,
  })
  await createMachineCommand(
    store,
    {
      id,
      machineId,
      kind: KIND,
      partition: 'cloud',
      body: { generation, idle },
      startBy: now + 60_000,
    },
    { now },
  )
  // Resume goes ahead of every send that can now arrive, in its session's
  // ordinary FIFO. The run uses the normal credential, folder and resume
  // checks at hand-over. If the daemon vetoes sleep, a live run only rebinds.
  for (const session of await store.sessions.sessionsOnMachine(machineId)) {
    if (
      session.status !== 'live' ||
      session.archived ||
      session.deletedAt ||
      session.handoffTargetMachineId
    )
      continue
    await createMachineCommand(
      store,
      {
        id: `session-run:${session.id}:sleep:${generation}`,
        machineId,
        kind: 'session.run',
        partition: `session:${session.id}`,
        body: { sessionId: session.id, wish: { origin: 'request' } },
        ...(session.ownerUserId ? { onBehalfOf: session.ownerUserId } : {}),
      },
      { now, afterSleep: true },
    )
  }
}

onCommandEnded(KIND, async (command, { store }) => {
  const { machineId } = command
  const row = await store.cloudMachines.get(machineId)
  if (row?.operationKind !== 'preparing-sleep' || row.operationRef !== command.id) return
  const { generation } = PrepareSleepBody.parse(command.body)
  if (command.state === 'succeeded') {
    await store.cloudMachines.setOperation(machineId, row.generation, {
      kind: 'prepared-sleep',
      ref: command.id,
    })
    await scheduleCloudMachineJob(store, 'sleep', machineId, generation)
    return
  }
  // The daemon did not commit to a stop. A racing wake needs no provider call.
  await store.cloudMachines.setDesired(machineId, 'awake', row.generation)
  if (command.state !== 'skipped') {
    await store.cloudMachines.observe(machineId, {
      powerObserved: 'failed',
      observedAt: new Date(command.endedAt ?? Date.now()).toISOString(),
      failureCode: 'prepare-sleep',
      failureReason: 'The sandbox could not stop cleanly. Try again.',
    })
  }
  await nudgeMachine(store, machineId, MACHINE_COMMANDS_NUDGE)
})
