/** Saved folder commands through effects.create; the machine reports at the durable boundary. */
import {
  asMachineId,
  asMutationId,
  firstAdminMemberId,
  type MachineId,
  mintDeviceId,
} from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import {
  announceEnded,
  commandEndedContext,
  expireDueCommands,
  machineCommandKinds,
} from '../machine-commands'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { FOLDER_START_BY_MS, folderCommandPartition } from './folder-commands'
import { strandedRefusal } from './folder-effects'

afterEach(() => disposeOracles())
const kinds = ['folder.create', 'folder.rename', 'repo.create'] as const
const submit = async (o: Oracle, command: string, input: unknown) =>
  o.reg.services.syncWrite.submit(
    {
      mutationId: asMutationId(mintDeviceId('mut_')),
      command,
      version: 1,
      input,
    },
    userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin'),
    'trpc',
  )
async function create(
  o: Oracle,
  kind: (typeof kinds)[number],
  name = 'new',
  machineId = o.store.hostMachine!.id,
  currentName = 'old',
) {
  const id = mintDeviceId('eff_')
  const reply = await submit(o, 'effects.create', {
    id,
    kind,
    target: { kind: 'machine', id: machineId },
    input: {
      parentPath: '/projects',
      name,
      ...(kind === 'folder.rename' ? { currentName } : {}),
    },
  })
  return { id, commandId: `effect:${id}`, reply }
}

describe('saved folder commands', () => {
  it.each(
    kinds,
  )('%s is a command with a member, path partition and status, without an executor', async (kind) => {
    const o = await makeOracle({ machineCommandMark: false })
    const asked = await create(o, kind)
    expect(asked.reply.outcome).toBe('applied')
    const command = await o.store.machineCommands.get(asked.commandId)
    expect(command).toMatchObject({
      kind,
      onBehalfOf: firstAdminMemberId(),
      partition: `path:${o.store.hostMachine!.id}:/projects`,
    })
    expect(o.reg.live.effects.executors.get(kind)).toBeUndefined()
    await endCommandAsMachine(o.store, asked.commandId, {
      state: 'succeeded',
      result: { path: '/projects/new' },
    })
    expect(await o.store.effects.get(asked.id)).toMatchObject({
      status: 'succeeded',
      result: { path: '/projects/new' },
    })
    expect(
      (await o.store.repos.listRepoPaths(o.store.hostMachine!.id)).includes('/projects/new'),
    ).toBe(kind === 'repo.create')
  })

  it('registers once when a scan raced it, and tolerates the same end twice', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const asked = await create(o, 'repo.create')
    await o.store.repos.addRepo('/projects/new', o.store.hostMachine!.id)
    await endCommandAsMachine(o.store, asked.commandId, {
      state: 'succeeded',
      result: { path: '/projects/new' },
    })
    const row = (await o.store.machineCommands.get(asked.commandId))!
    await o.store.transact(() => announceEnded(commandEndedContext(o.store), [row]))
    expect(
      (await o.store.repos.listRepoPaths(o.store.hostMachine!.id)).filter(
        (p) => p === '/projects/new',
      ),
    ).toHaveLength(1)
    expect(await o.store.effects.get(asked.id)).toMatchObject({
      status: 'succeeded',
      result: { path: '/projects/new', registered: true },
    })
  })

  it.each(
    kinds,
  )('%s accepts an offline machine, expires by the worker at 60 s, and never registers', async (kind) => {
    const o = await makeOracle({ machineCommandMark: false })
    const offline = asMachineId('offline-folders')
    await o.store.machines.upsertMachine({
      id: offline,
      name: 'Offline machine',
      hostname: 'offline-machine',
      tokenHash: 'test',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    const before = Date.now()
    const asked = await create(o, kind, 'new', offline)
    const row = await o.store.machineCommands.get(asked.commandId)
    expect(asked.reply.outcome).toBe('applied')
    expect(row?.state).toBe('waiting')
    expect(row!.startBy).toBeGreaterThanOrEqual(before + FOLDER_START_BY_MS)
    expect(await o.store.effects.get(asked.id)).toMatchObject({
      status: 'pending',
      machineId: row!.machineId,
    })
    await o.store.transact(() => expireDueCommands(o.store, 100, { now: () => row!.startBy! - 1 }))
    expect((await o.store.machineCommands.get(asked.commandId))!.state).toBe('waiting')
    await o.store.transact(() => expireDueCommands(o.store, 100, { now: () => row!.startBy! + 1 }))
    expect(await o.store.effects.get(asked.id)).toMatchObject({
      status: 'expired',
      error: { code: 'start-by-passed' },
    })
    expect(await o.store.repos.listRepoPaths(row!.machineId)).not.toContain('/projects/new')
  })

  it('startBy does not expire a handed-over command; cancellation refuses a running command', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const asked = await create(o, 'folder.create')
    const row = (await o.store.machineCommands.get(asked.commandId))!
    const { epoch } = await o.store.machineCommands.heads(row.machineId, Date.now())
    await o.store.transact(async () => {
      await o.store.machineCommands.handOver({
        id: row.id,
        afterSeq: row.seq - 1,
        epoch,
        bodyJson: row.bodyJson,
        now: Date.now(),
      })
      await o.reg.machineCommands.reportStarted(row.machineId, { id: row.id, epoch })
    })
    await o.store.transact(() => expireDueCommands(o.store, 100, { now: () => row.startBy! + 1 }))
    expect((await o.store.machineCommands.get(row.id))!.state).toBe('running')
    expect((await submit(o, 'effects.cancel', { id: asked.id })).outcome).toBe('rejected')
    expect((await o.store.machineCommands.get(row.id))!.cancelRequested).toBe(false)
  })

  it.each(
    kinds,
  )('%s cancels before hand-over and ends on machine deletion without a registration', async (kind) => {
    const o = await makeOracle({ machineCommandMark: false })
    const asked = await create(o, kind)
    expect((await submit(o, 'effects.cancel', { id: asked.id })).outcome).toBe('applied')
    expect(await o.store.effects.get(asked.id)).toMatchObject({ status: 'cancelled' })
    const waiting = await create(o, kind, 'other')
    await o.store.transact(() => o.reg.machineCommands.onMachineDeleted(o.store.hostMachine!.id))
    expect(await o.store.effects.get(waiting.id)).toMatchObject({
      status: 'failed',
      error: { code: 'machine-deleted' },
    })
    expect(await o.store.repos.listRepoPaths(o.store.hostMachine!.id)).not.toContain(
      '/projects/other',
    )
  })

  it.each([
    { path: '/projects/old', currentName: 'old' },
    { path: '/projects/old/nested', currentName: 'old' },
    { path: '/projects/old', currentName: ' \told\n ' },
    { path: '/projects/old/nested', currentName: ' \told\n ' },
  ])('refuses a rename stranding $path from "$currentName" before any command row exists', async ({
    path,
    currentName,
  }) => {
    const o = await makeOracle({ machineCommandMark: false })
    await o.store.repos.addRepo(path, o.store.hostMachine!.id)
    const asked = await create(o, 'folder.rename', 'new', o.store.hostMachine!.id, currentName)
    expect(asked.reply).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'conflict', message: expect.stringContaining('registered') },
    })
    expect(await o.store.machineCommands.get(asked.commandId)).toBeUndefined()
  })

  it('a registration refusal settles the visible record; a missing flow row does not throw', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const asked = await create(o, 'repo.create')
    await endCommandAsMachine(o.store, asked.commandId, {
      state: 'succeeded',
      result: { path: 'relative/path' },
    })
    expect(await o.store.effects.get(asked.id)).toMatchObject({
      status: 'failed',
      error: { code: 'path-invalid' },
    })
    const handler = machineCommandKinds.get('repo.create')!.status!.ended!
    const { viewOfRow } = await import('../machine-commands')
    const command = viewOfRow((await o.store.machineCommands.get(asked.commandId))!)
    await expect(
      o.store.transact(() =>
        handler({ ...command, id: 'effect:missing' }, commandEndedContext(o.store)),
      ),
    ).resolves.toBeUndefined()
  })

  it('the old routes wait on the saved record and return the machine refusal sentence', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const pending = o.call.repos.createFolder({
      machineId: o.store.hostMachine!.id,
      parentPath: '/projects',
      name: 'new',
    })
    // Attach the rejection before delivering its failure.
    const answer = pending.catch((error: unknown) => error)
    const { vi } = await import('vitest')
    let id: string | undefined
    await vi.waitFor(async () => {
      id = (await o.store.machineCommands.openOfKind(o.store.hostMachine!.id, 'folder.create'))[0]
        ?.id
      expect(id).toBeDefined()
    })
    await endCommandAsMachine(o.store, id!, {
      state: 'failed',
      reason: 'dir-op',
      result: { error: 'Podium cannot write to this folder' },
    })
    expect(await answer).toMatchObject({
      message: 'Podium cannot write to this folder',
      code: 'BAD_REQUEST',
    })
  })
})

