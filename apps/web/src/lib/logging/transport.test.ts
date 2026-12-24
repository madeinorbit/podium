import { LogForwardSignedOutError } from '@podium/client-core/logging'
import { TRPCClientError } from '@trpc/client'
import { expect, it } from 'vitest'
import type { Trpc } from '@/app/trpc'
import { trpcLogTransport } from './transport'

const forward = (error: Error) =>
  trpcLogTransport({
    logs: {
      forward: {
        mutate: async () => {
          throw error
        },
      },
    },
  } as unknown as Trpc).forward({ origin: { role: 'web' }, records: [] } as never)

it('says when the server knows nobody here, so the sink asks once a minute (POD-9211)', async () => {
  const fromRouter = TRPCClientError.from({
    error: { code: -32001, message: 'sign in', data: { code: 'UNAUTHORIZED', httpStatus: 401 } },
  } as never)
  await expect(forward(fromRouter)).rejects.toBeInstanceOf(LogForwardSignedOutError)
  // The hosted gate in front of the router answers without tRPC's shape.
  const fromGate = TRPCClientError.from(new Error('Unable to transform response from server'), {
    meta: { response: new Response('{}', { status: 401 }) },
  })
  await expect(forward(fromGate)).rejects.toBeInstanceOf(LogForwardSignedOutError)
  const restarting = TRPCClientError.from(new Error('503'), {
    meta: { response: new Response('{}', { status: 503 }) },
  })
  await expect(forward(restarting)).rejects.toBe(restarting)
})
