import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { DesktopWelcome, desktopWelcome } from './DesktopWelcome'

afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/')
  vi.unstubAllGlobals()
})

it.each([
  ['Continue with Podium Cloud', true],
  ['Use my own server', false],
] as const)('sends only the %s choice to the bundled window', async (name, cloud) => {
  const choose = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('__PODIUM_CHOOSE_SERVER__', choose)
  render(<DesktopWelcome {...desktopWelcome()!} />)
  expect(screen.getAllByRole('button')[0]?.textContent).toBe('Use my own server')
  expect(screen.getByText(/already have an account/i)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name }))
  await waitFor(() => expect(choose).toHaveBeenCalledWith(cloud))
})

it('opens one first-run handoff on the build API and app, then consumes the launch fragment', async () => {
  const api = 'https://api.staging.example.test'
  const app = location.origin
  const signIn = `${app}/account/sign-in`
  const challenge = 'c'.repeat(64)
  const beginCloudSignIn = vi.fn().mockResolvedValue(undefined)
  const fetch = vi
    .fn()
    .mockResolvedValue(Response.json({ challenge, signIn: 'https://other.example' }))
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('__PODIUM_DESKTOP__', {
    platform: 'linux',
    hostedOrigins: { api, app, signIn },
    beginCloudSignIn,
  })
  history.replaceState(null, '', '/#podium-cloud-sign-in')
  render(
    <StrictMode>
      <DesktopWelcome {...desktopWelcome()!} />
    </StrictMode>,
  )
  await waitFor(() =>
    expect(beginCloudSignIn).toHaveBeenCalledWith(`${signIn}?handoff=desktop`, challenge),
  )
  expect(fetch).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledWith(
    `${api}/platform/auth/handoff/begin`,
    expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
    }),
  )
  expect(desktopWelcome()).toBeUndefined()
})

it('ignores a Cloud launch fragment outside the signed-in app origin', () => {
  history.replaceState(null, '', '/#podium-cloud-sign-in')
  expect(desktopWelcome()).toBeUndefined()
  vi.stubGlobal('__PODIUM_DESKTOP__', {
    platform: 'linux',
    hostedOrigins: { app: 'https://other.example' },
  })
  expect(desktopWelcome()).toBeUndefined()
})
