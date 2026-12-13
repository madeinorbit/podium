/**
 * A REPOSITORY A MACHINE COMMAND MADE, REGISTERED BY ROWS ALONE (POD-8177), on both engines.
 *
 * The store here has a ledger composition and nothing else: no session registry, no machine
 * link, no live composition, which is what an api process and the background worker hold.
 * `registerClonedRepo` writes the repository row, its record, its checkout root and the nudge
 * that has the daemon look at the new root, all in the caller's transaction, and answers every
 * expected case as a value.
 */
import { asMachineId, checkoutRowId, type MachineId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { composeWorkspaceLedger } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import {
  type CommandEndedContext,
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  createMachineCommandKinds,
  expireDueCommands,
  getMachineCommand,
  type MachineCommandKinds,
} from '../machine-commands'
import { MACHINE_SETTINGS_NUDGE } from '../machine-settings/service'
import { repoHostRefusal } from '../machines/repo-host'
import { type RegisterClonedRepoOutcome, registerClonedRepo } from './register-cloned'

/** A machine that runs a daemon: it may hold repositories. */
const HOST = asMachineId('m-8177-host')
/** A machine that runs no daemon (a server only). */
const SERVER_ONLY = asMachineId('m-8177-server-only')
const ROOT = '/home/u/clones/project'
const ORIGIN = 'git@github.com:acme/project.git'

let store: SessionStore
let ctx: CommandEndedContext

beforeEach(async () => {
  store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: HOST,
    name: 'host',
    hostname: 'host',
    tokenHash: 'host',
    ownerUserId: null,
    assignment: { server: false, agentExecution: true },
  })
  await store.machines.upsertMachine({
    id: SERVER_ONLY,
    name: 'server-only',
    hostname: 'server-only',
    tokenHash: 'server-only',
    ownerUserId: null,
    assignment: { server: true, agentExecution: false },
  })
  // What `composeData` composes, and the job runner's `recordWritingStores` for the worker.
  await store.attachChangeLog()
  composeWorkspaceLedger(store, { now: Date.now })
  ctx = commandEndedContext(store)
})

afterEach(async () => {
  await store.close()
})

const changeCount = async () => (await store.sync.changesSince(0)).length
const repoChanges = async () =>
  (await store.sync.changesSince(0)).filter(
    (change) => change.entity === 'repo' || change.entity === 'checkout',
  )
const settingsNudges = async (machineId: MachineId) =>
  (await store.machineNudges.ofMachines([machineId])).filter(
    (row) => row.topic === MACHINE_SETTINGS_NUDGE,
  )

