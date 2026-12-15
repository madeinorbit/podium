import type { TransactionUnit } from '../../store/executor/context'
import { applyAfterCommit, openSpanFrame } from '../../store/executor/executor'
import type { CommitRegistration } from '../../store/executor/post-commit'

interface PendingObservation<T> {
  readonly value: T
  readonly registration: CommitRegistration
  readonly previous?: PendingObservation<T>
}

/** A recorder's last successful append, visible in its transaction before commit.
 *  A rollback must not suppress the next sample. Registrations also distinguish a
 *  released savepoint from an aborted one while its enclosing batch continues. */
export class ObservationDedupe<T> {
  private committed: T | undefined
  private readonly pending = new WeakMap<TransactionUnit, PendingObservation<T>>()

  constructor(private readonly label: string) {}

  read(): T | undefined {
    const frame = openSpanFrame()
    let pending = frame ? this.pending.get(frame.unit) : undefined
    while (pending && !pending.registration.live()) pending = pending.previous
    return pending ? pending.value : this.committed
  }

  record(value: T): void {
    const frame = openSpanFrame()
    if (!frame) {
      this.committed = value
      return
    }
    this.pending.set(frame.unit, {
      value,
      previous: this.pending.get(frame.unit),
      registration: applyAfterCommit(() => {
        this.committed = value
      }, this.label),
    })
  }
}
