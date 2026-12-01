import { afterEach, expect, it, vi } from 'vitest'

const seams = vi.hoisted(() => ({
  listener: undefined as ((state: string) => void) | undefined,
  frames: [] as Array<() => void>,
  frame: vi.fn(),
  context: vi.fn(),
  installWriter: vi.fn(),
  beginRuntime: vi.fn(() => ({ runtimeOrdinal: 1, sampledUptimeMs: 100 })),
  uptimeMs: vi.fn(() => 200),
  write: vi.fn(),
  resume: vi.fn((afterFrame: (run: () => void) => void) => {
    afterFrame(seams.frame)
    return {}
  }),
}))
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => ({
    beginRuntime: seams.beginRuntime,
    uptimeMs: seams.uptimeMs,
    write: seams.write,
  }),
}))
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: {
    addEventListener: (_: string, listener: (state: string) => void) => {
      seams.listener = listener
    },
  },
}))
vi.mock('./startup-timing', () => ({
  startupTiming: {
    context: seams.context,
    installWriter: seams.installWriter,
    resume: seams.resume,
  },
}))
afterEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  seams.frames.length = 0
  seams.listener = undefined
})

it('separates a background resume from initial activation and skips frames abandoned in background', async () => {
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => {
    seams.frames.push(run)
  })
  await import('./startup-reporter.ios')
  expect(seams.context).toHaveBeenCalledWith({ platform: 'ios', runtime: 'process-cold' })
  seams.listener?.('active')
  expect(seams.resume).not.toHaveBeenCalled()
  seams.listener?.('background')
  seams.listener?.('inactive')
  seams.listener?.('active')
  expect(seams.resume).toHaveBeenCalledOnce()
  seams.frames.shift()?.()
  seams.listener?.('background')
  seams.frames.shift()?.()
  expect(seams.frame).not.toHaveBeenCalled()
  seams.listener?.('active')
  seams.frames.shift()?.()
  seams.frames.shift()?.()
  expect(seams.frame).toHaveBeenCalledOnce()
})

it('does not throw through an app-state callback when the native log sink fails', async () => {
  vi.stubGlobal('requestAnimationFrame', () => {})
  seams.write.mockImplementationOnce(() => {
    throw new Error('unavailable log sink')
  })
  await import('./startup-reporter.ios')
  expect(() => {
    seams.listener?.('background')
    seams.listener?.('active')
  }).not.toThrow()
})
