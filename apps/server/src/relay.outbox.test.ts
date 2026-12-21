import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  actorAgent,
  asAgentIdentityId,
  asMachineId,
  asMutationId,
  asSessionId,
  firstAdminMemberId,
  type SessionId,
  type SessionMeta,
} from '@podium/model'
import {
  asDelegationRef,
  CLIENT_WIRE_VERSION,
  type MetadataChange,
  type ServerMessage,
} from '@podium/protocol'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { clientSessionViews } from './test-support/session-views'
import type { WriteContexts } from './write-contexts'

/** One host across the simulated restart: storeA writes rows under this id and storeB
 *  re-opens the same file as the same machine, which is what a real reboot is. Without
 *  pinning it each store would mint its own (POD-318) and the restart would look like
 *  a different computer. */
const TEST_MACHINE = asMachineId('machine-under-test')

import { userCommandPrincipal } from './command-principal'
import { SessionRegistry } from './live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { attachTestClient } from './test-support/client-transport'
import { attachHostDaemon, routeUnderFakeTimers } from './test-support/host-daemon'
import { reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { relayFeed } from './test-support/relay-feed'
import { seedRaw } from './test-support/seed-rows'
import {
  type DeliveredSend,
  deliverBody,
  deliverCommandsSent,
  deliveredSends,
  endDeliver,
  takingDeliveries,
} from './test-support/session-deliver'
import { runStarted, started } from './test-support/session-run'

// Outbox write path at the registry seam (docs/spec/outbox-write-path.md §2.1-2.2):
// queueText wake + durable delivery, restart survival, FIFO + spacing, the
// withMutation idempotency wrapper, failed-drain row retention, and the
// queuedMessageCount surfacing on the wire (snapshot meta + P2 delta stream).
// There is no settle heuristic any more (cfb9924a7); relay.test.ts's
// 'queueText drain' describe pins that rows are handed on at once.

const G = { cols: 80, rows: 24 }
const bind = (sessionId: SessionId) =>
  ({
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/',
    agentKind: 'claude-code',
    geometry: G,
  }) as const

const decodedInputs = (daemon: ControlMessage[]): string[] =>
  daemon
    .filter((m) => m.type === 'input')
    .map((m) => Buffer.from((m as { data: string }).data, 'base64').toString())

const pastesContaining = (daemon: ControlMessage[], text: string): string[] =>
  decodedInputs(daemon).filter((t) => t.includes(text))

/** live claude session with a resume ref, parked via hibernate. */
async function hibernatedSession(reg: SessionRegistry): Promise<string> {
  const { sessionId } = await reg.live.sessions.createSession({
    agentKind: 'claude-code',
    cwd: '/w',
  })
  await runStarted(reg, sessionId)
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'sessionResumeRef',
    sessionId,
    resume: { kind: 'claude-session', value: 'abc-123' },
  })
  expect(await reg.live.sessions.hibernateSession({ sessionId })).toEqual({ ok: true })
  return sessionId
}

/** Drive the readiness engine to 'settled' after a bind: harness output followed
 * by the runtime-state observation that proves a resumed process is ready. */
async function settle(reg: SessionRegistry, sessionId: string): Promise<void> {
  let seq = 0
  for (let i = 0; i < 5; i += 1) {
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentFrame',
      sessionId: asSessionId(sessionId),
      seq: seq++,
      data: 'eA==',
    })
    await vi.advanceTimersByTimeAsync(200)
  }
  // A resumed CLI is ready when its harness reports state for THIS process, not
  // merely when its boot paint goes quiet (POD-1100). The real harness reports
  // runtime state after it has rehydrated; mirror that post-bind observation so
  // this fixture exercises the delivery path rather than the silent-CLI grace
  // period.
  const observedAt = new Date().toISOString()
  await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
    sessionId: asSessionId(sessionId),
    state: {
      phase: 'idle',
      since: observedAt,
      nativeSubagentCount: 0,
    },
  })
  await vi.advanceTimersByTimeAsync(1400)
}

