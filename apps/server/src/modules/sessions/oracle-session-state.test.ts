import { attachTestClient } from '../../test-support/client-transport'
import { relayFeed } from '../../test-support/relay-feed'
/**
 * ORACLE — session-state session writes (POD-379 for POD-312 / POD-380).
 *
 * rename · setArchived · markRead / markUnread · setWorkState · setIssueId ·
 * snoozes · pins · tab order · composer drafts · the wake fence (POD-1472).
 *
 * Each one pins: what is PERSISTED, what is VOLATILE, what is FANNED OUT to
 * other clients, and the precedence rule the write obeys. See oracle-support.ts
 * for the must-not-change / will-change contract.
 */

import { randomUUID } from 'node:crypto'
import { sessionUnread } from '@podium/client-core/values'
import {
  asMutationId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
} from '@podium/model'
import { CLIENT_WIRE_VERSION, type ServerMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { agentStateNow, saveAgentState } from '../../test-support/agent-state-body'
import { reportToServer } from '../../test-support/machine-reports'
import { openParkCommands } from '../../test-support/park-commands'
import { agentNameRow } from '../../test-support/session-name'
import { runEnded, runStarted } from '../../test-support/session-run'
import {
  disposeOracles,
  MUST_NOT_CHANGE,
  makeOracle,
  type Oracle,
  provisional,
  waitFor,
} from './oracle-support'

afterEach(() => disposeOracles())

/** The resume ref the wake tests park and wake a conversation under. */
const RESUME = { kind: 'claude-session', value: 'native-fence-1' } as const

/** Bind the process and wait until the daemon's run result is stored. */
async function bindSession(o: Oracle, sessionId: SessionId): Promise<void> {
  await o.reg.gateway.routeDaemonFrame(o.machineId, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/p',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  await runEnded(o.reg, sessionId)
}

/** Bind a created session as a live, idle claude-code agent with a resume ref. */
async function goLive(o: Oracle, sessionId: SessionId): Promise<void> {
  await bindSession(o, sessionId)
  await o.reg.gateway.routeDaemonFrame(o.machineId, {
    type: 'sessionResumeRef',
    sessionId,
    resume: RESUME,
    confidence: 'exact',
  })
  await reportToServer(o.reg, o.machineId, 'sessionAgentState', {
    sessionId,
    state: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
  })
}

/**
 * Every frame that would end a session's process. Since POD-7756 a park sends
 * none: it is one stored `session.park` machine command ({@link parksOf}).
 */
const retirements = (daemon: ControlMessage[], sessionId: SessionId) =>
  daemon.filter((m) => m.type === 'kill' && m.sessionId === sessionId)

/** The session's park commands that have not ended (POD-7756). */
const parksOf = (o: { store: SessionStore }, sessionId: SessionId) =>
  openParkCommands(o.store, sessionId)

/** Every spawn frame the server sent for one session, in order. */
const spawnFrames = (daemon: ControlMessage[], sessionId: SessionId) =>
  daemon.filter(
    (m): m is Extract<ControlMessage, { type: 'spawn' }> =>
      m.type === 'spawn' && m.sessionId === sessionId,
  )

const sessionChanges = (client: ServerMessage[], sessionId: string) =>
  client.flatMap((message) =>
    message.type === 'feedDelta'
      ? message.changes.filter(
          (change) => change.entity === 'session' && change.entityId === sessionId,
        )
      : [],
  )

const lastSession = (client: ServerMessage[], sessionId: string) =>
  sessionChanges(client, sessionId)
    .filter((change) => change.op === 'upsert')
    .at(-1)?.value as { name?: string; readAt?: string; draftUpdatedAt?: string } | undefined

/** `sessions.setIssueId` is on `sync.submit` only (POD-6416). */
async function setIssueId(o: Oracle, sessionId: SessionId, issueId: string | null): Promise<void> {
  const reply = await o.call.sync.submit({
    mutationId: asMutationId(`m-issue-${randomUUID()}`),
    command: 'sessions.setIssueId',
    version: 1,
    input: { sessionId, issueId },
  })
  if (reply.outcome !== 'applied') throw new Error(`setIssueId refused: ${JSON.stringify(reply)}`)
}

describe('oracle: rename (the curated name slot)', () => {
  it(`${MUST_NOT_CHANGE}: rename trims, persists the name, and stamps nameSource 'user'`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.rename({ sessionId, name: '  Deploy pipeline  ' })

    expect(await o.meta(sessionId)).toMatchObject({ name: 'Deploy pipeline', nameSource: 'user' })
    const row = (await o.store.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(row).toMatchObject({ name: 'Deploy pipeline', nameSource: 'user' })
    await waitFor(
      () => lastSession(o.client, sessionId)?.name === 'Deploy pipeline',
      'the rename to reach the attached client',
    )
  })

  it(`${MUST_NOT_CHANGE}: clearing the name (empty string) also clears nameSource, so an agent may name it again`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await o.call.sessions.rename({ sessionId, name: 'Human pick' })

    await o.call.sessions.rename({ sessionId, name: '' })

    // An empty curated name is OMITTED from the wire, not sent as ''.
    expect((await o.meta(sessionId)).name).toBeUndefined()
    expect((await o.meta(sessionId)).nameSource).toBeUndefined()
    // The precedence rule that depends on it: with the stamp gone, the agent wins.
    expect(
      await agentNameRow(o.reg, {
        sessionId,
        name: 'agent pick',
      }),
    ).toEqual({
      ok: true,
      name: 'agent pick',
    })
    expect(await o.meta(sessionId)).toMatchObject({ name: 'agent pick', nameSource: 'agent' })
  })

  it(`${MUST_NOT_CHANGE}: a user-set name is sovereign — setAgentName refuses it and returns a reason instead of throwing`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await o.call.sessions.rename({ sessionId, name: 'Human pick' })

    const refused = await agentNameRow(o.reg, {
      sessionId,
      name: 'agent pick',
    })

    expect(refused.ok).toBe(false)
    expect(refused.name).toBe('Human pick')
    expect(typeof refused.reason).toBe('string')
    expect(await o.meta(sessionId)).toMatchObject({ name: 'Human pick', nameSource: 'user' })
  })

  it(`${MUST_NOT_CHANGE}: an agent may overwrite its OWN earlier agent-set name`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await agentNameRow(o.reg, {
      sessionId,
      name: 'first guess',
    })

    expect(
      (
        await agentNameRow(o.reg, {
          sessionId,
          name: 'second guess',
        })
      ).ok,
    ).toBe(true)
    expect(await o.meta(sessionId)).toMatchObject({ name: 'second guess', nameSource: 'agent' })
  })
})

