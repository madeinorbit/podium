import { afterEach, expect, it } from 'vitest'
import { disposeOracles, makeOracle } from '../sessions/oracle-support'
import { envelope, rowsOf, submit } from '../sync-write/outbox-test-support'

afterEach(() => disposeOracles())

it('acknowledges and deduplicates an old cursor edit without publishing a retired record', async () => {
  const o = await makeOracle()
  const pending = envelope(
    'records.userReadPosition.edit',
    { id: 'old-user\nissueEvents', patch: { lastEventId: 7, seenAt: null } },
    'retired-cursor',
  )
  expect(await submit(o, pending)).toMatchObject({
    outcome: 'applied',
    result: { ok: true },
    replayed: false,
  })
  expect(await submit(o, pending)).toMatchObject({
    outcome: 'applied',
    result: { ok: true },
    replayed: true,
  })
  expect(await rowsOf(o, pending.mutationId)).toEqual([])
  expect('readPositions' in o.store).toBe(false)
})
