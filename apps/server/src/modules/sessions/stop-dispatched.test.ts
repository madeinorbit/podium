/**
 * POD-5284: send to stopping session leaves a dispatched row orphaned.
 *
 * Original reproduction:
 * - msg_a496c10c dispatched to 11dfae83 at 17:00:12Z, session stopped parent
 *   at 17:00:46Z (no resume ref), daemon queued (prompt_queued) but never
 *   delivered. A day later the row is still `dispatched` with its durable
 *   `queued_messages` row present.
 *
 * Expected: stopping a session that can never resume (exited, no resume ref)
 * fails its pending messages and drops their queue rows — like kill does —
 * instead of leaving them `dispatched` forever. The sweep never retries
 * `dispatched` (only `stored`), and teardown abandonment skips durable rows
 * for the next owner that will never come.
 *
 * Hibernated sessions are the other half (msg_57ee6766 → 7d1541b0, still
 * `dispatched` with 7 queued rows): the queue is kept for resume on purpose,
 * and the next bind re-forwards each row as a recovery the daemon settles
 * without retyping (`unknown`), so nothing is lost — it just waits for the
 * resume. The second test pins that half.
 */

import { asSessionId, firstAdminMemberId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import {
  deliverBody,
  deliverCommandsSent,
  takingDeliveries,
} from '../../test-support/session-deliver'
import { runStarted } from '../../test-support/session-run'

const registries: SessionRegistry[] = []

afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

async function makeRegistry() {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'test-host',
    hostname: 'test-host',
    tokenHash: 'test',
    ownerUserId: await firstAdminMemberId(store),
    assignment: { server: true, agentExecution: true },
  })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  const toDaemon: ControlMessage[] = []
  // A daemon whose delivery queue takes each row at once, as a real one does (POD-8062).
  await attachHostDaemon(
    reg,
    takingDeliveries(reg, store.hostMachine!.id, (m) => toDaemon.push(m)),
  )
  await reg.sessionStore.repos.addRepo(
    '/r',
    reg.sessionStore.hostMachine!.id,
    'git@github.com:example/r.git',
  )
  return { reg, store, toDaemon }
}

async function bindLiveNoResume(reg: SessionRegistry, sessionId: string) {
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId: asSessionId(sessionId),
    cmd: 'claude',
    cwd: '/r',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  // No sessionResumeRef: this session can never resume, so a stop parks it
  // as `exited` — the prod shape of 11dfae83 (stop_reason=parent, no resume).
}

async function bindLiveResumable(reg: SessionRegistry, sessionId: string) {
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId: asSessionId(sessionId),
    cmd: 'claude',
    cwd: '/r',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'sessionResumeRef',
    sessionId: asSessionId(sessionId),
    resume: { kind: 'claude-session', value: 'native-1' },
  })
}

/** The rows handed to the daemon, one `session.deliver` body each (POD-8062). */
function durableSends(toDaemon: ControlMessage[], sessionId: string) {
  return deliverCommandsSent(toDaemon, sessionId).map(deliverBody)
}

const AGENT_SENDER = {
  kind: 'system',
  name: 'test-mail',
  attribution: {
    actor: { kind: 'system', job: 'test-mail' },
    onBehalfOf: null,
  },
} as const