describe('oracle: setArchived', () => {
  it(`${MUST_NOT_CHANGE}: archiving persists the flag AND parks a running session, keeping readAt untouched`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'bash',
      cwd: '/p',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })
    await o.call.sessions.markRead({ sessionId })
    const readAtBefore = (await o.meta(sessionId)).readAt
    expect(readAtBefore).not.toBeNull()
    o.daemon.length = 0

    await o.call.sessions.setArchived({ sessionId, archived: true })

    const meta = await o.meta(sessionId)
    // Archive stops the process (POD-108): a shell keeps its resume-free park.
    expect(meta.archived).toBe(true)
    expect(meta.status).toBe('hibernated')
    expect(meta.stopReason).toBe('parent')
    expect(typeof meta.stoppedAt).toBe('string')
    // Archiving IS the acknowledgment — it must not resurface as unread.
    expect(meta.readAt).toBe(readAtBefore)
    // The park is one stored machine command (POD-7756); nothing goes on the link with it.
    expect(await parksOf(o, sessionId)).toHaveLength(1)
    expect(retirements(o.daemon, sessionId)).toEqual([])
  })

  it(`${MUST_NOT_CHANGE}: unarchiving does NOT resurrect the process — that stays an explicit resume`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'bash',
      cwd: '/p',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })
    await o.call.sessions.setArchived({ sessionId, archived: true })
    const spawnsAfterArchive = o.daemon.filter((m) => m.type === 'spawn').length

    await o.call.sessions.setArchived({ sessionId, archived: false })

    expect(await o.meta(sessionId)).toMatchObject({ archived: false, status: 'hibernated' })
    expect(o.daemon.filter((m) => m.type === 'spawn')).toHaveLength(spawnsAfterArchive)
  })

  it(`${MUST_NOT_CHANGE}: archiving an already-parked session does not re-kill it`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
    expect((await o.meta(sessionId)).status).toBe('exited')
    // A re-park would be a park command (POD-7756) or a frame: both are counted.
    const retirementsBefore = retirements(o.daemon, sessionId).length

    await o.call.sessions.setArchived({ sessionId, archived: true })

    expect(await o.meta(sessionId)).toMatchObject({ archived: true, status: 'exited' })
    expect(retirements(o.daemon, sessionId)).toHaveLength(retirementsBefore)
    expect(await parksOf(o, sessionId)).toEqual([])
  })
})

