import type { WorkspaceId } from '@podium/model'
import type { AuthorityPort, FeedScopingGrade } from '@podium/sync'

export interface WriteFunnelDeps {
  /** The workspace whose writes this funnel commits. */
  workspaceId: WorkspaceId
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
}
