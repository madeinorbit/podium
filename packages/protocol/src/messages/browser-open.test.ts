import { asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { DaemonMessage } from '../daemon'
import {
  MAX_BROWSER_OPEN_REQUEST_ID_LENGTH,
  MAX_BROWSER_OPEN_URL_LENGTH,
  parseBrowserOpenUrl,
  SessionOpenUrlMessage,
} from './browser-open'

const request = {
  type: 'sessionOpenUrl' as const,
  sessionId: asSessionId('s1'),
  requestId: 'open-1',
  url: 'https://auth.example/authorize',
  expiresAt: 1_800_000_000_000,
}

describe('browser-open URL admission', () => {
  it.each([
    'https://auth.example/authorize',
    'http://localhost:1455/callback',
    'HTTPS://auth.example:8443/authorize',
    'http://[::1]:1455/callback',
  ])('accepts a web URL: %s', (url) => {
    expect(SessionOpenUrlMessage.safeParse({ ...request, url }).success).toBe(true)
    expect(DaemonMessage.safeParse({ ...request, url }).success).toBe(true)
    expect(parseBrowserOpenUrl(url)?.protocol).toMatch(/^https?:$/)
  })

  it.each([
    'vscode://extensions/install',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'mailto:person@example.com',
    'tel:+15550000000',
    'file:///tmp/login.html',
    'ftp://auth.example/login',
    '//auth.example/login',
    '/relative/login',
    'not a URL',
    'https://',
  ])('rejects a non-web or invalid URL on the daemon wire: %s', (url) => {
    expect(SessionOpenUrlMessage.safeParse({ ...request, url }).success).toBe(false)
    expect(DaemonMessage.safeParse({ ...request, url }).success).toBe(false)
    expect(parseBrowserOpenUrl(url)).toBeUndefined()
  })

  it('bounds URL length before parsing or navigation', () => {
    const prefix = 'https://auth.example/'
    const url = prefix + 'a'.repeat(MAX_BROWSER_OPEN_URL_LENGTH - prefix.length)
    expect(SessionOpenUrlMessage.safeParse({ ...request, url }).success).toBe(true)
    expect(SessionOpenUrlMessage.safeParse({ ...request, url: `${url}a` }).success).toBe(false)
    expect(parseBrowserOpenUrl(`${url}a`)).toBeUndefined()
  })

  it('bounds the daemon-chosen identifier and callback path', () => {
    const requestId = 'a'.repeat(MAX_BROWSER_OPEN_REQUEST_ID_LENGTH)
    expect(SessionOpenUrlMessage.safeParse({ ...request, requestId }).success).toBe(true)
    for (const invalid of ['', `${requestId}a`]) {
      expect(SessionOpenUrlMessage.safeParse({ ...request, requestId: invalid }).success).toBe(
        false,
      )
    }
    const callbackTarget = {
      host: 'localhost',
      port: 1455,
      path: `/${'a'.repeat(MAX_BROWSER_OPEN_URL_LENGTH - 1)}`,
    }
    expect(SessionOpenUrlMessage.safeParse({ ...request, callbackTarget }).success).toBe(true)
    expect(
      SessionOpenUrlMessage.safeParse({
        ...request,
        callbackTarget: { ...callbackTarget, path: `${callbackTarget.path}a` },
      }).success,
    ).toBe(false)
  })
})
