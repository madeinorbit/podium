/** Database-backed sign-in admission shared by independent hosted identity handlers. */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createIdentityCore, type IdentityCore } from '@podium/identity'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import {
  clonePgTestDatabase,
  dropPgTestDatabases,
  TEST_STORE_ENGINE_ENV,
} from '../test-support/pg-test-database'
import { pgBunTestRun } from '../test-support/pg-test-host'

const priorEngine = process.env[TEST_STORE_ENGINE_ENV]
let stopPg: (() => Promise<void>) | undefined
const clients: ReturnType<typeof postgres>[] = []
const handlers: IdentityCore[] = []
const bucketStatements: string[] = []

beforeAll(async () => {
  process.env[TEST_STORE_ENGINE_ENV] = 'pg'
  stopPg = await pgBunTestRun()
  const database = await clonePgTestDatabase()
  for (let n = 0; n < 2; n++) {
    // Separate one-connection pools keep the two request transactions independent.
    const client = postgres(database.url, { max: 1, onnotice: () => {} })
    clients.push(client)
    const db = drizzle({
      client,
      logger: {
        logQuery(query) {
          if (query.includes('"rate_limit"')) bucketStatements.push(query)
        },
      },
    })
    handlers.push(
      await createIdentityCore({
        database: {
          dialect: 'pg',
          db,
          transaction: (run) => db.transaction(async (tx) => await run(tx)),
          membershipChanged: async () => {},
        },
        secret: 'concurrent-limiter-test-secret-with-no-production-use',
        loginMethods: { password: true },
        mail: null,
        selfSignUp: false,
        accounts: 'shared',
        hosts: {
          kind: 'fixed',
          authUrl: 'https://auth.example.com',
          appOrigin: 'https://app.example.com',
        },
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
    { scheme: 'https', clientAddress: source, sameMachine: false },
  )
  if (response.status === 429) {
    expect(Number(response.headers.get('x-retry-after'))).toBeGreaterThan(0)
  }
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
  expectBudget(
    await Promise.all(Array.from({ length: 8 }, (_, n) => attempt(n, '198.51.100.41'))),
    3,
  )
})

test('concurrent sign-in requests recheck the allowance of an existing bucket', async () => {
  expect(await attempt(0, '198.51.100.42')).toBe(400)
  expectBudget(
    await Promise.all(Array.from({ length: 8 }, (_, n) => attempt(n, '198.51.100.42'))),
    2,
  )
})

test('simultaneous requests reset an expired bucket only once', async () => {
  const source = '198.51.100.43'
  expect(await attempt(0, source)).toBe(400)
  await clients[0]!`UPDATE rate_limit SET count = 3, last_request = ${Date.now() - 60_000}
    WHERE key = ${`${source}|/sign-in/email`}`
  expectBudget(await Promise.all(Array.from({ length: 8 }, (_, n) => attempt(n, source))), 3)
})

test('a first bucket uses two statements regardless of unrelated bucket count', async () => {
  for (const count of [5, 200]) {
    await clients[0]!`INSERT INTO rate_limit (id, key, count, last_request)
      SELECT ${`unrelated-${count}-`} || n, ${`other-${count}-`} || n, 1, ${Date.now()}
      FROM generate_series(1, ${count}) AS n`
    const before = bucketStatements.length
    expect(await attempt(0, `198.51.100.${count}`)).toBe(400)
    const statements = bucketStatements.slice(before)
    expect(statements).toHaveLength(2)
    expect(statements[0]).toStartWith('select ')
    expect(statements[1]).toStartWith('insert ')
  }
})