/**
 * THE DURABLE SEND, AS THE DAEMON SEES IT (358ad0ffb / 81460a99b POD-4427 /
 * POD-4279; cfb9924a7 POD-4661; 4bd403fed; 99ef2c33b).
 *
 * This file used to pin the server TYPING a queued row into a claude-code
 * composer once a readiness window had passed, holding it until a user turn
 * echoed in the transcript (POD-2842, POD-2116), and spacing the next row
 * behind it. 358ad0ffb deleted that machine and cfb9924a7 deleted every hold
 * on the server's view of the agent. What the server does now, and what these
 * cases pin:
 *   - a queued row is handed on as ONE `session.deliver` machine command keyed
 *     by the row (POD-8062), from admission for a session with no transcript yet,
 *     even while it is still starting (4bd403fed); readiness is the daemon's
 *     delivery queue (apps/daemon/src/runtime/terminal-driver.test.ts describe
 *     "the queue drain");
 *   - rows go FIFO, the next only after the delivery of the one before it ended
 *     (its delivery queue took it: custody);
 *   - a fresh bind is a new owner: it is handed the rows the old one held
 *     again as RECOVERIES (`deliveryRecovery: true`), which a daemon confirms or
 *     fails and never retypes (POD-4360);
 *   - custody is not delivery: the row stays durable and counted until the
 *     driver's `delivery` runtime event settles it.
 * The wake, the restart survival and the counts on the wire are unchanged.
 */
/** The deliveries handed over for the session (the command frames, synchronously). */
const durableSends = (daemon: ControlMessage[], sessionId: string) =>
  deliverCommandsSent(daemon, sessionId)
/** The deliveries handed over for the session, with the text the daemon reads for each. */
const sendsWithText = (reg: SessionRegistry, daemon: ControlMessage[], sessionId: string) =>
  deliveredSends(reg, reg.sessionStore.hostMachine!.id, daemon, sessionId)
/** The FIRST write of each row. A recovery re-hands a row already written. */
const freshSends = async (reg: SessionRegistry, daemon: ControlMessage[], sessionId: string) =>
  (await sendsWithText(reg, daemon, sessionId)).filter((send) => !send.deliveryRecovery)

/** The daemon's delivery queue takes one row (`queued`), as a real one does. Not delivery. */
const grantCustody = async (
  reg: SessionRegistry,
  send: MachineCommandMessage | DeliveredSend,
): Promise<void> =>
  await endDeliver(reg, reg.sessionStore.hostMachine!.id, 'command' in send ? send.command : send)

/** A daemon transport whose delivery queue takes every row at once, as a real daemon's does. */
const custodyGranting = (reg: SessionRegistry, daemon: ControlMessage[]) =>
  takingDeliveries(reg, reg.sessionStore.hostMachine!.id, (message) => daemon.push(message))

/** The observer generation of the session's current process: its latest spawn. */
const currentGeneration = (daemon: ControlMessage[], sessionId: string): number => {
  const spawn = daemon
    .filter(
      (message): message is Extract<ControlMessage, { type: 'spawn' }> =>
        message.type === 'spawn' && message.sessionId === sessionId,
    )
    .at(-1)
  if (spawn?.observationGeneration === undefined) throw new Error('spawn was not fenced')
  return spawn.observationGeneration
}

/**
 * Settle rows the way the driver does. A woken or restarted process is a
 * REPLACEMENT observer generation, and the runtime event gate admits nothing
 * live on it until a bootstrap snapshot opens it; then one `delivery` event
 * per row.
 */
async function deliverRows(
  reg: SessionRegistry,
  daemon: ControlMessage[],
  sessionId: string,
  rowIds: readonly string[],
): Promise<void> {
  const observerGeneration = currentGeneration(daemon, sessionId)
  const cursor = (seq: number) => ({ segmentId: `delivery-${sessionId}`, components: { seq } })
  await routeUnderFakeTimers(reg, {
    type: 'runtimeEvent',
    deliveryId: `bootstrap-${sessionId}-${observerGeneration}`,
    sessionId: asSessionId(sessionId),
    event: {
      t: 'state',
      change: {
        kind: 'state_snapshot',
        state: { phase: 'idle', since: '2026-01-01T00:00:00.000Z', nativeSubagentCount: 0 },
      },
      at: '2026-01-01T00:00:00.500Z',
      provenance: 'bootstrap',
      cursor: cursor(1),
      observerGeneration,
      turnEpoch: 0,
    },
  })
  for (const [index, rowId] of rowIds.entries()) {
    await routeUnderFakeTimers(reg, {
      type: 'runtimeEvent',
      deliveryId: `delivery-${rowId}`,
      sessionId: asSessionId(sessionId),
      event: {
        t: 'delivery',
        rowId,
        outcome: 'delivered',
        at: '2026-01-01T00:00:01.000Z',
        provenance: 'live',
        cursor: cursor(index + 2),
        observerGeneration,
        turnEpoch: 0,
      },
    })
  }
}

/** The durable rows this session still holds. */
const queuedRows = async (reg: SessionRegistry, sessionId: string) =>
  await reg.sessionStore.sync.listQueuedMessages(asSessionId(sessionId))

