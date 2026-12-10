/**
 * ONE SYNC PROCESS, ANY WORKSPACE OF ITS DATABASE (POD-7766, acceptance 9). Two workspaces in one
 * Postgres database; a writing store in this process provisions both, adds an administrator to
 * each and writes their records; a Sync process started here (`startSyncProcess`, read only)
 * serves a `/feed` socket of each. A change in one workspace reaches only that workspace's socket,
 * and a workspace's composition is gone after its last socket closed.
 *
 * In-process rather than in the Core cluster: a cluster Core loads the database's one workspace.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  asMachineId,
  asSessionId,
  asUserId,
  asWorkspaceId,
  mintDeviceId,
  SESSION_INTERRUPT_KIND,
  type WorkspaceId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { openServerIdentity } from './identity/server-identity'
import { type RecordWritingStores, recordWritingStores } from './ledger-composition'
import { effectPublication } from './modules/effects/published-input'
import { StoreDatabase } from './store'
import { type SyncProcessHandle, startSyncProcess } from './sync-process'
import { openFeedClient } from './test-support/core-test-cluster'
import { bunPgTestDatabase } from './test-support/pg-test-host'
import { seedSessionRow } from './test-support/session-row-seed'
import { cookieOf } from './test-support/test-identity'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

const ALPHA = asWorkspaceId('ws-sync-alpha')
const BETA = asWorkspaceId('ws-sync-beta')
const MACHINE = asMachineId('machine-sync-workspaces')

let stateDir: string
let database: Awaited<ReturnType<typeof bunPgTestDatabase>>
let writer: StoreDatabase
/** The writer's stores with their ledgers composed: a write drains its capture rows into the log. */
let stores: RecordWritingStores
let sync: SyncProcessHandle
const cookies = new Map<WorkspaceId, string>()
const priorStateDir = process.env.PODIUM_STATE_DIR

/** Name the setup step that failed: a Postgres error carries no frame of this file. */
async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw new Error(`setup failed at ${name}: ${String(error)}`, { cause: error })
  }
}

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'podium-sync-workspaces-'))
  process.env.PODIUM_STATE_DIR = stateDir
  database = await bunPgTestDatabase()
  // The change log attaches when the session writers compose (`recordWritingStores`), after
  // the setup's member writes, whose capture rows are then dropped at their commit.
  writer = await step('open the writer', async () =>
    StoreDatabase.open(database.url, null, {
      bootWorkspace: ALPHA,
      changeCapture: 'whenLogAttaches',
    }),
  )
  stores = recordWritingStores(writer, {
    effectExecutors: effectPublication([SESSION_INTERRUPT_KIND]),
    now: Date.now,
  })
  for (const workspaceId of [ALPHA, BETA]) {
    await step(`provision ${workspaceId}`, async () => await writer.provisionWorkspace(workspaceId))
    // Before the change log attaches: a member write's capture rows are dropped at its commit
    // (`pg-capture-detached.ts`). Only a serving process wires a member write to the log
    // (`relay.ts`), and this test needs only the session writes in it.
    const store = await writer.workspace(workspaceId)
    const identity = await step(
      `identity ${workspaceId}`,
      async () => await openServerIdentity(store, { workspaceId }),
    )
    const email = `owner-${workspaceId}@example.com`
    const adopted = await step(
      `adopt ${workspaceId}`,
      async () =>
        await identity.workspace.memberships.adopt({
          by: 'setup',
          role: 'admin',
          status: 'active',
          account: { kind: 'new', name: `Owner ${workspaceId}`, email },
        }),
    )
    if (!adopted.account) throw new Error(`${workspaceId}'s administrator has no account`)
    const issued = await step(
      `sign in ${workspaceId}`,
      async () =>
        await identity.workspace.core.deviceSignIns.create(
          adopted.account.id,
          { kind: 'browser' },
          'cookie',
          { scheme: 'https', sameMachine: false, clientAddress: '127.0.0.1' },
        ),
    )
    cookies.set(workspaceId, cookieOf(issued))
  }
  for (const workspaceId of [ALPHA, BETA]) {
    await step(`compose ${workspaceId}`, async () => await stores.store(workspaceId))
  }
  sync = await startSyncProcess({
    location: database.url,
    mode: 'hosted',
    port: 0,
    host: '127.0.0.1',
    trustedProxyHops: 1,
    hostMachine: null,
  })
}, 120_000)

