/**
 * A sleep is two short job runs separated by a machine command. Its end, like a
 * provider's, arrives in a different process. The cloudMachine record carries
 * status for this internal command. A daemon can veto a stale idle decision.
 */
import type { MachineId } from '@podium/model'
import { PrepareSleepBody } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { CloudMachineRow } from '../../store/cloud-machines'
import { deleteCommandFiles } from '../machine-commands/command-files'
import {
  cancelMachineCommand,
  createMachineCommand,
  MACHINE_COMMANDS_NUDGE,
} from '../machine-commands/commands'
import {
  defineCommandKind,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands/kinds'
import { nudgeMachine } from '../machine-nudges'
import { scheduleCloudMachineJob } from './jobs-refs'
import { type IdleSleepDue, idleStillCurrent } from './power'
import { orderProjectResumes } from './project-hooks'
import {
  recordSaves,
  SAVE_FILES,
  saveProblemOf,
  saveRequestOf,
  UNREACHABLE_TEXT,
  unsavedWork,
} from './saves'

const KIND = 'cloud.prepareSleep'
// The cloudMachine record carries the command's status and failure sentence.
defineCommandKind<PrepareSleepBody>({
  kind: KIND,
  schema: PrepareSleepBody,
  files: { out: SAVE_FILES },
  // What to save, from the rows of the moment the daemon takes the stop (POD-9333).
  prepare: async (command, store) => ({
    ...PrepareSleepBody.parse(command.body),
    save: await saveRequestOf(store, command.machineId),
  }),
})

export const prepareId = (id: MachineId, generation: number) => `prepare-sleep:${id}:${generation}`
const endId = (id: MachineId, generation: number) => `prepare-end:${id}:${generation}`

/** What a person reads when the work could not be saved. The sandbox keeps running. */
export const SAVE_FAILED_TEXT =
  'Its work could not be saved in Podium, so the sandbox stays on. Podium tries again when it is idle.'
export const DELETE_SAVE_FAILED_TEXT =
  'Its work could not be saved in Podium, so the sandbox was not deleted. Try again, or delete it without saving.'

/** How long a delete waits for a sandbox that does not answer: then its last save counts. */
export const LAST_SAVE_WAIT_MS = 10 * 60_000

/**
 * THE LAST SAVE, before a sandbox is deleted (POD-9333): the clean stop of a sleep, which saves
 * first. It waits for the daemon; one that does not come in time leaves the save before.
 */
export async function orderLastSave(
  store: SessionStore,
  machineId: MachineId,
  generation: number,
  now: number,
  byItself?: true,
) {
  const row = await store.cloudMachines.get(machineId)
  if (row?.powerDesired !== 'deleted' || row.generation !== generation || row.operationRef) return
  const id = endId(machineId, generation)
  await store.cloudMachines.setOperation(machineId, generation, { kind: 'preparing-end', ref: id })
  await createMachineCommand(
    store,
    {
      id,
      machineId,
      kind: KIND,
      partition: 'cloud',
      body: { generation, end: byItself ? 'by-itself' : 'asked' },
      startBy: now + LAST_SAVE_WAIT_MS,
    },
    { now },
  )
}

/**
 * Nobody asked for this delete, and nobody could save first: nothing is lost by itself. The sandbox
 * sleeps on, by its provider alone, since there is no daemon to stop it cleanly; a person reads
 * why, and the delete is tried again a day later (`judgeSandbox`).
 */
async function keepUnreached(store: SessionStore, row: CloudMachineRow, now: number) {
  const { machineId } = row
  const generation = await store.cloudMachines.setDesired(machineId, 'asleep', row.generation)
  if (generation === undefined) return
  await store.cloudMachines.setEnd(machineId, {
    saveProblem: UNREACHABLE_TEXT,
    deleteAt: new Date(now + 86_400_000).toISOString(),
  })
  await store.cloudMachines.setOperation(machineId, generation, {
    kind: 'prepared-sleep',
    ref: prepareId(machineId, generation),
  })
  if (row.purpose === 'sandbox')
    await orderProjectResumes(store, machineId, row.createdByUserId, generation)
  await scheduleCloudMachineJob(store, 'sleep', machineId, generation)
}

/** The stop before a delete ended: delete, or keep the sandbox and say why. */
async function lastSaveEnded(
  store: SessionStore,
  row: CloudMachineRow,
  command: MachineCommandView,
  now: number,
) {
  const { machineId, generation } = row
  await store.cloudMachines.setOperation(machineId, generation, null)
  const saved = command.state === 'succeeded' && (await recordSaves(store, machineId, command, now))
  const kept = saved ? await store.sandboxSaves.ofMachine(machineId) : []
  // It never took the stop: the sandbox cannot be reached, and its last save counts. One that took
  // it and cannot say how it ended (its daemon restarted) is there, and may hold unsaved work.
  const unreachable = command.state === 'expired'
  if (unreachable && PrepareSleepBody.parse(command.body).end === 'by-itself')
    return await keepUnreached(store, row, now)
  if ((saved && !unsavedWork(kept)) || unreachable) {
    if (unreachable) await store.cloudMachines.setEnd(machineId, { deleteUnsaved: true })
    await scheduleCloudMachineJob(store, 'delete', machineId, generation)
    return
  }
  await store.cloudMachines.setDesired(machineId, 'awake', generation)
  await store.cloudMachines.observe(machineId, {
    powerObserved: 'awake',
    observedAt: new Date(now).toISOString(),
    failureCode: 'save-failed',
    failureReason: (saved && saveProblemOf(kept)) || DELETE_SAVE_FAILED_TEXT,
  })
  await nudgeMachine(store, machineId, MACHINE_COMMANDS_NUDGE)
}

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
  if (row.purpose === 'sandbox')
    await orderProjectResumes(store, machineId, row.createdByUserId, generation)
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
  const now = command.endedAt ?? Date.now()
  const row = await store.cloudMachines.get(machineId)
  if (row?.operationKind === 'preparing-end' && row.operationRef === command.id) {
    await lastSaveEnded(store, row, command, now)
    return await deleteCommandFiles(store, [command.id])
  }
  if (row?.operationKind !== 'preparing-sleep' || row.operationRef !== command.id)
    return await deleteCommandFiles(store, [command.id])
  const { generation } = PrepareSleepBody.parse(command.body)
  const saved = command.state === 'succeeded' && (await recordSaves(store, machineId, command, now))
  await deleteCommandFiles(store, [command.id])
  if (saved) {
    if (row.failureCode === 'save-failed')
      await store.cloudMachines.observe(machineId, {
        powerObserved: row.powerObserved,
        observedAt: new Date(now).toISOString(),
        failureCode: null,
        failureReason: null,
      })
    await store.cloudMachines.setOperation(machineId, row.generation, {
      kind: 'prepared-sleep',
      ref: command.id,
    })
    await scheduleCloudMachineJob(store, 'sleep', machineId, generation)
    return
  }
  for (const resume of await store.machineCommands.openOfKind(machineId, 'cloud.projectResume'))
    await cancelMachineCommand(store, resume.id)
  // The daemon did not commit to a stop. A racing wake needs no provider call.
  await store.cloudMachines.setDesired(machineId, 'awake', row.generation)
  if (command.reason === 'save' || command.state === 'succeeded') {
    // It runs, and the next idle time tries again.
    await store.cloudMachines.observe(machineId, {
      powerObserved: 'awake',
      observedAt: new Date(now).toISOString(),
      failureCode: 'save-failed',
      failureReason: SAVE_FAILED_TEXT,
    })
  } else if (command.state !== 'skipped') {
    await store.cloudMachines.observe(machineId, {
      powerObserved: 'failed',
      observedAt: new Date(now).toISOString(),
      failureCode: 'prepare-sleep',
      failureReason: 'The sandbox could not stop cleanly. Try again.',
    })
  }
  await nudgeMachine(store, machineId, MACHINE_COMMANDS_NUDGE)
})
