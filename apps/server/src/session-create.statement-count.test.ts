// POD-6789: two model-table builds replace the stored-copy comparison; source queue and registry writes publish atomically. Pins measured at both fixture sizes on the agents VM.

import { asMachineId, firstAdminMemberId, type IssueId, type UserId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import type { ControlSend } from './gateway/daemon-ports'
import { SessionRegistry } from './live/relay'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionStore } from './store'
import type { RootStoreExecutor } from './store/executor/executor'
import { withOperation } from './store/executor/operation-scope'
import { OPERATOR } from './test-support/capabilities'
import { settledEffects } from './test-support/effects'
import { attachHostDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'
import { requestPartsOf } from './test-support/request-parts'
import { countRoundTrips, expectConstantRoundTrips } from './test-support/round-trip-count'
import { completeRun, nextRunCommand } from './test-support/session-run'
import {
  expectArmed,
  expectConstantStatements,
  measureAtSizes,
  quietBackgroundWork,
  type StatementPin,
} from './test-support/statement-count'

interface Fixture {
  store: SessionStore
  reg: SessionRegistry
  owner: UserId
  issueId: IssueId
  others: string[]

  call: ReturnType<typeof appRouter.createCaller>
  frames: ControlMessage[]
  followEffects: boolean
  finishParkingRefreshes(): Promise<void>
  finishLoginPropagation(): Promise<void>
}

async function settle(reg: SessionRegistry): Promise<void> {
  await reg.changeLedger.authority.settled()
  await reg.machineNudges.settled()
  await reg.machineCommands.settled()
  await reg.changeLedger.authority.settled()
  await reg.live.sessions.flushBroadcasts()
  await reg.changeLedger.authority.settled()
  // POD-7681: finish retained setting notifications, including their machine-routing read.
  await reg.sessionStore.database.effectsSettled()
}

/** `size` running sessions, `size` issues and `size` other machines (offline). */
/**
 * A fake daemon that answers the connect scan as a real one does: each root it was asked
 * about is a repository. Unanswered, the scan waits out its 10 s timeout and writes the
 * root's checkout then, inside the measured run once the 200-row fixture takes longer.
 */
function answeringRepoScans(reg: SessionRegistry): ControlSend {
  return (message) => {
    if (message.type !== 'machineQuery' || message.kind !== 'checkout.scan') return
    const request = message.request as { roots: string[] }
    void reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'machineQueryAnswer',
      id: message.id,
      ok: true,
      answer: {
        repositories: request.roots.map((path) => ({ path, kind: 'repository', worktrees: [] })),
        diagnostics: [],
      },
    })
  }
}

