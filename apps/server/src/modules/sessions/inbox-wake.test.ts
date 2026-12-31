/** The queued row and its saved wake have one commit, on either store engine (POD-7919). */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asUserId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { spanOpen } from '../../store/executor/executor'
import { probeRoundTrips, probeStatements } from '../../store/executor/statement-probe'
import {
  type EffectOnceCase,
  expectEffectOnceAcrossRestart,
  expectEffectOnceTwice,
} from '../../test-support/effect-once'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import {
  QUEUED_WAKE_ROW,
  QUEUED_WAKE_SCENARIO,
  QUEUED_WAKE_SCENARIOS,
  QUEUED_WAKE_SESSION,
  queuedWakeDeps,
  queuedWakeState,
  queueWake,
  seedQueuedWake,
} from '../../test-support/queued-wake'
import { seedRows } from '../../test-support/seed-rows'
import { deliverCommandsSent } from '../../test-support/session-deliver'
import { completeRun, nextRunCommand } from '../../test-support/session-run'
import {
  expectArmed,
  expectConstantStatements,
  quietBackgroundWork,
  type StatementPin,
  settledCommand,
  tallyOf,
} from '../../test-support/statement-count'
import { SYSTEM_INBOX_PRINCIPAL } from './inbox'
import { disposeOracles, makeOracle, waitFor } from './oracle-support'

const MACHINE = asMachineId('queued-wake-machine')
const instances: Instance[] = []
type Instance = Awaited<ReturnType<typeof open>>

async function open(file = ':memory:') {
  const store = await openTestStore(file, MACHINE)
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the queued-wake fixture needs an administrator')
  await store.machines.upsertMachine({
    id: MACHINE,
    name: 'Queued wake fixture',
    hostname: 'queued-wake-machine',
    tokenHash: 'queued-wake-token',
    ownerUserId: asUserId(owner.id),
    assignment: { server: false, agentExecution: true },
  })
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  await quietBackgroundWork(registry)
  return { store, registry }
}
async function close({ store, registry }: Instance) {
  await registry.dispose()
  await store.close()
}
async function fixture() {
  const instance = await open()
  instances.push(instance)
  await seedQueuedWake(instance.registry, MACHINE)
  return instance
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await disposeOracles()
  for (const instance of instances.splice(0)) await close(instance)
})

async function savedWakeCase(): Promise<EffectOnceCase<Instance>> {
  const file = join(mkdtempSync(join(tmpdir(), 'podium-queued-wake-')), 'podium.db')
  const seeded = await open(file)
  await seedQueuedWake(seeded.registry, MACHINE)
  await close(seeded)
  return {
    open: async (fault) => {
      const instance = await open(file)
      // Only arm transactions reached through the actual enqueue-with-wake
      // port; admission's earlier, independent writes are outside this fault.
      const deps = queuedWakeDeps(instance.registry)
      const enqueue = deps.enqueueWithWake
      deps.enqueueWithWake = async (row, principal) => {
        const transact = instance.store.transact.bind(instance.store)
        const faulted = fault.wrap(transact)
        instance.store.transact = async (fn) => await faulted(async () => await fn())
        try {
          return await enqueue(row, principal)
        } finally {
          instance.store.transact = transact
        }
      }
      return instance
    },
    trigger: async ({ registry }) => await queueWake(registry),
    count: async ({ registry }) => {
      const scenario = QUEUED_WAKE_SCENARIOS[QUEUED_WAKE_SCENARIO]
      if (!scenario) throw new Error('the queued-wake scenario is missing')
      return await scenario.count(registry)
    },
    close,
  }
}

