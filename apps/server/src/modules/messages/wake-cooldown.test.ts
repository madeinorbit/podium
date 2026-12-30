/** The database, shared by every service instance, decides who may wake. */
import { asSessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import {
  expectEffectOnceAcrossRestart,
  expectEffectOnceTwice,
  TransactionFault,
} from '../../test-support/effect-once'
import { messageTestWriter } from '../../test-support/message-writer'
import { countStatements } from '../../test-support/statement-count'
import type { DeliveryBrakes } from './brakes'
import { WAKE_COOLDOWN_MS } from './brakes'
import { type MailHarness, mailHarness } from './characterization-support'
import { type MessageDeliveryDeps, MessageDeliveryService } from './service'

const SENDER = asSessionId('cooldown-sender')
const TARGET = asSessionId('cooldown-target')
const EFFECT = 'test.wake-cooldown'

const depsOf = (svc: MessageDeliveryService) =>
  (svc as unknown as { deps: MessageDeliveryDeps }).deps
const brakesOf = (svc: MessageDeliveryService) =>
  (svc as unknown as { brakes: DeliveryBrakes }).brakes

async function fixture(spawn = false) {
  const h = await mailHarness()
  const issue = await h.createIssue({ title: 'Wake recipient' })
  if (!spawn) h.put({ sessionId: TARGET, issueId: issue.id, status: 'hibernated' })
  const key = `agent:${SENDER}|${issue.id}`
  let sequence = 0
  const send = async (svc: MessageDeliveryService, kind: 'agent' | 'operator' = 'agent') =>
    await svc.send(
      messageTestWriter(h.store),
      kind === 'agent' ? { kind, sessionId: SENDER } : { kind },
      {
        messageId: `cooldown-${++sequence}`,
        to: spawn ? { kind: 'issue', id: issue.id } : { kind: 'session', id: TARGET },
        body: 'Please continue',
        lifecycle: 'wake',
      },
    )
  const effect = async () => {
    await h.store.events.appendEvent({ ts: h.now(), kind: EFFECT, subject: TARGET })
  }
  const open = async (fault = new TransactionFault()) => {
    const deps = depsOf(h.svc)
    const messages = Object.create(h.store.messages) as typeof h.store.messages
    // Break the single claim statement's transaction before its commit, before
    // the queue/spawn seam can run. No other send transaction uses this fault.
    messages.claimWakeCooldown = async (...args) =>
      await fault.wrap(h.store.transact.bind(h.store))(
        async () => await h.store.messages.claimWakeCooldown(...args),
      )
    return new MessageDeliveryService({
      ...deps,
      messages,
      sessions: {
        ...deps.sessions,
        queueText: async () => {
          await effect()
          return { ok: true, queued: true }
        },
      },
      ...(spawn
        ? {
            // Spawn now commits its message claim and budget before claiming the wake.
            // Break that first transaction so the restart helper can replay immediately.
            transact: fault.wrap(deps.transact),
            spawnOnWake: {
              spawn: async () => {
                await effect()
                return { ok: false, reason: 'test spawn failed' }
              },
            },
          }
        : {}),
    })
  }
  return {
    h,
    key,
    open,
    send,
    trigger: async (svc: MessageDeliveryService) => {
      await send(svc)
    },
    count: async () => {
      const effects = (await h.events([EFFECT])).length
      expect(await h.store.messages.getWakeCooldown(key)).toBe(effects === 0 ? null : h.now())
      return effects
    },
    close: async (_svc: MessageDeliveryService) => {},
    dispose: async () => {
      await h.store.close()
    },
  }
}

describe('wake cooldown claim', () => {
  it('issue-addressed wake picks the later final runtime event when parked agents end 30 s apart (POD-8051)', async () => {
    const h = await mailHarness()
    try {
      const issue = await h.createIssue({ title: 'Final activity recipient' })
      // The final reports have been flushed at park. The previous five-minute reports
      // could rank these sessions differently; the production pick compares the final times.
      h.put(
        {
          sessionId: asSessionId('sLaterFinal'),
          issueId: issue.id,
          status: 'hibernated',
          finalActivityAt: '2026-07-20T12:00:40.000Z',
        },
        {
          sessionId: asSessionId('sEarlierFinal'),
          issueId: issue.id,
          status: 'hibernated',
          finalActivityAt: '2026-07-20T12:00:10.000Z',
        },
      )
      const result = await h.svc.send(
        messageTestWriter(h.store),
        { kind: 'operator' },
        {
          to: { kind: 'issue', id: issue.id },
          body: 'Continue',
          lifecycle: 'wake',
        },
      )
      expect(h.pushes.map((push) => push.sessionId)).toEqual(['sLaterFinal'])
      expect(result.message.deliveryStatus).toBe('dispatched')
    } finally {
      await h.store.close()
    }
  })

  for (const spawn of [false, true]) {
    const path = spawn ? 'spawn' : 'parked resume'
    it(`${path}: a repeated trigger wakes once in the window`, async () => {
      const target = await fixture(spawn)
      try {
        await expectEffectOnceTwice(target)
      } finally {
        await target.dispose()
      }
    })

    it(`${path}: an uncommitted claim rolls back, then new service instances wake once`, async () => {
      const target = await fixture(spawn)
      try {
        await expectEffectOnceAcrossRestart(target)
      } finally {
        await target.dispose()
      }
    })

    it(`${path}: two cold send checks still produce one wake and a held loser`, async () => {
      const target = await fixture(spawn)
      const a = await target.open()
      const b = await target.open()
      let release!: () => void
      const bothRead = new Promise<void>((resolve) => {
        release = resolve
      })
      const get = target.h.store.messages.getWakeCooldowns.bind(target.h.store.messages)
      let reads = 0
      const spy = vi
        .spyOn(target.h.store.messages, 'getWakeCooldowns')
        .mockImplementation(async (keys) => {
          const value = await get(keys)
          if (++reads === 2) release()
          await bothRead
          return value
        })
      try {
        const results = await Promise.all([target.send(a), target.send(b)])
        const loser = results.find((result) => result.reason === 'wake cooldown')
        expect(loser).toMatchObject({
          ok: true,
          disposition: 'held',
          message: { lifecycle: 'wake', deliveryStatus: 'stored' },
        })
        expect((await target.h.events([EFFECT])).length).toBe(1)
      } finally {
        spy.mockRestore()
        await target.dispose()
      }
    })
  }

  it('a service that read a cold key sees another service wake on its next send', async () => {
    const target = await fixture()
    const a = await target.open()
    const b = await target.open()
    try {
      expect(await brakesOf(b).isWakeHot(target.key)).toBe(false)
      await target.send(a)
      const sent = await target.send(b)
      expect(sent.message).toMatchObject({ lifecycle: 'wait', deliveryStatus: 'stored' })
      expect(sent.message.clampedFrom).toContain('wake cooldown')
      expect((await target.h.events([EFFECT])).length).toBe(1)
    } finally {
      await target.dispose()
    }
  })

  it('the exact window boundary permits another wake; operator sends bypass the claim', async () => {
    const target = await fixture()
    const svc = await target.open()
    const claim = vi.spyOn(target.h.store.messages, 'claimWakeCooldown')
    try {
      await target.send(svc)
      target.h.advance(WAKE_COOLDOWN_MS - 1)
      expect((await target.send(svc)).message.lifecycle).toBe('wait')
      target.h.advance(1)
      expect((await target.send(svc)).message.lifecycle).toBe('wake')
      expect(claim).toHaveBeenCalledTimes(2)
      await target.send(svc, 'operator')
      await target.send(svc, 'operator')
      expect(claim).toHaveBeenCalledTimes(2)
      expect((await target.h.events([EFFECT])).length).toBe(4)
    } finally {
      claim.mockRestore()
      await target.dispose()
    }
  })
})

/** Count only cooldown statements; every other message path has its own pins. */
async function cooldownStatements(h: MailHarness, send: () => Promise<unknown>) {
  const tally = await countStatements(h.store, send)
  const statements = [...tally.byQuery].filter(([sql]) => sql.includes('message_wake_cooldowns'))
  return {
    reads: statements
      .filter(([sql]) => sql.startsWith('select'))
      .reduce((n, [, count]) => n + count, 0),
    writes: statements
      .filter(([sql]) => sql.startsWith('insert'))
      .reduce((n, [, count]) => n + count, 0),
  }
}

it('one read and one claim cover a resume that falls back to spawn', async () => {
  const h = await mailHarness()
  const issue = await h.createIssue({ title: 'Unresumable recipient' })
  h.put({ sessionId: TARGET, issueId: issue.id, status: 'hibernated' })
  h.transport.ok = false
  h.transport.reason = 'no resume ref'
  h.transport.failSessions = [TARGET]
  try {
    const counts = await cooldownStatements(h, async () => {
      const result = await h.svc.send(
        messageTestWriter(h.store),
        { kind: 'agent', sessionId: SENDER },
        { to: { kind: 'session', id: TARGET }, body: 'Resume or spawn', lifecycle: 'wake' },
      )
      expect(result.disposition).toBe('spawning')
      expect(result.message.deliveryStatus).toBe('dispatched')
    })
    expect(counts).toEqual({ reads: 1, writes: 1 })
    expect(h.wakeSpawns).toHaveLength(1)
  } finally {
    await h.store.close()
  }
})

it('a failed spawn keeps its single cooldown read and claim for retry scheduling', async () => {
  const target = await fixture(true)
  const svc = await target.open()
  try {
    expect(await cooldownStatements(target.h, async () => await target.send(svc))).toEqual({
      reads: 1,
      writes: 1,
    })
  } finally {
    await target.dispose()
  }
})
