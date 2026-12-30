/**
 * THE CLOUD MACHINE JOBS: THE HANDLERS (POD-8516; design record docs/design/cloud-machines.md
 * 5.5). Scheduled by the cloud commands (`machines.ts`, `jobs-refs.ts`), run by the background
 * worker. The control plane reports each operation's end on
 * `POST /internal/cloud-machines/operation-ended` (`operation-ended-route.ts`), and the reconcile
 * job corrects what a lost report left behind.
 *
 * A LIFECYCLE JOB (`cloud-machine-create`, `-wake`, `-sleep`, `-delete`):
 *  1. reads its row, and returns done if `power_desired` or the generation moved on, or if this
 *     generation's operation is already stored (a run again after a crash);
 *  2. admits a queued create or wake under the workspace lock before calling the provider.
 *     A delete that must wake for a last save takes priority and keeps its delete job.
 *     While waiting, the job is due again in 30 seconds or when another machine frees a place.
 *  3. requests the operation outside any transaction (10 s timeout,
 *     `Idempotency-Key <machineId>:<kind>:<generation>`, the workspace as tenant). A machine with
 *     no runtime yet is created (by `create`, or by a `wake` after a failed create); a `create`
 *     asked for again after a failure discards the runtime that never enrolled first. A `sleep` or
 *     `delete` of a machine with no runtime needs no call;
 *  4. stores what the call answered in one short transaction with the job's finish: the runtime
 *     id, the operation, and the state it runs in (an operation that already ended is applied at
 *     once). A create whose machine is no longer wanted awake schedules the job of the current
 *     wish in that transaction, so the runtime it made is slept or deleted.
 *
 * Refusals: a runtime the control plane does not know fails the machine ("machine lost"; for a
 * delete it is deleted), a full cloud keeps the start queued, and a request the
 * control plane will never accept fails it; a busy runtime (409), a network error or a timeout is
 * thrown, and the job retries with back-off, then parks.
 *
 * THE RECONCILE JOB (`cloud-machine-reconcile`, every five minutes, only in a workspace with a
 * cloud machine): lists the workspace's runtimes once and corrects `power_observed` both ways; a
 * runtime the control plane does not know fails its machine ("machine lost"); an operation past
 * its deadline (create 10 minutes, the others 5) fails its machine. A control plane that cannot be
 * reached marks nothing failed. Before that call it fails a machine that is up and whose daemon
 * never connected within three minutes (POD-9490), and runs again when the next one is due; the
 * runtime of such a machine is given back, and Retry makes a new one. A sandbox still failed after
 * one day is scheduled for deletion.
 */
import { createLogger } from '@podium/logger'
import {
  asMachineId,
  type CloudMachinePowerDesired,
  type IssueId,
  type MachineId,
} from '@podium/model'
import { formatIssueRef } from '@podium/protocol'
import {
  CloudControlPlaneError,
  type CloudOperation,
  type CloudRuntime,
  type CloudRuntimeProvider,
  CloudRuntimeUnavailableError,
  createCloudRuntimeProviderFromEnv,
} from '../../cloud-runtime'
import { LimitsUnavailable } from '../../plan-limits'
import type { WorkspaceLimits } from '../../plugins'
import type { SessionStore } from '../../store'
import type { CloudMachineRow } from '../../store/cloud-machines'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import {
  admitStart,
  CAPACITY_CHECK_MS,
  offersFor,
  PREFERRED_CREATE,
  waitForProvider,
} from './capacity'
import { judgeSandbox } from './end'
import {
  CLOUD_MACHINE_JOBS,
  CLOUD_MACHINE_RECONCILE,
  CLOUD_RECONCILE_EVERY_MS,
  type CloudLifecycleKind,
  scheduleCloudMachineJob,
} from './jobs-refs'
import {
  CONNECT_DEADLINE_MS,
  deadlineMs,
  failureObservation,
  IN_FLIGHT,
  inFlightOf,
  judgeFirstConnection,
  MACHINE_LOST,
  NO_CONNECTION_CODE,
  OPERATION_TIMED_OUT,
  observationOf,
  observeCloudMachine,
  observedOf,
} from './observe'

