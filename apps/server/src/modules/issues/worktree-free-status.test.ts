/**
 * A worktree removal a person sees (POD-8015): every `worktree.free` command has an effect record
 * on its issue, written in the command's transaction and moved with it, and a person may ask for
 * one. Over a real registry; the machine is played by the test (`endCommandAsMachine`).
 */
import {
  asMachineId,
  asMutationId,
  asSessionId,
  firstAdminMemberId,
  type IssueId,
  mintDeviceId,
  type UserId,
} from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { captureLogs } from '../../test-support/capture-logs'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { endCommandAsMachine, openFreeCommands } from '../../test-support/machine-command-end'
import { reportBatchToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import {
  cancelMachineCommand,
  createMachineCommand,
  effectIdOfCommand,
  expireDueCommands,
  getMachineCommand,
} from '../machine-commands'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function makeRegistry(opts: { daemon?: boolean } = {}) {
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
  if (opts.daemon !== false) await attachHostDaemon(reg, () => {})
  await store.repos.addRepo('/r', store.hostMachine!.id, 'git@github.com:example/r.git')
  return { reg, store, owner }
}

type Reg = Awaited<ReturnType<typeof makeRegistry>>

async function issueWithWorktree(r: Reg, slug: string): Promise<{ id: IssueId; wt: string }> {
  const writer = r.reg.services.issues.reports.store.serverWriter
  const issue = await r.reg.services.issues.crud.create(writer, {
    repoPath: '/r',
    title: `Worktree ${slug}`,
    startNow: false,
    // Pinned: with no daemon attached nothing could place the worktree on a machine.
    machineId: r.store.hostMachine!.id,
  })
  const wt = `/r/.worktrees/issue-${slug}`
  await r.reg.services.issues.crud.update(writer, issue.id, {
    worktreePath: wt,
    branch: `issue/${slug}`,
  })
  return { id: issue.id, wt }
}

const setStage = async (r: Reg, id: IssueId, stage: 'done' | 'in_progress') =>
  await r.reg.services.issues.crud.update(r.reg.services.issues.reports.store.serverWriter, id, {
    stage,
  })

const recordOf = async (r: Reg, commandId: string) =>
  await r.store.effects.get(effectIdOfCommand(commandId)!)

/** The one open free, once the close stored it. */
async function theFree(r: Reg): Promise<string> {
  await vi.waitFor(async () => expect(await openFreeCommands(r.store)).toHaveLength(1))
  const [id] = await openFreeCommands(r.store)
  return id!
}

/** The machine takes the command and reports its start, as the service applies it. */
async function startAsMachine(r: Reg, id: string): Promise<void> {
  const row = await r.store.machineCommands.get(id)
  if (!row) throw new Error(`no machine command ${id}`)
  const { epoch } = await r.store.machineCommands.heads(row.machineId, Date.now())
  await r.store.machineCommands.handOver({
    id,
    afterSeq: row.seq - 1,
    epoch,
    bodyJson: row.bodyJson ?? 'null',
    now: Date.now(),
  })
  await r.reg.machineCommands.reportStarted(row.machineId, { epoch, id })
}

const submitAs = async (r: Reg, user: UserId, input: Record<string, unknown>) =>
  await r.reg.services.syncWrite.submit(
    {
      mutationId: asMutationId(mintDeviceId('mut_')),
      command: String(input.command),
      version: 1,
      input: input.input,
    },
    userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'admin'),
    'trpc',
  )

