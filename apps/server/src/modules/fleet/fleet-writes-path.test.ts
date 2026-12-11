import { memberFacts } from '../../store/fixtures/test-support'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
/**
 * THE FLEET'S WRITES ON THE ONE WRITE PATH (POD-6417, plan Task 16).
 *
 * Driven through the REAL composed server (`makeOracle`):
 *
 *  - the machine and repository writes are registered on the sync write entry
 *    point; `sync.submit` and the old routes (thin adapters) both reach them
 *    there, with provenance and a receipt, and a replay runs nothing;
 *  - the target check is the fleet gate, in its own words, before the handler
 *    and before the dedup (a revoked grant refuses a replay);
 *  - the work outside the database (the clients' broadcast, the bus, a daemon's
 *    retirement, the release feed) runs once after a commit and never after a
 *    rollback; the base-branch check asks the machine before the unit of work;
 *  - the folder picker's writes and apply-update are effect records;
 *  - the routes no shipped client calls are gone;
 *  - cloud and the repository refresh are plain commands, not synced writes.
 */

import {
  asMachineId,
  asUserId,
  firstAdminMemberId,
  type MachineId,
  type UserId,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { appRouter } from '../../router'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { spanOpen } from '../../store/executor/executor'
import { MACHINE_SETTINGS_NUDGE } from '../machine-settings/service'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { envelope, expectAppliedOnPath, rowsOf, submit } from '../sync-write/outbox-test-support'
import { isTargetRefused } from '../sync-write/registry'
import { FOLDER_CREATE_KIND, FOLDER_RENAME_KIND, REPO_CREATE_KIND } from './folder-effects'
import { FLEET_SYNC_COMMANDS, type FleetSyncDeps, fleetTarget } from './sync-write'
import { FLEET_SUBMIT_ONLY } from './trpc'
import { MACHINE_UPDATE_KIND } from './update-effect'

afterEach(() => disposeOracles())

const OFFLINE = asMachineId('m-offline-6417')

const routerRecord = (name: string): Record<string, unknown> =>
  (appRouter as unknown as { _def: { record: Record<string, Record<string, unknown>> } })._def
    .record[name] ?? {}

/** Lets fire-and-forget after-commit steps run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

/** The fixture, once its own attach-time work (inventory, broadcasts) has settled. */
const oracle = async () => {
  const o = await makeOracle({ offlineMachines: [{ id: OFFLINE, name: 'offline-6417' }] })
  const actualQueryAsk = o.reg.modules.machineQueries.ask.bind(o.reg.modules.machineQueries)
  vi.spyOn(o.reg.modules.machineQueries, 'ask').mockImplementation(
    async (kind, machineId, request, options) =>
      kind.kind === 'checkout.scan'
        ? { repositories: [], diagnostics: [] }
        : await actualQueryAsk(kind, machineId, request, options),
  )
  await settle()
  return o
}

/** A member account that exists, so its role is read live. */
async function member(o: Oracle, id = 'usr_member_6417'): Promise<UserId> {
  const user = asUserId(id)
  await memberFacts(o.store).create({
    id: user,
    displayName: 'Member',
    email: null,
    role: 'member',
    createdAt: new Date().toISOString(),
    disabledAt: null,
  })
  return user
}

/** `manage` on a machine for `grantee`, as the owner's share writes it. */
async function grantManage(o: Oracle, machineId: MachineId, grantee: UserId) {
  await o.store.grants.upsert({
    resourceKind: 'machine',
    resourceId: machineId,
    grantee,
    verb: 'manage',
    owner: firstAdminMemberId(),
    visibility: 'owned-compute',
    createdAt: new Date().toISOString(),
    actorKind: 'user',
    actorId: firstAdminMemberId(),
    onBehalfOf: firstAdminMemberId(),
  })
}

const submitAs = async (o: Oracle, user: UserId, env: ReturnType<typeof envelope>) =>
  await o.reg.modules.syncWrite.submitDetailed(
    env,
    userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'member'),
    'trpc',
  )

/** Make the handler's last read throw once its write has run: the unit rolls back. */
function failAfter(o: Oracle, method: 'renameMachine' | 'revokeMachine' | 'setUpdateChannel') {
  // The writes run in the api services' machines (POD-8188).
  const machines = o.reg.services.machines
  let wrote = false
  const original = machines[method].bind(machines) as (...args: unknown[]) => Promise<void>
  vi.spyOn(machines, method).mockImplementation((async (...args: unknown[]) => {
    await original(...args)
    wrote = true
    if (wrote) throw new Error('forced rollback after the write')
  }) as never)
}