import { type IdleSleepDue, SAVE_WAKE, stopping, wakeRefusal } from './power'
import { orderLastSave, orderSleep, prepareId } from './prepare-sleep'
import { beginReturn } from './return'
import { returnStateOf } from './return-refs'

const log = createLogger('server:cloud')

/** The wish each lifecycle kind carries out. */
const WISH: Record<CloudLifecycleKind, CloudMachinePowerDesired> = {
  create: 'awake',
  wake: 'awake',
  sleep: 'asleep',
  delete: 'deleted',
}

const JOB_OF: Record<CloudMachinePowerDesired, CloudLifecycleKind> = {
  awake: 'wake',
  asleep: 'sleep',
  deleted: 'delete',
}

export const CLOUD_AT_CAPACITY = 'Cloud machines are at capacity. Try again later.'
export const CLOUD_REFUSED = 'The cloud refused this request.'

/** What one control plane call answered, or the refusal that ends the generation. */
type CallOutcome =
  | {
      readonly kind: 'operation'
      readonly runtimeId: string
      /** The provider of a runtime this call made. */
      readonly provider?: string
      /** The failed runtime the new one takes the place of (`cloud.retry`). */
      readonly replaces?: string
      readonly operation: CloudOperation
    }
  | { readonly kind: 'no-runtime' }
  | { readonly kind: 'full'; readonly reason: string | undefined }
  | { readonly kind: 'lost' }
  | { readonly kind: 'refused'; readonly code: string; readonly reason: string }

/** The provider, built on first use, so a worker without the settings never reads them. */
export type CloudProviderOf = () => CloudRuntimeProvider

/** The server's provider from its environment, made once. */
function providerFromEnv(): CloudProviderOf {
  let made: CloudRuntimeProvider | undefined
  return () => {
    made ??= createCloudRuntimeProviderFromEnv()
    return made
  }
}

/** Whether the row is still the one `kind` at `generation` was scheduled for. */
function current(row: CloudMachineRow, kind: CloudLifecycleKind, generation: number): boolean {
  if (kind === 'sleep' && row.operationKind === 'prepared-sleep')
    return row.operationRef === prepareId(row.machineId, generation)
  return row.powerDesired === WISH[kind] && row.generation === generation
}

/** The task's ref for the operator's view of the runtime: `POD-12`, or nothing when it is gone. */
async function issueLabel(store: SessionStore, issueId: IssueId): Promise<{ issue?: string }> {
  const issue = await store.issues.getIssue(issueId)
  if (issue === null || issue === undefined) return {}
  const prefix = await store.repos.prefixForPath(issue.repoPath)
  return { issue: prefix === null ? `#${issue.seq}` : formatIssueRef(prefix, issue.seq) }
}

/** Ask for a runtime that never became a machine to be deleted; one that is gone is success. */
async function discardRuntime(
  provider: CloudRuntimeProvider,
  tenantId: string,
  row: CloudMachineRow,
  runtimeRef: string,
): Promise<void> {
  try {
    await provider.requestOperation(
      runtimeRef,
      { tenantId, kind: 'delete' },
      `${row.machineId}:discard:${row.generation}`,
    )
  } catch (error) {
    // Still busy (409), or the cloud does not answer: the job runs again.
    if (!(error instanceof CloudControlPlaneError && error.status === 404)) throw error
  }
}

