/** Quota ledger folds used only when durable machine reports arrive. */
import type { MachineQuotaWire, UserId } from '@podium/model'
import type { QuotaHistoryRepository } from '../../store/quota-history'
import { samplesFromQuota } from './samples'

/** The fold's expected idle sampling cadence. */
export const QUOTA_SAMPLE_INTERVAL_MS = 15 * 60 * 1000

export { QUOTA_HISTORY_RETENTION_MS } from './prune-job-refs'

/** Default lookback for the ledger read — the full retained range. */
export const QUOTA_HISTORY_DEFAULT_DAYS = 90

/** The custodian of a machine, or null when nobody looks after it (POD-6300). */
export type QuotaOwnerOf = (machineId: string) => Promise<UserId | null>

/** No owner known: rows this opens answer to nobody. */
const NO_OWNER: QuotaOwnerOf = async () => null

export async function recordQuotaSamples(
  history: QuotaHistoryRepository,
  machines: MachineQuotaWire[],
  intervalMs: number = QUOTA_SAMPLE_INTERVAL_MS,
  ownerOf: QuotaOwnerOf = NO_OWNER,
): Promise<{ recorded: number; openedWindows: number }> {
  let recorded = 0
  let openedWindows = 0
  // A window belongs to the custodian of the machine that reported it, read
  // once per machine per pass (POD-6300).
  const owners = new Map<string, UserId | null>()
  for (const machine of machines) {
    // A reading with no agents opens no windows.
    if (machine.agents.length === 0) continue
    if (!owners.has(machine.machineId)) {
      owners.set(machine.machineId, await ownerOf(machine.machineId))
    }
  }
  for (const machine of machines) {
    for (const sample of samplesFromQuota([machine])) {
      const { openedWindow } = await history.record(
        sample,
        intervalMs,
        owners.get(machine.machineId) ?? null,
      )
      recorded += 1
      if (openedWindow) openedWindows += 1
    }
  }
  return { recorded, openedWindows }
}