describe('the fleet writes are on the sync write entry point', () => {
  it('registers every listed command', async () => {
    const o = await oracle()
    const names = o.reg.modules.syncWrite.registry.names()
    for (const name of FLEET_SYNC_COMMANDS) expect(names, name).toContain(name)
    // The effects and the plain commands are not synced writes of their own.
    for (const name of [
      'machines.applyUpdate',
      'machines.moveServer',
      'repos.cloneGithub',
      'repos.createFolder',
      'repos.createRepo',
      'repos.renameFolder',
      'discovery.refreshRepos',
      'discovery.scanMachine',
      'cloud.createMachine',
      'cloud.moveSession',
      'cloud.stop',
      'cloud.wake',
    ]) {
      expect(names, name).not.toContain(name)
    }
  })

  it('a machine rename (records.machine.edit) arrives through sync.submit with provenance and a receipt; a replay runs nothing', async () => {
    const o = await oracle()
    const rename = vi.spyOn(o.reg.services.machines, 'renameMachine')
    const { result } = await expectAppliedOnPath(
      o,
      envelope(
        'records.machine.edit',
        { id: OFFLINE, patch: { name: 'renamed-6417' } },
        'm-fleet-rename-1',
      ),
      // The machine's feed projection is written in the unit, with provenance.
      { writes: true },
    )
    expect(result).toEqual({ ok: true })
    expect((await o.store.machines.getMachine(OFFLINE))?.name).toBe('renamed-6417')
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('repos.add, setPrefix and remove write repo rows carrying their mutationId (POD-6524)', async () => {
    const o = await oracle()
    const host = o.store.hostMachine!.id
    const path = '/abs/repo-6417'
    const repoIdOf = async () =>
      (await o.store.repos.listRepos(host)).find((r) => r.path === path)?.repoId ?? undefined

    // The registry write and its repo rows are one declared commit, stamped
    // with the command's provenance like every other synced write: a device
    // confirms it by its mutationId, not only by the receipt.
    const added = await expectAppliedOnPath(
      o,
      envelope('repos.add', { path, machineId: host }, 'm-fleet-add-1'),
      { writes: true },
    )
    const repoId = await repoIdOf()
    expect(repoId).toBeDefined()
    // The registered root's checkout record commits with it (POD-6644).
    expect(added.rows.filter((r) => r.entity === 'checkout').map((r) => r.op)).toEqual(['upsert'])
    expect(
      added.rows.filter((r) => r.entity === 'repo').map((r) => [r.entity, r.entityId, r.op]),
    ).toEqual([['repo', repoId, 'upsert']])
    expect(added.rows[0]?.mutationId).toBe('m-fleet-add-1')

    const prefixed = await expectAppliedOnPath(
      o,
      envelope('repos.setPrefix', { path, prefix: 'FLT', machineId: host }, 'm-fleet-prefix-1'),
      { writes: true },
    )
    expect(prefixed.rows.map((r) => [r.entity, r.entityId, r.op])).toEqual([
      ['repo', repoId, 'upsert'],
    ])
    expect(JSON.parse(prefixed.rows[0]!.payload!)).toMatchObject({ prefix: 'FLT' })
    const row = (await o.store.repos.listRepos(host)).find((r) => r.path === path)
    expect(row?.prefix).toBe('FLT')

    // The last checkout of a logical repo leaving removes the row, also stamped.
    const removed = await expectAppliedOnPath(
      o,
      envelope('repos.remove', { path, machineId: host }, 'm-fleet-remove-1'),
      { writes: true },
    )
    expect(
      removed.rows.filter((r) => r.entity === 'repo').map((r) => [r.entity, r.entityId, r.op]),
    ).toEqual([['repo', repoId, 'remove']])
    // ...and the root's checkout record goes with the registration (POD-6644).
    expect(removed.rows.filter((r) => r.entity === 'checkout').map((r) => r.op)).toEqual(['remove'])
  })

  it('a repo write that changes nothing appends no repo row', async () => {
    const o = await oracle()
    const host = o.store.hostMachine!.id
    const path = '/abs/repo-noop-6524'
    await submit(o, envelope('repos.add', { path, machineId: host, prefix: 'NOP' }, 'm-noop-1'))
    const again = await expectAppliedOnPath(
      o,
      envelope('repos.setPrefix', { path, prefix: 'NOP', machineId: host }, 'm-noop-2'),
      { writes: false },
    )
    expect(again.rows).toEqual([])
  })

  it('a server repo source write appends rows with no command provenance', async () => {
    const o = await oracle()
    const host = o.store.hostMachine!.id
    const before = await o.reg.changeLedger.cursor()
    const issues = o.reg.modules.issues.reports.store
    await issues.commitRepoWrite(
      issues.serverWriter,
      async () => await o.store.repos.addRepo('/abs/repo-scan-6524', host, undefined, 'SCN'),
    )
    const rows = (await o.store.sync.changesSince(before)).filter((r) => r.entity === 'repo')
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.mutationId).toBeUndefined()
      expect(row.causationId).toBeUndefined()
      expect(row.originId).toBeUndefined()
    }
  })

  it('repos.addMany registers the good paths and returns the refused ones, in one write', async () => {
    const o = await oracle()
    const host = o.store.hostMachine!.id
    const reply = await submit(
      o,
      envelope(
        'repos.addMany',
        { paths: ['relative/path', '/abs/many-6417'], machineId: host },
        'm-fleet-many-1',
      ),
    )
    expect(reply.outcome).toBe('applied')
    const result = (reply as { result: { failed: { path: string }[] } }).result
    expect(result.failed.map((f) => f.path)).toEqual(['relative/path'])
    expect(await o.store.repos.listRepoPaths(host)).toContain('/abs/many-6417')
  })

  it.each([
    'repos.add',
    'repos.addMany',
  ] as const)('%s gathers the machine origin before the write transaction', async (command) => {
    const o = await oracle()
    const machineId = o.store.hostMachine!.id
    const path = '/abs/origin-before-write'
    const originUrl = 'https://example.test/team/project.git'
    const asked: boolean[] = []
    const settingsNudge = async () =>
      (await o.store.machineNudges.ofMachines([machineId])).find(
        (row) => row.topic === MACHINE_SETTINGS_NUDGE,
      )?.version ?? 0
    const nudgedBefore = await settingsNudge()
    const scan = vi
      .spyOn(o.reg.modules.machineQueries, 'ask')
      .mockImplementation(async (_kind, _mid, request) => {
        const { roots } = request as { roots: string[] }
        asked.push(spanOpen())
        return {
          repositories: roots.map((path) => ({
            path,
            originUrl,
            kind: 'repository',
            worktrees: [],
          })),
          diagnostics: [],
        }
      })
    const insert = vi.spyOn(o.store.repos, 'addRepo')
    const input = command === 'repos.add' ? { path, machineId } : { paths: [path], machineId }
    const reply = await submit(o, envelope(command, input, `m-origin-${command}`))
    expect(reply.outcome).toBe('applied')
    expect(asked).toEqual([false])
    // The changed registered repositories reach the daemon from a nudge row the write raised
    // (POD-8196): the process holding the machine's link sends them.
    expect(await settingsNudge()).toBeGreaterThan(nudgedBefore)
    expect(scan).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'checkout.scan' }),
      machineId,
      { roots: [path], includeHome: false, maxDepth: 0 },
      undefined,
    )
    expect(insert).toHaveBeenCalledWith(path, machineId, originUrl, undefined)
    expect(
      (await o.store.repos.listRepos(machineId)).find((repo) => repo.path === path)?.originUrl,
    ).toBe(originUrl)
  })

  it('the kept routes are adapters onto submit, as the tRPC transport', async () => {
    const o = await oracle()
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    const rows = await o.call.machines.revoke({ id: OFFLINE })
    expect(rows.find((m) => m.id === OFFLINE)?.revokedAt).toEqual(expect.any(String))
    expect(entry).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'machines.revoke', version: 1 }),
      expect.anything(),
      'trpc',
    )
    const mutationId = entry.mock.calls[0]![0].mutationId
    expect((await rowsOf(o, mutationId)).length).toBeGreaterThan(0)
  })

  it('the routes no shipped client calls are deleted; the rest are still served', () => {
    const machines = routerRecord('machines')
    for (const name of FLEET_SUBMIT_ONLY) {
      expect(machines[name.split('.')[1]!], name).toBeUndefined()
    }
    for (const key of ['transferOwnership', 'adopt', 'supersede', 'revoke']) {
      expect(machines[key], key).toBeDefined()
    }
    const repos = routerRecord('repos')
    for (const key of ['add', 'addMany', 'remove', 'setPrefix', 'setDefaultParentBranch']) {
      expect(repos[key], key).toBeDefined()
    }
  })
})