/** The one call of a lifecycle job; refusals that end the generation are answered, not thrown. */
async function callControlPlane(
  provider: CloudRuntimeProvider,
  store: SessionStore,
  row: CloudMachineRow,
  kind: CloudLifecycleKind,
): Promise<CallOutcome> {
  const tenantId = store.workspaceId
  try {
    // A sandbox asked for again before it ever enrolled: a new runtime takes the failed one's place.
    const replaces =
      kind === 'create' &&
      row.runtimeRef !== null &&
      (await store.machines.awaitsEnrollment(row.machineId))
        ? row.runtimeRef
        : undefined
    if (replaces !== undefined) await discardRuntime(provider, tenantId, row, replaces)
    if (row.runtimeRef === null || replaces !== undefined) {
      if (kind === 'sleep' || kind === 'delete') return { kind: 'no-runtime' }
      const machine = await store.machines.getMachine(row.machineId)
      // Admission persisted this generation's choice, including for a
      // replacement. Replays must send the same provider with the same key.
      const asked = row.provider
      const order =
        asked === null && row.purpose === 'sandbox'
          ? (await store.settings.getSettings()).sandboxProviderOrder
          : undefined
      const created = await provider.createMachine(
        {
          tenantId,
          ownerId: (await store.machines.custodian(row.machineId)) ?? row.createdByUserId,
          podiumMachineId: row.machineId,
          size: row.size,
          displayName: machine?.name ?? row.machineId,
          purpose: row.purpose,
          ...(asked === null ? {} : { provider: asked }),
          ...(order?.length ? { providers: order } : {}),
          labels: row.madeForIssueId === null ? {} : await issueLabel(store, row.madeForIssueId),
        },
        `${row.machineId}:create:${row.generation}`,
      )
      return {
        kind: 'operation',
        runtimeId: created.runtime.id,
        provider: created.runtime.provider,
        ...(replaces === undefined ? {} : { replaces }),
        operation: created.operation,
      }
    }
    const requested = await provider.requestOperation(
      row.runtimeRef,
      { tenantId, kind: kind === 'create' ? 'wake' : kind },
      `${row.machineId}:${kind === 'wake' && row.powerDesired === 'deleted' ? 'last-save' : kind}:${row.generation}`,
    )
    return { kind: 'operation', runtimeId: row.runtimeRef, operation: requested.operation }
  } catch (error) {
    if (error instanceof CloudRuntimeUnavailableError) {
      return { kind: 'refused', code: 'control-plane', reason: error.message }
    }
    if (!(error instanceof CloudControlPlaneError)) throw error
    if (error.status === 404) return { kind: 'lost' }
    if ((kind === 'create' || kind === 'wake') && error.code === 'no-capacity')
      return { kind: 'full', reason: error.reason }
    if (error.code === 'quota_exceeded') {
      return { kind: 'refused', code: 'limit', reason: error.reason ?? CLOUD_AT_CAPACITY }
    }
    // Busy or in the wrong state for now: try again later.
    if (error.code === 'conflict' || error.status >= 500 || error.status === 429) throw error
    // The control plane will never accept this request as sent.
    log.warn('the cloud control plane refused a request', {
      machineId: row.machineId,
      kind,
      status: error.status,
      code: error.code,
    })
    return { kind: 'refused', code: 'control-plane', reason: CLOUD_REFUSED }
  }
}

/**
 * Store what the call answered, in the job's finish transaction. The row is read again: a command
 * may have moved it on while the call ran.
 */
