import { createTRPCUntypedClient, httpBatchLink } from '@trpc/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WORKSPACE_CAPACITY_MAX_RETRIES, workspaceCapacityLink } from './workspace-capacity'

const refusal = {
  message: 'Too many workspace HTTP requests; retry shortly.',
  code: -32029,
  data: {
    code: 'TOO_MANY_REQUESTS',
    httpStatus: 429,
    refusalCode: 'workspace_http_limit',
    retryAfterMs: 1_000,
  },
}

function clientFor(respond: (attempt: number) => Response) {
  let attempts = 0
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => respond(++attempts))
  return {
    fetch,
    client: createTRPCUntypedClient({
      links: [workspaceCapacityLink(), httpBatchLink({ url: 'https://podium.test/trpc', fetch })],
    }),
  }
}

const busy = (error: unknown = refusal) => Response.json([{ error }], { status: 429 })
const success = () => Response.json([{ result: { data: 'saved' } }])

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('workspace admission retry with the real tRPC client', () => {
  it('honors the server cooldown before replaying a read', async () => {
    const { client, fetch } = clientFor((attempt) => (attempt === 1 ? busy() : success()))
    const outcome = client.query('read').catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(999)
    expect(fetch).toHaveBeenCalledOnce()
    await vi.runAllTimersAsync()
    expect(await outcome).toBe('saved')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    'mutationId',
    'idempotencyKey',
  ])('retries a mutation carrying %s with the same wire input', async (key) => {
    const { client, fetch } = clientFor((attempt) => (attempt === 1 ? busy() : success()))
    const outcome = client
      .mutation('write', { [key]: 'stable-key', value: 42 })
      .catch((error: unknown) => error)
    await vi.runAllTimersAsync()
    expect(await outcome).toBe('saved')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[0]?.[1]?.body).toBe(fetch.mock.calls[1]?.[1]?.body)
  })

  it.each([
    undefined,
    { id: 'ordinary-id' },
    { mutationId: '' },
    { mutationId: '  ' },
    { receipt: { feedId: 'feed', seq: 4 } },
  ])('does not replay a mutation without a deduplication key: %j', async (input) => {
    const { client, fetch } = clientFor(() => busy())
    const outcome = client.mutation('write', input).catch((error: unknown) => error)
    await vi.runAllTimersAsync()
    expect(await outcome).toMatchObject({ message: refusal.message, data: refusal.data })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('gives up with the readable refusal after its bounded backoff', async () => {
    const { client, fetch } = clientFor(() => busy())
    const outcome = client.query('read').catch((error: unknown) => error)
    const started = Date.now()
    await vi.runAllTimersAsync()
    expect(await outcome).toMatchObject({ message: refusal.message, data: refusal.data })
    expect(fetch).toHaveBeenCalledTimes(WORKSPACE_CAPACITY_MAX_RETRIES + 1)
    expect(Date.now() - started).toBeGreaterThan(8_000)
    expect(Date.now() - started).toBeLessThanOrEqual(40_000)
  })

  it.each([
    { ...refusal.data, code: 'UNAUTHORIZED' },
    { ...refusal.data, refusalCode: 'another_limit' },
    { ...refusal.data, httpStatus: 503 },
    { ...refusal.data, retryAfterMs: undefined },
    { ...refusal.data, retryAfterMs: -1 },
    { ...refusal.data, retryAfterMs: 60_000 },
  ])('does not retry unrelated refusals or invalid cooldowns: %j', async (data) => {
    const { client, fetch } = clientFor(() => busy({ ...refusal, data }))
    const outcome = client.query('read').catch((error: unknown) => error)
    await vi.runAllTimersAsync()
    expect(await outcome).toMatchObject({ message: refusal.message })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('cancels the backoff without sending another request', async () => {
    const controller = new AbortController()
    const { client, fetch } = clientFor(() => busy())
    const outcome = client
      .query('read', undefined, { signal: controller.signal })
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledOnce()
    controller.abort(new Error('Canceled by caller'))
    await vi.runAllTimersAsync()
    expect(await outcome).toMatchObject({ message: 'Canceled by caller' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('does not send an already canceled operation', async () => {
    const controller = new AbortController()
    controller.abort(new Error('Already canceled'))
    const { client, fetch } = clientFor(() => success())
    const outcome = client
      .query('read', undefined, { signal: controller.signal })
      .catch((error: unknown) => error)
    await vi.runAllTimersAsync()
    expect(await outcome).toMatchObject({ message: 'Already canceled' })
    expect(fetch).not.toHaveBeenCalled()
  })
})
