import { afterEach, expect, it, vi } from 'vitest'
import { recoverStalePhoneChunk, resetStaleChunkRecoveryForTests } from './phone-stale-chunks'

afterEach(resetStaleChunkRecoveryForTests)

it('takes a fresh build for an unknown Metro module, at most once across page boots', () => {
  const map = new Map<string, string>()
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  }
  const refresh = vi.fn(async () => {})
  const options = { storage, refresh, now: () => 1_000_000 }
  const error = new Error('Requiring unknown module "4021"')
  expect(recoverStalePhoneChunk(error, 'old', options)).toBe(true)
  expect(recoverStalePhoneChunk(error, 'old', options)).toBe(false)
  resetStaleChunkRecoveryForTests()
  expect(recoverStalePhoneChunk(error, 'new', options)).toBe(false)
  expect(refresh).toHaveBeenCalledOnce()
})

it('does not reload for ordinary application errors or when loop protection cannot persist', () => {
  const refresh = vi.fn(async () => {})
  const storage = {
    getItem() {
      throw new Error('denied')
    },
    setItem() {},
  }
  expect(recoverStalePhoneChunk(new Error('application bug'), 'v', { storage, refresh })).toBe(
    false,
  )
  expect(
    recoverStalePhoneChunk(new Error('Requiring unknown module "42"'), 'v', { storage, refresh }),
  ).toBe(false)
  expect(refresh).not.toHaveBeenCalled()
})
