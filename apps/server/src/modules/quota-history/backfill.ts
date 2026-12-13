/** Fold recovered samples when their durable history report arrives. */
import { type QuotaSample, quotaAccountKey, type UserId } from '@podium/model'
import type { QuotaHistorySampleWire } from '@podium/protocol'
import type { QuotaHistoryRepository } from '../../store/quota-history'
import { QUOTA_SAMPLE_INTERVAL_MS, type QuotaOwnerOf } from './service'

export function toQuotaSample(wire: QuotaHistorySampleWire): QuotaSample | undefined {
  if (!Number.isFinite(wire.usedPercent)) return undefined
  if (!Number.isFinite(wire.resetsAtMs) || !Number.isFinite(wire.atMs)) return undefined
  return {
    accountKey: quotaAccountKey(wire.agent, wire.email, wire.machineId),
    agent: wire.agent,
    windowKey: wire.windowKey,
    label: wire.label,
    plan: wire.plan,
    usedPercent: wire.usedPercent,
    resetsAtMs: wire.resetsAtMs,
    windowMinutes: wire.windowMinutes,
    atMs: wire.atMs,
    source: 'backfill',
  }
}

/**
 * Fold recovered samples in observation order.
 *
 * ORDER IS LOAD-BEARING HERE in a way it is not for live sampling. The importer
 * walks files, not the clock, so samples arrive shuffled across sessions; folding
 * them as they came would open and close windows in the wrong sequence. Sorting
 * by `atMs` first replays the real history.
 */
export async function ingestBackfill(
  history: QuotaHistoryRepository,
  wires: QuotaHistorySampleWire[],
  intervalMs: number = QUOTA_SAMPLE_INTERVAL_MS,
  ownerOf: QuotaOwnerOf = async () => null,
): Promise<{ recorded: number; skipped: number }> {
  // A recovered window belongs to the custodian of the machine whose files it
  // came from, as a live one does (POD-6300).
  const owners = new Map<string, UserId | null>()
  for (const wire of wires) {
    if (!owners.has(wire.machineId)) {
      owners.set(wire.machineId, await ownerOf(wire.machineId))
    }
  }
  const samples = wires
    .map((wire) => ({ sample: toQuotaSample(wire), machineId: wire.machineId }))
    .filter((s): s is { sample: QuotaSample; machineId: string } => s.sample !== undefined)
    .sort((a, b) => a.sample.atMs - b.sample.atMs)
  let recorded = 0
  for (const { sample, machineId } of samples) {
    await history.record(sample, intervalMs, owners.get(machineId) ?? null)
    recorded += 1
  }
  return { recorded, skipped: wires.length - recorded }
}
