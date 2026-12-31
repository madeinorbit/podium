import { initTRPC, TRPCError } from '@trpc/server'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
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

  it('reaches a real tRPC router with and without input (POD-9598)', async () => {
    const t = initTRPC.create()
    const router = t.router({
      updates: t.router({
        fleet: t.procedure.query(() => 'fleet'),
        checkNow: t.procedure
          .input(z.undefined().optional())
          .mutation(({ input }) => ({ input: input === undefined ? 'none' : 'some' })),
        repairPayload: t.procedure
          .input(z.object({ id: z.string().optional() }).optional())
          .mutation(({ input }) => ({ id: input?.id ?? 'host' })),
        refuses: t.procedure.mutation(() => {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'requires an admin account' })
        }),
      }),
    })
    const ask = async (path: string, type: 'query' | 'mutation', input?: unknown) => {
      const call = machineChildCallPath({ path, type, input })
      return machineChildAnswer(
        await fetchRequestHandler({
          endpoint: '/trpc',
          router,
          req: new Request(`http://child${call.path}`, {
            method: call.method,
            ...(call.body === undefined
              ? {}
              : { body: call.body, headers: { 'content-type': 'application/json' } }),
          }),
        }),
      )
    }
    expect(await ask('updates.fleet', 'query')).toBe('fleet')
    expect(await ask('updates.checkNow', 'mutation')).toEqual({ input: 'none' })
    expect(await ask('updates.repairPayload', 'mutation')).toEqual({ id: 'host' })
    expect(await ask('updates.repairPayload', 'mutation', { id: 'm1' })).toEqual({ id: 'm1' })
    await expect(ask('updates.refuses', 'mutation')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'requires an admin account',
    })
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
