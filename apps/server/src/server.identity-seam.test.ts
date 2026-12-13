/**
 * A HOSTED ROOT'S IDENTITY SEAMS, ONE PER WORKSPACE (POD-6746, POD-8092; specification section 3).
 * The background worker root takes only the factory of every workspace's seam
 * (`workspaces.identity`), as a hosted server does: no option names one workspace (POD-8095).
 * The server's own loads of a hosted workspace are `server.identity-lifecycle.test.ts`'s.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IdentityChangeFollower, MemberWrite, WorkspaceIdentity } from '@podium/identity'
import { asMachineId, asWorkspaceId, newMemberId } from '@podium/model'
import { loadConfig } from '@podium/runtime/config'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type BackgroundWorker, startBackgroundWorker } from './background-worker'
import { IDENTITY_MEMBERSHIP_CATCH_UP } from './identity/change-notice-refs'
import type { IdentitySeamDeps } from './identity/server-identity'
import { startServer } from './server'
import { storeLocation } from './store'
import { storeEngineFor } from './store-database'

const priorStateDir = process.env.PODIUM_STATE_DIR!

/**
 * A seam that announces its changes (POD-7947, section 11.3), for the processes that open it.
 * Each process calls the seam with its own deps; `followChanges` counts who listens.
 */
function announcingSeam(
  workspaceId: string,
  state: {
    listens: number
    unlistened: number
    follower?: IdentityChangeFollower
    pending: MemberWrite[]
    catchUps: number
  },
) {
  return async (deps: IdentitySeamDeps) =>
    ({
      workspaceId,
      release: () => undefined,
      membershipStorage: 'separate',
      core: {
        accounts: {},
        capabilities: () => ({ adminEndDeviceSignIn: false }),
        sweep: async () => {},
      },
      followChanges: async (f: IdentityChangeFollower) => {
        state.listens += 1
        state.follower = f
        f.listening()
        return {
          stop: async () => {
            state.unlistened += 1
          },
        }
      },
      sweepExpired: async () => ({ removed: 0 }),
      catchUp: async () => {
        state.catchUps += 1
        const cursor = await deps.appliedCursor.read()
        let applied = 0
        for (const change of state.pending.filter((row) => row.version > cursor)) {
          await deps.appliedCursor.transaction!(async () => {
            await deps.memberRows.write(change)
            await deps.appliedCursor.write(change.version)
          })
          applied += 1
        }
        return { applied }
      },
    }) as unknown as WorkspaceIdentity
}

/**
 * Lane `identity` over every workspace of the database (POD-8092): the background worker given
 * the seams of every workspace (`workspaces.identity`) runs each workspace's catch-up on that
 * workspace's seam, opened for the run and kept by nothing.
 */
describe('the background worker given every workspace seam (POD-8092)', () => {
  let stateDir: string
  let handle: Awaited<ReturnType<typeof startServer>> | undefined
  let worker: BackgroundWorker | undefined

  beforeAll(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-identity-seam-workspaces-'))
    process.env.PODIUM_STATE_DIR = stateDir
  })

  afterAll(async () => {
    await worker?.close()
    await handle?.close()
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(stateDir, { recursive: true, force: true })
  })

  it("applies a membership change of A and one of B to its own workspace's member rows, one seam opened per run", async () => {
    const A = asWorkspaceId('ws_seam_a')
    const B = asWorkspaceId('ws_seam_b')
    // The server: the worker joins its database as its own background worker would.
    handle = await startServer({
      apiAndMachineInOneProcessForTests: true,
      skipSyncWorkerForTests: true,
      port: 0,
    })
    const database = handle.registry.sessionStore.database
    const location = storeLocation(process.env, loadConfig())
    await database.provisionWorkspace(A)
    await database.provisionWorkspace(B)
    const change = (workspace: string) =>
      ({
        memberId: newMemberId(),
        version: 1,
        state: 'active',
        role: 'member',
        accountId: `acct-${workspace}`,
        profile: { name: workspace, image: null, email: `${workspace}@example.test` },
        actor: { system: 'organisation' },
      }) as MemberWrite
    const states = new Map([
      [A as string, { listens: 0, unlistened: 0, pending: [change(A)], catchUps: 0 }],
      [B as string, { listens: 0, unlistened: 0, pending: [change(B)], catchUps: 0 }],
    ])
    const opened = new Map<string, number>([
      [A, 0],
      [B, 0],
    ])
    // The change of each workspace, announced: its catch-up row, as the notice schedules it.
    for (const workspace of [A, B])
      await database.jobs.schedule({
        workspace,
        kind: IDENTITY_MEMBERSHIP_CATCH_UP.kind,
        key: '',
        lane: 'identity',
        delayMs: 0,
        payloadJson: null,
      })
    worker = await startBackgroundWorker({
      location,
      hostMachine: { id: asMachineId(readOrCreateLocalMachineId()) },
      secondWriter: storeEngineFor(location) !== 'pg',
      effectKinds: [],
      workspaces: {
        identity: (workspaceId) => async (deps) => {
          opened.set(workspaceId, (opened.get(workspaceId) ?? 0) + 1)
          const seam = states.get(workspaceId)
          if (!seam) throw new Error(`no seam for ${workspaceId}`)
          return await announcingSeam(workspaceId, seam)(deps)
        },
      },
    })
    const memberOf = async (workspaceId: typeof A, memberId: string) =>
      await (await database.workspace(workspaceId)).users.get(memberId as never)
    const inA = states.get(A)?.pending[0]
    const inB = states.get(B)?.pending[0]
    if (!inA || !inB) throw new Error('no change to announce')
    await vi.waitFor(
      async () => {
        expect((await memberOf(A, inA.memberId))?.disabledAt).toBeNull()
        expect((await memberOf(B, inB.memberId))?.disabledAt).toBeNull()
      },
      { timeout: 10_000, interval: 20 },
    )
    // Each change reached its own workspace only.
    expect(await memberOf(A, inB.memberId)).toBeFalsy()
    expect(await memberOf(B, inA.memberId)).toBeFalsy()
    // One run per workspace, each on a seam opened for it; the worker listens nowhere.
    const runner = worker.identityRunner
    // Each run is recorded once its commit returned.
    await vi.waitFor(
      () =>
        expect(runner?.diagnostics().kinds[IDENTITY_MEMBERSHIP_CATCH_UP.kind]).toMatchObject({
          runs: 2,
          done: 2,
        }),
      { timeout: 10_000, interval: 20 },
    )
    expect(Object.fromEntries(opened)).toEqual({ [A]: 1, [B]: 1 })
    expect([...states.values()].map((seam) => [seam.catchUps, seam.listens])).toEqual([
      [1, 0],
      [1, 0],
    ])
  })
})