async function storeOutcome(
  store: SessionStore,
  machineId: MachineId,
  kind: CloudLifecycleKind,
  generation: number,
  outcome: CallOutcome,
  now: () => number,
  saveWake?: (typeof SAVE_WAKE)[keyof typeof SAVE_WAKE],
): Promise<void> {
  const at = new Date(now()).toISOString()
  const row = await store.cloudMachines.get(machineId)
  if (row === undefined) return
  const preferred = kind === 'create' && row.requestedProvider === null && row.provider !== null
  if (outcome.kind === 'operation') {
    if (outcome.replaces !== undefined)
      await store.cloudMachines.clearRuntimeRef(machineId, outcome.replaces)
    const newRuntime = row.runtimeRef === null || row.runtimeRef === outcome.replaces
    if (newRuntime) {
      await store.cloudMachines.setRuntimeRef(machineId, outcome.runtimeId, outcome.provider)
      // It takes over from a deleted one: the code and the saved work go into it (POD-9333).
      // A replacement for a full host inherits the commands already waiting
      // for this machine. Do not send the same restores a second time.
      const state = returnStateOf(row)
      if (state && !state.failed && !Object.keys(state.open).length)
        await beginReturn(store, machineId)
    }
    if (!current(row, kind, generation)) {
      // A runtime made for a wish that moved on: the current wish's job takes it from here.
      if (newRuntime) {
        await scheduleCloudMachineJob(store, JOB_OF[row.powerDesired], machineId, row.generation)
      }
      return
    }
    const { operation } = outcome
    const operationKind = saveWake ?? (preferred ? PREFERRED_CREATE : operation.kind)
    await store.cloudMachines.setOperation(machineId, row.generation, {
      ref: operation.id,
      kind: operationKind,
    })
    const stored = {
      ...row,
      runtimeRef: outcome.runtimeId,
      operationRef: operation.id,
      operationKind,
    }
    if (operation.status === 'succeeded' || operation.status === 'failed') {
      // Ended already (a no-op request answers a settled operation): its report may have come
      // before the operation was stored, and been ignored, so apply the end here.
      await observeCloudMachine(store, stored, endedObservation(operation, at))
      return
    }
    const running = inFlightOf(operation.kind)
    if (running !== undefined) {
      await observeCloudMachine(store, stored, {
        powerObserved: running,
        observedAt: at,
        failureCode: null,
        failureReason: null,
      })
    }
    return
  }
  if (!current(row, kind, generation)) return
  switch (outcome.kind) {
    case 'full':
      await waitForProvider(
        store,
        preferred ? { ...row, operationKind: PREFERRED_CREATE } : row,
        kind === 'create' ? 'create' : 'wake',
        at,
        saveWake === SAVE_WAKE.auto ? true : undefined,
        outcome.reason,
      )
      return
    case 'no-runtime':
      await observeCloudMachine(store, row, {
        powerObserved: kind === 'delete' ? 'deleted' : 'asleep',
        observedAt: at,
        failureCode: null,
        failureReason: null,
      })
      return
    case 'lost':
      await observeCloudMachine(
        store,
        row,
        kind === 'delete'
          ? { powerObserved: 'deleted', observedAt: at, failureCode: null, failureReason: null }
          : failureObservation('platform-lost', MACHINE_LOST, at),
      )
      return
    case 'refused':
      await observeCloudMachine(
        store,
        saveWake ? { ...row, operationKind: saveWake } : row,
        failureObservation(outcome.code, outcome.reason, at),
      )
      return
  }
}

/** The state an operation that ended leaves the machine in. */
function endedObservation(operation: CloudOperation, at: string) {
  if (operation.status === 'failed') {
    return failureObservation(
      operation.error?.code ?? 'control-plane',
      operation.error?.message ?? 'The cloud machine failed.',
      at,
    )
  }
  const powerObserved =
    operation.kind === 'sleep' ? 'asleep' : operation.kind === 'delete' ? 'deleted' : 'awake'
  return { powerObserved, observedAt: at, failureCode: null, failureReason: null } as const
}

/** Whether a sandbox about to be deleted may hold something its last save does not (POD-9333). */
async function needsLastSave(store: SessionStore, row: CloudMachineRow): Promise<boolean> {
  return (
    row.purpose === 'sandbox' &&
    row.runtimeRef !== null &&
    !row.workSaved &&
    !row.deleteUnsaved &&
    !(await store.machines.awaitsEnrollment(row.machineId))
  )
}