describe('oracle: read state', () => {
  for (const afterRead of [false, true]) {
    it(`${MUST_NOT_CHANGE}: a finished turn reported a minute late ${afterRead ? 'reopens unread after' : 'stays read before'} readAt (POD-8051; design section 11, point 9)`, async () => {
      let now = Date.now()
      const o = await makeOracle({ now: () => now })
      const machineId = o.store.hostMachine!.id
      const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
      await runStarted(o.reg, sessionId)
      now += 10_000
      const observedAt = new Date(now - 1_000).toISOString()
      const readAt = new Date(now).toISOString()
      await o.call.sessions.markRead({ sessionId, readAt: observedAt })
      expect(await o.store.sessions.getReadAt(firstAdminMemberId(), sessionId)).toBe(readAt)
      expect((await o.meta(sessionId)).unread).toBe(false)
      const eventAt = new Date(now + (afterRead ? 1_000 : -1_000)).toISOString()
      now = Date.parse(eventAt) + 60_000
      // Activity and a submitted input are nothing to read (POD-9453): the finished turn is.
      await reportToServer(o.reg, machineId, 'sessionActivity', {
        sessionId,
        active: false,
        busy: false,
        lastInputAt: eventAt,
        lastHumanInputAt: eventAt,
        lastOutputAt: null,
        activityAt: new Date(now).toISOString(),
        submittedAt: eventAt,
        personSubmittedAt: eventAt,
        observedAt: new Date(now).toISOString(),
      })
      expect((await o.meta(sessionId)).unread).toBe(false)
      await reportToServer(o.reg, machineId, 'sessionAgentState', {
        sessionId,
        state: { phase: 'idle', since: eventAt, nativeSubagentCount: 0, idle: { kind: 'done' } },
      })
      const { turnFinishedAt } = (await agentStateNow(o.store, sessionId))!
      expect(turnFinishedAt).toBe(eventAt)
      const running = await o.meta(sessionId)
      expect(running.readAt).toBe(readAt)
      // The client predicate over what the server saved, and the server's own rule for a receipt.
      expect(sessionUnread({ readAt, turnFinishedAt })).toBe(afterRead)
      // Stopped: the record alone says it.
      await o.reg.gateway.routeDaemonFrame(machineId, { type: 'agentExit', sessionId, code: 0 })
      await vi.waitFor(async () =>
        expect((await o.store.sessions.getSession(sessionId))?.finalTurnFinishedAt).toBe(eventAt),
      )
      const stopped = await o.meta(sessionId)
      expect(stopped.turnFinishedAt).toBe(eventAt)
      expect(sessionUnread({ readAt, turnFinishedAt: stopped.turnFinishedAt })).toBe(afterRead)
    })
  }

  it(`${MUST_NOT_CHANGE}: keeps post-read grace when a quiet historical session is viewed (design section 11, point 9)`, async () => {
    let now = Date.parse('2026-10-29T12:00:00.000Z')
    const o = await makeOracle({ now: () => now })
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const seen = (await o.store.sessions.getSession(sessionId))!.createdAt
    now += 2 * 24 * 60 * 60 * 1000
    await o.call.sessions.markRead({ sessionId, readAt: seen })
    expect(await o.store.sessions.getReadAt(firstAdminMemberId(), sessionId)).toBe(
      new Date(now).toISOString(),
    )
  })
  it(`${MUST_NOT_CHANGE}: a delayed receipt never covers a turn that finished after it, and cursors stay independent (design section 11, point 9)`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const other = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, other.sessionId)
    const seen = '2026-01-01T12:00:00.000Z'
    const turnFinishedAt = '2026-01-01T13:00:00.000Z'
    await saveAgentState(o.store, sessionId, {
      state: 'idle',
      since: turnFinishedAt,
      outcome: 'done',
      turnFinishedAt,
    })
    await o.call.sessions.markRead({ sessionId, readAt: seen })
    expect(await o.store.sessions.getReadAt(firstAdminMemberId(), sessionId)).toBe(seen)
    expect(await o.store.sessions.getReadAt(firstAdminMemberId(), other.sessionId)).toBeNull()
    // This receipt predates the session's last result, so that result must
    // remain unread even though the delayed receipt just reached us.
    expect(sessionUnread({ readAt: seen, turnFinishedAt })).toBe(true)
    await o.call.sessions.markRead({ sessionId, readAt: '2025-01-01T12:00:00.000Z' })
    expect(await o.store.sessions.getReadAt(firstAdminMemberId(), sessionId)).toBe(seen)
    await o.call.sessions.markUnread({ sessionId })
    expect(await o.store.sessions.getReadAt(firstAdminMemberId(), sessionId)).toBeNull()
    await o.call.sessions.markRead({ sessionId })
    expect((await o.meta(sessionId)).unread).toBe(false)
  })
  // RESOLVED by POD-1076 (was: will-change "readAt becomes per-user once POD-1077
  // makes fan-out per-principal; POD-380 left the row in place"). The storage half
  // is done: `sessions.read_at` is gone and the marker lives in
  // `session_user_state` keyed (user_id, session_id).
  //
  // What is asserted here is now the RESIDUAL, and it is a property of the FEED,
  // not of the storage: the broadcast is still unscoped (ADR 2 D2), so both
  // clients — which are two DEVICES of the same person, not two people — see the
  // same value. POD-1077 makes fan-out per-principal; nothing about this row
  // changes when it does, because the row already has an owner.
  it(`${MUST_NOT_CHANGE}: readAt is stored PER USER, and the unscoped feed serves one viewer to every device`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const second: ServerMessage[] = []
    const secondId = attachTestClient(o.reg.clientGateway, (m) => second.push(m))
    await o.reg.clientGateway.routeClientFrame(secondId, {
      type: 'hello',
      caps: ['sync.http.v1'],
      wireVersion: CLIENT_WIRE_VERSION,
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
    })
    // The second device's `/feed` socket: saved data comes there (POD-7769).
    relayFeed(o.reg).attach((m) => second.push(m))

    await o.call.sessions.markRead({ sessionId })

    const readAt = (await o.meta(sessionId)).readAt
    expect(typeof readAt).toBe('string')
    // Both DEVICES of the one principal see the same readAt — the feed is unscoped.
    await waitFor(
      () =>
        second.some(
          (message) =>
            message.type === 'feedDelta' &&
            message.changes.some(
              (change) =>
                change.entity === 'sessionUserState' &&
                change.op === 'upsert' &&
                (change.value as { sessionId?: string; readAt?: string }).sessionId === sessionId &&
                (change.value as { readAt?: string }).readAt === readAt,
            ),
        ),
      "the other client to observe this operator's readAt",
    )

    // THE FLIPPED ASSERTION. It used to read the marker off the SESSION ROW
    // (`loadSessions().find(...).readAt`); that column no longer exists and the
    // value is one user's row. Reading the STORAGE, not merely the wire, is what
    // makes this a measurement of the re-key rather than of the projection that
    // happens to sit on top of it.
    expect(await o.store.sessions.getReadAt(firstAdminMemberId(), sessionId)).toBe(readAt)
    // A DIFFERENT user has no marker for the same session — the property the
    // re-key exists for, and one an instance-wide column could not express.
    expect(await o.store.sessions.getReadAt(asUserId('user:somebody-else'), sessionId)).toBeNull()
  })

  it(`${MUST_NOT_CHANGE}: markRead flips derived unread to false; markUnread clears readAt and flips it back (of a finished turn: design section 11, point 9)`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    expect((await o.meta(sessionId)).unread).toBe(false)
    const machineId = o.store.hostMachine!.id
    const at = new Date(Date.now() - 1_000).toISOString()
    await reportToServer(o.reg, machineId, 'sessionAgentState', {
      sessionId,
      state: { state: 'idle', since: at, outcome: 'done', turnFinishedAt: at },
      observedAt: at,
    })
    await o.reg.gateway.routeDaemonFrame(machineId, { type: 'agentExit', sessionId, code: 0 })
    await vi.waitFor(async () =>
      expect((await o.store.sessions.getSession(sessionId))?.finalTurnFinishedAt).toBe(at),
    )
    expect(await o.meta(sessionId)).toMatchObject({ readAt: null, unread: true })

    await o.call.sessions.markRead({ sessionId })
    expect((await o.meta(sessionId)).unread).toBe(false)

    await o.call.sessions.markUnread({ sessionId })
    expect(await o.meta(sessionId)).toMatchObject({ readAt: null, unread: true })
  })

  it(`${MUST_NOT_CHANGE}: readAt is an ISO-8601 string, not epoch ms (the unread compare is lexical)`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.markRead({ sessionId })

    const readAt = (await o.meta(sessionId)).readAt as string
    expect(readAt).toBe(new Date(readAt).toISOString())
  })
})