describe('queueText (durable outbox sends)', () => {
  /**
   * A SENDER WHOSE RIGHT ENDED WHILE THE ROW WAITED (POD-8062, acceptance 13). The row waits for
   * an offline machine; the human the agent acts for is revoked; when the machine is back, the
   * delivery's `prepare` re-authorizes the sender at the hand-over and refuses it: the row is
   * rejected with today's notice and nothing reaches the machine.
   */
  it('rejects an offline queued agent write when its human is revoked before drain', async () => {
    vi.useFakeTimers()
    try {
      const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
      const machineId = reg.sessionStore.hostMachine!.id
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, custodyGranting(reg, daemon))

      const source = (
        await started(
          reg,
          reg.live.sessions.createSession({
            agentKind: 'claude-code',
            cwd: '/source',
          }),
        )
      ).sessionId
      await runStarted(reg, source)
      const target = (
        await started(
          reg,
          reg.live.sessions.createSession({
            agentKind: 'claude-code',
            cwd: '/target',
            spawnedBy: `session:${source}`,
          }),
        )
      ).sessionId
      await runStarted(reg, target)
      await reg.gateway.routeDaemonFrame(machineId, bind(target))
      await reg.gateway.routeDaemonFrame(machineId, {
        type: 'sessionResumeRef',
        sessionId: target,
        resume: { kind: 'claude-session', value: 'revocation-proof' },
      })
      expect(await reg.live.sessions.hibernateSession({ sessionId: target })).toEqual({
        ok: true,
      })
      // The machine goes away: what is queued now waits for it.
      reg.gateway.detachDaemon(machineId)
      daemon.length = 0

      const principal = {
        kind: 'agent' as const,
        principalRef: source,
        delegation: asDelegationRef(source),
        attribution: {
          actor: actorAgent(asAgentIdentityId(source)),
          onBehalfOf: firstAdminMemberId(),
        },
      }
      expect(
        await reg.live.sessions.queueText({
          writer: reg.live.sessions.serverWriter,
          sessionId: target,
          text: 'must not cross revocation',
          mutationId: asMutationId('revoke-before-drain'),
          principal,
        }),
      ).toEqual({ ok: true, queued: true })

      // User lifecycle writes intentionally have no repository API yet.
      // @ts-expect-error test-only revocation through SessionStore's private connection
      const db = reg.sessionStore.db as {
        exec(sql: string): void
        prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown }
      }
      // A raw fixture write reaches the table, not the log (POD-6920).
      seedRaw(db, () =>
        db
          .prepare('UPDATE users SET disabled_at = ? WHERE id = ?')
          .run('2026-08-01T00:00:00.000Z', firstAdminMemberId()),
      )

      // The machine is back: its waiting commands are handed over, the delivery's `prepare`
      // checks the row's sender anew and refuses it.
      // The hand-over runs the delivery's `prepare`: no bind is needed for the refusal.
      await attachHostDaemon(reg, custodyGranting(reg, daemon))
      await vi.waitFor(async () =>
        expect(await reg.sessionStore.sync.listQueuedMessages(target)).toEqual([]),
      )

      // Never handed on, never typed...
      expect(
        durableSends(daemon, target).filter(
          (command) => deliverBody(command).rowId === 'revoke-before-drain',
        ),
      ).toEqual([])
      expect(pastesContaining(daemon, 'must not cross revocation')).toEqual([])
      // ...and rejected: the durable row is gone and nothing is counted.
      expect(
        (await reg.live.sessions.listSessions(undefined, 'rpc')).find(
          (session) => session.sessionId === target,
        )?.queuedMessageCount,
      ).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
  it('wakes a hibernated resumable session, shows the count, hands the row on once, and settles it only on its delivery event', async () => {
    vi.useFakeTimers()
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, custodyGranting(reg, daemon))
      const sessionId = await hibernatedSession(reg)
      daemon.length = 0

      expect(
        await reg.live.sessions.queueText({
          writer: reg.live.sessions.serverWriter,
          sessionId: asSessionId(sessionId),
          text: 'wake-up-msg',
        }),
      ).toEqual({
        ok: true,
        queued: true,
      })

      // The wake follows async worktree/instruction preparation.
      await vi.waitFor(() =>
        expect(daemon).toContainEqual(
          expect.objectContaining({
            type: 'spawn',
            sessionId,
            resume: { kind: 'claude-session', value: 'abc-123' },
          }),
        ),
      )
      // The queued count rides the session meta while the message waits.
      expect((await reg.live.sessions.listSessions(undefined, 'rpc'))[0]?.queuedMessageCount).toBe(
        1,
      )

      await reg.gateway.routeDaemonFrame(
        reg.sessionStore.hostMachine!.id,
        bind(asSessionId(sessionId)),
      )
      await vi.waitFor(() => expect(durableSends(daemon, sessionId).length).toBeGreaterThan(0))
      // ONE write of the text, keyed by the row. Any further hand-on of the same
      // row is a recovery to the new owner, never a second write.
      const fresh = await freshSends(reg, daemon, sessionId)
      const [write] = fresh
      expect(fresh).toHaveLength(1)
      expect(write).toMatchObject({ text: 'wake-up-msg', origin: 'controller' })
      for (const send of (await sendsWithText(reg, daemon, sessionId)).filter(
        (s) => s.deliveryRecovery,
      )) {
        expect(send).toMatchObject({ rowId: write!.rowId, text: 'wake-up-msg' })
      }
      // CUSTODY IS NOT DELIVERY. The daemon holds the row and it is still the
      // operator's: counted, durable, and visible in the meta.
      expect((await reg.live.sessions.listSessions(undefined, 'rpc'))[0]?.queuedMessageCount).toBe(
        1,
      )
      expect(await queuedRows(reg, sessionId)).toHaveLength(1)

      await deliverRows(reg, daemon, sessionId, [write!.rowId])
      await vi.waitFor(async () => expect(await queuedRows(reg, sessionId)).toEqual([]))

      // Delivered: the count leaves the meta and the durable row is gone.
      expect(
        (await reg.live.sessions.listSessions(undefined, 'rpc'))[0]?.queuedMessageCount,
      ).toBeUndefined()
      // Still exactly one write, and nothing ever typed.
      expect(await freshSends(reg, daemon, sessionId)).toHaveLength(1)
      expect(decodedInputs(daemon)).toEqual([])
    } finally {
      await reg.dispose()
      vi.useRealTimers()
    }
  })
  it('reconstructs a lost wake from the durable queue after server restart and process-gone proof', async () => {
    vi.useFakeTimers()
    try {
      const file = join(mkdtempSync(join(tmpdir(), 'podium-dead-send-reconcile-')), 'podium.db')
      const storeA = await openTestStore(file, TEST_MACHINE)
      const regA = await SessionRegistry.create(storeA, undefined, { instanceId: 'default' })
      await attachHostDaemon(regA, () => {})
      // The lost wake is admitted while the process is live, then the process
      // dies before a wake can be reconstructed. A bare bind after hibernation
      // does not resume a parked row (Session.markLive deliberately preserves it).
      const { sessionId } = await regA.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/w',
      })
      await runStarted(regA, sessionId)
      await regA.gateway.routeDaemonFrame(regA.sessionStore.hostMachine!.id, bind(sessionId))
      await regA.gateway.routeDaemonFrame(regA.sessionStore.hostMachine!.id, {
        type: 'sessionResumeRef',
        sessionId,
        resume: { kind: 'claude-session', value: 'abc-123' },
      })
      expect(
        await regA.live.sessions.queueText({
          writer: regA.live.sessions.serverWriter,
          sessionId: asSessionId(sessionId),
          text: 'wake',
          mutationId: asMutationId('restart-wake'),
        }),
      ).toEqual({ ok: true, queued: true })
      await regA.gateway.routeDaemonFrame(regA.sessionStore.hostMachine!.id, {
        type: 'agentExit',
        sessionId: asSessionId(sessionId),
        code: 137,
      })
      await vi.advanceTimersByTimeAsync(0)
      await regA.dispose()
      await storeA.close()

      const storeB = await openTestStore(file, TEST_MACHINE)
      const regB = await SessionRegistry.create(storeB, undefined, { instanceId: 'default' })
      const daemon: ControlMessage[] = []
      await attachHostDaemon(regB, custodyGranting(regB, daemon))
      expect(
        (await regB.live.sessions.listSessions(undefined, 'rpc')).find(
          (session) => session.sessionId === sessionId,
        ),
      ).toMatchObject({ status: 'exited', queuedMessageCount: 1 })

      await regB.gateway.routeDaemonFrame(regB.sessionStore.hostMachine!.id, {
        type: 'reattachFailed',
        sessionId: asSessionId(sessionId),
        reason: 'process gone',
      })
      await vi.waitFor(() =>
        expect(daemon.filter((message) => message.type === 'spawn')).toHaveLength(1),
      )

      await regB.gateway.routeDaemonFrame(
        regB.sessionStore.hostMachine!.id,
        bind(asSessionId(sessionId)),
      )
      await vi.waitFor(() => expect(durableSends(daemon, sessionId).length).toBeGreaterThan(0))
      // The woken process is handed the row the dead one was holding, by its
      // durable id and text — and only that row.
      expect(
        (await sendsWithText(regB, daemon, sessionId)).every(
          (send) => send.rowId === 'restart-wake' && send.text === 'wake',
        ),
      ).toBe(true)
      await deliverRows(regB, daemon, sessionId, ['restart-wake'])
      await vi.waitFor(async () =>
        expect(await storeB.sync.listQueuedMessages(asSessionId(sessionId))).toEqual([]),
      )
      expect(decodedInputs(daemon)).toEqual([])
      await regB.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a due one-off wakes a hibernated target and hands its message on exactly once', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-16T22:00:00.000Z'))
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, custodyGranting(reg, daemon))
      const sessionId = await hibernatedSession(reg)
      daemon.length = 0
      const runAt = '2026-07-16T22:02:00.000Z'
      const automation = await reg.services.automations.create(
        (reg as unknown as { writes: WriteContexts }).writes.sync(asMutationId('m-quota-wake')),
        {
          name: 'Night quota wake',
          scheduleKind: 'once',
          runAt,
          targetSessionId: asSessionId(sessionId),
          repoPath: '/w',
          agentKind: 'claude-code',
          prompt: 'continue-night-work',
          enabled: true,
          sessionMode: 'resume',
        },
        userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin'),
      )

      vi.setSystemTime(new Date('2026-07-16T22:02:01.000Z'))

      await reg.services.automations.tick()
      await vi.waitFor(() =>
        expect(daemon).toContainEqual(
          expect.objectContaining({
            type: 'spawn',
            sessionId,
            resume: { kind: 'claude-session', value: 'abc-123' },
          }),
        ),
      )

      await reg.gateway.routeDaemonFrame(
        reg.sessionStore.hostMachine!.id,
        bind(asSessionId(sessionId)),
      )
      await vi.waitFor(async () => expect(await freshSends(reg, daemon, sessionId)).toHaveLength(1))
      // An automation's prompt is typed in the short frame (POD-4868), so the
      // agent's history can confirm it by id; the body is the prompt, unchanged.
      expect((await freshSends(reg, daemon, sessionId))[0]?.text).toMatch(
        /^\[podium message (msg_[0-9a-f-]+) · from automation:[^\]\n]+ · to your session\]\ncontinue-night-work\n\[end podium message \1\]$/,
      )
      await deliverRows(reg, daemon, sessionId, [
        (await freshSends(reg, daemon, sessionId))[0]!.rowId,
      ])
      await vi.waitFor(async () => expect(await queuedRows(reg, sessionId)).toEqual([]))

      expect(await reg.services.automations.runs(automation.id)).toEqual([
        expect.objectContaining({ outcome: 'spawned', sessionId }),
      ])
      expect((await reg.services.automations.list())[0]).toMatchObject({
        enabled: false,
        nextRunAt: null,
        lastRunAt: runAt,
      })

      // A one-off runs once: a later tick neither records a run nor writes again.
      await reg.services.automations.tick()
      expect(await reg.services.automations.runs(automation.id)).toHaveLength(1)
      expect(await freshSends(reg, daemon, sessionId)).toHaveLength(1)
      expect(decodedInputs(daemon)).toEqual([])
    } finally {
      await reg.dispose()
      vi.useRealTimers()
    }
  })

  it('refuses a parked agent with no resume ref and queues NOTHING', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon.push(m))
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId,
      code: 1,
    })
    daemon.length = 0

    expect(
      await reg.live.sessions.queueText({
        writer: reg.live.sessions.serverWriter,
        sessionId,
        text: 'into-the-void',
      }),
    ).toEqual({
      ok: false,
      reason: 'no resume ref',
    })
    // No durable row, no count on the meta, no wake attempt.
    expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toEqual([])
    expect(
      (await reg.live.sessions.listSessions(undefined, 'rpc'))[0]?.queuedMessageCount,
    ).toBeUndefined()
    expect(daemon.filter((m) => m.type === 'spawn')).toEqual([])
  })

  it('survives a server restart: count re-seeds from the table and the row is handed to the woken process', async () => {
    vi.useFakeTimers()
    try {
      const file = join(mkdtempSync(join(tmpdir(), 'podium-outbox-relay-')), 'podium.db')
      const storeA = await openTestStore(file, TEST_MACHINE)
      const regA = await SessionRegistry.create(storeA, undefined, { instanceId: 'default' })
      const daemonA: ControlMessage[] = []
      await attachHostDaemon(regA, (m) => daemonA.push(m))
      const sessionId = await hibernatedSession(regA)
      expect(
        await regA.live.sessions.queueText({
          writer: regA.live.sessions.serverWriter,
          sessionId: asSessionId(sessionId),
          text: 'survive-restart',
        }),
      ).toEqual({
        ok: true,
        queued: true,
      })

      await vi.waitFor(() => expect(daemonA.some((message) => message.type === 'spawn')).toBe(true))
      await vi.advanceTimersByTimeAsync(0)
      await regA.dispose()
      await storeA.close()

      // Restart: fresh store + registry over the same DB file.
      const storeB = await openTestStore(file, TEST_MACHINE)
      const regB = await SessionRegistry.create(storeB, undefined, { instanceId: 'default' })
      expect(
        (await regB.live.sessions.listSessions(undefined, 'rpc')).find(
          (s) => s.sessionId === sessionId,
        )?.queuedMessageCount,
      ).toBe(1)
      const [row] = await queuedRows(regB, sessionId)
      expect(row?.text).toBe('survive-restart')

      const daemonB: ControlMessage[] = []
      await attachHostDaemon(regB, custodyGranting(regB, daemonB))
      await regB.gateway.routeDaemonFrame(
        regB.sessionStore.hostMachine!.id,
        bind(asSessionId(sessionId)),
      )
      await vi.waitFor(() => expect(durableSends(daemonB, sessionId).length).toBeGreaterThan(0))
      // The NEW process is handed the row the old one queued — that row, by its
      // durable id, and nothing else.
      expect(
        (await sendsWithText(regB, daemonB, sessionId)).every(
          (send) => send.rowId === row!.id && send.text === 'survive-restart',
        ),
      ).toBe(true)
      // Custody is not delivery: still counted across the restart until the
      // driver reports it delivered.
      expect(await queuedRows(regB, sessionId)).toHaveLength(1)

      // The woken process was spawned before the restart; its generation is on
      // that spawn.
      await deliverRows(regB, [...daemonA, ...daemonB], sessionId, [row!.id])
      await vi.waitFor(async () => expect(await queuedRows(regB, sessionId)).toEqual([]))
      expect(
        (await regB.live.sessions.listSessions(undefined, 'rpc')).find(
          (s) => s.sessionId === sessionId,
        )?.queuedMessageCount,
      ).toBeUndefined()
      expect(decodedInputs(daemonA)).toEqual([])
      expect(decodedInputs(daemonB)).toEqual([])
      await regB.dispose()
      await storeB.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('hands two queued messages on FIFO, each as its own durable send, the second only after custody of the first', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, (m) => daemon.push(m))
      const { sessionId } = await reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/w',
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))

      await reg.live.sessions.queueText({
        writer: reg.live.sessions.serverWriter,
        sessionId,
        text: 'first-msg',
      })
      await reg.live.sessions.queueText({
        writer: reg.live.sessions.serverWriter,
        sessionId,
        text: 'second-msg',
      })
      expect((await reg.live.sessions.listSessions(undefined, 'rpc'))[0]?.queuedMessageCount).toBe(
        2,
      )

      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(1))
      const [first] = await sendsWithText(reg, daemon, sessionId)
      expect(first).toMatchObject({ text: 'first-msg', deliveryRecovery: false })
      // THE ORDERING IS CUSTODY, not a timer: the second row waits for the
      // daemon to take the first, however long that takes.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(durableSends(daemon, sessionId)).toHaveLength(1)

      await grantCustody(reg, first!)
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(2))
      const [, second] = await sendsWithText(reg, daemon, sessionId)
      expect(second).toMatchObject({ text: 'second-msg', deliveryRecovery: false })
      expect(second!.rowId).not.toBe(first!.rowId)
      await grantCustody(reg, second!)
      // Custody is not delivery: both are still the operator's.
      expect((await reg.live.sessions.listSessions(undefined, 'rpc'))[0]?.queuedMessageCount).toBe(
        2,
      )

      await deliverRows(reg, daemon, sessionId, [first!.rowId, second!.rowId])
      await vi.waitFor(async () => expect(await queuedRows(reg, sessionId)).toEqual([]))
      expect(
        (await reg.live.sessions.listSessions(undefined, 'rpc'))[0]?.queuedMessageCount,
      ).toBeUndefined()
      // Each its own write, in enqueue order; nothing typed.
      expect((await sendsWithText(reg, daemon, sessionId)).map((send) => send.text)).toEqual([
        'first-msg',
        'second-msg',
      ])
      expect(decodedInputs(daemon)).toEqual([])
    } finally {
      await reg.dispose()
    }
  })

  it('a row whose session never binds stays queued however long it waits; the bind re-hands it and its delivery event settles it', async () => {
    vi.useFakeTimers()
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, custodyGranting(reg, daemon))
      // No bind: the session sits in 'starting' well past the 25 s drain
      // deadline the old readiness window gave up at.
      const { sessionId } = await reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/w',
      })
      await runStarted(reg, sessionId)
      await reg.live.sessions.queueText({
        writer: reg.live.sessions.serverWriter,
        sessionId,
        text: 'patient-msg',
      })
      // A new session's row is handed on from admission (4bd403fed).
      await vi.waitFor(async () => expect(await freshSends(reg, daemon, sessionId)).toHaveLength(1))
      const [write] = await freshSends(reg, daemon, sessionId)

      await vi.advanceTimersByTimeAsync(26_000)
      // Nothing gave up and nothing was dropped: the row is durable and counted.
      expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toHaveLength(1)
      expect((await reg.live.sessions.listSessions(undefined, 'rpc'))[0]?.queuedMessageCount).toBe(
        1,
      )

      // The PTY finally binds: the new owner gets the same row as a recovery.
      const before = durableSends(daemon, sessionId).length
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
      await vi.waitFor(() => expect(durableSends(daemon, sessionId).length).toBeGreaterThan(before))
      expect((await sendsWithText(reg, daemon, sessionId)).slice(before)).toEqual([
        expect.objectContaining({
          rowId: write!.rowId,
          text: 'patient-msg',
          deliveryRecovery: true,
        }),
      ])

      await deliverRows(reg, daemon, sessionId, [write!.rowId])
      await vi.waitFor(async () =>
        expect(await reg.sessionStore.sync.listQueuedMessages(sessionId)).toEqual([]),
      )
      expect(await freshSends(reg, daemon, sessionId)).toHaveLength(1)
      expect(decodedInputs(daemon)).toEqual([])
    } finally {
      await reg.dispose()
      vi.useRealTimers()
    }
  })

  it('surfaces the queued count on the P2 delta stream (session upsert with queuedMessageCount 1)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const sessionId = await hibernatedSession(reg)

    const inbox: ServerMessage[] = []
    const clientId = attachTestClient(reg.clientGateway, (m) => inbox.push(m))
    // The current client's hello (a06b74998 moved the wire to
    // CLIENT_WIRE_VERSION 3 with `sync.http.v1`; a version-2 hello is refused
    // and never reaches `feedResume`).
    await reg.clientGateway.routeClientFrame(clientId, {
      type: 'hello',
      wireVersion: CLIENT_WIRE_VERSION,
      clientId,
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: ['sync.http.v1'],
    })
    // Saved data comes on the app's `/feed` socket (POD-7769).
    relayFeed(reg).attach((m) => inbox.push(m))
    await expect.poll(() => inbox.some((m) => m.type === 'feedResume')).toBe(true)
    const before = inbox.length

    await reg.live.sessions.queueText({
      writer: reg.live.sessions.serverWriter,
      sessionId: asSessionId(sessionId),
      text: 'queued-while-parked',
    })
    await reg.live.sessions.flushBroadcasts() // earlier setup broadcasts armed the coalescer — run the pending pipeline

    await expect
      .poll(() =>
        inbox
          .slice(before)
          .flatMap((m) => (m.type === 'feedDelta' ? m.changes : []))
          .some((c) => c.entity === 'session' && (c.value as SessionMeta).queuedMessageCount === 1),
      )
      .toBe(true)
    const changes = inbox.slice(before).flatMap((message) => {
      if (message.type !== 'feedDelta') return []
      return message.changes
        .filter((change) => change.op !== 'evict')
        .map((change) => ({ ...change, id: change.entityId }) as MetadataChange)
    })
    const upserts = changes.filter(
      (c) => c.entity === 'session' && c.id === sessionId && c.op === 'upsert',
    )
    expect(upserts.length).toBeGreaterThanOrEqual(1)
    expect(upserts.some((c) => (c.value as SessionMeta).queuedMessageCount === 1)).toBe(true)
  })

  it('clears an existing snooze when a message is queued (fresh user intent)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg, () => {})
    const sessionId = await hibernatedSession(reg)
    await reg.live.sessions.setSnooze(reg.live.sessions.serverWriter, {
      userId: firstAdminMemberId(),
      sessionId: asSessionId(sessionId),
      until: null,
    })
    expect((await clientSessionViews(reg))[0]?.snoozedUntil).toBeNull()

    await reg.live.sessions.queueText({
      writer: reg.live.sessions.serverWriter,
      sessionId: asSessionId(sessionId),
      text: 'un-snooze',
    })
    expect((await clientSessionViews(reg))[0]?.snoozedUntil).toBeUndefined()
    expect(await reg.sessionStore.sessions.listSnoozes(firstAdminMemberId())).toEqual({})
  })
})

