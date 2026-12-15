import { expect, test } from 'bun:test'
import { failureNoticeId } from './message-ids'
import {
  type ApiAloneAnswer,
  sendProcedure,
  sendSyncCommand,
  startApiAlone,
} from './test-support/api-alone'
import type { CoreSnapshot } from './test-support/core-test-api-alone'

const dataOf = <T>(answer: ApiAloneAnswer): T => {
  expect(answer.status).toBe(200)
  return (answer.body as { result: { data: T } }).result.data
}

const rowsOf = (snapshot: CoreSnapshot, table: string) =>
  (snapshot.tables[table] ?? []).map((row) => JSON.parse(row) as Record<string, unknown>)

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: an API-only process settles cancelled wake launches with the machine stopped`, async () => {
    const h = await startApiAlone(engine)
    try {
      await h.stopMachine()
      const snapshot = async () => (await h.a.op({ op: 'snapshot' })) as CoreSnapshot
      const wake = async () => {
        const sent = dataOf<{ id: string; ok: boolean }>(
          await sendProcedure(h.a, 'messages.send', 'mutation', {
            to: h.fixtures.unresumableAgentId,
            body: 'Withdraw this wake before its first turn',
            lifecycle: 'wake',
          }),
        )
        expect(sent.ok).toBe(true)
        await h.a.op({ op: 'settle' })
        const launch = rowsOf(await snapshot(), 'effects').find((row) => {
          const input =
            typeof row.input_json === 'string' ? JSON.parse(row.input_json) : row.input_json
          return input?.spawnAgent?.wakeMessageId === sent.id
        })
        expect(launch).toMatchObject({ kind: 'session.launch', status: 'pending', attempts: 0 })
        return { messageId: sent.id, launch: launch! }
      }

      const cancelled = await wake()
      expect(
        dataOf(
          await sendSyncCommand(h.a, 'effects.cancel', {
            mutationId: 'cancel-pending-wake',
            input: { id: cancelled.launch.id },
          }),
        ),
      ).toMatchObject({ outcome: 'applied', result: { status: 'cancelled' } })
      const failed = await snapshot()
      expect(
        rowsOf(failed, 'messages').find((row) => row.id === cancelled.messageId),
      ).toMatchObject({ delivery_status: 'failed' })
      expect(
        rowsOf(failed, 'messages').some((row) => row.id === failureNoticeId(cancelled.messageId)),
      ).toBe(true)

      const retracted = await wake()
      expect(
        dataOf(
          await sendProcedure(h.a, 'messages.cancel', 'mutation', {
            id: retracted.messageId,
          }),
        ),
      ).toMatchObject({ id: retracted.messageId })
      // The response acknowledges the retract request; its after-commit withdrawal
      // may still be in flight, especially on Postgres. Prove it ends with M down.
      const deadline = Date.now() + 10_000
      let withdrawn: Record<string, unknown> | undefined
      do {
        await h.a.op({ op: 'settle' })
        withdrawn = rowsOf(await snapshot(), 'messages').find(
          (row) => row.id === retracted.messageId,
        )
        if (withdrawn?.delivery_status === 'cancelled') break
        await new Promise((resolve) => setTimeout(resolve, 25))
      } while (Date.now() < deadline)
      expect(withdrawn).toMatchObject({ delivery_status: 'cancelled' })
      expect(h.liveProblems(await h.census())).toEqual([])

      await h.startMachine()
      await h.machineOp({ op: 'settle' })
      const after = await snapshot()
      for (const { messageId, launch } of [cancelled, retracted]) {
        expect(rowsOf(after, 'sessions').some((row) => row.id === launch.target_id)).toBe(false)
        expect(
          rowsOf(after, 'queued_messages').some((row) => row.source_message_id === messageId),
        ).toBe(false)
      }
      expect(rowsOf(after, 'messages').find((row) => row.id === retracted.messageId)).toMatchObject(
        { delivery_status: 'cancelled' },
      )
      expect(h.liveProblems(await h.census())).toEqual([])
    } finally {
      await h.close()
    }
  }, 180_000)
}