describe('oracle: setWorkState', () => {
  it(`${MUST_NOT_CHANGE}: setWorkState persists the value and clearing it with null removes the field from the wire`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.setWorkState({ sessionId, workState: 'testing' })
    expect((await o.meta(sessionId)).workState).toBe('testing')
    expect((await o.store.sessions.loadSessions()).find((r) => r.id === sessionId)?.workState).toBe(
      'testing',
    )

    await o.call.sessions.setWorkState({ sessionId, workState: null })
    expect((await o.meta(sessionId)).workState).toBeUndefined()
    expect(
      (await o.store.sessions.loadSessions()).find((r) => r.id === sessionId)?.workState,
    ).toBeNull()
  })
})

describe('oracle: setIssueId', () => {
  /**
   * WHERE THE NAMING POINT STILL IS (2b803efb5, POD-4165).
   *
   * This used to create the session in the issue's own repo and watch the
   * attach allocate its ref. Since 2b803efb5 an issue exists only in a repo a
   * machine REPORTED, and a reported repo has a prefix — so a session born
   * there is named at BIRTH with a draft ordinal, and a ref once allocated is
   * never reallocated (`prepareRefAllocation` returns early). The attach is
   * still a naming point for a session born OUTSIDE any reported repo, which
   * has no ref until then; that is the session this pins. The born-named arm is
   * pinned beside it so the rule's other half cannot drift silently either.
   */
  it(`${MUST_NOT_CHANGE}: attaching an issue is a NAMING POINT (it allocates a ref letter) for a session born unnamed; detaching is not`, async () => {
    const o = await makeOracle()
    // Issues are placed on a machine that reported their repo (2b803efb5).
    await o.store.repos.addRepo('/p', o.store.hostMachine!.id)
    const issue = await o.reg.issues.crud.create(o.reg.issues.reports.store.serverWriter, {
      repoPath: '/p',
      title: 'target',
      startNow: false,
    })
    // Outside every reported repo: no prefix, so no draft ordinal at birth.
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/scratch' })
    await runStarted(o.reg, sessionId)
    const born = (await o.store.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(born?.refIssueId ?? null).toBeNull()
    expect(born?.refLetter ?? null).toBeNull()
    expect(born?.refDraft ?? null).toBeNull()

    await setIssueId(o, sessionId, issue.id)
    expect((await o.meta(sessionId)).issueId).toBe(issue.id)
    const attached = (await o.store.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(attached?.refIssueId).toBe(issue.id)
    expect(typeof attached?.refLetter).toBe('string')

    await setIssueId(o, sessionId, null)
    expect((await o.meta(sessionId)).issueId).toBeUndefined()
    // The ref allocation is NOT rewound — a detach must not mint a DRAFT ordinal.
    const detached = (await o.store.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(detached?.refIssueId).toBe(issue.id)
    expect(detached?.refLetter).toBe(attached?.refLetter)
    expect(detached?.refDraft ?? null).toBeNull()
  })

  it(`${MUST_NOT_CHANGE}: a session born in a reported repo is named at birth with a draft ordinal, and attaching an issue does not rename it`, async () => {
    const o = await makeOracle()
    await o.store.repos.addRepo('/p', o.store.hostMachine!.id)
    const issue = await o.reg.issues.crud.create(o.reg.issues.reports.store.serverWriter, {
      repoPath: '/p',
      title: 'target',
      startNow: false,
    })
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const born = (await o.store.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(typeof born?.refDraft).toBe('number')

    await setIssueId(o, sessionId, issue.id)

    expect((await o.meta(sessionId)).issueId).toBe(issue.id)
    const attached = (await o.store.sessions.loadSessions()).find((r) => r.id === sessionId)
    expect(attached?.refIssueId ?? null).toBeNull()
    expect(attached?.refLetter ?? null).toBeNull()
    expect(attached?.refDraft).toBe(born?.refDraft)
  })
})

describe('oracle: snoozes', () => {
  // RESOLVED by POD-380 (was: will-change POD-1076 "snooze becomes per-user
  // state"). The characterization is REWRITTEN rather than duplicated: adding a
  // per-user test beside the old one would leave the old one still asserting, and
  // still NAMED for, instance-wide snooze.
  it(`${MUST_NOT_CHANGE}: a snooze is stored against the WRITER's user id, and another user's slice does not contain it`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const until = new Date(Date.now() + 60_000).toISOString()

    const returned = await o.call.snoozes.set({ sessionId, until })

    // The caller's own view is unchanged from before the re-key — the wire shape
    // and the returned map are byte-identical for the single-user case.
    expect(returned).toEqual({ [sessionId]: until })
    expect(await o.call.snoozes.list()).toEqual({ [sessionId]: until })
    expect((await o.meta(sessionId)).snoozedUntil).toBe(until)
    // And the row is KEYED by user: a different principal's slice is empty. This
    // is the assertion the old instance-wide characterization could not make.
    expect(await o.store.sessions.listSnoozes(firstAdminMemberId())).toEqual({
      [sessionId]: until,
    })
    expect(await o.store.sessions.listSnoozes(asUserId('user:somebody-else'))).toEqual({})
  })

  it(`${MUST_NOT_CHANGE}: until=null means "until next message" and never lapses by time`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.snoozes.set({ sessionId, until: null })

    expect(await o.call.snoozes.list()).toEqual({ [sessionId]: null })
    // Housekeeping only drops TIMED snoozes whose deadline passed.
    expect(
      await o.store.sessions.listSnoozes(
        firstAdminMemberId(),
        Date.now() + 10 * 365 * 24 * 3_600_000,
      ),
    ).toEqual({
      [sessionId]: null,
    })
  })

  it(`${MUST_NOT_CHANGE}: a lapsed timed snooze is lazily deleted on read`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const until = new Date(Date.now() + 1_000).toISOString()
    await o.call.snoozes.set({ sessionId, until })

    expect(await o.store.sessions.listSnoozes(firstAdminMemberId(), Date.parse(until) + 1)).toEqual(
      {},
    )
    // The lazy delete is a real write: the row is gone on the next read too.
    expect(
      await o.store.sessions.listSnoozes(firstAdminMemberId(), Date.parse(until) - 500),
    ).toEqual({})
  })

  it(`${MUST_NOT_CHANGE}: clear removes the row and the wire field`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await o.call.snoozes.set({ sessionId, until: null })

    expect(await o.call.snoozes.clear({ sessionId })).toEqual({})
    expect((await o.meta(sessionId)).snoozedUntil).toBeUndefined()
  })
})

