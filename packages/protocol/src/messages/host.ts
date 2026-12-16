import {
  AgentKind,
  AgentMemoryWire,
  boundedArray,
  HostDiskWire,
  HostMemoryWire,
  HostMetricsWire,
  ProjectMemoryWire,
  SessionIdField,
  WIRE_FRAME_LIST_MAX,
} from '@podium/model'
import { z } from 'zod'

// MachineWire, host metrics + memory, usage buckets and agent/machine quota all
// live in @podium/model (POD-300) as one named per-machine fact group — see
// packages/model/src/entities/machine.ts for why they are grouped and for the
// see/use partition recorded on each field. What stays here is the FRAMES.

// Machines, their access and their checkouts reach clients as synced records
// (`machine`, `machineAccess`, `checkout`; POD-6644). The `machinesChanged`
// broadcast and the `worktreesChanged` invalidation that made clients re-fetch
// repositories are gone.

// Latest sample per daemon host. An array (not a single host) so the wire shape
// already accommodates multiple machines each running a daemon.
export const HostMetricsChangedMessage = z.object({
  type: z.literal('hostMetricsChanged'),
  hosts: z.array(HostMetricsWire),
})
// A session crossed into a state that wants the human (question, permission,
// error, plan approval). Clients surface it as a web notification when hidden.
export const AttentionEventMessage = z.object({
  type: z.literal('attentionEvent'),
  sessionId: SessionIdField,
  title: z.string(),
  body: z.string(),
})

// Periodic host health sample (currently every ~5 s). hostname keys the server's
// latest-per-host map so several machines' daemons can report side by side.
export const HostMetricsMessage = z.object({
  type: z.literal('hostMetrics'),
  ...HostMetricsWire.shape,
})


// On-demand (chip click), not periodic — a full /proc walk is too heavy for the
// 5s hostMetrics heartbeat. `roots` are the machine’s registered repo/worktree paths selected by the server;
// the daemon attributes non-agent processes to them by working directory.

// Who owns the used memory. Agents are attributed by process tree (the session's
// PTY/durable-host subtree); projects by working directory under a controlled root.
// Sizes are PSS where readable (shared pages divided fairly), RSS otherwise.

export const HostMemoryBreakdown = z.object({
  hostname: z.string(),
  sampledAt: z.string(), // ISO 8601
  // False where the breakdown can't be computed (no /proc — macOS/Windows);
  // memory + otherBytes still carry the headline numbers.
  supported: z.boolean(),
  memory: HostMemoryWire,
  /** Capacity of the volume the daemon's home sits on. Omitted when statfs
   *  refuses, leaving the panel without a disk meter. */
  disk: HostDiskWire.optional(),
  agents: boundedArray(AgentMemoryWire, WIRE_FRAME_LIST_MAX),
  projects: boundedArray(ProjectMemoryWire, WIRE_FRAME_LIST_MAX),
  // used − agents − projects: everything on the box we don't control.
  otherBytes: z.number().int().nonnegative(),
})
export type HostMemoryBreakdown = z.infer<typeof HostMemoryBreakdown>

// A potentially multi-minute inode walk. The server derives both sets from
// registered repositories plus git's worktree registry; a web caller cannot
// point the daemon at an arbitrary path.

export const ReclaimDiskEstimate = z.object({
  recoverableBytes: z.number().int().nonnegative().optional(),
  measuredAt: z.string().optional(),
  error: z.string().optional(),
})

/** One recovered reading. Deliberately the RAW sample rather than a folded
 *  window: folding is the server's job, and running it in two places would be
 *  two answers to "is this the same window?". */
export const QuotaHistorySampleWire = z.object({
  agent: AgentKind,
  /** Account email when the harness files name one; absent falls back to the
   *  machine, matching `quotaAccountKey`. */
  email: z.string().optional(),
  machineId: z.string(),
  windowKey: z.string().min(1),
  label: z.string(),
  plan: z.string().optional(),
  usedPercent: z.number(),
  resetsAtMs: z.number(),
  windowMinutes: z.number().int().nonnegative(),
  atMs: z.number(),
})
export type QuotaHistorySampleWire = z.infer<typeof QuotaHistorySampleWire>
