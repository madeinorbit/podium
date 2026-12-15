// apps/server/src/raw-file-headers.test.ts
import { describe, expect, it } from 'vitest'
import { downloadName, rawFileHeaders } from './raw-file-headers'

describe('rawFileHeaders', () => {
  it.each([
    'text/html',
    'image/svg+xml',
    'application/xhtml+xml',
    'application/pdf',
    'image/png',
    'audio/mpeg',
    'video/mp4',
    'text/plain',
    'application/octet-stream',
    'text/javascript',
    'image/png, text/html',
  ])('restricts frame ancestors for inline and downloaded %s', (contentType) => {
    for (const download of [undefined, 'file']) {
      const headers = rawFileHeaders({ contentType, cacheControl: 'no-cache', download })
      expect(headers['content-security-policy']?.split('; ')).toContain(
        "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost",
      )
    }
  })

  it.each([
    'text/html; charset=utf-8',
    ' text/html',
    'TEXT/HTML',
    ' Text/Html ; charset=other',
  ])('keeps %s interactive only inside an opaque origin', (contentType) => {
    const h = rawFileHeaders({ contentType, cacheControl: 'no-cache' })
    expect(h['content-type']).toBe('text/html; charset=utf-8')
    expect(h['content-security-policy']).toMatch(/^sandbox allow-scripts/)
    expect(h['content-security-policy']).not.toContain('allow-same-origin')
    expect(h['content-security-policy']).toContain("form-action 'none'")
    expect(h['content-security-policy']).toContain("connect-src 'none'")
    expect(h['content-security-policy']).not.toContain('allow-forms')
    expect(h['content-security-policy']).not.toContain('allow-popups')
    expect(h['x-content-type-options']).toBe('nosniff')
  })

  it.each([
    ['image/svg+xml', 'image/svg+xml'],
    [' IMAGE/SVG+XML ; charset=utf-8', 'image/svg+xml'],
    ['application/xhtml+xml', 'text/plain; charset=utf-8'],
    ['application/xml', 'text/plain; charset=utf-8'],
    ['image/unknown', 'text/plain; charset=utf-8'],
    ['image/png, text/html', 'text/plain; charset=utf-8'],
    ['text/javascript', 'text/javascript; charset=utf-8'],
  ])('blocks scripts for %s without needing fetch metadata', (contentType, expected) => {
    const h = rawFileHeaders({ contentType, cacheControl: 'no-cache' })
    expect(h['content-type']).toBe(expected)
    expect(h['content-security-policy']?.split('; ')).toContain('sandbox')
    expect(h['x-content-type-options']).toBe('nosniff')
  })

  it.each([
    'application/pdf',
    'audio/mpeg',
    'video/mp4',
    'image/png',
  ])('preserves native viewing for %s with only canonical parameters', (type) => {
    const h = rawFileHeaders({
      contentType: ` ${type.toUpperCase()}; extra=bad`,
      cacheControl: 'private',
    })
    expect(h['content-type']).toBe(type)
    expect(h['content-security-policy']).toBe(
      "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost",
    )
    expect(h['x-content-type-options']).toBe('nosniff')
  })

  it('always pins the type and forbids sniffing', () => {
    const h = rawFileHeaders({ contentType: 'image/png', cacheControl: 'immutable' })
    expect(h['content-type']).toBe('image/png')
    expect(h['cache-control']).toBe('immutable')
    expect(h['x-content-type-options']).toBe('nosniff')
  })

  it('marks a download as an attachment named after the file, and keeps a strict sandbox', () => {
    const h = rawFileHeaders({
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'no-cache',
      download: 'mock "v2".html',
    })
    expect(h['content-disposition']).toBe('attachment; filename="mock \\"v2\\".html"')
    expect(h['content-security-policy']?.split('; ')).toContain('sandbox')
    expect(h['content-type']).toBe('text/html; charset=utf-8')
  })

  it('serves inline when no download name is given', () => {
    const h = rawFileHeaders({ contentType: 'image/png', cacheControl: 'no-cache' })
    expect(h['content-disposition']).toBeUndefined()
  })

  it('allows only exact configured app origins in addition to the local UI', () => {
    const h = rawFileHeaders({
      contentType: 'application/pdf',
      cacheControl: 'private',
      allowedOrigins: new Set(['https://app.example.com:8443', 'http://localhost:5173']),
    })
    expect(h['content-security-policy']).toBe(
      "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost https://app.example.com:8443 http://localhost:5173",
    )
  })

  it('cannot inject CSP directives or wildcards through the configured origin list', () => {
    const h = rawFileHeaders({
      contentType: 'application/pdf',
      cacheControl: 'private',
      allowedOrigins: new Set([
        '*',
        'https://*.example.com',
        'https://bad.example; frame-ancestors *',
        'data:text/html;frame-ancestors *',
        'not-an-origin',
      ]),
    })
    expect(h['content-security-policy']).toBe(
      "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost",
    )
  })
})

it.each([
  '/repo/site/index.html',
  String.raw`C:\repo\site\index.html`,
  'C:/repo/site/index.html',
])('machine paths: download uses the file basename for %s', (path) => {
  expect(downloadName('1', path)).toBe('index.html')
  expect(downloadName('false', path)).toBeUndefined()
})
it.each([
  '',
  '/repo/',
  'C:\\repo\\',
])('machine paths: empty download basename falls back for %s', (path) => {
  expect(downloadName('1', path)).toBe('download')
})