describe('oracle: composer drafts', () => {
  // POD-2045 replaced the no-echo policy this used to record. The author is now
  // told which REV its edit became, because a client that holds unsent text has
  // to rebase onto a rev it knows, and the broadcast is where that number lives.
  // Still `provisional`: the op-stream conflict class remains reserved and
  // unbuilt, and it is what would eventually replace this whole shape.
  it(`${provisional('readiness-4', 'composer text is shared-surface state on the reserved, unbuilt op-stream path')}: a draft edit fans out to every client, its author included, carrying the rev it became`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const author: ServerMessage[] = []
    const authorId = attachTestClient(o.reg.clientGateway, (m) => author.push(m))
    const watcher: ServerMessage[] = []
    await o.reg.clientGateway.routeClientFrame(authorId, {
      type: 'hello',
      caps: ['sync.http.v1'],
      wireVersion: CLIENT_WIRE_VERSION,
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
    })
    const watcherId = attachTestClient(o.reg.clientGateway, (m) => watcher.push(m))
    await o.reg.clientGateway.routeClientFrame(watcherId, {
      type: 'hello',
      caps: ['sync.http.v1'],
      wireVersion: CLIENT_WIRE_VERSION,
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
    })

    await o.reg.live.sessions.setSessionDraft({ sessionId, text: 'half typed' }, authorId)

    const shape = expect.objectContaining({
      type: 'sessionDraftChanged',
      sessionId,
      text: 'half typed',
      rev: 1,
    })
    expect(watcher).toContainEqual(shape)
    expect(author).toContainEqual(shape)
  })

  it(`${provisional('readiness-4', 'whole-body draft persistence is current behavior, not the collaborative-text contract')}: text and cleared drafts are committed before the write returns`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.reg.live.sessions.setSessionDraft({ sessionId, text: 'still typing' })
    // POD-8153 arbitrates the draft revision in the stored write. There is no
    // later debounce to wait for: a successful return means the text committed.
    expect((await o.store.sessions.loadDrafts())[sessionId]).toBe('still typing')

    await o.reg.live.sessions.setSessionDraft({ sessionId, text: '' })
    // A cleared composer flushes synchronously: a stale draft must never outlive
    // the message that was sent, even across an immediate restart.
    expect((await o.store.sessions.loadDrafts())[sessionId]).toBeUndefined()
  })

  it(`${provisional('readiness-4', 'draft nonempty state is retained while the document conflict class remains reserved')}: the DRAFT marker flip is broadcast once per start/clear, never per keystroke`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const svc = o.reg.live.sessions

    await svc.setSessionDraft({ sessionId, text: 'a' })
    await waitFor(
      () => lastSession(o.client, sessionId)?.draftUpdatedAt !== undefined,
      'the DRAFT session-state marker to reach the client',
    )
    const broadcastsAfterFirstKeystroke = sessionChanges(o.client, sessionId).length

    await svc.setSessionDraft({ sessionId, text: 'ab' })
    await svc.setSessionDraft({ sessionId, text: 'abc' })

    expect(sessionChanges(o.client, sessionId)).toHaveLength(broadcastsAfterFirstKeystroke)
  })
})

