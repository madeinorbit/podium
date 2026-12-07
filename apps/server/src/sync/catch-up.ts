/**
 * HOW A CLIENT CATCHES UP AFTER AN ABSENCE (design catch-up-after-absence §6, §7; POD-7979,
 * POD-7981, always on since POD-7987).
 *
 * `GET /sync/delta` answers a range with each changed record once, in its last state in the
 * range, and refuses a range of more changes than the scan bound as `gap-too-large`. A socket
 * resume asks the same bounds (`FeedServing.resumeRefusal`), because the first socket of a
 * workspace in a process starts the log tail at its own cursor and would otherwise carry the
 * whole gap uncollapsed: a gap past the gap cutoff and inside the scan bound is framed from
 * the head and healed over the collapsed delta; a gap past the scan bound is `gap-too-large`.
 *
 * No switch and no settings read: the two thresholds are config.json numbers, read through the
 * cached `loadConfig` (no I/O inside its stat window), and only where a gap needs them. The
 * route hands the scan bound to the worker job, which must not read config.
 */
import {
  loadConfig,
  type PodiumConfig,
  resolveSyncDeltaCatchUp,
  resolveSyncDeltaCollapseScanBound,
  resolveSyncDeltaGapCutoff,
} from '@podium/runtime/config'

export interface CatchUp {
  /** The gap past which a socket resume heals over HTTP: config.json `sync.deltaGapCutoff`, else 17,000. */
  gapCutoff(): number
  /** The most changes one collapsed delta scans: config.json `sync.deltaCollapseScanBound`, else 200,000. */
  scanBound(): number
  // LEGACY(remove-after: 2027-04): marks the uncollapsed replay fallback (`sync.deltaCatchUp: "replay"`); removing it drops the uncollapsed replay path and the fallback setting.
  /**
   * The emergency fallback, chosen once at startup: every change of the range, unbounded,
   * and a socket resume never refused for its gap, as before POD-7979 and POD-7981.
   */
  readonly replay: boolean
}

/** The collapsed catch-up, its thresholds read from config.json when a gap asks for them. */
export const COLLAPSED_CATCH_UP: CatchUp = {
  gapCutoff: () => resolveSyncDeltaGapCutoff(loadConfig()),
  scanBound: () => resolveSyncDeltaCollapseScanBound(loadConfig()),
  replay: false,
}

/**
 * The catch-up this process serves, chosen once at startup from config.json. Only the
 * LEGACY fallback setting is read here; the thresholds are read when a gap needs them.
 */
export function catchUpAtStartup(config: PodiumConfig = loadConfig()): CatchUp {
  // LEGACY(remove-after: 2027-04): selects the uncollapsed replay fallback; removing it drops the uncollapsed replay path and the `sync.deltaCatchUp` setting.
  if (resolveSyncDeltaCatchUp(config) === 'replay') return { ...COLLAPSED_CATCH_UP, replay: true }
  return COLLAPSED_CATCH_UP
}
