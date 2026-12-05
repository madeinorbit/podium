import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asIssueId, asUserId, firstAdminMemberId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MessageRow } from '../../store'
import { spanOpen } from '../../store/executor/executor'
import { NotificationArbiter } from '../../store/notification-facts'
import {
  type EffectOnceCase,
  expectEffectOnceAcrossRestart,
  expectEffectOnceTwice,
  TransactionFault,
} from '../../test-support/effect-once'
import {
  attentionEvents,
  EFFECT_ONCE_ATTENTION_MESSAGE,
} from '../../test-support/effect-once-scenarios'
import { messageTestWriters } from '../../test-support/message-writer'
import { openTestStore } from '../../test-support/open-test-store'
import { seedMessage } from '../../test-support/seed-message'
import {
  expectArmed,
  expectConstantStatements,
  type StatementPin,
  seedStewardPoll,
} from '../../test-support/statement-count'
import type { IssueService } from '../issues/service'
import { ATTENTION_CLAIM_TTL_MS, type MessageDeliveryDeps, MessageDeliveryService } from './service'

const MESSAGE = EFFECT_ONCE_ATTENTION_MESSAGE
const REASON = 'wake did not happen (unreachable); message stays queued'
const FACT_KEY = `message.attention:${MESSAGE.id}`
const NOW = '2026-12-04T00:00:00.000Z'
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface AttentionInside {
  needsAttention(message: MessageRow, reason: string): Promise<void>
}
const inside = (svc: MessageDeliveryService) => svc as unknown as AttentionInside

async function open(path?: string, fault = new TransactionFault(), now: () => string = () => NOW) {
  const store = await openTestStore(path ?? ':memory:')
  const notifiedInSpans: boolean[] = []
  const notify = vi.fn(async (_notice: { messageId: string; reason: string; body: string }) => {
    notifiedInSpans.push(spanOpen())
  })
  const deps: MessageDeliveryDeps = {
    messages: store.messages,
    notificationFacts: store.notificationFacts,
    events: store.events,
    transact: fault.wrap(store.transact.bind(store)),
    writers: messageTestWriters(store),
    soleActiveMember: async () => {
      const member = await store.users.soleActiveMember()
      return member ? asUserId(member.id) : undefined
    },
    legacyRowOwner: () => firstAdminMemberId(store),
    // The guard does not resolve or deliver its already-read message.
    issues: {} as IssueService,
    sessions: {
      sessionById: async () => undefined,
      listSessionsForIssue: async () => [],
      readSessionFactsByIssue: async () => [],
      readSessionFactsByWorktree: async () => [],
      sendText: async () => ({ ok: false }),
      queueText: async () => ({ ok: false }),
      interruptText: async () => ({ ok: false }),
    },
    notifyOperator: notify,
    now,
  }
  const svc = new MessageDeliveryService(deps)
  const arbiter = new NotificationArbiter(store.notificationFacts, now)
  return {
    store,
    svc,
    notify,
    arbiter,
    trigger: (reason = REASON, message = MESSAGE) => inside(svc).needsAttention(message, reason),
    close: async () => {
      try {
        expect(notifiedInSpans, 'notifications follow the outermost commit').not.toContain(true)
      } finally {
        await store.close()
      }
    },
  }
}
type Instance = Awaited<ReturnType<typeof open>>

/** Each helper opens new service and store instances over the same saved database. */
async function attentionCase(): Promise<EffectOnceCase<Instance>> {
  const dir = mkdtempSync(join(tmpdir(), 'podium-attention-'))
  dirs.push(dir)
  const path = join(dir, 'podium.db')
  const seeded = await open(path)
  try {
    await seedMessage(seeded.store.messages, MESSAGE)
  } finally {
    await seeded.close()
  }
  return {
    open: async (fault) => await open(path, fault),
    trigger: async (instance) => await instance.trigger(),
    count: async ({ store, arbiter, notify }) => {
      const count = await attentionEvents(store)
      expect(await arbiter.isClaimed(FACT_KEY, REASON)).toBe(count > 0)
      if (count === 0) expect(notify).not.toHaveBeenCalled()
      return count
    },
    close: async (instance) => {
      // The failed transaction and the losing new instance must not notify.
      expect(instance.notify.mock.calls.length).toBeLessThanOrEqual(1)
      await instance.close()
    },
  }
}

