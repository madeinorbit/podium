/**
 * A WORKSPACE'S DATA COMPOSITION ON HOSTED POSTGRES (POD-8101, acceptance 4 and 5).
 *
 * `composeData` alone, with no registry built, is what an `api` process serves the data layer
 * with: it resolves a member's request, and on a fresh hosted workspace whose identity
 * catch-up writes a member row, the write commits through the data composition's ledger and
 * is on the feed. The SQLite half is `workspace-composition.test.ts`.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MemberWrite, WorkspaceIdentity } from '@podium/identity'
import {
  asMachineId,
  asUserId,
  asWorkspaceId,
  newMemberId,
  parseMachineAccessRowId,
} from '@podium/model'
import { loadConfig } from '@podium/runtime/config'
import { LifecyclePort } from './composition/lifecycle-port'
import { createServerFileStorage } from './file-storage'
import type { IdentitySeam } from './identity/server-identity'
import { PortableStateFence } from './modules/server-transfer/portable-fence'
import { openChannelTargets } from './modules/updates/channel-targets'
import { openProcessLogWriters } from './process-log-writers'
import { resolveServerRole } from './roles'
import { serverCapabilities } from './server-mode'
import type { InstallationFacts } from './server-process-context'
import { StoreDatabase } from './store'
import { connectPgTest } from './test-support/pg-test-database'
import { bunPgTestDatabase } from './test-support/pg-test-host'
import { cookieOf } from './test-support/test-identity'
import { composeData, type DataComposition, type DataProcess } from './workspace-composition'

const SIGN_IN = asWorkspaceId('ws-compose-sign-in')
const CATCH_UP = asWorkspaceId('ws-compose-catch-up')
const MACHINE = asMachineId('m-compose-catch-up')

let stateDir: string
let database: Awaited<ReturnType<typeof bunPgTestDatabase>>
let store: StoreDatabase
const opened: DataComposition[] = []
const priorStateDir = process.env.PODIUM_STATE_DIR

/** A hosted `api` process over `store`: no machine of its own, one proxy hop. */
function hostedProcess(identity?: IdentitySeam): DataProcess {
  const fence = new PortableStateFence()
  return {
    database: store,
    files: createServerFileStorage({ backend: 'local' }, { stateDir, fence }).storage,
    capabilities: serverCapabilities({ mode: 'hosted' }),
    // Hosted: the seam is asked per workspace (POD-8102), not taken from `options.identity`.
    options: identity ? { workspaces: { identity: () => identity } } : {},
    recoveryOnly: false,
    trustedProxyHops: 0,
    hostMachine: null,
    claimedPublicUrl: () => undefined,
    machineChild: false,
    config: loadConfig(),
    runs: { api: true, machine: false, worker: false },
    rehearsal: false,
    logWriters: openProcessLogWriters(),
    channelTargets: openChannelTargets({ now: Date.now, devChannelFeed: () => undefined }),
    machineQueryPipe: undefined,
    installation: new LifecyclePort<InstallationFacts>('installation facts'),
    role: resolveServerRole(),
  }
}

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'podium-workspace-composition-pg-'))
  process.env.PODIUM_STATE_DIR = stateDir
  database = await bunPgTestDatabase()
  // The catch-up workspace as a fresh one is: provisioned, no member, one unowned machine
  // whose access records an admin's arrival moves. Seeded before any change log attaches.
  const seeding = await StoreDatabase.open(database.url, null, {
    bootWorkspace: SIGN_IN,
    changeCapture: 'whenLogAttaches',
  })
  await seeding.provisionWorkspace(CATCH_UP)
  await (await seeding.workspace(CATCH_UP)).machines.upsertMachine({
    id: MACHINE,
    name: MACHINE,
    hostname: MACHINE,
    tokenHash: 'seeded',
    ownerUserId: null,
  })
  await seeding.close()
  // The process's own connection captures every change: a member write before the ledger
  // composition exists would be refused.
  store = await StoreDatabase.open(database.url, null, { bootWorkspace: SIGN_IN })
}, 120_000)

