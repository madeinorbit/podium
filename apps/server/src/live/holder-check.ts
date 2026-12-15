/**
 * DOES ANOTHER LIVE PROCESS HOLD THIS WORKSPACE? (POD-8180; design "Many workspaces per machine
 * process", POD-8084, section 3.2 check 2, as the recheck POD-8147 changed it in "Question 6").
 *
 * A `machine` process runs this after admission and before it loads a workspace live. It reads
 * the workspace's `machine_links` rows that name another process (one statement) and asks each
 * holder found, on the pipe between processes (POD-8030), whether it holds the workspace live
 * (`holds`, 2 seconds). The outcomes:
 *
 * - the holder answers `loaded: true`: refused, `workspace_held_elsewhere` (4504 on a socket);
 * - another process answers at that address, or `loaded: false`: the rows are left over. They
 *   are deleted (only where `holder` is the id that was read) and the load is an unclean end,
 *   which runs the recovery pass once after it (design 3.3, trigger 1);
 * - the connection is refused or reset twice in a row: the holder is gone (a killed process
 *   closes its port at once). Same as left over;
 * - the call times out (or breaks in any other way): the holder is NOT taken as gone, since a
 *   process whose event loop stalls looks the same as a dead one. Refused with the reason
 *   `holder_not_answering`. The time of the first such answer is kept per (workspace, holder);
 *   any answer clears it; once a holder has answered nothing but that for 30 seconds, the next
 *   dial takes over as for left-over rows. The 30 seconds must be one run of dials: a timeout
 *   that follows the previous one by more than 30 seconds starts a new run, since nobody asked
 *   in between and the holder may have answered.
 *
 * The workspace's live holder (`sync_feed.live_holder`, POD-8469, `store/live-holder.ts`) names
 * a holder too: the process that took it live and has not closed it, also where it had no daemon
 * link. Its holder is asked as a row's is; a holder found left over makes the load an unclean end.
 * The verdict carries the holder the check read ({@link HolderVerdict.seen}): the load takes the
 * workspace only where it is still that one.
 *
 * THE CHECK IS THE LIVENESS TEST; THE FENCE IS THE LOCK (POD-8469). The check alone could not
 * see three cases (design 5.3). Each is closed by the owner number on the lock row:
 *
 * 1. Two first dials at the same moment on two processes: both read no holder, both pass. The
 *    take is ONE compare-and-set on `sync_feed` from the holder read (`LiveHolderRepository.take`):
 *    one wins, the other changes no row and is refused `workspace_held_elsewhere`.
 * 2. A late write of an old holder (a process that stalled past the take-over time, was taken
 *    over and woke up): every write of a workspace a process holds live is fenced with the owner
 *    number it took it at (`LiveOwnership`, `store/executor/transaction-context.ts`); the
 *    workspace lock refuses it when the row carries another (`WorkspaceOwnershipLost`), before
 *    any statement of it commits.
 * 3. A holder silent past the take-over time that still holds its sockets: its first write is
 *    refused as in 2, and the refusal drains the workspace and closes its sockets with
 *    `4503 workspace_moved`. A process that only reads and fans out re-reads the holders of all
 *    it holds in one statement after its event loop was blocked past {@link HOLDS_CALL_TIMEOUT_MS},
 *    before it handles the next frame (`live/ownership-recheck.ts`), and drains each it lost.
 */
import { createLogger } from '@podium/logger'
import type { MachineId, WorkspaceId } from '@podium/model'
import type { HoldsAnswer, HoldsCall } from '../modules/machine-queries/pipe'
import { PipeBroken } from '../modules/machine-queries/pipe'
import { RecentMap } from '../recent-map'
import { runtimeCounters } from '../runtime-health'
import type { LiveHolderRepository } from '../store/live-holder'
import type { MachineLinksRepository } from '../store/machine-links'
import { HostRefusal } from '../workspace-host'
import { clearLiveTimer, type LiveTimer, liveTimeout } from './live-census'

const log = createLogger('server:holder-check')

/** How long one `holds` call may take. */
export const HOLDS_CALL_TIMEOUT_MS = 2_000
/** How long a holder must have answered nothing but timeouts before a dial takes over. */
export const NOT_ANSWERING_TAKEOVER_MS = 30_000
/** How many (workspace, holder) pairs the process remembers a first timeout for. */
export const NOT_ANSWERING_ENTRIES = 1_000

/** What the check needs of the pipe. */
export interface HoldsPipe {
  holds(address: string, call: HoldsCall, options: { signal: AbortSignal }): Promise<HoldsAnswer>
}

export interface HolderCheckOptions {
  /** This process's holder id. */
  readonly holder: string
  readonly pipe: HoldsPipe
  /** After a takeover deletes link rows: wake every process watching these machines. */
  readonly written: (workspaceId: WorkspaceId, machineIds: readonly MachineId[]) => void
  readonly now?: () => number
  /** A test's short time limit; {@link HOLDS_CALL_TIMEOUT_MS} otherwise. */
  readonly callTimeoutMs?: number
  /** A test's short take-over time; {@link NOT_ANSWERING_TAKEOVER_MS} otherwise. */
  readonly takeOverAfterMs?: number
}

/** The check's verdict when the load may go on. */
export interface HolderVerdict {
  /**
   * Left-over rows or a left-over live holder were found: the load runs the recovery pass once
   * after it.
   */
  readonly uncleanEnd: boolean
  /** The holders taken over, and why. */
  readonly tookOver: readonly { readonly holder: string; readonly why: TakeOverReason }[]
  /**
   * The live holder the check read (`sync_feed.live_holder`), null for none: the load's
   * compare-and-set takes the workspace only where it is still this one.
   */
  readonly seen: string | null
}

