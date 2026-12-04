/**
 * The tool mount provider registry (POD-7776, criteria 1 and 3).
 */
import { asSessionId, asUserId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { type SessionToolMountInput, SessionToolMountRegistry } from './tool-mounts'

const INPUT: SessionToolMountInput = {
  sessionId: asSessionId('s1'),
  cwd: '/proj',
  agentKind: 'claude-code',
  ownerUserId: asUserId('mem_alice'),
}

function registry(token = vi.fn(async () => 'tok-s1')) {
  return { token, registry: new SessionToolMountRegistry({ sessionToolToken: token }) }
}

describe('SessionToolMountRegistry', () => {
  it('refuses a duplicate source, a duplicate mount name and a name that is not one', () => {
    const { registry: mounts } = registry()
    mounts.register({ source: 'test:a', mountName: 'tools', mount: async () => null })
    expect(() =>
      mounts.register({ source: 'test:a', mountName: 'other', mount: async () => null }),
    ).toThrow(/duplicate session tool mount provider: test:a/)
    expect(() =>
      mounts.register({ source: 'test:b', mountName: 'tools', mount: async () => null }),
    ).toThrow(/duplicate session tool mount name: tools/)
    expect(() =>
      mounts.register({ source: 'test:c', mountName: 'Not_A Name', mount: async () => null }),
    ).toThrow(/is not a mount name/)
    expect(() => mounts.register({ source: ' ', mountName: 'x', mount: async () => null })).toThrow(
      /needs a source/,
    )
  })

  it('resolves each provider into a mount, with the session token made once', async () => {
    const { registry: mounts, token } = registry()
    mounts.register({
      source: 'test:a',
      mountName: 'tools',
      mount: async (context) => ({
        url: 'http://127.0.0.1:1/mcp',
        headers: { 'x-session': await context.sessionToolToken() },
      }),
    })
    mounts.register({
      source: 'test:b',
      mountName: 'more-tools',
      mount: async (context) => ({
        url: `http://127.0.0.1:2/mcp?owner=${context.ownerUserId}`,
        headers: { 'x-session': await context.sessionToolToken() },
      }),
    })
    mounts.register({ source: 'test:none', mountName: 'nothing', mount: async () => null })
    expect(await mounts.mountsFor(INPUT)).toEqual([
      { name: 'tools', url: 'http://127.0.0.1:1/mcp', headers: { 'x-session': 'tok-s1' } },
      {
        name: 'more-tools',
        url: 'http://127.0.0.1:2/mcp?owner=mem_alice',
        headers: { 'x-session': 'tok-s1' },
      },
    ])
    expect(token).toHaveBeenCalledTimes(1)
    expect(token).toHaveBeenCalledWith(INPUT)
  })

  it('asks no provider and sends nothing for a harness whose manifest takes no MCP servers', async () => {
    const { registry: mounts, token } = registry()
    const mount = vi.fn(async () => ({ url: 'http://127.0.0.1:1/mcp' }))
    mounts.register({ source: 'test:a', mountName: 'tools', mount })
    // grok, cursor, opencode and pi say `mcp: 'none'`; claude-code takes them.
    for (const agentKind of ['grok', 'cursor', 'opencode', 'pi', 'shell'] as const) {
      expect(await mounts.mountsFor({ ...INPUT, agentKind })).toEqual([])
    }
    expect(mount).not.toHaveBeenCalled()
    expect(token).not.toHaveBeenCalled()
    expect(await mounts.mountsFor(INPUT)).toHaveLength(1)
  })

  it("hands every provider the deployment's own /mcp URL, asked at each start (POD-7901)", async () => {
    let url: string | undefined
    const token = vi.fn(async () => 'tok-s1')
    const mounts = new SessionToolMountRegistry({
      sessionToolToken: token,
      serverMcpUrl: () => url,
    })
    // The shape of the server's own `podium` mount: the route's URL with the session's token,
    // nothing when the process knows no URL.
    mounts.register({
      source: 'test:server',
      mountName: 'podium',
      mount: async (context) =>
        context.serverMcpUrl
          ? {
              url: context.serverMcpUrl,
              headers: { authorization: `Bearer ${await context.sessionToolToken()}` },
            }
          : null,
    })
    expect(await mounts.mountsFor(INPUT)).toEqual([])
    expect(token).not.toHaveBeenCalled()
    url = 'https://api.example.com/mcp'
    expect(await mounts.mountsFor(INPUT)).toEqual([
      {
        name: 'podium',
        url: 'https://api.example.com/mcp',
        headers: { authorization: 'Bearer tok-s1' },
      },
    ])
  })

  it('fails the start on a contribution that is not a mount, naming no header value', async () => {
    const { registry: mounts } = registry()
    mounts.register({
      source: 'test:a',
      mountName: 'tools',
      mount: async () => ({ url: 'not a url', headers: { authorization: 'secret-value' } }),
    })
    const error = await mounts.mountsFor(INPUT).catch((e: unknown) => e as Error)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/test:a returned an invalid mount \(url\)/)
    expect((error as Error).message).not.toContain('secret-value')
  })
})
