import { TRPCError } from '@trpc/server'
import { describe, expect, it } from 'vitest'
import {
  machineChildAnswer,
  machineChildCallPath,
  runsInMachineChild,
} from './machine-child-procedures'

describe('the procedures a self-hosted parent passes to its machine child (POD-8168)', () => {
  it('names the rollout families, the emitter readers and nothing else', () => {
    for (const path of [
      'updates.fleet',
      'updates.start',
      'operations.cancel',
      'operations.active',
      'telemetry.preview',
      'telemetry.recordGithubStar',
      'logs.crash',
    ]) {
      expect(runsInMachineChild(path), path).toBe(true)
    }
    for (const path of [
      'auth.status',
      'telemetry.set',
      'logs.forward',
      'sync.submit',
      'updatesFeed.read',
      'updates.fleet,auth.status',
    ]) {
      expect(runsInMachineChild(path), path).toBe(false)
    }
  })

  it('asks a query by GET with its input in the query string, a mutation by POST', () => {
    expect(
      machineChildCallPath({ path: 'updates.fleet', type: 'query', input: undefined }),
    ).toEqual({ path: '/trpc/updates.fleet', method: 'GET' })
    expect(
      machineChildCallPath({ path: 'updates.checkSpace', type: 'query', input: { id: 'm 1' } }),
    ).toEqual({
      path: `/trpc/updates.checkSpace?input=${encodeURIComponent('{"id":"m 1"}')}`,
      method: 'GET',
    })
    expect(
      machineChildCallPath({ path: 'operations.cancel', type: 'mutation', input: { id: 'op' } }),
    ).toEqual({ path: '/trpc/operations.cancel', method: 'POST', body: '{"id":"op"}' })
  })

  it("answers with the child's data, and throws the child's refusal with its code", async () => {
    expect(
      await machineChildAnswer(Response.json({ result: { data: { ok: 1 } } }, { status: 200 })),
    ).toEqual({ ok: 1 })
    const refused = machineChildAnswer(
      Response.json(
        {
          error: {
            message: 'requires an admin account',
            code: -32003,
            data: { code: 'FORBIDDEN', httpStatus: 403 },
          },
        },
        { status: 403 },
      ),
    )
    await expect(refused).rejects.toBeInstanceOf(TRPCError)
    await expect(refused).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'requires an admin account',
    })
  })

  it('answers a child that is not ready as unavailable, not as a fault', async () => {
    await expect(
      machineChildAnswer(Response.json({ error: 'server_not_ready' }, { status: 503 })),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    await expect(
      machineChildAnswer(new Response('Server is shutting down', { status: 503 })),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  })
})