describe('the record of a server-asked free', () => {
  it('A1: is written with the command, moves to running at its start and ends with its result', async () => {
    const r = await makeRegistry()
    const { id: issueId, wt } = await issueWithWorktree(r, 'a1')
    await setStage(r, issueId, 'done')
    const freeId = await theFree(r)
    expect(freeId.startsWith('effect:')).toBe(true)
    expect(await recordOf(r, freeId)).toMatchObject({
      kind: 'worktree.free',
      status: 'pending',
      target: { kind: 'issue', id: issueId },
      machineId: r.store.hostMachine!.id,
      createdBy: null,
    })
    await startAsMachine(r, freeId)
    expect((await recordOf(r, freeId))?.status).toBe('running')
    await endCommandAsMachine(r.store, freeId, {
      state: 'succeeded',
      result: { outcome: 'freed', branch: `issue/a1` },
    })
    expect(await recordOf(r, freeId)).toMatchObject({
      status: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/a1' },
    })
    expect((await r.reg.services.issues.reports.getMeta(issueId))?.worktreePath).toBeNull()
    expect(wt).toContain('a1')
  })

  it('A3: a worktree kept for its changes ends the record failed, with the declared reason and the result', async () => {
    const r = await makeRegistry()
    const { id: issueId, wt } = await issueWithWorktree(r, 'a3')
    await setStage(r, issueId, 'done')
    const freeId = await theFree(r)
    await endCommandAsMachine(r.store, freeId, {
      state: 'succeeded',
      result: { outcome: 'kept-dirty', changes: [' M src/a.ts', '?? notes.md'] },
    })
    const record = await recordOf(r, freeId)
    expect(record).toMatchObject({
      status: 'failed',
      error: { code: 'kept-dirty' },
      result: { outcome: 'kept-dirty', changes: [' M src/a.ts', '?? notes.md'] },
    })
    expect(record?.error?.message).toMatch(/changes/i)
    expect((await r.reg.services.issues.reports.getMeta(issueId))?.worktreePath).toBe(wt)
  })

  it('A2: a reopen cancels a free that waits; the record ends cancelled in that transaction', async () => {
    const r = await makeRegistry({ daemon: false })
    const { id: issueId } = await issueWithWorktree(r, 'a2')
    await setStage(r, issueId, 'done')
    const freeId = await theFree(r)
    await setStage(r, issueId, 'in_progress')
    expect((await getMachineCommand(r.store, freeId))?.state).toBe('cancelled')
    expect((await recordOf(r, freeId))?.status).toBe('cancelled')
  })

  it('A4: a deleted machine ends a waiting free failed and a handed-over one unknown', async () => {
    const r = await makeRegistry({ daemon: false })
    const first = await issueWithWorktree(r, 'a4-one')
    const second = await issueWithWorktree(r, 'a4-two')
    await setStage(r, first.id, 'done')
    await setStage(r, second.id, 'done')
    await vi.waitFor(async () => expect(await openFreeCommands(r.store)).toHaveLength(2))
    const frees = await openFreeCommands(r.store)
    await startAsMachine(r, frees[1]!)
    await r.reg.machineCommands.onMachineDeleted(r.store.hostMachine!.id)
    const statuses = await Promise.all(frees.map(async (id) => (await recordOf(r, id))?.status))
    expect(statuses.sort()).toEqual(['failed', 'unknown'])
  })

  it('a replaced daemon database ends a handed-over free unknown, with its reason', async () => {
    const r = await makeRegistry()
    const { id: issueId } = await issueWithWorktree(r, 'replaced')
    await setStage(r, issueId, 'done')
    const id = await theFree(r)
    const machineId = r.store.hostMachine!.id
    await vi.waitFor(async () =>
      expect((await r.store.machineCommands.get(id))?.sentAt).not.toBeNull(),
    )
    await r.reg.gateway.routeDaemonFrame(machineId, {
      type: 'machineCommandsReceived',
      databaseId: 'a-replaced-daemon-database',
      epoch: 0,
      mark: 0,
    })
    await vi.waitFor(async () => expect((await recordOf(r, id))?.status).toBe('unknown'))
    expect((await recordOf(r, id))?.error?.code).toBe('daemon-history-replaced')
  })

  it('a start and a result in one report batch write one change-log row for the record', async () => {
    const r = await makeRegistry({ daemon: false })
    const { id: issueId } = await issueWithWorktree(r, 'one-batch')
    await setStage(r, issueId, 'done')
    const id = await theFree(r)
    const effectId = effectIdOfCommand(id)!
    const row = await r.store.machineCommands.get(id)
    const { epoch } = await r.store.machineCommands.heads(row!.machineId, Date.now())
    await r.store.machineCommands.handOver({
      id,
      afterSeq: row!.seq - 1,
      epoch,
      bodyJson: row!.bodyJson,
      now: Date.now(),
    })
    const before = await r.store.sync.maxChangeSeq()
    // One batch from the machine: the report service applies it in one transaction.
    await reportBatchToServer(r.reg, row!.machineId, [
      { kind: 'machineCommandStarted', body: { epoch, id } },
      {
        kind: 'machineCommandResult',
        body: { epoch, id, state: 'succeeded', result: { outcome: 'gone' } },
      },
    ])
    expect((await recordOf(r, id))?.status).toBe('succeeded')
    const rows = (await r.store.sync.changesSince(before)).filter(
      (change) => change.entity === 'effect' && change.entityId === effectId,
    )
    expect(rows).toHaveLength(1)
  })

  it('a step report moves the running record; one of another epoch, or after the result, changes nothing (POD-8017)', async () => {
    const r = await makeRegistry({ daemon: false })
    const { id: issueId } = await issueWithWorktree(r, 'steps')
    await setStage(r, issueId, 'done')
    const id = await theFree(r)
    const effectId = effectIdOfCommand(id)!
    const row = await r.store.machineCommands.get(id)
    const { epoch } = await r.store.machineCommands.heads(row!.machineId, Date.now())
    await r.store.machineCommands.handOver({
      id,
      afterSeq: row!.seq - 1,
      epoch,
      bodyJson: row!.bodyJson,
      now: Date.now(),
    })
    await reportBatchToServer(r.reg, row!.machineId, [
      { kind: 'machineCommandStarted', body: { epoch, id } },
    ])
    await reportBatchToServer(r.reg, row!.machineId, [
      { kind: 'machineCommandProgress', body: { epoch, id, stage: 'checking' } },
    ])
    expect(await recordOf(r, id)).toMatchObject({ status: 'running', stage: 'checking' })
    const before = await r.store.sync.maxChangeSeq()
    await reportBatchToServer(r.reg, row!.machineId, [
      { kind: 'machineCommandProgress', body: { epoch: epoch + 1, id, stage: 'removing' } },
    ])
    expect((await recordOf(r, id))?.stage).toBe('checking')
    await reportBatchToServer(r.reg, row!.machineId, [
      {
        kind: 'machineCommandResult',
        body: { epoch, id, state: 'succeeded', result: { outcome: 'gone' } },
      },
      { kind: 'machineCommandProgress', body: { epoch, id, stage: 'removing' } },
    ])
    // The end clears the step; the one after it does not come back.
    const ended = await recordOf(r, id)
    expect(ended?.status).toBe('succeeded')
    expect(ended?.stage).toBeUndefined()
    const rows = (await r.store.sync.changesSince(before)).filter(
      (change) => change.entity === 'effect' && change.entityId === effectId,
    )
    // Only the result's.
    expect(rows).toHaveLength(1)
  })

  it('a machine that connects and leaves without taking the free writes nothing for its record', async () => {
    const r = await makeRegistry({ daemon: false })
    const { id: issueId } = await issueWithWorktree(r, 'offline')
    await setStage(r, issueId, 'done')
    const id = await theFree(r)
    const effectId = effectIdOfCommand(id)!
    const before = await r.store.sync.maxChangeSeq()
    for (let i = 0; i < 3; i++) {
      // A daemon that takes no machine commands: linked, then gone, three times.
      await attachHostDaemon(r.reg, () => {}, { caps: [] })
      await r.reg.gateway.detachDaemon(r.store.hostMachine!.id)
    }
    expect((await recordOf(r, id))?.status).toBe('pending')
    const rows = (await r.store.sync.changesSince(before)).filter(
      (change) => change.entity === 'effect' && change.entityId === effectId,
    )
    expect(rows).toEqual([])
  })

  it('A1: a new free of the issue removes its ended records', async () => {
    const r = await makeRegistry()
    const { id: issueId } = await issueWithWorktree(r, 'supersede')
    await setStage(r, issueId, 'done')
    const first = await theFree(r)
    await endCommandAsMachine(r.store, first, {
      state: 'succeeded',
      result: { outcome: 'in-use' },
    })
    expect((await recordOf(r, first))?.status).toBe('failed')
    await setStage(r, issueId, 'in_progress')
    await setStage(r, issueId, 'done')
    const second = await theFree(r)
    expect(second).not.toBe(first)
    expect((await recordOf(r, first))?.deletedAt).toBeDefined()
    expect((await recordOf(r, second))?.status).toBe('pending')
  })
})