describe('saved wake transaction', () => {
  it('the same message queued twice has one row and one open run', async () => {
    await expectEffectOnceTwice(await savedWakeCase())
  })

  it('a rollback followed by two new registries saves the row and wake once', async () => {
    await expectEffectOnceAcrossRestart(await savedWakeCase())
  })

  it.each([
    'before the run',
    'after the run',
  ] as const)('a throw %s rolls back the queued row and command; the same send then succeeds', async (when) => {
    const { registry, store } = await fixture()
    const sessions = registry.live.sessions
    const request = sessions.sessionRun.request.bind(sessions.sessionRun)
    const failure = new Error('injected run failure')
    vi.spyOn(sessions.sessionRun, 'request').mockImplementationOnce(async (input) => {
      expect((await store.sync.listQueuedMessages(QUEUED_WAKE_SESSION)).length).toBe(1)
      if (when === 'after the run') await request(input)
      throw failure
    })
    await expect(queueWake(registry)).rejects.toBe(failure)
    expect(await queuedWakeState(registry)).toMatchObject({ queued: [], runs: [], alarms: [] })
    await queueWake(registry)
    const saved = await queuedWakeState(registry)
    expect(saved.queued).toHaveLength(1)
    expect(saved.runs).toHaveLength(1)
  })

  it('authorization runs before the transaction, and the run broadcast follows its commit', async () => {
    const { registry } = await fixture()
    const sessions = registry.live.sessions
    const authorize = sessions.authorizeQueuedInputAtApply.bind(sessions)
    vi.spyOn(sessions, 'authorizeQueuedInputAtApply').mockImplementation(async (input) => {
      expect(spanOpen()).toBe(false)
      return await authorize(input)
    })
    const broadcastSpans: boolean[] = []
    vi.spyOn(sessions, 'broadcastSessions').mockImplementation(() => {
      broadcastSpans.push(spanOpen())
    })
    await queueWake(registry)
    expect(broadcastSpans.length).toBeGreaterThan(0)
    expect(broadcastSpans).not.toContain(true)
  })

  it('a run refusal keeps the row and raises one alarm for repeated sends', async () => {
    const { registry } = await fixture()
    vi.spyOn(registry.live.sessions.sessionRun, 'request').mockResolvedValue({
      ok: false,
      reason: 'credential refused',
    })
    await queueWake(registry)
    await queueWake(registry)
    const saved = await queuedWakeState(registry)
    expect(saved.queued).toHaveLength(1)
    expect(saved.runs).toHaveLength(0)
    expect(saved.alarms).toHaveLength(1)
    expect(
      await registry.sessionStore.notificationFacts.hasActive(
        `message.attention:${QUEUED_WAKE_ROW}`,
        'wake did not happen (credential refused); message stays queued',
        new Date().toISOString(),
      ),
    ).toBe(true)
  })

  it('a refused wake keeps the row and alarms once; an explicit resume forwards it', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    await quietBackgroundWork(o.reg)
    await seedQueuedWake(o.reg, o.machineId)
    const authorization = vi
      .spyOn(o.reg.live.sessions, 'authorizeQueuedInputAtApply')
      .mockResolvedValue({ ok: false, reason: 'delegation revoked' })
    await queueWake(o.reg)
    await queueWake(o.reg)
    const saved = await queuedWakeState(o.reg)
    expect(saved.queued).toHaveLength(1)
    expect(saved.runs).toHaveLength(0)
    expect(saved.alarms).toHaveLength(1)
    authorization.mockRestore()
    await o.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: QUEUED_WAKE_SESSION })
    await completeRun(
      o.reg,
      o.machineId,
      o.daemon,
      await nextRunCommand(o.daemon, QUEUED_WAKE_SESSION),
    )
    // The resumed inbox hands the row on as a `session.deliver` command (POD-8062).
    await waitFor(
      async () => deliverCommandsSent(o.daemon, QUEUED_WAKE_SESSION).length > 0,
      'the resumed inbox to forward',
    )
    expect(deliverCommandsSent(o.daemon, QUEUED_WAKE_SESSION)[0]?.body).toMatchObject({
      sessionId: QUEUED_WAKE_SESSION,
      rowId: QUEUED_WAKE_ROW,
    })
  })

  it('a session that starts meanwhile gets no command and its forward pass runs', async () => {
    const { registry, store } = await fixture()
    const sessions = registry.live.sessions
    vi.spyOn(sessions, 'authorizeQueuedInputAtApply').mockImplementation(async () => {
      const session = sessions.sessions.get(QUEUED_WAKE_SESSION)
      if (!session) throw new Error('the queueing session must be resident')
      // The wake decision reads the row (POD-8158), as a real start writes it.
      await seedRows(store, () =>
        store.sessions.updateColumns(fixtureWriteScope(), QUEUED_WAKE_SESSION, { status: 'live' }),
      )
      await registry.sessionFollower.catchUp(QUEUED_WAKE_SESSION)
      return { ok: true }
    })
    const drain = vi.spyOn(sessions.inbox, 'drain').mockResolvedValue()
    await queueWake(registry)
    expect((await queuedWakeState(registry)).runs).toEqual([])
    expect(drain).toHaveBeenCalledWith(QUEUED_WAKE_SESSION)
  })

  it('rehearsal queues text without authorizing or creating a command', async () => {
    const { registry } = await fixture()
    vi.stubEnv('PODIUM_REHEARSAL', '1')
    const authorize = vi.spyOn(registry.live.sessions, 'authorizeQueuedInputAtApply')
    await queueWake(registry)
    const saved = await queuedWakeState(registry)
    expect(saved.queued).toHaveLength(1)
    expect(saved.runs).toHaveLength(0)
    expect(authorize).not.toHaveBeenCalled()
  })
})

