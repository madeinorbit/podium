/**
 * One run of a target's delivery job (`messages.deliver`, POD-7917), through the
 * real delivery service, runs a fixed number of statements however many other
 * targets have waiting mail [POD-6174, server-data rule 8]: one page read of the
 * target's waiting rows, the target issues read once together (POD-6158), the
 * wake cooldowns in one batch, and one read back of the page's rows to decide
 * when the job is due again. The check of which targets have mail (POD-6219)
 * moved out of the pass into the trigger (`requestMessageDelivery`), which is
 * pinned here too: one read when nothing waits, whatever the number of changes.
 *
 * A pass reads the members of each issue it attempts once, not once per
 * queued row (POD-6229), nor its sender's account (POD-6231): pinned at the
 * end by counting the member read, and through the real registry (whose
 * member read is the issue's session projection).
 */

import {
  asIssueId,
  asSessionId,
  asThreadId,
  firstAdminMemberId,
  type IssueId,
  type SessionMeta,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { appRouter } from '../../router'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { MessageRow, SessionStore } from '../../store'
import { OPERATOR } from '../../test-support/capabilities'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { deliveryJobs } from '../../test-support/message-delivery-jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { requestPartsOf } from '../../test-support/request-parts'
import { expectConstantStatements, quietBackgroundWork } from '../../test-support/statement-count'
import { WAKE_COOLDOWN_MS } from './brakes'
import { type MailHarness, mailHarness } from './characterization-support'
import type { MessageDeliveryDeps } from './service'

const SENDER = asSessionId('sFrom')
/** Measured on the polaris VM (POD-6231): 13. Now 12: the session owner check
 *  no longer reads the session's grant edges (`grants` by resource, one
 *  statement), because session grants are inert and the owner is the whole
 *  answer (design §4.1; a30edff62f, POD-6283). Now 11: an in-process session
 *  read no longer asks for the earliest admin first (POD-7597). */
/** POD-7917: 7, one job run alone. Base bee90500c1 counted the trigger and its flush together
 *  (11): the trigger's own reads, the issue's report and its sessions twice, are no longer in the
 *  run (-3); the flush's folder read of unbound sessions is gone (-1); the check of which targets
 *  have mail moved to the trigger (-1); the read back of the page's rows, which decides when the
 *  job is due again, is new (+1). POD-7974: 6, the read back is skipped when every row of the
 *  pass waits for its recipient (-1): such rows have no time, and the pass wrote none of them.
 *  POD-8045: 7, the session projection reads the members' draft times from the table (+1).
 *  POD-8162: 10, the delivery reads its sessions from rows, never from a resident object (+3): an
 *  id read of the members, their offers and their observation checkpoints, once a pass.
 *  POD-8378: 12, the projection reads the repo registry once a pass (repos, repo_prefixes), where
 *  a read held between operations answered (+2). */
const PASS_STATEMENTS = 12

const row = (
  id: string,
  toId: IssueId,
  lifecycle: MessageRow['lifecycle'],
  createdAt: string,
): MessageRow => ({
  id,
  threadId: asThreadId(id),
  inReplyTo: null,
  fromKind: 'agent',
  fromSession: SENDER,
  fromIssue: null,
  toKind: 'issue',
  toId,
  kind: 'message',
  urgency: 'fyi',
  lifecycle,
  body: id,
  expiresAt: null,
  createdAt,
  deliveryStatus: 'stored',
  deliveredAt: null,
  deliveredTo: null,
  ackedBy: null,
  hop: 0,
  clampedFrom: null,
  remindedAt: null,
  expectsResponse: false,
})

interface Fixture {
  h: MailHarness
  issueIds: IssueId[]
}

/** `size` open issues with no session, one stored `lifecycle` message to each,
 *  every target's delivery job due now. */
async function heldMail(size: number, lifecycle: MessageRow['lifecycle']): Promise<Fixture> {
  const h = await mailHarness()
  const issueIds: IssueId[] = []
  for (let i = 0; i < size; i++) {
    const { id } = await h.createIssue({ title: `target ${i}` })
    issueIds.push(id)
    const at = new Date(Date.parse('2026-07-20T11:00:00.000Z') + i).toISOString()
    await h.store.messages.addMessage(fixtureWriteScope(), row(`m-${i}`, id, lifecycle, at))
    // Woken a minute ago: the cooldown is hot, and only the durable row knows
    // it — this service's brake has never seen the key, as after a restart.
    if (lifecycle === 'wake') {
      await h.store.messages.recordWakeCooldown(`agent:${SENDER}|${id}`, '2026-07-20T11:59:00.000Z')
    }
  }
  await h.svc.onIssuesEligibilityChanged(issueIds)
  return { h, issueIds }
}

/** The first target's job run: its page of one row, held. */
const runFirst = async ({ h, issueIds }: Fixture) => {
  const outcome = await h.svc.deliverTarget({ kind: 'issue', id: issueIds[0]! })
  return { outcome, pushes: h.pushes.length }
}

const teardown = async ({ h }: Fixture) => {
  await h.store.close()
}

describe('one run of a delivery job: pinned statement counts at 5 and 200 waiting targets', () => {
  it('held issue mail: one page read and one read of the issues', async () => {
    await expectConstantStatements<Fixture>(
      {
        name: 'deliverTarget (held)',
        setup: async (size) => await heldMail(size, 'wait'),
        target: ({ h }) => h.store,
        run: runFirst,
        check: async (result, { h, issueIds }, size) => {
          // Still held: an issue with no session keeps its mail, and only a session or issue
          // change can end that, so the run sets no time and its job row leaves (POD-7974).
          expect(result).toEqual({ outcome: 'done', pushes: 0 })
          expect((await h.svc.message('m-0'))?.deliveryStatus).toBe('stored')
          expect(issueIds).toHaveLength(size)
        },
        teardown,
      },
      // POD-7917: the check of which targets have mail moved to the trigger (-1); the read back
      // of the page's rows now decides when the job is due again for every row (+1): 3.
      // POD-7974: every row waits for its recipient, so there is nothing to read back: 2.
      2,
    )
  })

  it('a target with nothing waiting: one indexed read (POD-7974)', async () => {
    await expectConstantStatements<Fixture>(
      {
        name: 'deliverTarget (nothing waits)',
        setup: async (size) => await heldMail(size, 'wait'),
        target: ({ h }) => h.store,
        run: async ({ h }) => await h.svc.deliverTarget({ kind: 'session', id: 'nobody' }),
        check: (outcome) => expect(outcome).toBe('done'),
        teardown,
      },
      // The page read of the target's waiting rows, by `idx_messages_recipient_delivery`.
      1,
    )
  })

  it('held mail for a parked session: one page read, nothing else (POD-7974)', async () => {
    await expectConstantStatements<Fixture>(
      {
        name: 'deliverTarget (parked session)',
        setup: async (size) => {
          const fixture = await heldMail(size, 'wait')
          fixture.h.put({ sessionId: asSessionId('sleeper'), status: 'hibernated' })
          await fixture.h.store.messages.addMessage(fixtureWriteScope(), {
            ...row('m-sleeper', fixture.issueIds[0]!, 'wait', '2026-07-20T11:30:00.000Z'),
            toKind: 'session',
            toId: 'sleeper',
          })
          return fixture
        },
        target: ({ h }) => h.store,
        run: async ({ h }) => await h.svc.deliverTarget({ kind: 'session', id: 'sleeper' }),
        check: async (outcome, { h }) => {
          expect(outcome).toBe('done')
          expect((await h.svc.message('m-sleeper'))?.deliveryStatus).toBe('stored')
        },
        teardown,
      },
      // The page read; the harness's session comes from its fixture (a server reads it by its
      // key: one more), and a row that waits for its recipient needs no read back.
      1,
    )
  })

  it('wake mail inside a cold cooldown: the page, the issues, the cooldowns, the read back', async () => {
    await expectConstantStatements<Fixture>(
      {
        name: 'deliverTarget (wake, cooling down)',
        setup: async (size) => await heldMail(size, 'wake'),
        target: ({ h }) => h.store,
        run: runFirst,
        check: async (result, { h }) => {
          // Nothing woke and nothing spawned: the key is still cooling down, and the job is due
          // again at the end of its window (woken at 11:59, the harness clock reads 12:00).
          expect(result).toEqual({
            outcome: { again: { delayMs: WAKE_COOLDOWN_MS - 60_000 } },
            pushes: 0,
          })
          expect(h.wakeSpawns).toHaveLength(0)
          expect((await h.svc.message('m-0'))?.deliveryStatus).toBe('stored')
        },
        teardown,
      },
      // POD-7917: the check moved to the trigger (-1), the read back is new (+1): 4.
      4,
    )
  })

  it('the trigger: one read and one job write for every changed issue with mail', async () => {
    await expectConstantStatements<Fixture>(
      {
        name: 'onIssuesEligibilityChanged (no sessions, every issue with mail)',
        setup: async (size) => await heldMail(size, 'wait'),
        target: ({ h }) => h.store,
        run: async ({ h, issueIds }) => {
          await h.svc.onIssuesEligibilityChanged([issueIds[0]!])
        },
        // Read after the counted run: the issue's one job, due now.
        check: async (_result, { h, issueIds }) => {
          const jobs = await deliveryJobs(h.store)
          expect(jobs.map((job) => job.key)).toContain(`issue:${issueIds[0]}`)
          const job = jobs.find((row) => row.key === `issue:${issueIds[0]}`)
          expect(job?.dueAt).toBeLessThanOrEqual(Date.now())
        },
        teardown,
      },
      // Which address kinds have waiting mail, the issue's report (its sessions come from the
      // harness's fixture, no statement), which targets have mail, the job upsert: 4.
      4,
    )
  })
})

describe('onWakeUnavailable', () => {
  it('flags only the rows handed to that session', async () => {
    const h = await mailHarness()
    try {
      const issue = asIssueId((await h.createIssue({ title: 'target' })).id)
      const woken = asSessionId('sWoken')
      await h.store.messages.addMessage(fixtureWriteScope(), {
        ...row('handed', issue, 'wake', '2026-07-20T11:00:00.000Z'),
        deliveredTo: woken,
      })
      await h.store.messages.addMessage(fixtureWriteScope(), {
        ...row('elsewhere', issue, 'wake', '2026-07-20T11:00:01.000Z'),
        deliveredTo: asSessionId('sOther'),
      })
      await h.store.messages.addMessage(
        fixtureWriteScope(),
        row('unhanded', issue, 'wake', '2026-07-20T11:00:02.000Z'),
      )
      expect((await h.store.messages.pendingDeliveredToPage(woken)).map((m) => m.id)).toEqual([
        'handed',
      ])
      await h.svc.onWakeUnavailable(woken, 'machine offline')
      const flagged = (await h.events(['message.needs_attention'])).map(
        (e) => (e.payload as { messageId?: string }).messageId,
      )
      expect(flagged).toEqual(['handed'])
    } finally {
      await h.store.close()
    }
  })
})

interface ChangedSessions {
  h: MailHarness
  sessions: SessionMeta[]
}

/** `size` live sessions under one issue's worktree, half attached to the issue
 *  and half only in a folder under it, and one message to the first. */
async function changedSessions(size: number): Promise<ChangedSessions> {
  const h = await mailHarness()
  const { id } = await h.createIssue({ title: 'workspace' })
  await h.setWorktree(id, '/repo/.worktrees/workspace')
  const sessions = h.put(
    ...Array.from({ length: size }, (_, i) => ({
      sessionId: asSessionId(`s${i}`),
      phase: 'idle' as const,
      ...(i % 2 === 0
        ? { issueId: id, cwd: '/repo/.worktrees/workspace' }
        : { cwd: `/repo/.worktrees/workspace/pkg${i}` }),
    })),
  )
  await h.store.messages.addMessage(fixtureWriteScope(), {
    ...row('m-session', id, 'wait', '2026-07-20T11:00:00.000Z'),
    toKind: 'session',
    toId: sessions[0]!.sessionId,
  })
  return { h, sessions }
}

describe('session changes: pinned statement counts at 5 and 200 sessions [POD-6219]', () => {
  // What the relay's local refresh does for a batch of session upserts: ONE call for the pass's
  // sessions (POD-7917). It reads which address kinds have waiting mail, which targets have
  // mail, and schedules the job of the one that has: three statements, however many sessions
  // changed. The issues of the unattached sessions' folders are read only when mail to an issue
  // waits (here none does). Before: 11 for the change and its flush together (the folder read,
  // the check, the page read and the whole hand-on), in every serving process.
  it('a burst of changes: one gate, one check and one job write', async () => {
    await expectConstantStatements<ChangedSessions>(
      {
        name: 'onSessionsEligibilityChanged (size sessions)',
        setup: changedSessions,
        target: ({ h }) => h.store,
        run: async ({ h, sessions }) => {
          await h.svc.onSessionsEligibilityChanged(
            sessions.map((session) => ({ sessionId: session.sessionId, session })),
          )
        },
        // The change reached the one target with mail: s0's job is due now (read after the
        // counted run).
        check: async (_result, { h }) =>
          expect(
            (await deliveryJobs(h.store)).map((job) => [job.key, job.dueAt! <= Date.now()]),
          ).toEqual([['session:s0', true]]),
        teardown: async ({ h }) => {
          await h.store.close()
        },
      },
      3,
    )
  })

  it('then the one job run hands the message on', async () => {
    await expectConstantStatements<ChangedSessions>(
      {
        name: 'deliverTarget (session s0)',
        setup: changedSessions,
        target: ({ h }) => h.store,
        run: async ({ h }) => {
          const outcome = await h.svc.deliverTarget({ kind: 'session', id: 's0' })
          return { outcome, pushes: h.pushes.map((push) => push.sessionId) }
        },
        check: (result) => expect(result).toEqual({ outcome: 'done', pushes: ['s0'] }),
        teardown: async ({ h }) => {
          await h.store.close()
        },
      },
      // The page read, the hand-on's six (as on the base: POD-6920 capture, POD-7913 saved turn
      // hop; POD-7955 took the two statements a podium_events insert cost for its housekeeping
      // deadline: 10 -> 8) and the read back of the page (POD-7917). The old flush's folder read
      // and check moved to the trigger above.
      8,
    )
  })

  it('no waiting mail: one read and no write, for any number of sessions', async () => {
    await expectConstantStatements<ChangedSessions>(
      {
        name: 'onSessionsEligibilityChanged (nothing waits)',
        setup: async (size) => {
          const f = await changedSessions(size)
          await f.h.store.messages.markCancelled(fixtureWriteScope(), 'm-session')
          return f
        },
        target: ({ h }) => h.store,
        run: async ({ h, sessions }) => {
          await h.svc.onSessionsEligibilityChanged(
            sessions.map((session) => ({ sessionId: session.sessionId, session })),
          )
        },
        check: async (_result, { h }) =>
          expect((await deliveryJobs(h.store)).filter((job) => job.dueAt! <= Date.now())).toEqual(
            [],
          ),
        teardown: async ({ h }) => {
          await h.store.close()
        },
      },
      1,
    )
  })
})

interface HeldIssueMail {
  store: SessionStore
  reg: SessionRegistry
  issueId: IssueId

  call: ReturnType<typeof appRouter.createCaller>
}

async function settle(reg: SessionRegistry): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  await reg.live.sessions.flushBroadcasts()
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

/**
 * A running shell on one issue and `size` messages sent to the issue. A shell
 * takes no mail, so the issue holds every one of them, and each pass over the
 * issue attempts them all.
 */
async function heldIssueMail(size: number): Promise<HeldIssueMail> {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  await attachHostDaemon(reg, () => {}, { repos: ['/repo'] })
  await quietBackgroundWork(reg)
  const issue = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
    repoPath: '/repo',
    title: 'Mail',
    startNow: false,
  })
  await reg.issues.crud.update(reg.issues.reports.store.serverWriter, issue.id, {
    worktreePath: '/repo/.worktrees/mail',
  })
  const cwd = '/repo/.worktrees/mail'
  const { sessionId } = await reg.live.sessions.createSession({
    agentKind: 'shell',
    cwd,
    issueId: issue.id,
  })
  await reg.gateway.routeDaemonFrame(store.hostMachine!.id, {
    type: 'bind',
    sessionId,
    cmd: 'sh',
    cwd,
    agentKind: 'shell',
    geometry: { cols: 80, rows: 24 },
  } as never)
  const repos = reg.services.repos

  const call = appRouter.createCaller({
    ...requestPartsOf(reg),
    repos,
    capability: OPERATOR,
    principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin'),
  })
  for (let i = 0; i < size; i++) await call.messages.send({ to: issue.id, body: `held ${i}` })
  await settle(reg)
  return { store, reg, issueId: issue.id, call }
}

