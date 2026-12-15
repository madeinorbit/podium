/** Database-backed sign-in admission shared by independent hosted identity handlers. */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createIdentityCore, type IdentityCore } from '@podium/identity'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { clonePgTestDatabase, dropPgTestDatabases, TEST_STORE_ENGINE_ENV } from '../test-support/pg-test-database'
import { pgBunTestRun } from '../test-support/pg-test-host'

const priorEngine = process.env[TEST_STORE_ENGINE_ENV]
let stopPg: (() => Promise<void>) | undefined
const clients: ReturnType<typeof postgres>[] = []
const handlers: IdentityCore[] = []

beforeAll(async () => {
  process.env[TEST_STORE_ENGINE_ENV] = 'pg'
  stopPg = await pgBunTestRun()
  const database = await clonePgTestDatabase()
  for (let n = 0; n < 2; n++) {
    // Separate one-connection pools keep the two request transactions independent.
    const client = postgres(database.url, { max: 1, onnotice: () => {} })
    clients.push(client)
    const db = drizzle({ client })
    handlers.push(
      await createIdentityCore({
        database: {
          dialect: 'pg',
          db,
          transaction: (run) => db.transaction(async (tx) => await run(tx)),
        },
        secret: 'concurrent-limiter-test-secret-with-no-production-use',
        loginMethods: { password: true },
        mail: null,
        selfSignUp: false,
        accounts: 'shared',
        hosts: { kind: 'fixed', authUrl: 'https://auth.example.com', appOrigin: 'https://app.example.com' },
        sameMachine: null,
        rateLimit: { storage: 'database' },
        libraryRoutes: { basePath: '/identity' },
        newMemberId: () => crypto.randomUUID(),
      }),
    )
  }
}, 120_000)

afterAll(async () => {
  for (const client of clients) await client.end({ timeout: 5 })
  await dropPgTestDatabases()
  await stopPg?.()
  if (priorEngine === undefined) delete process.env[TEST_STORE_ENGINE_ENV]
  else process.env[TEST_STORE_ENGINE_ENV] = priorEngine
}, 60_000)

async function attempt(n: number, source: string): Promise<number> {
  const handler = handlers[n % handlers.length]?.libraryHandler
  if (!handler) throw new Error('identity library routes were not configured')
  const response = await handler(
    new Request('https://auth.example.com/identity/sign-in/email', {
      method: 'POST',
      headers: { origin: 'https://app.example.com', 'content-type': 'application/json' },
      // Validation refusals still spend the library's source allowance, before
      // credential verification or the separate failed-password budget runs.
      body: '{}',
    }),
    { scheme: 'https', host: 'auth.example.com', clientAddress: source, sameMachine: false },
  )
  return response.status
}

function expectBudget(statuses: number[], allowed: number) {
  console.log('sign-in limiter statuses:', statuses)
  expect(statuses.filter((status) => status === 400)).toHaveLength(allowed)
  expect(statuses.filter((status) => status === 429)).toHaveLength(statuses.length - allowed)
}

test('sequential sign-in requests share the three-request allowance across handlers', async () => {
  const statuses: number[] = []
  for (let n = 0; n < 6; n++) statuses.push(await attempt(n, '198.51.100.40'))
  expectBudget(statuses, 3)
})

test('simultaneous first sign-in requests stay within the allowance without server errors', async () => {
  expectBudget(await Promise.all(Array.from({ length: 8 }, (_, n) => attempt(n, '198.51.100.41'))), 3)
})

test('concurrent sign-in requests recheck the allowance of an existing bucket', async () => {
  expect(await attempt(0, '198.51.100.42')).toBe(400)
  expectBudget(await Promise.all(Array.from({ length: 8 }, (_, n) => attempt(n, '198.51.100.42'))), 2)
})
