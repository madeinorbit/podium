import { initTRPC } from '@trpc/server'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { AppRouter } from './router'
import type { Context } from './trpc'
import { trpcHttp } from './trpc-http'

describe('tRPC batch limit', () => {
  it.each(['GET', 'POST'])('refuses an oversized %s batch before any procedure runs', async (method) => {
    let calls = 0
    const t = initTRPC.create()
    const invoke = () => ++calls
    const router = t.router({ probe: method === 'GET' ? t.procedure.query(invoke) : t.procedure.mutation(invoke) })
    const app = new Hono()
    app.use('/trpc/*', trpcHttp({
      router: router as unknown as AppRouter,
      createContext: async () => ({} as Context),
    }))
    const paths = Array.from({ length: 11 }, () => 'probe').join(',')
    const response = await app.request(`/trpc/${paths}?batch=1`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}),
    })
    expect({ status: response.status, calls }).toEqual({ status: 400, calls: 0 })
  })
})
