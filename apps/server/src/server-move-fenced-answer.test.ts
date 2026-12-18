/**
 * A WRITE A SERVER MOVE'S FENCE REFUSED ANSWERS PLAINLY (POD-7368, condition 4): while the move
 * fences the store, a write answers 503 "the server is being moved", never SQLite's read-only
 * error, and reads keep working. The refusal is a real one: a write to a fenced test store.
 */
import { asWorkspaceId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from './store'
import { openTestStore } from './test-support/open-test-store'
import { movingInPlaceOfFault, SERVER_BEING_MOVED } from './trpc'

let store: SessionStore | undefined
afterEach(async () => {
  if (store?.transferFenceActive) await store.endTransferFence()
  await store?.close()
  store = undefined
})

/** A plain throw as tRPC's own procedure call wraps it: a 500 with the throw as its cause. */
const asFault = (cause: unknown) =>
  new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'fault', cause })

/** A write to the store, and what it threw. */
async function write(open: SessionStore): Promise<unknown> {
  return await open
    .transact(async () => {
      await open.sync.appendChanges(
        [{ entity: 'agentProfile', entityId: 'ap_fenced', op: 'upsert', payload: '{}' }],
        Date.now(),
      )
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
}

describe('a write the server move fence refused', () => {
  it('answers SERVICE_UNAVAILABLE "the server is being moved"; reads keep working', async () => {
    store = await openTestStore(':memory:', undefined, undefined, {
      workspace: asWorkspaceId('ws_fenced_answer'),
    })
    const open = store
    await open.beginTransferFence()
    const refused = await write(open)
    expect(refused).toBeDefined()
    for (const thrown of [refused, new Error('the issue could not save', { cause: refused })]) {
      const answered = movingInPlaceOfFault(asFault(thrown), open.transferFenceActive)
      expect(answered?.code).toBe('SERVICE_UNAVAILABLE')
      expect(answered?.message).toBe(SERVER_BEING_MOVED)
      expect(answered?.message).not.toMatch(/readonly/i)
    }
    // Reading is not refused under the fence.
    await expect(open.users.list()).resolves.toBeDefined()
  })

  it('leaves every other fault alone, and a read-only fault with no fence held', async () => {
    store = await openTestStore(':memory:', undefined, undefined, {
      workspace: asWorkspaceId('ws_unfenced_answer'),
    })
    const open = store
    await open.beginTransferFence()
    const refused = await write(open)
    await open.endTransferFence()
    expect(movingInPlaceOfFault(asFault(refused), false)).toBeUndefined()
    expect(movingInPlaceOfFault(asFault(new Error('disk full')), true)).toBeUndefined()
    // After the release the store writes again.
    expect(await write(open)).toBeUndefined()
  })
})