describe('the target check is the fleet gate, before the handler', () => {
  it('a member who cannot see the machine is refused as if it were absent, and nothing runs', async () => {
    const o = await oracle()
    const user = await member(o)
    const rename = vi.spyOn(o.reg.services.machines, 'renameMachine')
    const { reply } = await submitAs(
      o,
      user,
      envelope(
        'records.machine.edit',
        { id: OFFLINE, patch: { name: 'nope' } },
        'm-fleet-refused-1',
      ),
    )
    // The gate's own words, the ones a never-paired id gets (no existence oracle).
    expect(reply).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found', message: expect.any(String) },
    })
    const absent = await submitAs(
      o,
      user,
      envelope(
        'records.machine.edit',
        { id: 'm-never-paired', patch: { name: 'nope' } },
        'm-fleet-refused-2',
      ),
    )
    expect(absent.reply).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found' },
    })
    expect(rename).not.toHaveBeenCalled()
  })

  it('a member holding `manage` may rename; once the grant is revoked a replay is refused', async () => {
    const o = await oracle()
    const user = await member(o)
    await grantManage(o, OFFLINE, user)
    const rename = vi.spyOn(o.reg.services.machines, 'renameMachine')
    const env = envelope(
      'records.machine.edit',
      { id: OFFLINE, patch: { name: 'by-member' } },
      'm-fleet-grant-1',
    )

    // `action: write` with the `member` floor: the coarse check admits the
    // member, and the machine verb decides the row.
    expect((await submitAs(o, user, env)).reply).toMatchObject({ outcome: 'applied' })
    await o.store.grants.remove('machine', OFFLINE, user, 'manage')
    const replay = await submitAs(o, user, env)
    expect(replay.reply.outcome).toBe('rejected')
    expect(rename).toHaveBeenCalledTimes(1)
  })

  it('a hub-only command is refused on a server that does not run the hub role', async () => {
    const o = await oracle()
    const deps: FleetSyncDeps = {
      modules: () => o.reg.modules,
      machines: () => o.reg.services.machines,
      roleOf: async (user) => await o.store.users.roleOf(user),
      repos: () => {
        throw new Error('not asked')
      },
      store: () => o.store,
      servesHub: () => false,
    }
    const operator = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')
    const target = await fleetTarget(deps, 'machines.revoke', { id: OFFLINE }, operator)
    expect(isTargetRefused(target) && target.syncWriteRefused.kind).toBe('target-not-found')
    // A core command is still served there.
    const core = await fleetTarget(
      deps,
      'repos.remove',
      { path: '/abs/none', machineId: o.store.hostMachine!.id },
      operator,
    )
    expect(isTargetRefused(core)).toBe(false)
  })
})

