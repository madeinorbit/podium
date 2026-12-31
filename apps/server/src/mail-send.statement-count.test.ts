// POD-6789: two model-table builds replace the stored-copy comparison; source queue and registry writes publish atomically. Pins measured at both fixture sizes on the agents VM.
/**
 * SENDING MAIL RUNS A FIXED NUMBER OF STATEMENTS [POD-6227, server-data rule
 * 8], whatever the number of sessions on the server or of messages already in
 * the target's mailbox, on both doors a send comes in by:
 * - tRPC `messages.send` (the operator's CLI over HTTP, and the web client's
 *   mail composer), from a person;
 * - the agent relay (`podium mail send` inside an agent session: the daemon
 *   relays the call as an `agentRelayRequest` frame), from a session.
 * Each to a running session and to an issue, and `issues.mailSend` (`podium
 * issue mail send`), which hands an issue's mail to the same send. The send's delivery attempt is
 * part of the measurement (the fixture settles its after-commit work); the flush of
 * queued mail is pinned in modules/messages/delivery-flush.statement-count.test.ts.
 */

import { asSessionId, firstAdminMemberId, type IssueId, type SessionId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import { SessionRegistry } from './live/relay'
import { CONFIRMED_PER_SESSION } from './modules/message-feed/feed'
import type { MessageDeliveryDeps } from './modules/messages/service'
import { sessionPartition } from './modules/sessions/run-command'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionStore } from './store'
import { runAtRoot } from './store/executor/context'
import { spanOpen } from './store/executor/executor'
import { probeStatements } from './store/executor/statement-probe'
import { OPERATOR } from './test-support/capabilities'
import { attachHostDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'
import { requestPartsOf } from './test-support/request-parts'
import { expectConstantRoundTrips } from './test-support/round-trip-count'
import {
  describeGrowth,
  expectArmed,
  expectConstantStatements,
  measureAtSizes,
  quietBackgroundWork,
  type StatementPin,
  type StatementTally,
} from './test-support/statement-count'

type RelayResult = Extract<ControlMessage, { type: 'agentRelayResult' }>

interface Fixture {
  store: SessionStore
  reg: SessionRegistry
  issueId: IssueId
  /** Runs on the issue, in its worktree: the relay's sender. */
  sender: SessionId
  /** Runs on the issue: the target of a session send. */
  target: SessionId
  others: SessionId[]

  call: ReturnType<typeof appRouter.createCaller>
  replies: Map<string, (reply: RelayResult) => void>
  frames: ControlMessage[]
}

async function settle(reg: SessionRegistry): Promise<void> {
  // The adapter answers from rows while delivery may still be running (POD-7808).
  await reg.sessionStore.effectsSettled()
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  await reg.live.sessions.flushBroadcasts()
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

/**
 * Two shells on one issue, `size` other running shells, and `size` messages
 * already sent to the target before the counted send (beyond the message
 * feed's window of recent ones, which a new message then evicts from at both
 * sizes); with `issueMail`, also `size` to the issue.
 */
async function fixture(
  size: number,
  issueMail = true,
  liveLoops = true,
  path = ':memory:',
  targetKind: 'shell' | 'claude-code' = 'shell',
  warmMailbox = true,
): Promise<Fixture> {
  const store = await openTestStore(path)
  const reg = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    liveLoops,
  })
  const replies = new Map<string, (reply: RelayResult) => void>()
  const frames: ControlMessage[] = []
  await attachHostDaemon(
    reg,
    (msg) => {
      frames.push(msg)
      if (msg.type !== 'agentRelayResult') return
      replies.get(msg.requestId)?.(msg)
      replies.delete(msg.requestId)
    },
    { repos: ['/repo'] },
  )
  await quietBackgroundWork(reg)
  const issue = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
    repoPath: '/repo',
    title: 'Mail',
    startNow: false,
  })
  await reg.issues.crud.update(reg.issues.reports.store.serverWriter, issue.id, {
    worktreePath: '/repo/.worktrees/mail',
  })
  const start = async (
    cwd: string,
    issueId?: IssueId,
    agentKind: 'shell' | 'claude-code' = 'shell',
  ): Promise<SessionId> => {
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind,
      cwd,
      ...(issueId ? { issueId } : {}),
    })
    await reg.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: agentKind === 'shell' ? 'sh' : 'claude',
      cwd,
      agentKind,
      geometry: { cols: 80, rows: 24 },
    } as never)
    return sessionId
  }
  const sender = await start('/repo/.worktrees/mail', issue.id)
  const target = await start('/repo/.worktrees/mail', issue.id, targetKind)
  const others: SessionId[] = []
  for (let i = 0; i < size; i++) others.push(await start(`/other/w${i}`))
  const repos = reg.services.repos

  const call = appRouter.createCaller({
    ...requestPartsOf(reg),
    repos,
    capability: OPERATOR,
    principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin'),
  })
  for (let i = 0; i < (warmMailbox ? size + CONFIRMED_PER_SESSION : 0); i++) {
    await call.messages.send({ to: target, body: `earlier ${i}` })
    if (issueMail && i < size)
      await call.messages.send({ to: issue.id, body: `earlier to the issue ${i}` })
  }
  // A shell's queue is typed one row at a time after the sends answered; let
  // it drain, or its tail falls into the counted send at the large size.
  for (let turn = 0; turn < 500; turn++) {
    await settle(reg)
    if (((await store.sync.queuedMessageCounts([target])).get(target) ?? 0) === 0) break
  }
  return {
    store,
    reg,
    issueId: issue.id,
    sender,
    target,
    others,
    call,
    replies,
    frames,
  }
}

