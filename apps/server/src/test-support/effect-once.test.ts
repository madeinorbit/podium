/**
 * THE EFFECT-ONCE HELPER (POD-7911) proves what it claims: a guard whose mark is saved in the
 * transaction of its effect passes both in-process checks, and a guard that remembers in memory
 * passes "twice" and fails "restart", which is the defect the message guards of POD-7834 remove.
 */

import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import {
  type EffectOnceCase,
  expectEffectOnceAcrossRestart,
  expectEffectOnceTwice,
  type TransactionFault,
} from './effect-once'
import { openTestStore } from './open-test-store'

const KEY = 'effect-once-key'
const KIND = 'test.effect-once'
const NOW = '2026-12-04T12:00:00.000Z'
const EARLIER = '2026-12-04T11:00:00.000Z'

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

async function effects(store: SessionStore): Promise<number> {
  return (await store.events.listEventsSince(0, { kinds: [KIND], limit: 100 })).length
}

async function appendEffect(store: SessionStore): Promise<void> {
  await store.events.appendEvent({ ts: NOW, kind: KIND, subject: KEY })
}

/** A guard as the design wants it: the mark and the effect commit in one transaction. */
class SavedMarkNotifier {
  constructor(
    private readonly store: SessionStore,
    private readonly transact: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {}

  async notify(): Promise<void> {
    await this.transact(async () => {
      if (!(await this.store.messages.claimWakeCooldown(KEY, NOW, EARLIER))) return
      await appendEffect(this.store)
    })
  }
}

/** The defect: "already done" is a list in this instance's memory. */
class InMemoryNotifier {
  private readonly done = new Set<string>()

  constructor(
    private readonly store: SessionStore,
    private readonly transact: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {}

  async notify(): Promise<void> {
    if (this.done.has(KEY)) return
    this.done.add(KEY)
    await this.transact(async () => await appendEffect(this.store))
  }
}

type Notifier = SavedMarkNotifier | InMemoryNotifier

/** Each instance a new service over the one store: what a restart keeps is the database. */
async function notifierCase(
  make: (store: SessionStore, fault: TransactionFault) => Notifier,
): Promise<EffectOnceCase<Notifier>> {
  const store = await openTestStore(':memory:')
  stores.push(store)
  return {
    open: async (fault) => make(store, fault),
    trigger: async (notifier) => await notifier.notify(),
    count: async () => await effects(store),
  }
}

const saved = (store: SessionStore, fault: TransactionFault) =>
  new SavedMarkNotifier(
    store,
    fault.wrap(async (fn) => await store.transact(fn)),
  )
const inMemory = (store: SessionStore, fault: TransactionFault) =>
  new InMemoryNotifier(
    store,
    fault.wrap(async (fn) => await store.transact(fn)),
  )

describe('expectEffectOnce', () => {
  it('passes a guard whose mark commits with its effect', async () => {
    await expectEffectOnceTwice(await notifierCase(saved))
    await expectEffectOnceAcrossRestart(await notifierCase(saved))
  })

  it('fails a guard that remembers in memory, on the restart check only', async () => {
    await expectEffectOnceTwice(await notifierCase(inMemory))
    await expect(expectEffectOnceAcrossRestart(await notifierCase(inMemory))).rejects.toThrow(
      /a second new instance does nothing/,
    )
  })
})