/** A connected `/client` socket of `userId`, its frames collected. */
async function connect(
  o: Oracle,
  userId: string,
  userRole: 'admin' | 'member',
): Promise<{ id: string; frames: ServerMessage[] }> {
  const frames: ServerMessage[] = []
  const id = attachTestClient(o.reg.clientGateway, {
    send: (m: ServerMessage) => frames.push(m),
    userId: asUserId(userId),
    userRole,
  })
  await o.reg.clientGateway.routeClientFrame(id, {
    type: 'hello',
    caps: ['sync.http.v1'],
    wireVersion: CLIENT_WIRE_VERSION,
    clientId: '',
    viewport: { cols: 80, rows: 24, dpr: 1 },
  })
  return { id, frames }
}

const draftFrames = (frames: ServerMessage[], sessionId: string) =>
  frames.filter(
    (m) => m.type === 'sessionDraftChanged' && (m as { sessionId: string }).sessionId === sessionId,
  )

/** An attach refusal echoes a fresh id through the same session-frame queue.
 *  Unlike ping, it cannot overtake an earlier session operation. */
async function echoBarrier(o: Oracle, client: { id: string; frames: ServerMessage[] }) {
  const sessionId = asSessionId(`barrier-${randomUUID()}`)
  await o.reg.clientGateway.routeClientFrame(client.id, { type: 'attach', sessionId })
  const isEcho = (m: ServerMessage) => m.type === 'terminalOutcome' && m.sessionId === sessionId
  await waitFor(() => client.frames.some(isEcho), 'the queued session-frame echo')
  const [echo] = client.frames.splice(client.frames.findIndex(isEcho), 1)
  expect(echo).toMatchObject({ outcome: 'unauthorized' })
}

describe('oracle: denied frames never restore a parked session', () => {
  it(`${MUST_NOT_CHANGE}: a member without reach cannot lease or replay another member’s session`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await goLive(o, sessionId)
    await o.call.sessions.hibernate({ sessionId })
    o.reg.live.sessions.residency.sweep()
    expect(o.reg.live.sessions.sessions.has(sessionId)).toBe(false)
    const member = await connect(o, 'mem_parked_stranger', 'member')
    member.frames.length = 0
    const acquire = vi.spyOn(o.reg.live.sessions.residency, 'acquire')
    const replay = vi.spyOn(o.reg.live.sessions.repository, 'ensureTranscript')
    try {
      for (const frame of [
        { type: 'attach', sessionId },
        { type: 'transcriptSubscribe', sessionId, fromRev: 0 },
        { type: 'setSessionDraft', sessionId, text: 'overwritten' },
        { type: 'draftEdit', sessionId, baseRev: 0, text: 'probe' },
      ] as const) {
        await o.reg.clientGateway.routeClientFrame(member.id, frame)
      }
      await echoBarrier(o, member)
      expect(acquire).not.toHaveBeenCalled()
      expect(replay).not.toHaveBeenCalled()
      expect(o.reg.live.sessions.sessions.has(sessionId)).toBe(false)
      // `/client` carries no saved data (POD-7769): the echo is the only frame.
      expect(member.frames).toEqual([
        { type: 'terminalOutcome', sessionId, outcome: 'unauthorized' },
      ])
    } finally {
      acquire.mockRestore()
      replay.mockRestore()
    }
  })
})

