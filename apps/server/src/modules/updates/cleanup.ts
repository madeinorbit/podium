/** The durable half of update cancellation: only the supervisor's journal proves release. */
import { join } from 'node:path'
import { describeError } from '@podium/logger'
import type { Operation } from '@podium/protocol'
import { stateDir } from '@podium/runtime/local-machine'
import { readMachineUpdateJournal } from '@podium/runtime/machine-update'
import type { DurableCleanupResult } from '../operations/cleanup'

export function cleanupCanceledUpdate(
  operation: Operation,
  runtimeDir = join(stateDir(), 'runtime'),
): DurableCleanupResult {
  const grantId = operation.details?.coordinatorPreparationGrantId
  if (typeof grantId !== 'string') {
    // Preparation cannot have reached the supervisor while the pack step was in flight.
    // Older rows that reached the wave have no receipt proving what they handed off.
    if (
      operation.steps?.some((step) => step.id === 'prepare') &&
      (operation.steps ?? []).every(
        (step) => step.id === 'prepare' || step.state === 'pending' || step.state === 'skipped',
      )
    )
      return { status: 'complete' }
    return {
      status: 'needs-attention',
      pending: [
        { what: 'Supervisor preparation release was not recorded; inspect the server update.' },
      ],
    }
  }
  let journal: ReturnType<typeof readMachineUpdateJournal>
  try {
    journal = readMachineUpdateJournal(runtimeDir)
  } catch (error) {
    return {
      status: 'needs-attention',
      pending: [
        { what: `Supervisor cancellation receipt could not be read: ${describeError(error)}` },
      ],
    }
  }
  if (
    (journal?.grant.grantId === grantId && journal.phase === 'canceled') ||
    journal?.completed[grantId]?.phase === 'canceled'
  )
    return { status: 'complete' }
  return {
    status: 'needs-attention',
    pending: [
      {
        what: `Supervisor preparation ${grantId} has no cancellation receipt; inspect the server update.`,
      },
    ],
  }
}