/** Run one lifecycle job of `kind`. Exported for the service tests. */
export async function runLifecycleJob(
  provider: CloudRuntimeProvider,
  store: SessionStore,
  kind: CloudLifecycleKind,
  machineId: MachineId,
  generation: number,
  commit: (write: () => Promise<void>) => Promise<void>,
  signal: AbortSignal,
  now: () => number = Date.now,
  idle?: IdleSleepDue,
  byItself?: true,
): Promise<'done' | 'skipped' | 'stopped'> {
  const row = await store.cloudMachines.get(machineId)
  if (row === undefined || !current(row, kind, generation)) return 'skipped'
  const prepared = kind === 'sleep' && row.operationKind === 'prepared-sleep'
  if (row.capacityWait || (row.operationRef !== null && !prepared)) return 'skipped'
  // Only an enrolled machine can have a daemon to stop. A sleep ordered while
  // creating a machine with no daemon keeps the original provider-only path.
  if (
    kind === 'sleep' &&
    !prepared &&
    row.runtimeRef &&
    !(await store.machines.awaitsEnrollment(machineId))
  ) {
    await commit(async () => await orderSleep(store, machineId, generation, idle, now()))
    return 'done'
  }
  if (signal.aborted) return 'stopped'
  if (kind === 'delete' && (await needsLastSave(store, row))) {
    if (row.powerObserved === 'asleep') {
      // Reserve a wake on the delete job. Only the successful wake starts
      // the daemon's last-save deadline, even when the host is full for hours.
      await commit(async () => {
        const latest = await store.cloudMachines.get(machineId)
        if (!latest || !current(latest, kind, generation) || latest.operationRef) return
        await store.cloudMachines.setCapacity(machineId, generation, {
          kind: 'wake',
          reason: 'pending',
        })
        await scheduleCloudMachineJob(store, 'delete', machineId, generation, { byItself })
      })
      return 'done'
    }
    if (row.powerObserved === 'waking') {
      const outcome = await callControlPlane(provider, store, row, 'wake')
      const saveWake = byItself ? SAVE_WAKE.auto : SAVE_WAKE.asked
      await commit(
        async () => await storeOutcome(store, machineId, kind, generation, outcome, now, saveWake),
      )
      return 'done'
    }
    await commit(async () => await orderLastSave(store, machineId, generation, now(), byItself))
    return 'done'
  }
  // Stopping: the call is not made, and the row runs again.
  // The idempotency key belongs to the stop even if a use has advanced the wish.
  const outcome = await callControlPlane(provider, store, { ...row, generation }, kind)
  await commit(async () => await storeOutcome(store, machineId, kind, generation, outcome, now))
  return 'done'
}

/**
 * The reconcile of one workspace's cloud machines against the control plane's runtimes, in the
 * caller's transaction. `runtimes` is the control plane's list, read before it.
 */
export async function reconcileCloudMachines(
  store: SessionStore,
  rows: readonly CloudMachineRow[],
  runtimes: readonly CloudRuntime[],
  now: () => number = Date.now,
): Promise<number> {
  const at = new Date(now()).toISOString()
  const byId = new Map(runtimes.map((runtime) => [runtime.id, runtime]))
  let corrected = 0
  for (const listed of rows) {
    // The row as it is now: a command or a report may have written it since the list was read.
    const row = await store.cloudMachines.get(listed.machineId)
    if (
      row === undefined ||
      row.powerObserved === 'deleted' ||
      row.capacityWait ||
      row.generation !== listed.generation ||
      row.runtimeRef !== listed.runtimeRef
    )
      continue
    if (
      stopping(row) &&
      row.operationKind !== 'sleep' &&
      row.runtimeRef &&
      byId.has(row.runtimeRef)
    )
      continue
    const runtime = row.runtimeRef === null ? undefined : byId.get(row.runtimeRef)
    // It never connected. That its runtime is up is no news, until its daemon is there after all.
    if (await neverConnected(store, row)) continue
    let observation = row.runtimeRef === null ? undefined : lostOrDeleted(row, runtime, at)
    if (runtime !== undefined && listedAfter(row, runtime)) {
      // A refused wake leaves the runtime asleep with no failure on it.
      // Its operation still carries the reason if the callback was lost.
      const op = runtime.operation
      observation =
        op?.id === row.operationRef && op?.status === 'failed' && op.error?.code === 'no-capacity'
          ? endedObservation(op, at)
          : observationOf(runtime.state, runtime.failure, at)
      // Create can acknowledge the first candidate before placement falls back to another.
      if (runtime.state !== 'provisioning' && runtime.provider)
        observation = { ...observation, provider: runtime.provider }
    }
    const next = observation ?? row
    // An operation past its deadline: the state it runs in has lasted too long.
    if (
      IN_FLIGHT.has(next.powerObserved) &&
      next.powerObserved === row.powerObserved &&
      Date.parse(row.observedAt) + deadlineMs(row.powerObserved) <= now()
    ) {
      observation = failureObservation('timeout', OPERATION_TIMED_OUT, at)
    }
    if (observation !== undefined && (await observeCloudMachine(store, row, observation))) {
      corrected += 1
    }
  }
  return corrected
}