afterAll(async () => {
  await sync?.close()
  await stores?.flush()
  await writer?.close()
  await database?.drop()
  if (priorStateDir === undefined) delete process.env.PODIUM_STATE_DIR
  else process.env.PODIUM_STATE_DIR = priorStateDir
  rmSync(stateDir, { recursive: true, force: true })
}, 60_000)

const feedOf = async (workspaceId: WorkspaceId) =>
  await openFeedClient(`ws://127.0.0.1:${sync.port}/feed?cap=sync.http.v1`, {
    'x-forwarded-proto': 'https',
    [WORKSPACE_ID_HEADER]: workspaceId,
    cookie: cookies.get(workspaceId) as string,
  })

async function writeSession(workspaceId: WorkspaceId): Promise<string> {
  const store = await stores.store(workspaceId)
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error(`${workspaceId} has no administrator`)
  const sessionId = `sess-${workspaceId}-${mintDeviceId('sw_')}`
  await seedSessionRow(store, fixtureWriteScope(), {
    id: asSessionId(sessionId),
    ownerUserId: asUserId(owner.id),
    agentKind: 'claude-code',
    cwd: '/sync-workspaces',
    title: 'Sync process workspace test',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'exited',
    exitCode: null,
    durableLabel: `podium-${sessionId}`,
    createdAt: '2026-12-03T00:00:00.000Z',
    lastActiveAt: '2026-12-03T00:00:00.000Z',
    lastOutputAt: null,
    lastInputAt: null,
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: MACHINE,
  })
  return sessionId
}

const status = () =>
  sync.status() as unknown as { compositions: number; sockets: number; role: string }

async function until(what: string, done: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${what}`)
    await delay(20)
  }
}

test('one sync process serves two workspaces of one database, each socket only its own changes', async () => {
  const alpha = await feedOf(ALPHA)
  const beta = await feedOf(BETA)
  await alpha.frame('feedResume')
  await beta.frame('feedResume')
  expect(status().compositions).toBe(2)
  // Each workspace has its own feed.
  const alphaFeed = alpha.frames.find((frame) => frame.type === 'feedResume')?.feedId
  const betaFeed = beta.frames.find((frame) => frame.type === 'feedResume')?.feedId
  expect(alphaFeed).not.toBe(betaFeed)

  const sessionsOf = (client: typeof alpha) =>
    client
      .changes()
      .filter((change) => change.entity === 'session')
      .map((change) => String(change.entityId))

  const inAlpha = await writeSession(ALPHA)
  await until('the alpha change on the alpha socket', () => sessionsOf(alpha).includes(inAlpha))
  const inBeta = await writeSession(BETA)
  await until('the beta change on the beta socket', () => sessionsOf(beta).includes(inBeta))
  // Let any stray delivery arrive before asserting none did.
  await delay(500)
  expect(sessionsOf(alpha)).toEqual([inAlpha])
  expect(sessionsOf(beta)).toEqual([inBeta])

  await alpha.close()
  await until('the alpha composition is gone', () => status().compositions === 1)
  await beta.close()
  await until('every composition is gone', () => status().compositions === 0)
}, 60_000)

test('a workspace the database does not hold is 404 on /feed', async () => {
  const response = await fetch(`http://127.0.0.1:${sync.port}/feed?cap=sync.http.v1`, {
    headers: {
      'x-forwarded-proto': 'https',
      [WORKSPACE_ID_HEADER]: 'ws-sync-missing',
      cookie: cookies.get(ALPHA) as string,
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  })
  expect(response.status).toBe(404)
})
