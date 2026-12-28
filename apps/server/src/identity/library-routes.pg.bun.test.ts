/**
 * The sign-in library's OAuth routes on the shared identity package, on Postgres (POD-9284).
 * An authorization by an assistant nobody has seen before fetches that assistant's metadata
 * document from its host and stores the client. The configuration and the real tables belong
 * to the cloud; the three tables an authorization touches are made here from the library's
 * own schema.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createIdentityCore, type IdentityCore } from '@podium/identity'
import { type BetterAuthPlugin, cimd, jwt, mcp } from '@podium/identity/library'
import {
  boolean,
  getTableConfig,
  integer,
  jsonb,
  type PgTable,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import {
  clonePgTestDatabase,
  dropPgTestDatabases,
  TEST_STORE_ENGINE_ENV,
} from '../test-support/pg-test-database'
import { pgBunTestRun } from '../test-support/pg-test-host'

const AUTH = 'https://auth.example.com'
const APP = 'https://app.example.com'
const REDIRECT = 'https://assistant.example.com/callback'
const AUTHORIZE = '/oauth2/authorize'

const priorEngine = process.env[TEST_STORE_ENGINE_ENV]
let stopPg: (() => Promise<void>) | undefined
let databaseUrl: string
const clients: ReturnType<typeof postgres>[] = []

/** What the assistant's host does with a request for its document. */
let answer: (clientId: string) => Promise<void> = async () => {}

const extensions = () =>
  [
    jwt(),
    mcp({
      resource: `${AUTH}/assistant/mcp`,
      scopes: ['example.read'],
      loginPage: `${APP}/sign-in`,
      consentPage: `${APP}/consent`,
    }),
    cimd({
      metadataProfile: 'mcp-2026-07-28',
      fetchClientMetadataResource: async (input) => {
        const clientId = new Request(input).url
        await answer(clientId)
        return Response.json({
          client_id: clientId,
          client_name: 'Example assistant',
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: 'none',
        })
      },
    }),
  ] as unknown as BetterAuthPlugin[]

/** The tables of these library models, column for field. */
function tablesOf(models: string[]): Record<string, PgTable> {
  const schema = Object.assign({}, ...extensions().map((extension) => extension.schema ?? {}))
  const make = {
    string: () => text(),
    'string[]': () => text().array(),
    number: () => integer(),
    boolean: () => boolean(),
    date: () => timestamp(),
    json: () => jsonb(),
  }
  return Object.fromEntries(
    models.map((model) => {
      const fields = Object.entries(
        schema[model].fields as Record<string, { type: keyof typeof make; unique?: boolean }>,
      )
      const columns = fields.map(([name, { type, unique }]) => {
        const column = make[type]()
        return [name, unique ? column.unique() : column]
      })
      return [model, pgTable(model, { id: text().primaryKey(), ...Object.fromEntries(columns) })]
    }),
  )
}
const tables = tablesOf(['oauthClient', 'oauthResource', 'oauthClientResource'])

/** One process: a pool and a core of its own. `inserts` counts the client rows it tried to add. */
async function openProcess(max: number, ownTransactions: string[]) {
  const client = postgres(databaseUrl, { max, onnotice: () => {} })
  clients.push(client)
  const seen = { inserts: 0 }
  const db = drizzle({
    client,
    logger: {
      logQuery(query) {
        if (query.startsWith('insert into "oauthClient" ')) seen.inserts += 1
      },
    },
  })
  const core = await createIdentityCore({
    database: {
      dialect: 'pg',
      db,
      transaction: (run) => db.transaction(async (tx) => await run(tx)),
      membershipChanged: async () => {},
    },
    secret: 'library-routes-test-secret-with-no-production-use',
    loginMethods: { password: true },
    mail: null,
    selfSignUp: false,
    accounts: 'shared',
    hosts: { kind: 'fixed', authUrl: AUTH, appOrigin: APP },
    sameMachine: null,
    rateLimit: { storage: 'database' },
    libraryRoutes: { basePath: '/identity', extensions: extensions(), tables, ownTransactions },
    newMemberId: () => crypto.randomUUID(),
  })
  return { client, core, seen }
}

