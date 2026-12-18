/**
 * THE WORKSPACE'S SIZE BEFORE A MOVE (POD-9043): what a preflight measures the room on the
 * source and on the target against, for a move to a machine and to Podium Cloud alike. Its rows
 * are bounded by the SQLite database file (with its write-ahead log); its files are summed from
 * the file store's listing. An upper bound, never a copy: nothing is read but sizes.
 */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { BlobStore } from '@podium/blob-store'

const DATABASE_FILES = ['podium.db', 'podium.db-wal'] as const

export async function estimateWorkspaceBytes(input: {
  readonly stateRoot: string
  readonly files: BlobStore
}): Promise<number> {
  let bytes = 0
  for (const name of DATABASE_FILES) {
    try {
      bytes += (await stat(join(input.stateRoot, name))).size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  for await (const entry of input.files.list()) bytes += entry.size
  return bytes
}
