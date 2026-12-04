/**
 * The frozen writer of `pg-driver.test.ts` [POD-7899], a process of its own.
 *
 * Opens the Postgres driver on PG_FROZEN_WRITER_URL with one connection and a write
 * budget of PG_FROZEN_WRITER_BUDGET_MS, and starts a write transaction in workspace
 * `ws_a` that inserts `frozen-1` and prints `{"holding":<backend pid>}`. The test then
 * stops this process (SIGSTOP), lets Postgres cut the transaction, resumes it and writes
 * a line to stdin. On that line the body lets the closed socket be noticed, opens a
 * second lease (postgres.js reconnects the same pooled connection for it, the one the
 * transaction's handle still points at), then inserts `frozen-2` and returns. Prints
 * `{"outcome":…}`: how the transaction ended, and whether the second lease could read.
 */
import { asWorkspaceId } from '@podium/model'
import type { QueryClient } from '../store/executor/driver'
import { createStoreExecutor, workspaceContext } from '../store/executor/executor'
import { createPgStoreDriver } from '../store/executor/pg-driver'

const url = process.env.PG_FROZEN_WRITER_URL
const budgetMs = Number(process.env.PG_FROZEN_WRITER_BUDGET_MS)
if (!url || !Number.isInteger(budgetMs)) {
  throw new Error('PG_FROZEN_WRITER_URL and PG_FROZEN_WRITER_BUDGET_MS are required')
}

const say = (line: object): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`)
}
const resumed = new Promise<void>((resolve) => process.stdin.once('data', () => resolve()))

const driver = createPgStoreDriver({
  url,
  poolSize: 1,
  writeSlots: 1,
  readConcurrency: 0,
  writeBudgetMs: budgetMs,
})
const executor = createStoreExecutor<QueryClient>({ driver, startOpen: true })
let queued: ReturnType<typeof driver.open> | undefined

let outcome: { transaction: string; error?: string; code?: unknown }
try {
  await executor.transact(
    async (tx) => {
      await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'frozen-1', 'f')
      const [backend] = (await tx.drizzle.all('SELECT pg_backend_pid() AS pid')) as {
        pid: number
      }[]
      say({ holding: backend?.pid })
      await resumed
      // The socket's close and the stdin line arrive together; let the close be handled.
      await new Promise((resolve) => setTimeout(resolve, 300))
      queued = driver.open('read')
      await queued
      await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'frozen-2', 'f')
    },
    workspaceContext(asWorkspaceId('ws_a')),
  )
  outcome = { transaction: 'committed' }
} catch (error) {
  // The query layer may wrap the driver's error: report the innermost one it carries.
  type Failure = { name?: string; cause?: unknown; code?: unknown }
  let failure = error as Failure
  while (failure.name !== 'PgConnectionLostError' && failure.cause instanceof Error) {
    failure = failure.cause as Failure
  }
  outcome = {
    transaction: 'failed',
    error: failure.name,
    code: (failure.cause as Failure | undefined)?.code,
  }
}

let queuedRead: unknown
try {
  const session = await (queued as ReturnType<typeof driver.open>)
  const result = await session.execute({
    sql: 'SELECT 1 AS one',
    params: [],
    method: 'all',
    intent: 'read',
  })
  queuedRead = result.rows
  await session.close()
} catch (error) {
  queuedRead = String(error)
}
say({ outcome, queuedRead })
await executor.close()
process.exit(0)
