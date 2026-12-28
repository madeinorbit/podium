/**
 * Machine commands on the server (POD-7688): creation, the hand-over, the daemon's mark and
 * epochs, reports, cancel, expiry, deletion and the sweep (two background jobs since POD-7291),
 * over a real store on both engines.
 * The daemon is played by the test: it states marks and sends reports, and reads the frames the
 * service sends to a machine whose socket is "here".
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { asMachineId, firstAdminMemberId, type MachineId, type UserId } from '@podium/model'
import type {
  ControlMessage,
  MachineCommandKind,
  MachineCommandMessage,
} from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { clientRefusalCode } from '../../client-refusal'
import type { SessionStore } from '../../store'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { countStatements, expectConstantStatements } from '../../test-support/statement-count'
import {
  configureWorkspaceRates,
  DEFAULT_WORKSPACE_RATES,
  resetWorkspaceRates,
  WorkspaceRateLimiter,
} from '../../workspace-rates'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import { MachineNudges } from '../machine-nudges'
import {
  cancelMachineCommand,
  createMachineCommand,
  getMachineCommand,
  MACHINE_COMMAND_BACKLOG_MAX,
  MACHINE_COMMAND_PARTITION_BACKLOG_MAX,
  MACHINE_COMMAND_RETENTION_MS,
  MachineCommandRefusedError,
} from './commands'
import {
  createMachineCommandKinds,
  type MachineCommandKinds,
  type MachineCommandView,
  PrepareLater,
  recheckVerbOf,
} from './kinds'
import { judgeMark, MachineCommandService } from './service'
import { defineMachineCommandSweepJobs } from './sweep-job-kinds'
import { MACHINE_COMMAND_EXPIRE_JOB, MACHINE_COMMAND_PURGE_JOB } from './sweep-jobs'

const M1 = asMachineId('machine-one')
const M2 = asMachineId('machine-two')
const DB1 = 'db-one'
const START = Date.parse('2026-12-01T10:00:00.000Z')

interface Harness {
  readonly store: SessionStore
  readonly kinds: MachineCommandKinds
  /** The sweep's two job kinds, over this harness's command kinds and clock. */
  readonly jobs: JobKinds
  readonly ended: MachineCommandView[]
  /** Machines whose socket is in this process and accepted machine.commands.v1. */
  readonly links: Set<MachineId>
  readonly frames: Map<MachineId, ControlMessage[]>
  readonly access: Map<UserId, boolean>
  /** Who may manage a machine; absent: yes (POD-8074). */
  readonly manage: Map<UserId, boolean>
  service: MachineCommandService
  nudges: MachineNudges
  clock: number
}

let h: Harness

/**
 * Write turns per key, as `SessionRepository` queues one session's writes: a later writer waits
 * for the earlier one; a write inside a held turn re-enters.
 */
class WriteTurns {
  private readonly tails = new Map<string, Promise<void>>()
  private readonly scope = new AsyncLocalStorage<ReadonlySet<string>>()
  run<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const held = this.scope.getStore()
    const queued = keys.filter((key) => !held?.has(key))
    if (queued.length === 0) return fn()
    const inside = new Set([...(held ?? []), ...keys])
    const run = Promise.all(queued.map((key) => this.tails.get(key))).then(() =>
      this.scope.run(inside, fn),
    )
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    for (const key of queued) this.tails.set(key, settled)
    return run
  }
}

/** A server process: its nudges and its command service. */
const newService = (
  holdWrites?: WriteTurns,
  kinds: MachineCommandKinds = h.kinds,
): MachineCommandService => {
  h.nudges = new MachineNudges({ store: h.store, connectedHere: () => [...h.links], poll: false })
  h.nudges.start()
  const service = new MachineCommandService({
    store: h.store,
    nudges: h.nudges,
    kinds,
    send: (machineId, message) => {
      if (!h.links.has(machineId)) return false
      const list = h.frames.get(machineId) ?? []
      list.push(message)
      h.frames.set(machineId, list)
      return true
    },
    linkSupports: (machineId) => h.links.has(machineId),
    mayUseMachine: async (member) => h.access.get(member) !== false,
    mayManageMachine: async (member) => h.manage.get(member) !== false,
    ...(holdWrites ? { holdWrites: (keys, fn) => holdWrites.run(keys, fn) } : {}),
    now: () => h.clock,
    prepareLaterMs: 20,
  })
  service.start()
  return service
}

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  for (const id of [M1, M2]) {
    await store.machines.upsertMachine({
      id,
      name: id,
      hostname: id,
      tokenHash: `token-${id}`,
      ownerUserId: firstAdminMemberId(),
    })
  }
  const kinds = createMachineCommandKinds()
  kinds.define({ kind: 'test.probe', schema: z.object({ n: z.number() }), recheck: true })
  kinds.define({ kind: 'harness.pause', schema: z.object({ n: z.number() }), recheck: 'manage' })
  const jobs = createJobKinds()
  h = {
    store,
    kinds,
    jobs,
    ended: [],
    links: new Set(),
    frames: new Map(),
    access: new Map(),
    manage: new Map(),
    service: undefined as unknown as MachineCommandService,
    nudges: undefined as unknown as MachineNudges,
    clock: START,
  }
  defineMachineCommandSweepJobs(jobs, { kinds, now: () => h.clock })
  kinds.onEnded('test.probe', async (command) => {
    h.ended.push(command)
  })
  h.service = newService()
})

