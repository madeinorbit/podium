import { expect, it, vi } from 'vitest'
import { createStartupYield } from './startup-scheduler'

it('keeps cheap batches in one bounded turn and yields when its budget is spent', async () => {
  let time = 0
  const post = vi.fn(async () => {
    time += 50
  })
  const yieldToHost = createStartupYield(post, () => time)
  for (time = 1; time < 8; time++) await yieldToHost()
  expect(post).not.toHaveBeenCalled()
  await yieldToHost()
  expect(post).toHaveBeenCalledTimes(1)
  time += 7
  await yieldToHost()
  expect(post).toHaveBeenCalledTimes(1)
  time++
  await yieldToHost()
  expect(post).toHaveBeenCalledTimes(2)
})

it('waits for the browser to yield before opening the next work budget', async () => {
  let time = 0
  let resume!: () => void
  const post = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resume = resolve
      }),
  )
  const yieldToHost = createStartupYield(post, () => time)
  time = 9
  let complete = false
  const waiting = yieldToHost().then(() => {
    complete = true
  })
  await Promise.resolve()
  expect(complete).toBe(false)
  time = 100
  resume()
  await waiting
  expect(complete).toBe(true)
  time = 107
  await yieldToHost()
  expect(post).toHaveBeenCalledTimes(1)
})