describe('a person’s "Remove worktree"', () => {
  it('A5: stores the record and the command in one unit of work, the record with the person’s id', async () => {
    const r = await makeRegistry({ daemon: false })
    const { id: issueId, wt } = await issueWithWorktree(r, 'a5')
    await setStage(r, issueId, 'done')
    // The close asked already: cancel that one so the person's ask is the open one.
    const asked = await theFree(r)
    await submitAs(r, r.owner, {
      command: 'effects.cancel',
      input: { id: effectIdOfCommand(asked) },
    })
    expect((await recordOf(r, asked))?.status).toBe('cancelled')
    const id = mintDeviceId('eff_')
    const reply = await submitAs(r, r.owner, {
      command: 'effects.create',
      input: { id, kind: 'worktree.free', target: { kind: 'issue', id: issueId }, input: {} },
    })
    expect(reply.outcome).toBe('applied')
    expect(await r.store.effects.get(id)).toMatchObject({
      status: 'pending',
      createdBy: r.owner,
      machineId: r.store.hostMachine!.id,
      input: { issueId, worktreePath: wt },
    })
    expect(await getMachineCommand(r.store, `effect:${id}`)).toMatchObject({ state: 'waiting' })
  })

  it('A5: a refusal says why and stores neither the record nor the command', async () => {
    const r = await makeRegistry({ daemon: false })
    const { id: issueId } = await issueWithWorktree(r, 'refused')
    const id = mintDeviceId('eff_')
    const reply = await submitAs(r, r.owner, {
      command: 'effects.create',
      input: { id, kind: 'worktree.free', target: { kind: 'issue', id: issueId }, input: {} },
    })
    expect(reply.outcome).toBe('rejected')
    expect(JSON.stringify(reply)).toMatch(/Close the issue first/)
    expect(await r.store.effects.get(id)).toBeUndefined()
    expect(await getMachineCommand(r.store, `effect:${id}`)).toBeUndefined()
  })

  it('A2: a cancel of a started removal is refused: it can no longer be cancelled', async () => {
    const r = await makeRegistry({ daemon: false })
    const { id: issueId } = await issueWithWorktree(r, 'started')
    await setStage(r, issueId, 'done')
    const freeId = await theFree(r)
    await startAsMachine(r, freeId)
    const reply = await submitAs(r, r.owner, {
      command: 'effects.cancel',
      input: { id: effectIdOfCommand(freeId) },
    })
    expect(reply.outcome).toBe('rejected')
    expect((await recordOf(r, freeId))?.status).toBe('running')
  })
})

