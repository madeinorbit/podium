import type { LedgerWriter } from '@podium/sync'
import type { SessionStore } from '../store'
import { changeLogCommit } from '../store/change-log-commit'

export function installChangeLogHooks(
  store: Pick<SessionStore, 'events' | 'messages' | 'sessions' | 'effects' | 'interactions'>,
  writer: Pick<LedgerWriter, 'commit'>,
): void {
  const commit = changeLogCommit(writer)
  store.events.setLogCommit(commit)
  store.messages.setFeedCapture(commit)
  store.sessions.setMessageWindowWrite(async (write) => {
    await commit(write)
  })
  store.effects.setFeedCapture(commit)
  store.interactions.setFeedCapture(commit)
}
