/**
 * A SIDE EFFECT HAPPENS ONCE (POD-7911, design POD-7834 D1). The message guards of POD-7834 each
 * turn an in-memory "already done" list into a saved mark written in the transaction of the effect
 * it guards. Each guard's test proves the same three things with this helper:
 *
 *  - twice: the trigger runs twice in one process, and the effect happens once;
 *  - restart: the trigger's transaction fails before its commit (no mark, no effect), then a NEW
 *    instance of the service over the same database gets the trigger (the effect happens), and
 *    another new instance gets it again (still once);
 *  - two processes: two server processes over one database get the trigger at the same moment,
 *    and the effect happens once (`expectEffectOnceAcrossProcesses`, on the core-process cluster).
 *
 * The effect is counted from what was saved (an event row, a message's state), never from a list
 * in the service's memory, which a new instance would not have.
 */

import { expect } from 'vitest'

/** The failure a {@link TransactionFault} throws inside the transaction it breaks. */
export class TransactionFaultError extends Error {
  constructor() {
    super('the process died before the commit')
    this.name = 'TransactionFaultError'
  }
}

type Transact = <T>(fn: () => Promise<T>) => Promise<T>

/**
 * Breaks the NEXT transaction run through {@link wrap} once armed: the body runs to its end and
 * then throws inside the transaction, so everything it wrote rolls back, as when the process dies
 * before the commit. A case wires its service's "run this in one transaction" through `wrap`.
 */
export class TransactionFault {
  private armed = false
  /** How many transactions it broke. */
  fired = 0

  arm(): void {
    this.armed = true
  }

  wrap(transact: Transact): Transact {
    return async <T>(fn: () => Promise<T>): Promise<T> =>
      await transact(async () => {
        const value = await fn()
        if (this.armed) {
          this.armed = false
          this.fired++
          throw new TransactionFaultError()
        }
        return value
      })
  }
}

/** One guard under test: how to get a service, fire the trigger, and count the effect. */
export interface EffectOnceCase<S> {
  /**
   * A new instance of the service over the case's one database, its transactions run through
   * `fault.wrap` (the restart check breaks one of them). Called once by the twice check and three
   * times by the restart check.
   */
  open(fault: TransactionFault): Promise<S>
  /** What can do the effect: a report, a delivery outcome, a sweep. */
  trigger(service: S): Promise<void>
  /** How many times the effect happened, read from what was saved (through the open instance). */
  count(service: S): Promise<number>
  /** Close an instance (its timers, its store); the database stays. */
  close?(service: S): Promise<void>
}

/** The trigger runs twice in one process; the effect happens once. */
export async function expectEffectOnceTwice<S>(target: EffectOnceCase<S>): Promise<void> {
  const service = await target.open(new TransactionFault())
  try {
    expect(await target.count(service), 'no effect before the trigger').toBe(0)
    await target.trigger(service)
    expect(await target.count(service), 'the first trigger does the effect').toBe(1)
    await target.trigger(service)
    expect(await target.count(service), 'the second trigger does nothing').toBe(1)
  } finally {
    await target.close?.(service)
  }
}

/**
 * The trigger's transaction fails before its commit: no mark and no effect. A new instance then
 * gets the trigger (the effect happens once), and another new instance gets it again (still once).
 */
export async function expectEffectOnceAcrossRestart<S>(target: EffectOnceCase<S>): Promise<void> {
  const fault = new TransactionFault()
  const crashed = await target.open(fault)
  try {
    expect(await target.count(crashed), 'no effect before the trigger').toBe(0)
    fault.arm()
    await target.trigger(crashed).then(
      () => undefined,
      (error: unknown) => {
        if (!(error instanceof TransactionFaultError)) throw error
      },
    )
    expect(fault.fired, "the trigger ran the fault's transaction").toBe(1)
    expect(await target.count(crashed), 'a rolled-back transaction leaves no effect').toBe(0)
  } finally {
    await target.close?.(crashed)
  }
  for (const [label, expected] of [
    ['the first new instance does the effect', 1],
    ['a second new instance does nothing', 1],
  ] as const) {
    const service = await target.open(new TransactionFault())
    try {
      await target.trigger(service)
      expect(await target.count(service), label).toBe(expected)
    } finally {
      await target.close?.(service)
    }
  }
}

/** Both in-process checks, in order, each on its own database (`fresh` makes one). */
export async function expectEffectOnce<S>(fresh: () => Promise<EffectOnceCase<S>>): Promise<void> {
  await expectEffectOnceTwice(await fresh())
  await expectEffectOnceAcrossRestart(await fresh())
}
