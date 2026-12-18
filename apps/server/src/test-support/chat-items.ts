import type { SessionId, TranscriptItem } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionStore } from '../store'
import type { ChatItemPosition } from '../store/chat-items'
import { storeSql } from './store-sql'

/**
 * Store a session's conversation items as its machine's report does (POD-9056): the first item
 * sets the session row's `has_transcript`, a synced field, so a store with a composed ledger
 * writes them in one of its commits. A bare store writes them in a plain transaction.
 */
export async function storeChatItems(
  store: SessionStore,
  sessionId: SessionId,
  items: readonly TranscriptItem[],
): Promise<ChatItemPosition[]> {
  const composition = composedLedgerOf(store)
  if (!composition) {
    return await storeSql(store).transaction(
      async () => await store.chatItems.append(sessionId, items),
    )
  }
  let positions: ChatItemPosition[] = []
  await composition.writes.system('sessions.daemon').commit({
    write: async () => {
      positions = await store.chatItems.append(sessionId, items)
    },
  })
  return positions
}
