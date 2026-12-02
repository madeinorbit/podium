import { describe, expect, it } from 'vitest'
import { DesktopAction, DesktopActionResult, DesktopStreamPath } from './desktop'

describe('desktop streaming boundary', () => {
  it('allows finite client assets and probes, never administration or traversal', () => {
    for (const path of [
      '/',
      '/selkies-core.js',
      '/assets/video-worker-A12.js',
      '/codecs/opus.wasm',
      '/api/health',
    ]) {
      expect(DesktopStreamPath.safeParse(path).success, path).toBe(true)
    }
    for (const path of [
      '/api/tokens',
      '/api/files/secrets.json',
      '/api/screenshot',
      '/api/../tokens.js',
      '//evil.test/a.js',
      '/%2e%2e/a.js',
      'http://example.test/a.js',
      '/a.js?token=other',
    ]) {
      expect(DesktopStreamPath.safeParse(path).success, path).toBe(false)
    }
  })
  it('carries only an opaque attachment ticket, with no caller-supplied destination', () => {
    expect(
      DesktopAction.safeParse({ kind: 'stream-connect', ticket: 'x'.repeat(43) }).success,
    ).toBe(true)
    expect(DesktopAction.safeParse({ kind: 'stream-connect', ticket: '../other' }).success).toBe(
      false,
    )
    expect(
      DesktopActionResult.safeParse({ ok: true, desktop: { state: 'live', streaming: 'video' } })
        .success,
    ).toBe(true)
  })
})
