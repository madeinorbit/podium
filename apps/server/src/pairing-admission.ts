import type { CountedLimits } from '@podium/identity'
import type { WorkspaceId } from '@podium/model'
import type { MachinePairingCodesRepository } from './store/machine-pairing-codes'

/** Shared by pre-admission checks, peeks and redeems, including unknown codes. */
export const PAIR_REDEMPTIONS_PER_MINUTE = 120

/** What the manager needs of a workspace store. */
export interface PairingCodeStore {
  readonly machinePairingCodes: MachinePairingCodesRepository
  readonly workspaceId: WorkspaceId
  readonly database: { readonly countedLimits: Pick<CountedLimits, 'count'> }
}

/** Count before looking up a code, across every process and caller of this workspace. */
export async function countPairingAttempt(
  store: Pick<PairingCodeStore, 'workspaceId' | 'database'>,
  nowMs: number,
): Promise<boolean> {
  const [budget] = await store.database.countedLimits.count(
    [
      {
        scope: 'pairing.redeem',
        key: JSON.stringify([store.workspaceId]),
        max: PAIR_REDEMPTIONS_PER_MINUTE,
        windowMs: 60_000,
        lockMs: 0,
      },
    ],
    nowMs,
  )
  if (!budget) throw new Error('pairing attempt budget returned no row')
  return budget.count <= PAIR_REDEMPTIONS_PER_MINUTE
}
