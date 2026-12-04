import { describe, expect, it } from 'vitest'
import { desktopVideoUrl } from './desktop-video-url'

describe('desktop video addressing', () => {
  it('keeps hosted workspace selection on nested assets and sockets, without an ambient query', () => {
    const root = desktopVideoUrl(
      'wss://podium.test/client?workspace=ws_one&member=person&v=1',
      'session-a',
    )
    expect(root).toBe('https://podium.test/desktop-stream/workspace/ws_one/session/session-a/')
    expect(new URL('assets/decoder.js', root).pathname).toBe(
      '/desktop-stream/workspace/ws_one/session/session-a/assets/decoder.js',
    )
    expect(new URL('api/websockets', root).search).toBe('')
  })
  it('addresses a local machine without turning a path into another session', () => {
    expect(desktopVideoUrl('ws://localhost:18787/client', 'a/b')).toBe(
      'http://localhost:18787/desktop-stream/session/a%2Fb/',
    )
  })
})
