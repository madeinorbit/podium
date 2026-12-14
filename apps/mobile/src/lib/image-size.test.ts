import { afterEach, expect, it, vi } from 'vitest'
import { readImageSize } from './image-size'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('sizes a real RN-web ImageLoader request and clears its polling interval', async () => {
  vi.useFakeTimers()
  const images: BrowserImage[] = []
  class BrowserImage {
    constructor() {
      images.push(this)
    }
    naturalWidth = 80
    naturalHeight = 60
    onload: ((event: Event) => void) | null = null
    onerror: ((event: Event) => void) | null = null
    set src(_value: string) {}
    decode() {
      return Promise.resolve()
    }
  }
  vi.stubGlobal('Image', BrowserImage)
  // The actual RN-web loader calls success after decoding. Missing callbacks
  // used to reject here and leave the 16ms polling interval running forever.
  const size = readImageSize('https://podium.example/image.png', {
    Authorization: 'Bearer fixture',
  })
  images[0]?.onload?.(new Event('load'))
  await expect(size).resolves.toEqual({ width: 80, height: 60 })
  expect(vi.getTimerCount()).toBe(0)
})

it('rejects a failed image instead of leaving sizing pending', async () => {
  vi.useFakeTimers()
  const images: BrokenImage[] = []
  class BrokenImage {
    constructor() {
      images.push(this)
    }
    onerror: ((event: Event) => void) | null = null
    set src(_value: string) {}
  }
  vi.stubGlobal('Image', BrokenImage)
  const failed = expect(readImageSize('https://podium.example/missing.png')).rejects.toBeDefined()
  images[0]?.onerror?.(new Event('error'))
  await failed
  expect(vi.getTimerCount()).toBe(0)
})