let relayed = 0
/** One relayed call from the sender's daemon, answered by the server's reply frame. */
const relay = (
  f: Fixture,
  proc: string,
  input: unknown,
  router = 'messages',
): Promise<RelayResult> => {
  const requestId = `pod6227-${relayed++}`
  return new Promise((resolve) => {
    f.replies.set(requestId, resolve)
    void f.reg.gateway.routeDaemonFrame(f.store.hostMachine!.id, {
      type: 'agentRelayRequest',
      requestId,
      sessionId: asSessionId(f.sender),
      router,
      proc,
      input,
    })
  })
}

const pin = (
  name: string,
  run: (f: Fixture) => Promise<unknown>,
  setup: (size: number) => Promise<Fixture> = fixture,
): StatementPin<Fixture> => ({
  name,
  setup,
  target: (f) => f.store,
  run: async (f) => {
    const sent = await run(f)
    await settle(f.reg)
    return sent
  },
  check: (result) => {
    // A relayed call answers with a result frame; tRPC answers or throws.
    const reply = result as { type?: string; ok?: boolean; error?: unknown } | undefined
    if (reply?.type === 'agentRelayResult') expect(reply.ok, JSON.stringify(reply.error)).toBe(true)
  },
  teardown: async (f) => {
    await f.reg.dispose()
    await f.store.close()
  },
})

/** Plant a read per other session in front of the mail gate, which both doors call. */
const plantPerSession = (f: Fixture): (() => void) => {
  const gate = f.reg.services.messageGate
  const original = gate.dispatch.bind(gate)
  const spy = vi.spyOn(gate, 'dispatch').mockImplementation(async (...args) => {
    for (const other of f.others) await f.store.sessions.getSession(other)
    return await original(...args)
  })
  return () => spy.mockRestore()
}

function expectTransactionRegistryReads(tally: StatementTally): void {
  for (const table of ['repos', 'repo_prefixes']) {
    expect(
      [...tally.byQuery].reduce(
        (total, [query, count]) =>
          total + (query.startsWith('select ') && query.includes(`from "${table}"`) ? count : 0),
        0,
      ),
      // POD-8335: a send should build its session projection in one write unit,
      // sharing the transaction-scoped registry read across all of its writes.
      `${table} reads across the send's transaction units and its projection`,
    ).toBe(1)
  }
}

