/**
 * Switch-latency instrumentation wire contract [POD-701].
 *
 * Shared by web (emits client switch traces, reads snapshots) and server
 * (aggregates request/broadcast timings, ingests client traces). All timing
 * numbers are milliseconds. Client mark offsets are relative to the trace's
 * t0 (the user gesture that initiated the switch).
 *
 * STABILITY: metric/phase names and this wire shape are load-bearing beyond
 * this feature — the architecture-rewrite quantitative gates (POD-736, for
 * POD-310/POD-337) A/B-compare switch latency across the wire cutover using
 * these exact names. Rename or reshape only with a migration story for the
 * recorded baselines.
 *
 * ---------------------------------------------------------------------------
 * THE CUTOVER (POD-736): STABLE IS NOT FROZEN, AND THE RENAME CARRIES A MAP
 * ---------------------------------------------------------------------------
 *
 * POD-308/POD-1203 deleted the internal snapshot pipeline the `sessionsBroadcast.*`
 * phases were NAMED after. A phase name whose pipeline no longer exists has two
 * dishonest options — keep the name over different work (a baseline that silently
 * compares two different things) or drop it (a baseline with no successor). This
 * contract takes the third: the successor phases are named for the path that
 * actually runs, and {@link PHASE_MIGRATION} is the machine-readable map from
 * each retired name to it, so a recorded POD-701 baseline can still be read
 * against a post-cutover sample by a reader that has never seen either pipeline.
 *
 * ---------------------------------------------------------------------------
 * WHY EVERY SAMPLE CARRIES A PRINCIPAL AND A SLICE SIZE (POD-1077)
 * ---------------------------------------------------------------------------
 *
 * After the cutover the feed is PER-PRINCIPAL: a client receives its own scoped
 * slice, not the world. A p50 measured over the whole feed and a p50 measured
 * over one person's slice are not the same measurement, and comparing them
 * reports a speedup that is really a smaller working set. That failure is not
 * prevented by remembering to write the slice size down — it is prevented by
 * {@link PerfPrincipalSlice}, which cannot hold a summary without also holding
 * the principal it was measured for and the size of that principal's slice.
 *
 * Self-hosted snapshots retain the deployment `rpc`/`phases` maps used by recorded
 * POD-701 baselines. Hosted snapshots omit them and return only the selected
 * workspace's principal partitions and client switches.
 */

import {
  IssueIdField,
  type LoopMinuteWire,
  type LoopProfileLevelWire,
  type LoopWindowWire,
  type MachineId,
  SessionIdField,
} from '@podium/model'
import { z } from 'zod'

/** Stable client-switch mark names shared by emitters and trace readers.
 * `chat:first-paint` and `term:ready` remain diagnostic lifecycle marks;
 * `chat:interactable` and `term:interactable` are the honest quiesce sentinels.
 */
export const SWITCH_TRACE_MARKS = {
  chatFirstPaint: 'chat:first-paint',
  chatInteractable: 'chat:interactable',
  termReady: 'term:ready',
  termInteractable: 'term:interactable',
} as const

export type SwitchTraceSentinel = (typeof SWITCH_TRACE_MARKS)[keyof typeof SWITCH_TRACE_MARKS]

/**
 * Per-mark diagnostic metadata is deliberately small: marks are emitted from
 * the browser hot path and a trace already permits 200 of them. Keeping the
 * key/value limits on the wire prevents one bad diagnostic caller from turning
 * a bounded trace into an unbounded payload.
 */
const switchMarkMetaSchema = z
  .record(z.string().max(64), z.union([z.number(), z.string().max(256), z.boolean()]))
  .refine((meta) => Object.keys(meta).length <= 16, {
    message: 'switch mark meta must contain at most 16 entries',
  })

/** One named point in a client switch trace, offset from gesture t0. */
export const switchMarkSchema = z.object({
  name: z.string().max(64),
  atMs: z.number(),
  meta: switchMarkMetaSchema.optional(),
})
export type SwitchMark = z.infer<typeof switchMarkSchema>

/**
 * A completed client-side switch trace: one user gesture that changed the
 * focused session/issue, with everything observed until the view quiesced
 * (chat/terminal interactable, or timeout). Paint and transport-ready marks
 * remain in the trace so the paint-to-interactable gap is measurable.
 */
