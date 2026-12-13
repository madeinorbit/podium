/**
 * A WRITE A SUSPENSION REFUSED ANSWERS 403 `workspace_suspended` (POD-8490), at tRPC and at
 * HTTP, however the store wrapped the refusal on its way out. The refusal is a real one: a
 * write to a suspended workspace of a test store.
 */
import { asWorkspaceId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from './store'
import { WorkspaceSuspendedError } from './store/executor/errors'
import { openTestStore } from './test-support/open-test-store'
import { errorShapeWithCause, suspendedInPlaceOfFault } from './trpc'
import { workspaceSuspendedAnswer } from './workspace-suspended-answer'

let store: SessionStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

/** The error a write to a suspended workspace throws, as the store hands it out. */
async function refusedWrite(): Promise<unknown> {
  store = await openTestStore(':memory:', undefined, undefined, {
    workspace: asWorkspaceId('ws_suspended_answer'),
  })
  const lifecycle = store.database.workspaceLifecycle
  await lifecycle.provision(store.workspaceId)
  await lifecycle.suspend(store.workspaceId, {
    kind: 'abuse',
    level: 'suspended',
    reason: 'answer test',
    by: 'test',
  })
  const open = store
  return await open
    .transact(async () => {
      await open.sync.appendChanges(
        [{ entity: 'agentProfile', entityId: 'ap_refused', op: 'upsert', payload: '{}' }],
        Date.now(),
      )
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
}

/** A plain throw as tRPC's own procedure call wraps it: a 500 with the throw as its cause. */
const asFault = (cause: unknown) =>
  new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'fault', cause })

describe('a write a suspension refused', () => {
  it('answers FORBIDDEN with its sentence and the code workspace_suspended at tRPC', async () => {
    const refused = await refusedWrite()
    expect(refused).toBeDefined()
    for (const thrown of [refused, new Error('the issue could not save', { cause: refused })]) {
      const answered = suspendedInPlaceOfFault(asFault(thrown))
      expect(answered?.code).toBe('FORBIDDEN')
      expect(answered?.message).toMatch(/suspended/)
      const shape = errorShapeWithCause(
        { message: answered?.message ?? '', data: {} },
        answered ?? {},
      )
      expect(shape.data).toMatchObject({ refusalCode: 'workspace_suspended' })
    }
    // Anything else is left to the other refusals and the fault answer.
    expect(suspendedInPlaceOfFault(asFault(new Error('disk full')))).toBeUndefined()
  })

  it('answers 403 workspace_suspended at HTTP', async () => {
    const refused = await refusedWrite()
    const app = new Hono()
    app.onError((error, c) => {
      const suspended = workspaceSuspendedAnswer(error)
      if (suspended !== undefined) return c.json(suspended.body, suspended.status)
      return c.json({ error: 'fault' }, 500)
    })
    app.post('/write', () => {
      throw new Error('the request failed', { cause: refused })
    })
    const answer = await app.request('/write', { method: 'POST' })
    expect(answer.status).toBe(403)
    expect(await answer.json()).toEqual({
      error: 'workspace_suspended',
      message: new WorkspaceSuspendedError('ws', 'suspended').message,
    })
    expect(workspaceSuspendedAnswer(new Error('disk full'))).toBeUndefined()
  })
})
