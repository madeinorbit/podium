import type { LedgerComposition } from './ledger-composition'
import type { SessionStore } from './store'

const composed = new WeakMap<SessionStore, LedgerComposition>()

/** `store`'s composition, if one was built, without importing its constructor. */
export function composedLedgerOf(store: SessionStore): LedgerComposition | undefined {
  return composed.get(store)
}

/** The composition root replaces the store's composition when it builds another. */
export function registerComposedLedger(store: SessionStore, composition: LedgerComposition): void {
  composed.set(store, composition)
}