async function fixture(size: number, followEffects = false): Promise<Fixture> {
  // Keep the real signal-driven effect feed, without its unrelated 3 s healing
  // poll (one head read plus the refresh it starts) landing in a counted window.
  const store = await openTestStore(':memory:', undefined, {
    wakeUp: { pollIntervalMs: 0 },
  })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  // GitRefWatchRefresh debounces two seconds after the saved records hydration and the attach
  // below write; its pass would land inside the 5-session count but not the 200-session one.
  // This pin measures session create, so the watch recheck takes no statements here.
  reg.gitRefWatch.landingBasesChanged = async () => {}
  // A handed-over start triggers login propagation fire-and-forget. Hold its
  // schedule until the run reaches a known point, then execute it sequentially:
  // otherwise its reads race the operation's other root statements differently
  // on each engine and fixture size, moving the round-trip pin.
  type LoginPropagationInput = Parameters<typeof reg.live.loginPropagation.schedule>[0]
  type LoginPropagationResult = Awaited<ReturnType<typeof reg.live.loginPropagation.schedule>>
  const scheduleLoginPropagation = reg.live.loginPropagation.schedule.bind(
    reg.live.loginPropagation,
  )
  const deferredLoginPropagation: Array<{
    input: LoginPropagationInput
    resolve: (result: LoginPropagationResult) => void
    reject: (error: unknown) => void
  }> = []
  vi.spyOn(reg.live.loginPropagation, 'schedule').mockImplementation(
    (input) =>
      new Promise<LoginPropagationResult>((resolve, reject) => {
        deferredLoginPropagation.push({ input, resolve, reject })
      }),
  )
  const finishLoginPropagation = async () => {
    while (deferredLoginPropagation.length > 0) {
      const { input, resolve, reject } = deferredLoginPropagation.shift()!
      try {
        resolve(await scheduleLoginPropagation(input))
      } catch (error) {
        reject(error)
      }
    }
  }
  // POD-7681: root-level parking triggers are not retained database effects; await their real work.
  const parkingRefreshes = new Set<Promise<void>>()
  const refresh = reg.parkingFacts.refresh.bind(reg.parkingFacts)
  vi.spyOn(reg.parkingFacts, 'refresh').mockImplementation((ids) => {
    const pending = refresh(ids).finally(() => parkingRefreshes.delete(pending))
    parkingRefreshes.add(pending)
    return pending
  })
  const finishParkingRefreshes = async () => {
    while (parkingRefreshes.size > 0) await Promise.all(parkingRefreshes)
  }
  const frames: ControlMessage[] = []
  const answerScans = answeringRepoScans(reg)
  // POD-7758: create includes the run's hand-over; its later start-material request is daemon work.
  await attachHostDaemon(
    reg,
    (message) => {
      frames.push(message)
      answerScans(message)
    },
    { repos: ['/repo'], runSessionRuns: false },
  )
  await quietBackgroundWork(reg, { keepLocalRefresh: followEffects })
  const owner = firstAdminMemberId()
  for (let i = 0; i < size; i++) {
    await store.machines.upsertMachine({
      id: asMachineId(`mach_other_${i}`),
      name: `Other ${i}`,
      hostname: `other-${i}`,
      tokenHash: `token-${i}`,
      ownerUserId: owner,
      assignment: { server: false, agentExecution: true },
    })
  }
  let issueId: IssueId | undefined
  const others: string[] = []
  for (let i = 0; i < size; i++) {
    // An explicit parent: create would otherwise probe the repo for its base
    // branch (POD-2065), which the test daemon never answers (3 s per issue).
    const issue = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: `Issue ${i}`,
      startNow: false,
      parentBranch: 'main',
    })
    issueId ??= issue.id
    const cwd = `/repo/w${i}`
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'codex',
      cwd,
      issueId: issue.id,
    })
    // Finish setup's start material, bind and command result before measuring another create.
    await reg.machineNudges.settled()
    await reg.machineCommands.settled()
    await completeRun(reg, store.hostMachine!.id, frames, await nextRunCommand(frames, sessionId))
    others.push(sessionId)
  }
  const repos = reg.services.repos

  const call = appRouter.createCaller({
    ...requestPartsOf(reg),
    repos,
    capability: OPERATOR,
    principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, owner, 'admin'),
  })
  await settle(reg)
  if (followEffects) {
    await settledEffects(store, reg.live.effects?.runner)
    await settle(reg)
  }
  await finishParkingRefreshes()
  await finishLoginPropagation()
  // The driver probe counts completions, including reads setup already issued.
  await (store.database as unknown as { executor: RootStoreExecutor }).executor.scheduler.settled()
  return {
    store,
    reg,
    owner,
    issueId: issueId!,
    others,
    call,
    frames,
    followEffects,
    finishParkingRefreshes,
    finishLoginPropagation,
  }
}

const pin = (
  name: string,
  run: (f: Fixture) => Promise<{ sessionId: string }>,
): StatementPin<Fixture> => ({
  name,
  setup: fixture,
  target: (f) => f.store,
  run: async (f) => {
    const created = await run(f)
    // POD-7758: await actual hand-over, without adding SQL polling to the measured window.
    await nextRunCommand(f.frames, created.sessionId)
    await settle(f.reg)
    await f.finishLoginPropagation()
    if (f.followEffects) {
      await settledEffects(f.store, f.reg.live.effects?.runner)
      await settle(f.reg)
    }
    await f.finishParkingRefreshes()
    return created
  },
  check: async (result, f) => {
    const { sessionId } = result as { sessionId: string }
    const row = await f.store.sessions.getSession(sessionId as never)
    expect(row).toMatchObject({ ownerUserId: f.owner, agentKind: 'codex' })
    expect(['/repo/new', '/repo/w0']).toContain(row?.cwd)
    // No selected/default credential: custody permits the machine's own login.
    expect(row?.credentialId ?? null).toBeNull()
  },
  teardown: async (f) => {
    await f.reg.dispose()
    await f.store.close()
  },
})

