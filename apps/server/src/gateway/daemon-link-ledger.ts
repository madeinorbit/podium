/**
 * WHAT EVERY DAEMON LINK OF THIS PROCESS HOLDS IN MEMORY (POD-8714), per workspace and in total, so
 * that one workspace's links cannot take a shared machine process's memory from the others.
 *
 * A link's frames are in one of two places: HELD by its meter (daemon-frame-meter.ts), waiting for
 * its rates, or IN FLIGHT, handed to their handler and not yet settled. Both are counted here in
 * bytes after inflate, the size each frame parsed from.
 *
 * - In flight is a gate: a link's meter does not hand on a frame while its workspace, or the whole
 *   process, has its in-flight budget out. The frame waits, held, and the link is woken when a
 *   frame in flight settles. A workspace or process with nothing in flight always takes one frame,
 *   so a single large answer is never refused for good.
 * - Held is a ceiling: a workspace holding past its budget loses its largest link, and the process
 *   holding past its own loses the largest link of the workspace holding the most. The tenant
 *   who sends the most is the one closed, not the one whose frame came last. A closed link's
 *   machine redials, and resends every report the server has not confirmed.
 *
 * The process budget is a setting sized to the machine ({@link resolveDaemonLinkMemoryBytes}).
 * Nothing here runs a statement or a timer: it is a few numbers per workspace.
 */
import { totalmem } from 'node:os'

/** Why a link was closed for what it held or sent. */
export type DaemonLinkOverflow =
  /** It held more than its own bound. */
  | 'held'
  /** It was over a rate, with frames held, without a break, for too long. */
  | 'throttled'
  /** It was the largest link of a workspace holding more than its bound. */
  | 'workspace'
  /** It was the largest link of the largest workspace while the process held too much. */
  | 'process'

/** One link, as the ledger sees it: its meter. */
export interface LedgerLink {
  readonly workspaceId: string
  readonly heldBytes: number
  /** Over a budget: close it, saying why. */
  evict(why: DaemonLinkOverflow): void
  /** Frames in flight settled somewhere it waited on: try its held frames again. */
  wake(): void
}

/** What one workspace's links may hold, and have in flight, in one process. */
export const DAEMON_WORKSPACE_HELD_MAX_BYTES = 64 * 1024 * 1024
export const DAEMON_WORKSPACE_IN_FLIGHT_MAX_BYTES = 32 * 1024 * 1024

/** The process setting for {@link resolveDaemonLinkMemoryBytes}. */
export const DAEMON_LINK_MEMORY_SETTING = 'PODIUM_DAEMON_LINK_MEMORY_BYTES'
const MIB = 1024 * 1024
/** The default process budget: a sixteenth of the machine's memory, within these bounds. */
const DEFAULT_MIN_BYTES = 128 * MIB
const DEFAULT_MAX_BYTES = 1024 * MIB

/**
 * The bytes every daemon link of this process may hold and have in flight, all summed: half for
 * each. Counted as the frames' text, which is a few times smaller than what they parse to, so the
 * default is a sixteenth of the machine's memory (at least 128 MiB, at most 1 GiB). The setting
 * overrides it; a malformed value fails the start, naming it.
 */
export function resolveDaemonLinkMemoryBytes(
  env: Readonly<Record<string, string | undefined>>,
  override?: number,
  machineBytes: number = totalmem(),
): number {
  const raw = override ?? env[DAEMON_LINK_MEMORY_SETTING]
  if (raw !== undefined && String(raw).trim() !== '') {
    const value = typeof raw === 'number' ? raw : Number(raw.trim())
    if (!Number.isSafeInteger(value) || value < 2 * MIB)
      throw new Error(
        `${DAEMON_LINK_MEMORY_SETTING} must be a whole number of bytes, at least 2 MiB, got ${JSON.stringify(raw)}`,
      )
    return value
  }
  return Math.min(DEFAULT_MAX_BYTES, Math.max(DEFAULT_MIN_BYTES, Math.floor(machineBytes / 16)))
}

export interface DaemonLinkLedgerLimits {
  /** Held and in flight, all links summed: half for each. */
  readonly processBytes: number
  readonly workspaceHeldBytes?: number
  readonly workspaceInFlightBytes?: number
}

interface WorkspaceLinks {
  held: number
  inFlight: number
  readonly links: Set<LedgerLink>
}

export class DaemonLinkLedger {
  private readonly workspaces = new Map<string, WorkspaceLinks>()
  /** Links whose next frame waits for in-flight bytes to settle, woken in the order they waited. */
  private readonly waiting = new Set<LedgerLink>()
  private held = 0
  private inFlight = 0
  /** Links closed by this ledger since start, by why. */
  readonly evicted = { workspace: 0, process: 0 }
  readonly processHeldBytes: number
  readonly processInFlightBytes: number
  readonly workspaceHeldBytes: number
  readonly workspaceInFlightBytes: number

