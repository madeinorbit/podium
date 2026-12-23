/**
 * A SERVER MOVE UNDER ITS REAL OPERATION: the real engine, store and `server-move` kind over the
 * service a test built, so a test sees what the move and its operation do to each other.
 */

import type { MachineId, UserId, UserRole } from '@podium/model'
import type { Operation } from '@podium/protocol'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { runDrizzleMigrations } from '../migrations'
import { DRIZZLE_MIGRATIONS } from '../migrations/drizzle-manifest.generated'
import type { MachinesService } from '../modules/machines/service'
import { type OperationClock, OperationEngine } from '../modules/operations/engine'
import { OperationKindRegistry } from '../modules/operations/kinds'
import { OperationStore } from '../modules/operations/store'
import {
  SERVER_MOVE_OPERATION_KIND,
  type ServerMoveContext,
  serverMoveOperationKind,
} from '../modules/server-transfer/operation'
import { type InterruptedMove, interruptedMove } from '../modules/server-transfer/resume'
import type { ServerTransferService } from '../modules/server-transfer/service'
import type { ServerTransferInput } from '../modules/server-transfer/types'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { selfHostedQueriesOver } from './self-hosted-queries'

/** A clock a test moves by hand: nothing falls due until `advance`. */
export function manualClock(): OperationClock & { advance(ms: number): void } {
  let now = 1_000
  let minted = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      timers.set(++minted, { at: now + ms, fn })
      return minted
    },
    clearTimeout: (handle) => void timers.delete(handle as number),
    advance: (ms) => {
      now += ms
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue
        timers.delete(id)
        timer.fn()
      }
    },
  }
}

/** A process that dies has its files closed by the system: the move's lock file stays, unheld. */
export async function closeDeadLock(service: ServerTransferService): Promise<void> {
  const { lock } = service as unknown as { lock: { handle?: { close(): Promise<void> } } }
  await lock.handle?.close()
  lock.handle = undefined
}

/** `promise`, or a failure that names what never came: a hung move must not hang the test. */
export async function within<T>(promise: Promise<T>, what: string, ms = 20_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`still waiting for ${what}`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export interface MoveOperation {
  readonly engine: OperationEngine
  readonly store: OperationStore
  start(
    id: string,
    over?: Partial<Pick<ServerMoveContext, 'authorization' | 'crash'>>,
  ): Promise<void>
  operation(id: string): Promise<Operation | undefined>
  /** The operation once it has ended. */
  ended(id: string): Promise<Operation>
  /**
   * What a start of the server does about the move the store and the journal hold: the operation
   * is adopted here, and `start()` of the answer goes on once the server listens.
   */
  adopt(at: {
    hostMachineId: MachineId
    /** The machines connected by now; a test adds the ones that come back. */
    linked: ReadonlySet<MachineId>
    roleOf?: (userId: UserId) => Promise<UserRole | undefined>
  }): Promise<InterruptedMove>
  close(): void
}

/** The administrator who asked for every move here. */
export const MOVER = 'user:mover'

const databases = new WeakMap<MoveOperation, SqlDatabase>()

export function moveOperation(
  service: ServerTransferService,
  input: ServerTransferInput,
  options: {
    clock?: OperationClock
    /** Held before each persisted change is announced: a test can stop the engine there. */
    onChanged?: (operation: Operation) => void | Promise<void>
    /** Wraps the store, for a write that fails or waits. */
    store?: (store: OperationStore) => OperationStore
    /** The server before a restart: its engine stops, and this one goes on with its database. */
    after?: MoveOperation
  } = {},
): MoveOperation {
  const db = (options.after && databases.get(options.after)) ?? openDatabase(':memory:')
  if (options.after) options.after.engine.stop()
  else runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
  const bare = new OperationStore(selfHostedQueriesOver(db))
  const store = options.store?.(bare) ?? bare
  const registry = new OperationKindRegistry()
  registry.register(serverMoveOperationKind(service))
  const engine = new OperationEngine({
    store,
    registry,
    clock: options.clock ?? {
      now: Date.now,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    onChanged: async (row) => {
      if (row.operation) await options.onChanged?.(row.operation)
    },
  })
  const operation = async (id: string) => (await store.get(id))?.operation ?? undefined
  const move: MoveOperation = {
    engine,
    store,
    operation,
    adopt: async ({ hostMachineId, linked, roleOf }) => {
      const interrupted = interruptedMove({
        service,
        engine,
        // What the reauthorization reads: the mover manages every machine.
        machines: {
          ownershipRows: () => [...linked, hostMachineId].map((id) => ({ id })),
          grantsForMachine: () => [{ grantee: MOVER, verb: 'manage', custody: true }],
        } as unknown as MachinesService,
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        roleOf: roleOf ?? (async () => 'admin'),
        hostMachineId,
        linkedHere: (id) => linked.has(id),
        online: async (id) => linked.has(id),
      })
      await engine.adoptOnBoot(
        () => interrupted.reality({}),
        (row) => interrupted.context(row),
      )
      return interrupted
    },
    start: async (id, over = {}) => {
      const address = 'publicUrl' in input ? input.publicUrl : input.target.origin
      const context: ServerMoveContext = {
        service,
        engine,
        input,
        authorization: { reauthorize: async () => {} },
        authorizedBy: MOVER,
        transferId: service.mintTransferId(),
        sourceMachineId: service.sourceMachineId(),
        publicUrl: address,
        bindHost: 'bindHost' in input ? input.bindHost : '127.0.0.1',
        port: 443,
        ...over,
      }
      const started = await engine.start(SERVER_MOVE_OPERATION_KIND, context, { id })
      if (!started.started) throw new Error(`the move did not start: ${JSON.stringify(started)}`)
    },
    ended: async (id) => {
      for (;;) {
        const current = await operation(id)
        if (current && ['done', 'failed', 'canceled'].includes(current.state ?? '')) return current
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    },
    close: () => {
      engine.stop()
      db.close()
    },
  }
  databases.set(move, db)
  return move
}
