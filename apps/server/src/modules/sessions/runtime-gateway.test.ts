/**
 * THE SERVER'S HALF OF THE CONTRACT (POD-1761 W3).
 *
 * One thing is decided on this side of the socket and it is the whole reason
 * this module exists: `queue` is DURABLE, so it completes here, from the table
 * that survives a daemon restart. Everything else is a forward. These tests pin
 * that split, and pin that the `steer` downgrade is reported rather than
 * swallowed on the way through.
 */

import type { MachineId, SessionId } from '@podium/model'
import { asUserId } from '@podium/model'
import type { RuntimeEvent, TurnDelivery, TurnReceipt } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { messageTestWriter } from '../../test-support/message-writer'
import { SYSTEM_INBOX_PRINCIPAL } from './inbox'
import {
  type RuntimeDaemonRpcPort,
  type RuntimeDurableQueuePort,
  SessionRuntimeGateway,
  type SessionRuntimeGatewayPorts,
} from './runtime-gateway'

const SESSION = 'session-1' as SessionId
const MACHINE = 'machine-1' as MachineId

function makeGateway(
  overrides: {
    machineOf?: (sessionId: SessionId) => MachineId | undefined
    queue?: Partial<RuntimeDurableQueuePort>
    forwarded?: Parameters<RuntimeDaemonRpcPort['runtimeSend']>[0][]
    configureResult?: Awaited<ReturnType<RuntimeDaemonRpcPort['runtimeConfigure']>>['result']
    events?: Partial<SessionRuntimeGatewayPorts['events']>
  } = {},
): {
  gateway: SessionRuntimeGateway
  forwarded: Parameters<RuntimeDaemonRpcPort['runtimeSend']>[0][]
  staged: Parameters<RuntimeDaemonRpcPort['runtimeStageAttachment']>[0][]
  configured: Parameters<RuntimeDaemonRpcPort['runtimeConfigure']>[0][]
  enqueued: Parameters<RuntimeDurableQueuePort['enqueue']>[0][]
} {
  const forwarded = overrides.forwarded ?? []
  const staged: Parameters<RuntimeDaemonRpcPort['runtimeStageAttachment']>[0][] = []
  const configured: Parameters<RuntimeDaemonRpcPort['runtimeConfigure']>[0][] = []
  const rpc: RuntimeDaemonRpcPort = {
    runtimeSend: async (input) => {
      forwarded.push(input)
      return {
        outcome: 'accepted',
        turnEpoch: 1,
        deliveredAs: input.delivery,
        provenBy: 'transcript-echo',
        at: '2026-08-14T00:00:00.000Z',
      } satisfies TurnReceipt
    },
    runtimeStageAttachment: async (input) => {
      staged.push(input)
      return {
        result: {
          id: 'attachment-1',
          path: '/tmp/attachment-1.png',
          filename: input.source.filename,
          mediaType: input.source.mediaType,
          kind: 'image',
        },
      }
    },
    runtimeInterrupt: async () => ({ result: { ok: true } }),
    runtimeAnswer: async () => ({ ok: true }),
    runtimeLifecycle: async () => ({ result: { ok: true } }),
    runtimeCompact: async () => ({ result: { ok: true } }),
    runtimeConfigure: async (input) => {
      configured.push(input)
      return {
        result: overrides.configureResult ?? { ok: true as const, effective: 'next-turn' as const },
      }
    },
  }
  const enqueued: Parameters<RuntimeDurableQueuePort['enqueue']>[0][] = []
  const queue: RuntimeDurableQueuePort = {
    enqueue:
      overrides.queue?.enqueue ??
      (async (input) => {
        enqueued.push(input)
        return { ok: true, position: 3 }
      }),
  }
  const durableEvents: import('@podium/protocol/daemon').RuntimeEvent[] = []
  return {
    gateway: new SessionRuntimeGateway({
      rpc,
      queue,
      machineOf: overrides.machineOf ?? (() => MACHINE),
      systemPrincipal: () => SYSTEM_INBOX_PRINCIPAL,
      now: () => Date.UTC(2026, 7, 14),
      events: {
        record: async (_sessionId, event) => {
          durableEvents.push(event)
          if (durableEvents.length > 64) durableEvents.splice(0, durableEvents.length - 64)
          return { kind: 'accepted', eventId: durableEvents.length }
        },
        ready: () => durableEvents.length > 0,
        recent: async () => durableEvents,
        replayBoardProjection: async () => {},
        ...overrides.events,
      },
    }),
    forwarded,
    staged,
    configured,
    enqueued,
  }
}

