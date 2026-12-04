/** The chain brake keeps its depth across service restarts and rolls back with its status. */
import { asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  expectEffectOnceAcrossRestart,
  expectEffectOnceTwice,
  TransactionFault,
} from '../../test-support/effect-once'
import {
  HOP_AT,
  HOP_SESSION,
  type HopMark,
  hopMessage,
  markHop,
} from '../../test-support/message-hop'
import { messageTestWriter, messageTestWriters } from '../../test-support/message-writer'
import { seedMessage } from '../../test-support/seed-message'
import {
  countStatements,
  expectConstantStatements,
  type StatementTally,
} from '../../test-support/statement-count'
import { WAKE_COOLDOWN_MS } from './brakes'
import { type MailHarness, mailHarness } from './characterization-support'
import { HOP_LIMIT, type MessageDeliveryDeps, MessageDeliveryService } from './service'

/** New service, same saved rows. Only its transaction runner is replaced by the crash seam. */
function restart(h: MailHarness, fault = new TransactionFault()): MessageDeliveryService {
  const deps = (h.svc as unknown as { deps: MessageDeliveryDeps }).deps
  return new MessageDeliveryService({
    ...deps,
    writers: messageTestWriters({ transact: fault.wrap(h.store.transact.bind(h.store)) }),
  })
}

function hopOnly(tally: StatementTally): StatementTally {
  const byQuery = new Map(
    [...tally.byQuery].filter(([sql]) => sql.includes('session_message_hops')),
  )
  return { byQuery, statements: [...byQuery.values()].reduce((a, b) => a + b, 0) }
}

async function markedCase(mark: HopMark) {
  const h = await mailHarness()
  await seedMessage(h.store.messages, hopMessage())
  return {
    open: async (fault: TransactionFault) => restart(h, fault),
    trigger: async (svc: MessageDeliveryService) =>
      await markHop(
        svc,
        (svc as unknown as { deps: MessageDeliveryDeps }).deps.writers.daemon,
        mark,
      ),
    count: async () => {
      const row = await h.store.messages.getMessage(hopMessage().id)
      const hop = await h.store.messages.turnHopOf(HOP_SESSION)
      // Check both halves, including after the injected rollback.
      if (row?.deliveryStatus === 'stored') {
        expect(hop).toBeUndefined()
        return 0
      }
      expect(hop).toBe(hopMessage().hop)
      return 1
    },
    close: async (svc: MessageDeliveryService) => svc.dispose(),
    dispose: async () => {
      h.svc.dispose()
      await h.store.close()
    },
  }
}