/** The process stops: its service and its nudges. */
const stopService = async (): Promise<void> => {
  await h.service.close()
  await h.nudges.close()
}

afterEach(async () => {
  await stopService()
  await h.store.close()
})

const create = (id: string, machineId: MachineId = M1, extra: Record<string, unknown> = {}) =>
  createMachineCommand(
    h.store,
    { id, machineId, kind: 'test.probe', partition: 'session:s1', body: { n: 1 }, ...extra },
    { kinds: h.kinds, now: h.clock },
  )

/** Let wake-ups, hand-overs and their sends finish. */
const flush = async (): Promise<void> => {
  for (let round = 0; round < 3; round++) {
    await h.store.database.wakeUps.settled()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await h.nudges.settled()
    await h.service.settled()
  }
}

const framesOf = (machineId: MachineId): ControlMessage[] => h.frames.get(machineId) ?? []

/** The sweep: both of its jobs, run now (a background worker runs them when they are due). */
const sweep = async (): Promise<void> => {
  for (const job of [MACHINE_COMMAND_EXPIRE_JOB, MACHINE_COMMAND_PURGE_JOB]) {
    await runJobNow(h.store.database, h.jobs, { kind: job.kind, workspace: h.store.workspaceId })
  }
}

/** The job row of the sweep's `job` in this workspace, as stored. */
const sweepJob = (job: { kind: string }) =>
  h.store.database.jobs.get(h.store.workspaceId, job.kind, '')

/**
 * Wait until `machineId` has received a frame. A nudge travels as the wake-up: an event in the
 * same turn on SQLite, a NOTIFY that reaches the listener connection a little later on Postgres.
 */
