/**
 * THE WORKSPACE'S SIZE BEFORE A MOVE (POD-9043): what a preflight measures the room on the
 * source and on the target against, for a move to a machine and to Podium Cloud alike.
 * Estimate rows from SQLite and its write-ahead log. Count file content only on the target.
 */
import { stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { BlobStore } from '@podium/blob-store'
import { SERVER_TRANSFER_CAPACITY_MARGIN } from '@podium/protocol'
import { PART_BYTES } from '../workspace-package/format'
import { TRANSFER_FAILURE_CODES, transferFailure } from './errors'

const DATABASE_FILES = ['podium.db', 'podium.db-wal'] as const
/** Room for the journal, table metadata and filesystem overhead. */
const SPACE_FLOOR_BYTES = 64 * 1024 * 1024

export async function estimateWorkspaceBytes(input: {
  readonly stateRoot: string
  readonly files: BlobStore
}): Promise<{ sourceBytes: number; packageBytes: number }> {
  let rows = 0
  for (const name of DATABASE_FILES) {
    try {
      rows += (await stat(join(input.stateRoot, name))).size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  let files = 0
  let manifest = 0
  for await (const entry of input.files.list()) {
    files += entry.size
    // One entry (two digests, offsets, class and key) even for an empty file.
    const parts = Math.max(1, Math.ceil(entry.size / PART_BYTES))
    manifest += parts * (320 + Buffer.byteLength(entry.key))
  }
  return { sourceBytes: rows + manifest, packageBytes: rows + files }
}

export async function checkSourceSpace(
  input: { stateRoot: string; sourceAvailableBytes?: () => number | Promise<number> },
  sourceBytes: number,
): Promise<void> {
  const needed = Math.ceil(sourceBytes * (1 + SERVER_TRANSFER_CAPACITY_MARGIN)) + SPACE_FLOOR_BYTES
  const available = input.sourceAvailableBytes
    ? await input.sourceAvailableBytes()
    : await statfs(input.stateRoot).then((fs) => fs.bavail * fs.bsize)
  if (available < needed) {
    throw transferFailure(
      TRANSFER_FAILURE_CODES.DISK_FULL,
      `this server has ${available} bytes free for the workspace package rows and manifest; it needs ${needed}`,
    )
  }
}

/** A machine needs room for both the package and the server it becomes. */
export function targetRequiredBytes(bytes: number): number {
  return Math.ceil(2 * bytes * (1 + SERVER_TRANSFER_CAPACITY_MARGIN)) + SPACE_FLOOR_BYTES
}
