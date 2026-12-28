import type { TranscriptDatabases } from '@podium/client-core/replica-assembly'
import { openSqliteTranscriptBackend } from '@podium/client-core/transcript-store'
import { fromAsyncExpoSqlite } from '@podium/sync/adapters/mobile-sqlite'
import * as SQLite from 'expo-sqlite'

/** One SQLite file per user for chat history (POD-5801) — never the entity store's file. */
export function transcriptDatabaseFile(principal: string): string {
  return `podium-transcripts-${encodeURIComponent(principal)}.db`
}

// The mounted store and the profile cleanup journal can both erase this file.
// Expo also reports a missing database when no chat was ever cached.
async function eraseTranscriptDatabase(name: string) {
  try {
    await SQLite.deleteDatabaseAsync(name)
  } catch (error) {
    const message = String(error)
    if (message.includes('DatabaseNotFoundException')) return
    if (message.includes(name) && /not found|does not exist|no such file/i.test(message)) return
    throw error
  }
}

export const mobileTranscriptDatabases: TranscriptDatabases = {
  open: async (principal) => {
    const name = transcriptDatabaseFile(principal)
    return openSqliteTranscriptBackend({
      open: async () =>
        fromAsyncExpoSqlite(await SQLite.openDatabaseAsync(name, { useNewConnection: true })),
      deleteDatabase: () => eraseTranscriptDatabase(name),
    })
  },
  erase: (principal) => eraseTranscriptDatabase(transcriptDatabaseFile(principal)),
}
