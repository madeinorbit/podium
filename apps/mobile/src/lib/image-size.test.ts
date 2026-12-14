import { afterEach, expect, it, vi } from 'vitest'
import { readImageSize } from './image-size'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('sizes a real RN-web ImageLoader request and clears its polling interval', async () => {
  vi.useFakeTimers()
  class BrowserImage {
    naturalWidth = 80
    naturalHeight = 60
    onload: ((event: Event) => void) | null = null
    onerror: ((event: Event) => void) | null = null
    set src(_value: string) {
      queueMicrotask(() => this.onload?.(new Event('load')))
    }
  }
  vi.stubGlobal('Image', BrowserImage)
  // The actual RN-web loader calls success after decoding. Missing callbacks
  // used to reject here and leave the 16ms polling interval running forever.
  await expect(
    readImageSize('https://podium.example/image.png', { Authorization: 'Bearer fixture' }),
  ).resolves.toEqual({ width: 80, height: 60 })
  expect(vi.getTimerCount()).toBe(0)
})

it('rejects a failed image instead of leaving sizing pending', async () => {
  vi.useFakeTimers()
  class BrokenImage {
    onerror: ((event: Event) => void) | null = null
    set src(_value: string) {
      queueMicrotask(() => this.onerror?.(new Event('error')))
    }
  }
  vi.stubGlobal('Image', BrokenImage)
  await expect(readImageSize('https://podium.example/missing.png')).rejects.toBeDefined()
  expect(vi.getTimerCount()).toBe(0)
})