/**
 * Whether the listed runtime may correct the row. A row waiting for its own operation takes the
 * list only once the list shows that operation (an older list would undo the wish's progress),
 * and a failed row is not put back into a state that is still running: its deadline would fail
 * it again, five minutes later, for ever.
 */
function listedAfter(row: CloudMachineRow, runtime: CloudRuntime): boolean {
  if (IN_FLIGHT.has(row.powerObserved)) {
    if (row.operationRef === null) return false
    if (runtime.operation?.id !== row.operationRef) return false
  }
  return !(row.powerObserved === 'failed' && IN_FLIGHT.has(observedOf(runtime.state)))
}

/** A runtime the list does not have: deleted when deleting was wished, else lost. */
function lostOrDeleted(row: CloudMachineRow, runtime: CloudRuntime | undefined, at: string) {
  if (runtime !== undefined) return undefined
  return row.powerDesired === 'deleted'
    ? ({
        powerObserved: 'deleted',
        observedAt: at,
        failureCode: null,
        failureReason: null,
      } as const)
    : failureObservation('platform-lost', MACHINE_LOST, at)
}

/** Whether the row failed because its daemon never connected, and it still has not. */
async function neverConnected(store: SessionStore, row: CloudMachineRow): Promise<boolean> {
  return (
    row.powerObserved === 'failed' &&
    row.failureCode === NO_CONNECTION_CODE &&
    row.powerDesired !== 'deleted' &&
    (await store.machines.awaitsEnrollment(row.machineId))
  )
}

/**
 * Give back the runtimes of machines that never connected: nothing runs in them, and Retry makes
 * a new one. One the cloud does not take back now is asked for again at the next reconcile.
 */
async function discardUnconnected(
  provider: CloudRuntimeProvider,
  store: SessionStore,
  rows: readonly CloudMachineRow[],
): Promise<void> {
  for (const { machineId } of rows) {
    const row = await store.cloudMachines.get(machineId)
    if (!row?.runtimeRef || row.capacityWait || !(await neverConnected(store, row))) continue
    const { runtimeRef } = row
    try {
      await discardRuntime(provider, store.workspaceId, row, runtimeRef)
    } catch (error) {
      log.warn('the runtime of a machine that never connected was not deleted', {
        machineId,
        err: error,
      })
      continue
    }
    await store.transact(
      async () => await store.cloudMachines.clearRuntimeRef(machineId, runtimeRef),
    )
  }
}

