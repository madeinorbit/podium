/** Drain an effect trigger's wake-ups, refresh reads and executor work in tests. */
import type { EffectsRunner } from '../modules/effects/runner'
import { localRefreshOf } from '../modules/local-refresh'
import type { SessionStore } from '../store'

export async function settledEffects(
  store: SessionStore,
  runner: Pick<EffectsRunner, 'idle'> | undefined,
): Promise<void> {
  await store.database.wakeUps.settled()
  await localRefreshOf(store).settled()
  await runner?.idle()
  // The run's settlement publishes another refresh, which must also leave the
  // counted window before the next operation starts.
  await store.database.wakeUps.settled()
  await localRefreshOf(store).settled()
}
