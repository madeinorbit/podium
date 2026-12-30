/**
 * ORACLE — idempotent replay and offline queueing (POD-379 for POD-312).
 *
 * The client outbox (docs/spec/outbox-write-path.md) replays a queued mutation
 * with a STABLE mutationId after a reload or a reconnect, so the server-side
 * dedup is what makes an offline write safe. This file pins that dedup for
 * every write that carries a mutationId today, and pins the ABSENCE of it for
 * the writes that do not.
 *
 * Correction to the issue brief worth recording: offline queueing is NOT
 * issue-writes-only today. `createEngineOutbox`
 * (packages/client-core/src/runtime-root/outbox/wiring.ts) covers session rename,
 * setArchived, setWorkState, snoozeSet, snoozeClear, markRead, markUnread,
 * dismissOffer (POD-1110 — the offer bar's "none of these") and resumeAndSend
 * alongside the three issue kinds; pins, tab order and sendText stay DIRECT by
 * explicit decision. The client half of that set is
 * characterized in packages/client-core/src/engine/outbox-coverage.oracle.test.ts;
 * this file characterizes the server behaviour those replays depend on.
 */

import { asMutationId, asSessionId, type SessionId } from '@podium/model'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { reportToServer } from '../../test-support/machine-reports'
import { sessionColumns } from '../../test-support/session-columns'
import { deliverCommandsSent, deliveredSends, endDeliver } from '../../test-support/session-deliver'
import { runStarted } from '../../test-support/session-run'
import { scopedMutationId } from '../sync-write/legacy-receipt'
import { disposeOracles, MUST_NOT_CHANGE, makeOracle, ptyFrames, waitFor } from './oracle-support'

afterEach(() => disposeOracles())

/**
 * WHAT A SEND'S DEDUP IS OBSERVED ON (358ad0ffb / 81460a99b POD-4427 /
 * POD-4279, cfb9924a7 POD-4661).
 *
 * These three used to watch the PTY of a claude-code session, with the bind
 * aged past a composer-readiness window so the first send was typed promptly
 * (POD-2828/POD-2836). The server no longer types for an agent and no longer
 * holds a send on its view of the agent: an agent's send is ONE durable row,
 * handed on as ONE `session.deliver` command keyed by that row (99ef2c33b,
 * POD-8062). So the readiness aging is gone, and the dedup is asserted on
 * what a send now IS — the durable send and the queued row. A plain shell (POD-4278) is no
 * exception since POD-8383: its machine types the row, so the "does not double-type" claim is
 * kept on a shell as one handed-over delivery and no PTY bytes from the server. The invariant
 * is unchanged: a REPLAY delivers nothing a second time.
 */
type Oracle = Awaited<ReturnType<typeof makeOracle>>
const durableSends = (daemon: ControlMessage[], sessionId: SessionId) =>
  deliverCommandsSent(daemon, sessionId)

/** The deliveries handed over, with the text the daemon reads for each. */
const sendsWithText = (o: Oracle, sessionId: SessionId) =>
  deliveredSends(o.reg, o.reg.sessionStore.hostMachine!.id, o.daemon, sessionId)

/** The daemon's delivery queue takes a row, as a real one does. Not delivery. */
const grantCustody = (o: Oracle, send: MachineCommandMessage) =>
  endDeliver(o.reg, o.reg.sessionStore.hostMachine!.id, send)

/** Bind a claude-code session live and idle so a send is accepted for delivery. */
async function goIdle(o: Awaited<ReturnType<typeof makeOracle>>, sessionId: string): Promise<void> {
  await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId: asSessionId(sessionId),
    cmd: 'claude',
    cwd: '/p',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  await reportToServer(o.reg, o.reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
    sessionId: asSessionId(sessionId),
    state: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
  })
}

