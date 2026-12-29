/**
 * The queue is the create and wake jobs themselves (cloud-sandboxes.md 3.12).
 * Every new request takes a ticket under the workspace lock. A job holding a
 * ticket does not count as awake until admission commits, before the HTTP call.
 * Replaying an admitted job keeps its reservation and provider idempotency key.
 */
import type { CloudCapacityWait, MachineId, UserId } from '@podium/model'
import type { CloudRuntimeProvider } from '../../cloud-runtime'
import type { WorkspaceLimits } from '../../plugins'
import type { SessionStore } from '../../store'
import type { CloudMachineRow } from '../../store/cloud-machines'
import { CLOUD_MACHINE_JOBS, CloudMachineJobPayload, scheduleCloudMachineJob } from './jobs-refs'

type Start = CloudCapacityWait['kind']
type Limits = WorkspaceLimits['cloudMachines']
type Place = Awaited<ReturnType<SessionStore['cloudMachines']['places']>>[number]

// Plan changes and a host gaining room have no callback. A normal job due
// time keeps the wait alive indefinitely without spending the failure budget.
export const CAPACITY_CHECK_MS = 30_000

export async function queueStart(
  store: SessionStore,
  kind: Start,
  id: MachineId,
  generation: number,
) {
  await store.cloudMachines.setCapacity(id, generation, { kind, reason: 'pending' })
  await scheduleCloudMachineJob(store, kind, id, generation)
}

/** A terminal capacity answer needs a fresh key, but keeps the original ticket.
 * A failed create's runtime will be discarded by create, a wake keeps its disk. */
export async function waitForProvider(
  store: SessionStore,
  row: CloudMachineRow,
  kind: Start,
  at: string,
  byItself?: true,
) {
  const id = row.machineId
  const saving = row.powerDesired === 'deleted'
  const generation = await store.cloudMachines.setDesired(id, row.powerDesired, row.generation)
  if (generation === undefined) return
  await store.cloudMachines.observe(id, {
    powerObserved: kind === 'create' ? 'provisioning' : 'asleep',
    observedAt: at,
    failureCode: null,
    failureReason: null,
  })
  await store.cloudMachines.setCapacity(
    id,
    generation,
    { kind, reason: 'provider' },
    row.startOrder,
  )
  await scheduleCloudMachineJob(store, saving ? 'delete' : kind, id, generation, {
    delayMs: CAPACITY_CHECK_MS,
    byItself,
  })
  // Other members can still make progress on a different provider.
  await advanceQueue(store)
}

/** A provider that explicitly reports no room need not create and discard
 * another runtime every check. An absent offer leaves placement to the API. */
export async function providerFull(provider: CloudRuntimeProvider, row: CloudMachineRow) {
  // Capabilities describe a new sandbox, including its disk reservation.
  // A wake reuses its disk, so ask the provider to wake it on each retry.
  if (row.capacityWait?.reason !== 'provider' || row.capacityWait.kind === 'wake') return false
  const requested = row.requestedProvider
  // A transient read failure must not spend the lifecycle job's finite
  // retry budget. Keep the ticket and try the capability check again.
  const capabilities = await provider.capabilities().catch(() => undefined)
  if (!capabilities) return true
  const { providers } = capabilities
  const matching = providers.filter(
    (p) => (!requested || p.id === requested) && p.sizes.includes(row.size),
  )
  return matching.length > 0 && !matching.some((p) => p.available)
}

interface Member {
  awake: number
  last: number
  starts: Place[]
  saves: Place[]
}

/** The first in line that can go. One that waits for room at its provider steps aside, but not for
 * a create that needs the same room: a wake has its disk, and another provider may have room. */
function firstOf(line: Place[], checking?: MachineId) {
  const full: Place[] = []
  for (const place of line.sort((a, b) => (a.startOrder ?? 0) - (b.startOrder ?? 0))) {
    if (place.capacityWait?.reason === 'provider' && place.machineId !== checking) full.push(place)
    else if (
      place.capacityWait?.kind !== 'create' ||
      !full.some(
        ({ capacityWait, requestedProvider }) =>
          capacityWait?.kind === 'create' &&
          (requestedProvider === null || requestedProvider === place.requestedProvider),
      )
    )
      return place
  }
}

/** FIFO within a member, then prefer members holding fewer places and those
 * served less recently. A member at their own limit cannot block another.
 * Keep charging a stop until it actually finishes. */
