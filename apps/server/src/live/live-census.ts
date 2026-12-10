/**
 * THE LIVE CENSUS (POD-8185; design "API without session objects", POD-8105, section 3.3 item 5).
 *
 * A process with only the `api` role holds nothing of a workspace's live part. This file makes
 * that a number a test can read from another process: every named live constructor counts
 * itself here, every timer a file under `live/` arms is recorded here while it is armed, and
 * every {@link MachineRoleRequired} (`live-bridge.ts`) thrown in this process is counted here,
 * caught or not. `/version` reports all three beside its `registriesConstructed`
 * (`server.ts`), which is this census's `SessionRegistry` key, not a second counter.
 *
 * A COUNTER, NOT A CHECK. Nothing here refuses anything: the api-alone harness
 * (`test-support/api-alone.ts`) reads the numbers of its api process before and after every
 * request it drives and fails on any that is not 0. Some constructors count themselves where
 * they are built rather than in their class, and say why (`MemberAccessFollower`: only the
 * live part's instance counts; the Sync process builds one of its own and holds no session;
 * `MachineNudges`: the data composition loads its class for the create half). A class the data
 * composition loads keeps its count in a field of its own that this file reads (`Session`):
 * nothing the data composition loads may load `live/` (`workspace-composition.imports.test.ts`).
 *
 * TIMERS UNDER `live/`. A file under `live/` arms a timer only through {@link liveTimeout} or
 * {@link liveInterval} (`live-census.test.ts` reads every file under `live/` for a direct
 * `setTimeout(` or `setInterval(`), so the census knows which are armed. A timer of a live
 * constructor that still lives outside `live/` is covered by that constructor's counter.
 */

import { Session } from '../modules/sessions/session'

/** Every live constructor the census counts, by the name a test reads. */
export const LIVE_CONSTRUCTORS = [
  /** `composeLive` (`live/live-composition.ts`): a workspace's live composition. */
  'composeLive',
  /**
   * A `Session` object (`modules/sessions/session.ts`): read from its own `Session.constructed`,
   * because the data composition loads that class for its record projection.
   */
  'Session',
  /** `SessionRegistry.create` (`relay.ts`); `/version` reports it as `registriesConstructed`. */
  'SessionRegistry',
  /** The effect runner (`modules/effects/runner.ts`). */
  'EffectsRunner',
  /** The session lifecycle controller (`modules/sessions/lifecycle-controller.ts`), counted where the registry builds it. */
  'SessionLifecycleController',
  /** The residency sweep's interval (`modules/sessions/residency.ts`), when it is armed. */
  'residencySweep',
  /** The machine nudge hub (`modules/machine-nudges/index.ts`), counted where the registry builds it. */
  'MachineNudges',
  /** The member access follower of the live part (`relay.ts`), not the Sync process's. */
  'MemberAccessFollower',
  /** A job runner on lane `machine-link` (`modules/jobs/runner.ts`). */
  'machineLinkJobLane',
  /** The daemon link's frame router (`live/gateway/daemon-mux.ts`). */
  'DaemonMux',
  /** The client socket's frame router (`live/gateway/client-mux.ts`). */
  'ClientMux',
  /** The session follower (`live/session-follower.ts`, POD-8153). */
  'SessionFollower',
] as const

export type LiveConstructor = (typeof LIVE_CONSTRUCTORS)[number]

const constructed = Object.fromEntries(LIVE_CONSTRUCTORS.map((name) => [name, 0])) as Record<
  LiveConstructor,
  number
>

/** Count one construction of `name` in this process. */
export function countLiveConstruction(name: LiveConstructor): void {
  constructed[name] += 1
}

/** How many of each live constructor this process has built since it started. */
export function liveConstructions(): Readonly<Record<LiveConstructor, number>> {
  return { ...constructed, Session: Session.constructed }
}

let machineRoleRequired = 0

/**
 * Count one {@link MachineRoleRequired} thrown in this process (its constructor calls this).
 * A throw inside a fire-and-forget callback whose error is swallowed is counted too: that is
 * the point (design 3.3 item 5, review 1).
 */
export function countMachineRoleRequired(): void {
  machineRoleRequired += 1
}

/** How many {@link MachineRoleRequired} this process has thrown since it started. */
export function machineRoleRequiredThrown(): number {
  return machineRoleRequired
}

/** A timer armed through this census: clear it with {@link clearLiveTimer}. */
export interface LiveTimer {
  readonly label: string
}

interface ArmedTimer extends LiveTimer {
  readonly handle: ReturnType<typeof setTimeout>
  readonly kind: 'timeout' | 'interval'
}

/** The timers armed through this census and not yet fired (a timeout) or cleared. */
const armed = new Set<ArmedTimer>()

/** `setTimeout` for a file under `live/`: recorded until it fires or is cleared. */
export function liveTimeout(label: string, run: () => void, ms: number): LiveTimer {
  const timer: ArmedTimer = {
    label,
    kind: 'timeout',
    handle: setTimeout(() => {
      armed.delete(timer)
      run()
    }, ms),
  }
  armed.add(timer)
  return timer
}

/** `setInterval` for a file under `live/`: recorded until it is cleared. */
export function liveInterval(label: string, run: () => void, ms: number): LiveTimer {
  const timer: ArmedTimer = { label, kind: 'interval', handle: setInterval(run, ms) }
  armed.add(timer)
  return timer
}

/** Clear a timer armed through this census; clearing one twice, or a fired one, is harmless. */
export function clearLiveTimer(timer: LiveTimer | undefined): void {
  if (timer === undefined) return
  const own = timer as ArmedTimer
  if (own.kind === 'interval') clearInterval(own.handle)
  else clearTimeout(own.handle)
  armed.delete(own)
}

/** The labels of the timers armed through this census now, sorted. */
export function armedLiveTimers(): string[] {
  return [...armed].map((timer) => `${timer.kind}:${timer.label}`).sort()
}

/** What `/version` reports of this census, beside `registriesConstructed`. */
export interface LiveCensus {
  readonly constructed: Readonly<Record<LiveConstructor, number>>
  readonly armedTimers: readonly string[]
  readonly machineRoleRequired: number
}

export function liveCensus(): LiveCensus {
  return {
    constructed: liveConstructions(),
    armedTimers: armedLiveTimers(),
    machineRoleRequired: machineRoleRequiredThrown(),
  }
}