  constructor(limits: DaemonLinkLedgerLimits) {
    this.processHeldBytes = Math.floor(limits.processBytes / 2)
    this.processInFlightBytes = Math.floor(limits.processBytes / 2)
    this.workspaceHeldBytes = limits.workspaceHeldBytes ?? DAEMON_WORKSPACE_HELD_MAX_BYTES
    this.workspaceInFlightBytes =
      limits.workspaceInFlightBytes ?? DAEMON_WORKSPACE_IN_FLIGHT_MAX_BYTES
  }

  /** Every link's bytes, for the tests and the operator: held and in flight. */
  get totals(): { readonly held: number; readonly inFlight: number; readonly workspaces: number } {
    return { held: this.held, inFlight: this.inFlight, workspaces: this.workspaces.size }
  }

  /** One workspace's bytes, held and in flight. */
  workspaceTotals(workspaceId: string): { readonly held: number; readonly inFlight: number } {
    const entry = this.workspaces.get(workspaceId)
    return { held: entry?.held ?? 0, inFlight: entry?.inFlight ?? 0 }
  }

  join(link: LedgerLink): void {
    this.entry(link.workspaceId).links.add(link)
  }

  /** The link closed. Its frames in flight are still counted until they settle. */
  leave(link: LedgerLink): void {
    this.waiting.delete(link)
    const entry = this.workspaces.get(link.workspaceId)
    if (!entry) return
    entry.links.delete(link)
    this.drop(link.workspaceId, entry)
  }

  /**
   * Whether a frame of `bytes` may go in flight now. False: the link is put in the queue of
   * links woken when bytes in flight settle.
   */
  admitInFlight(link: LedgerLink, bytes: number): boolean {
    const entry = this.workspaces.get(link.workspaceId)
    const workspace = entry?.inFlight ?? 0
    const fits =
      (workspace === 0 || workspace + bytes <= this.workspaceInFlightBytes) &&
      (this.inFlight === 0 || this.inFlight + bytes <= this.processInFlightBytes)
    if (fits) this.waiting.delete(link)
    else this.waiting.add(link)
    return fits
  }

  /** A frame was held: count it, and close the largest link where a budget is now past. */
  addHeld(link: LedgerLink, bytes: number): void {
    const entry = this.entry(link.workspaceId)
    entry.held += bytes
    this.held += bytes
    if (entry.held > this.workspaceHeldBytes) {
      this.evicted.workspace += 1
      largestOf(entry.links)?.evict('workspace')
    }
    if (this.held > this.processHeldBytes) {
      let largest: WorkspaceLinks | undefined
      for (const candidate of this.workspaces.values())
        if (!largest || candidate.held > largest.held) largest = candidate
      const victim = largest && largestOf(largest.links)
      if (victim) {
        this.evicted.process += 1
        victim.evict('process')
      }
    }
  }

  /** Held bytes went: handed on, or dropped with their link. */
  removeHeld(workspaceId: string, bytes: number): void {
    if (bytes === 0) return
    const entry = this.workspaces.get(workspaceId)
    if (entry) {
      entry.held -= bytes
      this.drop(workspaceId, entry)
    }
    this.held -= bytes
  }

  addInFlight(workspaceId: string, bytes: number): void {
    this.entry(workspaceId).inFlight += bytes
    this.inFlight += bytes
  }

  /** A frame's handler settled: its bytes are no longer in flight; wake the links that waited. */
  removeInFlight(workspaceId: string, bytes: number): void {
    const entry = this.workspaces.get(workspaceId)
    if (entry) {
      entry.inFlight -= bytes
      this.drop(workspaceId, entry)
    }
    this.inFlight -= bytes
    if (this.waiting.size === 0) return
    for (const link of [...this.waiting]) {
      this.waiting.delete(link)
      link.wake()
    }
  }

  private entry(workspaceId: string): WorkspaceLinks {
    let entry = this.workspaces.get(workspaceId)
    if (!entry) {
      entry = { held: 0, inFlight: 0, links: new Set() }
      this.workspaces.set(workspaceId, entry)
    }
    return entry
  }

  private drop(workspaceId: string, entry: WorkspaceLinks): void {
    if (entry.links.size === 0 && entry.held <= 0 && entry.inFlight <= 0)
      this.workspaces.delete(workspaceId)
  }
}

function largestOf(links: Set<LedgerLink>): LedgerLink | undefined {
  let largest: LedgerLink | undefined
  for (const link of links) if (!largest || link.heldBytes > largest.heldBytes) largest = link
  return largest && largest.heldBytes > 0 ? largest : undefined
}
