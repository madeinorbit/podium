import { describe, expect, it } from 'vitest'
import { DEFAULT_WORKSPACE_LIMITS, resolveWorkspaceLimits } from './workspace-limits'

describe('resolveWorkspaceLimits (POD-8093)', () => {
  it('defaults: 4 loads at once, 500 live workspaces, 200 client sockets, 100 daemon links', () => {
    expect(resolveWorkspaceLimits({})).toEqual({
      loadConcurrency: 4,
      maxLoaded: 500,
      clientSockets: 200,
      daemonLinks: 100,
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
        },
        { clientSockets: 7 },
      ),
    ).toEqual({ loadConcurrency: 2, maxLoaded: 30, clientSockets: 7, daemonLinks: 100 })
  })

  it('a malformed setting fails, naming it', () => {
    expect(() => resolveWorkspaceLimits({ PODIUM_WORKSPACE_MAX_LOADED: 'lots' })).toThrow(
      /PODIUM_WORKSPACE_MAX_LOADED/,
    )
    expect(() => resolveWorkspaceLimits({ PODIUM_WORKSPACE_LOAD_CONCURRENCY: '0' })).toThrow(
      /PODIUM_WORKSPACE_LOAD_CONCURRENCY/,
    )
    expect(() => resolveWorkspaceLimits({}, { daemonLinks: 1.5 })).toThrow(/daemonLinks/)
  })
})
