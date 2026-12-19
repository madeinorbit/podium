import { type LocalRefreshStore, localRefreshOf } from '../modules/local-refresh'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import type { SessionStore } from '../store'

/** A socket-only fixture has no stored records and no refresh signals. */
export function emptyLocalRefreshStore(): LocalRefreshStore {
  return {
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    database: { wakeUps: { subscribe: () => () => {} } },
    sync: {
      maxChangeSeq: async () => 0,
      minAvailableSeq: async () => 1,
      changeRefsInRange: async () => [],
    },
  }
}

/** Finish the real post-commit signal and the listener pass it started. */
export async function settleLocalRefresh(store: SessionStore): Promise<void> {
  await store.database.effectsSettled()
  await store.database.wakeUps.settled()
  await localRefreshOf(store).drain()
  await localRefreshOf(store).settled()
}
