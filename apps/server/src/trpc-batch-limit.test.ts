import { TRPC_MAX_BATCH_SIZE } from '@podium/protocol'
import { initTRPC } from '@trpc/server'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { AppRouter } from './router'
import type { Context } from './trpc'
import { trpcHttp } from './trpc-http'

describe('tRPC batch limit', () => {
  function fixture(method: string) {
    let calls = 0
    const t = initTRPC.create()
    const invoke = () => ++calls
    const router = t.router({
      probe: method === 'GET' ? t.procedure.query(invoke) : t.procedure.mutation(invoke),
    })
    const app = new Hono()
    app.use(
      '/trpc/*',
      trpcHttp({
        router: router as unknown as AppRouter,
        createContext: async () => ({}) as Context,
      }),
    )
    return {
      calls: () => calls,
      send: (size: number, batched = true) =>
        app.request(
          `/trpc/${Array.from({ length: size }, () => 'probe').join(',')}${batched ? '?batch=1' : ''}`,
          {
            method,
            headers: { 'content-type': 'application/json' },
            ...(method === 'POST' ? { body: '{}' } : {}),
          },
        ),
    }
  }

  it.each([
    'GET',
    'POST',
  ])('refuses an oversized %s batch before any procedure runs', async (method) => {
    const fixtureOf = fixture(method)
    const response = await fixtureOf.send(TRPC_MAX_BATCH_SIZE + 1)
    const calls = fixtureOf.calls()
    expect({ status: response.status, calls }).toEqual({ status: 400, calls: 0 })
    expect(await response.json()).toMatchObject([{ error: { data: { code: 'BAD_REQUEST' } } }])
  })

  it.each(['GET', 'POST'])('serves a %s batch at the limit', async (method) => {
    const fixtureOf = fixture(method)
    const response = await fixtureOf.send(TRPC_MAX_BATCH_SIZE)
    expect(response.status).toBe(200)
    expect(await response.json()).toHaveLength(TRPC_MAX_BATCH_SIZE)
    expect(fixtureOf.calls()).toBe(TRPC_MAX_BATCH_SIZE)
  })

  it.each(['GET', 'POST'])('preserves a non-batched %s call', async (method) => {
    const fixtureOf = fixture(method)
    const response = await fixtureOf.send(1, false)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ result: { data: 1 } })
    expect(fixtureOf.calls()).toBe(1)
  })
})
