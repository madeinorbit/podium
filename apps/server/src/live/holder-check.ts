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
 * THIS IS A CHECK, NOT A LOCK. What it cannot see (design 5.3, closed by the lease of POD-7710):
 * a holder silent for longer than 30 seconds that still holds its sockets; a workspace held with
 * client sockets only (no `machine_links` row); two first dials at the same moment on two
 * processes; a late write of an old holder (only the availability write carries an epoch).
 */
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { HoldsAnswer, HoldsCall } from '../modules/machine-queries/pipe'
import { PipeBroken } from '../modules/machine-queries/pipe'
import type { MachineLinksRepository } from '../store/machine-links'
import { HostRefusal } from '../workspace-host'

const log = createLogger('server:holder-check')

/** How long one `holds` call may take. */
export const HOLDS_CALL_TIMEOUT_MS = 2_000
/** How long a holder must have answered nothing but timeouts before a dial takes over. */
export const NOT_ANSWERING_TAKEOVER_MS = 30_000
/** How many (workspace, holder) pairs the process remembers a first timeout for. */
export const NOT_ANSWERING_ENTRIES = 1_000

/**
 * A map that keeps at most `limit` entries, dropping the one used least recently. A read or a
 * write counts as a use.
 */
export class RecentMap<K, V> {
  private readonly entries = new Map<K, V>()
  constructor(readonly limit: number) {}

  get(key: K): V | undefined {
    const value = this.entries.get(key)
    if (value === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }

  set(key: K, value: V): void {
    this.entries.delete(key)
    this.entries.set(key, value)
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
  }

  delete(key: K): void {
    this.entries.delete(key)
  }

  get size(): number {
    return this.entries.size
  }
}

/** What the check needs of the pipe. */
export interface HoldsPipe {
  holds(address: string, call: HoldsCall, options: { signal: AbortSignal }): Promise<HoldsAnswer>
}

export interface HolderCheckOptions {
  /** This process's holder id. */
  readonly holder: string
  readonly pipe: HoldsPipe
  readonly now?: () => number
  /** A test's short time limit; {@link HOLDS_CALL_TIMEOUT_MS} otherwise. */
  readonly callTimeoutMs?: number
  /** A test's short take-over time; {@link NOT_ANSWERING_TAKEOVER_MS} otherwise. */
  readonly takeOverAfterMs?: number
}

/** The check's verdict when the load may go on. */
export interface HolderVerdict {
  /** Left-over rows were found and deleted: the load runs the recovery pass once after it. */
  readonly uncleanEnd: boolean
  /** The holders whose rows were deleted, and why. */
  readonly tookOver: readonly { readonly holder: string; readonly why: TakeOverReason }[]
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
   * Run the check for `workspaceId` on its rows. Throws a {@link HostRefusal}
   * `workspace_held_elsewhere` when another process holds it or has not answered for less than
   * the take-over time.
   */
  async check(
    workspaceId: WorkspaceId,
    links: Pick<MachineLinksRepository, 'otherHolders' | 'releaseAll'>,
  ): Promise<HolderVerdict> {
    const others = await links.otherHolders(this.options.holder)
    const tookOver: { holder: string; why: TakeOverReason }[] = []
    for (const { holder, address } of others) {
      const why = await this.judge(workspaceId, holder, address)
      await links.releaseAll(holder)
      tookOver.push({ holder, why })
      log.warn('rows of another process were left over: this load is an unclean end', {
        workspaceId,
        holder,
        why,
      })
    }
    return { uncleanEnd: tookOver.length > 0, tookOver }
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
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeout = new DOMException('the holds call timed out', 'TimeoutError')
        abort.abort(timeout)
        reject(timeout)
      }, this.callTimeoutMs)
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
      clearTimeout(timer)
    }
  }
}