function parkedQueuePin(): StatementPin<Instance> {
  return {
    name: 'queue one parked message and save its wake',
    setup: async (size) => {
      const instance = await open()
      await seedQueuedWake(instance.registry, MACHINE)
      // The stopped session's lifecycle has already created a steward reason in
      // normal use. Pin the common case where that deadline and queue retention
      // are covered; missing/parked reasons have their own housekeeping tests.
      await instance.store.events.appendEvent({
        ts: new Date().toISOString(),
        kind: 'test.queued-wake-existing',
        subject: '',
      })
      for (let at = 0; at < size; at++) {
        await instance.store.sync.enqueueMessage({
          id: `existing-${at}`,
          sessionId: QUEUED_WAKE_SESSION,
          text: 'already queued',
          queuedAt: at,
        })
      }
      // Retain the old memory-event request too when this probe runs at the
      // base: its SQL belongs to the same queueing operation's before count.
      const run = instance.registry.live.sessions.sessionRun
      const request = run.request.bind(run)
      const pending: Promise<unknown>[] = []
      vi.spyOn(run, 'request').mockImplementation((input) => {
        const result = request(input)
        pending.push(result)
        return result
      })
      return Object.assign(instance, { pending })
    },
    target: ({ store }) => store,
    run: async (instance) => {
      await settledCommand(async () => await queueWake(instance.registry))
      await Promise.all((instance as Instance & { pending: Promise<unknown>[] }).pending)
      await instance.store.database.effectsSettled()
    },
    check: async (_result, { registry }, size) => {
      const saved = await queuedWakeState(registry)
      expect(saved.queued).toHaveLength(size + 1)
      expect(saved.runs).toHaveLength(1)
    },
    teardown: close,
  }
}

// POD-7955: covered queue/steward deadlines and job-only policy restore the
// whole-operation budgets after retaining the retry upsert (POD-7916): 40/41 -> 37/38.
// Before the run is made, one commit asks whether it must wait for a sandbox or its login, and
// would write that wait (POD-9336): the machine's cloud row, asked three times and read once
// (POD-9527), and the commit's capture mark and drain: 48/49 -> 51/52 (POD-9617).
// Admission and publication still cost 11 on SQLite, 12 on PG.
const PARKED_QUEUE_STATEMENTS = {
  sqlite: 51,
  pg: 52,
  reason: 'The session upsert re-reads its row on Postgres, where SQLite write hints are disabled.',
}

/** Count only the outer write transaction opened by the parked queue port,
 * excluding authorization and the rest of queueText's admission/persistence. */
function heldQueuePin(): StatementPin<Instance> {
  return {
    ...parkedQueuePin(),
    name: 'statements held by the parked queue transaction',
    count: async ({ store, registry }, run) => {
      const deps = queuedWakeDeps(registry)
      const enqueue = deps.enqueueWithWake
      let inPort = false
      let inTransaction = false
      const statements: string[] = []
      deps.enqueueWithWake = async (row, principal) => {
        inPort = true
        try {
          return await enqueue(row, principal)
        } finally {
          inPort = false
        }
      }
      const stopTrips = probeRoundTrips(store.database, (trip) => {
        if (trip.call === 'begin') inTransaction = true
        if (trip.call === 'commit' || trip.call === 'rollback') inTransaction = false
      })
      const stopStatements = probeStatements(store.database, (statement) => {
        if (inPort && inTransaction) statements.push(statement.key)
      })
      try {
        const result = await run()
        const counted = tallyOf(statements)
        console.log(
          `QUEUED-WAKE-TRANSACTION ${JSON.stringify({ engine: testStoreEngine(), statements: counted.statements })}`,
        )
        return { result, ...counted }
      } finally {
        stopTrips()
        stopStatements()
        deps.enqueueWithWake = enqueue
      }
    },
  }
}

