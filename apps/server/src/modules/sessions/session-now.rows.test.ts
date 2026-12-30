/**
 * FOUR DECISIONS THAT NEED WHAT A SESSION DOES NOW, IN A PROCESS THAT HOLDS NO SESSION OBJECT
 * (POD-9453, acceptance point 4), on the run's engine: which done task may be archived, which
 * twin of a conversation is resumed, which agent of a task a mail goes to, and whether an
 * assistant's named turn can still be stopped. Each for a running session, whose saved readings
 * answer, and for a stopped one, whose record does. The rows are written behind the server's back,
 * as another process writes them: the server under test never loads one of the sessions.
 */
import {
  type AgentState,
  asSessionId,
  firstAdminMemberId,
  type IssueId,
  type SessionId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import type { SessionRow } from '../../store'
import { saveAgentState } from '../../test-support/agent-state-body'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { messageTestWriter } from '../../test-support/message-writer'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { assistantRunReads, mayHaveTurn } from '../assistant-mcp/run-control'

const closers: Array<() => unknown> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = Date.now()
const ago = (ms: number) => new Date(NOW - ms).toISOString()

/** When an agent was last active, and when its last turn ended. */
interface Stood {
  readonly activityAt: string
  readonly turnFinishedAt?: string
}

async function world() {
  const store = await openTestStore(':memory:')
  closers.push(() => store.close())
  const machineId = store.hostMachine!.id
  await store.repos.addRepo('/r', machineId)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  closers.push(() => reg.dispose())
  await attachHostDaemon(reg, () => {})
  const writer = reg.services.issues.reports.store.serverWriter
  let seeded = 0
  /** A session as another process left it. */
  const session = async (
    runs: boolean,
    stood: Stood,
    over: Partial<SessionRow> = {},
  ): Promise<SessionId> => {
    const id = asSessionId(`rows-${++seeded}`)
    await seedRows(store, async () => {
      await seedSessionRow(store, fixtureWriteScope(), {
        id,
        ownerUserId: firstAdminMemberId(),
        agentKind: 'claude-code',
        cwd: '/r',
        title: id,
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: runs ? 'live' : 'hibernated',
        exitCode: null,
        durableLabel: `podium-${id}`,
        createdAt: ago(30 * DAY),
        // A running session's record still says what its last stop left: long ago, no turn.
        finalActivityAt: runs ? ago(30 * DAY) : stood.activityAt,
        finalTurnFinishedAt: runs ? null : (stood.turnFinishedAt ?? null),
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId,
        ...over,
      })
      if (!runs) return
      await saveAgentState(store, id, {
        state: 'idle',
        since: stood.turnFinishedAt ?? stood.activityAt,
        outcome: 'done',
        ...(stood.turnFinishedAt && { turnFinishedAt: stood.turnFinishedAt }),
      })
      await store.savedReadings.saveSessionActivity(
        id,
        {
          busy: false,
          active: true,
          lastInputAt: null,
          lastHumanInputAt: null,
          lastOutputAt: null,
          activityAt: stood.activityAt,
          submittedAt: null,
          personSubmittedAt: null,
        },
        stood.activityAt,
        machineId,
      )
    })
    return id
  }
  const task = async (title: string): Promise<IssueId> =>
    (await reg.services.issues.crud.create(writer, { repoPath: '/r', title, startNow: false })).id
  const holdsNone = (ids: readonly SessionId[]) =>
    expect(ids.filter((id) => reg.live.sessions.sessions.has(id))).toEqual([])
  return { store, reg, writer, session, task, holdsNone }
}

describe.each([
  ['running', true],
  ['stopped', false],
] as const)('a %s session, known by its rows only', (_, runs) => {
  it('keeps a done task whose turn ended after the read out of the auto-archive, and only that one', async () => {
    const w = await world()
    const readAt = ago(8 * DAY)
    const [answered, busy] = [await w.task('Answered since'), await w.task('Only busy since')]
    const ids = [
      await w.session(
        runs,
        { activityAt: ago(7 * DAY), turnFinishedAt: ago(7 * DAY) },
        { issueId: answered },
      ),
      // It did something after the read, and finished nothing: nothing to read.
      await w.session(
        runs,
        { activityAt: ago(7 * DAY), turnFinishedAt: ago(9 * DAY) },
        { issueId: busy },
      ),
    ]
    for (const id of [answered, busy]) {
      await w.reg.services.issues.crud.close(w.writer, id, 'done')
      const row = (await w.store.issues.getIssue(id))!
      await seedRows(w.store, async () => {
        await w.store.issues.upsertIssue(fixtureWriteScope(), {
          ...row,
          updatedAt: ago(9 * DAY),
          closedAt: ago(9 * DAY),
        })
        await w.store.issues.setIssueUserState(fixtureWriteScope(), firstAdminMemberId(), id, {
          readAt,
        })
      })
    }
    expect(await w.reg.services.issues.reports.unreadFor(answered)).toBe(true)
    expect(await w.reg.services.issues.reports.unreadFor(busy)).toBe(false)
    const archived = await w.reg.services.issues.attention.sweepAutoArchive(NOW)
    expect(archived.map((row) => row.id)).toEqual([busy])
    w.holdsNone(ids)
  })

  it('resumes the twin of a conversation that was active last', async () => {
    const w = await world()
    const resume = { resumeKind: 'claude-session' as const, resumeValue: 'twin' }
    const late = await w.session(runs, { activityAt: ago(HOUR) }, resume)
    const early = await w.session(runs, { activityAt: ago(2 * HOUR) }, resume)
    const ref = { kind: 'claude-session' as const, value: 'twin' }
    expect(await w.reg.live.sessions.findLiveByResume(ref)).toMatchObject({ sessionId: late })
    // One that runs comes before one that stopped, however recent that was.
    const parked = await w.session(false, { activityAt: ago(0) }, resume)
    expect(await w.reg.live.sessions.findLiveByResume(ref)).toMatchObject({
      sessionId: runs ? late : parked,
    })
    w.holdsNone([late, early, parked])
  })

  it("sends a task's mail to the agent that was active last", async () => {
    const w = await world()
    const issueId = await w.task('Mail')
    const conversation = (resumeValue: string) => ({
      issueId,
      resumeKind: 'claude-session' as const,
      resumeValue,
    })
    const late = await w.session(runs, { activityAt: ago(HOUR) }, conversation('late'))
    const early = await w.session(runs, { activityAt: ago(2 * HOUR) }, conversation('early'))
    const { message } = await w.reg.services.messages.send(
      messageTestWriter(),
      { kind: 'operator' },
      { to: { kind: 'issue', id: issueId }, body: 'Please look', lifecycle: 'wake' },
    )
    await w.store.effectsSettled()
    const queued = async (id: SessionId) =>
      (await w.store.sync.listQueuedMessages(id)).map((row) => row.id)
    expect([await queued(late), await queued(early)]).toEqual([[message.id], []])
  })
})

describe("an assistant's named turn", () => {
  const turnStartedAt = ago(HOUR)
  const working: AgentState = { state: 'working', since: turnStartedAt, turnStartedAt }

  it('can be stopped while the session runs it, asking included, and not when it is over or parked', async () => {
    const w = await world()
    const runsReads = assistantRunReads(w.store)
    const id = await w.session(true, { activityAt: ago(HOUR) })
    const turnNow = async () => {
      const session = (await runsReads.session(id))!
      return { turn: session.turn, open: session.turnOpen, stoppable: mayHaveTurn(session) }
    }
    await saveAgentState(w.store, id, working)
    expect(await turnNow()).toEqual({ turn: turnStartedAt, open: true, stoppable: true })
    await saveAgentState(w.store, id, { ...working, state: 'blocked', need: { kind: 'question' } })
    expect(await turnNow()).toEqual({ turn: turnStartedAt, open: true, stoppable: true })
    await saveAgentState(w.store, id, {
      ...working,
      state: 'idle',
      outcome: 'done',
      turnFinishedAt: ago(0),
    })
    expect(await turnNow()).toEqual({ turn: turnStartedAt, open: false, stoppable: false })
    // Stopped in the middle of a turn: nothing runs that a stop could reach.
    await saveAgentState(w.store, id, working)
    await seedRows(
      w.store,
      async () =>
        await w.store.sessions.updateColumns(fixtureWriteScope(), id, { status: 'hibernated' }),
    )
    expect((await turnNow()).stoppable).toBe(false)
    w.holdsNone([id])
  })
})