/** Declare the five kinds with `registry`; tests pass their own registry, provider and clock. */
export function defineCloudMachineJobs(
  registry: JobKinds = jobKinds,
  providerOf: CloudProviderOf = providerFromEnv(),
  now: () => number = Date.now,
) {
  const lifecycle = (kind: CloudLifecycleKind) =>
    registry.define({
      ...CLOUD_MACHINE_JOBS[kind],
      maxItems: 1,
      retry: { limit: 8, baseMs: 15_000, maxMs: 10 * 60_000 },
      run: async (ctx) => {
        const store = ctx.store
        if (store === undefined) throw new Error(`${ctx.kind} is a workspace's job`)
        const provider = providerOf()
        if (kind === 'create' || kind === 'wake' || kind === 'delete') {
          const id = asMachineId(ctx.key)
          const generation = ctx.payload.generation
          const before = await store.cloudMachines.get(id)
          if (!before || !current(before, kind, generation) || before.operationRef) return 'done'
          if (before.capacityWait) {
            // Both the plan and capabilities may be network calls.
            let limits: WorkspaceLimits['cloudMachines'] | null
            try {
              limits = await (await ctx.services?.())?.cloudMachines.wakeLimits()
            } catch (error) {
              if (error instanceof LimitsUnavailable)
                return { again: { delayMs: CAPACITY_CHECK_MS } }
              throw error
            }
            if (ctx.signal.aborted) return { again: { delayMs: 0 } }
            const offers = await offersFor(store, provider, before)
            const admitted = await ctx.checkpoint(async () => {
              const row = await store.cloudMachines.get(id)
              if (!row || !current(row, kind, generation) || row.operationRef) return 'stale'
              const at = new Date(now()).toISOString()
              // A plan change cannot forbid saving work before a delete.
              const reason = kind === 'delete' ? undefined : wakeRefusal(row, limits)
              if (reason) {
                await observeCloudMachine(store, row, failureObservation('limit', reason, at))
                return 'stale'
              }
              return await admitStart(
                store,
                row,
                kind === 'delete' ? 'wake' : kind,
                limits ?? undefined,
                offers,
                at,
              )
            })
            if (admitted === 'stale') return 'done'
            if (!admitted) return { again: { delayMs: CAPACITY_CHECK_MS } }
          }
        }
        const ran = await runLifecycleJob(
          provider,
          store,
          kind,
          asMachineId(ctx.key),
          ctx.payload.generation,
          async (write) => await ctx.commit(write, 'done'),
          ctx.signal,
          now,
          ctx.payload.idle,
          ctx.payload.byItself,
        )
        if (ran === 'stopped') return { again: { delayMs: 0 } }
        return ran === 'done' ? undefined : 'done'
      },
    })
  return {
    create: lifecycle('create'),
    wake: lifecycle('wake'),
    sleep: lifecycle('sleep'),
    delete: lifecycle('delete'),
    reconcile: registry.define({
      ...CLOUD_MACHINE_RECONCILE,
      maxItems: 1,
      recurring: { everyMs: CLOUD_RECONCILE_EVERY_MS },
      run: async (ctx) => {
        const store = ctx.store
        if (store === undefined) throw new Error(`${ctx.kind} is a workspace's job`)
        const rows = (await store.cloudMachines.all()).filter(
          (row) => row.powerObserved !== 'deleted',
        )
        // Who still uses each sandbox, and whose date has come (POD-9333).
        let next = CLOUD_RECONCILE_EVERY_MS
        for (const { machineId } of rows) {
          const connectBy = await store.transact(async () => {
            const deadline = await judgeFirstConnection(store, machineId, now())
            await judgeSandbox(store, machineId, now())
            return deadline
          })
          if (connectBy !== undefined) next = Math.min(next, connectBy - now())
        }
        const again = { again: { delayMs: Math.max(0, next) } }
        const provider = providerOf()
        if (rows.length === 0 || !provider.configured) return again
        if (ctx.signal.aborted) return { again: { delayMs: 0 } }
        let runtimes: CloudRuntime[]
        try {
          runtimes = await provider.listRuntimes(store.workspaceId)
        } catch (error) {
          // Unreachable: nothing is marked failed; the next run tries again.
          log.warn('cloud reconcile could not list the runtimes', { err: error })
          return again
        }
        await discardUnconnected(provider, store, rows)
        await ctx.commit(
          async () => await reconcileCloudMachines(store, rows, runtimes, now),
          // One it just learned to be up has its deadline from now.
          (corrected) =>
            corrected === 0
              ? again
              : { again: { delayMs: Math.min(again.again.delayMs, CONNECT_DEADLINE_MS) } },
        )
        return undefined
      },
    }),
  }
}

export const CLOUD_MACHINE_JOB_KINDS = defineCloudMachineJobs()
