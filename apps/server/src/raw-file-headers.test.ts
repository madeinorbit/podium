// apps/server/src/raw-file-headers.test.ts
import { describe, expect, it } from 'vitest'
import { downloadName, rawFileHeaders } from './raw-file-headers'

describe('rawFileHeaders', () => {
  it('sandboxes HTML into an opaque origin while leaving it scriptable', () => {
    const csp =
      rawFileHeaders({ contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache' })[
        'content-security-policy'
      ] ?? ''
    expect(csp).toContain('sandbox')
    expect(csp).toContain('allow-scripts')
    expect(csp).not.toContain('allow-same-origin')
  })

  it('sandboxes anything the browser loads as a top-level document (SVG)', () => {
    const h = rawFileHeaders({
      contentType: 'image/svg+xml',
      cacheControl: 'no-cache',
      secFetchDest: 'document',
    })
    expect(h['content-security-policy']).toContain('sandbox')
  })

  it('leaves subresource loads alone so the markdown preview still embeds SVG', () => {
    const h = rawFileHeaders({
      contentType: 'image/svg+xml',
      cacheControl: 'no-cache',
      secFetchDest: 'image',
    })
    expect(h['content-security-policy']).toBeUndefined()
  })

  it('always pins the type and forbids sniffing', () => {
    const h = rawFileHeaders({ contentType: 'image/png', cacheControl: 'immutable' })
    expect(h['content-type']).toBe('image/png')
    expect(h['cache-control']).toBe('immutable')
    expect(h['x-content-type-options']).toBe('nosniff')
  })

  it('marks a download as an attachment named after the file, and drops the page sandbox', () => {
    const h = rawFileHeaders({
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'no-cache',
      secFetchDest: 'document',
      download: 'mock "v2".html',
    })
    expect(h['content-disposition']).toBe('attachment; filename="mock \\"v2\\".html"')
    // The desktop app's webview shows a page whatever the disposition says; it saves this type.
    expect(h['content-type']).toBe('application/octet-stream')
    expect(h['content-security-policy']).toBeUndefined()
  })

  it('serves inline when no download name is given', () => {
    const h = rawFileHeaders({ contentType: 'image/png', cacheControl: 'no-cache' })
    expect(h['content-disposition']).toBeUndefined()
  })
})


it.each(['/repo/site/index.html', String.raw`C:\repo\site\index.html`, 'C:/repo/site/index.html'])('machine paths: download uses the file basename for %s', path => {
  expect(downloadName('1', path)).toBe('index.html')
  expect(downloadName('false', path)).toBeUndefined()
})
it.each(['', '/repo/', 'C:\\repo\\'])('machine paths: empty download basename falls back for %s', path => {
  expect(downloadName('1', path)).toBe('download')
})