describe('paced runtime ingress', () => {
  const event = (seq: number): RuntimeEvent => ({
    t: 'item',
    item: {
      kind: 'complete',
      item: {
        id: `item-${seq}`,
        cursor: `item:${seq}`,
        role: 'assistant',
        text: `Message ${seq}`,
      },
    },
    at: '2026-08-14T00:00:00.000Z',
    provenance: 'live',
    cursor: { segmentId: 'seg', components: { seq } },
    observerGeneration: 1,
    turnEpoch: 1,
  })

  it.each([
    false,
    true,
  ])('yields after 32 items, including sequential callers (concurrent=%s)', async (concurrent) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const { gateway } = makeGateway()
    const folded: number[] = []
    gateway.onEvent(async (_sessionId, value) => {
      folded.push(Number(value.cursor.components.seq))
    })
    let atHeartbeat = -1
    const heartbeat = setTimeout(() => {
      atHeartbeat = folded.length
    }, 0)
    try {
      const record = (n: number) => gateway.record(MACHINE, { sessionId: SESSION, event: event(n) })
      if (concurrent) await Promise.all(Array.from({ length: 70 }, (_, n) => record(n)))
      else for (let n = 0; n < 70; n++) await record(n)
      expect(atHeartbeat).toBe(32)
      expect(folded).toEqual(Array.from({ length: 70 }, (_, n) => n))
    } finally {
      clearTimeout(heartbeat)
      clock.mockRestore()
    }
  })

  it('yields after 8 ms, counting both the commit and transcript listener', async () => {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { gateway } = makeGateway({
      events: {
        record: async () => {
          now += 1
          return { kind: 'accepted', eventId: 1 }
        },
      },
    })
    let folded = 0
    gateway.onEvent(async () => {
      now += 3
      folded++
    })
    let atHeartbeat = -1
    const heartbeat = setTimeout(() => {
      atHeartbeat = folded
    }, 0)
    try {
      await Promise.all(
        Array.from({ length: 5 }, (_, n) =>
          gateway.record(MACHINE, {
            sessionId: SESSION,
            event: event(n),
          }),
        ),
      )
      expect(atHeartbeat).toBe(2)
      expect(folded).toBe(5)
    } finally {
      clearTimeout(heartbeat)
      clock.mockRestore()
    }
  })

  it('does not count quiet time: an event after a quiet gap waits for no timer (POD-7892)', async () => {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { gateway } = makeGateway()
    try {
      for (let n = 0; n < 3; n++) {
        // The event loop turns while the session is quiet, and quiet lasts
        // far past the 8 ms slice.
        await new Promise((resolve) => setTimeout(resolve, 0))
        now += 100
        let timerRan = false
        const timer = setTimeout(() => {
          timerRan = true
        }, 0)
        await gateway.record(MACHINE, { sessionId: SESSION, event: event(n) })
        clearTimeout(timer)
        expect(timerRan).toBe(false)
      }
    } finally {
      clock.mockRestore()
    }
  })

  it('still yields after 32 items in a burst that follows a quiet gap (POD-7892)', async () => {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { gateway } = makeGateway()
    const folded: number[] = []
    gateway.onEvent(async (_sessionId, value) => {
      folded.push(Number(value.cursor.components.seq))
    })
    let heartbeat: ReturnType<typeof setTimeout> | undefined
    try {
      await gateway.record(MACHINE, { sessionId: SESSION, event: event(0) })
      await new Promise((resolve) => setTimeout(resolve, 0))
      now += 100
      let atHeartbeat = -1
      heartbeat = setTimeout(() => {
        atHeartbeat = folded.length
      }, 0)
      await Promise.all(
        Array.from({ length: 70 }, (_, n) =>
          gateway.record(MACHINE, { sessionId: SESSION, event: event(n + 1) }),
        ),
      )
      // The quiet event's slice ended with the loop turn; the burst gets a
      // fresh budget of 32, no more.
      expect(atHeartbeat).toBe(33)
      expect(folded).toEqual(Array.from({ length: 71 }, (_, n) => n))
    } finally {
      clearTimeout(heartbeat)
      clock.mockRestore()
    }
  })

  it('waits for commit and folding in order, propagates failure, then accepts a retry', async () => {
    const pending = () => {
      let resolve = () => {}
      const promise = new Promise<void>((yes) => {
        resolve = yes
      })
      return { promise, resolve: () => resolve() }
    }
    const commit = pending()
    const fold = pending()
    const failed = new Error('commit failed')
    const called: number[] = []
    let fail = true
    const { gateway } = makeGateway({
      events: {
        record: async (_sessionId, value) => {
          const seq = Number(value.cursor.components.seq)
          called.push(seq)
          if (seq === 1) await commit.promise
          if (seq === 2 && fail) throw failed
          return { kind: 'accepted', eventId: seq }
        },
      },
    })
    const folded: number[] = []
    gateway.onEvent(async (_sessionId, value) => {
      const seq = Number(value.cursor.components.seq)
      if (seq === 1) await fold.promise
      folded.push(seq)
    })
    const first = gateway.record(MACHINE, { sessionId: SESSION, event: event(1) })
    const second = gateway.record(MACHINE, { sessionId: SESSION, event: event(2) })
    const rejected = expect(second).rejects.toBe(failed)
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(called).toEqual([1])
      commit.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(called).toEqual([1])
      expect(folded).toEqual([])
    } finally {
      commit.resolve()
      fold.resolve()
      await first
      await rejected
    }
    fail = false
    await gateway.record(MACHINE, { sessionId: SESSION, event: event(2) })
    expect(called).toEqual([1, 2, 2])
    expect(folded).toEqual([1, 2])
  })
  it('commits and folds a queued run of complete items as slices of at most 32 (POD-7429)', async () => {
    const batches: number[][] = []
    const { gateway } = makeGateway({
      events: {
        recordBatch: async (_sessionId, values) => {
          batches.push(values.map((value) => Number(value.cursor.components.seq)))
          return values.map((value) => ({
            kind: 'accepted' as const,
            eventId: Number(value.cursor.components.seq),
          }))
        },
      },
    })
    const folds: number[][] = []
    const each: number[] = []
    gateway.onEvents(async (_sessionId, values) => {
      folds.push(values.map((value) => Number(value.cursor.components.seq)))
    })
    gateway.onEvent(async (_sessionId, value) => {
      each.push(Number(value.cursor.components.seq))
    })
    const results = await Promise.all(
      Array.from({ length: 70 }, (_, n) =>
        gateway.record(MACHINE, { sessionId: SESSION, event: event(n) }),
      ),
    )
    expect(results.map((result) => result.kind === 'accepted' && result.eventId)).toEqual(
      Array.from({ length: 70 }, (_, n) => n),
    )
    // Every frame queued before the first slice started: 32, 32, then 6.
    expect(batches.map((batch) => batch.length)).toEqual([32, 32, 6])
    expect(batches.flat()).toEqual(Array.from({ length: 70 }, (_, n) => n))
    expect(folds).toEqual(batches)
    expect(each).toEqual(Array.from({ length: 70 }, (_, n) => n))
  })

  it('retries a failed slice one event at a time, so one bad event fails alone', async () => {
    const bad = new Error('bad event')
    const { gateway } = makeGateway({
      events: {
        record: async (_sessionId, value) => {
          if (Number(value.cursor.components.seq) === 5) throw bad
          return { kind: 'accepted', eventId: Number(value.cursor.components.seq) }
        },
        recordBatch: async () => {
          throw bad
        },
      },
    })
    const settled = await Promise.allSettled(
      Array.from({ length: 10 }, (_, n) =>
        gateway.record(MACHINE, { sessionId: SESSION, event: event(n) }),
      ),
    )
    expect(settled.map((outcome) => outcome.status)).toEqual(
      Array.from({ length: 10 }, (_, n) => (n === 5 ? 'rejected' : 'fulfilled')),
    )
  })
})