// BEGIN FOCUS CENSUS: the benchmark adds this probe to its baseline test harness too.

// END FOCUS CENSUS

/** Plant a read per existing session of the fixture where creation reads the machine list. */
const plantPerSession = (f: Fixture): (() => void) => {
  const machines = f.reg.live.machines
  const original = machines.listMachines.bind(machines)
  const spy = vi.spyOn(machines, 'listMachines').mockImplementation(async (...args) => {
    for (const id of f.others) await f.store.sessions.getSession(id as never)
    return await original(...args)
  })
  return () => spy.mockRestore()
}

// POD-7758: the 200-row setup completes each first-start command, including its material and result.
describe('session create: pinned statement counts at 5 and 200', { timeout: 90_000 }, () => {
  // Statement lists against f5905606a4, the last green pins (POD-9617): 65 -> 73, at both sizes.
  // +1 the agent state's own row (POD-9385), +1 its read at hand-over, for the working time so
  // far; +1 a machine list, so an implicit pick skips sandboxes (POD-9323); +5 the machine's cloud
  // row. Those five are one per piece of work: the create itself (four asks, one read, POD-9527),
  // each of two command-send passes, the sandbox setup at hand-over, and the login copy check.
  const draftStatements = 73
  const draft = pin(
    'createSession (draft, no issue)',
    // In one operation, as production runs it (a tRPC call or the launch effect, POD-8378).
    async (f) =>
      await withOperation(
        async () =>
          await f.reg.live.sessions.createSession({ agentKind: 'codex', cwd: '/repo/new' }),
      ),
  )

  // POD-6218: the earliest admin is one statement (its row) and is read once per
  // operation, and so are its settings (`meta`, `user_preferences`). Draft 39 -> 35,
  // on an issue 40 -> 37, over tRPC 38 -> 29.
  // On dev/mw (POD-6250): draft 35 -> 34, the cwd's worktree owners are read once
  // with their machine (dc09092a07); over tRPC 29 -> 51, the draft task the
  // create now makes (5677f213d2, POD-2156): the issue, its ref letters, event,
  // projection, its feed window eviction and their visibility reads.
  // On integrate/pdm-107-multi-user the three ran 30, 33 and 50 before POD-6290
  // (the pins had not followed). POD-6290 adds the starter's personal record:
  // on an issue one read of their user-state row (the record already exists),
  // over tRPC the draft task's creation record, one read, one upsert and its
  // two feed rows, plus that read at the spawn: 30, 34 and 56.
  // POD-6301's native-login opt-in lookup adds one to each (31, 35, 57 on
  // settled integration 4bd324eea2). POD-6303 validates an active owner at
  // start and immediately before spawn: two user reads in process, one extra
  // over tRPC where the principal's read is already memoized. 33, 37, 58;
  // measured at both sizes, with the per-session loop controls retained below.
  // POD-6398: over tRPC 51 -> 82, the route is an adapter onto a `session.launch`
  // effect record: the entry point's dedup read and record, the record's insert,
  // claim and settlement, their change rows and feed-visibility audience reads,
  // the waiter's reads of the record, and the writer's row for the act-time
  // check. Constant at 5 and 200 sessions, as before.
  // The combined tRPC pin carries both deltas (51 + 7 + 31 = 89);
  // this merge resolution does not remeasure it.
  // Feature policy now reads this workspace's settings instead of a boot snapshot.
  // Launch instructions check both workflows and Concertmaster, so a create needs
  // two more statements and round trips. Another process can change either flag;
  // keeping the old in-memory feature policy would miss that change.
  it('in process, a draft session in a repo', async () => {
    // POD-6920 derived capture had put this at 41; the current resolver is measured below.
    // Credential resolution replaced the old accounts environment lookup (POD-6890).
    // The no-credential path no longer reads accounts, but still checks native opt-in.
    // POD-7594 (db531e59bf, review N4): a launch re-reads its owner's membership whether or not it carries a secret: 42 -> 43.
    // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 43 -> 42.
    // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 42 -> 41.
    // POD-7681 parking facts, POD-7757 bound-lease facts and POD-7674's final worktree.free cancellation check: 41 -> 46.
    // POD-7843: the saved-session mail re-check runs as a local refresh outside this operation: 46 -> 44.
    // POD-7759: hand-over takes the session write turn before its lease; one fixed command pass adds four statements: 44 -> 48.
    // POD-7758: first-start command creation, ownership recheck and hand-over replace direct spawn; start material is separate: 48 -> 67.
    // POD-7955: skip housekeeping reactions for a new live session; keep the pre-housekeeping 67.
    // POD-8238 (statement diff against dd7fd24a1a, at c67725f614): no parking facts (their
    // read and insert, -2) and no automation-run lookup (two reads, -2); the draft ref is
    // claimed and set by column writes (+2) after a repo registry read inside the write (repos
    // and repo_prefixes, +2); one more session id check, session row, offers read,
    // observation-checkpoint join and command-cancel read (+5): 67 -> 72.
    // POD-8378: run in an operation, as production does (a tRPC call or the launch effect): the
    // operation's memos (the repo registry, accounts, grants, settings) are shared: 72 -> 67.
    // The integration branch's row/query merges: 67 -> 65.
    const counts = await expectConstantStatements(draft, draftStatements)
    for (const tally of [counts.small, counts.large]) {
      expect([...tally.byQuery.keys()].some((key) => /from "accounts"/.test(key))).toBe(false)
      expect(
        [...tally.byQuery]
          .filter(([key]) => /from "native_login_opt_ins"/.test(key))
          .reduce((n, [, count]) => n + count, 0),
      ).toBe(1)
      // POD-7758: four settings/model-catalog reads remain; the two instruction feature checks move to start material.
      expect(
        [...tally.byQuery]
          .filter(([key]) => /from "workspace_meta"/.test(key))
          .reduce((n, [, count]) => n + count, 0),
        // POD-8378: in one operation the settings and model-catalog reads are memoised: 4 -> 2.
      ).toBe(2)
    }
  })

  it('in-process pin is armed', async () => {
    // POD-7758/POD-7759: match the draft's first-start command and completed hand-over.
    await expectArmed(draft, draftStatements, plantPerSession)
  })

  // ROUND TRIPS ON HOSTED POSTGRES [POD-6992, POD-6958 design 2.11]: the driver calls that
  // wait for the server, counted by the Postgres driver's pipelining (BEGIN with the first
  // statement or with the workspace lock, one per statement, one per COMMIT). About 2.6 ms
  // each on hosted Postgres; docs/measurements/pod-6958-hosted-round-trips.md.
  it('in process, a draft session in a repo: round trips', async () => {
    // POD-7594 (db531e59bf, review N4): a launch re-reads its owner's membership whether or not it carries a secret: 50 -> 51.
    // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 51 -> 50.
    // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 50 -> 49.
    // POD-7681 parking facts, POD-7757 bound-lease facts and POD-7674 worktree.free: 49 -> 56, including the parking-facts transaction.
    // POD-7843: the saved-session mail re-check's two reads run in the local refresh: 56 -> 54.
    // POD-7759: the same session write-turn pass adds six round trips: 54 -> 60.
    // POD-7758: include command creation and completed hand-over, excluding the daemon's start-material request: 60 -> 85.
    // POD-8238: the five statements above, less the parking-facts transaction (begin, commit): 85 -> 88.
    // POD-8378: in an operation, the same five statements fewer: 88 -> 83.
    // The integration branch's row/query merges: 83 -> 81.
    // Each of the eight additional draft statements costs one trip: 81 -> 89.
    await expectConstantRoundTrips(draft, 89)
  }, 90_000)

  it('in process, a session on an issue', async () => {
    await expectConstantStatements(
      pin(
        'createSession (on an issue)',
        async (f) =>
          await withOperation(
            async () =>
              await f.reg.live.sessions.createSession({
                agentKind: 'codex',
                cwd: '/repo/w0',
                issueId: f.issueId,
              }),
          ),
      ),
      // POD-6890: the credential resolver removes the old accounts environment read: 46 -> 45.
      // POD-7594 (db531e59bf, review N4): a launch re-reads its owner's membership whether or not it carries a secret: 47 -> 48.
      // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 48 -> 47.
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 47 -> 46.
      // POD-7681 also reads the attached issue's closed state; POD-7757 and POD-7674 apply as for a draft: 46 -> 52.
      // POD-7843: the issue-bound session's mail re-check moves to the local refresh: 52 -> 51.
      // POD-7759: hand-over takes the session write turn before its lease; one fixed command pass adds four statements: 51 -> 55.
      // POD-7758: command creation and completed hand-over replace direct spawn; start material is separate: 55 -> 72.
      // POD-7955: remove the creation-time housekeeping batch and restore 73 -> 72.
      // POD-8238: measured 77 at c67725f614, the same +5 as a draft (no reference list was
      // captured for this pin at dd7fd24a1a): 72 -> 77.
      // POD-8378: run in an operation, as production does: 77 -> 71.
      // The integration branch's row/query merges: 71 -> 69.
      // As for the draft, and one read of the task's sessions: does its first start still wait for
      // the code (POD-9344)? 69 -> 78.
      78,
    )
  })

  const trpc: StatementPin<Fixture> = {
    ...pin(
      'tRPC sessions.create',
      async (f) => await f.call.sessions.create({ agentKind: 'codex', cwd: '/repo/new' }),
    ),
    // POD-7845: launch is dispatched by the real local feed, which its waiter also follows.
    setup: async (size) => await fixture(size, true),
  }

  // SQLite only (POD-6994): on Postgres the feed publications that follow the create's seven
  // commits are coalesced per microtask, so how many there are depends on I/O timing (a
  // commit that lands alone is published alone). Their retention-floor and record reads
  // vary from run to run: 106 to 110 statements and 144 to 146 round trips seen, at either
  // size. On SQLite the commits coalesce the same way every run, and the round-trip pin
  // there is the Postgres driver's model of the same calls.
  const onSqliteFeedTiming = it.runIf(testStoreEngine() !== 'pg')

  // The benchmark records the complete PG operation, including publications whose
  // coalescing depends on I/O timing. The deterministic PG budget is pinned separately.
  it.runIf(process.env.PODIUM_ROUND_TRIP_REPORT === '1' && testStoreEngine() === 'pg')(
    'over tRPC: Postgres measurement',
    async () => {
      await measureAtSizes(trpc)
    },
    120_000,
  )

  it.runIf(process.env.PODIUM_ROUND_TRIP_REPORT === '1')(
    'issue frame reads: Postgres measurement',
    async () => {
      const f = await fixture(50)
      try {
        const ids = [...(await f.store.sessions.getSessions(f.others as never)).values()].flatMap(
          (row) => (row.issueId ? [row.issueId] : []),
        )
        const counted = await countRoundTrips(f.store, async () => {
          await f.reg.issues.reports.readyList('/repo')
          const reports = await f.reg.issues.reports.getMany(ids)
          expect(reports.size).toBe(50)
        })
        expect(counted.roundTrips).toBeGreaterThan(0)
        console.log(
          `OPERATION-SAMPLE ${JSON.stringify({ name: 'issue frame reads (50)', size: 50, engine: testStoreEngine(), statements: counted.statements, roundTrips: counted.roundTrips, byCall: Object.fromEntries(counted.byCall) })}`,
        )
      } finally {
        await f.reg.dispose()
        await f.store.close()
      }
    },
    120_000,
  )

  // The tRPC path includes the same nine fixed statements as the issue path: 148 -> 157.
  const trpcStatements = 157
  onSqliteFeedTiming('over tRPC', async () => {
    // POD-6890: the same removed accounts environment read applies over tRPC: 106 -> 105.
    // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 107 -> 106.
    // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets (two commits): 106 -> 104.
    // POD-7681 parking facts, POD-7757 bound-lease facts and POD-7674 worktree.free add fixed create work: 104 -> 110.
    // POD-7843: the saved-session mail re-check runs outside the counted create: 110 -> 108.
    // POD-7759: hand-over takes the session write turn before its lease; one fixed command pass adds four statements: 108 -> 112.
    // POD-7758: first-start command creation and completed hand-over replace direct spawn; start material is separate: 112 -> 129.
    // POD-7845: the launch needs its real local-feed dispatch and settlement, including the
    // parking/eligibility refreshes that feed owns: 129 -> 158, constant at both sizes.
    // POD-7955: skip three creation-only housekeeping reactions and their event policy read: 162 -> 158.
    // Exclude the healing timer's feed-head read and empty change-name pass: 158 -> 156.
    // POD-7917: the saved session's mail check is the two-read check of which kinds of address
    // have waiting mail, in place of the session read and the per-target VALUES check: 156 -> 155.
    // POD-7964 (83d9189aaa): removing the issue-event feed drops its capture/publication reads and writes: 155 -> 148.
    // POD-8045 (a97808d0d8, 440b557c89): projection draft reads replace the record's read: 148 -> 149.
    // POD-8238 (statement diff against dd7fd24a1a, at c67725f614): no parking-fact reads and
    // insert (-4, one delete +1), no automation lookups (-6), no issue stage reads (-3); the ref
    // column writes (+2), a repo registry read (+2), and more session, issue, command, offers
    // and observation-checkpoint reads (+13): 149 -> 154.
    // POD-8365: the route answers at once and no longer waits on its record: the waiter's four
    // record reads go (-4), and the launch's run is no longer driven inside the request's read
    // scope, so its owner, issue, preference and workspace-setting reads are its own (+15):
    // 154 -> 165, constant at both sizes.
    // POD-8378: the launch effect runs as one operation of its own, so its per-operation memos
    // (the repo registry, read once rather than as a held copy, and the account, grant and
    // settings loaders) are shared across its phases: 165 -> 156.
    await expectConstantStatements(trpc, trpcStatements)
  })

  onSqliteFeedTiming('tRPC pin is armed', async () => {
    // POD-7964/POD-8045: retain the planted-loop guard at the same current-projection budget.
    await expectArmed(trpc, trpcStatements, plantPerSession)
  })

  onSqliteFeedTiming(
    'over tRPC: round trips (POD-6992)',
    async () => {
      // POD-7682: the session record no longer reads the runtime checkpoint's turn state: 145 -> 144.
      // POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets (two commits): 144 -> 142.
      // POD-7681 parking facts, POD-7757 bound-lease facts and POD-7674 worktree.free: 142 -> 150, including the parking-facts transaction.
      // POD-7843: the saved-session mail re-check's two reads run in the local refresh: 150 -> 148.
      // POD-7759: the same session write-turn pass adds six round trips: 148 -> 154.
      // POD-7758: include command creation and completed hand-over, excluding the daemon's start-material request: 154 -> 177.
      // POD-7678: no activity publication runs on a timer, so the window ignores nothing.
      // POD-7845: dispatch/settlement through the real feed adds 29 statements and six
      // transaction steps for its refreshes: 177 -> 212, constant at both sizes.
      // The healing timer's two unrelated reads are excluded, as above: 212 -> 210.
      // POD-7917, as above: 210 -> 209.
      // POD-7964 (83d9189aaa): the removed event publication also drops two transaction steps: 209 -> 200.
      // POD-8045 (a97808d0d8, 440b557c89): the net draft-time read adds one round trip: 200 -> 201.
      // POD-8238: the five statements, less the parking-facts transaction: 201 -> 204.
      // POD-8365: the same eleven statements as above, one round trip each: 204 -> 215.
      // POD-8378: the same nine statements, one round trip each: 215 -> 206.
      // As for the draft, the additional statements add one trip apiece.
      await expectConstantRoundTrips(trpc, 205)
    },
    60_000,
  )
})
