import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { AuthorityPort, FeedScopingGrade } from '@podium/sync'
import { holdOperation } from '../store/executor/operation-scope'

const log = createLogger('server:funnel')

export interface WriteFunnelDeps {
  /** The workspace whose writes this funnel commits. */
  workspaceId: WorkspaceId
  /**
   * THE SERVING EDGE (POD-1203) — the one tail entity truth leaves through.
   *
   * POD-7288: the funnel no longer hands it deliveries. Every live delivery comes from the
   * serving edge's log tail (`gateway/feed-tail.ts`), which follows the database for the
   * workspace whichever process wrote, so a write of this process and a write of another
   * reach a device by the same route, in one order. What is left here is the flush barrier
   * callers wait on.
   */
  serving: FeedServingPort
  /**
   * THE AUTHORITY (POD-305) — the sync kernel's write seam and the SINGLE writer
   * of the durable `changes` table.
   *
   * Must be the SAME instance the Ledger facade wraps (`ledger.authority`):
   * two Authorities over one store would each keep their own dedup baseline and
   * their own ordered queue.
   */
  authority: AuthorityPort
}

/** What the funnel needs of the serving edge. Narrow so a test can drive it. */
export interface FeedServingPort {
  /** Publish what the serving edge holds for its sockets now. */
  flushPending(): void | Promise<void>
  /** Resolves once the log tail has handed on what it was given or woken for. */
  logTail?(): { settled(): Promise<void> }
}

export class WriteFunnel {
  constructor(private readonly deps: WriteFunnelDeps) {}

  /**
   * Authorize → write ordering for the write-only call sites (issue mail,
   * subscriptions — durable writes whose fan-out, if any, happens elsewhere).
   * `authorize` throwing stops everything: a forbidden op must never write.
   */
  async run<T>(op: { authorize?: () => Promise<void>; write: () => Promise<T> }): Promise<T> {
    // Through the KERNEL, so the order is the Authority's to enforce rather than
    // this method's to remember. Source repositories name any records they
    // change; a write without affected records appends nothing.
    //
    // No `arbitrate`, so this cannot be rejected; the outcome is committed by
    // construction. Asserted rather than cast, because "cannot happen" plus a
    // cast is how a silently dropped write ships.
    const outcome = await this.deps.authority.commit({
      ...(op.authorize === undefined ? {} : { authorize: op.authorize }),
      write: op.write,
    })
    if (outcome.outcome !== 'committed') {
      throw new Error(
        `WriteFunnel.run: the Authority rejected a write it was never asked to arbitrate ` +
          `(${outcome.reason}). That is a kernel invariant break, not a caller error.`,
      )
    }
    return outcome.result
  }

  async cursor(): Promise<number> {
    return await this.deps.authority.cursor()
  }

  /** What kind of answer this server's visibility policy gives (POD-376). A
   *  passthrough, so there is one source and no copy. */
  visibilityGrade(): FeedScopingGrade {
    return this.deps.authority.visibilityGrade()
  }

  /**
   * Publish NOW what the serving edge holds: the barrier callers (the session
   * broadcast's full flush, tests, dispose) wait on. It waits for the pass the
   * log tail is running first. Not for the Authority's queued delivery passes:
   * a bus listener runs inside one, and waiting for it from there would wait for
   * itself. Keeps the originating operation alive until it resolves.
   */
  flushDeltas(): Promise<void> {
    const completion = (async () => {
      try {
        await this.deps.serving.logTail?.().settled()
        await this.deps.serving.flushPending()
      } catch (err) {
        log.warn('feed publication failed', { err })
      }
    })()
    holdOperation(completion)
    return completion
  }
}
