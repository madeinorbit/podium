/**
 * Where an agent reaches the deployment's own `/mcp` route, in every server process (POD-7901).
 */
import { describe, expect, it } from 'vitest'
import { configuredMcpUrl, MCP_URL_ENV, serverMcpUrl } from './server-mcp-url'

describe('configuredMcpUrl', () => {
  it('reads the deployment setting, or nothing', () => {
    expect(configuredMcpUrl({})).toBeUndefined()
    expect(configuredMcpUrl({ [MCP_URL_ENV]: '  ' })).toBeUndefined()
    expect(configuredMcpUrl({ [MCP_URL_ENV]: ' https://api.example.com/mcp ' })).toBe(
      'https://api.example.com/mcp',
    )
    expect(configuredMcpUrl({ [MCP_URL_ENV]: 'http://api.internal:8080/mcp' })).toBe(
      'http://api.internal:8080/mcp',
    )
  })

  it('fails the boot on a value that is not an http(s) URL without credentials', () => {
    expect(() => configuredMcpUrl({ [MCP_URL_ENV]: 'not a url' })).toThrow(/not a valid URL/)
    expect(() => configuredMcpUrl({ [MCP_URL_ENV]: 'ftp://api.example.com/mcp' })).toThrow(
      /https:\/\/ or http:\/\//,
    )
    expect(() => configuredMcpUrl({ [MCP_URL_ENV]: 'https://u:p@api.example.com/mcp' })).toThrow(
      /no fragment and no credentials/,
    )
  })
})

describe('serverMcpUrl', () => {
  it('takes the deployment setting first, in every process', () => {
    const configured = 'https://api.example.com/mcp'
    for (const apiPort of [undefined, 18787]) {
      expect(serverMcpUrl({ configured, apiPort, publicUrl: 'https://other.example.com' })).toBe(
        configured,
      )
    }
  })

  it('names its own loopback listener in a process that serves the API', () => {
    expect(
      serverMcpUrl({ configured: undefined, apiPort: 18787, publicUrl: 'https://x.example.com' }),
    ).toBe('http://127.0.0.1:18787/mcp')
  })

  it('falls back to the public URL in a process that does not serve the API, else none', () => {
    expect(
      serverMcpUrl({
        configured: undefined,
        apiPort: undefined,
        publicUrl: 'https://x.example.com',
      }),
    ).toBe('https://x.example.com/mcp')
    expect(
      serverMcpUrl({ configured: undefined, apiPort: undefined, publicUrl: undefined }),
    ).toBeUndefined()
  })
})
