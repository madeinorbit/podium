/**
 * WHAT THE CONTROL PLANE SAID, WRITTEN TO A CLOUD MACHINE'S ROW (POD-8516; design record
 * docs/design/cloud-machines.md 5.5).
 *
 * Three writers share this: the control plane's end report (`operation-ended-route.ts`), a
 * lifecycle job that learned the end from its own call (`jobs.ts`), and the reconcile job. Each
 * calls it inside its own short transaction, never around a call to the control plane.
 *
 * A cloud machine observed `deleted` is revoked as Remove machine revokes one
 * (`machines/revoke.ts`): its grants go, its row is marked revoked, its machine commands end and
 * the settings audit records it. The audit names the system: the member who asked for the delete
 * is on the command's own receipt.
 */
import { createLogger } from '@podium/logger'
import { agentWorks, type CloudMachinePowerObserved, type MachineId } from '@podium/model'
import type { CloudFailure, CloudOperationKind, CloudRuntimeWireState } from '../../cloud-runtime'
import type { SessionStore } from '../../store'
import type { CloudMachineObservation, CloudMachineRow } from '../../store/cloud-machines'
import { readingsOf } from '../live-readings/session-now'
import { endCommandsOfDeletedMachine } from '../machine-commands'
import { MACHINE_COMMANDS_NUDGE } from '../machine-commands/commands'
import { nudgeMachine } from '../machine-nudges'
import { revokeMachineRows } from '../machines/revoke'
import { forgetSandboxLogins } from '../machines/sandbox-login'
import { failLoginWaits, loginWaitsOn } from '../sessions/login-start'
import { advanceQueue, fallBack, PREFERRED_CREATE, queueStart, waitForProvider } from './capacity'
import { scheduleCloudReconcile } from './jobs-refs'
import { SAVE_WAKE, wakeOnUse } from './power'
import { orderLastSave } from './prepare-sleep'
import { orderProjectResumes } from './project-hooks'
import { newSandboxFailed, parkRunning, sandboxGone } from './return'
import { failSandboxStarts } from './sandbox-starts'
import { UNREACHABLE_TEXT } from './saves'

const log = createLogger('server:cloud')

/** The sentence for a runtime the control plane no longer knows (design 5.5: "machine lost"). */
export const MACHINE_LOST = 'This cloud machine was lost. Delete it and create a new one.'

/** The sentence for an operation that did not end in time. */
export const OPERATION_TIMED_OUT = 'The cloud did not finish in time. Try again.'

/** The code and the sentence for a sandbox that runs, but whose daemon never connected. */
export const NO_CONNECTION_CODE = 'no-connection'
export const NO_CONNECTION = 'The sandbox started but did not connect to Podium.'

/** How long a sandbox that is up may take to connect for the first time (POD-9490). */
export const CONNECT_DEADLINE_MS = 3 * 60_000

/** A runtime state as the row's `power_observed`. `quarantined` reads as failed to a member. */
export function observedOf(state: CloudRuntimeWireState): CloudMachinePowerObserved {
  return state === 'quarantined' ? 'failed' : state
}

/** The state a requested operation puts the machine in while it runs. */
export function inFlightOf(kind: CloudOperationKind): CloudMachinePowerObserved | undefined {
  switch (kind) {
    case 'create':
      return 'provisioning'
    case 'wake':
      return 'waking'
    case 'sleep':
      return 'sleeping'
    case 'delete':
      return 'deleting'
    case 'restore':
      return 'restoring'
    default:
      return undefined
  }
}

/** The states an operation is still running in. */
export const IN_FLIGHT: ReadonlySet<CloudMachinePowerObserved> = new Set([
  'provisioning',
  'waking',
  'sleeping',
  'deleting',
  'restoring',
])

/** How long an in-flight state may last before the reconcile job fails it (design 5.5). */
export function deadlineMs(observed: CloudMachinePowerObserved): number {
  return observed === 'provisioning' ? 10 * 60_000 : 5 * 60_000
}

/** An observation from a runtime state and its failure. */
export function observationOf(
  state: CloudRuntimeWireState,
  failure: CloudFailure | null,
  observedAt: string,
): CloudMachineObservation {
  const powerObserved = observedOf(state)
  return powerObserved === 'failed'
    ? {
        powerObserved,
        observedAt,
        failureCode: failure?.code ?? (state === 'quarantined' ? 'quarantined' : 'control-plane'),
        failureReason: failure?.message ?? 'The cloud machine failed.',
      }
    : { powerObserved, observedAt, failureCode: null, failureReason: null }
}

/** A failure Podium decided itself: a lost runtime, a timeout, a refused request. */
export function failureObservation(
  code: string,
  reason: string,
  observedAt: string,
): CloudMachineObservation {
  return { powerObserved: 'failed', observedAt, failureCode: code, failureReason: reason }
}

/** Whether writing `observation` would change the row. */
export function changes(row: CloudMachineRow, observation: CloudMachineObservation): boolean {
  return (
    row.powerObserved !== observation.powerObserved ||
    row.failureCode !== observation.failureCode ||
    row.failureReason !== observation.failureReason
  )
}