function queue(places: Place[], limits?: Limits, checking?: MachineId) {
  const members = new Map<UserId, Member>()
  let awake = 0
  for (const place of places) {
    const owner = place.createdByUserId
    const member: Member = members.get(owner) ?? { awake: 0, last: 0, starts: [], saves: [] }
    members.set(owner, member)
    if (place.capacityWait) {
      // A last save releases a disk. It must not queue behind a create that needs that disk.
      member[place.powerDesired === 'deleted' ? 'saves' : 'starts'].push(place)
      continue
    }
    member.last = Math.max(member.last, place.startOrder ?? 0)
    if (
      place.powerObserved === 'failed' ||
      (place.powerObserved === 'asleep' && place.powerDesired !== 'awake')
    )
      continue
    member.awake++
    awake++
  }
  const eligible = [...members.values()]
    .filter((member) => !limits || member.awake < limits.awakePerMember)
    .flatMap((member) => {
      const first = firstOf(member.saves, checking) ?? firstOf(member.starts, checking)
      return first ? [{ ...member, first }] : []
    })
  eligible.sort(
    (a, b) =>
      Number(b.first.powerDesired === 'deleted') - Number(a.first.powerDesired === 'deleted') ||
      a.awake - b.awake ||
      a.last - b.last ||
      (a.first.startOrder ?? 0) - (b.first.startOrder ?? 0),
  )
  return { members, awake, next: eligible[0]?.first }
}

async function expedite(store: SessionStore, next?: Place) {
  if (!next?.capacityWait) return
  const { machineId, generation } = next
  if (next.powerDesired === 'deleted') {
    // Moving the existing job forward must keep an automatic delete's save protections.
    const job = await store.database.jobs.get(
      store.workspaceId,
      CLOUD_MACHINE_JOBS.delete.kind,
      machineId,
    )
    if (!job?.payloadJson) return
    const { byItself } = CloudMachineJobPayload.parse(JSON.parse(job.payloadJson))
    await scheduleCloudMachineJob(store, 'delete', machineId, generation, { byItself })
  } else {
    await scheduleCloudMachineJob(store, next.capacityWait.kind, machineId, generation)
  }
}

/** A place was freed. Do not wait for the next plan check. */
export async function advanceQueue(store: SessionStore) {
  await expedite(store, queue(await store.cloudMachines.places()).next)
}

/** The caller holds the workspace lock and checked the generation. */
export async function admitStart(
  store: SessionStore,
  row: CloudMachineRow,
  kind: Start,
  limits: Limits,
  full: boolean,
  at: string,
): Promise<boolean> {
  const { machineId, generation, capacityWait: before } = row
  if (!before) return true
  const places = await store.cloudMachines.places()
  const { members, awake, next } = queue(places, limits, machineId)
  const member = members.get(row.createdByUserId)?.awake ?? 0
  let wait: CloudCapacityWait | undefined
  if (full) wait = { kind, reason: 'provider' }
  else if (limits && awake >= limits.awakePerWorkspace)
    wait = { kind, reason: 'limit', awake, limit: limits.awakePerWorkspace }
  else if (limits && member >= limits.awakePerMember)
    wait = { kind, reason: 'limit', awake: member, limit: limits.awakePerMember }
  else if (next?.machineId !== machineId) {
    wait = { kind, reason: 'turn' }
    await expedite(store, next)
  }
  if (wait) {
    if (wait.reason !== before.reason || wait.awake !== before.awake || wait.limit !== before.limit)
      await store.cloudMachines.setCapacity(machineId, generation, wait, row.startOrder)
    return false
  }
  await store.cloudMachines.setCapacity(machineId, generation, null, row.startOrder)
  // Operation timeouts start here. Time in the queue is unbounded.
  await store.cloudMachines.observe(machineId, {
    powerObserved: kind === 'create' ? 'provisioning' : 'waking',
    observedAt: at,
    failureCode: null,
    failureReason: null,
  })
  // More than one place may have opened, and the next job may already
  // have run out of order. Bring just the next eligible one forward.
  if (!limits || awake + 1 < limits.awakePerWorkspace) {
    const admitted = places.map((place) =>
      place.machineId === machineId
        ? { ...place, capacityWait: null, powerObserved: 'waking' as const }
        : place,
    )
    await expedite(store, queue(admitted, limits).next)
  }
  return true
}
