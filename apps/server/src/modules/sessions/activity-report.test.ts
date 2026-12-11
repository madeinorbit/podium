/**
 * The daemon's `sessionActivity` report, as the server saves it (POD-7679, POD-8050): the facts go
 * to the saved reading `session.activity` (`session_activity`), never the session row; busy moves
 * the last-active time forward; a report of a session that does not run changes nothing; input
 * that follows an offer hides it on the offer row; and a person's input after an offer retires it
 * once the session is working. And the record's last-active time (POD-8055): written on the
 * events that matter, never while the agent works, and at the stop moved forward to the final
 * activity, whichever of the stop and the final value comes first. Numbers in parentheses in the
 * POD-8055 block are the points of its acceptance list.
 */
import { subtreeUnread } from '@podium/client-core/values'
import type { SessionId } from '@podium/model'
import type { ControlMessage, MachineReportBody } from '@podium/protocol/daemon'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import { attachHostDaemon, releaseInProcessLinks } from '../../test-support/host-daemon'
import {
  reportBatchToServer,
  reportToServer,
  TEST_DAEMON_DATABASE_ID,
} from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { sessionColumns } from '../../test-support/session-columns'
import { runEnded } from '../../test-support/session-run'
import { storeSql } from '../../test-support/store-sql'
import { shellActivityInputs } from './session-activity'

const at = (second: number) => `2999-01-01T00:00:${String(second).padStart(2, '0')}.000Z`