const framesArrive = async (machineId: MachineId): Promise<void> => {
  const until = Date.now() + 5000
  while (framesOf(machineId).length === 0 && Date.now() < until) {
    await flush()
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
  await flush()
}
const commandsSent = (machineId: MachineId) =>
  framesOf(machineId).filter((m): m is MachineCommandMessage => m.type === 'machineCommand')
const clearFrames = (): void => h.frames.clear()

/** The daemon states its mark on a socket of this process. */
const mark = async (
  machineId: MachineId,
  markValue: number,
  opts: { epoch?: number; databaseId?: string } = {},
): Promise<void> => {
  h.links.add(machineId)
  await h.service.onCommandsReceived(machineId, {
    type: 'machineCommandsReceived',
    databaseId: opts.databaseId ?? DB1,
    epoch: opts.epoch ?? 0,
    mark: markValue,
  })
  await flush()
}

const result = (
  machineId: MachineId,
  id: string,
  state: 'succeeded' | 'failed' | 'cancelled' | 'skipped' | 'unknown',
  opts: { epoch?: number; result?: unknown } = {},
) =>
  // As the machine report mechanism applies a `machineCommandResult` report (POD-7725).
  h.service.reportResult(machineId, {
    epoch: opts.epoch ?? 0,
    id,
    state,
    ...(opts.result !== undefined ? { result: opts.result } : {}),
  })

const stateOf = async (id: string) => (await getMachineCommand(h.store, id))?.state

describe('creating a machine command', () => {
  it('returns the existing command for an id it has, and numbers each machine without gaps', async () => {
    const first = await create('effect:a')
    const again = await create('effect:a')
    expect(again.created).toBe(false)
    expect(again.command).toMatchObject({ id: 'effect:a', seq: 1, state: 'waiting' })
    expect((await create('effect:b')).command.seq).toBe(2)
    expect((await create('effect:c', M2)).command.seq).toBe(1)
    expect(first.created).toBe(true)
  })

  it('exists exactly when the caller’s transaction commits', async () => {
    await expect(
      h.store.transact(async () => {
        await create('effect:rolled-back')
        throw new Error('the feature’s own write failed')
      }),
    ).rejects.toThrow('the feature’s own write failed')
    expect(await getMachineCommand(h.store, 'effect:rolled-back')).toBeUndefined()
    expect((await create('effect:next')).command.seq).toBe(1)
  })

  it('refuses a body over 64 KB and an unknown machine', async () => {
    await expect(
      create('big', M1, { body: { n: 1, pad: 'x'.repeat(70_000) } }),
    ).rejects.toMatchObject({ refusal: 'body-too-large' })
    await expect(create('nowhere', asMachineId('machine-unknown'))).rejects.toMatchObject({
      refusal: 'machine-unknown',
    })
  })
})

describe('the backlog (POD-7907)', () => {
  const limits = { machine: 6, partition: 2 }
  /** The statements of one creation, the backlog check included. */
  const CREATE_STATEMENTS = 6
  const createIn = (
    id: string,
    partition: string,
    machineId: MachineId = M1,
    kind: MachineCommandKind = 'test.probe',
  ) =>
    createMachineCommand(
      h.store,
      { id, machineId, kind, partition, body: { n: 1 } },
      { kinds: h.kinds, now: h.clock, backlog: limits },
    )

  it('allows about eight waiting commands for each session of a 588-session machine', () => {
    expect(MACHINE_COMMAND_BACKLOG_MAX).toBeGreaterThanOrEqual(8 * 588)
    expect(MACHINE_COMMAND_PARTITION_BACKLOG_MAX).toBe(16)
  })

  it('refuses a full partition without touching the backlog of the machine’s other partitions', async () => {
    await createIn('a1', 'session:a')
    await createIn('a2', 'session:a')
    const refused = await createIn('a3', 'session:a').catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(MachineCommandRefusedError)
    expect(refused).toMatchObject({ refusal: 'partition-backlog-full' })
    expect((await createIn('b1', 'session:b')).created).toBe(true)
    // The same partition on another machine is that machine's.
    expect((await createIn('a1-elsewhere', 'session:a', M2)).created).toBe(true)
  })

  it('refuses a full machine across partitions; another machine’s backlog is its own', async () => {
    for (let i = 0; i < limits.machine; i++) await createIn(`c${i}`, `session:s${i}`)
    const refused = await createIn('one-too-many', 'session:fresh').catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(MachineCommandRefusedError)
    expect(refused).toMatchObject({ refusal: 'machine-backlog-full' })
    expect((await createIn('elsewhere', 'session:fresh', M2)).created).toBe(true)
  })

  it('counts only waiting commands: one handed over and received frees its place', async () => {
    await createIn('a1', 'session:a')
    await createIn('a2', 'session:a')
    h.links.add(M1)
    await mark(M1, 0)
    await flush()
    expect(commandsSent(M1).map((c) => c.id)).toEqual(['a1', 'a2'])
    await mark(M1, 2)
    expect((await createIn('a3', 'session:a')).created).toBe(true)
  })

  it('never refuses a kind declared neverRefusedForBacklog, which still counts as waiting', async () => {
    // The harness's own registry: a stand-in for a stop kind, with the test's body.
    h.kinds.define({
      kind: 'session.park',
      schema: z.object({ n: z.number() }),
      neverRefusedForBacklog: true,
    })
    await createIn('a1', 'session:a')
    await createIn('a2', 'session:a')
    expect((await createIn('stop-a', 'session:a', M1, 'session.park')).created).toBe(true)
    for (let i = 0; i < limits.machine; i++) {
      await createIn(`stop-${i}`, `session:s${i}`, M1, 'session.park')
    }
    await expect(createIn('probe', 'session:fresh')).rejects.toMatchObject({
      refusal: 'machine-backlog-full',
    })
  })

  // POD-7907: the backlog check is one statement, as the single count before it was, so a
  // create and a wake run the same number of statements as before (+0); it does not grow with
  // the machine's waiting commands, and a stop kind, which is not checked, runs one fewer.
  it('creating a command runs a fixed number of statements at 5 and 200 waiting', async () => {
    h.kinds.define({
      kind: 'session.park',
      schema: z.object({ n: z.number() }),
      neverRefusedForBacklog: true,
    })
    // The real caps (5000 a machine, 16 a partition): 200 waiting fit.
    const createReal = (id: string, partition: string, kind: MachineCommandKind = 'test.probe') =>
      createMachineCommand(
        h.store,
        { id, machineId: M1, kind, partition, body: { n: 1 } },
        { kinds: h.kinds, now: h.clock },
      )
    await expectConstantStatements(
      {
        name: 'create a machine command over a backlog',
        setup: async (size) => {
          for (let i = 0; i < size; i++) await createReal(`b${size}-${i}`, `session:b${size}-${i}`)
          return { size }
        },
        target: () => h.store,
        run: async ({ size }) => await createReal(`new-${size}`, `session:b${size}-0`),
        check: (result) => expect(result).toMatchObject({ created: true }),
      },
      CREATE_STATEMENTS,
    )
    const capped = await countStatements(h.store, () => createReal('capped', 'session:c'))
    const exempt = await countStatements(h.store, () =>
      createReal('exempt', 'session:e', 'session.park'),
    )
    expect(capped.statements).toBe(CREATE_STATEMENTS)
    expect(exempt.statements).toBe(CREATE_STATEMENTS - 1)
  })

  it('hands over no more than 64 beyond the daemon’s mark', async () => {
    for (let i = 0; i < 70; i++) {
      await createMachineCommand(
        h.store,
        {
          id: `w${i}`,
          machineId: M1,
          kind: 'test.probe',
          partition: `session:w${i}`,
          body: { n: 1 },
        },
        { kinds: h.kinds, now: h.clock },
      )
    }
    h.links.add(M1)
    await mark(M1, 0)
    expect(commandsSent(M1)).toHaveLength(64)
    expect(commandsSent(M1).map((c) => c.seq)).toEqual(Array.from({ length: 64 }, (_, i) => i + 1))
  })
})

describe("the workspace's creation rate (POD-8459)", () => {
  afterEach(() => resetWorkspaceRates())
  const createIn = (id: string, kind: MachineCommandKind = 'test.probe') =>
    createMachineCommand(
      h.store,
      { id, machineId: M1, kind, partition: `session:${id}`, body: { n: 1 } },
      { kinds: h.kinds, now: h.clock },
    )

  it('refuses workspace-rate-limited (429) past the rate; an existing id and a stop kind pass', async () => {
    let now = 0
    // 1 a second: a burst of 4.
    const limiter = new WorkspaceRateLimiter({
      rates: { ...DEFAULT_WORKSPACE_RATES, machineCommands: 1 },
      now: () => now,
    })
    configureWorkspaceRates(limiter)
    for (let i = 0; i < 4; i++) expect((await createIn(`r${i}`)).created).toBe(true)
    const refused = await createIn('r4').catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(MachineCommandRefusedError)
    expect(refused).toMatchObject({ refusal: 'workspace-rate-limited' })
    expect(clientRefusalCode(refused)).toBe('TOO_MANY_REQUESTS')
    expect(await h.store.machineCommands.get('r4')).toBeFalsy()
    // The same id again is no creation: it is returned, not refused.
    expect((await createIn('r0')).created).toBe(false)
    // A kind that stops work is never refused for the rate.
    h.kinds.define({
      kind: 'session.park',
      schema: z.object({ n: z.number() }),
      neverRefusedForBacklog: true,
    })
    expect((await createIn('stop', 'session.park')).created).toBe(true)
    expect(limiter.refused.machineCommands).toBe(1)
    now = 1_000
    expect((await createIn('r5')).created).toBe(true)
  })

  it('other refusals keep their own code', () => {
    expect(
      clientRefusalCode(new MachineCommandRefusedError('machine-backlog-full', 'full')),
    ).toBeUndefined()
  })
})

describe('the hand-over', () => {
  it('sends a command created while the machine is offline when it connects, in order', async () => {
    await create('c1')
    await create('c2')
    await flush()
    expect(framesOf(M1)).toEqual([])
    await mark(M1, 0)
    expect(commandsSent(M1).map((c) => [c.seq, c.after, c.id])).toEqual([
      [1, 0, 'c1'],
      [2, 1, 'c2'],
    ])
    expect(await stateOf('c1')).toBe('waiting')
    await mark(M1, 2)
    expect(await stateOf('c1')).toBe('received')
    expect(await stateOf('c2')).toBe('received')
  })

  it('sends a command created while the machine is online at once, through the wake-up', async () => {
    await mark(M1, 0)
    clearFrames()
    await create('c1')
    await framesArrive(M1)
    expect(commandsSent(M1).map((c) => c.id)).toEqual(['c1'])
  })

  it('reads the nudge counters on a nudge, never on an ordinary write', async () => {
    await mark(M1, 0)
    // Complete a real signal round trip before counting: Postgres's initial
    // LISTEN also wakes nudges, and settled() waits for sends, not receipt.
    clearFrames()
    await create('ready')
    await framesArrive(M1)
    await result(M1, 'ready', 'succeeded')
    clearFrames()
    const reads = vi.spyOn(h.store.machineNudges, 'ofMachines')
    // An ordinary synced write. Its wake-up reaches this process's log listeners...
    let logWakeUps = 0
    const stop = h.store.database.wakeUps.subscribe(h.store.workspaceId, () => {
      logWakeUps++
    })
    try {
      const before = logWakeUps
      await h.store.transact(async () => {
        await h.store.sync.appendChanges(
          [{ entity: 'agentProfile', entityId: 'p1', op: 'upsert', payload: '{}' }],
          Date.now(),
        )
      })
      await vi.waitFor(() => expect(logWakeUps).toBeGreaterThan(before), {
        timeout: 5_000,
        interval: 10,
      })
      await flush()
      // ...and the nudge hub, which holds a connected machine, reads nothing.
      expect(reads).not.toHaveBeenCalled()
    } finally {
      stop()
    }
    // A nudge is what makes it read.
    await create('c1')
    await framesArrive(M1)
    expect(reads).toHaveBeenCalled()
    expect(commandsSent(M1).map((c) => c.id)).toEqual(['c1'])
  })

  it('expires a command past start_by instead of sending it, at the hand-over and in the sweep', async () => {
    await create('late', M1, { startBy: START + 1000 })
    await create('also-late', M2, { startBy: START + 1000 })
    await create('in-time', M1, { startBy: START + 60_000 })
    h.clock = START + 5000
    await mark(M1, 0)
    expect(commandsSent(M1).map((c) => c.id)).toEqual(['in-time'])
    expect(await getMachineCommand(h.store, 'late')).toMatchObject({
      state: 'expired',
      reason: 'start-by-passed',
    })
    await sweep()
    expect(await stateOf('also-late')).toBe('expired')
    expect(h.ended.map((c) => c.id).sort()).toEqual(['also-late', 'late'])
  })

  it('ends a recheck command whose member lost the machine as failed with access-ended, unsent', async () => {
    const member = 'user-gone' as UserId
    await create('c1', M1, { onBehalfOf: member })
    h.access.set(member, false)
    await mark(M1, 0)
    expect(commandsSent(M1)).toEqual([])
    expect(await getMachineCommand(h.store, 'c1')).toMatchObject({
      state: 'failed',
      reason: 'access-ended',
    })
  })

  it('rechecks the verb a kind names: lost manage ends a manage kind, a use kind still goes (POD-8074)', async () => {
    const member = 'user-demoted' as UserId
    await create('uses', M1, { onBehalfOf: member })
    await create('manages', M1, {
      onBehalfOf: member,
      kind: 'harness.pause',
      partition: 'harness:m:x',
    })
    h.manage.set(member, false)
    await mark(M1, 0)
    expect(commandsSent(M1).map((c) => c.id)).toEqual(['uses'])
    expect(await getMachineCommand(h.store, 'manages')).toMatchObject({
      state: 'failed',
      reason: 'access-ended',
    })
  })

  it('reads recheck true as the use verb, and no recheck as none', () => {
    expect(recheckVerbOf(true)).toBe('use')
    expect(recheckVerbOf('manage')).toBe('manage')
    expect(recheckVerbOf(false)).toBeUndefined()
    expect(recheckVerbOf(undefined)).toBeUndefined()
  })

  it('gives a machine only its own commands', async () => {
    await create('for-one', M1)
    await create('for-two', M2)
    await mark(M1, 0)
    await mark(M2, 0)
    expect(commandsSent(M1).map((c) => c.id)).toEqual(['for-one'])
    expect(commandsSent(M2).map((c) => c.id)).toEqual(['for-two'])
    // A report from one machine cannot move another machine's command.
    await result(M2, 'for-one', 'succeeded')
    expect(await stateOf('for-one')).toBe('waiting')
  })

  it('sends nothing to a daemon without the capability', async () => {
    await create('c1')
    await h.service.onCommandsReceived(M1, {
      type: 'machineCommandsReceived',
      databaseId: DB1,
      epoch: 0,
      mark: 0,
    })
    await flush()
    expect(framesOf(M1)).toEqual([])
    await h.store.machines.setMachineBuild(M1, {}, ['machine.queries.v1'], new Date().toISOString())
    expect(await h.service.machineSupportsCommands(M1)).toBe(false)
    await h.store.machines.setMachineBuild(
      M1,
      {},
      ['machine.queries.v1', 'machine.commands.v1'],
      new Date().toISOString(),
    )
    expect(await h.service.machineSupportsCommands(M1)).toBe(true)
  })

  it('takes a kind’s write turns before its transaction: a write queued on them cannot deadlock it (POD-7759)', async () => {
    const turns = new WriteTurns()
    // A kind of its own whose prepare writes through the session's turn.
    const kinds = createMachineCommandKinds()
    await stopService()
    h.service = newService(turns, kinds)
    const order: string[] = []
    let entered!: () => void
    const inPrepare = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    kinds.define({
      kind: 'test.probe',
      schema: z.object({ s: z.string() }),
      writeTurns: (body) => [(body as { s: string }).s],
      // As a run's hand-over writes its session: through that session's write turn.
      prepare: async (command) => {
        entered()
        await gate
        await turns.run(['s1'], async () => {
          order.push('prepare')
        })
        return command.body
      },
    })
    await createMachineCommand(
      h.store,
      { id: 't1', machineId: M1, kind: 'test.probe', partition: 'session:s1', body: { s: 's1' } },
      { kinds, now: h.clock },
    )
    h.links.add(M1)
    const marked = h.service.onCommandsReceived(M1, {
      type: 'machineCommandsReceived',
      databaseId: DB1,
      epoch: 0,
      mark: 0,
    })
    await inPrepare
    // Another write to the session, queued while the hand-over prepares: it needs the lease.
    const sibling = turns.run(['s1'], () =>
      h.store.transact(async () => {
        await h.store.machineNudges.raise(M2, 'test', h.clock)
        order.push('sibling')
      }),
    )
    release()
    const done = Promise.all([marked, sibling]).then(() => 'done' as const)
    const stuck = new Promise<'stuck'>((resolve) => setTimeout(() => resolve('stuck'), 3000))
    expect(await Promise.race([done, stuck])).toBe('done')
    await flush()
    expect(order).toEqual(['prepare', 'sibling'])
    expect(commandsSent(M1).map((c) => c.id)).toEqual(['t1'])
  })

  it('a command that cannot be prepared now keeps its place, and is tried again by itself (POD-9295)', async () => {
    const kinds = createMachineCommandKinds()
    await stopService()
    h.service = newService(undefined, kinds)
    let readable = false
    const asked: string[] = []
    kinds.define({
      kind: 'test.probe',
      schema: z.object({ n: z.number() }),
      prepare: async (command) => {
        asked.push(command.id)
        if (!readable) throw new PrepareLater()
        return command.body
      },
    })
    for (const id of ['first', 'second'])
      await createMachineCommand(
        h.store,
        { id, machineId: M1, kind: 'test.probe', partition: `session:${id}`, body: { n: 1 } },
        { kinds, now: h.clock },
      )
    await mark(M1, 0)
    expect(commandsSent(M1)).toEqual([])
    expect(await stateOf('first')).toBe('waiting')
    // The second was not asked about: the numbers go out in order. How often the first was is
    // open: the mark, the nudge of its creation and the retry each hand over.
    expect(new Set(asked)).toEqual(new Set(['first']))
    readable = true
    await framesArrive(M1)
    expect(commandsSent(M1).map((c) => c.id)).toEqual(['first', 'second'])
    // Until the first went out, only the first was asked about; then the second, once.
    expect(asked.indexOf('second')).toBe(asked.length - 1)
  })

  it('sends everything above the mark again when the daemon states the same mark: a gap', async () => {
    await create('c1')
    await create('c2')
    await mark(M1, 0)
    clearFrames()
    await mark(M1, 0)
    expect(commandsSent(M1).map((c) => c.id)).toEqual(['c1', 'c2'])
    clearFrames()
    await mark(M1, 1)
    expect(commandsSent(M1)).toEqual([])
  })
})

describe('two consecutive builds (POD-8484)', () => {
  it("a kind of the next build waits for the process that knows it, in order; the next build's body fields pass", async () => {
    const next = createMachineCommandKinds()
    next.define({ kind: 'test.probe', schema: z.object({ n: z.number() }), recheck: true })
    const nextKind = 'test.next' as MachineCommandKind
    next.define({ kind: nextKind, schema: z.object({ n: z.number() }) })
    // The next build creates its new kind, then an old kind with a field this build lacks.
    await createMachineCommand(
      h.store,
      { id: 'c1', machineId: M1, kind: nextKind, partition: 'session:s1', body: { n: 1 } },
      { kinds: next, now: h.clock },
    )
    await create('c2', M1, { body: { n: 2, addedLater: true } })
    // This build cannot create the next build's kind: a typed refusal.
    const refused = await createMachineCommand(
      h.store,
      { id: 'c3', machineId: M1, kind: nextKind, partition: 'session:s2', body: { n: 3 } },
      { kinds: h.kinds, now: h.clock },
    ).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(MachineCommandRefusedError)
    expect(refused).toMatchObject({ refusal: 'unknown-kind' })
    // This build's process holds the socket: nothing goes from the unknown kind on.
    await mark(M1, 0)
    expect(commandsSent(M1)).toEqual([])
    expect(await stateOf('c1')).toBe('waiting')
    // The next build's process takes the socket: both go, in order, the added field kept.
    await stopService()
    clearFrames()
    h.service = newService(undefined, next)
    await mark(M1, 0)
    expect(commandsSent(M1).map((c) => [c.id, c.kind, c.body])).toEqual([
      ['c1', 'test.next', { n: 1 }],
      ['c2', 'test.probe', { n: 2, addedLater: true }],
    ])
  })
})

describe('reports', () => {
  it('applies a start and a result once and runs the end handler once, sending nothing back', async () => {
    await create('c1')
    await mark(M1, 0)
    await mark(M1, 1)
    clearFrames()
    await h.service.reportStarted(M1, { epoch: 0, id: 'c1' })
    expect(await stateOf('c1')).toBe('running')
    await result(M1, 'c1', 'succeeded', { result: { echo: 1 } })
    await result(M1, 'c1', 'failed')
    expect(await getMachineCommand(h.store, 'c1')).toMatchObject({
      state: 'succeeded',
      result: { echo: 1 },
    })
    expect(h.ended.map((c) => [c.id, c.state])).toEqual([['c1', 'succeeded']])
    // The machine report mechanism answers for the reports (POD-7725); this service sends none.
    expect(framesOf(M1)).toEqual([])
  })

  it('gives the same result after a server restart: nothing is held in memory', async () => {
    await create('c1')
    await mark(M1, 0)
    await stopService()
    // A new process: no link, no memory. The daemon reconnects and states its mark.
    h.links.clear()
    clearFrames()
    h.service = newService()
    await mark(M1, 1)
    expect(commandsSent(M1)).toEqual([])
    expect(await stateOf('c1')).toBe('received')
    await result(M1, 'c1', 'succeeded')
    await stopService()
    h.service = newService()
    await result(M1, 'c1', 'failed')
    expect(await stateOf('c1')).toBe('succeeded')
    expect(h.ended).toHaveLength(1)
  })
})

describe('epochs', () => {
  it('starts a new epoch for a replaced daemon database and never sends the old commands again', async () => {
    await create('c1')
    await create('c2')
    await mark(M1, 0)
    await mark(M1, 1)
    clearFrames()
    // The disk was replaced: an empty database with a new id.
    await mark(M1, 0, { databaseId: 'db-two' })
    expect(framesOf(M1)).toEqual([{ type: 'machineCommandsResume', epoch: 1, after: 2 }])
    expect(await getMachineCommand(h.store, 'c1')).toMatchObject({
      state: 'unknown',
      reason: 'daemon-history-replaced',
    })
    expect(await stateOf('c2')).toBe('unknown')
    // New commands continue after `offered`, in the new epoch.
    clearFrames()
    await create('c3')
    await mark(M1, 2, { epoch: 1, databaseId: 'db-two' })
    expect(commandsSent(M1).map((c) => [c.seq, c.after, c.epoch, c.id])).toEqual([[3, 2, 1, 'c3']])
    // Anything of the old epoch afterwards changes nothing (its report is still saved).
    await result(M1, 'c1', 'succeeded', { epoch: 0 })
    expect(await stateOf('c1')).toBe('unknown')
    clearFrames()
    await mark(M1, 1, { epoch: 0, databaseId: 'db-two' })
    expect(framesOf(M1)).toEqual([])
  })

  it('starts a new epoch for a database restored to an older state', async () => {
    await create('c1')
    await create('c2')
    await mark(M1, 0)
    await mark(M1, 2)
    clearFrames()
    await mark(M1, 1)
    expect(framesOf(M1)[0]).toEqual({ type: 'machineCommandsResume', epoch: 1, after: 2 })
    expect(await stateOf('c2')).toBe('unknown')
  })

  it('judges marks by database id, epoch and the numbers it holds', () => {
    const heads = { epoch: 2, received: 5, offered: 8, databaseId: 'd' }
    expect(judgeMark(heads, { databaseId: 'd', epoch: 2, mark: 6 }).kind).toBe('accepted')
    expect(judgeMark(heads, { databaseId: 'd', epoch: 1, mark: 6 }).kind).toBe('refused')
    expect(judgeMark(heads, { databaseId: 'e', epoch: 1, mark: 6 }).kind).toBe('refused')
    expect(judgeMark(heads, { databaseId: 'e', epoch: 0, mark: 0 }).kind).toBe('new-epoch')
    expect(judgeMark(heads, { databaseId: 'd', epoch: 2, mark: 4 }).kind).toBe('new-epoch')
    expect(judgeMark(heads, { databaseId: 'd', epoch: 2, mark: 9 }).kind).toBe('new-epoch')
    expect(judgeMark(heads, { databaseId: 'd', epoch: 3, mark: 6 }).kind).toBe('new-epoch')
  })
})

describe('cancel', () => {
  it('cancels a waiting command at once and leaves an ended one as it is', async () => {
    await create('c1')
    expect(await cancelMachineCommand(h.store, 'c1', { kinds: h.kinds })).toMatchObject({
      state: 'cancelled',
    })
    await mark(M1, 0)
    expect(commandsSent(M1)).toEqual([])
    expect(await cancelMachineCommand(h.store, 'c1', { kinds: h.kinds })).toMatchObject({
      state: 'cancelled',
    })
  })

  it('sends the cancel of a handed-over command at once and again after every connect', async () => {
    await create('c1')
    await mark(M1, 0)
    clearFrames()
    await cancelMachineCommand(h.store, 'c1', { kinds: h.kinds })
    await framesArrive(M1)
    expect(framesOf(M1)).toEqual([{ type: 'machineCommandCancel', id: 'c1' }])
    expect(await getMachineCommand(h.store, 'c1')).toMatchObject({
      state: 'waiting',
      cancelRequested: true,
    })
    // The link drops; the request survives a server restart and goes out after the connect.
    await stopService()
    h.links.clear()
    clearFrames()
    h.service = newService()
    await mark(M1, 1)
    expect(framesOf(M1)).toEqual([{ type: 'machineCommandCancel', id: 'c1' }])
    await result(M1, 'c1', 'cancelled')
    expect(await stateOf('c1')).toBe('cancelled')
    clearFrames()
    await mark(M1, 1)
    expect(framesOf(M1)).toEqual([])
  })
})

describe('a deleted machine and the sweep', () => {
  it('fails waiting commands and makes handed-over ones unknown', async () => {
    await create('sent')
    await mark(M1, 0)
    // The machine goes offline before the second command, so that one is never handed over.
    h.links.clear()
    h.service.onDisconnected(M1)
    await create('waiting')
    await flush()
    await h.store.transact(async () => await h.service.onMachineDeleted(M1))
    expect(await getMachineCommand(h.store, 'waiting')).toMatchObject({
      state: 'failed',
      reason: 'machine-deleted',
    })
    expect(await getMachineCommand(h.store, 'sent')).toMatchObject({
      state: 'unknown',
      reason: 'machine-deleted',
    })
  })

  it('removes ended commands after the retention time', async () => {
    await create('old')
    await create('new')
    await cancelMachineCommand(h.store, 'old', { kinds: h.kinds, now: START })
    await cancelMachineCommand(h.store, 'new', {
      kinds: h.kinds,
      now: START + MACHINE_COMMAND_RETENTION_MS,
    })
    h.clock = START + MACHINE_COMMAND_RETENTION_MS + 1
    await sweep()
    expect(await getMachineCommand(h.store, 'old')).toBeUndefined()
    expect(await stateOf('new')).toBe('cancelled')
  })
})

describe('the sweep as jobs (POD-7291)', () => {
  it('keeps no timer in the service', () => {
    expect((h.service as unknown as Record<string, unknown>).sweep).toBeUndefined()
  })

  it('schedules the expiry job by start_by; a run expires, then waits for the next start_by', async () => {
    expect(await sweepJob(MACHINE_COMMAND_EXPIRE_JOB)).toBeUndefined()
    await create('no-deadline')
    expect(await sweepJob(MACHINE_COMMAND_EXPIRE_JOB)).toBeUndefined()
    await create('later', M1, { startBy: START + 60_000 })
    await create('sooner', M2, { startBy: START + 1000 })
    // The earlier due time wins.
    expect(await sweepJob(MACHINE_COMMAND_EXPIRE_JOB)).toMatchObject({ dueAt: START + 1000 })
    h.clock = START + 5000
    await sweep()
    expect(await stateOf('sooner')).toBe('expired')
    expect(await stateOf('later')).toBe('waiting')
    expect(await sweepJob(MACHINE_COMMAND_EXPIRE_JOB)).toMatchObject({
      dueAt: START + 60_000,
      holder: null,
      attempt: 0,
    })
    h.clock = START + 61_000
    await sweep()
    expect(await stateOf('later')).toBe('expired')
    // Nothing is left to expire: the job is gone until the next command with a start_by.
    expect(await sweepJob(MACHINE_COMMAND_EXPIRE_JOB)).toBeUndefined()
  })

  it('schedules the removal job at every end; a run removes, then waits for the oldest left', async () => {
    await create('old')
    await create('new')
    await cancelMachineCommand(h.store, 'old', { kinds: h.kinds, now: START })
    expect(await sweepJob(MACHINE_COMMAND_PURGE_JOB)).toMatchObject({
      dueAt: START + MACHINE_COMMAND_RETENTION_MS,
    })
    await cancelMachineCommand(h.store, 'new', { kinds: h.kinds, now: START + 1000 })
    expect(await sweepJob(MACHINE_COMMAND_PURGE_JOB)).toMatchObject({
      dueAt: START + MACHINE_COMMAND_RETENTION_MS,
    })
    h.clock = START + MACHINE_COMMAND_RETENTION_MS + 1
    await sweep()
    expect(await getMachineCommand(h.store, 'old')).toBeUndefined()
    expect(await sweepJob(MACHINE_COMMAND_PURGE_JOB)).toMatchObject({
      dueAt: START + 1000 + MACHINE_COMMAND_RETENTION_MS,
      holder: null,
    })
    h.clock = START + 1000 + MACHINE_COMMAND_RETENTION_MS + 1
    await sweep()
    expect(await getMachineCommand(h.store, 'new')).toBeUndefined()
    expect(await sweepJob(MACHINE_COMMAND_PURGE_JOB)).toBeUndefined()
  })
})