/**
 * Write `observation` to the row of `machineId`, in the caller's transaction; a machine observed
 * deleted is revoked in the same transaction. Answers whether the row changed.
 */
export async function observeCloudMachine(
  store: SessionStore,
  row: CloudMachineRow,
  seen: CloudMachineObservation,
): Promise<boolean> {
  let observation = seen
  if (
    seen.failureCode === 'platform-lost' &&
    row.purpose === 'sandbox' &&
    !(await store.machines.awaitsEnrollment(row.machineId))
  ) {
    // Its disk is gone, whoever deleted it: what is saved of it is what comes back (POD-9333).
    await store.cloudMachines.setDesired(row.machineId, 'deleted', row.generation)
    observation = {
      powerObserved: 'deleted',
      observedAt: seen.observedAt,
      failureCode: null,
      failureReason: null,
    }
  }
  // Deleted by its provider, not by Podium: nothing waits for it to wake.
  if (
    observation.powerObserved === 'deleted' &&
    row.powerDesired !== 'deleted' &&
    observation === seen
  )
    await store.cloudMachines.setDesired(row.machineId, 'deleted', row.generation)
  if (row.operationKind === SAVE_WAKE.auto || row.operationKind === SAVE_WAKE.asked) {
    const byItself = row.operationKind === SAVE_WAKE.auto ? true : undefined
    const now = Date.parse(observation.observedAt)
    if (observation.failureCode === 'no-capacity') {
      await waitForProvider(
        store,
        row,
        'wake',
        observation.observedAt,
        byItself,
        observation.failureReason,
      )
      return true
    }
    if (observation.powerObserved === 'awake') {
      await store.cloudMachines.observe(row.machineId, observation)
      await store.cloudMachines.setOperation(row.machineId, row.generation, null)
      await orderLastSave(store, row.machineId, row.generation, now, byItself)
      return true
    }
    if (observation.powerObserved === 'failed' || observation.powerObserved === 'asleep') {
      // The wake itself failed. Keep the disk and let a later delete try again.
      await store.cloudMachines.setDesired(row.machineId, 'asleep', row.generation)
      await store.cloudMachines.setEnd(row.machineId, {
        saveProblem: UNREACHABLE_TEXT,
        deleteAt: byItself ? new Date(now + 86_400_000).toISOString() : null,
      })
      observation = { ...observation, powerObserved: 'asleep' }
    }
  }
  if (row.operationKind === PREFERRED_CREATE && row.powerDesired === 'awake') {
    if (
      observation.failureCode === 'provider-refused' ||
      observation.failureCode === 'provider-unavailable'
    ) {
      await fallBack(store, row, observation.observedAt)
      return true
    }
    // The disk now has a home. A successful return shows the ordinary
    // create's restoration notice, even when it started on a full host.
    if (observation.powerObserved === 'awake' && row.operationRef)
      await store.cloudMachines.setOperation(row.machineId, row.generation, {
        ref: row.operationRef,
        kind: 'create',
      })
  }
  if (
    row.powerDesired === 'awake' &&
    observation.failureCode === 'no-capacity' &&
    (row.operationKind === 'create' ||
      row.operationKind === PREFERRED_CREATE ||
      row.operationKind === 'wake')
  ) {
    await waitForProvider(
      store,
      row,
      row.operationKind === 'wake' ? 'wake' : 'create',
      observation.observedAt,
      undefined,
      observation.failureReason,
    )
    return true
  }
  if (row.capacityWait && observation.powerObserved === 'failed')
    await store.cloudMachines.setCapacity(row.machineId, row.generation, null, row.startOrder)
  // A routine "still awake" report says nothing about the daemon's failed save.
  // A successful save clears its own warning in prepare-sleep.
  if (
    row.failureCode === 'save-failed' &&
    observation.powerObserved === row.powerObserved &&
    observation.failureCode === null
  )
    observation = { ...observation, failureCode: row.failureCode, failureReason: row.failureReason }
  const changed = changes(row, observation)
  const placed = observation.provider !== undefined && observation.provider !== row.provider
  // Correcting just the provider must not restart a deadline or repeat power side effects.
  if (changed || placed)
    await store.cloudMachines.observe(
      row.machineId,
      changed ? observation : { ...observation, observedAt: row.observedAt },
    )
  if (
    row.operationKind === 'sleep' &&
    row.powerDesired === 'awake' &&
    observation.powerObserved === 'asleep'
  ) {
    // A write arrived past the point of no return. Release its wake now,
    // including when reconcile found the end after a lost callback.
    await store.cloudMachines.setOperation(row.machineId, row.generation, null)
    await queueStart(store, 'wake', row.machineId, row.generation)
  }
  if (
    // Also when the reconcile met it on its way down, or when the row says so already: wished
    // awake, seen asleep and nothing under way is a state no use would ever wake it from.
    (row.powerObserved === 'awake' ||
      row.powerObserved === 'sleeping' ||
      (row.powerObserved === 'asleep' && !row.capacityWait)) &&
    row.powerDesired === 'awake' &&
    row.operationKind !== 'sleep' &&
    observation.powerObserved === 'asleep'
  )
    await stoppedByItself(store, row, Date.parse(observation.observedAt))
  if (observation.powerObserved === 'failed' && row.operationKind === 'prepared-sleep')
    await store.cloudMachines.setOperation(row.machineId, row.generation, null)
  if (changed && observation.powerObserved === 'awake') {
    await nudgeMachine(store, row.machineId, MACHINE_COMMANDS_NUDGE)
    // Its first connection has a deadline, which the reconcile judges.
    if (await store.machines.awaitsEnrollment(row.machineId))
      await scheduleCloudReconcile(store, CONNECT_DEADLINE_MS)
  }
  if (
    changed &&
    observation.powerObserved === 'failed' &&
    (await store.machines.awaitsEnrollment(row.machineId))
  ) {
    // It never ran, so nothing that waits for it will: the starts say why, with a way out.
    await newSandboxFailed(
      store,
      row.machineId,
      observation.failureReason ?? 'the sandbox could not be started',
    )
    await failSandboxStarts(
      store,
      row.machineId,
      observation.failureReason ?? 'The sandbox could not be started.',
      Date.parse(observation.observedAt),
    )
  }
  if (observation.powerObserved === 'deleted') {
    if (changed) {
      await revokeDeleted(store, row.machineId)
      await sandboxGone(store, row.machineId, Date.parse(observation.observedAt))
    }
  }
  if (changed && ['asleep', 'failed', 'deleted'].includes(observation.powerObserved)) {
    const disk =
      observation.powerObserved === 'deleted' ||
      (observation.powerObserved === 'asleep' && row.workSaved && row.unusedSince)
    await advanceQueue(store, disk ? (observation.provider ?? row.provider) : undefined)
  }
  return changed || placed
}

