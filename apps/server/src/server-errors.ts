import { createLogger, useHostedLogging } from '@podium/logger'
import { currentLogContext } from '@podium/logger/node'
import { serverBuildVersion } from './build-version'
import type { PodiumPlugin, ServerErrorReport } from './plugins'
import type { ServerMode } from './server-mode'

const log = createLogger('server:errors')

export type ServerErrorHook = (report: ServerErrorReport) => void
export type ReportServerError = (
  kind: ServerErrorReport['kind'],
  error: unknown,
  details?: Pick<ServerErrorReport, 'route' | 'jobKind'>,
) => void

/** Only declared process roles may become telemetry tags, including during an invalid boot. */
export function serverErrorRole(roles?: readonly string[]): string {
  const names = roles ?? process.env.PODIUM_SERVER_ROLES?.split(',') ?? ['api', 'machine', 'worker']
  const known = names
    .map((name) => name.trim())
    .filter((name) => ['api', 'machine', 'sync', 'worker'].includes(name))
  return [...new Set(known)].sort().join(',') || 'unknown'
}

/** Remove the entire message (including multiline messages) before selecting stack frames. */
function errorFrames(error: unknown): Pick<ServerErrorReport, 'errorClass' | 'stack'> {
  const fallback = { errorClass: 'NonError', stack: '' }
  try {
    if (!(error instanceof Error)) return fallback
    // `name` can be set from user input; the prototype's class is defined by the program.
    const name: unknown = Object.getPrototypeOf(error)?.constructor?.name
    const errorClass =
      typeof name === 'string' && /^[A-Za-z_$][\w$]{0,79}$/.test(name) ? name : 'Error'
    const header = `${error.name}: ${error.message}`
    const stack = error.stack
    if (typeof stack !== 'string' || !stack.startsWith(header)) return { errorClass, stack: '' }
    return {
      errorClass,
      stack: stack
        .slice(header.length)
        .split('\n')
        // Keep source locations only. Drop eval/native frames and anything resembling a URL query.
        .filter((line) => /^\s+at (?!.*(?:eval|[?&#]|data:))[^\r\n]+:\d+:\d+\)?$/.test(line))
        .slice(0, 40)
        .join('\n')
        .slice(0, 16_384),
    }
  } catch {
    return fallback
  }
}

/** A broken or accidentally async observer cannot change the path it observes. */
function safelyNotify(hook: ServerErrorHook, report: ServerErrorReport): void {
  try {
    const returned: unknown = hook(report)
    if (returned && typeof (returned as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(returned).catch(() => undefined)
    }
  } catch {
    // Diagnostics are optional, including when their transport fails.
  }
}

export function pluginServerErrorHook(
  plugins?: readonly PodiumPlugin[],
): ServerErrorHook | undefined {
  const observers = plugins?.filter((plugin) => plugin.onServerError)
  if (!observers?.length) return undefined
  return (report) => {
    for (const plugin of observers) safelyNotify((value) => plugin.onServerError?.(value), report)
  }
}

/** Created before boot; listeners exist only while an opted-in server is starting or running. */
export function serverErrors(
  onServerError: ServerErrorHook | undefined,
  role: string,
  mode?: ServerMode,
) {
  const report: ReportServerError = (kind, error, details = {}) => {
    if (!onServerError) return
    const context = currentLogContext()
    const value: ServerErrorReport = Object.freeze({
      kind,
      ...errorFrames(error),
      ...(typeof context?.workspaceId === 'string' ? { workspaceId: context.workspaceId } : {}),
      ...(typeof context?.requestId === 'string' ? { requestId: context.requestId } : {}),
      ...details,
      role,
      release: serverBuildVersion(),
    })
    safelyNotify(onServerError, value)
  }
  return {
    report,
    installProcessHandlers(
      events: Pick<NodeJS.Process, 'on' | 'off' | 'prependListener' | 'listenerCount'> = process,
    ): () => void {
      // Apply the process log policy from before boot through shutdown, even
      // when the deployment has no error reporting plugin.
      const release = mode === 'hosted' ? useHostedLogging() : () => undefined
      if (!onServerError) return release
      // The monitor observes without changing the existing uncaught-exception policy.
      const uncaught = (error: Error, origin: string) => {
        report(origin === 'unhandledRejection' ? 'unhandled-rejection' : 'uncaught', error)
        log.error('server process exception', { err: error })
      }
      const rejected = (error: unknown) => {
        report('unhandled-rejection', error)
        log.error('server process rejection', { err: error })
      }
      // bootProcess already has a log-and-survive net. Without one, the default rejection
      // policy must remain intact: its fatal exception is observed by the monitor instead.
      const observesRejections = events.listenerCount('unhandledRejection') > 0
      events.on('uncaughtExceptionMonitor', uncaught)
      if (observesRejections) events.prependListener('unhandledRejection', rejected)
      return () => {
        release()
        events.off('uncaughtExceptionMonitor', uncaught)
        events.off('unhandledRejection', rejected)
      }
    },
  }
}
