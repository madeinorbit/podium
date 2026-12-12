/**
 * Installing, checking and every other harness action as machine commands (POD-8074): a person's
 * `effects.create` stores the record and its command in one unit of work, `manage` decides who
 * may ask, the hand-over checks `manage` again, and the record ends with the command, its reason
 * a name and the machine's words in the result. Over a real registry; the machine is played by
 * the test (`endCommandAsMachine`).
 */
import {
  asMachineId,
  asMutationId,
  firstAdminMemberId,
  mintDeviceId,
  type UserId,
} from '@podium/model'
import { HARNESS_COMMAND_KINDS, type HarnessInstallAction } from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { memberFacts } from '../../store/fixtures/test-support'
import { grantMachineUse } from '../../test-support/host-daemon'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import {
  cancelMachineCommand,
  createMachineCommand,
  effectIdOfCommand,
  expireDueCommands,
  getMachineCommand,
  machineCommandKinds,
} from '../machine-commands'

const COLLEAGUE = 'usr_colleague' as UserId
const ACTIONS = Object.keys(HARNESS_COMMAND_KINDS) as HarnessInstallAction[]

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function makeRegistry() {
  const store = await openTestStore(':memory:')
  const owner = await firstAdminMemberId(store)
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'test-host',
    hostname: 'test-host',
    tokenHash: 'test',
    ownerUserId: owner,
    assignment: { server: true, agentExecution: true },
  })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  return { reg, store, owner, machineId: store.hostMachine!.id }
}
type Reg = Awaited<ReturnType<typeof makeRegistry>>

const submitAs = async (
  r: Reg,
  user: UserId,
  command: string,
  input: unknown,
  role: 'admin' | 'member' = 'admin',
) =>
  await r.reg.services.syncWrite.submit(
    { mutationId: asMutationId(mintDeviceId('mut_')), command, version: 1, input },
    userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, role),
    'trpc',
  )

const ask = async (
  r: Reg,
  action: HarnessInstallAction,
  input: Record<string, unknown> = { harness: 'codex' },
  as: { user: UserId; role: 'admin' | 'member' } = { user: r.owner, role: 'admin' },
) => {
  const id = mintDeviceId('eff_')
  const reply = await submitAs(
    r,
    as.user,
    'effects.create',
    {
      id,
      kind: HARNESS_COMMAND_KINDS[action],
      target: { kind: 'machine', id: r.machineId },
      input,
    },
    as.role,
  )
  return { id, commandId: `effect:${id}`, reply }
}

/** A member with `use` on the host machine and nothing more. */
async function colleagueWithUse(r: Reg): Promise<void> {
  await memberFacts(r.store).create({
    id: COLLEAGUE,
    displayName: 'Colleague',
    role: 'member',
    createdAt: '2026-01-01T00:00:00.000Z',
    disabledAt: null,
  })
  await grantMachineUse(r.store, r.machineId, COLLEAGUE, r.owner)
}

describe('the harness command kinds', () => {
  it('are defined once each by the ledger composition every role builds, checked again for manage', () => {
    for (const action of ACTIONS) {
      const kind = machineCommandKinds.get(HARNESS_COMMAND_KINDS[action])
      expect(kind?.recheck).toBe('manage')
      expect(kind?.status?.view.kind).toBe(HARNESS_COMMAND_KINDS[action])
    }
  })
})