describe("oracle: a draft is its session owner's (POD-7561)", () => {
  // The session's owner is the oracle's caller; the stranger is another member
  // of the same workspace, connected to the same socket gateway, who knows the
  // session id. The private class is owner-only (design §2.3).
  const STRANGER = 'mem_draft_stranger'

  async function world() {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const owner = await connect(o, firstAdminMemberId(), 'admin')
    const stranger = await connect(o, STRANGER, 'member')
    await o.reg.clientGateway.routeClientFrame(owner.id, {
      type: 'draftEdit',
      sessionId,
      baseRev: 0,
      text: 'the owner is mid-sentence',
    })
    await waitFor(
      () => draftFrames(owner.frames, sessionId).length > 0,
      "the owner's draft edit to be confirmed",
    )
    const rev = await o.reg.live.sessions.draftRevision(sessionId)
    expect(rev).toBe(1)
    return { o, sessionId, owner, stranger, rev: rev ?? 0 }
  }

  it(`${MUST_NOT_CHANGE}: another member's edit, clear and legacy write leave the draft untouched and are answered with nothing`, async () => {
    const w = await world()
    w.owner.frames.length = 0
    const attempts = [
      // A fresh edit on the current rev: would apply for the owner.
      { type: 'draftEdit', sessionId: w.sessionId, baseRev: w.rev, text: 'overwritten' },
      // A clear.
      { type: 'draftEdit', sessionId: w.sessionId, baseRev: w.rev, text: '' },
      // A stale rev: the arbitration answers its sender with the CURRENT
      // document, which for a stranger would be reading the owner's text.
      { type: 'draftEdit', sessionId: w.sessionId, baseRev: 0, text: 'probe' },
      // The legacy unconditional write, set and cleared.
      { type: 'setSessionDraft', sessionId: w.sessionId, text: 'overwritten' },
      { type: 'setSessionDraft', sessionId: w.sessionId, text: '' },
    ] as const
    for (const frame of attempts) {
      await w.o.reg.clientGateway.routeClientFrame(w.stranger.id, frame)
    }
    await echoBarrier(w.o, w.stranger)

    expect(await w.o.reg.live.sessions.draftRevision(w.sessionId)).toBe(w.rev)
    expect(draftFrames(w.stranger.frames, w.sessionId)).toEqual([])
    expect(draftFrames(w.owner.frames, w.sessionId)).toEqual([])

    // The owner still has the text: a second device of theirs is replayed it.
    const device = await connect(w.o, firstAdminMemberId(), 'admin')
    await waitFor(
      () => draftFrames(device.frames, w.sessionId).length > 0,
      "the owner's draft to replay to their second device",
    )
    expect(draftFrames(device.frames, w.sessionId)).toEqual([
      expect.objectContaining({ text: 'the owner is mid-sentence', rev: w.rev }),
    ])
  })

  it(`${MUST_NOT_CHANGE}: a refused edit and an edit of no session at all look the same to the sender`, async () => {
    const w = await world()
    const before = w.stranger.frames.length
    await w.o.reg.clientGateway.routeClientFrame(w.stranger.id, {
      type: 'draftEdit',
      sessionId: w.sessionId,
      baseRev: 0,
      text: 'probe',
    })
    await echoBarrier(w.o, w.stranger)
    const afterPrivate = w.stranger.frames.slice(before)
    await w.o.reg.clientGateway.routeClientFrame(w.stranger.id, {
      type: 'draftEdit',
      sessionId: asSessionId('no-such-session'),
      baseRev: 0,
      text: 'probe',
    })
    await echoBarrier(w.o, w.stranger)
    const afterAbsent = w.stranger.frames.slice(before + afterPrivate.length)
    expect(afterPrivate).toEqual([])
    expect(afterAbsent).toEqual([])
  })

  it(`${MUST_NOT_CHANGE}: the owner's edits and clear reach the owner's connections and no one else's`, async () => {
    const w = await world()
    // The stranger never saw the owner's first edit either.
    expect(draftFrames(w.stranger.frames, w.sessionId)).toEqual([])
    const device = await connect(w.o, firstAdminMemberId(), 'admin')
    await waitFor(
      () => draftFrames(device.frames, w.sessionId).length > 0,
      'the replay to the second device',
    )

    await w.o.reg.clientGateway.routeClientFrame(w.owner.id, {
      type: 'draftEdit',
      sessionId: w.sessionId,
      baseRev: w.rev,
      text: 'the owner finished the sentence',
    })
    await w.o.reg.clientGateway.routeClientFrame(w.owner.id, {
      type: 'draftEdit',
      sessionId: w.sessionId,
      baseRev: w.rev + 1,
      text: '',
    })
    await waitFor(
      () =>
        draftFrames(device.frames, w.sessionId).some((m) => (m as { text: string }).text === ''),
      "the owner's clear to reach their other device",
    )
    expect(await w.o.reg.live.sessions.draftRevision(w.sessionId)).toBe(w.rev + 2)
    expect(draftFrames(device.frames, w.sessionId).slice(1)).toEqual([
      expect.objectContaining({ text: 'the owner finished the sentence', rev: w.rev + 1 }),
      expect.objectContaining({ text: '', rev: w.rev + 2 }),
    ])
    expect(draftFrames(w.stranger.frames, w.sessionId)).toEqual([])
  })
})

