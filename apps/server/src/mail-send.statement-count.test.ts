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
 * part of it (a send hands the message on before it answers); the flush of
 * queued mail is pinned in modules/messages/delivery-flush.statement-count.test.ts.
 */
import { asSessionId, firstAdminMemberId, type IssueId, type SessionId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import { CONFIRMED_PER_SESSION } from './modules/message-feed/feed'
import { SuperagentService } from './modules/superagent'
import { SessionRegistry } from './relay'
import { RepoRegistry } from './repo-registry'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionStore } from './store'
import { OPERATOR } from './test-support/capabilities'
import { attachHostDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'
import { countRoundTrips, expectConstantRoundTrips } from './test-support/round-trip-count'
import {
  describeGrowth,
  expectArmed,
  expectConstantStatements,
  measureAtSizes,
  pinnedCountFor,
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
  superagent: SuperagentService
  call: ReturnType<typeof appRouter.createCaller>
  replies: Map<string, (reply: RelayResult) => void>
  finishActivityTicks(): Promise<void>
}

async function settle(reg: SessionRegistry): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  await reg.modules.sessions.flushBroadcasts()
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

/**
 * Two shells on one issue, `size` other running shells, and `size` messages
 * already sent to the target before the counted send (beyond the message
 * feed's window of recent ones, which a new message then evicts from at both
 * sizes); with `issueMail`, also `size` to the issue.
 */
async function fixture(size: number, issueMail = true): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  // Retain each timer's complete flush so a counted window cannot end halfway
  // through its scan/write/commit footprint, or inherit one started during setup.
  const activityTicks = new Set<Promise<void>>()
  const flushActivity = reg.modules.sessions.flushActivity.bind(reg.modules.sessions)
  vi.spyOn(reg.modules.sessions, 'flushActivity').mockImplementation(() => {
    const tick = flushActivity().finally(() => {
      activityTicks.delete(tick)
    })
    activityTicks.add(tick)
    return tick
  })
  const finishActivityTicks = async () => {
    while (activityTicks.size > 0) await Promise.all(activityTicks)
  }
  const replies = new Map<string, (reply: RelayResult) => void>()
  await attachHostDaemon(
    reg,
    (msg) => {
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
  const start = async (cwd: string, issueId?: IssueId): Promise<SessionId> => {
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd,
      ...(issueId ? { issueId } : {}),
    })
    await reg.gateway.routeDaemonFrame(store.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'sh',
      cwd,
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    } as never)
    return sessionId
  }
  const sender = await start('/repo/.worktrees/mail', issue.id)
  const target = await start('/repo/.worktrees/mail', issue.id)
  const others: SessionId[] = []
  for (let i = 0; i < size; i++) others.push(await start(`/other/w${i}`))
  const repos = new RepoRegistry(reg, reg.sessionStore)
  const superagent = await SuperagentService.create(reg.modules, repos, reg.sessionStore)
  const call = appRouter.createCaller({
    registry: reg,
    repos,
    superagent,
    capability: OPERATOR,
    principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin'),
  })
  for (let i = 0; i < size + CONFIRMED_PER_SESSION; i++) {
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
    superagent,
    call,
    replies,
    finishActivityTicks,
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
    f.superagent.dispose()
    await f.reg.dispose()
    await f.store.close()
  },
})

/** Plant a read per other session in front of the mail gate, which both doors call. */
const plantPerSession = (f: Fixture): (() => void) => {
  const gate = f.reg.modules.messageGate
  const original = gate.dispatch.bind(gate)
  const spy = vi.spyOn(gate, 'dispatch').mockImplementation(async (...args) => {
    for (const other of f.others) await f.store.sessions.getSession(other)
    return await original(...args)
  })
  return () => spy.mockRestore()
}