afterAll(async () => {
  for (const composition of opened) await composition.close()
  await store?.close()
  await database?.drop()
  if (priorStateDir === undefined) delete process.env.PODIUM_STATE_DIR
  else process.env.PODIUM_STATE_DIR = priorStateDir
  rmSync(stateDir, { recursive: true, force: true })
}, 60_000)

test("resolves a member's request with the data composition alone", async () => {
  const api = await composeData(hostedProcess(), SIGN_IN)
  opened.push(api)
  // A member joins through the identity: a member write, committed through the ledger.
  const adopted = await api.identity.workspace.memberships.adopt({
    by: 'setup',
    role: 'admin',
    status: 'active',
    account: { kind: 'new', name: 'Owner', email: 'owner@example.com' },
  })
  if (!adopted.account) throw new Error('the administrator has no account')
  const facts = { scheme: 'https', sameMachine: false, clientAddress: '192.0.2.10' } as const
  const issued = await api.identity.workspace.core.deviceSignIns.create(
    adopted.account.id,
    { kind: 'browser' },
    'cookie',
    facts,
  )
  const resolution = await api.memberOfRequest(
    new Request('https://podium.example.test/trpc/x', {
      headers: { cookie: cookieOf(issued), 'x-podium-peer-address': '192.0.2.10' },
    }),
  )
  expect(resolution).toMatchObject({ kind: 'member', memberId: adopted.memberId })
}, 60_000)

test('opens the identity of a fresh hosted workspace whose catch-up writes a member row', async () => {
  const joins = newMemberId()
  const change = {
    memberId: joins,
    version: 1,
    state: 'active',
    role: 'admin',
    accountId: `acct-${joins}`,
    profile: { name: joins, image: null, email: `${joins}@example.test` },
    actor: { system: 'organisation' },
  } as MemberWrite
  // The package's catch-up, as the hosted root's seam runs it at boot.
  const seam: IdentitySeam = async (deps) =>
    ({
      workspaceId: CATCH_UP,
      release: () => undefined,
      core: {
        accounts: {},
        capabilities: () => ({ adminEndDeviceSignIn: false }),
        sweep: async () => {},
      },
      catchUp: async () => {
        const cursor = await deps.appliedCursor.read()
        if (cursor >= change.version) return { applied: 0 }
        await deps.appliedCursor.transaction!(async () => {
          await deps.memberRows.write(change)
          await deps.appliedCursor.write(change.version)
        })
        return { applied: 1 }
      },
    }) as unknown as WorkspaceIdentity

  // The sign-in signing secret is the self-hosted core's (POD-8454); the seam-less composition
  // of the test above made one. A hosted workspace with its seam makes none.
  const secrets = connectPgTest(database.url)
  const identitySecrets = async () =>
    Number(
      (
        await secrets.unsafe<{ n: string | number }>(
          "SELECT count(*) AS n FROM server_secrets WHERE key = 'identity.signingSecret'",
        )
      )[0]?.n,
    )
  await secrets.unsafe("DELETE FROM server_secrets WHERE key = 'identity.signingSecret'")
  const api = await composeData(hostedProcess(seam), CATCH_UP)
  opened.push(api)
  try {
    expect(await identitySecrets()).toBe(0)
  } finally {
    await secrets.close({ timeout: 5 })
  }

  expect(api.identity.local).toBe(false)
  expect(await api.store.settings.appliedMembershipVersion()).toBe(1)
  expect(await api.store.users.get(joins as never)).toMatchObject({ role: 'admin' })
  // The member change is on the feed: one read of the change log.
  const access = (await api.store.sync.changesSince(0))
    .filter((row) => row.entity === 'machineAccess')
    .map((row) => ({ op: row.op, ...parseMachineAccessRowId(row.entityId) }))
  expect(access).toContainEqual({
    op: 'upsert',
    userId: asUserId(joins),
    machineId: MACHINE,
  })
}, 60_000)