describe('attachment staging', () => {
  it('routes bytes to the owning machine and returns the staged ref', async () => {
    const { gateway, staged } = makeGateway()
    const result = await gateway.stageAttachment({
      sessionId: SESSION,
      source: {
        bytes: new Uint8Array([1, 2, 3]),
        filename: 'diagram.png',
        mediaType: 'image/png',
      },
    })
    expect(staged).toHaveLength(1)
    expect(result).toMatchObject({ filename: 'diagram.png', kind: 'image' })
  })

  it('returns not_running before sending bytes when no machine owns the session', async () => {
    const { gateway, staged } = makeGateway({ machineOf: () => undefined })
    await expect(
      gateway.stageAttachment({
        sessionId: SESSION,
        source: { bytes: new Uint8Array([1]), filename: 'x.png', mediaType: 'image/png' },
      }),
    ).resolves.toEqual({ reason: 'not_running', detail: 'no machine' })
    expect(staged).toEqual([])
  })
})

describe('send', () => {
  it('completes `queue` from the durable table and never forwards it', async () => {
    const { gateway, forwarded } = makeGateway()
    const receipt = await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      text: 'later',
      origin: 'mail',
      delivery: 'queue',
    })
    expect(receipt).toMatchObject({ outcome: 'queued', position: 3, deliveredAs: 'queue' })
    // Forwarding it would move a promise about SURVIVING a restart to the one
    // place that cannot keep it.
    expect(forwarded).toEqual([])
  })

  it('degrades `steer` to the queue and SAYS SO', async () => {
    const { gateway, forwarded, enqueued } = makeGateway()
    const receipt = await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      text: 'and this too',
      origin: 'mail',
      delivery: 'steer',
    })
    expect(receipt.outcome).toBe('queued')
    if (receipt.outcome !== 'queued') return
    // The caller asked to steer and learns it did not. That difference is what
    // separates a degraded delivery from a lie.
    expect(receipt.deliveredAs).toBe('queue')
    expect(forwarded).toEqual([])
    // The row keeps the mode the caller named (POD-5855): the daemon steers it
    // where the agent can take it.
    expect(enqueued).toEqual([expect.objectContaining({ delivery: 'steer' })])
  })

  it('forwards a stored steer row to its machine, never back into the queue (POD-5855)', async () => {
    // The durable queue forwards its rows through this same verb. A steer row
    // that was queued again here became a new row, forwarded back here, without
    // end.
    const { gateway, forwarded, enqueued } = makeGateway()
    await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      rowId: 'msg-chat',
      turnId: 'msg-chat',
      text: 'typed by a person',
      origin: 'controller',
      delivery: 'steer',
    })
    expect(forwarded).toEqual([expect.objectContaining({ rowId: 'msg-chat', delivery: 'steer' })])
    expect(enqueued).toEqual([])
  })

  it('forwards the deliveries only a driver can perform', async () => {
    const { gateway, forwarded } = makeGateway()
    await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      text: 'now',
      origin: 'human',
      delivery: 'when-ready',
    })
    await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      text: 'stop',
      origin: 'human',
      delivery: 'interrupt',
    })
    expect(forwarded.map((f) => f.delivery)).toEqual(['when-ready', 'interrupt'])
  })

  it('forwards attachment refs on direct sends and stores them on queued rows (POD-4795)', async () => {
    const { gateway, forwarded, enqueued } = makeGateway()
    const attachment = {
      id: 'attachment-1',
      path: '/tmp/attachment-1.png',
      filename: 'diagram.png',
      mediaType: 'image/png',
      kind: 'image' as const,
    }
    await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      text: 'look',
      origin: 'human',
      delivery: 'when-ready',
      attachments: [attachment],
    })
    expect(forwarded[0]?.attachments).toEqual([attachment])
    // The durable row carries the files; `steer` degrades to the same queue
    // and so carries them too — no path drops a file.
    for (const delivery of ['queue', 'steer'] as const) {
      await expect(
        gateway.send({
          writer: messageTestWriter(),
          sessionId: SESSION,
          text: `later ${delivery}`,
          origin: 'human',
          delivery,
          attachments: [attachment],
        }),
      ).resolves.toMatchObject({ outcome: 'queued' })
    }
    expect(enqueued).toEqual([
      expect.objectContaining({ text: 'later queue', attachments: [attachment] }),
      expect.objectContaining({ text: 'later steer', attachments: [attachment] }),
    ])
  })

  it('refuses rather than forwarding into a socket that is not there', async () => {
    const { gateway, forwarded } = makeGateway({ machineOf: () => undefined })
    const receipt = await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      text: 'anyone?',
      origin: 'steward',
      delivery: 'when-ready',
    })
    expect(receipt).toEqual({
      outcome: 'refused',
      refusal: { reason: 'not_running', detail: 'no machine' },
    })
    expect(forwarded).toEqual([])
  })

  it('reports a queue refusal as a refusal, not as a queued turn nobody holds', async () => {
    const { gateway } = makeGateway({
      queue: {
        enqueue: async () => ({ ok: false, reason: 'no_resume_ref', detail: 'no resume ref' }),
      },
    })
    const receipt = await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      text: 'wake up',
      origin: 'mail',
      delivery: 'queue',
    })
    expect(receipt).toMatchObject({ outcome: 'refused', refusal: { reason: 'no_resume_ref' } })
  })
})