describe('oracle: the wake fence (POD-1472)', () => {
  it(`${MUST_NOT_CHANGE}: a resurrect spawn frame carries the fence the wake allocated — generation, binding version and provider session id`, async () => {
    // The fence decides which terminal output the REATTACHED observer trusts.
    // The daemon reads it off the spawn frame and nowhere else, so this asserts
    // the field as it lands on the wire, not the lease object in isolation.
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await goLive(o, sessionId)
    await o.call.sessions.hibernate({ sessionId })
    o.daemon.length = 0

    expect(await o.call.sessions.resurrect({ sessionId })).toMatchObject({ ok: true })
    await runStarted(o.reg, sessionId)

    const durable = await o.store.observationCheckpoints.get(sessionId)
    expect(durable).toMatchObject({ provider: 'claude-code', providerSessionId: RESUME.value })
    expect(spawnFrames(o.daemon, sessionId)).toEqual([
      expect.objectContaining({
        type: 'spawn',
        sessionId,
        observationGeneration: durable?.observationGeneration,
        observationBindingVersion: durable?.bindingVersion,
        observationProviderSessionId: RESUME.value,
      }),
    ])
    // ...and the generation is a real allocated fence, not an absent field that
    // an objectContaining over `undefined` would have matched.
    expect(typeof spawnFrames(o.daemon, sessionId)[0]?.observationGeneration).toBe('number')
  })

  it(`${MUST_NOT_CHANGE}: a session woken TWICE never reuses a generation — each wake's frame carries a strictly newer fence`, async () => {
    // A stale generation is what makes the observer trust output from the
    // PREVIOUS process; the whole point of advancing it per wake.
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await goLive(o, sessionId)
    await o.call.sessions.hibernate({ sessionId })
    o.daemon.length = 0
    await o.call.sessions.resurrect({ sessionId })
    await runStarted(o.reg, sessionId)

    // The conversation already has its resume ref and idle state. Complete this run
    // before parking again; repeating the idle report is covered by POD-8204.
    await bindSession(o, sessionId)
    await o.call.sessions.hibernate({ sessionId })
    await o.call.sessions.resurrect({ sessionId })
    await runStarted(o.reg, sessionId)

    const generations = spawnFrames(o.daemon, sessionId).map((m) => m.observationGeneration)
    expect(generations).toHaveLength(2)
    expect(generations[0]).toEqual(expect.any(Number))
    expect(generations[1]).toBeGreaterThan(generations[0] as number)
    // The durable row is the authority the daemon's acks are checked against:
    // the newest frame must be the row, not a value that only the frame knows.
    expect((await o.store.observationCheckpoints.get(sessionId))?.observationGeneration).toBe(
      generations[1],
    )
  })

  it(`${MUST_NOT_CHANGE}: resuming a PARKED conversation by resume ref wakes the existing row — same id, one row, and a fresh fence on its frame [POD-1473]`, async () => {
    // A wake that minted a NEW id would leave a second row with its own
    // transcript, and the user's conversation would appear to start over.
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await goLive(o, sessionId)
    await o.call.sessions.hibernate({ sessionId })
    o.daemon.length = 0

    const reopened = await o.reg.live.issueSessionLifecycle.resumeSession({
      agentKind: 'claude-code',
      cwd: '/p',
      resume: RESUME,
      conversationId: 'conv-1',
    })
    await runStarted(o.reg, reopened.sessionId)

    expect(reopened.sessionId).toBe(sessionId)
    await runStarted(o.reg, sessionId)
    expect(
      (await o.reg.live.sessions.listSessions(undefined, 'rpc')).map((s) => s.sessionId),
    ).toEqual([sessionId])
    expect((await o.store.sessions.loadSessions()).map((r) => r.id)).toEqual([sessionId])
    expect((await o.meta(sessionId)).status).toBe('starting')
    // It is the resurrect path, so it fences too — one frame, under the old id.
    expect(spawnFrames(o.daemon, sessionId)).toEqual([
      expect.objectContaining({
        type: 'spawn',
        sessionId,
        resume: RESUME,
        observationGeneration: (await o.store.observationCheckpoints.get(sessionId))
          ?.observationGeneration,
      }),
    ])
  })
})