describe('oracle: mutationId dedup (what makes an outbox replay safe)', () => {
  it(`${MUST_NOT_CHANGE}: a replayed rename does NOT re-apply — a later value stands`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.rename({ sessionId, name: 'queued offline', mutationId: 'm-rename' })
    await o.call.sessions.rename({ sessionId, name: 'typed later' })
    await o.call.sessions.rename({ sessionId, name: 'queued offline', mutationId: 'm-rename' })

    expect((await o.meta(sessionId)).name).toBe('typed later')
  })

  it(`${MUST_NOT_CHANGE}: replay is keyed on the mutationId alone — a DIFFERENT id re-applies the same input`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.rename({ sessionId, name: 'from the queue', mutationId: 'm-a' })
    await o.call.sessions.rename({ sessionId, name: 'typed later' })
    await o.call.sessions.rename({ sessionId, name: 'from the queue', mutationId: 'm-b' })

    expect((await o.meta(sessionId)).name).toBe('from the queue')
  })

  it(`${MUST_NOT_CHANGE}: omitting the mutationId means NO dedup at all`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.rename({ sessionId, name: 'first' })
    await o.call.sessions.rename({ sessionId, name: 'second' })
    await o.call.sessions.rename({ sessionId, name: 'first' })

    expect((await o.meta(sessionId)).name).toBe('first')
    expect(
      await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, asMutationId(''))),
    ).toBeUndefined()
  })

  // ONE TEST PER MUTATION-BEARING ROUTE. Deliberately not table-driven and
  // deliberately not folded into one omnibus: the cutover's realistic failure is
  // omitting the withMutation wrapper on ONE route, and that must red exactly the
  // test named for that route rather than hiding behind a generic dedup case.

  it(`${MUST_NOT_CHANGE}: sessions.setArchived dedupes its replay`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.setArchived({ sessionId, archived: true, mutationId: 'm-arch' })
    await o.call.sessions.setArchived({ sessionId, archived: false })
    await o.call.sessions.setArchived({ sessionId, archived: true, mutationId: 'm-arch' })

    expect((await o.meta(sessionId)).archived).toBe(false)
    expect(
      await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, asMutationId('m-arch'))),
    ).toBeDefined()
  })

  it(`${MUST_NOT_CHANGE}: sessions.setWorkState dedupes its replay`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.setWorkState({ sessionId, workState: 'done', mutationId: 'm-ws' })
    await o.call.sessions.setWorkState({ sessionId, workState: 'planning' })
    await o.call.sessions.setWorkState({ sessionId, workState: 'done', mutationId: 'm-ws' })

    expect((await o.meta(sessionId)).workState).toBe('planning')
    expect(
      await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, asMutationId('m-ws'))),
    ).toBeDefined()
  })

  it(`${MUST_NOT_CHANGE}: sessions.markRead dedupes its replay`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.markRead({ sessionId, mutationId: 'm-read' })
    expect((await o.meta(sessionId)).readAt).not.toBeNull()
    await o.call.sessions.markUnread({ sessionId })
    await o.call.sessions.markRead({ sessionId, mutationId: 'm-read' })

    // Replaying the write must leave the cursor cleared. This shell has no finished turn.
    expect(await o.meta(sessionId)).toMatchObject({ readAt: null, unread: false })
    expect(
      await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, asMutationId('m-read'))),
    ).toBeDefined()
  })

  it(`${MUST_NOT_CHANGE}: sessions.markUnread dedupes its replay`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    await o.call.sessions.markRead({ sessionId })
    await o.call.sessions.markUnread({ sessionId, mutationId: 'm-unread' })
    await o.call.sessions.markRead({ sessionId })
    await o.call.sessions.markUnread({ sessionId, mutationId: 'm-unread' })

    // The replay must NOT clear the readAt the later markRead stamped.
    expect((await o.meta(sessionId)).unread).toBe(false)
    expect((await o.meta(sessionId)).readAt).not.toBeNull()
    expect(
      await o.store.sync.getAppliedMutation(
        scopedMutationId(o.principal, asMutationId('m-unread')),
      ),
    ).toBeDefined()
  })

  it(`${MUST_NOT_CHANGE}: sessions.setIssueId dedupes its replay`, async () => {
    const o = await makeOracle()
    // Issues are placed on a machine that reported their repo (2b803efb5).
    await o.store.repos.addRepo('/p', o.store.hostMachine!.id)
    const issue = await o.reg.issues.crud.create(o.reg.issues.reports.store.serverWriter, {
      repoPath: '/p',
      title: 'target',
      startNow: false,
    })
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    // On `sync.submit` (POD-6416): the envelope's mutationId is the dedup key.
    const setIssueId = async (issueId: string | null, mutationId: string) =>
      await o.call.sync.submit({
        mutationId: asMutationId(mutationId),
        command: 'sessions.setIssueId',
        version: 1,
        input: { sessionId, issueId },
      })
    await setIssueId(issue.id, 'm-issue')
    await setIssueId(null, 'm-detach')
    expect((await setIssueId(issue.id, 'm-issue')).outcome).toBe('applied')

    // The replay must not re-attach a session the user has since detached.
    expect((await o.meta(sessionId)).issueId).toBeUndefined()
    expect(
      await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, asMutationId('m-issue'))),
    ).toBeDefined()
  })

  it(`${MUST_NOT_CHANGE}: sessions.dismissOffer dedupes its replay — TWO locks, and this is the one the queue owns`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await sessionColumns(o.reg).setOffer(o.reg.live.sessions.serverWriter, {
      sessionId,
      message: 'Ready to merge',
      actions: [],
    })
    const first = (await o.meta(sessionId)).offer?.createdAt as string

    await o.call.sessions.dismissOffer({ sessionId, offerCreatedAt: first, mutationId: 'm-offer' })
    expect((await o.meta(sessionId)).offer).toBeUndefined()

    // The agent posts a NEW offer, and the queue re-sends the dismissal (a
    // reconnect after the receipt was lost). Deliberately keyed on the SECOND
    // offer's stamp: the `offerCreatedAt` guard would refuse the ORIGINAL input
    // on its own, so pinning that would not tell us whether the mutationId lock
    // is there at all. Dedup is on the id ALONE, which is what makes a replay
    // safe when the input the client re-sends has moved on.
    await sessionColumns(o.reg).setOffer(o.reg.live.sessions.serverWriter, {
      sessionId,
      message: 'Ready to land',
      actions: [],
    })
    const second = (await o.meta(sessionId)).offer?.createdAt as string
    await o.call.sessions.dismissOffer({ sessionId, offerCreatedAt: second, mutationId: 'm-offer' })

    // The offer the operator has never seen is still standing.
    expect((await o.meta(sessionId)).offer?.message).toBe('Ready to land')
    expect(
      await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, asMutationId('m-offer'))),
    ).toBeDefined()
  })

  it(`${MUST_NOT_CHANGE}: snoozes.set dedupes its replay`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const until = new Date(Date.now() + 60_000).toISOString()

    await o.call.snoozes.set({ sessionId, until, mutationId: 'm-snooze' })
    await o.call.snoozes.clear({ sessionId })
    await o.call.snoozes.set({ sessionId, until, mutationId: 'm-snooze' })

    expect(await o.call.snoozes.list()).toEqual({})
    expect(
      await o.store.sync.getAppliedMutation(
        scopedMutationId(o.principal, asMutationId('m-snooze')),
      ),
    ).toBeDefined()
  })

  it(`${MUST_NOT_CHANGE}: snoozes.clear dedupes its replay`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    const until = new Date(Date.now() + 60_000).toISOString()

    await o.call.snoozes.set({ sessionId, until })
    await o.call.snoozes.clear({ sessionId, mutationId: 'm-unsnooze' })
    await o.call.snoozes.set({ sessionId, until })
    await o.call.snoozes.clear({ sessionId, mutationId: 'm-unsnooze' })

    // The replay must not un-snooze a session the user has since re-snoozed.
    expect(await o.call.snoozes.list()).toEqual({ [sessionId]: until })
    expect(
      await o.store.sync.getAppliedMutation(
        scopedMutationId(o.principal, asMutationId('m-unsnooze')),
      ),
    ).toBeDefined()
  })

  it(`${MUST_NOT_CHANGE}: sessions.resumeAndSend dedupes its replay — a woken session is not messaged twice`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await goIdle(o, sessionId)
    o.daemon.length = 0

    await o.call.sessions.resumeAndSend({
      sessionId,
      text: 'wake once',
      mutationId: 'msg_00000000-0000-4000-8000-00000000a003',
    })
    await waitFor(
      () => durableSends(o.daemon, sessionId).length > 0,
      'the first wake send to be handed on',
    )
    const afterFirst = durableSends(o.daemon, sessionId)
    expect(await sendsWithText(o, sessionId)).toEqual([
      expect.objectContaining({ text: 'wake once' }),
    ])

    await o.call.sessions.resumeAndSend({
      sessionId,
      text: 'wake once',
      mutationId: 'msg_00000000-0000-4000-8000-00000000a003',
    })

    expect(durableSends(o.daemon, sessionId)).toEqual(afterFirst)
    expect(await o.store.sync.listQueuedMessages(sessionId)).toHaveLength(1)
    expect(ptyFrames(o.daemon)).toEqual([])
    expect(
      await o.store.sync.getAppliedMutation(
        scopedMutationId(o.principal, asMutationId('msg_00000000-0000-4000-8000-00000000a003')),
      ),
    ).toBeDefined()
  })

  /**
   * THE DUPLICATE-DELIVERY TEST (POD-729's acceptance criterion).
   *
   * `sendText` and `resumeAndSend` no longer carry a hand-written
   * `withMutation` wrapper — idempotency is the framework envelope's, applied
   * once in `dispatchSessionCommand`. That is a claim about behaviour, so it is
   * asserted against behaviour: the same mutationId replayed must put NO second
   * frame on the PTY. Asserting it by reading the source would be exactly the
   * inspection the criterion rules out.
   *
   * Note the counterfactual in the second half. Without it, a fixture where the
   * FIRST send never reached the PTY would pass this test just as happily as a
   * working dedup — two empty frame lists compare equal.
   */
  it(`${MUST_NOT_CHANGE}: sessions.sendText dedupes its replay — the framework envelope, with no wrapper of its own`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await goIdle(o, sessionId)
    o.daemon.length = 0

    await o.call.sessions.sendText({
      sessionId,
      text: 'run it once',
      mutationId: 'msg_00000000-0000-4000-8000-00000000a001',
    })
    await waitFor(
      () => durableSends(o.daemon, sessionId).length > 0,
      'the first chat send to be handed on',
    )
    const afterFirst = durableSends(o.daemon, sessionId)
    // The instrument can say YES: something actually got handed on.
    expect(await sendsWithText(o, sessionId)).toEqual([
      expect.objectContaining({ text: 'run it once' }),
    ])

    await o.call.sessions.sendText({
      sessionId,
      text: 'run it once',
      mutationId: 'msg_00000000-0000-4000-8000-00000000a001',
    })

    expect(durableSends(o.daemon, sessionId)).toEqual(afterFirst)
    expect(await o.store.sync.listQueuedMessages(sessionId)).toHaveLength(1)
    expect(
      await o.store.sync.getAppliedMutation(
        scopedMutationId(o.principal, asMutationId('msg_00000000-0000-4000-8000-00000000a001')),
      ),
    ).toBeDefined()

    // THE COUNTERFACTUAL: a DIFFERENT mutationId is a different write and must
    // be handed on again. Without this the assertion above would also hold for
    // a server that had simply stopped sending. Custody of the first row is
    // granted first: rows go on in FIFO order behind the daemon's receipt.
    await grantCustody(o, afterFirst[0]!)
    await o.call.sessions.sendText({
      sessionId,
      text: 'run it twice',
      mutationId: 'msg_00000000-0000-4000-8000-00000000a002',
    })
    await waitFor(
      () => durableSends(o.daemon, sessionId).length > afterFirst.length,
      'the second, distinctly-keyed send to be handed on',
    )
    expect((await sendsWithText(o, sessionId)).map((send) => send.text)).toEqual([
      'run it once',
      'run it twice',
    ])
    expect(ptyFrames(o.daemon)).toEqual([])
  })

  /**
   * ONE ID FROM THE COMPOSER TO THE DAEMON (POD-4763). The client's message id
   * is the ledger row's id, the session queue row's id, and the id the daemon is
   * handed and settles — no hop mints its own.
   */
  it(`${MUST_NOT_CHANGE}: a chat send reaches the daemon under the id its client minted`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await goIdle(o, sessionId)
    o.daemon.length = 0
    const id = 'msg_00000000-0000-4000-8000-00000000b001'

    await o.call.sessions.sendText({ sessionId, text: 'carry my id', mutationId: id })
    await waitFor(() => durableSends(o.daemon, sessionId).length > 0, 'the send to be handed on')

    expect(await sendsWithText(o, sessionId)).toEqual([
      expect.objectContaining({ text: 'carry my id', rowId: id, turnId: id }),
    ])
    expect((await o.store.sync.listQueuedMessages(sessionId)).map((row) => row.id)).toEqual([id])
    expect(await o.store.messages.getMessage(id)).toMatchObject({ id, body: 'carry my id' })
  })

  /**
   * THE RECEIPT IS WRITTEN AFTER THE SEND, so a server that stops between the
   * two leaves a stored message and no receipt. The replay then runs the send
   * again, and the message row itself answers it (POD-4763): the same answer,
   * the same single row, nothing handed on twice — where it used to fail on the
   * row's primary key on every retry, forever.
   */
  it(`${MUST_NOT_CHANGE}: a replay whose receipt was lost is answered from the stored message`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await runStarted(o.reg, sessionId)
    await goIdle(o, sessionId)
    o.daemon.length = 0
    const id = 'msg_00000000-0000-4000-8000-00000000b002'

    const first = await o.call.sessions.sendText({
      sessionId,
      text: 'survive a crash',
      mutationId: id,
    })
    await waitFor(() => durableSends(o.daemon, sessionId).length > 0, 'the send to be handed on')
    const afterFirst = durableSends(o.daemon, sessionId)
    // Prove the receipt exists under this actor before simulating its loss.
    expect(
      await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, asMutationId(id))),
    ).toBeDefined()
    // The crash: the receipt the framework would have replayed is gone.
    await o.store.sync.pruneAppliedMutationsBatch(Date.now() + 60_000, 1_000)
    expect(
      await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, asMutationId(id))),
    ).toBeUndefined()

    const replayed = await o.call.sessions.sendText({
      sessionId,
      text: 'survive a crash',
      mutationId: id,
    })

    // Answered from the stored message: still queued, still the one message.
    // The first reply came from inside the sync write entry point's unit of
    // work (POD-6350), which answers `queued` without a queue position; the
    // stored message's answer carries its position.
    expect(replayed).toMatchObject({ ok: true, queued: true, disposition: first.disposition })
    expect(durableSends(o.daemon, sessionId)).toEqual(afterFirst)
    expect(await o.store.sync.listQueuedMessages(sessionId)).toHaveLength(1)
  })

  it(`${MUST_NOT_CHANGE}: a replay returns the value RECORDED at first apply, not a fresh read`, async () => {
    const o = await makeOracle()
    const a = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, a.sessionId)
    const b = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, b.sessionId)

    const first = await o.call.snoozes.set({
      sessionId: a.sessionId,
      until: null,
      mutationId: 'm-snapshot',
    })
    // The world moves on: a second session is snoozed too.
    await o.call.snoozes.set({ sessionId: b.sessionId, until: null })

    const replayed = await o.call.snoozes.set({
      sessionId: a.sessionId,
      until: null,
      mutationId: 'm-snapshot',
    })

    // The replay hands back the STALE recorded snapshot, not today's map.
    expect(replayed).toEqual(first)
    expect(replayed).not.toEqual(await o.call.snoozes.list())
  })

  it(`${MUST_NOT_CHANGE}: a replayed send to a plain shell is handed to its machine once, and the server types nothing`, async () => {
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
    o.daemon.length = 0

    await o.call.sessions.sendText({
      sessionId,
      text: 'only once',
      mutationId: 'msg_00000000-0000-4000-8000-00000000a001',
    })
    await o.call.sessions.sendText({
      sessionId,
      text: 'only once',
      mutationId: 'msg_00000000-0000-4000-8000-00000000a001',
    })

    // One delivery, once: the machine types its paste and submitting CR (POD-8383), and the
    // server puts no bytes of its own on the PTY.
    await waitFor(() => durableSends(o.daemon, sessionId).length > 0, 'the delivery command')
    expect(
      (await sendsWithText(o, sessionId)).map(({ text, origin }) => ({ text, origin })),
    ).toEqual([{ text: 'only once', origin: 'controller' }])
    expect(ptyFrames(o.daemon)).toEqual([])
    expect(
      await o.store.sync.getAppliedMutation(
        scopedMutationId(o.principal, asMutationId('msg_00000000-0000-4000-8000-00000000a001')),
      ),
    ).toBeDefined()
  })

  it(`${MUST_NOT_CHANGE}: an ASYNC proc records its RESOLVED value — a replayed create returns the same id and spawns once`, async () => {
    const o = await makeOracle()

    const first = await o.call.sessions.create({
      agentKind: 'shell',
      cwd: '/p',
      mutationId: 'm-create',
    })
    await runStarted(o.reg, first.sessionId)
    const replay = await o.call.sessions.create({
      agentKind: 'shell',
      cwd: '/p',
      mutationId: 'm-create',
    })
    await runStarted(o.reg, replay.sessionId)

    expect(replay.sessionId).toBe(first.sessionId)
    expect(o.daemon.filter((m) => m.type === 'spawn')).toHaveLength(1)
    expect(await o.reg.live.sessions.listSessions(undefined, 'rpc')).toHaveLength(1)
    // The outer command-plane receipt is actor-scoped and durable, so a
    // replay survives a restart without crossing into another member's result.
    expect(
      JSON.parse(
        (await o.store.sync.getAppliedMutation(
          scopedMutationId(o.principal, asMutationId('m-create')),
        )) as string,
      ),
    ).toMatchObject({
      sessionId: first.sessionId,
    })
  })
})

