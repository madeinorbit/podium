import { describe, expect, it } from 'vitest'
import { DEFAULT_WORKSPACE_LIMITS, resolveWorkspaceLimits } from './workspace-limits'

describe('resolveWorkspaceLimits (POD-8093)', () => {
  it('defaults: 4 loads, 500 workspaces, 200 client sockets, 100 daemon links, 8 HTTP requests', () => {
    expect(resolveWorkspaceLimits({})).toEqual({
      loadConcurrency: 4,
      maxLoaded: 500,
      clientSockets: 200,
      daemonLinks: 100,
      httpRequests: 8,
    })
    expect(DEFAULT_WORKSPACE_LIMITS.loadConcurrency).toBeLessThan(5)
  })

  it('reads the settings; a start option wins', () => {
    expect(
      resolveWorkspaceLimits(
        {
          PODIUM_WORKSPACE_LOAD_CONCURRENCY: '2',
          PODIUM_WORKSPACE_MAX_LOADED: ' 30 ',
          PODIUM_WORKSPACE_CLIENT_SOCKETS: '5',
          PODIUM_WORKSPACE_DAEMON_LINKS: '',
          PODIUM_WORKSPACE_HTTP_REQUESTS: '3',
        },
        { clientSockets: 7, httpRequests: 2 },
      ),
    ).toEqual({
      loadConcurrency: 2,
      maxLoaded: 30,
      clientSockets: 7,
      daemonLinks: 100,
      httpRequests: 2,
    })
    expect(resolveWorkspaceLimits({ PODIUM_WORKSPACE_HTTP_REQUESTS: '3' }).httpRequests).toBe(3)
  })

  it('a malformed setting fails, naming it', () => {
    expect(() => resolveWorkspaceLimits({ PODIUM_WORKSPACE_MAX_LOADED: 'lots' })).toThrow(
      /PODIUM_WORKSPACE_MAX_LOADED/,
    )
    expect(() => resolveWorkspaceLimits({ PODIUM_WORKSPACE_LOAD_CONCURRENCY: '0' })).toThrow(
      /PODIUM_WORKSPACE_LOAD_CONCURRENCY/,
    )
    expect(() => resolveWorkspaceLimits({}, { daemonLinks: 1.5 })).toThrow(/daemonLinks/)
    expect(() => resolveWorkspaceLimits({ PODIUM_WORKSPACE_HTTP_REQUESTS: '0' })).toThrow(
      /PODIUM_WORKSPACE_HTTP_REQUESTS/,
    )
    expect(() => resolveWorkspaceLimits({}, { httpRequests: 1.5 })).toThrow(/httpRequests/)
  })
})