describe('send transaction admission', () => {
  const send = async (f: Fixture, door: 'tRPC' | 'relay', messageId: string) => {
    const input = { to: f.target, body: 'atomic turn', messageId }
    if (door === 'tRPC') return await f.call.messages.send(input)
    const reply = await relay(f, 'send', input)
    if (!reply.ok) throw new Error(JSON.stringify(reply.error))
    return reply.result
  }

  for (const door of ['tRPC', 'relay'] as const) {
    it.each([
      'shell',
      'claude-code',
    ] as const)(`${door} admits a %s turn with its message and replays it once`, async (kind) => {
      const f = await fixture(0, false, false, ':memory:', kind, false)
      const id = 'msg_00000000-0000-4000-8000-000000008335'
      const enqueue = f.store.sync.enqueueMessage.bind(f.store.sync)
      const admissions: boolean[] = []
      const deps = (f.reg.services.messages as unknown as { deps: MessageDeliveryDeps }).deps
      const byId = deps.sessions.sessionById.bind(deps.sessions)
      const state = vi.spyOn(deps.sessions, 'sessionById').mockImplementation(async (sessionId) => {
        const session = await byId(sessionId)
        return session
          ? {
              ...session,
              agentState: {
                phase: 'working',
                since: new Date().toISOString(),
                nativeSubagentCount: 0,
              },
            }
          : undefined
      })
      const framesBefore = f.frames.length
      const spy = vi.spyOn(f.store.sync, 'enqueueMessage').mockImplementation(async (row) => {
        if (row.id === id) {
          admissions.push(spanOpen())
          expect(await f.store.messages.getMessage(id)).toMatchObject({ deliveredTo: f.target })
          expect(f.frames).toHaveLength(framesBefore)
        }
        return await enqueue(row)
      })
      try {
        const first = await send(f, door, id)
        await send(f, door, id)
        expect(first).toMatchObject({ id, ok: true, queued: true, disposition: 'queued' })
        expect(admissions).toEqual([true])
        const rows = await f.store.sync.listQueuedMessages(f.target)
        expect(rows.filter((row) => row.sourceMessageId === id)).toHaveLength(1)
        const command = await f.store.machineCommands.openOfKindInPartition(
          sessionPartition(f.target),
          'session.deliver',
        )
        expect(command).toBeDefined()
        expect(
          await f.store.events.listEventsSince(0, {
            kinds: ['session.inbox.send'],
            subject: f.target,
          }),
        ).toHaveLength(1)
        expect(
          await f.store.events.listEventsSince(0, { kinds: ['message.receipt'], subject: id }),
        ).toHaveLength(1)
        expect((await f.store.messages.getMessage(id))?.deliveryStatus).toBe('dispatched')
        const next = 'msg_00000000-0000-4000-8000-000000008338'
        await send(f, door, next)
        expect(
          (await f.store.sync.listQueuedMessages(f.target)).map((row) => row.sourceMessageId),
        ).toEqual([id, next])
        expect(JSON.parse(command!.bodyJson)).toMatchObject({ rowId: id })
      } finally {
        state.mockRestore()
        spy.mockRestore()
        await f.reg.dispose()
        await f.store.close()
      }
    })

    it.each([
      'queue',
      'receipt',
    ] as const)(`${door} rolls back a failed %s write`, async (fault) => {
      const f = await fixture(0, false, false, ':memory:', 'shell', false)
      const id = 'msg_00000000-0000-4000-8000-000000008336'
      const enqueue = f.store.sync.enqueueMessage.bind(f.store.sync)
      const append = f.store.events.appendEvent.bind(f.store.events)
      let failed = false
      const queueSpy = vi.spyOn(f.store.sync, 'enqueueMessage').mockImplementation(async (row) => {
        const result = await enqueue(row)
        if (fault === 'queue' && row.id === id) {
          failed = true
          throw new Error('injected queue failure')
        }
        return result
      })
      const receiptSpy = vi
        .spyOn(f.store.events, 'appendEvent')
        .mockImplementation(async (event) => {
          const result = await append(event)
          if (fault === 'receipt' && event.kind === 'message.receipt' && event.subject === id) {
            failed = true
            throw new Error('injected receipt failure')
          }
          return result
        })
      try {
        await expect(send(f, door, id)).rejects.toThrow()
        await settle(f.reg)
        expect(failed).toBe(true)
        expect(await f.store.messages.getMessage(id)).toBeNull()
        expect(
          await f.store.machineCommands.openOfKindInPartition(
            sessionPartition(f.target),
            'session.deliver',
          ),
        ).toBeUndefined()
        expect(
          await f.store.events.listEventsSince(0, {
            kinds: ['session.inbox.send'],
            subject: f.target,
          }),
        ).toEqual([])
        expect((await f.store.sync.listQueuedMessages(f.target)).some((row) => row.id === id)).toBe(
          false,
        )
        expect(
          await f.store.events.listEventsSince(0, { kinds: ['message.receipt'], subject: id }),
        ).toEqual([])
      } finally {
        queueSpy.mockRestore()
        receiptSpy.mockRestore()
        await f.reg.dispose()
        await f.store.close()
      }
    })
  }

  it('prepares machine context after commit and before database admission', async () => {
    const f = await fixture(0, false, false, ':memory:', 'claude-code', false)
    const id = 'msg_00000000-0000-4000-8000-000000008337'
    const deps = (f.reg.services.messages as unknown as { deps: MessageDeliveryDeps }).deps
    const prepared: boolean[] = []
    deps.messageContext!.register({
      source: 'test:external-context',
      prepare: async () => {
        prepared.push(spanOpen())
        expect(await f.store.messages.getMessage(id)).toMatchObject({ deliveryStatus: 'stored' })
        expect((await f.store.sync.listQueuedMessages(f.target)).some((row) => row.id === id)).toBe(
          false,
        )
        return {
          content: 'from the machine',
          afterStored: async () => {
            prepared.push(spanOpen())
          },
        }
      },
    })
    try {
      await send(f, 'tRPC', id)
      await settle(f.reg)
      expect(prepared).toEqual([false, false])
      const row = (await f.store.sync.listQueuedMessages(f.target)).find((row) => row.id === id)
      expect(row?.text).toContain('from the machine')
      expect((await f.store.messages.getMessage(id))?.deliveryStatus).toBe('dispatched')
    } finally {
      await f.reg.dispose()
      await f.store.close()
    }
  })
})