describe('work outside the database runs once after the commit, never after a rollback', () => {
  // POD-8188: a rename is rows only, in any process. No listener of this process's bus follows
  // a rename (the telemetry count and the inventory logins do not change), so none is told.
  it('rename: a rollback leaves no record, a commit leaves one, and no bus work follows', async () => {
    const o = await oracle()
    const heard: unknown[] = []
    o.reg.bus.on('machine.metadataChanged', (e) => heard.push(e))
    const rename = (name: string, mutationId: string) =>
      envelope('records.machine.edit', { id: OFFLINE, patch: { name } }, mutationId)

    failAfter(o, 'renameMachine')
    await expect(submit(o, rename('rolled-back', 'm-fleet-rb-1'))).rejects.toThrow(
      'forced rollback',
    )
    await settle()
    expect(heard).toEqual([])
    expect((await o.store.machines.getMachine(OFFLINE))?.name).not.toBe('rolled-back')
    // The record's change rolled back with the row (POD-6644).
    expect(await rowsOf(o, 'm-fleet-rb-1')).toEqual([])

    vi.restoreAllMocks()
    await submit(o, rename('committed', 'm-fleet-rb-2'))
    await settle()
    expect(heard).toEqual([])
    expect((await o.store.machines.getMachine(OFFLINE))?.name).toBe('committed')
    // The machine record's change carries the command's provenance.
    expect((await rowsOf(o, 'm-fleet-rb-2')).some((row) => row.entity === 'machine')).toBe(true)
  })

  it('revoke: the machine is retired once after the commit, not after a rollback', async () => {
    const o = await oracle()
    const retire = vi.spyOn(o.reg.modules.machines, 'retireIncarnation')

    failAfter(o, 'revokeMachine')
    await expect(
      submit(o, envelope('machines.revoke', { id: OFFLINE }, 'm-fleet-rv-1')),
    ).rejects.toThrow('forced rollback')
    await settle()
    expect(retire).not.toHaveBeenCalled()
    expect((await o.store.machines.getMachine(OFFLINE))?.revokedAt).toBeNull()

    vi.restoreAllMocks()
    const retireAgain = vi.spyOn(o.reg.modules.machines, 'retireIncarnation')
    await submit(o, envelope('machines.revoke', { id: OFFLINE }, 'm-fleet-rv-2'))
    await settle()
    expect(retireAgain).toHaveBeenCalledTimes(1)
    expect(retireAgain).toHaveBeenCalledWith(OFFLINE)
    expect((await o.store.machines.getMachine(OFFLINE))?.revokedAt).toEqual(expect.any(String))
  })

  it('setUpdateChannel: the release feed is asked once after the commit, not after a rollback', async () => {
    const o = await oracle()
    const refresh = vi.spyOn(o.reg.modules.updates.targets, 'refreshTarget').mockResolvedValue(true)

    failAfter(o, 'setUpdateChannel')
    await expect(
      submit(
        o,
        envelope(
          'records.machine.edit',
          { id: OFFLINE, patch: { updateChannelOverride: 'edge' } },
          'm-fleet-ch-1',
        ),
      ),
    ).rejects.toThrow('forced rollback')
    await settle()
    expect(refresh).not.toHaveBeenCalled()

    vi.restoreAllMocks()
    const refreshAgain = vi
      .spyOn(o.reg.modules.updates.targets, 'refreshTarget')
      .mockResolvedValue(true)
    await submit(
      o,
      envelope(
        'records.machine.edit',
        { id: OFFLINE, patch: { updateChannelOverride: 'edge' } },
        'm-fleet-ch-2',
      ),
    )
    await settle()
    expect(refreshAgain).toHaveBeenCalledTimes(1)
  })

  it('setDefaultParentBranch asks the machine before the unit of work; a missing branch refuses', async () => {
    const o = await oracle()
    const host = o.store.hostMachine!.id
    await o.store.repos.addRepo('/abs/branches-6417', host)
    const store = vi.spyOn(o.store.repos, 'setRepoDefaultParentBranch')
    const asked: boolean[] = []
    vi.mocked(o.reg.modules.machineQueries.ask).mockImplementation(
      async (kind, _machineId, request) => {
        if (kind.kind === 'checkout.scan') return { repositories: [], diagnostics: [] }
        const input = request as { args?: { ref?: string } }
        asked.push(spanOpen())
        return { ok: input.args?.ref !== 'refs/heads/missing', output: '' }
      },
    )

    const refused = await submit(
      o,
      envelope(
        'repos.setDefaultParentBranch',
        { path: '/abs/branches-6417', branch: 'missing', machineId: host },
        'm-fleet-br-1',
      ),
    )
    // A missing branch is a NOT_FOUND refusal (POD-7617, 91bf0fe178), which the write answers
    // as target-not-found.
    expect(refused).toMatchObject({ outcome: 'rejected', refusal: { kind: 'target-not-found' } })
    expect(store).not.toHaveBeenCalled()

    await expectAppliedOnPath(
      o,
      envelope(
        'repos.setDefaultParentBranch',
        { path: '/abs/branches-6417', branch: 'main', machineId: host },
        'm-fleet-br-2',
      ),
      { writes: true },
    )
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.every((open) => !open)).toBe(true)
    expect(store).toHaveBeenCalledTimes(1)
  })
})