describe('the acting principal', () => {
  it('carries the sender into the durable row rather than defaulting it', async () => {
    const { gateway, enqueued } = makeGateway()
    const sender = {
      kind: 'user' as const,
      attribution: {
        actor: { kind: 'user' as const, id: asUserId('user:alice') },
        onBehalfOf: null,
      },
      principalRef: 'user:alice',
      delegation: null,
    }
    await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      text: 'mine',
      origin: 'human',
      delivery: 'queue',
      principal: sender,
    })
    // `SessionInbox.drain` re-authorizes with exactly this value immediately
    // before the bytes cross to the daemon. A row that forgot its sender can
    // only be drained as somebody else — which is a privilege escalation, not a
    // missing label.
    expect(enqueued[0]?.principal).toBe(sender)
  })

  it("falls back to the composition root's system principal, never to a local guess", async () => {
    const { gateway, enqueued } = makeGateway()
    await gateway.send({
      writer: messageTestWriter(),
      sessionId: SESSION,
      text: 'unattributed',
      origin: 'mail',
      delivery: 'queue',
    })
    // The fallback is a PORT, so "who does an unattributed turn act as" is
    // answered in one visible place — and W4 can watch it stop being reached.
    expect(enqueued[0]?.principal).toBe(SYSTEM_INBOX_PRINCIPAL)
  })
})