describe('a person’s harness action', () => {
  it('stores the record and its command in one unit of work, partitioned by machine and harness, with no latest start', async () => {
    const r = await makeRegistry()
    const { id, commandId, reply } = await ask(r, 'install')
    expect(reply.outcome).toBe('applied')
    const record = await r.store.effects.get(id)
    expect(record).toMatchObject({
      kind: 'harness.install',
      status: 'pending',
      target: { kind: 'machine', id: r.machineId },
      machineId: r.machineId,
      createdBy: r.owner,
    })
    expect(record?.deadlineAt).toBeUndefined()
    expect(await getMachineCommand(r.store, commandId)).toMatchObject({
      kind: 'harness.install',
      state: 'waiting',
      partition: `harness:${r.machineId}:codex`,
      onBehalfOf: r.owner,
      body: { harness: 'codex' },
    })
  })

  it('carries the confirmed conversations only on a home removal, and refuses one without them', async () => {
    const r = await makeRegistry()
    const refused = await ask(r, 'remove-home')
    expect(refused.reply.outcome).toBe('rejected')
    expect(JSON.stringify(refused.reply)).toMatch(/confirm/)
    expect(await r.store.effects.get(refused.id)).toBeUndefined()
    expect(await getMachineCommand(r.store, refused.commandId)).toBeUndefined()

    const home = await ask(r, 'remove-home', { harness: 'codex', confirmedConversations: ['c1'] })
    expect((await getMachineCommand(r.store, home.commandId))?.body).toEqual({
      harness: 'codex',
      confirmedConversations: ['c1'],
    })
    const other = await ask(r, 'remove', { harness: 'codex', confirmedConversations: ['c1'] })
    expect((await getMachineCommand(r.store, other.commandId))?.body).toEqual({ harness: 'codex' })
  })

  it('8: refuses a member who may use the machine but not manage it, and stores nothing', async () => {
    const r = await makeRegistry()
    await colleagueWithUse(r)
    const { id, commandId, reply } = await ask(
      r,
      'install',
      { harness: 'codex' },
      {
        user: COLLEAGUE,
        role: 'member',
      },
    )
    expect(reply.outcome).toBe('rejected')
    expect(JSON.stringify(reply)).toMatch(/cannot manage agent programs/)
    expect(await r.store.effects.get(id)).toBeUndefined()
    expect(await getMachineCommand(r.store, commandId)).toBeUndefined()
  })

  it('cancels a running install, and refuses the cancel of any other action once it started', async () => {
    const r = await makeRegistry()
    const install = await ask(r, 'install')
    const check = await ask(r, 'check', { harness: 'claude-code' })
    for (const id of [install.commandId, check.commandId]) {
      const row = await r.store.machineCommands.get(id)
      const { epoch } = await r.store.machineCommands.heads(row!.machineId, Date.now())
      await r.store.machineCommands.handOver({
        id,
        afterSeq: row!.seq - 1,
        epoch,
        bodyJson: row!.bodyJson ?? 'null',
        now: Date.now(),
      })
      await r.reg.machineCommands.reportStarted(row!.machineId, { epoch, id })
    }
    expect((await submitAs(r, r.owner, 'effects.cancel', { id: install.id })).outcome).toBe(
      'applied',
    )
    expect((await submitAs(r, r.owner, 'effects.cancel', { id: check.id })).outcome).toBe(
      'rejected',
    )
    expect((await r.store.effects.get(check.id))?.status).toBe('running')
  })
})

describe('the record ends with its command', () => {
  it('succeeded with the result', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await ask(r, 'install')
    await endCommandAsMachine(r.store, commandId, {
      state: 'succeeded',
      result: { outcome: 'installed', version: '0.172.0' },
    })
    expect(await r.store.effects.get(id)).toMatchObject({
      status: 'succeeded',
      result: { outcome: 'installed', version: '0.172.0' },
    })
  })

  it('failed: the reason a declared name, its words, and the machine’s own words kept in the result', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await ask(r, 'install')
    await endCommandAsMachine(r.store, commandId, {
      state: 'failed',
      reason: 'not-installable',
      result: { detail: 'codex 0.172.0 does not run' },
    })
    const record = await r.store.effects.get(id)
    expect(record).toMatchObject({
      status: 'failed',
      error: { code: 'not-installable' },
      result: { detail: 'codex 0.172.0 does not run' },
    })
    expect(record?.error?.message).toMatch(/newer release/)
  })

  it('failed with its own time limit: timed-out', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await ask(r, 'pause')
    await endCommandAsMachine(r.store, commandId, { state: 'failed', reason: 'timed-out' })
    expect((await r.store.effects.get(id))?.error?.code).toBe('timed-out')
  })

  it('a go-back a restart cut off is unknown, and says to look at the installed version', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await ask(r, 'back')
    await endCommandAsMachine(r.store, commandId, {
      state: 'unknown',
      reason: 'interrupted-by-restart',
    })
    const record = await r.store.effects.get(id)
    expect(record?.status).toBe('unknown')
    expect(record?.error?.message).toBe('It may have run. Look at the installed version.')
  })

  it('a remove-changes that could not undo every edit ends failed restore-failed, its list kept', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await ask(r, 'remove-changes')
    const changes = [
      { id: 1, path: '/person/.codex/config.toml', kind: 'toml-array-entry', status: 'restored' },
      { id: 2, path: '/person/.codex/hooks.json', kind: 'hook-handlers', status: 'failed' },
    ]
    await endCommandAsMachine(r.store, commandId, {
      state: 'succeeded',
      result: { outcome: 'changes-removed', changes },
    })
    expect(await r.store.effects.get(id)).toMatchObject({
      status: 'failed',
      error: { code: 'restore-failed' },
      result: { changes },
    })
  })

  it('B: the machine deleted ends a waiting command failed and a handed-over one unknown, without throwing', async () => {
    const r = await makeRegistry()
    const waiting = await ask(r, 'install')
    const started = await ask(r, 'check', { harness: 'claude-code' })
    const row = await r.store.machineCommands.get(started.commandId)
    const { epoch } = await r.store.machineCommands.heads(row!.machineId, Date.now())
    await r.store.machineCommands.handOver({
      id: started.commandId,
      afterSeq: row!.seq - 1,
      epoch,
      bodyJson: row!.bodyJson ?? 'null',
      now: Date.now(),
    })
    await r.reg.machineCommands.onMachineDeleted(r.machineId)
    expect((await r.store.effects.get(waiting.id))?.status).toBe('failed')
    expect((await r.store.effects.get(started.id))?.status).toBe('unknown')
  })

  it('B: an end reported twice changes nothing the second time', async () => {
    const r = await makeRegistry()
    const { id, commandId } = await ask(r, 'resume')
    await endCommandAsMachine(r.store, commandId, {
      state: 'succeeded',
      result: { outcome: 'resumed' },
    })
    const first = await r.store.effects.get(id)
    const row = await r.store.machineCommands.get(commandId)
    const again = await r.store.transact(
      async () =>
        await r.store.machineCommands.endReported(commandId, row!.machineId, {
          state: 'failed',
          reason: 'error',
          resultJson: null,
          now: Date.now(),
        }),
    )
    expect(again).toBeFalsy()
    expect(await r.store.effects.get(id)).toEqual(first)
  })
})

