import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { MetadataChange } from '@podium/protocol'
import {
  type AuthorityPort,
  CHANGE_LOG_OBSERVER,
  type FeedScopingGrade,
  type ScopedChange,
} from '@podium/sync'
import { holdOperation } from '../store/executor/operation-scope'
import type { EventBus } from './bus'

const log = createLogger('server:funnel')

export interface WriteFunnelDeps {
  /** The workspace whose writes this funnel commits. */
  workspaceId: WorkspaceId
  bus: EventBus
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
  constructor(private readonly deps: WriteFunnelDeps) {
    // Ledger-appended changes fire the bus event every in-process change-log
    // consumer subscribes to (#255/#256/#257).
    //
    // THE BUS IS THE SERVER'S OWN OBSERVER, NOT A CLIENT (POD-6285): it
    // subscribes as the named system observer. It hears the writes of THIS
    // process only, which is what its reactions are for: a reaction runs in the
    // process whose write caused it, never once per process (POD-7288).
    deps.authority.subscribe(CHANGE_LOG_OBSERVER, (delivery) => {
      if (delivery.kind !== 'batch') return
      const wire = delivery.changes.flatMap(toBusChange)
      if (wire.length > 0) deps.bus.emit('oplog.appended', { changes: wire })
    })
  }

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

/**
 * The kernel's sequenced change → the shape the in-process bus carries.
 *
 * NOT a wire mapping — `oplog.appended` is an internal event (message-delivery
 * eligibility reads it), and the wire's spelling of a change row now lives at the
 * edge. An `evict` produces NO bus row: it is a per-principal VISIBILITY move,
 * not a durable entity transition, and every consumer of this event asks "did
 * this entity change?". Feeding one through as a remove is the ADR 2 Am1 D14.5
 * error in a second place.
 */
function toBusChange(change: ScopedChange): MetadataChange[] {
  if (change.op === 'evict') return []
  const base = { seq: change.seq, id: change.entityId, op: change.op }
  return [
    (change.op === 'upsert'
      ? { ...base, entity: change.entity, value: change.value }
      : { ...base, entity: change.entity }) as MetadataChange,
  ]
}
