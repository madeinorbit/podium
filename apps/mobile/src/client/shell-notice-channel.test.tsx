import { cookieCredentials } from '@podium/client-core/accounts'
import { CLIENT_WIRE_VERSION, wireSchemaDigest } from '@podium/protocol'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { mobileVersionObservers } from './mobile-live-connection'
import { useShellNoticeChannel } from './shell-notice-channel'

afterEach(cleanup)

describe('mobile compatibility and storage notice lifetimes', () => {
  it('clears the visible compatibility report on recovery without relaunching', async () => {
    const { result } = renderHook(useShellNoticeChannel)
    let server = { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: 'different' }
    const observer = mobileVersionObservers({
      credentials: { ...cookieCredentials, delivery: 'native' },
      fetchVersion: async () => server,
      report: result.current.reportVersionNotice,
    })
    const reconnect = async () => {
      await act(async () => {
        observer.onReconnect!()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
    try {
      await reconnect()
      expect(result.current.notice).toMatchObject({
        message: expect.stringContaining('different builds'),
        source: 'compatibility',
      })
      server = { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: wireSchemaDigest() }
      await reconnect()
      expect(result.current.notice).toBeNull()
    } finally {
      act(() => observer.dispose())
    }
  })

  it.each([
    'before',
    'after',
  ] as const)('keeps a storage warning raised %s a version report through compatibility recovery', (order) => {
    const { result } = renderHook(useShellNoticeChannel)
    const storage = () => result.current.reportNotice('Offline changes may not survive a restart.')
    act(() => {
      if (order === 'before') storage()
      result.current.reportVersionNotice('This app and server are running different builds.', 'app')
      if (order === 'after') storage()
    })
    expect(result.current.notice?.message).toContain('Offline changes')
    expect(result.current.notice?.source).toBeUndefined()
    act(() => result.current.reportVersionNotice(null, 'app'))
    expect(result.current.notice?.message).toContain('Offline changes')
    act(() => result.current.notice?.dismiss())
    expect(result.current.notice).toBeNull()
  })

  it('reveals an unresolved compatibility warning after acknowledging storage', () => {
    const { result } = renderHook(useShellNoticeChannel)
    act(() => {
      result.current.reportVersionNotice('This app and server are running different builds.', 'app')
      result.current.reportNotice('Storage could not be opened.')
    })
    act(() => result.current.notice?.dismiss())
    expect(result.current.notice?.source).toBe('compatibility')
    act(() => result.current.notice?.dismiss())
    expect(result.current.notice).toBeNull()
  })

  it('does not let a stale dismiss callback erase a newer notice', () => {
    const { result } = renderHook(useShellNoticeChannel)
    act(() => result.current.reportVersionNotice('Earlier compatibility report.', 'app'))
    const oldVersion = result.current.notice!
    act(() => result.current.reportVersionNotice('New compatibility report.', 'app'))
    act(() => oldVersion.dismiss())
    expect(result.current.notice?.message).toBe('New compatibility report.')

    act(() => result.current.reportNotice('Earlier storage report.', 'info'))
    const oldStorage = result.current.notice!
    act(() => result.current.reportNotice('New storage report.'))
    act(() => oldStorage.dismiss())
    expect(result.current.notice?.message).toBe('New storage report.')
  })
})