describe('an agent’s "Remove worktree"', () => {
  it('passes the issue-scope check of every agent write: outside its subtree it is refused', async () => {
    const r = await makeRegistry({ daemon: false })
    const writer = r.reg.services.issues.reports.store.serverWriter
    const own = await r.reg.services.issues.crud.create(writer, {
      repoPath: '/r',
      title: 'The agent’s own task',
      startNow: false,
    })
    const { id: issueId } = await issueWithWorktree(r, 'outside')
    await setStage(r, issueId, 'done')
    const asked = await theFree(r)
    await submitAs(r, r.owner, {
      command: 'effects.cancel',
      input: { id: effectIdOfCommand(asked) },
    })
    const agent = {
      kind: 'agent' as const,
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      agentSessionId: asSessionId('agent-session'),
      onBehalfOf: r.owner,
      chain: [],
      capability: {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'worker' as const,
        scope: { kind: 'subtree' as const, rootId: own.id },
        actorUser: r.owner,
        onBehalfOf: r.owner,
      },
    }
    const id = mintDeviceId('eff_')
    const reply = await r.reg.services.syncWrite.submit(
      {
        mutationId: asMutationId(mintDeviceId('mut_')),
        command: 'effects.create',
        version: 1,
        input: { id, kind: 'worktree.free', target: { kind: 'issue', id: issueId }, input: {} },
      },
      agent as never,
      'relay',
    )
    expect(reply.outcome).toBe('rejected')
    expect(await r.store.effects.get(id)).toBeUndefined()
    expect(await getMachineCommand(r.store, `effect:${id}`)).toBeUndefined()
  })
})

