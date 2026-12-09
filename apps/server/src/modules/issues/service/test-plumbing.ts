import { probeGitState } from '@podium/model'
import type { MetadataChange } from '@podium/protocol'
import { Ledger, type LedgerDeps, type StoredChangeRow } from '@podium/sync'
import { ModelRecords, testLedgerWriter } from '@podium/sync/testing'
import type { SessionStore } from '../../../store'
import { installChangeLogHooks } from '../../../test-support/change-log-hooks'
import { testStoreRecords } from '../../../test-support/record-writer'
import type { IssueDeps } from './types'

/** Scripted git answers for isolated service tests; production always asks a machine. */
export function issueGitTestPorts(): Pick<IssueDeps, 'readRepo' | 'gitState'> {
  return {
    async readRepo(this: IssueDeps, op, cwd, args, machineId) {
      return await this.repoOp(op as never, cwd, args, machineId)
    },
    async gitState(this: IssueDeps, target, machineId, now) {
      return await probeGitState(
        { repoOp: (op, cwd, args) => this.readRepo(op as never, cwd, args, machineId) },
        target,
        now,
      )
    },
  }
}

/**
 * TEST-ONLY funnel/ledger/publish plumbing for IssueDeps (issues #190, #255):
 * a minimal in-memory IssueFunnel (authorize → write for the write-only sites),
 * a REAL write-seam {@link Ledger} over an in-memory change-log store
 * (pass-through transact — atomicity with the SessionStore is covered by the
 * ledger suites, not here), plus the two issue PublishSpec builders WITHOUT the
 * upstream-mirror union. Production wiring lives in relay.ts (WriteFunnel +
 * Ledger + IssuePublisher).
 *
 * `broadcast` NO LONGER RECEIVES ANYTHING (POD-1203): the snapshot tail every
 * issue mutation used to call is deleted, so a caller wanting to observe what a
 * mutation published reads the ledger's appended rows — which is the same truth
 * a client is served from, and was not before.
 */
export function issueTestPlumbing(
  /**
   * Observe what a mutation PUBLISHED, one appended change row at a time.
   *
   * This used to be `(msg: ServerMessage) => void`, fed from the snapshot tail.
   * The rows are the honest replacement and a stronger observation point: a
   * snapshot could disagree with them, they are what every client is now served
   * from, and a caller asserting on a row is asserting on the value a user sees
   * rather than on the fact that a message went out.
   */
  onPublished: (change: MetadataChange) => void = () => {},
  /**
   * The ledger's transact seam, overridable so a test can run something INSIDE
   * an open write span [POD-3259]. That is how the mutable-state model tests
   * produce an interleaving while the store is still synchronous: re-entering
   * the registry from inside the span is the same window an awaited commit will
   * open, and it is the only way to open one today.
   */
  opts: {
    transact?: LedgerDeps['transact']
    /**
     * The test's store (POD-6920): each commit drains the store's change
     * capture and builds the records it reaches from this store. A test whose
     * writes reach a store must pass it; without it nothing drains the
     * capture and the store refuses the transaction.
     */
    store?: SessionStore
  } = {},
): Pick<IssueDeps, 'funnel' | 'ledger' | 'readRepo' | 'gitState'> & {
  /** The real Ledger behind `ledger`, for a test that reads the log back. */
  readonly changeLog: Ledger
} {
  const emptyRecords = new ModelRecords()
  // The Ledger reads the store's change capture, so the change log attaches
  // to the store now (POD-6920); the first commit waits for it.
  const attached = opts.store?.attachChangeLog()
  // With a store, a commit is one store transaction, as in production: the
  // write, its capture and the drain commit together.
  const store = opts.store
  const transact: LedgerDeps['transact'] =
    opts.transact ??
    (store === undefined ? async (fn) => await fn() : async (fn) => await store.transact(fn))
  const ledger = new Ledger({
    repo: memoryChangeLogStore(),
    now: Date.now,
    transact: async (fn) => {
      await attached
      return await transact(fn)
    },
    records: opts.store === undefined ? emptyRecords : testStoreRecords(opts.store),
  })
  ledger.onAppended((changes) => {
    for (const change of changes) onPublished(change)
  })
  // The store's own write funnels commit on this Ledger, as relay.ts wires them.
  if (store !== undefined) installChangeLogHooks(store, testLedgerWriter(ledger))
  return {
    ...issueGitTestPorts(),

    funnel: {
      run: async (op) => {
        op.authorize?.()
        return await op.write()
      },
    },
    ledger: testLedgerWriter(ledger),
    changeLog: ledger,
  }
}

/** In-memory ChangeLogStore (the shape LedgerDeps injects) —
 *  a plain array with an autoincrementing seq, enough for behavior tests that
 *  don't assert on durable SQL semantics. */
export function memoryChangeLogStore(): LedgerDeps['repo'] {
  // Composed from {@link StoredChangeRow} + assigned seq — not a hand-restated
  // change-row field list (POD-1251).
  type Row = StoredChangeRow & { seq: number }
  const rows: Row[] = []
  let nextSeq = 1
  // NO FEED IDENTITY HERE. Main's Ledger minted `(feedId, epoch)` through this
  // store, so its stub carried `readFeedIdentity` / `initFeedIdentity` /
  // `setEpoch`. On this branch identity is `@podium/sync`'s `feed/` registry —
  // `ChangeLogStore` has no such members, and re-adding them would be a second
  // identity source beside the one that mints the opaque epoch.
  return {
    async appendChanges(batch, eventTime) {
      return batch.map((r) => {
        const seq = nextSeq++
        rows.push({ seq, ...r, eventTime })
        return seq
      })
    },
    maxChangeSeq: async () => nextSeq - 1,
    minChangeSeq: async () => rows[0]?.seq ?? null,
    changesSince: async (cursor) => rows.filter((r) => r.seq > cursor),
    changesInRange: async (from, through, limit) =>
      rows.filter((r) => r.seq > from && r.seq <= through).slice(0, limit),
    planChangePrune: async () => ({ thresholdSeq: 0 }),
    pruneChangeBatch: async () => 0,
  }
}