export const clientSwitchTraceSchema = z.object({
  switchId: z.string().max(64),
  /** Epoch ms of the initiating gesture. */
  startedAt: z.number(),
  sessionId: z.string().max(128).pipe(SessionIdField),
  issueId: z.string().max(128).pipe(IssueIdField).nullish(),
  /** Which view the panel landed in when the trace completed. */
  mode: z.enum(['chat', 'native', 'unknown']),
  /** True when the panel had to mount cold (not in the warm set). */
  cold: z.boolean(),
  /** Gesture → quiesce. Equal to the largest mark offset unless timed out. */
  totalMs: z.number(),
  /** True when the trace ended by timeout rather than quiescence. */
  timedOut: z.boolean(),
  marks: z.array(switchMarkSchema).max(200),
  /** Free-form counters: transcript items/bytes, replay bytes, rows built… */
  meta: z
    .record(z.string().max(128), z.union([z.number(), z.string().max(4096), z.boolean()]))
    .optional(),
})
export type ClientSwitchTrace = z.infer<typeof clientSwitchTraceSchema>

/** Rolling latency summary for one instrumented server operation. */
export interface PerfOpSummary {
  count: number
  p50Ms: number
  p90Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  lastMs: number
  /** Sum of op-specific payload bytes, when the op tracks bytes (else 0). */
  totalBytes: number
}

/**
 * Retired phase name → the delta-feed phase that carries its meaning (POD-736).
 *
 * THE MIGRATION STORY THE STABILITY NOTE REQUIRES, as data rather than prose, so
 * a baseline reader resolves it instead of a human remembering it. Read it as:
 * *a `sessionsBroadcast.X` sample recorded before the cutover is comparable to a
 * `PHASE_MIGRATION.sessionsBroadcast.X` sample recorded after it.*
 *
 * `sessionsBroadcast.publishIssues` and `.publishIssuesSkipped` are absent ON
 * PURPOSE, but the reason CHANGED at POD-1574 and the distinction matters to a
 * baseline reader. They used to be absent because they named work that still ran
 * under its own name; they are now absent because that work is DELETED, not
 * renamed — the session-list issue republish had nothing to reconcile once the
 * issue representations stopped carrying session-derived fields. A map entry
 * would still be wrong: it would send a reader to a successor phase, and these
 * two have no successor. No sample bearing either name is emitted any more.
 */
export const PHASE_MIGRATION: Readonly<Record<string, string>> = {
  /** Building the payload a client gets → evaluating the principal's slice. */
  'sessionsBroadcast.list': 'feedPublish.scope',
  /** Serializing it → framing it per connection (fromSeq, watermark, queue). */
  'sessionsBroadcast.stringify': 'feedPublish.frame',
  /** Walking the connections → draining each connection's certified frames. */
  'sessionsBroadcast.fanout': 'feedPublish.fanout',
  /** Reconcile-before-publish → the Authority's own append ordering. */
  'sessionsBroadcast.reconcile': 'feedPublish.scope',
  /** One whole publish, gesture-adjacent → one whole coalesced feed publish. */
  'sessionsBroadcast.total': 'feedPublish.total',
}

/**
 * WHICH PRINCIPAL a set of samples was measured for, and how big its slice was.
 *
 * `principal` is a DIGEST, never the principal id itself: an agent principal is
 * keyed by its session id (`principalIdOf`), and a session id in a
 * deployment-wide diagnostic read by another principal is exactly the
 * cross-principal leak this harness must not become. `kind` is kept in the clear
 * because it is a property of the transport, not of a person.
 */
export interface PerfPrincipalRef {
  /** Stable, non-identifying digest of `principalIdOf(principal)`. */
  digest: string
  kind: 'user' | 'agent'
}

/** How large the principal's visible world was while these samples were taken. */
export interface PerfSliceSize {
  /** Rows the Authority evaluated as visible at this principal's last bootstrap. */
  last: number
  min: number
  max: number
  /** Bootstraps observed. 0 means NO slice was ever measured — read `last` as
   *  unknown rather than as an empty world, which is a different claim. */
  samples: number
}

/**
 * One principal's partition of the registry.
 *
 * THE PARTITION IS THE MECHANISM, not a reporting convenience. Traces carry
 * session and issue ids, so a single shared ring is a structure in which one
 * principal's identifiers are already mixed into another's read; partitioning at
 * record time means a scoped read is expressible by SELECTION rather than by a
 * filter someone has to remember to apply.
 */
export interface PerfPrincipalSlice {
  principal: PerfPrincipalRef
  sliceSize: PerfSliceSize
  rpc: Record<string, PerfOpSummary>
  phases: Record<string, PerfOpSummary>
  clientSwitches: ClientSwitchTrace[]
}

/**
 * THE SERVER PROCESS THAT ANSWERED (POD-8164). A workspace's requests are served by any number of
 * server processes, and every number in a perf answer is that process's own: its rings, its
 * counters, the daemons linked to it. The answer names the process so its reader knows which
 * one they read; a reset resets only it.
 */
export interface PerfProcess {
  /** A random id the process drew at its start, stable for its life. */
  id: string
  /** The roles it runs, sorted: `api`, `machine`, `worker`. */
  roles: string[]
}

