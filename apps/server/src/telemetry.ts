/**
 * Server-side telemetry composition.
 *
 * The server is the SOLE emitter (D10): joined daemons and clients are covered
 * by the hub's decision and never construct one of these. This module is the
 * only place that decides WHICH signals feed the counters — @podium/telemetry
 * owns what may be sent; this owns what we choose to count.
 *
 * Everything here is subscription-shaped and best-effort. A telemetry failure
 * must never affect a user-visible code path, so the bus and the local refresh
 * (both isolate listener errors per listener) are the whole integration
 * surface: no session spawn, issue mutation, or shutdown can fail because of
 * this file.
 */
import { resolveInstallDir, stateDir } from '@podium/runtime/config'
import { TelemetryEmitter } from '@podium/telemetry'
import type { EventBus } from './modules/bus'
import type { LocalRefreshFeed } from './modules/local-refresh'

export interface TelemetryWiringDeps {
  /** Consent and identity, read per record and per flush: the settings row, never held. */
  loadConfig?: (() => Promise<import('@podium/runtime/config').PodiumConfig>) | undefined
  bus: EventBus
  /**
   * The records any server process saved (the workspace's local refresh, POD-7810): an issue
   * is changed by whichever process serves the request, rarely this one.
   */
  records: Pick<LocalRefreshFeed, 'on'>
  /** Read at FLUSH time only — never retained between flushes. */
  machineCount: () => number
  /** Enabled Labs flag ids. Read when a report is built, never retained. */
  labs?: () => Promise<readonly string[]>
  /** Injected in tests; defaults to the real state dir / install root. */
  stateDir?: string
  installRoot?: string
}

export interface TelemetryWiring {
  emitter: TelemetryEmitter
  /** Unsubscribes and stops the flush timer. */
  stop: () => void
  /** Best-effort final flush for the graceful-shutdown path. */
  flush: () => Promise<void>
}

/**
 * Construct the emitter and subscribe it to the signals that feed the `usage`
 * tier. Consent is NOT checked here: the emitter re-reads it on every record
 * and every flush (D4/D9), so wiring is unconditional and a user who opts in
 * mid-run starts counting with no restart.
 *
 * The subscriptions map 1:1 onto the schema's closed `features` enum — there is
 * deliberately no generic "track this string" seam, because that is exactly how
 * a free-text field gets added by accident.
 *
 * That 1:1 claim is load-bearing, and it was false in the first cut: the enum
 * also held `spec` and `handoff`, which nothing here ever set, so every report
 * would have reported them false forever. Keep it true — a `features` member
 * with no `markFeature` call below is not a gap in the data, it is a lie in the
 * data. Adding a surface means adding the signal AND the subscription; the
 * drift guards then force the doc and the example to follow. (POD-739 tracks
 * wiring `spec` and `handoff` back.)
 */
export function wireTelemetry(deps: TelemetryWiringDeps): TelemetryWiring {
  const emitter = new TelemetryEmitter({
    loadConfig: deps.loadConfig,
    stateDir: deps.stateDir ?? stateDir(),
    installRoot: deps.installRoot ?? resolveInstallDir(),
    // Must stay the literal `process.env.PODIUM_APP_VERSION`: build-bun's
    // --define only rewrites that exact expression, and a dynamic read would
    // leave shipped builds reporting 'dev' forever (the SP-f4b9 gotcha).
    version: process.env.PODIUM_APP_VERSION ?? 'dev',
    gauges: () => ({ machines: deps.machineCount() }),
    labs: deps.labs,
  })

  const unsubscribes = [
    deps.bus.on('session.startHandedOver', ({ agentKind }) => {
      void emitter.recordSession(agentKind)
    }),
    // 'issues' = the tracker was used this window. Any saved issue change is
    // proof enough, whichever process saved it; the payload records only that
    // the surface was touched, never by whom, on what, or with what text.
    deps.records.on(['issueProjection'], () => {
      void emitter.markFeature('issues')
    }),
  ]

  void emitter.start()

  return {
    emitter,
    stop: () => {
      for (const off of unsubscribes) off()
      emitter.stop()
    },
    flush: async () => await emitter.flush(),
  }
}
