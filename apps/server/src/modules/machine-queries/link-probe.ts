/**
 * IS A MACHINE'S LINK ROW STILL TRUE? (POD-8158; the holder check's rule, POD-8180.)
 *
 * A `machine_links` row (POD-8030) has no renewal and no expiry: a killed link holder leaves its
 * rows behind until someone finds them. A session's lifecycle wish is written in any process and
 * acted on by the machine's link holder; after the wish commits, the writing process asks the
 * holder the row names, once, whether it is still there, so that the old routes' answer ("its
 * machine is not reachable") and the next wish read a true row.
 *
 * One `holds` call on the pipe between server processes, at most {@link LINK_PROBE_TIMEOUT_MS}:
 *
 * - the holder answers that it has the workspace: the row stays;
 * - another process answers at that address, or the holder has the workspace no more: the row
 *   is left over and deleted (only where it still names that holder);
 * - the connection is refused or reset twice in a row: the holder is gone (a killed process
 *   closes its port at once). Deleted the same way;
 * - anything else (a timeout, a broken answer, no pipe in this process): nothing is decided and
 *   the row and the wish stay as they are. A stalled holder looks like a dead one.
 *
 * A query, not a lock, and no state: nothing of the link is kept in the asking process. Its only
 * timer is the call's own time limit.
 */
import { createLogger } from '@podium/logger'
import type { MachineId, WorkspaceId } from '@podium/model'
import type { MachineLinksRepository } from '../../store/machine-links'
import { type LinkHolderPipe, PipeBroken } from './pipe'

const log = createLogger('server:link-probe')

/** How long the one `holds` call may take. */
export const LINK_PROBE_TIMEOUT_MS = 2_000

/** What the probe found. */
export type LinkProbeResult = 'no-row' | 'held' | 'released' | 'undecided'

export interface LinkProbeDeps {
  readonly links: Pick<MachineLinksRepository, 'of' | 'release' | 'otherHolders' | 'releaseAll'>
  readonly workspaceId: WorkspaceId
  /** This process's pipe and holder id; without one nothing is decided. */
  readonly relay?: { readonly holder: string; readonly pipe: Pick<LinkHolderPipe, 'holds'> }
  /** A test's short time limit; {@link LINK_PROBE_TIMEOUT_MS} otherwise. */
  readonly callTimeoutMs?: number
}

type Asked = 'held' | 'left-over' | 'gone' | 'undecided'

export class LinkProbe {
  constructor(private readonly deps: LinkProbeDeps) {}

  /** Ask the holder of `machineId`'s row; delete the row when it is gone or left over. */
  async probe(machineId: MachineId): Promise<LinkProbeResult> {
    const row = await this.deps.links.of(machineId)
    if (row === undefined) return 'no-row'
    const relay = this.deps.relay
    // This process's own row is its own link's: true while that link lives here.
    if (relay === undefined || row.holder === relay.holder) {
      return relay === undefined ? 'undecided' : 'held'
    }
    let asked = await this.ask(row.holder, row.address)
    // One refused or reset connection may be a blip: ask once more at once.
    if (asked === 'gone') asked = await this.ask(row.holder, row.address)
    if (asked === 'held') return 'held'
    if (asked === 'undecided') return 'undecided'
    await this.deps.links.release(machineId, row.holder)
    log.info('a machine link row named a holder that is gone: deleted', {
      machineId,
      holder: row.holder,
      why: asked,
    })
    return 'released'
  }

  /**
   * ASK EVERY OTHER HOLDER ONCE (POD-8162): before a machine list, so that a machine whose link
   * holder was killed shows offline at the next list. The holders are asked in parallel, all of
   * them within one {@link LINK_PROBE_TIMEOUT_MS}. Only a holder whose connection is refused
   * (twice in a row) has its rows deleted; a timeout, a stalled holder or a holder that answers
   * leaves the rows as they are, and the list shows the machines as the rows say.
   * Without a pipe in this process nothing is asked.
   */
  async probeHolders(): Promise<void> {
    const relay = this.deps.relay
    if (relay === undefined) return
    const others = await this.deps.links.otherHolders(relay.holder)
    if (others.length === 0) return
    const abort = new AbortController()
    const limit = this.deps.callTimeoutMs ?? LINK_PROBE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        abort.abort(new DOMException('the holder check timed out', 'TimeoutError'))
        resolve()
      }, limit)
    })
    const checks = others.map(async ({ holder, address }) => {
      let asked = await this.ask(holder, address, abort.signal)
      if (asked === 'gone' && !abort.signal.aborted)
        asked = await this.ask(holder, address, abort.signal)
      if (asked !== 'gone' || abort.signal.aborted) return
      const released = await this.deps.links.releaseAll(holder)
      log.info('a link holder that is gone: its machine link rows deleted', {
        holder,
        machines: released.length,
      })
    })
    try {
      await Promise.race([Promise.allSettled(checks), deadline])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private async ask(holder: string, address: string, outer?: AbortSignal): Promise<Asked> {
    const relay = this.deps.relay
    if (relay === undefined) return 'undecided'
    const abort = new AbortController()
    const onOuter = () => abort.abort(outer?.reason)
    outer?.addEventListener('abort', onOuter, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeout = new DOMException('the holds call timed out', 'TimeoutError')
        abort.abort(timeout)
        reject(timeout)
      }, this.deps.callTimeoutMs ?? LINK_PROBE_TIMEOUT_MS)
    })
    try {
      const answer = await Promise.race([
        relay.pipe.holds(
          address,
          { workspaceId: this.deps.workspaceId, holder },
          { signal: abort.signal },
        ),
        limit,
      ])
      return answer.holder === holder && answer.loaded ? 'held' : 'left-over'
    } catch (error) {
      if (error instanceof PipeBroken && error.gone) return 'gone'
      return 'undecided'
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      outer?.removeEventListener('abort', onOuter)
    }
  }
}