describe('folder path guards', () => {
  it.each([
    'old',
    ' \told\n ',
  ])('does not strand siblings with a shared prefix for "%s"', (currentName) =>
    expect(strandedRefusal(['/projects/older'], '/projects', currentName)).toBeUndefined())
  it.each([
    { parentPath: '/projects', path: '/projects/old', message: 'old is registered' },
    { parentPath: '/projects', path: '/projects/old/nested', message: 'old holds a repository' },
    { parentPath: ' \t/projects\n ', path: '/projects/old', message: 'old is registered' },
    {
      parentPath: 'C:\\Users\\person',
      path: 'c:/USERS/person/old/nested',
      message: 'old holds a repository',
    },
  ])('checks the normalized rename source for $path', ({ parentPath, path, message }) => {
    expect(strandedRefusal([path], parentPath, ' \told\n ')).toContain(message)
  })
  it('preserves spaces inside the source name when checking containment', () => {
    expect(strandedRefusal(['/projects/my old/nested'], '/projects', ' my old ')).toContain(
      'my old holds a repository',
    )
    expect(strandedRefusal(['/projects/my older'], '/projects', ' my old ')).toBeUndefined()
  })
  it('handles Windows paths and bounds partitions', () => {
    expect(strandedRefusal(['c:/USERS/person/old/nested'], 'C:\\Users\\person', 'old')).toContain(
      'registered',
    )
    expect(
      folderCommandPartition('machine' as MachineId, '/a'.repeat(1000)).length,
    ).toBeLessThanOrEqual(512)
  })
})
