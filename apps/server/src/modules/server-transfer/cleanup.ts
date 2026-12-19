/** Local staging cleanup after a server-move abort. No transfer or daemon calls. */
import { lstat, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { describeError } from '@podium/logger'
import type { Operation } from '@podium/protocol'
import { stateDir } from '@podium/runtime/local-machine'
import type { DurableCleanupResult } from '../operations/cleanup'
import { TransferJournal } from './journal'
import type { TransferRecord } from './types'

export async function cleanupCanceledServerMove(
  operation: Operation,
  root = stateDir(),
): Promise<DurableCleanupResult> {
  const attention = (what: string): DurableCleanupResult => ({
    status: 'needs-attention',
    pending: [{ what }],
  })
  let entry: ReturnType<TransferJournal['read']>
  try {
    entry = new TransferJournal(join(root, '.server-transfer')).read()
  } catch (error) {
    return attention(`Server move journal could not be read: ${describeError(error)}`)
  }
  if (
    !entry ||
    entry.record.operationId !== operation.id ||
    entry.record.transferId !== operation.details?.transferId ||
    entry.state !== 'aborted'
  )
    return attention(
      'Server move release is unproven; inspect its transfer journal and target staging.',
    )

  try {
    await removeMovePackage(entry.record, root)
  } catch (error) {
    return attention(describeError(error))
  }
  return entry.cleanup?.result === 'cleaned'
    ? { status: 'complete' }
    : attention(
        entry.cleanup?.detail ??
          'Server move target staging or its source fence is still held; inspect the move.',
      )
}

export async function removeMovePackage(record: TransferRecord, root: string): Promise<void> {
  // Only remove the package named by this operation's journal, inside its own snapshot root.
  // Refuse links in the path too: a recorded local staging path grants no access elsewhere.
  const id = record.operationId
  const packageDir = resolve(record.packageDir)
  if (!id || basename(id) !== id || id === '.' || id === '..') {
    throw new Error('The server move staging path needs inspection.')
  }
  const snapshotRoot = join(root, '.server-transfer', 'snapshots')
  const directories = [root, join(root, '.server-transfer'), snapshotRoot]
  const snapshots = join(snapshotRoot, id)
  // `initial`: the record before the fence; `package`: the workspace package exported under it.
  if (!['initial', 'package'].some((name) => packageDir === resolve(snapshots, name))) {
    throw new Error('The server move journal names an unexpected staging path.')
  }
  for (const directory of [...directories, snapshots]) {
    try {
      if ((await lstat(directory)).isSymbolicLink())
        throw new Error('The server move staging path contains a symbolic link.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  await rm(packageDir, { recursive: true, force: true })
}