// These are work budgets, not latency budgets: each case also builds hundreds of
// sessions and messages before counting. That setup takes 15–22 seconds on a shared
// SQLite VM; retain the PG lane's 90-second allowance and give SQLite 60 seconds.
const fixtureTimeout = testStoreEngine() === 'pg' ? 90_000 : 60_000
describe('mail send: pinned statement counts', { timeout: fixtureTimeout }, () => {
  // A send to a session on an issue also queues a delivery pass for the
  // issue's held mail. These pins hold that mail out (the earlier mail went to
  // the session); the "holds mail" pins below count it in.
  const sessionMailOnly = (size: number) => fixture(size, false)
  const trpcToSession = pin(
    'tRPC messages.send to a session',
    async (f) => await f.call.messages.send({ to: f.target, body: 'counted' }),
    sessionMailOnly,
  )
  // Postgres yields between commits, so these sends have more publication/eligibility
  // passes than SQLite: each reads the live retention floor and changed message/target
  // records; a held-mail pass also rechecks its sender and issue. The query breakdowns
  // are constant at both fixture sizes. These are reads of current committed facts,
  // not repeated lookups inside a per-message loop.
  const pgPublicationReason =
    'Postgres separates post-commit publication and held-mail eligibility into more passes; each reads its live retention floor, message/target records and authorization facts.'
  // POD-7597 (bd9965a2a4): an in-process session read no longer asks first whether the instance has an active admin, so the default principal's account read is gone: 93 -> 92 (pg 98 -> 97).
  // POD-7682: the session record no longer reads the runtime checkpoint's turn state, read once per session record build (two here): 92 -> 90 (pg 97 -> 95).
  // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets (the send and its delivery pass): 90 -> 88 (pg 95 -> 90: on Postgres the commits publish separately, and each publication evaluated the slice).
  const trpcSessionStatements = { sqlite: 88, pg: 90, reason: pgPublicationReason }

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
      expect(
        [...tally.byQuery]
          .filter(([key]) => /from "workspace_meta"/.test(key))
          .reduce((n, [, count]) => n + count, 0),
      ).toBe(1)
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
      pinnedCountFor({ sqlite: 130, pg: 132, reason: pgPublicationReason }, testStoreEngine()),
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
      { sqlite: 94, pg: 101, reason: pgPublicationReason },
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
      { sqlite: 86, pg: 93, reason: pgPublicationReason },
    )
  })

  // POD-6218: the pass must read the held mail's sender account once, whatever
  // the number of held messages from that sender (account reads go through the
  // per-operation loader). Here the held mail comes from one agent; the pins
  // above cover the pass's whole count.
  it("over tRPC, the delivery pass reads the held mail's one sender once", async () => {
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
      ),
      // POD-6920: derived change capture (no build before the write; one drain after it): 17 -> 20.
      // POD-7597 (bd9965a2a4): no active-admin read on an in-process session read: 20 -> 19.
      19,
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
  const relaySessionStatements = { sqlite: 80, pg: 82, reason: pgPublicationReason }

  it('through the agent relay, to a running session', async () => {
    // POD-6920: derived change capture (no build before the write; one drain after it): relayed messages.send to a session 110 -> 84.
    await expectConstantStatements(relayToSession, relaySessionStatements)
  })

  it('relay pin is armed', async () => {
    await expectArmed(relayToSession, relaySessionStatements, plantPerSession)
  })

  it('through the agent relay, to a running session: round trips (POD-6992)', async () => {
    if (testStoreEngine() !== 'pg') {
      // POD-7558: unchanged (member read +1, queued input via principalFor -1).
      // POD-7597 (bd9965a2a4): no active-admin read on a session read: 121 -> 120.
      // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 120 -> 118.
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 118 -> 116.
      await expectConstantRoundTrips(relayToSession, 116)
      return
    }
    // The independent 12-second activity tick can land during the slower PG
    // fixture. Pin every call family, not an aggregate that conflates ticks with
    // mail. Count complete ticks, however many elapsed time permits: a clean tick
    // scans once; a dirty tick also upserts activity and drains capture in its own
    // transaction. Every other statement and transaction remains accounted for.
    const counts = await measureAtSizes({
      ...relayToSession,
      count: async (f, run) => {
        await f.finishActivityTicks()
        const trips = await countRoundTrips(f.store, async () => {
          const result = await run()
          // Exercise multiple complete ticks on every run without waiting for
          // wall-clock timers. Timer-started flushes are retained and awaited too.
          await f.reg.modules.sessions.flushActivity()
          await f.reg.modules.sessions.flushActivity()
          await f.finishActivityTicks()
          return result
        })
        return { result: trips.result, statements: trips.roundTrips, byQuery: trips.byCall }
      },
    })
    const detail = describeGrowth(counts.small, counts.large)
    for (const tally of [counts.small, counts.large]) {
      const calls = (pattern: RegExp) =>
        [...tally.byQuery].reduce((n, [key, count]) => n + (pattern.test(key) ? count : 0), 0)
      const activityScans = calls(
        /^statement \(root\): select "id" from "sessions".*"published_last_active_at"/,
      )
      const activityWrites =
        calls(/^statement \(write\): with "__capture_w" as \(insert into "sessions"/) - 1
      expect(activityScans, detail).toBeGreaterThanOrEqual(2)
      expect(activityWrites, detail).toBeGreaterThanOrEqual(0)
      expect(activityWrites, detail).toBeLessThanOrEqual(activityScans)
      const families: Record<string, number> = {}
      for (const [key, count] of tally.byQuery) {
        const family = key.split(' ', 1)[0] ?? key
        families[family] = (families[family] ?? 0) + count
      }
      expect(families, detail).toEqual({
        // POD-7558: unchanged (member read +1, queued input via principalFor -1).
        // POD-7597 (bd9965a2a4): no active-admin read on a session read: 87 -> 86.
        // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 86 -> 84.
        // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets (two feed-floor reads, below): 84 -> 82.
        statement: 82 + activityScans + 2 * activityWrites,
        begin: 10 + activityWrites,
        commit: 10 + activityWrites,
        savepoint: 8,
        'release-savepoint': 8,
      })
      expect(calls(/^statement \(write\): delete from "sync_capture"/), detail).toBe(
        7 + activityWrites,
      )
      // Publication costs are fixed at both sizes, independently of the ticks.
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: the two publications no longer read the feed floor for the device slice: 3 -> 1.
      expect(
        calls(/^statement \(root\): select "head_seq", "floor_seq" from "sync_feed"/),
        detail,
      ).toBe(1)
      expect(calls(/^statement \(root\): select "target"\."column1"/), detail).toBe(2)
    }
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
      33,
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
      28,
    )
  })
})

// Measured on the polaris VM (POD-6218). POD-6525: the counted send's target
// check reads the sender's account for its role floor, once: 1 -> 2.
// POD-7597 (bd9965a2a4): the default principal's account (the active admin an
// in-process session read asked for) is no longer read: 2 -> 1.
const HELD_PASS_USERS_READS = 1