let addresses = 0
/** Where a signed-out browser is sent: the sign-in page once the client is known. */
async function authorize(core: IdentityCore, clientId: string): Promise<string> {
  if (!core.libraryHandler) throw new Error('identity library routes were not configured')
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: 'example.read',
    state: 'state',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256',
    resource: `${AUTH}/assistant/mcp`,
  })
  const response = await core.libraryHandler(
    new Request(`${AUTH}/identity${AUTHORIZE}?${query}`, { headers: { accept: 'text/html' } }),
    { scheme: 'https', clientAddress: `198.51.100.${++addresses}`, sameMachine: false },
  )
  const location = response.headers.get('location')
  if (!location) return `${response.status} ${await response.text()}`
  const { origin, pathname } = new URL(location)
  return origin + pathname
}

beforeAll(async () => {
  process.env[TEST_STORE_ENGINE_ENV] = 'pg'
  stopPg = await pgBunTestRun()
  databaseUrl = (await clonePgTestDatabase()).url
  const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} })
  clients.push(admin)
  for (const table of Object.values(tables)) {
    const { name, columns } = getTableConfig(table)
    const definitions = columns.map((column) => {
      const array = column.dimensions ? '[]'.repeat(column.dimensions) : ''
      const type = column.getSQLType()
      return [
        `"${column.name}" ${type.endsWith('[]') ? type : type + array}`,
        column.primary ? 'primary key' : '',
        column.isUnique ? 'unique' : '',
      ].join(' ')
    })
    await admin.unsafe(`create table "${name}" (${definitions.join(', ')})`)
  }
  await admin`create unique index on "oauthClientResource" ("clientId", "resourceId")`
}, 120_000)

afterAll(async () => {
  for (const client of clients) await client.end({ timeout: 5 })
  await dropPgTestDatabases()
  await stopPg?.()
  if (priorEngine === undefined) delete process.env[TEST_STORE_ENGINE_ENV]
  else process.env[TEST_STORE_ENGINE_ENV] = priorEngine
}, 60_000)

/** Two authorizations wait for slow hosts on a pool of 2: is another query answered meanwhile? */
async function queryBehindTwoFetches(ownTransactions: string[]): Promise<'answered' | 'waited'> {
  const { client, core } = await openProcess(2, ownTransactions)
  const release = Promise.withResolvers<void>()
  const bothFetching = Promise.withResolvers<void>()
  let fetching = 0
  answer = async () => {
    if (++fetching === 2) bothFetching.resolve()
    await release.promise
  }
  const label = ownTransactions.length ? 'own' : 'wrapped'
  const authorizations = [1, 2].map((n) =>
    authorize(core, `https://slow-${label}-${n}.example.com/client.json`),
  )
  try {
    await bothFetching.promise
    return await Promise.race([
      client`select 1`.then(() => 'answered' as const),
      Bun.sleep(1000).then(() => 'waited' as const),
    ])
  } finally {
    release.resolve()
    expect(await Promise.all(authorizations)).toEqual([`${APP}/sign-in`, `${APP}/sign-in`])
  }
}

test('a named route holds no pooled connection while it waits for another host', async () => {
  // The unnamed route shows that this setup does run the pool dry.
  expect(await queryBehindTwoFetches([])).toBe('waited')
  expect(await queryBehindTwoFetches([AUTHORIZE])).toBe('answered')
}, 30_000)

test('two processes that meet a new client at the same moment both go on', async () => {
  const processes = await Promise.all([openProcess(5, [AUTHORIZE]), openProcess(5, [AUTHORIZE])])
  const rounds = 8
  for (let round = 0; round < rounds; round++) {
    // Neither gets the document before both have found the client missing.
    const bothFetching = Promise.withResolvers<void>()
    let fetching = 0
    answer = async () => {
      if (++fetching === 2) bothFetching.resolve()
      await bothFetching.promise
    }
    const clientId = `https://race-${round}.example.com/client.json`
    expect(await Promise.all(processes.map(({ core }) => authorize(core, clientId)))).toEqual([
      `${APP}/sign-in`,
      `${APP}/sign-in`,
    ])
    const [client] = clients
    if (!client) throw new Error('no database client')
    const rows = await client`select 1 from "oauthClient" where "clientId" = ${clientId}`
    expect(rows).toHaveLength(1)
  }
  // More inserts than rows: the two did collide.
  const inserts = processes.reduce((sum, { seen }) => sum + seen.inserts, 0)
  console.log(`client inserts for ${rounds} new clients:`, inserts)
  expect(inserts).toBeGreaterThan(rounds)
}, 60_000)
