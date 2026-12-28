import { expect, it, vi } from 'vitest'
import { mobileTranscriptDatabases, transcriptDatabaseFile } from './mobile-transcript-store.native'

const sqlite = vi.hoisted(() => ({
  deleteDatabaseAsync: vi.fn(),
  openDatabaseAsync: vi.fn(async () => ({ execAsync: vi.fn(), closeAsync: vi.fn() })),
}))
vi.mock('expo-sqlite', () => sqlite)

it('allows mounted and saved profile cleanup to erase an already absent transcript file', async () => {
  const name = transcriptDatabaseFile('member')
  sqlite.deleteDatabaseAsync.mockRejectedValue(
    new Error('DatabaseNotFoundException: Database ' + name + ' not found'),
  )
  const mounted = await mobileTranscriptDatabases.open('member')
  await mounted.erase()
  await mobileTranscriptDatabases.erase('member')
  expect(sqlite.deleteDatabaseAsync.mock.calls).toEqual([[name], [name]])
})

it('still blocks profile removal when the database cannot be deleted', async () => {
  sqlite.deleteDatabaseAsync.mockRejectedValue(new Error('Unable to delete an open database'))
  const mounted = await mobileTranscriptDatabases.open('member')
  await expect(mounted.erase()).rejects.toThrow('open database')
  await expect(mobileTranscriptDatabases.erase('member')).rejects.toThrow('open database')
})

it('does not mistake an unavailable native function for a missing transcript', async () => {
  sqlite.deleteDatabaseAsync.mockRejectedValue(new Error('Native method not found'))
  await expect(mobileTranscriptDatabases.erase('member')).rejects.toThrow('Native method')
})