describe('A, B, C: in a role with no SessionRegistry (an api process, the background worker)', () => {
  it('stores each kind with its record, waits with no latest start, and ends from rows alone', async () => {
    const store = await openTestStore(':memory:')
    try {
      const owner = await firstAdminMemberId(store)
      const machineId = asMachineId('machine-elsewhere')
      await store.machines.upsertMachine({
        id: machineId,
        name: 'build-box',
        hostname: 'build-box',
        tokenHash: 'test',
        ownerUserId: owner,
        assignment: { server: false, agentExecution: true },
      })
      // As an api process or the background worker composes its stores: a ledger, no
      // SessionRegistry, no daemon link, no effect runner.
      await testRecordWritingStores(store.database, {
        now: Date.now,
        effectExecutors: { get: () => undefined },
      }).store(store.workspaceId)
      const T = Date.now()
      const ids = new Map<HarnessInstallAction, string>()
      for (const action of ACTIONS) {
        const { command } = await createMachineCommand(
          store,
          {
            kind: HARNESS_COMMAND_KINDS[action],
            machineId,
            partition: `harness:${machineId}:codex`,
            onBehalfOf: owner,
            body:
              action === 'remove-home'
                ? { harness: 'codex', confirmedConversations: [] }
                : { harness: 'codex' },
          },
          { now: T },
        )
        ids.set(action, command.id)
        expect((await store.effects.get(effectIdOfCommand(command.id)!))?.status).toBe('pending')
      }

      // C, before hand-over: no latest start, so the expiry job leaves every one waiting for its
      // machine, however late it runs.
      await store.transact(
        async () => await expireDueCommands(store, 100, { now: () => T + 365 * 86_400_000 }),
      )
      for (const id of ids.values())
        expect((await getMachineCommand(store, id))?.state).toBe('waiting')

      // The machine process's report, applied over the same rows: the record ends with it.
      await endCommandAsMachine(store, ids.get('install')!, {
        state: 'succeeded',
        result: { outcome: 'installed', version: '0.172.0' },
      })
      expect(await store.effects.get(effectIdOfCommand(ids.get('install')!)!)).toMatchObject({
        status: 'succeeded',
        result: { outcome: 'installed', version: '0.172.0' },
      })
      // C, after hand-over: the daemon's own limit ends it `timed-out`.
      await endCommandAsMachine(store, ids.get('check')!, { state: 'failed', reason: 'timed-out' })
      expect((await store.effects.get(effectIdOfCommand(ids.get('check')!)!))?.error?.code).toBe(
        'timed-out',
      )
      // A person's cancel of a waiting command, in this process.
      await cancelMachineCommand(store, ids.get('pause')!)
      expect((await store.effects.get(effectIdOfCommand(ids.get('pause')!)!))?.status).toBe(
        'cancelled',
      )
      // B: the same end again changes nothing and throws nothing.
      const before = await store.effects.get(effectIdOfCommand(ids.get('install')!)!)
      const row = await store.machineCommands.get(ids.get('install')!)
      const again = await store.transact(
        async () =>
          await store.machineCommands.endReported(row!.id, machineId, {
            state: 'failed',
            reason: 'error',
            resultJson: null,
            now: T,
          }),
      )
      expect(again).toBeFalsy()
      expect(await store.effects.get(effectIdOfCommand(ids.get('install')!)!)).toEqual(before)
    } finally {
      await store.close()
    }
  })
})