describe('in a role with no issue workflow: the background worker, an api process', () => {
  it('ends a removal’s record when it expires or is cancelled there, and asks nothing of the issue', async () => {
    const store = await openTestStore(':memory:')
    const logs = captureLogs()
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
      // As the background worker composes its stores: a ledger, no SessionRegistry, no daemon
      // link, no effect runner.
      await testRecordWritingStores(store.database, {
        now: Date.now,
        effectExecutors: { get: () => undefined },
      }).store(store.workspaceId)
      const T = Date.now()
      const free = async (slug: string, startBy?: number) =>
        (
          await createMachineCommand(
            store,
            {
              kind: 'worktree.free',
              machineId,
              partition: `worktree:/r/.worktrees/issue-${slug}`,
              body: {
                issueId: `iss_${slug}`,
                repoPath: '/r',
                worktreePath: `/r/.worktrees/issue-${slug}`,
                sessionIds: [],
              },
              ...(startBy === undefined ? {} : { startBy }),
            },
            { now: T },
          )
        ).command.id
      const expiring = await free('expiring', T + 1_000)
      const cancelled = await free('cancelled')

      await store.transact(async () => await expireDueCommands(store, 10, { now: () => T + 2_000 }))
      await cancelMachineCommand(store, cancelled)

      expect((await store.effects.get(effectIdOfCommand(expiring)!))?.status).toBe('expired')
      expect((await store.effects.get(effectIdOfCommand(expiring)!))?.error?.code).toBe(
        'start-by-passed',
      )
      expect((await store.effects.get(effectIdOfCommand(cancelled)!))?.status).toBe('cancelled')
      // Neither end changes the issue, so neither needs the issue workflow of a serving process.
      expect(logs.at('warn').map((entry) => entry.msg)).not.toContain(
        'a worktree free ended in a process that cannot apply it',
      )
    } finally {
      logs.restore()
      await store.close()
    }
  })
})

describe('the effect runner', () => {
  it('A7: never runs, expires or recovers a record with a machine target', async () => {
    const r = await makeRegistry({ daemon: false })
    const waiting = await issueWithWorktree(r, 'a7-waiting')
    const started = await issueWithWorktree(r, 'a7-started')
    await setStage(r, waiting.id, 'done')
    await setStage(r, started.id, 'done')
    await vi.waitFor(async () => expect(await openFreeCommands(r.store)).toHaveLength(2))
    const frees = await openFreeCommands(r.store)
    await startAsMachine(r, frees[1]!)
    const { runner } = r.reg.live.effects
    await runner.sweep()
    await runner.idle()
    expect(await Promise.all(frees.map(async (id) => (await recordOf(r, id))?.status))).toEqual([
      'pending',
      'running',
    ])
  })
})