describe('the folder picker and apply-update are effect records', () => {
  it('createFolder, createRepo and renameFolder create their records and answer their old shapes', async () => {
    const o = await oracle()
    const host = o.store.hostMachine!.id
    const created: string[] = []
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    const answer = async <T>(kind: string, call: () => Promise<T>, path: string): Promise<T> => {
      const pending = call()
      let id: string | undefined
      await vi.waitFor(async () => {
        id = (await o.store.machineCommands.openOfKind(host, kind))[0]?.id
        expect(id).toBeDefined()
      })
      created.push(kind)
      await endCommandAsMachine(o.store, id!, { state: 'succeeded', result: { path } })
      return await pending
    }
    expect(
      await answer(
        FOLDER_CREATE_KIND,
        () => o.call.repos.createFolder({ machineId: host, parentPath: '/abs/f', name: 'new' }),
        '/abs/f/new',
      ),
    ).toEqual({ path: '/abs/f/new' })
    expect(
      (
        await answer(
          REPO_CREATE_KIND,
          () => o.call.repos.createRepo({ machineId: host, parentPath: '/abs/f', name: 'repo' }),
          '/abs/f/repo',
        )
      ).path,
    ).toBe('/abs/f/repo')
    expect(
      await answer(
        FOLDER_RENAME_KIND,
        () =>
          o.call.repos.renameFolder({
            machineId: host,
            parentPath: '/abs/f',
            currentName: 'new',
            name: 'renamed',
          }),
        '/abs/f/renamed',
      ),
    ).toEqual({ path: '/abs/f/renamed' })

    expect(created).toEqual([FOLDER_CREATE_KIND, REPO_CREATE_KIND, FOLDER_RENAME_KIND])
    const kinds = entry.mock.calls
      .filter(([env]) => env.command === 'effects.create')
      .map(([env]) => (env.input as { kind: string }).kind)
    expect(kinds).toEqual([FOLDER_CREATE_KIND, REPO_CREATE_KIND, FOLDER_RENAME_KIND])
    // The new repository was registered by its record.
    expect(await o.store.repos.listRepoPaths(host)).toContain('/abs/f/repo')
  })

  it('a rename of a registered folder fails from its record with the old precondition', async () => {
    const o = await oracle()
    const host = o.store.hostMachine!.id
    await o.store.repos.addRepo('/abs/g/kept', host)
    const before = await o.store.machineCommands.openOfKind(host, FOLDER_RENAME_KIND)
    const error = await o.call.repos
      .renameFolder({ machineId: host, parentPath: '/abs/g', currentName: 'kept', name: 'moved' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TRPCError)
    expect((error as TRPCError).code).toBe('PRECONDITION_FAILED')
    expect((error as TRPCError).message).toContain('is registered in Podium')
    expect(await o.store.machineCommands.openOfKind(host, FOLDER_RENAME_KIND)).toEqual(before)
  })

  it('applyUpdate is a machine.update record: the feed and the grant run from it, outside the unit', async () => {
    const o = await oracle()
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    const inSpan: boolean[] = []
    vi.spyOn(o.reg.modules.updates.targets, 'refreshTarget').mockImplementation(async () => {
      inSpan.push(spanOpen())
      return true
    })
    const grant = vi
      .spyOn(o.reg.modules.updates, 'authorizeMachine')
      .mockImplementation((async () => {
        inSpan.push(spanOpen())
        return { result: 'offline' }
      }) as never)

    const answer = await o.call.machines.applyUpdate({ id: OFFLINE })
    expect(answer.outcome).toEqual({ result: 'offline' })
    expect(grant).toHaveBeenCalledTimes(1)
    expect(inSpan).toEqual([false, false])
    expect(
      entry.mock.calls
        .filter(([env]) => env.command === 'effects.create')
        .map(([env]) => (env.input as { kind: string }).kind),
    ).toEqual([MACHINE_UPDATE_KIND])
  })
})

describe('cloud and the repository refresh are plain commands', () => {
  it('a cloud write is refused below its floor and answers the disabled provider honestly', async () => {
    const o = await oracle()
    const error = await o.call.cloud.stop({ id: 'rt-1' }).catch((e: unknown) => e)
    // No cloud provider on this deployment: a precondition, not a 500.
    expect((error as TRPCError).code).toBe('PRECONDITION_FAILED')
  })

  it("refreshRepos answers its scans' diagnostics through the plain entry, no machine list", async () => {
    const o = await oracle()
    const entry = vi.spyOn(o.reg.modules.syncWrite, 'submitDetailed')
    const answer = await o.call.discovery.refreshRepos()
    expect(Array.isArray(answer.diagnostics)).toBe(true)
    expect(answer).not.toHaveProperty('machines')
    expect(answer).not.toHaveProperty('repositories')
    expect(entry).not.toHaveBeenCalled()
  })
})