describe('registerClonedRepo', () => {
  it('writes the row, its record, its checkout root and the rescan nudge in one transaction', async () => {
    const before = await changeCount()
    const outcome = await store.transact(
      async () => await registerClonedRepo(ctx, { machineId: HOST, path: ROOT, originUrl: ORIGIN }),
    )
    expect(outcome).toMatchObject({ outcome: 'registered', path: ROOT })
    const repoId = outcome.outcome === 'refused' ? null : outcome.repoId
    expect(repoId).not.toBeNull()
    expect(await store.repos.listRepos(HOST)).toMatchObject([
      { path: ROOT, originUrl: ORIGIN, repoId },
    ])
    expect(await store.checkouts.ofMachine(HOST)).toMatchObject([
      { path: ROOT, root: ROOT, kind: 'repository', repoId, originUrl: ORIGIN },
    ])
    // The records a client app reads on the Sync feed: the logical repository and the checkout.
    expect(await changeCount()).toBeGreaterThan(before)
    const changes = await repoChanges()
    expect(changes.some((change) => change.entity === 'repo' && change.op === 'upsert')).toBe(true)
    expect(changes).toContainEqual(
      expect.objectContaining({
        entity: 'checkout',
        entityId: checkoutRowId(HOST, ROOT),
        op: 'upsert',
      }),
    )
    // The rescan is a row: the link holder sends the new root list, the daemon reports.
    expect(await settingsNudges(HOST)).toHaveLength(1)
  })

  it('answers `existed` for a path already registered, with one row, and writes nothing more', async () => {
    // A scan registered it meanwhile.
    await store.repos.addRepo(ROOT, HOST, ORIGIN)
    const first = await store.transact(
      async () => await registerClonedRepo(ctx, { machineId: HOST, path: ROOT, originUrl: ORIGIN }),
    )
    expect(first).toMatchObject({ outcome: 'existed', path: ROOT })
    // The same end twice, in one transaction: the insert that does nothing on conflict leaves the
    // transaction usable on Postgres too.
    const both = await store.transact(async () => [
      await registerClonedRepo(ctx, { machineId: HOST, path: ROOT, originUrl: ORIGIN }),
      await registerClonedRepo(ctx, { machineId: HOST, path: `${ROOT}/`, originUrl: ORIGIN }),
    ])
    expect(both.map((outcome) => outcome.outcome)).toEqual(['existed', 'existed'])
    expect(await store.repos.listRepos(HOST)).toHaveLength(1)
    expect(await store.checkouts.ofMachine(HOST)).toHaveLength(1)
    expect(await settingsNudges(HOST)).toHaveLength(0)
  })

  it('registered then existed: one row, both answers name it', async () => {
    const answers: RegisterClonedRepoOutcome[] = []
    for (let i = 0; i < 2; i++) {
      answers.push(
        await store.transact(
          async () =>
            await registerClonedRepo(ctx, { machineId: HOST, path: ROOT, originUrl: ORIGIN }),
        ),
      )
    }
    expect(answers.map((answer) => answer.outcome)).toEqual(['registered', 'existed'])
    expect(answers[0]).toEqual({ ...answers[1], outcome: 'registered' })
    expect(await store.repos.listRepos(HOST)).toHaveLength(1)
  })

  it.each([
    ['a relative path', { machineId: HOST, path: 'clones/project' }, 'path-invalid'],
    ['an empty path', { machineId: HOST, path: '  ' }, 'path-invalid'],
    [
      'an unknown machine',
      { machineId: asMachineId('m-8177-gone'), path: ROOT },
      'machine-unknown',
    ],
    ['a machine that runs no daemon', { machineId: SERVER_ONLY, path: ROOT }, 'not-allowed-here'],
    [
      'an invalid prefix',
      { machineId: HOST, path: ROOT, prefix: 'toolong1' },
      'prefix-unavailable',
    ],
  ] as const)('refuses %s as a value and writes nothing', async (_name, input, reason) => {
    const before = await changeCount()
    const outcome = await store.transact(
      async () => await registerClonedRepo(ctx, { ...input, originUrl: ORIGIN }),
    )
    expect(outcome).toMatchObject({ outcome: 'refused', reason, detail: expect.any(String) })
    expect(await store.repos.listRepos()).toEqual([])
    expect(await store.checkouts.ofMachine(input.machineId)).toEqual([])
    expect(await settingsNudges(input.machineId)).toEqual([])
    expect(await changeCount()).toBe(before)
  })

  it('refuses a prefix another repository holds', async () => {
    await store.repos.addRepo('/home/u/other', HOST, 'git@github.com:acme/other.git', 'TAKEN')
    const outcome = await store.transact(
      async () =>
        await registerClonedRepo(ctx, {
          machineId: HOST,
          path: ROOT,
          originUrl: ORIGIN,
          prefix: 'taken',
        }),
    )
    expect(outcome).toMatchObject({ outcome: 'refused', reason: 'prefix-unavailable' })
    expect(await store.repos.listRepoPaths(HOST)).toEqual(['/home/u/other'])
  })

  it('takes the sentence of the one repository-host check', async () => {
    const outcome = await registerClonedRepo(ctx, { machineId: SERVER_ONLY, path: ROOT })
    const machine = await store.machines.getMachine(SERVER_ONLY)
    if (machine === undefined) throw new Error('the machine row is missing')
    expect(outcome).toEqual({
      outcome: 'refused',
      reason: 'not-allowed-here',
      detail: repoHostRefusal(machine, ROOT),
    })
  })
})

