import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { currentSkew, resetSkewNotice } from '@/app/skew-notice'
import { askServedAssets } from '@/lib/served-assets'
import ClientWorker, { ASK_EVERY_MS } from './ClientWorker'

vi.mock('@/app/pwa-register', () => ({ useRegisterSW: () => {} }))
vi.mock('@/lib/served-assets', () => ({ askServedAssets: vi.fn() }))

beforeEach(() => {
  vi.useFakeTimers()
  resetSkewNotice()
  vi.mocked(askServedAssets).mockReset().mockResolvedValue({ answer: 'ok' })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('an open page asks every few minutes and on return, and says when a new version is out', async () => {
  render(<ClientWorker httpOrigin="https://api.example" />)
  await vi.advanceTimersByTimeAsync(ASK_EVERY_MS)
  expect(askServedAssets).toHaveBeenCalledOnce()
  expect(currentSkew()).toBeNull()

  vi.mocked(askServedAssets).mockResolvedValue({ answer: 'replaced' })
  await vi.advanceTimersByTimeAsync(60_000)
  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('focus'))
  await vi.advanceTimersByTimeAsync(0)
  expect(askServedAssets).toHaveBeenCalledTimes(2)
  expect(currentSkew()?.source).toBe('assets-replaced')
})