// These are work budgets, not latency budgets: each case also builds hundreds of
// sessions and messages before counting. That setup takes 15–22 seconds on a shared
// SQLite VM; retain the PG lane's 90-second allowance and give SQLite 60 seconds.
const fixtureTimeout = testStoreEngine() === 'pg' ? 90_000 : 60_000
describe('mail send: pinned statement counts', { timeout: fixtureTimeout }, () => {
  // Explicit POD-7955 contention measurement; ordinary validation never runs it.
  it.runIf(process.env.PODIUM_HOUSEKEEPING_LOCK_BENCH === '1' && testStoreEngine() === 'pg')(
    'measures 50 concurrent sends and a competing claim',
    async () => {
      const path = 'housekeeping-lock-bench'
      const f = await fixture(5, false, false, path)
      const worker = await openTestStore(path)
      let claim: ReturnType<typeof worker.database.jobs.claim> | undefined
      let claimMs: number | undefined
      const stop = probeStatements(f.store.database, (observation) => {
        if (claim !== undefined || !/insert into "podium_events"/i.test(observation.sql)) return
        const start = performance.now()
        claim = runAtRoot(async () => {
          const held = await worker.database.jobs.claim({
            workspace: f.store.workspaceId,
            kind: 'housekeeping.steward-poll',
            key: '',
            lane: 'worker',
            holder: 'benchmark-worker',
            holdMs: 60_000,
          })
          claimMs = performance.now() - start
          return held
        })
      })
      try {
        const times = await Promise.all(
          Array.from({ length: 50 }, async (_, n) => {
            const start = performance.now()
            await f.call.messages.send({ to: f.target, body: `concurrent ${n}` })
            return performance.now() - start
          }),
        )
        const held = await claim
        expect(held).toBeDefined()
        times.sort((a, b) => a - b)
        console.info(
          `HOUSEKEEPING-LOCK-BENCH ${JSON.stringify({
            variant: process.env.PODIUM_HOUSEKEEPING_LOCK_VARIANT,
            sends: times.length,
            p50Ms: times[24],
            p95Ms: times[47],
            maxMs: times[49],
            claimMs,
          })}`,
        )
        await worker.database.jobs.finish(
          { ...held!, holder: 'benchmark-worker' },
          { kind: 'done' },
        )
      } finally {
        stop()
        await claim
        await worker.close()
        await f.reg.dispose()
        await f.store.close()
      }
    },
    120_000,
  )

  it(
    'covered housekeeping adds zero statements per send at 5 and 200 rows',
    async () => {
      for (const steward of [false, true]) {
        const counts = await measureAtSizes(
          pin(
            'covered housekeeping producer cost',
            async (f) => {
              const spy = vi.spyOn(f.store.database.jobs, 'schedule')
              try {
                const result = await f.call.messages.send({
                  to: f.target,
                  body: 'counted expiry',
                  lifecycle: 'wait',
                })
                await settle(f.reg)
                expect(
                  spy.mock.calls.filter(([row]) => row.kind.startsWith('housekeeping.')),
                ).toEqual([])
                return result
              } finally {
                spy.mockRestore()
              }
            },
            async (size) => {
              const f = await fixture(size, false)
              const settings = await f.store.settings.getSettings()
              settings.steward.enabled = steward
              await f.store.settings.setSettings(settings)
              return f
            },
          ),
        )
        // POD-7955: the inserts check the saved job key; covered expiry, queue and
        // steward reasons issue no housekeeping statements, with either policy.
        for (const tally of [counts.small, counts.large]) {
          expect(tally.statements).toBe(trpcSessionStatements)
          expect(
            [...tally.byQuery.keys()].filter((key) => /from "workspace_meta"/.test(key)),
          ).toEqual([])
        }
      }
    },
    fixtureTimeout * 2,
  )
  // POD-7843: a send's saved session changes re-check held issue mail through the
  // independent local refresh. These operation pins stop that refresh; the held-mail
  // fixtures below measure sending beside its queue, whose re-check is pinned separately.
  const sessionMailOnly = (size: number) => fixture(size, false)
  const trpcToSession = pin(
    'tRPC messages.send to a session',
    async (f) => await f.call.messages.send({ to: f.target, body: 'counted' }),
    sessionMailOnly,
  )
  // POD-7597 (bd9965a2a4): an in-process session read no longer asks first whether the instance has an active admin, so the default principal's account read is gone: 93 -> 92 (pg 98 -> 97).
  // POD-7682: the session record no longer reads the runtime checkpoint's turn state, read once per session record build (two here): 92 -> 90 (pg 97 -> 95).
  // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets (the send and its delivery pass): 90 -> 88 (pg 95 -> 90: on Postgres the commits publish separately, and each publication evaluated the slice).
  // POD-7757: typing queued mail no longer deletes the server's terminal-proof candidate: -1 on both engines.
  // POD-7843: saved-session mail re-checks and their extra PG publications move to the local refresh; both engines now run 86.
  // POD-7894 (97e45d75d8): three durable Concertmaster job upserts replace its inline flag read: 86 -> 88.
  // POD-7955: covered housekeeping removes its policy read and six upserts: 97 -> 90.
  // POD-7916 retains one queued-input retry upsert: 90 -> 91.
  // POD-8045: no session object holds a draft time; each of the send's session projection
  // passes reads the draft times from the table: 91 -> 97.
  // POD-8238 (statement diff against 3a179e6eaf, at c67725f614): each of the six session
  // projection passes in the send's write resolves the draft ref's repo id, and the repo
  // registry is not held inside a transaction: a repos and a repo_prefixes read each, +12.
  // The draft clear is a write of its own (an update, its capture drain and the head read,
  // less the draft read it replaces): +2. Two more session reads (+2), no session insert (-1).
  // 97 -> 112.
  // POD-8329: VM baseline ed483de65f runs 121 (the historical 112 pin had drifted).
  // Six registry reads become one per unit across the send's three units: 121 -> 115.
  // POD-8162: the session is restored from rows (its id read, offers, observation checkpoints and
  // snooze: 4 statements) five times more in one send, and who is connected is read
  // from machine_links twice: 115 -> 137.
  // VM baseline 2a64444d3c runs 117 (the 115 pin had drifted): 137 -> 139.
  // POD-8372 (statement diff against 2467825cd6): the turn to the running agent is queued from
  // its row in any process, which reads the session row where the machine read its resident
  // session: +1. 139 -> 140.
  // POD-8378: the session projection reads the repo registry once (repos, repo_prefixes) where
  // a read held between operations answered: +2. 140 -> 142.
  // Integrate ec096ff153 (POD-8383, messages to parked agents) runs 102; with POD-8378 104. 142 -> 104.
  // POD-7808: read the saved outcome instead of a local promise, and commit admission with
  // its queue row. Measured on the agents VM at both sizes: 104 -> 110, still fixed.
  // POD-8335: one unit for the message, turn and receipt removes four registry
  // reads and the separate apply check: 110 -> 105, measured at both sizes on the VM.
  // POD-9612: a person's send notes its time on the task: their row is read for the record and
  // written, both in the send's own commit: 99 -> 101.
  const trpcSessionStatements = 101

  // POD-6218: the earliest admin is one statement (its row) and is read once per
  // operation, and so are its settings (`meta`, `user_preferences`). tRPC to a session
  // 67 -> 62, relayed to a session 61 -> 53, to an issue 25 -> 23, mailSend 33 -> 29.
  // POD-6229: the apply-time check of a message to an issue no longer reads the
  // machine rows and their grants (4 statements): tRPC to an issue 19 -> 15,
  // relayed 23 -> 19, mailSend 29 -> 25.
  // POD-6341, measured on the polaris VM (statement lists diffed against the
  // integration branch's base): sessions are private to their owner (design
  // §2.3, POD-6283), so a session access check reads the session's owner from
  // its row once (#7e28735b) instead of the session's grants each time
  // (#92da1c94, 1 to 4 reads per send); a message to an issue drops its one
  // session grants read. A relayed call also reads its delegation's human live
  // (#835ef3a1, POD-6293). tRPC to a session 62 -> 61 (-2 grants, +1 owner),
  // held 70 -> 68 (-3, +1), relayed held 61 -> 59 (-4, +1, +1 human), to an
  // issue 15 -> 14, relayed to a session 53 -> 52 (-3, +1, +1 human), mailSend
  // 25 -> 24 (-2 grants, +2 live human reads, and no read marker written: mail
  // delivered to no session marks nobody's read state, POD-6291 9dd00e1e43,
  // #347b6290). The users and issues reads gained columns, not statements.
  // POD-6525: a send is a write on the sync write entry point. Every pin below
  // gains the same fixed cost: the ledger's lookup and its record, the role
  // floor's read of the sender's account, the receipt's head, and the
  // undeliverable-address check in the write, before the hand-on after the
  // commit. tRPC to a session 62 -> 71, its issue holding mail 70 -> 79, to an
  // issue 15 -> 18; relayed (the agent's principal is resolved for the target
  // check and for the handler) 53 -> 66, 61 -> 74, 19 -> 26; mailSend 25 -> 26.
  // POD-6864: re-measured on integrate/6253-sync-log 964ad37114 at both
  // sizes: to a session 119 -> 118, its issue holding mail 126 -> 125.
  // Feature policy now reads this workspace's settings rather than a boot snapshot.
  // The former delivery watcher checked the Concertmaster flag after a session delivery
  // commits, even when it is off. That required live read adds one statement and
  // one round trip to each session send; issue-only sends do not deliver a session.
  it('over tRPC, to a running session', async () => {
    // POD-6920: derived change capture (no build before the write; one drain after it): tRPC messages.send to a session 118 -> 92.
    const counts = await expectConstantStatements(trpcToSession, trpcSessionStatements)
    for (const tally of [counts.small, counts.large]) {
      expectTransactionRegistryReads(tally)
      // Housekeeping policy is read only by its job (POD-7955). The Concertmaster
      // flag is read by its durable reaction, outside the send (POD-7894).
      expect(
        [...tally.byQuery]
          .filter(([key]) => /from "workspace_meta"/.test(key))
          .reduce((n, [, count]) => n + count, 0),
      ).toBe(0)
      // A shell send never starts native-login propagation.
      expect([...tally.byQuery.keys()].some((key) => /from "native_login_opt_ins"/.test(key))).toBe(
        false,
      )
    }
  })

  it('tRPC pin is armed', async () => {
    await expectArmed(trpcToSession, trpcSessionStatements, plantPerSession)
  })

  // ROUND TRIPS ON HOSTED POSTGRES [POD-6992, POD-6958 design 2.11]: the driver calls that
  // wait for the server, counted by the Postgres driver's pipelining (BEGIN with the first
  // statement or with the workspace lock, one per statement, one per COMMIT). About 2.6 ms
  // each on hosted Postgres; docs/measurements/pod-6958-hosted-round-trips.md.
  it('over tRPC, to a running session: round trips', async () => {
    await expectConstantRoundTrips(
      trpcToSession,
      // POD-7597 (bd9965a2a4): no active-admin read on a session read: 135 -> 134 (pg 140 -> 139).
      // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 134 -> 132 (pg 139 -> 137).
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 132 -> 130 (pg 137 -> 132).
      // POD-7757: delivery no longer deletes a terminal-proof candidate: -1 on both engines.
      // POD-7843: the saved-session mail re-check leaves the counted operation.
      // POD-7894: three reaction job upserts replace the Concertmaster flag read: 128 -> 130.
      // POD-7913 adds two hop-row upserts; POD-7955 removes seven housekeeping calls.
      // POD-7916 retains the queue retry upsert: 132 -> 133.
      // POD-8045: one draft-time read per session projection pass: 133 -> 139.
      // POD-8238: the statements above (+15), the draft clear's own transaction (begin and
      // commit, +2) and two more savepoints (+4): 139 -> 160.
      // POD-8329: VM baseline ed483de65f runs 169 (the historical 160 pin had drifted).
      // One registry read per transaction removes six round trips: 169 -> 163.
      // POD-8162: the statements above (+22): 163 -> 185.
      // VM baseline 2a64444d3c makes 165 (the 163 pin had drifted): 185 -> 187.
      // POD-8372: the session row read the queued turn makes: 187 -> 188.
      // POD-8378: the repo registry read (+2): 188 -> 190.
      // Integrate ec096ff153 (POD-8383, messages to parked agents) runs 138; with POD-8378 140. 190 -> 140.
      // POD-7808: the saved outcome and atomic admission add six fixed round trips.
      // POD-8335: one unit shares the registry and apply check: 146 -> 141.
      // The integration branch's row/query merges: 141 -> 135.
      // POD-9612, as above: 135 -> 137.
      137,
    )
  })

  // The pass attempts every held message, and each attempt read the issue's
  // members and its sender's machine ownership on its own: 100 statements
  // with 5 held issue messages, 1,272 with 200 (relay: 95 -> 1,266), measured
  // on the polaris VM for POD-6227 before POD-6219 landed. POD-6229 reads the
  // members once per pass and leaves the machines out of the apply check. At
  // 150: with 200 held, their page of 200 is full and the pass asks for the
  // next, one statement per page. POD-6218: an account is memoised per
  // operation, not per read scope, so the pass (an operation of its own) reads
  // an account the send had already read: 69 -> 70, relay 60 -> 61.
  const heldIssueMail = (name: string, run: (f: Fixture) => Promise<unknown>) => ({
    ...pin(name, run),
    sizes: [5, 150] as const,
  })

  // POD-6790 builds changed message records and their windows at the write.
  // Measured on c4a786c2a8, then this candidate, the held paths move 63 -> 71
  // over tRPC and 55 -> 60 through the relay.

  it('over tRPC, to a running session whose issue holds mail', async () => {
    await expectConstantStatements(
      heldIssueMail(
        'tRPC messages.send to a session, issue mail held',
        async (f) => await f.call.messages.send({ to: f.target, body: 'counted' }),
      ),
      // POD-6920: derived change capture (no build before the write; one drain after it): 125 -> 99.
      // POD-7597 (bd9965a2a4): no active-admin read on an in-process session read,
      // once per operation (the send and its delivery passes): 100 -> 98 (pg 111 -> 108).
      // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 98 -> 96 (pg 108 -> 106).
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 96 -> 94 (pg 106 -> 101).
      // POD-7757: delivery no longer deletes a terminal-proof candidate: -1 on both engines.
      // POD-7843: the held-issue mail re-check runs in the independent local refresh.
      // POD-7894: three durable Concertmaster job upserts replace its inline flag read: 86 -> 88.
      // POD-7955: same covered housekeeping as the unheld case: 97 -> 90.
      trpcSessionStatements,
    )
  })

  it('through the agent relay, to a running session whose issue holds mail', async () => {
    await expectConstantStatements(
      heldIssueMail(
        'relayed messages.send to a session, issue mail held',
        async (f) => await relay(f, 'send', { to: f.target, body: 'counted' }),
      ),
      // POD-6920: derived change capture (no build before the write; one drain after it): 117 -> 91.
      // POD-7558: unchanged. The relayed sender's human is checked for
      // membership (+1), and queued input resolves through the session
      // service's principalFor, which reads no session view (-1).
      // POD-7597 (bd9965a2a4): no active-admin read on an in-process session read,
      // once per operation: 92 -> 90 (pg 100 -> 97).
      // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 90 -> 88 (pg 97 -> 95).
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 88 -> 86 (pg 95 -> 93).
      // POD-7757: delivery no longer deletes a terminal-proof candidate: -1 on both engines.
      // POD-7843: the held-issue mail re-check runs in the independent local refresh.
      // POD-7894: agent mail has no person's Concertmaster record; its inline flag read is gone: 78 -> 77.
      // The relay's corrected operation lifetime shares the same budget as unheld mail.
      // POD-7955 removes its seven housekeeping statements: 82 -> 75.
      relaySessionStatements,
    )
  })

  // POD-6218: a pass reads the held mail's sender account once, whatever
  // the number of held messages from that sender (account reads go through the
  // per-operation loader). Here the held mail comes from one agent; the pins
  // above cover the operation's whole count. POD-7843 moves the held-mail re-check
  // to the local refresh; this send still reads the shared sender account once.
  it('over tRPC, sending beside held mail reads its shared sender account once', async () => {
    const counts = await measureAtSizes({
      ...pin(
        'tRPC messages.send to a session, issue mail from one sender held',
        async (f) => await f.call.messages.send({ to: f.target, body: 'counted' }),
        async (size) => {
          // The held mail comes from one agent: the sender session, relayed.
          const f = await fixture(size, false)
          for (let i = 0; i < size; i++) {
            const sent = await relay(f, 'send', { to: f.issueId, body: `held ${i}` })
            expect(sent.ok, JSON.stringify(sent.error)).toBe(true)
          }
          await settle(f.reg)
          return f
        },
      ),
      sizes: [5, 150],
    })
    const usersReads = (tally: StatementTally) =>
      [...tally.byQuery].reduce(
        (n, [key, count]) => (/^select\b.*\bfrom "users"/i.test(key) ? n + count : n),
        0,
      )
    expect(usersReads(counts.large), describeGrowth(counts.small, counts.large)).toBe(
      usersReads(counts.small),
    )
    expect(usersReads(counts.small)).toBe(HELD_PASS_USERS_READS)
  })

  it('over tRPC, to an issue', async () => {
    await expectConstantStatements(
      pin(
        'tRPC messages.send to an issue',
        async (f) => await f.call.messages.send({ to: f.issueId, body: 'counted' }),
        // Keep the periodic effect recovery sweep outside this pure send's count window.
        (size) => fixture(size, true, false),
      ),
      // POD-6920: derived change capture (no build before the write; one drain after it): 17 -> 20.
      // POD-7597 (bd9965a2a4): no active-admin read on an in-process session read: 20 -> 19.
      // POD-7955: covered housekeeping removes the policy read and two upserts: 22 -> 19.
      // POD-8045: one draft-time read per session projection pass: 19 -> 20.
      // POD-8162: the members' sessions are read from rows (an id read, their offers, their
      // observation checkpoints: +3) and who is connected from machine_links (+2): 20 -> 25.
      // POD-8378: the repo registry read (+2): 25 -> 27.
      // POD-7808: the adapter reads its saved outcome once: 27 -> 28.
      // The integration branch's row/query merges: 28 -> 27.
      // POD-9612: the sender's row, read and written, and now that the send changes a synced
      // record, the commit's capture mark and drain: 27 -> 31.
      31,
    )
  })

  const relayToSession = pin(
    'relayed messages.send to a session',
    async (f) => await relay(f, 'send', { to: f.target, body: 'counted' }),
    sessionMailOnly,
  )
  // POD-7558: unchanged; the member read (+1) is offset by queued input resolving
  // through principalFor instead of the session view (-1).
  // POD-7597 (bd9965a2a4): no active-admin read on an in-process session read: 85 -> 84 (pg 87 -> 86).
  // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 84 -> 82 (pg 86 -> 84).
  // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 82 -> 80 (pg 84 -> 82).
  // POD-7757: delivery no longer deletes a terminal-proof candidate: -1 on both engines.
  // POD-7843: saved-session mail re-checks run in the independent local refresh.
  // POD-7894: the former Concertmaster watcher no longer reads its flag for agent mail: 78 -> 77.
  // POD-7955: removes seven housekeeping statements while retaining the five
  // operation-wide reused reads in the relay: 82 -> 75.
  // POD-7916 retains one queued-input retry upsert: 75 -> 76.
  // POD-8045: no session object holds a draft time; each of the send's session projection
  // passes reads the draft times from the table: 76 -> 84.
  // POD-8238: as over tRPC, six repo registry reads in the projection passes (+12), the
  // draft clear's own write (+2), two more session reads (+2), no session insert (-1): 84 -> 99.
  // POD-8329: VM baseline ed483de65f runs 101 (the historical 99 pin had drifted).
  // Six registry reads become one per unit across the send's three units: 101 -> 95.
  // POD-8162: the session is restored from rows (its id read, offers, observation checkpoints and
  // snooze: 4 statements) seven times more in one send, and who is connected is read
  // from machine_links twice: 95 -> 125.
  // VM baseline 2a64444d3c runs 97 (the 95 pin had drifted): 125 -> 127.
  // POD-8372: as over tRPC, the session row read the queued turn makes: 127 -> 128.
  // POD-8378: the session projection reads the repo registry once (repos, repo_prefixes) where
  // a read held between operations answered: +2. 128 -> 130.
  // Integrate ec096ff153 (POD-8383, messages to parked agents) runs 97; with POD-8378 99. 130 -> 99.
  // POD-7808: the saved outcome and atomic admission cost five fixed statements: 99 -> 104.
  // POD-8335: the same shared unit removes five statements: 104 -> 99.
  const relaySessionStatements = 91

  it('through the agent relay, to a running session', async () => {
    // POD-6920: derived change capture (no build before the write; one drain after it): relayed messages.send to a session 110 -> 84.
    const counts = await expectConstantStatements(relayToSession, relaySessionStatements)
    for (const tally of [counts.small, counts.large]) {
      expectTransactionRegistryReads(tally)
      expect(
        [...tally.byQuery]
          .filter(([key]) => /from "workspace_meta"/.test(key))
          .reduce((n, [, count]) => n + count, 0),
      ).toBe(0)
    }
  })

  it('relay pin is armed', async () => {
    await expectArmed(relayToSession, relaySessionStatements, plantPerSession)
  })

  it('through the agent relay, to a running session: round trips (POD-6992)', async () => {
    // POD-7558: unchanged (member read +1, queued input via principalFor -1).
    // POD-7597 (bd9965a2a4): no active-admin read on a session read: 121 -> 120.
    // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 120 -> 118.
    // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 118 -> 116.
    // POD-7678: no 12-second activity tick runs any more, so Postgres has a constant pin too.
    // POD-7757 removes the terminal-proof delete; POD-7843 moves saved-session rechecks and their PG publication reads to local refresh: SQLite 116 -> 114, PG 118 -> 114.
    // POD-7894: the removed Concertmaster flag read costs one fewer round trip: 114 -> 113.
    // POD-7955: remove seven housekeeping calls: 118 -> 111.
    // POD-7916 retains the queue retry upsert: 111 -> 112.
    // POD-8045: one draft-time read per session projection pass: 112 -> 120.
    // POD-8238: the statements (+15), the draft clear's transaction (+2), two savepoints (+4): 120 -> 141.
    // POD-8329: VM baseline ed483de65f runs 143 (the historical 141 pin had drifted).
    // One registry read per transaction removes six round trips: 143 -> 137.
    // POD-8162: the statements above (+30): 137 -> 167.
    // VM baseline 2a64444d3c makes 139 (the 137 pin had drifted): 167 -> 169.
    // POD-8372: the session row read the queued turn makes: 169 -> 170.
    // POD-8378: the repo registry read (+2): 170 -> 172.
    // Integrate ec096ff153 (POD-8383, messages to parked agents) runs 127; with POD-8378 129. 172 -> 129.
    // POD-7808: five fixed round trips for the saved outcome and atomic admission.
    // POD-8335: one unit shares the registry and apply check: 134 -> 129.
    // The integration branch's row/query merges: 129 -> 121.
    await expectConstantRoundTrips(relayToSession, 121)
  })

  it('through the agent relay, to its own issue', async () => {
    await expectConstantStatements(
      pin(
        'relayed messages.send to an issue',
        async (f) => await relay(f, 'send', { to: f.issueId, body: 'counted' }),
      ),
      // POD-6920: derived change capture (no build before the write; one drain after it): 28 -> 33.
      // POD-7558: the sender's human is checked for membership (one users read): 33 -> 34.
      // POD-7597 (bd9965a2a4): no active-admin read on an in-process session read: 34 -> 33.
      // POD-7955: covered expiry/steward reasons and job-only policy remove four calls: 30 -> 26.
      // POD-8045: one draft-time read per session projection pass: 26 -> 27.
      // POD-8162: the members' sessions are read from rows (an id read, their offers, their
      // observation checkpoints: +3) and who is connected from machine_links (+2): 27 -> 32.
      // POD-8378: the repo registry read (+2): 32 -> 34.
      // POD-7808: the adapter reads its saved outcome once: 34 -> 35.
      // The integration branch's row/query merges: 35 -> 34.
      34,
    )
  })

  it('through the agent relay, issues.mailSend to its own issue', async () => {
    await expectConstantStatements(
      pin(
        'relayed issues.mailSend',
        async (f) => await relay(f, 'mailSend', { id: f.issueId, body: 'counted' }, 'issues'),
      ),
      // POD-6920: derived change capture (no build before the write; one drain after it): 26 -> 31.
      // POD-7558: the dispatcher resolves the agent in the store (its session row, its
      // owner, the owner's member row) instead of through the session view, which also
      // read the issue and the session's queued-message count: 31 -> 29.
      // POD-7597 (bd9965a2a4): no active-admin read on an in-process session read: 29 -> 28.
      // POD-7955: covered expiry/steward reasons and job-only policy remove four calls: 27 -> 23.
      // POD-8045: one draft-time read per session projection pass: 23 -> 24.
      // POD-8162: the members' sessions are read from rows (an id read, their offers, their
      // observation checkpoints): 24 -> 27.
      // POD-8378: the repo registry read (+2): 27 -> 29.
      // POD-7808: the adapter reads its saved outcome once: 29 -> 30.
      // The integration branch's row/query merges: 30 -> 29.
      29,
    )
  })
})

// Measured on the polaris VM (POD-6218). POD-6525: the counted send's target
// check reads the sender's account for its role floor, once: 1 -> 2.
// POD-7597 (bd9965a2a4): the default principal's account (the active admin an
// in-process session read asked for) is no longer read: 2 -> 1.
const HELD_PASS_USERS_READS = 1