/** Snapshot returned by perf.snapshot: everything needed to read a switch. */
export interface PerfSnapshot {
  /** The process whose numbers these are (POD-8164). Absent only from a server a test builds. */
  process?: PerfProcess
  /** Deployment timings, present only on a self-hosted server. */
  rpc?: Record<string, PerfOpSummary>
  /** Deployment phases, present only on a self-hosted server. */
  phases?: Record<string, PerfOpSummary>
  /** Most recent client switch traces, newest last (bounded ring). */
  clientSwitches: ClientSwitchTrace[]
  /** Epoch ms the server-side registry was last reset. */
  sinceAt: number
  /**
   * The SAME samples, partitioned by the principal they were measured for, with
   * that principal's slice size (POD-736 / POD-1077). Keyed by
   * {@link PerfPrincipalRef.digest}.
   *
   * A comparison drawn from the top-level maps across the cutover does not
   * control for slice size and is INVALID rather than noisy; this is where a
   * valid, same-principal comparison comes from.
   */
  byPrincipal: Record<string, PerfPrincipalSlice>
  /** Bounded, process-local Postgres workspace write histograms (admin diagnostics). */
  workspaceWrites?: WorkspaceWriteMetricsSnapshot
  /**
   * WHAT THE EVENT LOOPS DID — this server's own rings, plus the latest minute
   * from every daemon that reported one (loop-profile-levels design §7.2).
   *
   * Here rather than in a diagnostic of its own because a switch that was slow
   * and a loop that was 90 percent busy in the same second are one question, and
   * reading them out of two endpoints means correlating two samples taken at two
   * moments. Everything above is what the server SPENT time on; this is how much
   * time there was to spend.
   *
   * ABSENT AT LEVEL `off`, which is the customer default: at `off` nothing is
   * installed — no timer, no /proc read, no ring — so there is no snapshot to
   * take, and an empty section here would claim a perfectly idle fleet. Absence
   * is the honest answer and a reader must treat it as "not measured".
   */
  loop?: PerfLoopSection
}

/** Buckets are disjoint, ending with the overflow bucket; quantiles use the last 512 samples. */
export interface MetricHistogram {
  count: number
  total: number
  max: number
  p50: number
  p95: number
  p99: number
  buckets: number[]
}

export interface WorkspaceWriteSummary {
  committed: number
  rolledBack: number
  acquisitionFailures: number
  failed: number
  uncalibratedWaits: number
  observedMs: number
  writesPerSecond: number
  waitMs: MetricHistogram
  /** Per-transaction sum of scheduler queue wait and estimated database lock wait. */
  writeWaitMs: MetricHistogram
  holdMs: MetricHistogram
  schedulerQueueMs: MetricHistogram
  /** Completed one-second intervals in the last minute, including idle seconds. */
  writesPerSecondHistogram: MetricHistogram
}

export interface WorkspaceWriteMetricsSnapshot {
  capacity: number
  evictedWorkspaces: number
  durationBoundsMs: number[]
  rateBounds: number[]
  byWorkspace: Record<string, WorkspaceWriteSummary>
}

/** The `loop` section of {@link PerfSnapshot}. */
export interface PerfLoopSection {
  /** The level THIS SERVER resolved. The parent states one level to both its
   *  children, so a daemon minute below carries the same name — but each record
   *  carries its own `level` and a reader should trust that, not this. */
  level: LoopProfileLevelWire
  /** This process's rings, newest last: 120 seconds and 60 minutes. */
  server?: {
    windows: LoopWindowWire[]
    minutes: LoopMinuteWire[]
  }
  /**
   * The newest minute each daemon LINKED TO THIS PROCESS has reported, keyed by
   * machine: none in a process without the `machine` role. IN MEMORY on the
   * server and gone with the process: a minute record is a diagnostic about a
   * running loop, and nothing in this feature is worth a table.
   *
   * A machine is absent until its daemon completes a minute AND pushes it, so an
   * absent machine means "nothing reported yet", never "an idle loop".
   */
  daemons: Record<MachineId, LoopMinuteWire>
}

/**
 * The loop record schemas, re-exported from `@podium/model`.
 *
 * They are DEFINED there because `HostMetricsWire` embeds one and this package
 * depends on that one, not the reverse (see the header of
 * `@podium/model`'s `entities/loop.ts`). They are re-exported HERE because this
 * file is the perf wire contract, and a reader who came looking for the shape of
 * `PerfSnapshot.loop` should not have to know which package won that edge.
 */
export {
  LoopBucketCostWire,
  LoopComponentWire,
  LoopMinuteWire,
  LoopProfileLevelWire,
  LoopWindowWire,
} from '@podium/model'
