/** Process-local launch diagnostics. Names and enum values only: never record
 * rows, origins, credentials or error messages. Each record fits in one unified
 * log message, including launches that fail before a route can mount. */
export type StartupScreen =
  | 'work'
  | 'sign-in'
  | 'server-setup'
  | 'server-unavailable'
  | 'membership-denied'
  | 'boot-trouble'
  | 'agent-setup'

export interface StartupContext {
  platform?: 'ios' | 'android' | 'web'
  runtime?: 'process-cold' | 'js-reload' | 'warm-resume' | 'unknown'
  cache?: 'restored' | 'empty' | 'retained'
  activation?: 'verified' | 'offline-cache'
}

export interface StartupTiming {
  mark(name: string): void
  measure<T>(name: string, run: () => Promise<T>): Promise<T>
  context(next: StartupContext): void
  usable(screen: StartupScreen): void
  installWriter(write: (line: string) => void): void
  workReady(ready: boolean): void
  resume(afterFrame: (run: () => void) => void): StartupTiming | undefined
  snapshot(): {
    runtimeEntryMs: number
    marks: Record<string, number>
    context: StartupContext
    finished: boolean
  }
}

export function createStartupTiming(
  now: () => number = () => performance.now(),
  initialWrite?: (line: string) => void,
  entry: 'js.entry' | 'resume.active' = 'js.entry',
): StartupTiming {
  const started = now()
  const marks = new Map<string, number>()
  const attempts = new Map<string, number>()
  const context: StartupContext = {}
  const lines: string[] = []
  let write = initialWrite
  let sequence = 0
  let contextCount = 0
  let usableScreen: StartupScreen | undefined
  let finished = false
  let workReady = false
  let resumeCount = 0
  let resumeTrace: StartupTiming | undefined
  const elapsed = () => Math.round((now() - started) * 10) / 10
  function record(value: object): void {
    const line = `[podium-startup] ${JSON.stringify({ version: 2, sequence: sequence++, runtimeEntryMs: Math.round(started * 10) / 10, ...value })}`
    lines.push(line)
    // Diagnostics must never turn a logging/bridge failure into a boot failure.
    try {
      write?.(line)
    } catch {}
  }
  function mark(name: string): void {
    const terminal =
      name.startsWith('launch.first-') ||
      name === 'launch.overlay-hidden' ||
      name.startsWith('screen.')
    if (
      // First usable is a checkpoint. The initial pool's deferred boot tail
      // still needs timings, without reopening UI milestones or later logins.
      (finished && !(name.startsWith('pool.') && marks.has('pool.attach.start'))) ||
      marks.has(name) ||
      (marks.size >= 160 && !terminal) ||
      !/^[a-z0-9.-]{1,80}$/.test(name)
    )
      return
    const atMs = elapsed()
    marks.set(name, atMs)
    record({ kind: 'mark', name, atMs })
    if (name === 'launch.overlay-hidden') mark('launch.first-frame')
    if (usableScreen && marks.has('launch.overlay-hidden')) {
      const screen = usableScreen
      usableScreen = undefined
      mark('launch.first-usable')
      record({ kind: 'usable', screen, atMs: marks.get('launch.first-usable'), context })
      finished = true
    }
  }
  async function measure<T>(name: string, run: () => Promise<T>): Promise<T> {
    if (finished || attempts.size >= 40 || !/^[a-z0-9.-]{1,60}$/.test(name)) return run()
    const attempt = (attempts.get(name) ?? 0) + 1
    attempts.set(name, attempt)
    const span = attempt === 1 ? name : `${name}.${attempt}`
    mark(`${span}.start`)
    try {
      const result = await run()
      mark(`${span}.end`)
      return result
    } catch (error) {
      mark(`${span}.error`)
      throw error
    }
  }
  function noteContext(next: StartupContext): void {
    if (finished || contextCount >= 24) return
    if (
      Object.entries(next).every(([key, value]) => context[key as keyof StartupContext] === value)
    )
      return
    Object.assign(context, next)
    contextCount += 1
    record({ kind: 'context', atMs: elapsed(), context: { ...context } })
  }
  function usable(screen: StartupScreen): void {
    if (finished) return
    usableScreen = screen
    mark(`screen.${screen}.ready`)
  }
  function installWriter(next: (line: string) => void): void {
    write = next
    for (const line of lines) {
      try {
        write(line)
      } catch {}
    }
  }
  function noteWorkReady(ready: boolean): void {
    workReady = ready
    if (!ready && usableScreen === 'work') usableScreen = undefined
    resumeTrace?.workReady(ready)
    if (ready) resumeTrace?.usable('work')
  }
  function resume(afterFrame: (run: () => void) => void): StartupTiming | undefined {
    // A backgrounded boot is still the original boot. Bounded diagnostics for
    // later resumes never restart gates, sync, or the launch overlay.
    if (!finished || resumeCount >= 8) return undefined
    resumeCount += 1
    const trace = createStartupTiming(now, write, 'resume.active')
    resumeTrace = trace
    trace.context({
      ...context,
      cache: context.cache === undefined ? undefined : 'retained',
      runtime: 'warm-resume',
    })
    afterFrame(() => {
      trace.mark('launch.overlay-hidden')
      if (workReady) trace.usable('work')
    })
    return trace
  }
  mark(entry)
  return {
    mark,
    measure,
    context: noteContext,
    usable,
    installWriter,
    workReady: noteWorkReady,
    resume,
    snapshot: () => ({
      runtimeEntryMs: started,
      marks: Object.fromEntries(marks),
      context: { ...context },
      finished,
    }),
  }
}

export const startupTiming = createStartupTiming()
