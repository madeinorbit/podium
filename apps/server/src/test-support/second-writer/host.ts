/**
 * A SECOND WRITER OF A SQLITE FILE, FOR THE TESTS AND THE MEASUREMENT ONLY (POD-7704).
 *
 * What the background worker (POD-7291) will be, reduced to the part this proof needs: it opens
 * the store as a second writer (`StoreDatabase.open` with `secondWriter`), builds one
 * workspace's write path with no network (the workspace's store and a Ledger over its change
 * log, as `relay.ts` builds it: every write is captured, drained and appended with its feed
 * sequence), and connects to the server's local wake-up socket. It runs no job and has no
 * restart policy; the real host is POD-7291's.
 *
 * Two shapes share it: a second process (`process-entry.ts`) and a worker thread of the
 * server's process (`thread-entry.ts`). Each passes the commands it receives to
 * {@link SecondWriterHost.handle} and sends back what it returns.
 */

import { asUserId, type UserId, type WorkspaceId } from '@podium/model'
import { Ledger, type WriteScope } from '@podium/sync'
import { type SessionStore, StoreDatabase } from '../../store'
import { applyAfterCommit, spanOpen } from '../../store/executor/executor'
import { databaseRecords } from '../../sync/record-source'

/** A command from the test. Every one is answered by a `done` with its id. */
export type SecondWriterCommand =
  /**
   * Write `count` layout keys `<prefix><n>` for `userId`, `batch` keys per change-log commit.
   * Answers with the commits' longest wait for the lock and their total time.
   */
  | {
      type: 'write'
      id: number
      userId: string
      prefix: string
      count: number
      batch: number
    }
  /** Open a write transaction, write one key, and never finish it (the kill test). */
  | { type: 'hang'; id: number; userId: string; key: string }
  /** Count this writer's wake-ups of its workspace from now on; each is sent as `wakeUp`. */
  | { type: 'watch'; id: number }
  /** This writer's memory now. */
  | { type: 'memory'; id: number }
  /** Close the store and answer; the entry then exits. */
  | { type: 'close'; id: number }

export type SecondWriterReply =
  | {
      type: 'ready'
      /** From the entry's first line to the store and its write path being ready. */
      startupMs: number
      memory: SecondWriterMemory
    }
  | { type: 'done'; id: number; value?: unknown; error?: string }
  /** Sent once the `hang` transaction holds the file's write lock and its row is written. */
  | { type: 'hanging'; id: number }
  | { type: 'wakeUp'; workspaceId: string }

export interface SecondWriterMemory {
  readonly rss: number
  readonly heapUsed: number
}

export interface SecondWriterOptions {
  readonly databasePath: string
  readonly workspaceId: WorkspaceId
  readonly vaultKeyFile?: string
  readonly wakeUpPollMs?: number
}

export interface SecondWriterWrite {
  readonly commits: number
  readonly rows: number
  /** The longest time one commit took, lock wait included. */
  readonly longestCommitMs: number
  readonly totalMs: number
}

export function memoryNow(): SecondWriterMemory {
  const usage = process.memoryUsage()
  return { rss: usage.rss, heapUsed: usage.heapUsed }
}

export class SecondWriterHost {
  private constructor(
    readonly database: StoreDatabase,
    private readonly ledger: Ledger,
    private readonly scope: WriteScope,
    private readonly workspaceId: WorkspaceId,
    private readonly send: (reply: SecondWriterReply) => void,
  ) {}

  static async open(
    options: SecondWriterOptions,
    send: (reply: SecondWriterReply) => void,
  ): Promise<SecondWriterHost> {
    const database = await StoreDatabase.open(databasePathOf(options), null, {
      bootWorkspace: options.workspaceId,
      secondWriter: true,
      ...(options.vaultKeyFile === undefined ? {} : { vaultKeyFile: options.vaultKeyFile }),
      wakeUp: options.wakeUpPollMs === undefined ? {} : { pollIntervalMs: options.wakeUpPollMs },
    })
    const store = await database.workspace(options.workspaceId)
    const { ledger, scope } = ledgerOver(store, 'second-writer.test')
    return new SecondWriterHost(database, ledger, scope, options.workspaceId, send)
  }

