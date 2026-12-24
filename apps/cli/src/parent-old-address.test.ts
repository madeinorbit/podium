import { afterEach, expect, it, vi } from 'vitest'
import { serveOldAddressWithoutDaemon } from './parent-old-address'

afterEach(() => {
  vi.useRealTimers()
})

const config = () => ({ mode: 'daemon' as const })

it('leaves the old address to the daemon where one runs', async () => {
  const start = vi.fn(async () => true)
  await serveOldAddressWithoutDaemon(['daemon'], { config, start })
  expect(start).not.toHaveBeenCalled()
})

it('answers it itself without a daemon, and takes it over from an outgoing parent', async () => {
  vi.useFakeTimers()
  let free = false
  const resume = vi.fn(async () => free)
  await serveOldAddressWithoutDaemon([], { config, start: async () => false, resume })
  await vi.advanceTimersByTimeAsync(5_000)
  expect(resume).toHaveBeenCalledTimes(1)
  free = true
  await vi.advanceTimersByTimeAsync(5_000)
  expect(resume).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(resume).toHaveBeenCalledTimes(2)
})

it('asks once on a computer whose server never moved', async () => {
  vi.useFakeTimers()
  const resume = vi.fn(async () => undefined)
  await serveOldAddressWithoutDaemon([], { config, start: async () => undefined, resume })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(resume).not.toHaveBeenCalled()
})