describe('the event sink', () => {
  it('waits for an accepted event projection before reporting completion', async () => {
    const { gateway } = makeGateway()
    let release!: () => void
    let entered!: () => void
    const commit = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const order: string[] = []
    gateway.onEvent(async () => {
      entered()
      await commit
      order.push('projected')
    })
    const pending = gateway
      .record(MACHINE, {
        sessionId: SESSION,
        event: {
          t: 'state',
          change: { kind: 'activity' },
          at: '2026-08-14T00:00:00.000Z',
          provenance: 'live',
          cursor: { segmentId: 'seg', components: { seq: 1 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
      .then(() => {
        order.push('returned')
      })
    await started
    release()
    await pending
    expect(order).toEqual(['projected', 'returned'])
  })

  it('fans out to subscribers and lets them leave', async () => {
    const { gateway } = makeGateway()
    const seen: string[] = []
    const stop = gateway.onEvent(async (_sessionId, event) => {
      seen.push(event.t)
    })
    const event = {
      t: 'state' as const,
      change: { kind: 'activity' },
      at: '2026-08-14T00:00:00.000Z',
      provenance: 'live' as const,
      cursor: { segmentId: 'seg', components: { seq: 1 } },
      observerGeneration: 1,
      turnEpoch: 1,
    }
    await gateway.record(MACHINE, { sessionId: SESSION, event })
    stop()
    await gateway.record(MACHINE, { sessionId: SESSION, event })
    // A consumer that went away must not keep receiving into the next one's
    // fan-out.
    expect(seen).toEqual(['state'])
    expect(await gateway.recentEvents(SESSION)).toHaveLength(2)
  })

  it('reads the bounded diagnostic window from the durable event port', async () => {
    const { gateway } = makeGateway()
    for (let i = 0; i < 200; i++) {
      await gateway.record(MACHINE, {
        sessionId: SESSION,
        event: {
          t: 'state',
          change: { kind: 'activity' },
          at: '2026-08-14T00:00:00.000Z',
          provenance: 'live',
          cursor: { segmentId: 'seg', components: { seq: i } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
    }
    // The gateway owns no memory tail; this window is supplied by the durable
    // repository port and remains available to a replacement gateway process.
    expect(await gateway.recentEvents(SESSION)).toHaveLength(64)
    expect((await gateway.recentEvents(SESSION)).at(-1)?.cursor.components.seq).toBe(199)
  })

  it('declares fine delivery wired, and names the policy rather than a promise', () => {
    const { gateway } = makeGateway()
    expect(gateway.fineWatchAvailability()).toEqual({
      kind: 'wired',
      since: 'POD-2293',
      activation: 'subscriber-driven',
      plane: 'turn-preview',
    })
  })
})

/**
 * THE GATEWAY'S HALF OF A STICKY CONFIGURE (POD-3081): route the PATCH to the
 * owning machine, and carry back exactly what the driver said.
 *
 * The two failures these pin are the ones this layer is uniquely able to
 * introduce — a session with no machine answered optimistically, and a driver's
 * typed refusal flattened into a generic one on the way up.
 */
describe('configure', () => {
  it('forwards only the fields the caller named, and reports when the change bites', async () => {
    const { gateway, configured } = makeGateway()

    const result = await gateway.configure({ sessionId: SESSION, effort: 'high' })

    expect(result).toEqual({ ok: true, effective: 'next-turn' })
    // A PATCH, NOT A POLICY. Sending `model: undefined` alongside would be the
    // same bytes as "set the model to nothing"; sending the server's belief
    // about the model would overwrite a value the machine may have changed since.
    expect(configured).toEqual([{ sessionId: SESSION, effort: 'high' }])
  })

  it('REFUSES `not_running` for a session no machine owns, without asking anyone', async () => {
    const { gateway, configured } = makeGateway({ machineOf: () => undefined })

    expect(await gateway.configure({ sessionId: SESSION, model: 'gpt-5-codex' })).toEqual({
      reason: 'not_running',
      detail: 'no machine',
    })
    // Nothing was asked, which is the point: a hopeful `{ok:true}` here would
    // record a requested model against a session nothing is driving.
    expect(configured).toEqual([])
  })

  it("carries the driver's typed refusal up verbatim", async () => {
    const { gateway } = makeGateway({
      configureResult: { reason: 'invalid_value', detail: 'effort "ludicrous" is not one' },
    })

    /**
     * REASON AND DETAIL BOTH SURVIVE. `invalid_value` and `unsupported` send a
     * caller in opposite directions — pick another value, versus stop offering
     * the control — and the detail is the sentence a person reads to know which
     * other value to pick.
     */
    expect(await gateway.configure({ sessionId: SESSION, effort: 'ludicrous' })).toEqual({
      reason: 'invalid_value',
      detail: 'effort "ludicrous" is not one',
    })
  })
})