describe('repoHostRefusal', () => {
  const machine = {
    id: HOST,
    name: 'host',
    revokedAt: null,
    supersededBy: null,
    serviceAssignment: { server: false, agentExecution: true },
  }
  it('judges the path by the machine reported OS', () => {
    const windows = {
      ...machine,
      inventory: { os: 'win32' } as NonNullable<Parameters<typeof repoHostRefusal>[0]['inventory']>,
    }
    expect(repoHostRefusal(windows, 'C:\\repos\\project')).toBeUndefined()
    expect(repoHostRefusal(windows, ROOT)).toMatch(/must be a Windows path/)
    expect(repoHostRefusal(machine, ROOT)).toBeUndefined()
  })
  it('refuses a revoked machine as a denied one', () => {
    expect(repoHostRefusal({ ...machine, revokedAt: '2026-12-10T00:00:00.000Z' }, ROOT)).toMatch(
      /do not have access/,
    )
  })
})

describe('in an end handler, with no registry', () => {
  const KIND = 'test.probe'
  let kinds: MachineCommandKinds
  let answers: RegisterClonedRepoOutcome[]

  beforeEach(() => {
    kinds = createMachineCommandKinds()
    kinds.define({ kind: KIND, schema: z.object({ path: z.string() }) })
    answers = []
    kinds.onEnded(KIND, async (command, end) => {
      const { path } = command.body as { path: string }
      answers.push(
        await registerClonedRepo(end, {
          machineId: command.machineId,
          path,
          originUrl: ORIGIN,
          causationId: command.id,
        }),
      )
    })
  })

  const create = async (id: string, path: string, startBy?: number) =>
    await createMachineCommand(
      store,
      {
        id,
        machineId: HOST,
        kind: KIND,
        partition: `repo:${path}`,
        body: { path },
        ...(startBy === undefined ? {} : { startBy }),
      },
      { kinds },
    )

  it("registers in the background worker's expiry job, in the ending transaction", async () => {
    const now = Date.now()
    await create('clone-1', ROOT, now - 1)
    await store.transact(async () => await expireDueCommands(store, 100, { kinds, now: () => now }))
    expect((await getMachineCommand(store, 'clone-1'))?.state).toBe('expired')
    expect(answers).toMatchObject([{ outcome: 'registered', path: ROOT }])
    expect(await store.repos.listRepoPaths(HOST)).toEqual([ROOT])
    expect(await store.checkouts.ofMachine(HOST)).toHaveLength(1)
    expect((await repoChanges()).some((change) => change.entity === 'repo')).toBe(true)
  })

  it('registers at a cancel (an api process), and the same end twice answers `existed`', async () => {
    await create('clone-2', ROOT)
    await cancelMachineCommand(store, 'clone-2', { kinds })
    // A second end of the same repository (another command for the same path).
    await create('clone-3', ROOT)
    await cancelMachineCommand(store, 'clone-3', { kinds })
    expect(answers.map((answer) => answer.outcome)).toEqual(['registered', 'existed'])
    expect(await store.repos.listRepoPaths(HOST)).toEqual([ROOT])
  })

  it('ends a refused registration as a value: the command still ends', async () => {
    await create('clone-4', 'relative/path')
    await cancelMachineCommand(store, 'clone-4', { kinds })
    expect((await getMachineCommand(store, 'clone-4'))?.state).toBe('cancelled')
    expect(answers).toMatchObject([{ outcome: 'refused', reason: 'path-invalid' }])
    expect(await store.repos.listRepos()).toEqual([])
  })
})