  async handle(command: SecondWriterCommand): Promise<unknown> {
    switch (command.type) {
      case 'write':
        return await this.write(command)
      case 'hang':
        return await this.hang(command)
      case 'watch':
        this.database.wakeUps.subscribe(this.workspaceId, () =>
          this.send({ type: 'wakeUp', workspaceId: this.workspaceId }),
        )
        return undefined
      case 'memory':
        return memoryNow()
      case 'close':
        await this.database.close()
        return undefined
    }
  }

  private async write(
    command: Extract<SecondWriterCommand, { type: 'write' }>,
  ): Promise<SecondWriterWrite> {
    const store = await this.database.workspace(this.workspaceId)
    return await writeLayoutKeys(store, this.ledger, this.scope, command)
  }

  /** Never resolves: the test kills the writer while its transaction is open. */
  private async hang(command: Extract<SecondWriterCommand, { type: 'hang' }>): Promise<never> {
    const store = await this.database.workspace(this.workspaceId)
    return await this.ledger
      .commit(this.scope, {
        write: async (scope) => {
          await store.layout.set(scope, asUserId(command.userId), command.key, 'hung', isoNow())
          this.send({ type: 'hanging', id: command.id })
          await new Promise<never>(() => undefined)
        },
      })
      .then(() => {
        throw new Error('the hung transaction finished')
      })
  }
}

/**
 * A Ledger over `store`'s change log, as `relay.ts` builds the production one (minus feed
 * visibility, which this proof does not read): a commit's write is captured, drained and
 * appended with its feed sequence in the same transaction. With a write scope of `origin`.
 */
export function ledgerOver(
  store: SessionStore,
  origin: string,
): { readonly ledger: Ledger; readonly scope: WriteScope } {
  const ledger = new Ledger({
    repo: store.sync,
    now: () => Date.now(),
    transact: async (fn) => await store.transact(fn),
    postCommit: (step, label) => store.effect(step, label),
    applyCommit: { spanOpen, onCommit: applyAfterCommit },
    records: databaseRecords({
      store,
      effectExecutors: { get: () => undefined },
      now: () => Date.now(),
    }),
  })
  return { ledger, scope: ledger.takeScopeMint().system(origin) }
}

/** Write `count` layout keys `<prefix><n>` through `ledger`, `batch` keys per commit. */
export async function writeLayoutKeys(
  store: SessionStore,
  ledger: Ledger,
  scope: WriteScope,
  options: { userId: string; prefix: string; count: number; batch: number; from?: number },
): Promise<SecondWriterWrite> {
  const userId: UserId = asUserId(options.userId)
  const first = options.from ?? 0
  const end = first + options.count
  const started = performance.now()
  let longest = 0
  let commits = 0
  for (let from = first; from < end; from += options.batch) {
    const to = Math.min(end, from + options.batch)
    const commitStarted = performance.now()
    await ledger.commit(scope, {
      write: async (writeScope) => {
        for (let n = from; n < to; n++) {
          await store.layout.set(writeScope, userId, `${options.prefix}${n}`, n, isoNow())
        }
      },
    })
    longest = Math.max(longest, performance.now() - commitStarted)
    commits++
  }
  return {
    commits,
    rows: options.count,
    longestCommitMs: longest,
    totalMs: performance.now() - started,
  }
}

function isoNow(): string {
  return new Date().toISOString()
}

function databasePathOf(options: SecondWriterOptions): string {
  if (options.databasePath === ':memory:') {
    throw new Error('a second writer needs a database file')
  }
  return options.databasePath
}

/** The layout key prefix a test's writer uses: a replicated layout key (`isLayoutKey`). */
export function secondWriterKeyPrefix(writer: string): string {
  return `sidebar.section.second-writer:${writer}:`
}
