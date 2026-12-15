/** The queued withdrawal's database work stays fixed as the recipient's queue grows. */
import { asMachineId, asSessionId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { expect, it } from 'vitest'
import { ensureDeliverCommands } from '../modules/sessions/deliver-command'
import { retractTurnOnRows } from '../modules/sessions/turn-rows'
import { seedAgentSessions } from '../test-support/agent-session-rows'
import { addMachine } from '../test-support/member-machine-fixture'
import { spawnMessage } from '../test-support/message-spawn'
import { openTestStore } from '../test-support/open-test-store'
import { seedMessage } from '../test-support/seed-message'
import { seedSessionRow } from '../test-support/session-row-seed'
import { countStatements } from '../test-support/statement-count'

it('withdraws with eight statements at queue sizes 5 and 200', async () => {
  const store = await openTestStore(':memory:')
  try {
    const machineId = asMachineId('retract-machine')
    await addMachine(store, machineId, firstAdminMemberId())
    for (const size of [5, 200]) {
      const sessionId = asSessionId(`withdraw-${size}`)
      await seedAgentSessions(store, [sessionId], firstAdminMemberId(), { machineId })
      const session = await store.sessions.getSession(sessionId)
      if (!session) throw new Error('the withdrawal fixture needs its session')
      await seedSessionRow(store, fixtureWriteScope(), { ...session, status: 'live' })
      for (let i = 0; i < size; i++) {
        await store.sync.enqueueMessage({
          id: `other-${size}-${i}`,
          sessionId,
          text: 'another queued turn',
          queuedAt: i + 1,
        })
      }
      const id = `msg-withdraw-${size}`
      await seedMessage(store.messages, {
        ...spawnMessage(id),
        toKind: 'session',
        toId: sessionId,
        deliveryStatus: 'dispatched',
        deliveredTo: sessionId,
      })
      await store.sync.enqueueMessage({
        id,
        sessionId,
        text: 'withdraw first',
        queuedAt: 0,
        sourceMessageId: id,
      })
      await ensureDeliverCommands(store, sessionId)
      const { result, statements } = await countStatements(store, async () =>
        retractTurnOnRows(
          {
            store,
            now: () => 1_000,
            withdrawn: async (messageId) => {
              await store.messages.markCancelled(fixtureWriteScope(), messageId)
            },
          },
          sessionId,
          id,
        ),
      )
      expect({ result, statements }).toEqual({ result: 'cancelled', statements: 8 })
      expect(await store.messages.getMessage(id)).toMatchObject({ deliveryStatus: 'cancelled' })
      expect((await store.sync.listQueuedMessages(sessionId)).length).toBe(size)
    }
  } finally {
    await store.close()
  }
})