describe('oracle: the writes with NO replay protection', () => {
  it(`${MUST_NOT_CHANGE}: the lifecycle commands take no mutationId — kill, hibernate, resurrect and handoff each record NOTHING to replay against`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await runStarted(o.reg, sessionId)

    // The name says four commands, so all four are exercised. tRPC strips the
    // unknown key, so the call succeeds and nothing is recorded — which is the
    // characterization: these routes have no replay protection to lose.
    const ids = {
      kill: 'm-kill',
      hibernate: 'm-hibernate',
      resurrect: 'm-resurrect',
      handoff: 'm-handoff',
    }
    await o.call.sessions.hibernate({ sessionId, mutationId: ids.hibernate } as never)
    await o.call.sessions.resurrect({ sessionId, mutationId: ids.resurrect } as never)
    await o.call.sessions
      .handoff({ sessionId, machineId: 'nowhere', mutationId: ids.handoff } as never)
      .catch(() => undefined)
    await o.call.sessions.kill({ sessionId, mutationId: ids.kill } as never)

    for (const id of Object.values(ids)) {
      expect(
        await o.store.sync.getAppliedMutation(scopedMutationId(o.principal, asMutationId(id))),
      ).toBeUndefined()
    }
    // And a second kill is simply another (no-op) apply, not a deduped replay.
    await expect(o.call.sessions.kill({ sessionId })).resolves.toBeUndefined()
    expect(await o.store.sessions.loadDeletedSessions()).toHaveLength(1)
  })
})