// POD-7955: covered queue retention needs no upsert; retain the retry upsert (POD-7916): 24 -> 23.
// The parked queue now saves its durable session.run, including the partition checks,
// command heads and machine nudge, in this transaction. The 40 statements are constant at
// both queue sizes; the whole-operation pin includes admission and publication too.
const HELD_QUEUE_STATEMENTS = 40

it('pins statements held by the queueing transaction', async () => {
  await expectConstantStatements(heldQueuePin(), HELD_QUEUE_STATEMENTS)
})

it('arms the held-transaction pin against a read per queued row', async () => {
  await expectArmed(heldQueuePin(), HELD_QUEUE_STATEMENTS, ({ store }, size) => {
    const repository = store.machineCommands
    const open = repository.openOfKindInPartition.bind(repository)
    const spy = vi
      .spyOn(repository, 'openOfKindInPartition')
      .mockImplementation(async (...args) => {
        for (let at = 0; at < size; at++) await store.sessions.getSession(QUEUED_WAKE_SESSION)
        return await open(...args)
      })
    return () => spy.mockRestore()
  })
})

it('pins the statement count independently of queue length', async () => {
  await expectConstantStatements(parkedQueuePin(), PARKED_QUEUE_STATEMENTS)
})

it('arms the parked statement count against a read per queued row', async () => {
  await expectArmed(parkedQueuePin(), PARKED_QUEUE_STATEMENTS, ({ registry, store }, size) => {
    const enqueue = queuedWakeDeps(registry).enqueueWithWake
    const spy = vi
      .spyOn(queuedWakeDeps(registry), 'enqueueWithWake')
      .mockImplementation(async (row, principal) => {
        for (let at = 0; at < size; at++) await store.sessions.getSession(QUEUED_WAKE_SESSION)
        return await enqueue(row, principal)
      })
    return () => spy.mockRestore()
  })
})

it.skipIf(testStoreEngine() !== 'sqlite')(
  'measures the SQLite queued-wake transaction from BEGIN IMMEDIATE through COMMIT',
  async () => {
    const instance = await open(
      join(mkdtempSync(join(tmpdir(), 'podium-wake-timing-')), 'podium.db'),
    )
    instances.push(instance)
    const { registry, store } = instance
    await seedQueuedWake(registry, MACHINE)
    const deps = queuedWakeDeps(registry)
    const held: number[] = []
    const database = store.database.db
    const exec = database.exec.bind(database)
    let began: number | undefined
    const timing = vi.spyOn(database, 'exec').mockImplementation((sql) => {
      const result = exec(sql)
      if (sql === 'BEGIN IMMEDIATE') began = performance.now()
      if (sql === 'COMMIT' && began !== undefined) {
        held.push(performance.now() - began)
        began = undefined
      }
      return result
    })
    try {
      await registry.live.sessions.residency.withSession(
        QUEUED_WAKE_SESSION,
        'wake-duration',
        async () => {
          for (let at = 0; at < 20; at++) {
            await deps.enqueueWithWake(
              {
                id: `timed-${at}`,
                sessionId: QUEUED_WAKE_SESSION,
                text: 'timed queued text',
                queuedAt: Date.now(),
                inputOrigin: 'controller',
                principal: SYSTEM_INBOX_PRINCIPAL,
                sourceMessageId: null,
                delivery: 'when-ready',
              },
              SYSTEM_INBOX_PRINCIPAL,
            )
          }
        },
      )
    } finally {
      timing.mockRestore()
    }
    expect((await queuedWakeState(registry)).runs).toHaveLength(1)
    expect(held).toHaveLength(20)
    const firstMs = held[0]
    held.sort((a, b) => a - b)
    console.log(
      `QUEUED-WAKE-HOLD ${JSON.stringify({ samples: held.length, firstMs, p50Ms: held[10], p95Ms: held[18], maxMs: held[19] })}`,
    )
  },
)
