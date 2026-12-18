import { randomUUID } from 'node:crypto'
import type { ParentControlLink } from '@podium/runtime/parent-control'

/**
 * THE DATABASE OWNER'S PART OF A SERVER MOVE (POD-9044). A self-hosted server runs its machine
 * role, and with it the operations engine and the server move, in a child process (POD-8168).
 * That child opens the SQLite file as a second writer; the file's schema level, its checkpoint
 * and the write fence on the owner's connection belong to the parent that booted it. The child
 * asks for them on its lifecycle line, as it does for an update's backup.
 */
export interface TransferStoreOwner {
  schemaVersionForTransfer(): Promise<string>
  checkpointForTransfer(): Promise<void>
  beginTransferFence(): Promise<void>
  endTransferFence(): Promise<void>
}

/** The transfer's store calls of one process: its own store's, or its owner's and its own. */
export type TransferStore = TransferStoreOwner

/**
 * The owner as its machine child reaches it: the store's part, and the restart after a move
 * that was recovered as aborted. A source that started recovery-only serves again only after
 * the whole server restarts, the parent included, not the child alone.
 */
export interface TransferOwnerLine extends TransferStoreOwner {
  restartServer(): Promise<void>
}

export function isTransferStoreRequest(request: Record<string, unknown>): boolean {
  return request.kind === 'transfer-store'
}

/** Only this server's own machine child can ask; the request carries no paths or values. */
export async function answerTransferStoreRequest(
  owner: TransferStoreOwner & { restartServer?(): Promise<void> },
  request: Record<string, unknown>,
): Promise<unknown> {
  switch (request.action) {
    case 'schema':
      return await owner.schemaVersionForTransfer()
    case 'checkpoint':
      return await owner.checkpointForTransfer()
    case 'fence':
      return await owner.beginTransferFence()
    case 'release':
      return await owner.endTransferFence()
    case 'restart':
      if (!owner.restartServer) throw new Error('this server cannot restart itself')
      return await owner.restartServer()
    default:
      throw new Error('Unknown transfer store action')
  }
}

/**
 * The parent's side: the owner, answering its machine child. A fence the child asked for is
 * the child's to release; when the child goes away first (a crash, a restart), the parent
 * releases it, or the server would stay read-only with no move left to finish it.
 */
export function ownerForChild(
  owner: TransferStoreOwner,
  restart: () => void,
): TransferOwnerLine & {
  /** The child exited, restarts or stopped: a fence still held for it goes. */
  childGone(): Promise<boolean>
} {
  let heldForChild = false
  return {
    restartServer: async () => restart(),
    schemaVersionForTransfer: () => owner.schemaVersionForTransfer(),
    checkpointForTransfer: () => owner.checkpointForTransfer(),
    beginTransferFence: async () => {
      await owner.beginTransferFence()
      heldForChild = true
    },
    endTransferFence: async () => {
      heldForChild = false
      await owner.endTransferFence()
    },
    childGone: async () => {
      if (!heldForChild) return false
      heldForChild = false
      await owner.endTransferFence()
      return true
    },
  }
}

/** Bound to the child's own line to its parent. */
export function machineChildTransferOwner(
  line: Pick<ParentControlLink, 'request'>,
): TransferOwnerLine {
  const ask = async <T>(action: string): Promise<T> => {
    const requestId = randomUUID()
    const answer = await line.request(requestId, { requestId, kind: 'transfer-store', action })
    if (answer.ok !== true)
      throw new Error(
        typeof answer.error === 'string'
          ? answer.error
          : 'The database owner refused the server move',
      )
    return answer.value as T
  }
  return {
    schemaVersionForTransfer: () => ask('schema'),
    checkpointForTransfer: () => ask('checkpoint'),
    beginTransferFence: () => ask('fence'),
    endTransferFence: () => ask('release'),
    restartServer: () => ask('restart'),
  }
}

/**
 * The transfer's store calls. With no owner (one process) they are the store's own. With an
 * owner, the schema level and the checkpoint are the owner's, and the fence holds on both
 * connections: the owner's first, then this process's own, so no writer of the file is left
 * open. The release always asks the owner too: after a restart of this process its own
 * fence is gone, the owner's may not be.
 */
export function transferStoreOf(
  store: TransferStoreOwner,
  owner: TransferStoreOwner | undefined,
): TransferStore {
  if (owner === undefined) return store
  return {
    schemaVersionForTransfer: () => owner.schemaVersionForTransfer(),
    checkpointForTransfer: () => owner.checkpointForTransfer(),
    beginTransferFence: async () => {
      await owner.beginTransferFence()
      try {
        await store.beginTransferFence()
      } catch (error) {
        await owner.endTransferFence()
        throw error
      }
    },
    endTransferFence: async () => {
      try {
        await store.endTransferFence()
      } finally {
        await owner.endTransferFence()
      }
    },
  }
}