/**
 * A SANDBOX THAT NEVER CONNECTS (POD-9490): awake for {@link CONNECT_DEADLINE_MS}, and no daemon
 * took its code. It fails like one that could not be made, so its starts end with a sentence and
 * Retry instead of waiting for ever. In the caller's transaction; answers when to look again.
 */
export async function judgeFirstConnection(
  store: SessionStore,
  machineId: MachineId,
  now: number,
): Promise<number | undefined> {
  const row = await store.cloudMachines.get(machineId)
  if (
    row?.powerObserved !== 'awake' ||
    row.powerDesired !== 'awake' ||
    !(await store.machines.awaitsEnrollment(machineId))
  )
    return undefined
  const deadline = Date.parse(row.observedAt) + CONNECT_DEADLINE_MS
  if (deadline > now) return deadline
  log.warn('a cloud machine never connected', { machineId })
  await observeCloudMachine(
    store,
    row,
    failureObservation(NO_CONNECTION_CODE, NO_CONNECTION, new Date(now).toISOString()),
  )
  return undefined
}

/**
 * Its provider stopped it, or its host restarted (POD-9323): nobody wished it asleep, so the row
 * still wishes it awake and no use would wake it. It sleeps like any other from here on. What it
 * was in the middle of wakes it at once: a command that waits, or an agent at work.
 */
async function stoppedByItself(
  store: SessionStore,
  row: CloudMachineRow,
  now: number,
): Promise<void> {
  const { machineId } = row
  const generation = await store.cloudMachines.setDesired(machineId, 'asleep', row.generation)
  if (generation === undefined) return
  const sessions = await store.sessions.sessionsOnMachine(machineId)
  const present = await readingsOf(store).sessionNow(sessions.map((session) => session.id))
  const busy =
    (await store.machineCommands.hasOpen(machineId)) ||
    [...present.values()].some(({ state }) => agentWorks(state))
  // An idle agent would read as reconnecting for as long as the machine sleeps.
  if (!busy && row.purpose === 'sandbox')
    await parkRunning(
      store,
      machineId,
      sessions.filter((session) => session.status === 'live' && session.agentKind !== 'shell'),
      now,
    )
  // Calculate busy before ordering resume. The hook itself is never a reason to wake.
  if (row.purpose === 'sandbox')
    await orderProjectResumes(store, machineId, row.createdByUserId, generation)
  log.info('a cloud machine stopped by itself', { machineId, busy })
  if (busy) await wakeOnUse(store, machineId)
}

/** Revoke a deleted cloud machine; a machine already revoked or gone is success. */
export async function revokeDeleted(store: SessionStore, machineId: MachineId): Promise<void> {
  const outcome = await store.grants.machineRecordWrites.compare(
    async () =>
      await revokeMachineRows(store, machineId, {
        attribution: { actorKind: 'system', actorId: 'system:cloud-delete', onBehalfOf: null },
        onRevoked: async (id) => await endCommandsOfDeletedMachine(store, id, Date.now()),
      }),
  )
  // Nothing more is brought to it, and a start that waited for a login there fails (POD-9336).
  await forgetSandboxLogins(store, machineId)
  await store.settings.forgetProjects(machineId)
  await failLoginWaits(store, await loginWaitsOn(store, machineId), 'the sandbox is gone')
  if (outcome === 'revoked') log.info('cloud machine deleted and revoked', { machineId })
}