const registries: SessionRegistry[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function shell(
  toDaemon: (message: ControlMessage) => void = () => {},
  agentKind: 'shell' | 'claude-code' = 'shell',
) {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  await attachHostDaemon(reg, toDaemon)
  const { sessionId } = await reg.modules.sessions.createSession({ agentKind, cwd: '/a' })
  const machineId = reg.sessionStore.hostMachine!.id
  await reg.gateway.routeDaemonFrame(machineId, {
    type: 'bind',
    sessionId,
    cmd: agentKind === 'shell' ? 'bash' : 'claude',
    cwd: '/a',
    agentKind,
    geometry: { cols: 80, rows: 24 },
  })
  // The fixture daemon ends the first run on the bind with a report of its own, sent without
  // waiting: it is saved before a test's first report takes the next number (POD-8305).
  await runEnded(reg, sessionId)
  /** The daemon's stamp: strictly increasing per value, as its value store keeps it. */
  let stamp = Date.parse(at(0))
  const report = (
    body: Omit<MachineReportBody<'sessionActivity'>, 'sessionId' | 'observedAt'>,
    observedAt = new Date(++stamp).toISOString(),
  ) => reportToServer(reg, machineId, 'sessionActivity', { sessionId, ...body, observedAt })
  const session = () => reg.modules.sessions.sessions.get(sessionId as SessionId)!
  const row = async () => (await store.sessions.loadSessions()).find((r) => r.id === sessionId)!
  const reading = async () =>
    await reg.modules.savedReadings!.readSavedReading('session.activity', sessionId as SessionId)
  return { reg, store, sessionId, machineId, report, session, row, reading }
}

const quiet = {
  active: false,
  busy: false,
  lastInputAt: null,
  lastHumanInputAt: null,
  activityAt: null,
  submittedAt: null,
  personSubmittedAt: null,
}

describe('the sessionActivity report on the server', () => {
  it('(4) saves the value before it confirms: a crash before the confirm keeps it, and the resend is a repeat', async () => {
    let crash = false
    const s = await shell((message) => {
      if (crash && message.type === 'machineReportsSaved')
        throw new Error('the process died before the confirm')
    })
    // The link's handshake and a first value, confirmed.
    await s.report({ ...quiet, lastOutputAt: at(1) }, at(1))
    const heads = await s.store.machineReports.heads(s.machineId, Date.now())
    const seq = heads.savedThrough + 1
    const batch = {
      type: 'machineReports' as const,
      epoch: heads.epoch,
      items: [
        {
          seq,
          kind: 'sessionActivity',
          body: {
            sessionId: s.sessionId,
            ...quiet,
            busy: true,
            lastOutputAt: at(2),
            observedAt: at(2),
          },
        },
      ],
    }
    crash = true
    await s.reg.gateway.routeDaemonFrame(s.machineId, batch).catch(() => {})
    await s.reg.machineReports.settled().catch(() => {})
    const saved = (await s.store.savedReadings.sessionActivities([s.sessionId as SessionId])).get(
      s.sessionId as SessionId,
    )
    expect(saved).toMatchObject({ value: { busy: true }, observedAt: at(2) })

    // A server started over the same database: the daemon, unconfirmed, states what it issued and
    // sends the batch again. The server already has it: confirmed, and nothing is written.
    const answers: ControlMessage[] = []
    const reg2 = await SessionRegistry.create(s.store, undefined, { instanceId: 'default' })
    registries.push(reg2)
    await attachHostDaemon(reg2, (message) => answers.push(message))
    expect(
      await reg2.modules.savedReadings!.readSavedReading(
        'session.activity',
        s.sessionId as SessionId,
      ),
    ).toMatchObject({ value: { busy: true }, observedAt: at(2) })
    await reg2.gateway.routeDaemonFrame(s.machineId, {
      type: 'machineReportsState',
      databaseId: TEST_DAEMON_DATABASE_ID,
      epoch: heads.epoch,
      issued: seq,
      confirmed: seq - 1,
      waiting: 1,
    })
    await reg2.gateway.routeDaemonFrame(s.machineId, batch)
    await reg2.machineReports.settled()
    // (The test daemon attached to the new server starts an epoch of its own; only this one's
    // answers are compared.)
    const ours = answers.filter(
      (m) => m.type.startsWith('machineReports') && 'epoch' in m && m.epoch === heads.epoch,
    )
    expect(ours).toEqual([
      expect.objectContaining({ type: 'machineReportsResume', epoch: heads.epoch, through: seq }),
      expect.objectContaining({ type: 'machineReportsSaved', through: seq, refused: [] }),
    ])
    expect(
      (await s.store.savedReadings.sessionActivities([s.sessionId as SessionId])).get(
        s.sessionId as SessionId,
      )?.savedAt,
    ).toBe(saved?.savedAt)
  })

  it('saves the facts as the session.activity reading, live, and writes no session row', async () => {
    const s = await shell()
    const writes = vi.spyOn(s.store.sessions, 'updateColumns')
    const from = (await s.store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0
    await s.report(
      {
        active: true,
        busy: false,
        lastInputAt: at(1),
        lastHumanInputAt: at(1),
        lastOutputAt: at(2),
        activityAt: null,
        submittedAt: null,
        personSubmittedAt: null,
      },
      at(2),
    )
    expect(await s.reading()).toEqual({
      state: 'live',
      value: {
        active: true,
        busy: false,
        lastInputAt: at(1),
        lastHumanInputAt: at(1),
        lastOutputAt: at(2),
        activityAt: null,
        submittedAt: null,
        personSubmittedAt: null,
      },
      observedAt: at(2),
    })
    expect(writes).not.toHaveBeenCalled()
    expect(await s.store.sync.changesSince(from, 10_000)).toEqual([])
  })

  it('moves the last-active time forward when busy changes, never back, and not on active alone', async () => {
    const s = await shell()
    await s.report({ ...quiet, active: true, lastOutputAt: at(5) })
    const before = s.session().lastActiveAt
    expect(before < at(5)).toBe(true)
    await s.report({ ...quiet, active: true, busy: true, lastOutputAt: at(10) })
    expect(s.session().lastActiveAt).toBe(at(10))
    expect((await s.row()).lastActiveAt).toBe(at(10))
    await s.report({ ...quiet, active: true, busy: false, lastOutputAt: at(3) })
    expect(s.session().lastActiveAt).toBe(at(10))
  })

  it('keeps a time the daemon no longer names: a woken session reports none from before', async () => {
    const s = await shell()
    await s.report({
      active: true,
      busy: false,
      lastInputAt: at(1),
      lastHumanInputAt: at(1),
      lastOutputAt: at(2),
      activityAt: null,
      submittedAt: null,
      personSubmittedAt: null,
    })
    await s.report({ ...quiet, active: true, lastOutputAt: null })
    expect((await s.reading())?.value).toMatchObject({
      active: true,
      lastInputAt: at(1),
      lastHumanInputAt: at(1),
      lastOutputAt: at(2),
      activityAt: null,
      submittedAt: null,
      personSubmittedAt: null,
    })
  })

  it('(5) saves nothing for a late or repeated value: the newer one stays', async () => {
    const s = await shell()
    const save = vi.spyOn(s.store.savedReadings, 'saveSessionActivity')
    await s.report({ ...quiet, active: true, busy: true, lastOutputAt: at(4) }, at(4))
    expect(save).toHaveLastResolvedWith(true)
    // The same value again (a batch resent): the store writes nothing.
    await s.report({ ...quiet, active: true, busy: true, lastOutputAt: at(4) }, at(4))
    expect(save).toHaveLastResolvedWith(false)
    // An older value arriving late: refused by the row, not by this process's memory.
    await s.report({ ...quiet, active: true, busy: false, lastOutputAt: at(3) }, at(3))
    expect(save).toHaveLastResolvedWith(false)
    expect(await s.reading()).toMatchObject({ value: { busy: true }, observedAt: at(4) })
  })

  it('(9) a stopped session reads at rest from its last known value: not busy, not active', async () => {
    const s = await shell()
    await s.report({ ...quiet, active: true, busy: true, lastInputAt: at(1), lastOutputAt: at(2) })
    await s.reg.gateway.routeDaemonFrame(s.machineId, {
      type: 'agentExit',
      sessionId: s.sessionId,
      code: 0,
    })
    expect(await s.reading()).toMatchObject({
      state: 'lastKnown',
      value: { busy: false, active: false, lastInputAt: at(1), lastOutputAt: at(2) },
    })
  })

  it('(10, R4) the quiet-shell rule takes the saved value, live or last known: the same quiet time', async () => {
    const s = await shell()
    await s.report({ ...quiet, lastInputAt: at(1), lastOutputAt: at(3) }, at(3))
    const now = Date.parse(at(3)) + 600_000
    const live = await s.reading()
    expect(live?.state).toBe('live')
    // The quiet time runs from the latest of the input, the output, the last-active time and the
    // last start, as before this task (`shellQuietMs`).
    expect(shellActivityInputs(now, s.session(), live?.value)).toEqual({
      hasInput: true,
      quietMs: 600_000,
    })
    // A server that just started, no machine linked: the value is last known, and the rule
    // takes it all the same. The first server's link row goes, as at its stop (POD-8162).
    await releaseInProcessLinks(s.store)
    const reg2 = await SessionRegistry.create(s.store, undefined, { instanceId: 'default' })
    registries.push(reg2)
    const known = await reg2.modules.savedReadings!.readSavedReading(
      'session.activity',
      s.sessionId as SessionId,
    )
    expect(known?.state).toBe('lastKnown')
    expect(shellActivityInputs(now, s.session(), known?.value)).toEqual({
      hasInput: true,
      quietMs: 600_000,
    })
    // Active: no quiet time at all.
    await s.report({ ...quiet, active: true, lastInputAt: at(4), lastOutputAt: at(4) }, at(4))
    expect(shellActivityInputs(now, s.session(), (await s.reading())?.value).quietMs).toBe(0)
  })

  it('(3) input after an offer hides it in one captured change; a re-offer shows again', async () => {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    await attachHostDaemon(reg, () => {})
    const machineId = reg.sessionStore.hostMachine!.id
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    const sessions = reg.modules.sessions
    // The offer is a row write (POD-8156); the resident copy is what the reports below act on.
    await sessions.residency.ensure(sessionId, 'test fixture')
    await sessionColumns(reg).setOffer(sessions.serverWriter, {
      sessionId,
      message: 'Ready',
      actions: [],
    })
    const offerAt = Date.parse(sessions.sessions.get(sessionId)!.offer!.createdAt)
    const time = (ms: number) => new Date(offerAt + ms).toISOString()
    const offered = async () => (await store.sessions.listOffers())[sessionId] !== undefined
    const asks = async () =>
      (
        await storeSql(store).get<{ asks: number }>(
          sql`SELECT CASE WHEN asks_user THEN 1 ELSE 0 END AS asks FROM sessions WHERE id = ${sessionId}`,
        )
      )?.asks
    const activity = (input: string | null, observedAt: string) =>
      reportToServer(reg, machineId, 'sessionActivity', {
        sessionId,
        active: true,
        busy: false,
        lastInputAt: input,
        lastHumanInputAt: null,
        lastOutputAt: null,
        activityAt: null,
        submittedAt: null,
        personSubmittedAt: null,
        observedAt,
      })
    // Input from before the offer leaves it shown.
    await activity(time(-1_000), time(1))
    expect(await offered()).toBe(true)
    expect(await asks()).toBe(1)
    // Input after it hides it: one change of the session record, nothing else.
    const from = (await store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0
    await activity(time(1_000), time(1_000))
    expect(await offered()).toBe(false)
    const changes = await store.sync.changesSince(from, 10_000)
    expect(changes.map((change) => [change.entity, change.entityId])).toEqual([
      ['session', sessionId],
    ])
    expect(await asks()).toBe(0)
    // A new offer shows again.
    await sessionColumns(reg).setOffer(sessions.serverWriter, {
      sessionId,
      message: 'Again',
      actions: [],
    })
    expect(await offered()).toBe(true)
    expect(await asks()).toBe(1)
  })

  // R2, with point 3: the report whose input hides the offer also retires it (its row goes) when a
  // person typed and the session works since after the offer; input from no person (mail) hides
  // it and leaves the row.
  it.each([
    { person: true, row: 'retired' },
    { person: false, row: 'kept' },
  ])('retires an offer a person typed after while the session works since after it (person: $person, row $row)', async ({
    person,
  }) => {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    await attachHostDaemon(reg, () => {})
    const machineId = reg.sessionStore.hostMachine!.id
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/p',
    })
    await reg.modules.sessions.residency.ensure(sessionId, 'test fixture')
    await sessionColumns(reg).setOffer(reg.modules.sessions.serverWriter, {
      sessionId,
      message: 'Ready to merge',
      actions: [],
    })
    const createdAt = reg.modules.sessions.sessions.get(sessionId)!.offer!.createdAt
    const later = (ms: number) => new Date(Date.parse(createdAt) + ms).toISOString()
    // The agent state got ahead of the input that opened the turn.
    await reportToServer(reg, machineId, 'sessionAgentState', {
      sessionId,
      state: { phase: 'working', since: later(2_000), nativeSubagentCount: 0 },
    })
    expect(reg.modules.sessions.sessions.get(sessionId)!.offer).toBeDefined()
    await reportToServer(reg, machineId, 'sessionActivity', {
      sessionId,
      active: true,
      busy: false,
      lastInputAt: later(1_000),
      lastHumanInputAt: person ? later(1_000) : null,
      lastOutputAt: null,
      activityAt: null,
      submittedAt: null,
      personSubmittedAt: null,
      observedAt: later(1_000),
    })
    expect(reg.modules.sessions.sessions.get(sessionId)!.offer).toBeUndefined()
    await vi.waitFor(async () =>
      expect(await store.sessions.offerCreatedAt(sessionId)).toBe(person ? undefined : createdAt),
    )
  })
})

describe('submitted input in the sessionActivity report (POD-8054)', () => {
  /** The session's change-log entries since `from`. */
  const sessionChanges = async (s: Awaited<ReturnType<typeof shell>>, from: number) =>
    (await s.store.sync.changesSince(from, 10_000)).filter(
      (change) => change.entity === 'session' && change.entityId === s.sessionId,
    )
  const head = async (s: Awaited<ReturnType<typeof shell>>) =>
    (await s.store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0

  it('(6) a person submit and a delivered message each move lastActiveAt once; keystrokes and a repeat move nothing', async () => {
    const s = await shell(undefined, 'claude-code')
    // Working already: active, its times moving.
    await s.report({ ...quiet, active: true, lastOutputAt: at(1), activityAt: at(1) }, at(1))
    const from = await head(s)
    // A person submits (a typed Enter, or a message the person sent).
    const typed = {
      ...quiet,
      active: true,
      lastInputAt: at(10),
      lastHumanInputAt: at(10),
      submittedAt: at(10),
      personSubmittedAt: at(10),
      lastOutputAt: at(9),
      activityAt: at(9),
    }
    await s.report(typed, at(10))
    expect(s.session().lastActiveAt).toBe(at(10))
    expect(await sessionChanges(s, from)).toHaveLength(1)
    // Ten keystrokes without CR or LF: the input time moves, no submit, no record change.
    for (let i = 11; i <= 20; i++) {
      await s.report({ ...typed, lastInputAt: at(i), lastHumanInputAt: at(i) }, at(i))
    }
    expect(s.session().lastActiveAt).toBe(at(10))
    expect(await sessionChanges(s, from)).toHaveLength(1)
    // A delivered message starts a turn: a submit of no person.
    const delivered = { ...typed, lastInputAt: at(30), submittedAt: at(30) }
    await s.report(delivered, at(30))
    expect(s.session().lastActiveAt).toBe(at(30))
    expect((await s.row()).lastActiveAt).toBe(at(30))
    expect(await sessionChanges(s, from)).toHaveLength(2)
    // The same report again (a batch resent): nothing.
    await s.report(delivered, at(30))
    expect(await sessionChanges(s, from)).toHaveLength(2)
    expect(await s.reading()).toMatchObject({
      value: { submittedAt: at(30), personSubmittedAt: at(10), activityAt: at(9) },
    })
  })

  it("a shell's command line is its busy edge and its submit in one write", async () => {
    const s = await shell()
    await s.report({ ...quiet, active: true, lastOutputAt: at(1) }, at(1))
    const from = await head(s)
    await s.report(
      {
        ...quiet,
        active: true,
        busy: true,
        lastInputAt: at(5),
        lastHumanInputAt: at(5),
        submittedAt: at(5),
        personSubmittedAt: at(5),
        lastOutputAt: at(1),
      },
      at(5),
    )
    expect(s.session().lastActiveAt).toBe(at(5))
    expect(await sessionChanges(s, from)).toHaveLength(1)
  })

  it('(5, 11) a person submits into an active session: the next report hides the offer, the working turn keeps it hidden', async () => {
    const s = await shell(undefined, 'claude-code')
    const sessions = s.reg.modules.sessions
    await sessionColumns(s.reg).setOffer(sessions.serverWriter, {
      sessionId: s.sessionId,
      message: 'Ready to merge',
      actions: [],
    })
    const createdAt = s.session().offer!.createdAt
    const past = (ms: number) => new Date(Date.parse(createdAt) + ms).toISOString()
    // The submit alone, no typed time newer than the offer: the submit hides and counts.
    await s.report(
      {
        ...quiet,
        active: true,
        lastOutputAt: null,
        submittedAt: past(1_000),
        personSubmittedAt: past(1_000),
      },
      past(1_000),
    )
    expect(s.session().offer).toBeUndefined()
    expect((await s.store.sessions.listOffers())[s.sessionId]).toBeUndefined()
    // The turn the message opened works since after the offer: the offer stays gone.
    await reportToServer(s.reg, s.machineId, 'sessionAgentState', {
      sessionId: s.sessionId,
      state: { phase: 'working', since: past(2_000), nativeSubagentCount: 0 },
    })
    expect(s.session().offer).toBeUndefined()
    expect((await s.store.sessions.listOffers())[s.sessionId]).toBeUndefined()
  })

  it('(5) R2 takes a person submit: the activity after a working state retires the offer row', async () => {
    const s = await shell(undefined, 'claude-code')
    const sessions = s.reg.modules.sessions
    await sessionColumns(s.reg).setOffer(sessions.serverWriter, {
      sessionId: s.sessionId,
      message: 'Ready to merge',
      actions: [],
    })
    const createdAt = s.session().offer!.createdAt
    const past = (ms: number) => new Date(Date.parse(createdAt) + ms).toISOString()
    await reportToServer(s.reg, s.machineId, 'sessionAgentState', {
      sessionId: s.sessionId,
      state: { phase: 'working', since: past(2_000), nativeSubagentCount: 0 },
    })
    // No typed time of a person newer than the offer: only the person's submit.
    await s.report(
      {
        ...quiet,
        active: true,
        lastOutputAt: null,
        submittedAt: past(1_000),
        personSubmittedAt: past(1_000),
      },
      past(1_000),
    )
    await vi.waitFor(async () =>
      expect(await s.store.sessions.offerCreatedAt(s.sessionId as SessionId)).toBeUndefined(),
    )
  })
})

describe('the record is written on events that matter (POD-8055)', () => {
  const T0 = Date.parse('2999-01-01T00:00:00.000Z')
  const MIN = 60_000
  const t = (ms: number) => new Date(T0 + ms).toISOString()

  /** `count` bound agent sessions on one issue, with the daemon's reports and the two unread rules. */
  async function issueAgents(count = 1) {
    const store = await openTestStore(':memory:')
    const machineId = store.hostMachine!.id
    await store.repos.addRepo('/r', machineId)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    await attachHostDaemon(reg)
    const writer = reg.modules.issues.reports.store.serverWriter
    const issue = await reg.modules.issues.crud.create(writer, {
      repoPath: '/r',
      title: 'Activity',
      startNow: false,
    })
    const ids: SessionId[] = []
    for (let i = 0; i < count; i++) {
      const { sessionId } = await reg.modules.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/r',
        issueId: issue.id,
      })
      await reg.gateway.routeDaemonFrame(machineId, {
        type: 'bind',
        sessionId,
        cmd: 'claude',
        cwd: '/r',
        agentKind: 'claude-code',
        geometry: { cols: 80, rows: 24 },
      })
      // The fixture daemon's own run-end report goes first (POD-8305).
      await runEnded(reg, sessionId)
      ids.push(sessionId as SessionId)
    }
    /** The daemon's stamp: strictly increasing, as its value store keeps it. */
    let stamp = T0
    const activityBody = (sessionId: SessionId, activityAt: string, observedAt?: string) => ({
      sessionId,
      ...quiet,
      active: true,
      lastOutputAt: null,
      activityAt,
      observedAt: observedAt ?? new Date(++stamp).toISOString(),
    })
    let readAt: string | null = null
    const record = async (sessionId: SessionId) => (await store.sessions.getSession(sessionId))!
    return {
      reg,
      store,
      machineId,
      ids,
      /** The machine's activity value: the fine activity time at `activityAt`. */
      activity: (sessionId: SessionId, activityAt: string, observedAt?: string) =>
        reportToServer(
          reg,
          machineId,
          'sessionActivity',
          activityBody(sessionId, activityAt, observedAt),
        ),
      activityBody,
      state: (sessionId: SessionId, phase: 'working' | 'idle', since: string) =>
        reportToServer(reg, machineId, 'sessionAgentState', {
          sessionId,
          state: { phase, since, nativeSubagentCount: 0 },
        }),
      /** The three stops: the process exit (W4), the machine's park (W1), a person's stop. */
      stop: async (sessionId: SessionId, how: 'exit' | 'park' | 'person') => {
        if (how === 'exit')
          await reg.gateway.routeDaemonFrame(machineId, { type: 'agentExit', sessionId, code: 0 })
        else if (how === 'park')
          await reportToServer(reg, machineId, 'sessionEnded', {
            sessionId,
            end: { kind: 'parked', because: 'memory' },
          })
        else {
          // Rows only: this process's copy follows the row a moment later.
          await reg.modules.issueSessionLifecycle.stopSession({ sessionId })
          await vi.waitFor(() =>
            expect(['starting', 'live']).not.toContain(
              reg.modules.sessions.sessions.get(sessionId)?.status,
            ),
          )
        }
        await reg.machineReports.settled()
      },
      record,
      read: async (at?: string) => {
        await reg.modules.issues.crud.markIssueRead(writer, issue.id, at)
        readAt = (await reg.modules.issues.reports.store.issueOverlay(issue.id)).readAt ?? null
      },
      /** Unread by the server's `computeUnread` and by the client app's rule, which agree. */
      unread: async () => {
        const server = await reg.modules.issues.reports.unreadFor(issue.id)
        const row = (await store.issues.getIssue(issue.id))!
        const sessions = await Promise.all(ids.map(record))
        const client = subtreeUnread({ readAt, updatedAt: row.updatedAt, sessions })
        expect(client).toBe(server)
        return server
      },
      sessionChanges: async (from: number, sessionId: SessionId) =>
        (await store.sync.changesSince(from, 10_000)).filter(
          (change) => change.entity === 'session' && change.entityId === sessionId,
        ),
      lastSeq: async () => (await store.sync.changesSince(0, 10_000)).at(-1)?.seq ?? 0,
    }
  }

  it('(2) thirty minutes of activity in a turn append no session change after its start (before: six)', async () => {
    const w = await issueAgents()
    const [id] = w.ids as [SessionId]
    await w.state(id, 'working', t(0))
    const start = (await w.record(id)).lastActiveAt
    const from = await w.lastSeq()
    // The daemon sets the activity value once a minute while runtime events come every 5 s.
    for (let minute = 1; minute <= 30; minute++) await w.activity(id, t(minute * MIN))
    expect(await w.sessionChanges(from, id)).toEqual([])
    expect((await w.record(id)).lastActiveAt).toBe(start)
  })

  it('(3) read at minute 1 of a 20 minute turn: unread only when the turn ends', async () => {
    const w = await issueAgents()
    const [id] = w.ids as [SessionId]
    await w.state(id, 'working', t(0))
    await w.read(t(MIN))
    expect(await w.unread()).toBe(false)
    for (let minute = 2; minute <= 20; minute++) {
      await w.activity(id, t(minute * MIN))
      expect(await w.unread()).toBe(false)
    }
    await w.state(id, 'idle', t(20 * MIN))
    expect(await w.unread()).toBe(true)
  })

  for (const how of ['exit', 'park', 'person'] as const) {
    it(`(4a, 7) killed at minute 20 by ${how}, the final value first: unread at the stop`, async () => {
      const w = await issueAgents()
      const [id] = w.ids as [SessionId]
      await w.state(id, 'working', t(0))
      await w.read(t(MIN))
      await w.activity(id, t(20 * MIN))
      expect(await w.unread()).toBe(false)
      await w.stop(id, how)
      const row = await w.record(id)
      expect(row.status === 'hibernated' || row.status === 'exited').toBe(true)
      expect(row.lastActiveAt).toBe(t(20 * MIN))
      expect(await w.unread()).toBe(true)
    })

    it(`(4b) killed at minute 20 by ${how}, the final value after the stop: unread when it arrives`, async () => {
      const w = await issueAgents()
      const [id] = w.ids as [SessionId]
      await w.state(id, 'working', t(0))
      const start = (await w.record(id)).lastActiveAt
      await w.read(t(MIN))
      await w.stop(id, how)
      expect((await w.record(id)).lastActiveAt).toBe(start)
      expect(await w.unread()).toBe(false)
      w.reg.modules.sessions.residency.sweep()
      await w.activity(id, t(20 * MIN))
      const row = await w.record(id)
      expect(row.status === 'hibernated' || row.status === 'exited').toBe(true)
      expect(row.lastActiveAt).toBe(t(20 * MIN))
      expect(await w.unread()).toBe(true)
      // Saved at rest: a session that does not run is neither busy nor active.
      expect((await w.store.savedReadings.sessionActivities([id])).get(id)?.value).toMatchObject({
        busy: false,
        active: false,
        activityAt: t(20 * MIN),
      })
    })
  }

  it('(5) an idle session parked two hours after its turn writes no last-active time and stays read', async () => {
    const w = await issueAgents()
    const [id] = w.ids as [SessionId]
    await w.state(id, 'working', t(0))
    await w.activity(id, t(20 * MIN))
    await w.state(id, 'idle', t(20 * MIN))
    await w.read(t(21 * MIN))
    await w.stop(id, 'park')
    expect(await w.record(id)).toMatchObject({ status: 'hibernated', lastActiveAt: t(20 * MIN) })
    expect(await w.unread()).toBe(false)
  })

  it('(5) two hundred idle sessions parked in one sweep change no last-active time', async () => {
    const w = await issueAgents(200)
    await reportBatchToServer(
      w.reg,
      w.machineId,
      w.ids.map((sessionId) => ({
        kind: 'sessionAgentState' as const,
        body: { sessionId, state: { phase: 'idle', since: t(20 * MIN), nativeSubagentCount: 0 } },
      })),
    )
    await reportBatchToServer(
      w.reg,
      w.machineId,
      w.ids.map((sessionId) => ({
        kind: 'sessionActivity' as const,
        body: w.activityBody(sessionId, t(20 * MIN)),
      })),
    )
    await reportBatchToServer(
      w.reg,
      w.machineId,
      w.ids.map((sessionId) => ({
        kind: 'sessionEnded' as const,
        body: { sessionId, end: { kind: 'parked', because: 'count' } },
      })),
    )
    const rows = await Promise.all(w.ids.map(w.record))
    expect(rows.filter((row) => row.status === 'hibernated')).toHaveLength(200)
    expect(rows.filter((row) => row.lastActiveAt !== t(20 * MIN))).toEqual([])
  })

  it('(6) a runtime event of an idle session reaches the record at the park, not before', async () => {
    const w = await issueAgents()
    const [id] = w.ids as [SessionId]
    await w.state(id, 'working', t(0))
    await w.state(id, 'idle', t(20 * MIN))
    await w.read(t(21 * MIN))
    await w.activity(id, t(60 * MIN))
    expect((await w.record(id)).lastActiveAt).toBe(t(20 * MIN))
    expect(await w.unread()).toBe(false)
    await w.stop(id, 'park')
    expect((await w.record(id)).lastActiveAt).toBe(t(60 * MIN))
    expect(await w.unread()).toBe(true)
  })

  it('(8) of two parked sessions the later worker is the most recent; a read covers its final time', async () => {
    const w = await issueAgents(2)
    const [early, late] = w.ids as [SessionId, SessionId]
    for (const id of w.ids) await w.state(id, 'working', t(0))
    await w.activity(early, t(5 * MIN))
    await w.activity(late, t(10 * MIN))
    for (const id of w.ids) await w.stop(id, 'park')
    // The mail wake and the resume picks sort by the record's time.
    expect((await w.record(early)).lastActiveAt).toBe(t(5 * MIN))
    expect((await w.record(late)).lastActiveAt).toBe(t(10 * MIN))
    expect(await w.unread()).toBe(true)
    // markRead without a time takes the covering time: the records' final times.
    await w.read()
    expect(await w.unread()).toBe(false)
  })

  it('(9) a final value delivered twice moves the record once; an older one and a tombstoned session move nothing', async () => {
    const w = await issueAgents()
    const [id] = w.ids as [SessionId]
    await w.state(id, 'working', t(0))
    await w.stop(id, 'exit')
    const from = await w.lastSeq()
    const observedAt = t(20 * MIN)
    await w.activity(id, t(20 * MIN), observedAt)
    await w.activity(id, t(20 * MIN), observedAt)
    expect(await w.sessionChanges(from, id)).toHaveLength(1)
    // Same machine, older observation: the saved value is newer, nothing moves.
    await w.activity(id, t(30 * MIN), t(10 * MIN))
    expect((await w.record(id)).lastActiveAt).toBe(t(20 * MIN))
    await w.reg.modules.sessions.killSession(w.reg.modules.sessions.serverWriter, {
      sessionId: id,
    })
    expect(
      await reportToServer(w.reg, w.machineId, 'sessionActivity', w.activityBody(id, t(40 * MIN))),
    ).toBe('not-yours')
  })
})

describe('a terminal size the daemon reported (POD-7678, 25)', () => {
  it('is in the row after an immediate restart, with no 12-second write', async () => {
    const s = await shell()
    await s.reg.gateway.routeDaemonFrame(s.machineId, {
      type: 'geometryApplied',
      sessionId: s.sessionId,
      geometry: { cols: 132, rows: 40 },
    } as never)
    // The server stops at once: no timer is left to write the size.
    await s.reg.dispose()
    registries.splice(registries.indexOf(s.reg), 1)
    expect(await s.store.sessions.getSession(s.sessionId as SessionId)).toMatchObject({
      geometry: { cols: 132, rows: 40 },
    })
  })
})