const releaseHeld = async (f: HeldIssueMail) => {
  await f.reg.dispose()
  await f.store.close()
}

const stillHeld = async (f: HeldIssueMail, size: number) => {
  const [held = []] = await f.store.messages.waitingForPages(
    [{ to: { kind: 'issue', id: f.issueId } }],
    1000,
  )
  expect(held).toHaveLength(size)
}

describe('a pass over held issue mail: pinned statement counts at 5 and 150 held messages [POD-6229]', () => {
  // Each held row read the issue's members on its own (four statements) and
  // its sender's machine ownership for an apply check that reads none of it
  // (two more). Both are gone; the send that triggers such a pass is pinned in
  // mail-send.statement-count.test.ts. The apply-time re-authorization asks
  // for the sender's role once a row; the account memo was per read scope,
  // which each attempt opens anew (17 statements at 5 held rows, 162 at 150).
  // It is per operation now (POD-6218), so the pass reads the account once
  // (POD-6231). Both sizes fit one delivery page (200 rows): a full page asks
  // for the next.
  it('the pass itself: the members of the issue and the sender read once (POD-6231)', async () => {
    await expectConstantStatements<HeldIssueMail>(
      {
        name: 'deliverTarget (held issue mail)',
        sizes: [5, 150],
        setup: heldIssueMail,
        target: (f) => f.store,
        run: async (f) => {
          await f.reg.services.messages.deliverTarget({ kind: 'issue', id: f.issueId })
        },
        check: async (_result, f, size) => await stillHeld(f, size),
        teardown: releaseHeld,
      },
      PASS_STATEMENTS,
    )
  })
})