export type TakeOverReason = 'left-over' | 'gone' | 'not-answering'

type Asked =
  | { readonly kind: 'answered'; readonly answer: HoldsAnswer }
  | { readonly kind: 'gone' }
  | { readonly kind: 'not-answering'; readonly error: unknown }

/**
 * THE CHECK, one per process (its map of first timeouts is the process's). See the file
 * comment.
 */
export class HolderCheck {
  /**
   * The first time each (workspace, holder) answered with a timeout, and nothing else since.
   * Bounded: a process listed in srv/process-state.ts.
   */
  readonly notAnswering = new RecentMap<string, { first: number; last: number }>(
    NOT_ANSWERING_ENTRIES,
  )
  private readonly now: () => number
  private readonly callTimeoutMs: number
  private readonly takeOverAfterMs: number

  constructor(private readonly options: HolderCheckOptions) {
    this.now = options.now ?? Date.now
    this.callTimeoutMs = options.callTimeoutMs ?? HOLDS_CALL_TIMEOUT_MS
    this.takeOverAfterMs = options.takeOverAfterMs ?? NOT_ANSWERING_TAKEOVER_MS
  }

  /**
   * Run the check for `workspaceId` on its rows and its live holder. Throws a
   * {@link HostRefusal} `workspace_held_elsewhere` when another process holds it or has not
   * answered for less than the take-over time.
   */
  async check(
    workspaceId: WorkspaceId,
    links: Pick<MachineLinksRepository, 'otherHolders' | 'releaseAll'>,
    live: Pick<LiveHolderRepository, 'read'>,
  ): Promise<HolderVerdict> {
    const others = await links.otherHolders(this.options.holder)
    const marked = await live.read()
    const seen = marked?.holder ?? null
    // The live holder is asked once, with the rows' holders, unless it is this process.
    const markedOther =
      marked?.holder != null &&
      marked.address != null &&
      marked.holder !== this.options.holder &&
      !others.some((other) => other.holder === marked.holder)
        ? { holder: marked.holder, address: marked.address }
        : undefined
    const tookOver: { holder: string; why: TakeOverReason }[] = []
    for (const { holder, address } of markedOther ? [...others, markedOther] : others) {
      const why = await this.judge(workspaceId, holder, address)
      const machineIds = await links.releaseAll(holder)
      if (machineIds.length > 0) this.options.written(workspaceId, machineIds)
      runtimeCounters.holderTakenOver(why)
      tookOver.push({ holder, why })
      log.warn('rows of another process were left over: this load is an unclean end', {
        workspaceId,
        holder,
        why,
      })
    }
    return { uncleanEnd: tookOver.length > 0, tookOver, seen }
  }

  /** Whether the rows of `holder` are left over; throws when it holds the workspace. */
  private async judge(
    workspaceId: WorkspaceId,
    holder: string,
    address: string,
  ): Promise<TakeOverReason> {
    const key = `${workspaceId}\u0000${holder}`
    let asked = await this.ask(workspaceId, holder, address)
    // One refused or reset connection may be a blip: ask once more at once.
    if (asked.kind === 'gone') asked = await this.ask(workspaceId, holder, address)
    if (asked.kind === 'answered') {
      this.notAnswering.delete(key)
      if (asked.answer.holder === holder && asked.answer.loaded) {
        runtimeCounters.holderRefused('workspace_held_elsewhere')
        throw new HostRefusal('workspace_held_elsewhere', workspaceId, {
          heldElsewhere: { holder, reason: 'workspace_held_elsewhere' },
        })
      }
      return 'left-over'
    }
    if (asked.kind === 'gone') {
      this.notAnswering.delete(key)
      return 'gone'
    }
    const now = this.now()
    const known = this.notAnswering.get(key)
    // A run of timeouts with no gap longer than the take-over time; else a new run from now.
    const since =
      known !== undefined && now - known.last <= this.takeOverAfterMs ? known.first : now
    if (now - since >= this.takeOverAfterMs) {
      this.notAnswering.delete(key)
      log.warn('a holder answered nothing but timeouts for the take-over time: taking over', {
        workspaceId,
        holder,
        silentMs: now - since,
      })
      return 'not-answering'
    }
    this.notAnswering.set(key, { first: since, last: now })
    runtimeCounters.holderRefused('holder_not_answering')
    log.warn('a holder of the workspace did not answer: refused for now', {
      workspaceId,
      holder,
      silentMs: now - since,
      err: asked.error,
    })
    throw new HostRefusal('workspace_held_elsewhere', workspaceId, {
      heldElsewhere: { holder, reason: 'holder_not_answering' },
    })
  }

  /**
   * One `holds` call, bounded by the time limit whatever the pipe does with its signal: the call
   * is aborted and the check goes on at the limit, so a dial never waits longer.
   */
  private async ask(workspaceId: WorkspaceId, holder: string, address: string): Promise<Asked> {
    const abort = new AbortController()
    let timer: LiveTimer | undefined
    const limit = new Promise<never>((_resolve, reject) => {
      // Through the live census (POD-8185): a file under live/ arms no timer of its own.
      timer = liveTimeout(
        'holder-check holds call',
        () => {
          const timeout = new DOMException('the holds call timed out', 'TimeoutError')
          abort.abort(timeout)
          reject(timeout)
        },
        this.callTimeoutMs,
      )
    })
    try {
      const answer = await Promise.race([
        this.options.pipe.holds(address, { workspaceId, holder }, { signal: abort.signal }),
        limit,
      ])
      return { kind: 'answered', answer }
    } catch (error) {
      if (error instanceof PipeBroken && error.gone) return { kind: 'gone' }
      return { kind: 'not-answering', error }
    } finally {
      clearLiveTimer(timer)
    }
  }
}
