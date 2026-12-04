import { requireOptionalNativeModule } from 'expo-modules-core'
import { AppState, Platform } from 'react-native'
import { startupTiming } from './startup-timing'

interface NativeStartup {
  beginRuntime(): { runtimeOrdinal: number; sampledUptimeMs: number }
  uptimeMs(): number
  write(line: string): void
}

// Optional for Expo Go, Android and an older native binary. The native writer
// uses public OSLog at default severity, independent of Release's console sink.
try {
  const native = requireOptionalNativeModule<NativeStartup>('PodiumStartup')
  const write = (line: string) => {
    try {
      if (native) native.write(line)
      else console.info(line)
    } catch {
      /* Diagnostics cannot interrupt app state or layout callbacks. */
    }
  }
  const clockReadStart = performance.now()
  const clock = native?.beginRuntime()
  const clockReadEnd = performance.now()
  startupTiming.context({
    platform: Platform.OS === 'ios' ? 'ios' : 'android',
    runtime: clock ? (clock.runtimeOrdinal === 1 ? 'process-cold' : 'js-reload') : 'unknown',
  })
  startupTiming.installWriter(write)
  // Both clocks are monotonic. The call's bracket bounds the alignment error;
  // never subtract an OS launch command's wall clock from performance.now().
  write(
    `[podium-startup-clock] ${JSON.stringify({ version: 1, jsBeforeMs: clockReadStart, jsAfterMs: clockReadEnd, nativeUptimeMs: clock?.sampledUptimeMs ?? null })}`,
  )
  let backgrounded = false
  let generation = 0
  AppState.addEventListener('change', (state) => {
    if (state === 'background') {
      backgrounded = true
      generation += 1
    }
    if (state !== 'active' || !backgrounded) return
    backgrounded = false
    const activeGeneration = ++generation
    const resumed = startupTiming.resume((run) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (generation === activeGeneration) run()
        }),
      ),
    )
    if (!resumed) return
    try {
      const before = performance.now()
      const uptime = native?.uptimeMs()
      const after = performance.now()
      write(
        `[podium-startup-clock] ${JSON.stringify({ version: 1, jsBeforeMs: before, jsAfterMs: after, nativeUptimeMs: uptime ?? null })}`,
      )
    } catch {}
  })
} catch {
  startupTiming.installWriter((line) => console.info(line))
}
