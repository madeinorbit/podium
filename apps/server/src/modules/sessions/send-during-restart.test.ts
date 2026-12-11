/**
 * POD-4800: send during a daemon restart must not vanish.
 *
 * A message sent while the agent's machine daemon is briefly offline (e.g. a
 * 3-second daemon restart) must be kept and delivered when the daemon comes
 * back — not answered `dead_letter "machine unreachable"` with no durable row.
 *
 * Lowest-layer reproduction: sessions.sendText to a session whose machine's
 * daemon is detached must NOT come back dead_letter; it must leave a durable
 * row that is forwarded when the daemon re-attaches.
 */

import { MESSAGE_PENDING } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MessageRow } from '../../store/types'
import { disposeOracles, makeOracle } from './oracle-support'

/** The ledger row's delivery status (the legacy status words are gone, POD-4787):
 *  still pending is any status not yet ended, delivered is `confirmed`, a
 *  dead letter is `failed`. */
const statusOf = (row: MessageRow | undefined | null) => row?.deliveryStatus
const pending = (status: string | undefined): boolean =>
  (MESSAGE_PENDING as readonly string[]).includes(status ?? '')

afterEach(() => disposeOracles())

describe('pod-4800: send queued across daemon restart', () => {
  it('sendText to a reconnecting session queues durably instead of dead-lettering', async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/p',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    o.reg.gateway.detachDaemon(o.reg.sessionStore.hostMachine!.id)
    // Reconnecting is the machine's link (ADR 12 D1): the row stays live.
    expect((await o.meta(sessionId)).status).toBe('live')
    expect(o.reg.modules.machines.linkedHere(o.reg.sessionStore.hostMachine!.id)).toBe(false)
    o.daemon.length = 0

    const sent = await o.call.sessions.sendText({ sessionId, text: 'are you there' })

    // The bug: { ok:false, reason:'machine unreachable', disposition:'dead_letter' }
    // with no durable row and nothing forwarded on reattach.
    expect(sent.disposition).not.toBe('failed')
    expect(sent.ok).toBe(true)

    // Durable custody: the inbox FIFO holds the row while the daemon is away.
    // The send is handed on after its write commits (POD-6349/POD-6350), so
    // the row arrives a moment after the reply.
    await vi.waitFor(async () =>
      expect(await o.store.sync.listQueuedMessages(sessionId)).toHaveLength(1),
    )
    const queued = await o.store.sync.listQueuedMessages(sessionId)
    expect(queued[0]?.text).toBe('are you there')

    // The ledger row stays queued (not dead-lettered) for the same send.
    const messageId =
      (sent as { message?: { id?: string } }).message?.id ?? (sent as { id?: string }).id
    if (typeof messageId === 'string') {
      expect(pending(statusOf(await o.store.messages.getMessage(messageId)))).toBe(true)
    }
  })

  it('resumeAndSend to a reconnecting session also queues instead of dead-lettering', async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
    await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/p',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    o.reg.gateway.detachDaemon(o.reg.sessionStore.hostMachine!.id)
    // Reconnecting is the machine's link (ADR 12 D1): the row stays live.
    expect((await o.meta(sessionId)).status).toBe('live')
    expect(o.reg.modules.machines.linkedHere(o.reg.sessionStore.hostMachine!.id)).toBe(false)

    const woken = await o.call.sessions.resumeAndSend({ sessionId, text: 'wake up' })
    expect(woken.disposition).not.toBe('failed')
    expect(woken.ok).toBe(true)
    await vi.waitFor(async () =>
      expect(await o.store.sync.listQueuedMessages(sessionId)).toHaveLength(1),
    )
  })
})
