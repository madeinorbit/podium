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
 * It runs as a second process (`process-entry.ts`), which passes the commands it receives to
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
   * Write `count` layout keys `<prefix><n>` for `userId`, at most `batch` keys per change-log
   * commit, and with `budgetMs` as many as fit that long a transaction (`writeLayoutKeys`).
   * Answers with the commits' longest time, lock wait included, and their total time.
   */
  | {
      type: 'write'
      id: number
      userId: string
      prefix: string
      count: number
      batch: number
      budgetMs?: number
      keysPerUser?: number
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
  /** With a budget: the median and longest time a commit held the lock. */
  readonly holdP50Ms?: number
  readonly holdMaxMs?: number
  /** With a budget: the median keys per commit. */
  readonly sizeP50?: number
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
    // Progress on stderr: the test prints the writer's output if an answer is late.
    return await writeLayoutKeys(store, this.ledger, this.scope, {
      ...command,
      onProgress: (line) => console.error(`[second-writer progress] ${line}`),
    })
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
    transact: async (fn) => {
      // From the body's start (the lock is held) to the transaction's end: how long this
      // commit held the file's write lock, for `writeLayoutKeys`' budget.
      let held = performance.now()
      try {
        return await store.transact(async () => {
          held = performance.now()
          return await fn()
        })
      } finally {
        lastHoldMs.set(ledger, performance.now() - held)
      }
    },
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

/** The lock time of each ledger's last transaction (`ledgerOver`). */
const lastHoldMs = new WeakMap<Ledger, number>()

/**
 * Write `count` layout keys `<prefix><n>` through `ledger`: at most `batch` keys per commit.
 * With `budgetMs`, each commit takes as many keys as fit a transaction that long, sized from
 * the previous commit's lock time per key, from the transaction's start to its end (most of
 * a key's cost is the commit's capture drain and log append, not its write). The budget is what bounds how long a background writer holds the file's lock,
 * whatever a row costs: the server's write waits for about one such transaction (POD-7704).
 */
export async function writeLayoutKeys(
  store: SessionStore,
  ledger: Ledger,
  scope: WriteScope,
  options: {
    userId: string
    prefix: string
    count: number
    batch: number
    from?: number
    budgetMs?: number
    /**
     * Spread the keys over users, this many each (`<userId>.<n / keysPerUser>`). A layout
     * row's sync record reads its user's whole layout (`row-records.ts`), so one user with
     * 100,000 keys makes every commit read them all; a real user has a few dozen.
     */
    keysPerUser?: number
    /** Called every 10,000 keys with a line of progress. */
    onProgress?: (line: string) => void
  },
): Promise<SecondWriterWrite> {
  const userOf = (n: number): UserId =>
    asUserId(
      options.keysPerUser === undefined
        ? options.userId
        : `${options.userId}.${Math.floor(n / options.keysPerUser)}`,
    )
  const first = options.from ?? 0
  const end = first + options.count
  const budget = options.budgetMs ?? Number.POSITIVE_INFINITY
  const started = performance.now()
  let longest = 0
  let commits = 0
  const holds: number[] = []
  const sizes: number[] = []
  let reported = first
  // With a budget, the first commit is small: its time per key sizes the next.
  let size = Number.isFinite(budget) ? Math.min(options.batch, 10) : options.batch
  for (let from = first; from < end; ) {
    const to = Math.min(end, from + size)
    const commitStarted = performance.now()
    await ledger.commit(scope, {
      write: async (writeScope) => {
        for (let n = from; n < to; n++) {
          await store.layout.set(writeScope, userOf(n), `${options.prefix}${n}`, n, isoNow())
        }
      },
    })
    const committed = performance.now()
    longest = Math.max(longest, committed - commitStarted)
    commits++
    if (Number.isFinite(budget)) {
      const held = lastHoldMs.get(ledger) ?? committed - commitStarted
      const perKey = Math.max(0.001, held / (to - from))
      holds.push(held)
      sizes.push(to - from)
      size = Math.max(1, Math.min(options.batch, Math.floor(budget / perKey)))
    }
    from = to
    if (options.onProgress !== undefined && from - reported >= 10_000) {
      reported = from
      options.onProgress(
        `${from - first} of ${options.count} keys, ${commits} commits, ` +
          `${((performance.now() - started) / 1000).toFixed(0)} s, ` +
          `last commit ${sizes.at(-1) ?? to - from} keys, ` +
          `last lock ${(holds.at(-1) ?? 0).toFixed(1)} ms`,
      )
    }
  }
  holds.sort((a, b) => a - b)
  sizes.sort((a, b) => a - b)
  return {
    commits,
    rows: options.count,
    ...(holds.length === 0
      ? {}
      : {
          holdP50Ms: holds[Math.floor(holds.length / 2)] as number,
          holdMaxMs: holds[holds.length - 1] as number,
          sizeP50: sizes[Math.floor(sizes.length / 2)] as number,
        }),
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