/**
 * FRAMEWORK IDEMPOTENCY as the REGISTRY exposes it (POD-382).
 *
 * These cases were written against `SessionLifecycle.withMutation` and now run
 * against `modules.mutations` — `@podium/sync`'s `MutationLedger`, the one
 * implementation — over the SAME durable table. Renamed rather than duplicated:
 * a case left wearing the old name would claim a wrapper that no longer exists.
 *
 * The ledger's own semantics are unit-tested in
 * packages/sync/src/mutation-ledger.test.ts; what these add is that the wiring in
 * the composition root reaches it, and that a replay through it does not
 * double-type into a real PTY.
 */
describe('framework idempotency (modules.mutations)', () => {
  it('runs once per id; a replay returns the recorded result without re-running', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    let runs = 0
    const first = await reg.services.mutations.once(asMutationId('m-1'), 'test.proc', () => {
      runs += 1
      return { ok: true, ids: ['a', 'b'] }
    })
    const replay = await reg.services.mutations.once(asMutationId('m-1'), 'test.proc', () => {
      runs += 1
      return { ok: true, ids: ['DIFFERENT'] }
    })
    expect(runs).toBe(1)
    expect(first).toEqual({ ok: true, ids: ['a', 'b'] })
    expect(replay).toEqual(first) // deep-equal via the JSON round-trip

    // A different id runs again.
    const other = await reg.services.mutations.once(asMutationId('m-2'), 'test.proc', () => {
      runs += 1
      return { ok: true, ids: ['c'] }
    })
    expect(runs).toBe(2)
    expect(other).toEqual({ ok: true, ids: ['c'] })

    // No id at all = today's behavior: always runs.
    await reg.services.mutations.once(undefined, 'test.proc', () => {
      runs += 1
      return 1
    })
    await reg.services.mutations.once(undefined, 'test.proc', () => {
      runs += 1
      return 1
    })
    expect(runs).toBe(4)
  })

  it('records the RESOLVED value of an async proc, not the pending Promise (issues.create shape)', async () => {
    // Regression guard: JSON.stringify(promise) === '{}', which would poison every
    // replay of an async proc with an empty object.
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    let runs = 0
    const fn = async () => {
      runs += 1
      return { id: 'issue-1', title: 'once' }
    }
    const first = await reg.services.mutations.once(asMutationId('m-async'), 'issues.create', fn)
    const replay = await reg.services.mutations.once(asMutationId('m-async'), 'issues.create', fn)
    expect(runs).toBe(1)
    expect(first).toEqual({ id: 'issue-1', title: 'once' })
    expect(replay).toEqual(first)
  })

  /**
   * RE-PINNED ON THE CONTRACT (POD-4279, POD-8383). Every send is a durable
   * queue row handed on as ONE `session.deliver` command; the daemon's
   * delivery queue does the typing for agents and shells alike. A replay must
   * never hand on a second copy.
   */
  it('a replayed sendText writes exactly once to an agent and to a shell', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    try {
      const daemon: ControlMessage[] = []
      await attachHostDaemon(reg, custodyGranting(reg, daemon))
      const { sessionId } = await reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/w',
      })
      await runStarted(reg, sessionId)
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
      const { sessionId: shell } = await reg.live.sessions.createSession({
        agentKind: 'shell',
        cwd: '/w',
      })
      await runStarted(reg, shell)
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        ...bind(shell),
        cmd: 'bash',
        agentKind: 'shell',
      })

      const send = async (id: string, target: SessionId) =>
        await reg.services.mutations.once(
          asMutationId(id),
          'sessions.sendText',
          async () =>
            await reg.live.sessions.sendText({
              writer: reg.live.sessions.serverWriter,
              sessionId: target,
              text: 'only-once',
            }),
        )
      expect(await send('send-1', sessionId)).toEqual({ ok: true, queued: true })
      expect(await send('send-1', sessionId)).toEqual({ ok: true, queued: true }) // recorded result, fn not re-run
      await vi.waitFor(() => expect(durableSends(daemon, sessionId)).toHaveLength(1))
      expect(await queuedRows(reg, sessionId)).toHaveLength(1)
      // Give a second copy every chance to appear.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect((await sendsWithText(reg, daemon, sessionId)).map((s) => s.text)).toEqual([
        'only-once',
      ])

      expect(await send('send-2', shell)).toEqual({ ok: true, queued: true })
      expect(await send('send-2', shell)).toEqual({ ok: true, queued: true })
      await vi.waitFor(() => expect(durableSends(daemon, shell)).toHaveLength(1))
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect((await sendsWithText(reg, daemon, shell)).map((s) => s.text)).toEqual(['only-once'])
      // The server hands the row to the daemon's queue; it types nothing itself.
      expect(decodedInputs(daemon)).toEqual([])
    } finally {
      await reg.dispose()
    }
  })
})
