/** Invitations naming application member rows across two processes on hosted Postgres. */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { type ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyMembership, type WorkspaceIdentity } from '@podium/identity'
import { asUserId, asWorkspaceId } from '@podium/model'
import { StoreDatabase } from '../store'
import { probeStatements, type StatementProbeHolder } from '../store/executor/statement-probe'
import { detachedMembersIdentity } from '../test-support/detached-members-identity'
import type {
  DetachedMembersOp,
  DetachedMembersReply,
} from '../test-support/detached-members-process'
import {
  clonePgTestDatabase,
  dropPgTestDatabases,
  TEST_STORE_ENGINE_ENV,
} from '../test-support/pg-test-database'
import { pgBunTestRun } from '../test-support/pg-test-host'
import { identitySeamDeps } from './server-identity'

const A = asWorkspaceId('ws_detached_members_a')
const B = asWorkspaceId('ws_detached_members_b')
const FIRST = 'mem_detached_first'
const SECOND = 'mem_detached_second'
const FOREIGN = 'mem_detached_foreign'
const priorEngine = process.env[TEST_STORE_ENGINE_ENV]
const priorStateDir = process.env.PODIUM_STATE_DIR
let stateDir: string
let app: StoreDatabase
let identity: Awaited<ReturnType<typeof detachedMembersIdentity>>
let loaded: WorkspaceIdentity
let remote: ChildProcess
let remoteExit: Promise<unknown[]>
let stopPg: (() => Promise<void>) | undefined
let output = ''

function call(op: DetachedMembersOp): Promise<DetachedMembersReply> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      remote.off('message', message)
      remote.off('exit', exited)
      remote.off('error', failed)
    }
    const message = (value: unknown) => {
      cleanup()
      resolve(value as DetachedMembersReply)
    }
    const exited = () => {
      cleanup()
      reject(new Error(`detached member process exited during ${op.op}: ${output}`))
    }
    const failed = (error: Error) => {
      cleanup()
      reject(error)
    }
    remote.once('message', message)
    remote.once('exit', exited)
    remote.once('error', failed)
    remote.send(op)
  })
}

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'podium-detached-members-'))
  process.env.PODIUM_STATE_DIR = stateDir
  process.env[TEST_STORE_ENGINE_ENV] = 'pg'
  stopPg = await pgBunTestRun()
  const appDatabase = await clonePgTestDatabase()
  const identityDatabase = await clonePgTestDatabase()
  app = await StoreDatabase.open(appDatabase.url, null, {
    bootWorkspace: A,
    changeCapture: 'whenLogAttaches',
  })
  identity = await detachedMembersIdentity(identityDatabase.url)
  await app.provisionWorkspace(B)
  const first = await app.workspace(A)
  const other = await app.workspace(B)
  for (const [store, memberId] of [
    [first, FIRST],
    [first, SECOND],
    [other, FOREIGN],
  ] as const) {
    await applyMembership(store.users.memberRows, {
      memberId,
      version: 1,
      status: 'active',
      role: 'member',
      accountId: null,
      profile: { name: memberId, image: null, email: null },
      actor: { system: 'organisation' },
    })
  }
  const { core } = identity
  const deps = identitySeamDeps(first)
  loaded = core.workspace(A, {
    rows: deps.memberRows,
    sameDatabase: false,
    cursor: deps.appliedCursor,
  })
  remote = fork(new URL('../test-support/detached-members-process.ts', import.meta.url), [], {
    execPath: process.execPath,
    execArgv: ['--conditions=@podium/source'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      PODIUM_DEVELOPMENT: '1',
      PODIUM_STATE_DIR: join(stateDir, 'remote'),
      DETACHED_MEMBERS_APP_DATABASE: appDatabase.url,
      DETACHED_MEMBERS_IDENTITY_DATABASE: identityDatabase.url,
    },
  })
  remote.stdout?.on('data', (data) => {
    output += data.toString()
  })
  remote.stderr?.on('data', (data) => {
    output += data.toString()
  })
  remoteExit = once(remote, 'exit')
  const [ready] = (await Promise.race([
    once(remote, 'message'),
    remoteExit.then(() => {
      throw new Error(`detached member process failed to start: ${output}`)
    }),
  ])) as [DetachedMembersReply]
  expect(ready).toMatchObject({ ok: true, stores: 0 })
  expect(ready.pid).not.toBe(process.pid)
}, 120_000)

afterAll(async () => {
  try {
    if (remote?.connected) remote.send({ op: 'close' } satisfies DetachedMembersOp)
    if (remoteExit) expect(await remoteExit, output).toEqual([0, null])
  } finally {
    loaded?.release()
    await app?.close()
    await identity?.close()
    await dropPgTestDatabases()
    await stopPg?.()
    if (priorEngine === undefined) delete process.env[TEST_STORE_ENGINE_ENV]
    else process.env[TEST_STORE_ENGINE_ENV] = priorEngine
    if (priorStateDir === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = priorStateDir
    if (stateDir) rmSync(stateDir, { recursive: true, force: true })
  }
}, 60_000)

test('a detached process invites and accepts existing members without a local workspace binding', async () => {
  const first = await call({ op: 'invite', workspaceId: A, memberId: FIRST })
  expect(first).toMatchObject({ ok: true, stores: 0, memberId: FIRST })
  if (!first.token) throw new Error('the first invitation has no token')
  expect(
    await call({ op: 'accept', workspaceId: A, token: first.token, name: 'First' }),
  ).toMatchObject({ ok: true, stores: 0, memberId: FIRST })
  await loaded.catchUp()
  expect(await (await app.workspace(A)).users.get(asUserId(FIRST))).toMatchObject({
    displayName: 'First',
    role: 'member',
  })

  for (const memberId of ['mem_detached_absent', FOREIGN]) {
    expect(await call({ op: 'invite', workspaceId: A, memberId })).toMatchObject({
      ok: false,
      code: 'not-allowed',
      stores: 0,
    })
  }
  // Loading in the same process does not turn its platform handle into a binding.
  expect(await call({ op: 'load', workspaceId: A })).toMatchObject({ ok: true, stores: 1 })
  const second = await call({ op: 'invite', workspaceId: A, memberId: SECOND })
  expect(second).toMatchObject({ ok: true, stores: 1, memberId: SECOND })
  if (!second.token) throw new Error('the second invitation has no token')
  expect(
    await call({ op: 'accept', workspaceId: A, token: second.token, name: 'Second' }),
  ).toMatchObject({ ok: true, stores: 1, memberId: SECOND })
  expect(await (await app.workspace(A)).users.get(asUserId(SECOND))).toMatchObject({
    displayName: 'Second',
  })
  expect(await (await app.workspace(B)).users.get(asUserId(FOREIGN))).toMatchObject({
    displayName: FOREIGN,
    accountId: null,
  })
}, 30_000)

test('member existence is one primary-key read and retains no workspace store', async () => {
  await app.releaseWorkspace(B)
  const stores = app.workspaceDiagnostics.stores
  const statements: string[] = []
  const detach = probeStatements(app as unknown as StatementProbeHolder, (statement) => {
    statements.push(statement.sql)
  })
  try {
    expect(await app.memberExists(B, FOREIGN)).toBe(true)
    expect(statements).toHaveLength(1)
    expect(await app.memberExists(A, FOREIGN)).toBe(false)
    expect(statements).toHaveLength(2)
    expect(await app.memberExists(asWorkspaceId('ws_detached_unknown'), FOREIGN)).toBe(false)
    expect(statements).toHaveLength(3)
    expect(app.workspaceDiagnostics.stores).toBe(stores)
  } finally {
    detach()
  }
})
