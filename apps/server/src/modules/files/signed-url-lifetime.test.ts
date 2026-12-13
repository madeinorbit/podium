import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { assertFileDelayCoversSignedUrls, signedUrlMaxSeconds } from './signed-url-lifetime'

describe('the signed-URL invariant (POD-8495)', () => {
  it('refuses a file delete delay shorter than the longest signed URL lifetime', () => {
    expect(() =>
      assertFileDelayCoversSignedUrls({
        PODIUM_BLOB_DELETE_DELAY_DAYS: '1',
        PODIUM_SIGNED_URL_MAX_SECONDS: String(86_400 + 1),
      }),
    ).toThrow(/shorter than the longest signed URL lifetime/)
    expect(() => assertFileDelayCoversSignedUrls({ PODIUM_SIGNED_URL_MAX_SECONDS: '60' })).toThrow(
      /shorter than the longest signed URL lifetime/,
    )
  })

  it('accepts a delay at least as long, and the defaults', () => {
    assertFileDelayCoversSignedUrls({})
    assertFileDelayCoversSignedUrls({
      PODIUM_BLOB_DELETE_DELAY_DAYS: '1',
      PODIUM_SIGNED_URL_MAX_SECONDS: '86400',
    })
    expect(signedUrlMaxSeconds({})).toBe(0)
    expect(() => signedUrlMaxSeconds({ PODIUM_SIGNED_URL_MAX_SECONDS: '-1' })).toThrow()
  })

  it('both the server and the background worker check it at start', () => {
    for (const file of ['../../server.ts', '../../background-worker.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      expect(source, file).toContain('assertFileDelayCoversSignedUrls(process.env)')
    }
  })
})
