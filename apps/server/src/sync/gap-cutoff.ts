/**
 * THE DELTA GAP CUTOFF (POD-7979, design catch-up-after-absence §6).
 *
 * A client behind by more changes than a full reload would cost is told to reload instead of
 * replaying them. Two places ask, with the same answer: `GET /sync/delta` (the route resolves
 * it per request and hands the number to the worker job, which must not read settings) and a
 * socket resume (`FeedServing.resumeRefusal`), because the first socket of a workspace in a
 * process starts the log tail at its own cursor and would otherwise carry the whole gap.
 *
 * Two halves, because they cost differently: {@link GapCutoff.threshold} is config.json, cached
 * by `loadConfig` and read without I/O inside its stat window; {@link GapCutoff.enabled} is the
 * feature gate, which reads the instance settings row (one statement, by key). A caller that
 * already knows the gap asks the switch only when the gap is over the threshold.
 */
import type { PodiumSettings } from '@podium/runtime'
import { loadConfig, resolveSyncDeltaGapCutoff } from '@podium/runtime/config'
import { isFeatureEnabled } from '../features'

export const SYNC_DELTA_GAP_CUTOFF_FEATURE = 'sync-delta-gap-cutoff'

export interface GapCutoff {
  /** The most changes a catch-up may span: config.json `sync.deltaGapCutoff`, else 17,000. */
  threshold(): number
  /** Whether the `sync-delta-gap-cutoff` switch is on now. */
  enabled(): Promise<boolean>
}

/** The cutoff as the server's gate resolves it, reading the settings on each `enabled()`. */
export function gapCutoffGate(settings: () => Promise<PodiumSettings>): GapCutoff {
  return {
    threshold: () => resolveSyncDeltaGapCutoff(loadConfig()),
    enabled: async () => isFeatureEnabled(SYNC_DELTA_GAP_CUTOFF_FEATURE, await settings()),
  }
}

/** The threshold when the switch is on, else undefined: what a delta job carries. */
export async function activeGapCutoff(gate: GapCutoff | undefined): Promise<number | undefined> {
  if (gate === undefined || !(await gate.enabled())) return undefined
  return gate.threshold()
}