describe('POD-5284: stopping an unresumable session settles its dispatched mail', () => {
  it('a dispatched wake message to a no-resume session fails on parent stop', async () => {
    const { reg, store, toDaemon } = await makeRegistry()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLiveNoResume(reg, sessionId)

    const sent = await reg.services.messages.send(
      reg.live.sessions.serverWriter,
      AGENT_SENDER as never,
      {
        to: { kind: 'session', id: sessionId },
        body: 'Start now: read your newest message from the coordinator',
        urgency: 'next-turn',
        lifecycle: 'wake',
      },
    )
    expect(sent.ok).toBe(true)
    const before = await store.messages.getMessage(sent.message.id)
    expect(before?.deliveryStatus).toBe('dispatched')
    expect(before?.deliveredTo).toBe(sessionId)
    const queuedBefore = await store.sync.listQueuedMessages(asSessionId(sessionId))
    expect(queuedBefore.map((q) => q.sourceMessageId)).toContain(sent.message.id)
    await vi.waitFor(() => expect(durableSends(toDaemon, sessionId)).toHaveLength(1))

    const stopped = await reg.live.issueSessionLifecycle.stopSession({ sessionId })
    expect(stopped.ok).toBe(true)
    expect((await store.sessions.getSession(sessionId))?.status).toBe('exited')
    await reg.sessionFollower.catchUp(sessionId)
    const parked = await reg.live.sessions.sessionById(sessionId)
    expect(parked?.status).toBe('exited')

    // The bug: this stays `dispatched` with its queue row present, reading as
    // sent a day later. An unresumable stop must end it like a removal does.
    const after = await store.messages.getMessage(sent.message.id)
    expect(after?.deliveryStatus).toBe('failed')
    const queuedAfter = await store.sync.listQueuedMessages(asSessionId(sessionId))
    expect(queuedAfter.map((q) => q.sourceMessageId)).not.toContain(sent.message.id)
    // The machine that held it is told to drop it (POD-9301): a wake may still take the park
    // back, and the agent's queue would type a message that failed.
    await vi.waitFor(() =>
      expect(toDaemon).toContainEqual(
        expect.objectContaining({
          type: 'machineCommand',
          kind: 'session.custody',
          body: { sessionId, release: true, rowIds: [sent.message.id] },
        }),
      ),
    )
  })

  it('a hibernated session keeps its dispatched mail, and resume re-forwards it as a recovery', async () => {
    const { reg, store, toDaemon } = await makeRegistry()
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
    })
    await runStarted(reg, sessionId)
    await bindLiveResumable(reg, sessionId)

    const sent = await reg.services.messages.send(
      reg.live.sessions.serverWriter,
      AGENT_SENDER as never,
      {
        to: { kind: 'session', id: sessionId },
        body: 'hibernated mail waits for resume',
        urgency: 'fyi',
      },
    )
    expect(sent.ok).toBe(true)
    await vi.waitFor(() => expect(durableSends(toDaemon, sessionId)).toHaveLength(1))
    expect(durableSends(toDaemon, sessionId)[0]).toMatchObject({
      rowId: sent.message.id,
      recovery: false,
    })

    const stopped = await reg.live.issueSessionLifecycle.stopSession({ sessionId })
    expect(stopped.ok).toBe(true)
    expect((await store.sessions.getSession(sessionId))?.status).toBe('hibernated')
    await reg.sessionFollower.catchUp(sessionId)
    expect((await reg.live.sessions.sessionById(sessionId))?.status).toBe('hibernated')

    // Resumable parks keep the queue: the row must survive for the resume.
    // Prod shape of msg_57ee6766 → 7d1541b0 (still `dispatched`, queue kept).
    expect((await store.messages.getMessage(sent.message.id))?.deliveryStatus).toBe('dispatched')
    expect(await reg.live.sessions.hasQueuedMessage(sessionId, sent.message.id)).toBe(true)

    // The resume hands the same row over again as a recovery — never a fresh write: the new
    // process's delivery queue holds none of the rows the old one took (POD-8062).
    // (A bare rebind cannot revive a hibernated session — markLive only
    // returns starting/reconnecting/exited to live — so this drives the real
    // resume: resurrect spawns, the daemon binds, the bind-time drain forwards.)
    // The daemon settles a recovery without retyping (possible-write rule,
    // harness delivery-queue.ts), so this is where `dispatched` ends.
    const resurrected = await reg.live.issueSessionLifecycle.resurrectSession({ sessionId })
    await runStarted(reg, sessionId)
    expect(resurrected.ok).toBe(true)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId: asSessionId(sessionId),
      cmd: 'claude',
      cwd: '/r',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    await vi.waitFor(() => expect(durableSends(toDaemon, sessionId)).toHaveLength(2))
    expect(durableSends(toDaemon, sessionId)[1]).toMatchObject({
      rowId: sent.message.id,
      recovery: true,
    })

    // What the real daemon files for that recovery (unverified write): the
    // row settles `unknown`, honestly, instead of reading as sent forever.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: `delivery-${sent.message.id}`,
      event: {
        t: 'delivery',
        rowId: sent.message.id,
        outcome: 'failed',
        cause: 'unconfirmed',
        reason: "the agent's machine could not confirm delivery",
        at: new Date().toISOString(),
        provenance: 'live',
        cursor: { segmentId: `delivery-${sessionId}`, components: { seq: 1 } },
        observerGeneration: 1,
        turnEpoch: 0,
      },
    })
    await vi.waitFor(async () =>
      expect((await store.messages.getMessage(sent.message.id))?.deliveryStatus).toBe('unknown'),
    )
    expect(await reg.live.sessions.hasQueuedMessage(sessionId, sent.message.id)).toBe(false)
  })
})
