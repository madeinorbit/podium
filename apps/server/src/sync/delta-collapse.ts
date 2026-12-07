/**
 * THE COLLAPSED DELTA SWITCH (POD-7981, design catch-up-after-absence §7).
 *
 * With `sync-delta-collapse` on, `GET /sync/delta` answers a range with each changed record
 * once, in its last state in the range, and refuses a range of more changes than the scan
 * bound as `gap-too-large`. The route resolves it per request and hands the bound to the
 * worker job, which must not read settings. A socket resume asks it too
 * (`FeedServing.resumeRefusal`): a gap past the gap cutoff's threshold and inside the scan
 * bound is framed from the head, so the socket does not carry it uncollapsed and the client
 * heals it over the collapsed delta; a gap past the scan bound is `gap-too-large` there too.
 *
 * Two halves, as the cutoff's: {@link DeltaCollapse.scanBound} is config.json, cached by
 * `loadConfig` and read without I/O inside its stat window; {@link DeltaCollapse.enabled}
 * is the feature gate, one read of the instance settings row (one statement, by key), once
 * per delta request and never per row.
 */
import type { PodiumSettings } from '@podium/runtime'
import { loadConfig, resolveSyncDeltaCollapseScanBound } from '@podium/runtime/config'
import { isFeatureEnabled } from '../features'

export const SYNC_DELTA_COLLAPSE_FEATURE = 'sync-delta-collapse'

export interface DeltaCollapse {
  /** The most changes one collapsed delta scans: config.json `sync.deltaCollapseScanBound`, else 200,000. */
  scanBound(): number
  /** Whether the `sync-delta-collapse` switch is on now. */
  enabled(): Promise<boolean>
}

/** The switch as the server's gate resolves it, reading the settings on each `enabled()`. */
export function deltaCollapseGate(settings: () => Promise<PodiumSettings>): DeltaCollapse {
  return {
    scanBound: () => resolveSyncDeltaCollapseScanBound(loadConfig()),
    enabled: async () => isFeatureEnabled(SYNC_DELTA_COLLAPSE_FEATURE, await settings()),
  }
}

/** What a delta job carries when the switch is on, else undefined. */
export async function activeDeltaCollapse(
  gate: DeltaCollapse | undefined,
): Promise<{ readonly scanBound: number } | undefined> {
  if (gate === undefined || !(await gate.enabled())) return undefined
  return { scanBound: gate.scanBound() }
}