describe('message attention is claimed with its alarm', () => {
  it('raises the same message and reason once when called twice', async () => {
    await expectEffectOnceTwice(await attentionCase())
  })

  it('rolls back a crash before commit, then raises once across new service instances', async () => {
    await expectEffectOnceAcrossRestart(await attentionCase())
  })

  it('raises once per reason and per message, notifying only the winners', async () => {
    const h = await open()
    try {
      await h.trigger()
      await h.trigger('spawn-on-wake failed: unavailable')
      await h.trigger()
      expect(await attentionEvents(h.store)).toBe(2)
      await h.trigger(REASON, { ...MESSAGE, id: 'another-stuck-message' })
      await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(3))
      expect(h.notify).toHaveBeenCalledWith({
        messageId: MESSAGE.id,
        reason: REASON,
        body: MESSAGE.body,
      })
    } finally {
      await h.close()
    }
  })

  it('bounds the claim target and stores the source, addressed issue and seven-day expiry', async () => {
    const h = await open()
    try {
      const claim = vi.spyOn(h.store.notificationFacts, 'claim')
      const reason = 'x'.repeat(240)
      const issueId = asIssueId('iss_attention')
      await h.trigger(reason, { ...MESSAGE, toKind: 'issue', toId: issueId })
      await h.trigger(`${reason}different tail`, { ...MESSAGE, toKind: 'issue', toId: issueId })
      expect(ATTENTION_CLAIM_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000)
      expect(claim).toHaveBeenCalledWith({
        factKey: FACT_KEY,
        target: reason.slice(0, 200),
        source: 'message.needs_attention',
        issueId,
        createdAt: NOW,
        expiresAt: '2026-12-11T00:00:00.000Z',
      })
      expect(await attentionEvents(h.store)).toBe(1)
    } finally {
      await h.close()
    }
  })

  it('raises the same alarm again after seven days using the injected clock', async () => {
    let clock = Date.parse(NOW)
    const h = await open(undefined, undefined, () => new Date(clock).toISOString())
    try {
      await h.trigger()
      clock += ATTENTION_CLAIM_TTL_MS - 1
      await h.trigger()
      expect(await attentionEvents(h.store)).toBe(1)
      clock += 2 // The existing arbiter reclaims when expires_at < now.
      await h.trigger()
      await h.trigger()
      expect(await attentionEvents(h.store)).toBe(2)
      await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(2))
    } finally {
      await h.close()
    }
  })

  it('rolls back the claim and partial event write on error, so the next call raises it', async () => {
    const h = await open()
    try {
      const append = h.store.events.appendEvent.bind(h.store.events)
      const failed = new Error('event write failed')
      const spy = vi.spyOn(h.store.events, 'appendEvent').mockImplementationOnce(async (event) => {
        await append(event)
        throw failed
      })
      await expect(h.trigger()).rejects.toBe(failed)
      expect(await attentionEvents(h.store)).toBe(0)
      expect(await h.arbiter.isClaimed(FACT_KEY, REASON)).toBe(false)
      expect(h.notify).not.toHaveBeenCalled()
      spy.mockRestore()
      await h.trigger()
      expect(await attentionEvents(h.store)).toBe(1)
      await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(1))
    } finally {
      await h.close()
    }
  })

  it.each([false, true])('joins the outer transaction (rollback=%s)', async (rollback) => {
    const h = await open()
    try {
      const failed = new Error('outer transaction rolled back')
      const write = h.store.transact(async () => {
        await h.trigger()
        expect(await h.arbiter.isClaimed(FACT_KEY, REASON)).toBe(true)
        expect(await attentionEvents(h.store)).toBe(1)
        expect(h.notify).not.toHaveBeenCalled()
        await h.store.events.appendEvent({
          ts: NOW,
          kind: 'test.after-attention',
          subject: MESSAGE.id,
        })
        if (rollback) throw failed
      })
      if (rollback) await expect(write).rejects.toBe(failed)
      else await write
      expect(await h.arbiter.isClaimed(FACT_KEY, REASON)).toBe(!rollback)
      expect(await attentionEvents(h.store)).toBe(rollback ? 0 : 1)
      expect(
        await h.store.events.listEventsSince(0, {
          kinds: ['test.after-attention'],
          subject: MESSAGE.id,
        }),
      ).toHaveLength(rollback ? 0 : 1)
      if (rollback) expect(h.notify).not.toHaveBeenCalled()
      await h.trigger()
      expect(await attentionEvents(h.store)).toBe(1)
      await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(1))
    } finally {
      await h.close()
    }
  })
})

/** Count the real guard, with the claim and event repositories on the run's engine. */
function attentionPin(loses: boolean): StatementPin<Instance> {
  return {
    name: `needsAttention ${loses ? 'loses' : 'wins'}`,
    setup: async (size) => {
      const h = await open()
      await seedStewardPoll(h.store)
      for (let i = 0; i < size; i++) {
        await h.store.notificationFacts.claim({
          factKey: `unrelated:${i}`,
          target: REASON,
          source: null,
          issueId: null,
          createdAt: NOW,
          expiresAt: null,
        })
      }
      if (loses) await h.trigger()
      return h
    },
    target: ({ store }) => store,
    run: async (h) => await h.trigger(),
    check: async (_result, { store, arbiter }) => {
      expect(await attentionEvents(store)).toBe(1)
      expect(await arbiter.isClaimed(FACT_KEY, REASON)).toBe(true)
    },
    teardown: async (h) => await h.close(),
  }
}

describe('message attention statement budget on both engines', () => {
  it('wins in two statements, independently of other claims', async () => {
    await expectConstantStatements(attentionPin(false), 2)
  })

  it('loses in one statement, independently of other claims', async () => {
    await expectConstantStatements(attentionPin(true), 1)
  })

  it('arms the winning pin against a planted per-row claim lookup', async () => {
    await expectArmed(attentionPin(false), 2, (h, size) => {
      const claim = h.store.notificationFacts.claim.bind(h.store.notificationFacts)
      const spy = vi.spyOn(h.store.notificationFacts, 'claim').mockImplementation(async (fact) => {
        for (let i = 0; i < size; i++) {
          await h.store.notificationFacts.hasActive(`unrelated:${i}`, REASON, NOW)
        }
        return await claim(fact)
      })
      return () => spy.mockRestore()
    })
  })
})