/** The member read the delivery service was given, to count its calls. */
const memberReads = (h: MailHarness) =>
  vi.spyOn(
    (h.svc as unknown as { deps: MessageDeliveryDeps }).deps.sessions,
    'listSessionsForIssue',
  )

describe("a pass's member lists [POD-6229]", () => {
  it('reads the members of an issue once for all of its held rows', async () => {
    const h = await mailHarness()
    try {
      const { id } = await h.createIssue({ title: 'held' })
      h.put({ sessionId: asSessionId('shell'), issueId: id, agentKind: 'shell' })
      for (let i = 0; i < 20; i++) {
        await h.store.messages.addMessage(
          fixtureWriteScope(),
          row(
            `m-${i}`,
            id,
            'wait',
            new Date(Date.parse('2026-07-20T11:00:00.000Z') + i).toISOString(),
          ),
        )
      }
      const reads = memberReads(h)
      await h.svc.deliverTarget({ kind: 'issue', id })
      expect(reads).toHaveBeenCalledTimes(1)
      expect(h.pushes).toHaveLength(0)
      // Only the pass shares: a second one reads afresh.
      await h.svc.deliverTarget({ kind: 'issue', id })
      expect(reads).toHaveBeenCalledTimes(2)
    } finally {
      await h.store.close()
    }
  })

  it('reads them again after a row woke a member, so the next row sees it running', async () => {
    const h = await mailHarness()
    try {
      const { id } = await h.createIssue({ title: 'parked' })
      const [parked] = h.put({ sessionId: asSessionId('s1'), issueId: id, status: 'hibernated' })
      // The resume a wake starts: the session runs from here on, a new row
      // in every later read, as the projection returns.
      const deps = (h.svc as unknown as { deps: MessageDeliveryDeps }).deps.sessions
      const queueText = deps.queueText.bind(deps)
      vi.spyOn(deps, 'queueText').mockImplementation(async (input) => {
        const at = h.sessions.findIndex((s) => s.sessionId === input.sessionId)
        if (at >= 0 && h.sessions[at]!.status === 'hibernated')
          h.sessions[at] = { ...h.sessions[at]!, status: 'live' }
        return await queueText(input)
      })
      await h.store.messages.addMessage(
        fixtureWriteScope(),
        row('wake', id, 'wake', '2026-07-20T11:00:00.000Z'),
      )
      await h.store.messages.addMessage(
        fixtureWriteScope(),
        row('after', id, 'wait', '2026-07-20T11:00:01.000Z'),
      )
      const reads = memberReads(h)
      await h.svc.deliverTarget({ kind: 'issue', id })
      // The wait row went to the running session; with the list read before
      // the wake it would have been held for a session still parked.
      expect(
        h.pushes.map((push) => [
          (push as { sourceMessageId?: string }).sourceMessageId,
          push.sessionId,
        ]),
      ).toEqual([
        ['wake', parked!.sessionId],
        ['after', parked!.sessionId],
      ])
      expect(reads).toHaveBeenCalledTimes(2)
    } finally {
      await h.store.close()
    }
  })
})
