import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerErrorReport } from './plugins'
import { pluginServerErrorHook, serverErrors } from './server-errors'
import { runInWorkspaceLog } from './workspace-log-context'

afterEach(() => vi.unstubAllEnvs())

function fixture() {
  const reports: ServerErrorReport[] = []
  const errors = serverErrors((report) => reports.push(report), 'api')
  const events = Object.assign(new EventEmitter(), { exit: vi.fn() })
  const install = () => errors.installProcessHandlers(events as unknown as NodeJS.Process)
  return { reports, errors, events, install }
}

describe('sanitized server errors', () => {
  it('keeps only frames, removes the entire multiline message, and has no message field', () => {
    vi.stubEnv('PODIUM_APP_VERSION', '1.2.3')
    const { errors, reports } = fixture()
    const secret = 'private user words\n    at forged (/private/user-words.ts:1:2)'
    const error = new TypeError(secret)
    error.name = 'private user name'
    error.stack = `${error.name}: ${secret}\n    at handler (/app/server.ts:20:5)\n    at fetch (https://example.com/?private-user-words:1:2)`
    runInWorkspaceLog(
      'ws_example',
      () => errors.report('http-5xx', error, { route: '/files/:id' }),
      {
        requestId: 'request-example',
      },
    )
    expect(reports).toEqual([
      {
        kind: 'http-5xx',
        errorClass: 'TypeError',
        stack: '    at handler (/app/server.ts:20:5)',
        workspaceId: 'ws_example',
        requestId: 'request-example',
        route: '/files/:id',
        role: 'api',
        release: '1.2.3',
      },
    ])
    const report = reports[0]
    if (!report) throw new Error('missing report')
    // @ts-expect-error Error messages are deliberately absent from the public contract.
    expect(report.message).toBeUndefined()
    expect(JSON.stringify(report)).not.toContain('private user')
    expect(JSON.stringify(report)).not.toContain('forged')
  })

  it('does not serialize non-Error rejection values or hostile error getters', () => {
    const { reports, errors } = fixture()
    errors.report('unhandled-rejection', 'private user text')
    const error = new Error('private user text')
    Object.defineProperty(error, 'stack', {
      get() {
        throw new Error('broken getter')
      },
    })
    errors.report('uncaught', error)
    expect(reports.map(({ errorClass, stack }) => ({ errorClass, stack }))).toEqual([
      { errorClass: 'NonError', stack: '' },
      { errorClass: 'NonError', stack: '' },
    ])
    expect(JSON.stringify(reports)).not.toContain('private user text')
  })

  it('isolates throwing and rejecting hooks and still reports to the next plugin', async () => {
    const reports: ServerErrorReport[] = []
    const hook = pluginServerErrorHook([
      {
        name: 'throws',
        register() {},
        onServerError() {
          throw new Error('observer failed')
        },
      },
      {
        name: 'rejects',
        register() {},
        async onServerError() {
          throw new Error('observer rejected')
        },
      },
      {
        name: 'records',
        register() {},
        onServerError(report) {
          reports.push(report)
        },
      },
    ])
    expect(() =>
      serverErrors(hook, 'worker').report('boot-failed', new Error('secret')),
    ).not.toThrow()
    await Promise.resolve()
    expect(reports).toHaveLength(1)
  })
})

describe('optional process observers', () => {
  it('self-hosted builds without an observing plugin install no process handlers', () => {
    const events = new EventEmitter()
    const hook = pluginServerErrorHook([{ name: 'plain', register() {} }])
    const detach = serverErrors(hook, 'api').installProcessHandlers(events as NodeJS.Process)
    expect(events.eventNames()).toEqual([])
    detach()
  })

  it('reports uncaught and unhandled-rejection kinds without replacing the existing crash policy', () => {
    const { reports, events, install } = fixture()
    const existing = vi.fn()
    events.on('unhandledRejection', existing)
    const detach = install()
    runInWorkspaceLog('ws_process', () => {
      events.emit('uncaughtExceptionMonitor', new Error('secret'), 'uncaughtException')
      events.emit('unhandledRejection', new TypeError('secret'))
    })
    expect(reports.map(({ kind, workspaceId }) => ({ kind, workspaceId }))).toEqual([
      { kind: 'uncaught', workspaceId: 'ws_process' },
      { kind: 'unhandled-rejection', workspaceId: 'ws_process' },
    ])
    expect(events.listenerCount('uncaughtException')).toBe(0)
    expect(existing).toHaveBeenCalledOnce()
    expect(events.exit).not.toHaveBeenCalled()
    detach()
    expect(events.listenerCount('uncaughtExceptionMonitor')).toBe(0)
    expect(events.listeners('unhandledRejection')).toEqual([existing])
  })

  it('leaves the default rejection policy untouched when no safety net is installed', () => {
    const { reports, events, install } = fixture()
    install()
    expect(events.listenerCount('unhandledRejection')).toBe(0)
    events.emit('uncaughtExceptionMonitor', new Error('secret'), 'unhandledRejection')
    expect(reports[0]?.kind).toBe('unhandled-rejection')
    expect(events.exit).not.toHaveBeenCalled()
  })
})