describe('saved message turn hop', () => {
  it('clamps the A → B → A chain at the same depth with a new service between every hop', async () => {
    const h = await mailHarness()
    const issue = await h.createIssue({ title: 'Hop chain' })
    const a = asSessionId('chain-a')
    const b = asSessionId('chain-b')
    h.put(
      { sessionId: a, issueId: issue.id, phase: 'idle' },
      { sessionId: b, issueId: issue.id, phase: 'idle' },
    )
    try {
      for (let hop = 0; hop <= HOP_LIMIT + 1; hop++) {
        // Keep brake 1 out of the chain-depth assertion.
        h.advance(WAKE_COOLDOWN_MS + 1)
        const from = hop % 2 === 0 ? a : b
        const to = hop % 2 === 0 ? b : a
        const svc = restart(h)
        try {
          const sent = await svc.send(
            messageTestWriter(h.store),
            { kind: 'agent', sessionId: from, issueId: issue.id },
            { to: { kind: 'session', id: to }, body: `hop ${hop}`, lifecycle: 'wake' },
          )
          expect(sent.message.hop).toBe(hop)
          expect(sent.message.lifecycle).toBe(hop > HOP_LIMIT ? 'wait' : 'wake')
          if (hop > HOP_LIMIT)
            expect(sent.message.clampedFrom).toContain(`hop limit (depth ${hop} > ${HOP_LIMIT})`)
          // A handed-on row supplies the other agent's next turn's context.
          expect(await h.store.messages.turnHopOf(to)).toBe(hop)
        } finally {
          svc.dispose()
        }
      }
    } finally {
      h.svc.dispose()
      await h.store.close()
    }
  })

  for (const mark of ['markDispatched', 'markTyped', 'markDelivered'] as const) {
    it(`${mark}: a repeated mark saves the hop once`, async () => {
      const target = await markedCase(mark)
      try {
        await expectEffectOnceTwice(target)
      } finally {
        await target.dispose()
      }
    })

    it(`${mark}: status and hop roll back, then a new service retries once`, async () => {
      const target = await markedCase(mark)
      try {
        await expectEffectOnceAcrossRestart(target)
      } finally {
        await target.dispose()
      }
    })

    it(`${mark}: a repeated status does not recreate or overwrite hop context`, async () => {
      const h = await mailHarness()
      const writer = messageTestWriter(h.store)
      await seedMessage(h.store.messages, hopMessage())
      try {
        await markHop(h.svc, writer, mark)
        await h.store.messages.clearTurnHop(HOP_SESSION)
        const empty = await countStatements(h.store, () => markHop(h.svc, writer, mark))
        expect(hopOnly(empty).statements).toBe(0)
        expect(await h.store.messages.turnHopOf(HOP_SESSION)).toBeUndefined()
        await h.store.messages.setTurnHop(HOP_SESSION, 4, HOP_AT)
        const newer = await countStatements(h.store, () => markHop(h.svc, writer, mark))
        expect(hopOnly(newer).statements).toBe(0)
        expect(await h.store.messages.turnHopOf(HOP_SESSION)).toBe(4)
      } finally {
        h.svc.dispose()
        await h.store.close()
      }
    })

    it(`${mark}: a moved status adds exactly one keyed hop write at 5 and 200 rows`, async () => {
      await expectConstantStatements(
        {
          name: `${mark} hop write`,
          setup: async (size) => {
            const h = await mailHarness()
            for (let i = 0; i < size; i++)
              await h.store.messages.setTurnHop(asSessionId(`other-${i}`), i, HOP_AT)
            await seedMessage(h.store.messages, hopMessage())
            return h
          },
          target: (h) => h.store,
          count: async (h, run) => {
            const tally = await countStatements(h.store, run)
            const hops = hopOnly(tally)
            expect([...hops.byQuery.keys()][0]).toMatch(/^insert /i)
            return { result: tally.result, ...hops }
          },
          run: async (h) => await markHop(h.svc, messageTestWriter(h.store), mark),
          check: async (_result, h) =>
            expect(await h.store.messages.turnHopOf(HOP_SESSION)).toBe(2),
          teardown: async (h) => {
            h.svc.dispose()
            await h.store.close()
          },
        },
        1,
      )
    })
  }

  it('an agent send adds exactly one keyed hop read at 5 and 200 rows', async () => {
    await expectConstantStatements(
      {
        name: 'agent send hop read',
        setup: async (size) => {
          const h = await mailHarness()
          for (let i = 0; i < size; i++)
            await h.store.messages.setTurnHop(asSessionId(`other-${i}`), i, HOP_AT)
          await h.store.messages.setTurnHop(HOP_SESSION, 2, HOP_AT)
          return h
        },
        target: (h) => h.store,
        count: async (h, run) => {
          const tally = await countStatements(h.store, run)
          const hops = hopOnly(tally)
          expect([...hops.byQuery.keys()][0]).toMatch(
            /^select .* where .*workspace_id.*session_id/is,
          )
          return { result: tally.result, ...hops }
        },
        run: async (h) =>
          await h.svc.send(
            messageTestWriter(h.store),
            { kind: 'agent', sessionId: HOP_SESSION },
            { to: { kind: 'session', id: 'absent-target' }, body: 'hop read', lifecycle: 'wait' },
          ),
        check: async (result) =>
          expect((result as { message: { hop: number } }).message.hop).toBe(3),
        teardown: async (h) => {
          h.svc.dispose()
          await h.store.close()
        },
      },
      1,
    )
  })
})
