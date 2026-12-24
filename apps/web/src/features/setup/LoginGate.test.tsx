import { HOSTED_SIGN_IN_KEY } from '@podium/client-core/accounts'
import { preparePrincipalNamespace } from '@podium/client-core/replica'
import { httpsRequiredRefusal } from '@podium/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClientRegistration, clientRegistration } from '@/app/client-registration'
import { serverConfig, type Trpc } from '@/app/trpc'
import { useAccount } from '@/lib/account-context'
import { heldReplicas } from '@/lib/accounts'
import { KERNEL_SIDE_CACHE_PREFIX } from '@/lib/kernelReplica'
import type { NativeClientRegistrationStatus, NativeDesktopBridge } from '@/lib/nativeDesktop'
import {
  accountCapabilities,
  cloudServer,
  passwordCapabilities,
} from '@/test-support/auth-capabilities'
import { LoginGate, LoginView } from './LoginGate'

// The refused account's erase (POD-6293) is observed, not run: jsdom has no
// IndexedDB to erase. Every other account operation is the real one.
const removePrincipal = vi.fn(async (_principal: string) => {})
vi.mock('@/lib/accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/accounts')>()
  return {
    ...actual,
    webAccounts: (origin: string) => ({ ...actual.webAccounts(origin), removePrincipal }),
  }
})

afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/')
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  removePrincipal.mockClear()
})

const child = <div>APP-READY</div>

function statusFetch(body: unknown) {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      capabilities: passwordCapabilities,
      prompt: 'password',
      ...(body as Record<string, unknown>),
    }),
  })
}

describe('LoginGate', () => {
  for (const surface of ['browser', 'desktop']) {
    it.each([
      [403, 'workspace_suspended', 'This workspace is suspended.'],
      [410, 'workspace_deleted', 'This workspace was deleted.'],
    ] as const)(`shows a workspace answer on ${surface} (%s)`, async (status, error, title) => {
      if (surface === 'desktop') vi.stubGlobal('__PODIUM_DESKTOP__', { platform: 'linux' })
      history.replaceState(null, '', '/w/studio')
      const request = vi.fn(async (url: string) => {
        if (url.endsWith('/platform/workspaces'))
          return Response.json([{ slug: 'studio', organizationId: 'org1', role: 'member' }])
        if (url.endsWith('get-active-member-role?organizationId=org1'))
          return Response.json({ role: 'owner' })
        if (url.endsWith('/platform/sign-in-options'))
          return Response.json({ capabilities: accountCapabilities })
        return Response.json(
          { error, reason: 'billing', message: 'Check the invoice.' },
          { status },
        )
      })
      vi.stubGlobal('fetch', request)
      render(<LoginGate>{child}</LoginGate>)
      await screen.findByRole('heading', { name: title })
      expect(screen.queryByText('APP-READY')).toBeNull()
      expect(removePrincipal).not.toHaveBeenCalled()
      if (status === 403) {
        expect(screen.getByText('Payment is overdue.')).toBeTruthy()
        expect(screen.getByText('Check the invoice.')).toBeTruthy()
        expect(
          (await screen.findByRole('link', { name: 'Workspace settings' })).getAttribute('href'),
        ).toBe('https://accounts.example/account/workspaces')
      } else {
        expect(request).toHaveBeenCalledOnce()
        expect(screen.queryByRole('link')).toBeNull()
        expect(screen.queryByText(/minute/)).toBeNull()
      }
    })
  }

  it('uses the server projection before login without advertising host recovery', async () => {
    vi.stubGlobal(
      'fetch',
      statusFetch({
        needsAuth: true,
        authed: false,
        readiness: {
          state: 'ready',
          dataPlane: 'available',
          reason: null,
          server: { capabilities: cloudServer },
        },
      }),
    )
    render(<LoginGate>{child}</LoginGate>)
    expect(await screen.findByText('Sign in to Podium Cloud')).toBeTruthy()
    expect(screen.queryByText(/podium setup/i)).toBeNull()
  })

  it.each([
    'browser',
    'desktop',
  ])('shows dedicated HTTPS guidance for a refused %s connection', async (surface) => {
    const guidance = httpsRequiredRefusal('https://podium.example')
    if (surface === 'desktop') vi.stubGlobal('__PODIUM_DESKTOP__', { platform: 'linux' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(guidance, { status: 400 })),
    )
    render(<LoginGate>{child}</LoginGate>)
    await screen.findByRole('heading', { name: 'Connect with HTTPS' })
    expect(screen.getByText(guidance.message)).toBeTruthy()
    expect(
      screen.getByRole('link', { name: 'Open https://podium.example' }).getAttribute('href'),
    ).toBe('https://podium.example')
    expect(
      screen.getByRole('link', { name: 'HTTPS setup instructions' }).getAttribute('href'),
    ).toBe(guidance.docsUrl)
    expect(screen.queryByLabelText(/password/i)).toBeNull()
    expect(screen.queryByText('APP-READY')).toBeNull()
  })

  it('renders the app when no password is required (open mode)', async () => {
    vi.stubGlobal('fetch', statusFetch({ needsAuth: false, authed: false }))
    render(<LoginGate>{child}</LoginGate>)
    expect(await screen.findByText('APP-READY')).toBeTruthy()
  })

  it('shows the login form when auth is required and not yet authed', async () => {
    vi.stubGlobal('fetch', statusFetch({ needsAuth: true, authed: false }))
    render(<LoginGate>{child}</LoginGate>)
    expect(await screen.findByLabelText(/password/i)).toBeTruthy()
    expect(screen.queryByText('APP-READY')).toBeNull()
  })

  it.each([
    { needsAuth: true },
    { needsAuth: true, authed: false, readiness: { dataPlane: 'blocked' } },
  ])('preserves the existing web login choice for %j', async (body) => {
    vi.stubGlobal('fetch', statusFetch(body))
    render(<LoginGate>{child}</LoginGate>)
    expect(await screen.findByLabelText(/password/i)).toBeTruthy()
    expect(screen.queryByText('APP-READY')).toBeNull()
  })

  it('preserves a minimal server-authored identity envelope on web', async () => {
    vi.stubGlobal('fetch', statusFetch({ memberId: 'alice', syncBoundaryId: 'installation-a' }))
    render(
      <LoginGate>
        {(auth) => <div>{auth.kind === 'principal' ? auth.principal : 'APP-WRONG'}</div>}
      </LoginGate>,
    )
    expect(await screen.findByText('["installation-a","alice"]')).toBeTruthy()
  })

  it('renders the app when already authed', async () => {
    const fetchMock = statusFetch({
      needsAuth: true,
      authed: true,
      userId: 'alice',
      memberId: 'alice',
      syncBoundaryId: 'installation-a',
    })
    vi.stubGlobal('fetch', fetchMock)
    render(
      <LoginGate>
        {(auth) => <div>{auth.kind === 'principal' ? `APP-${auth.principal}` : 'APP-FAILED'}</div>}
      </LoginGate>,
    )
    expect(await screen.findByText('APP-["installation-a","alice"]')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      expect.stringMatching(/\/auth\/status$/),
    ])
  })

  it('keeps an authoritative authentication refusal fail-closed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) }),
    )
    render(
      <LoginGate>
        {(auth) => (
          <div>
            {auth.kind === 'failure' &&
            auth.failure.kind === 'auth-refused' &&
            auth.failure.status === 401
              ? 'APP-REFUSED'
              : 'APP-WRONG'}
          </div>
        )}
      </LoginGate>,
    )
    expect(await screen.findByText('APP-REFUSED')).toBeTruthy()
  })

  it('hands a rejected status probe to the recovery path', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')))
    render(
      <LoginGate>
        {(auth) => <div>{auth.kind === 'provisional-failure' ? 'APP-RETRYING' : 'APP-WRONG'}</div>}
      </LoginGate>,
    )
    expect(await screen.findByText('APP-RETRYING')).toBeTruthy()
  })

  it.each([
    ['a server error', { ok: false, status: 502, json: async () => ({}) }],
    [
      'a non-JSON success response',
      {
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('unexpected token')
        },
      },
    ],
  ])('hands %s to the recovery path', async (_case, response) => {
    const fetchMock = vi.fn().mockResolvedValue(response)
    vi.stubGlobal('fetch', fetchMock)
    render(
      <LoginGate>
        {(auth) => <div>{auth.kind === 'provisional-failure' ? 'APP-RETRYING' : 'APP-WRONG'}</div>}
      </LoginGate>,
    )
    expect(await screen.findByText('APP-RETRYING')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('sends credentials on the status probe so the session cookie rides', async () => {
    const f = statusFetch({ needsAuth: false, authed: false })
    vi.stubGlobal('fetch', f)
    render(<LoginGate>{child}</LoginGate>)
    await screen.findByText('APP-READY')
    expect(f).toHaveBeenCalledWith(
      expect.stringContaining('/auth/status'),
      expect.objectContaining({ credentials: 'include' }),
    )
    expect((f.mock.calls[0]![1] as RequestInit).signal).toBeUndefined()
  })
})

describe('LoginView', () => {
  function typePasswordAndSubmit(value: string) {
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value } })
    fireEvent.click(screen.getByRole('button', { name: /log in/i }))
  }

  const signedIn = {
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      userId: 'alice',
      memberId: 'alice',
      syncBoundaryId: 'installation-a',
    }),
  }

  it('hides the email field and signs in the first admin with only a password', async () => {
    const login = vi.fn().mockResolvedValue(signedIn)
    vi.stubGlobal('fetch', login)
    const onLoggedIn = vi.fn()
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="password"
        httpOrigin="http://x"
        onLoggedIn={onLoggedIn}
      />,
    )
    expect(screen.queryByLabelText(/^email$/i)).toBeNull()
    expect(document.activeElement).toBe(screen.getByLabelText(/password/i))
    typePasswordAndSubmit('hunter2')
    await waitFor(() => expect(onLoggedIn).toHaveBeenCalled())
    const body = JSON.parse((login.mock.calls[0]?.[1] as { body: string }).body)
    expect(body).toEqual({ password: 'hunter2' })
  })

  it('uses the email form selected by the server without storing a form override', async () => {
    const login = vi.fn().mockResolvedValue(signedIn)
    vi.stubGlobal('fetch', login)
    const onLoggedIn = vi.fn()
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="email-password"
        httpOrigin="http://x"
        onLoggedIn={onLoggedIn}
      />,
    )
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'alice@example.com' } })
    typePasswordAndSubmit('hunter2')
    await waitFor(() => expect(onLoggedIn).toHaveBeenCalled())
    expect(JSON.parse(login.mock.calls[0]![1].body)).toEqual({
      email: 'alice@example.com',
      password: 'hunter2',
    })
    expect(localStorage.getItem('podium.login.withEmail')).toBeNull()
  })

  it('still hands off the verified principal when browser metadata is unavailable', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('storage unavailable')
      },
      setItem: () => {
        throw new Error('storage unavailable')
      },
      clear: () => {},
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(signedIn))
    const onLoggedIn = vi.fn()
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="password"
        httpOrigin="http://x"
        onLoggedIn={onLoggedIn}
      />,
    )
    expect(screen.queryByLabelText(/^email$/i)).toBeNull()
    typePasswordAndSubmit('hunter2')
    await waitFor(() =>
      expect(onLoggedIn).toHaveBeenCalledWith(JSON.stringify(['installation-a', 'alice'])),
    )
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('logs in with the entered password (credentials included) and calls onLoggedIn', async () => {
    const login = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        userId: 'alice',
        memberId: 'alice',
        syncBoundaryId: 'installation-a',
      }),
    })
    vi.stubGlobal('fetch', login)
    const onLoggedIn = vi.fn()
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="password"
        httpOrigin="http://x"
        onLoggedIn={onLoggedIn}
      />,
    )
    typePasswordAndSubmit('hunter2')
    await waitFor(() =>
      expect(onLoggedIn).toHaveBeenCalledWith(JSON.stringify(['installation-a', 'alice'])),
    )
    expect(login).toHaveBeenCalledWith(
      'http://x/auth/login',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    )
    const body = JSON.parse((login.mock.calls[0]?.[1] as { body: string }).body)
    expect(body).toEqual({ password: 'hunter2' })
  })

  it('shows an error and does not proceed on a wrong password (401)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) }),
    )
    const onLoggedIn = vi.fn()
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="password"
        httpOrigin="http://x"
        onLoggedIn={onLoggedIn}
      />,
    )
    typePasswordAndSubmit('wrong')
    expect((await screen.findByRole('alert')).textContent).toBe(
      '✗ incorrect email or password — try again',
    )
    expect(onLoggedIn).not.toHaveBeenCalled()
  })

  it('surfaces a throttle (429) distinctly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) }),
    )
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="password"
        httpOrigin="http://x"
        onLoggedIn={vi.fn()}
      />,
    )
    typePasswordAndSubmit('x')
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('✗ too many attempts — wait a moment, then try again')
  })

  it('clears the error on the next keystroke', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) }),
    )
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="password"
        httpOrigin="http://x"
        onLoggedIn={vi.fn()}
      />,
    )
    typePasswordAndSubmit('wrong')
    await screen.findByRole('alert')
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'wrong2' } })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('walks the status line: waiting → press ⏎ → verifying → signed in', async () => {
    let release: (v: { ok: boolean; status: number; json: () => Promise<unknown> }) => void =
      () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(
        new Promise((resolve) => {
          release = resolve
        }),
      ),
    )
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="password"
        httpOrigin="http://x"
        onLoggedIn={vi.fn()}
      />,
    )
    const status = screen.getByRole('status')
    expect(status.textContent).toContain('waiting on you')
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'pw' } })
    expect(status.textContent).toContain('press ⏎ to sign in')
    fireEvent.click(screen.getByRole('button', { name: /log in/i }))
    expect(status.textContent).toContain('verifying')
    release({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        userId: 'alice',
        memberId: 'alice',
        syncBoundaryId: 'installation-a',
      }),
    })
    await waitFor(() => expect(status.textContent).toContain('signed in'))
  })

  it('shows the caps-lock pill while CapsLock is on', () => {
    vi.stubGlobal('fetch', vi.fn())
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="password"
        httpOrigin="http://x"
        onLoggedIn={vi.fn()}
      />,
    )
    const input = screen.getByLabelText(/password/i)
    // happy-dom ignores the modifierCapsLock init flag, so stub getModifierState directly.
    const capsEvent = (type: string, on: boolean) => {
      const e = new KeyboardEvent(type, { key: 'a', bubbles: true })
      Object.defineProperty(e, 'getModifierState', { value: () => on })
      return e
    }
    fireEvent(input, capsEvent('keydown', true))
    expect(screen.getByText(/caps lock on/i)).toBeTruthy()
    fireEvent(input, capsEvent('keyup', false))
    expect(screen.queryByText(/caps lock on/i)).toBeNull()
  })

  it('renders the ASCII wordmark', () => {
    vi.stubGlobal('fetch', vi.fn())
    render(
      <LoginView
        capabilities={passwordCapabilities}
        prompt="password"
        httpOrigin="http://x"
        onLoggedIn={vi.fn()}
      />,
    )
    expect(screen.getByLabelText('Podium')).toBeTruthy()
  })
})

describe('LoginGate success reveal', () => {
  it('mounts the app behind the login layer on success, then removes the layer', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi
        .fn()
        // auth/status probe → login required
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            needsAuth: true,
            authed: false,
            capabilities: passwordCapabilities,
            prompt: 'password',
          }),
        })
        // auth/login → success
        .mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            userId: 'alice',
            memberId: 'alice',
            syncBoundaryId: 'installation-a',
          }),
        })
      vi.stubGlobal('fetch', fetchMock)
      render(<LoginGate>{child}</LoginGate>)
      const input = await vi.waitFor(() => {
        const el = screen.queryByLabelText(/password/i)
        if (!el) throw new Error('no input yet')
        return el
      })
      expect(screen.queryByText('APP-READY')).toBeNull()

      fireEvent.change(input, { target: { value: 'pw' } })
      fireEvent.click(screen.getByRole('button', { name: /log in/i }))
      // App mounts behind the still-visible login layer at t=0…
      await vi.waitFor(() => {
        if (!screen.queryByText('APP-READY')) throw new Error('app not mounted')
      })
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        expect.stringMatching(/\/auth\/status$/),
        expect.stringMatching(/\/auth\/login$/),
      ])
      expect(screen.getByLabelText(/password/i)).toBeTruthy()
      // …and the layer unmounts after the reveal completes.
      await vi.advanceTimersByTimeAsync(2000)
      expect(screen.queryByLabelText(/password/i)).toBeNull()
      expect(screen.getByText('APP-READY')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('account capability sign-in', () => {
  it.each([
    '/w/studio/workspace',
    '/w/studio/issues/iss_private',
  ])('shows membership denial and a way out while sign-in options are pending at %s', async (path) => {
    history.replaceState(null, '', path)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/platform/sign-in-options')
          ? new Promise<Response>(() => {})
          : Response.json({ error: 'workspace_not_found' }, { status: 404 }),
      ),
    )
    render(<LoginGate>{child}</LoginGate>)
    expect((await screen.findByRole('alert')).textContent).toBe(
      'This account is not a member of this workspace.',
    )
    expect(screen.getByRole('link', { name: 'Your workspaces' }).getAttribute('href')).toBe(
      '/account/workspaces',
    )
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(screen.queryByText('APP-READY')).toBeNull()
  })
  it('shows membership denial on workspace_not_found and keeps account switching available', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/platform/sign-in-options')
          ? Response.json({ capabilities: accountCapabilities, prompt: 'email-password' })
          : Response.json({ error: 'workspace_not_found' }, { status: 404 }),
      ),
    )
    render(<LoginGate>{child}</LoginGate>)
    expect((await screen.findByRole('alert')).textContent).toBe(
      'This account is not a member of this workspace.',
    )
    expect(await screen.findByRole('button', { name: 'Use another account' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Your workspaces' }).getAttribute('href')).toBe(
      'https://accounts.example/account/workspaces',
    )
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(screen.queryByText('APP-READY')).toBeNull()
  })
  // POD-9215. Offline nobody can be asked, so each answer online settles what may open later.
  it.each([
    ['nobody is signed in', { needsAuth: true, authed: false }, 200],
    ['the person signed in is not a member', { error: 'workspace_not_found' }, 404],
  ])('when %s, no workspace opens offline any more', async (_case, answer, status) => {
    const principal = JSON.stringify(['ws_studio', 'alice'])
    history.replaceState(null, '', '/w/studio')
    vi.stubGlobal(
      'fetch',
      statusFetch({
        needsAuth: true,
        authed: true,
        userId: 'alice',
        memberId: 'alice',
        syncBoundaryId: 'ws_studio',
      }),
    )
    const first = render(<LoginGate>{child}</LoginGate>)
    await screen.findByText('APP-READY')
    first.unmount()
    preparePrincipalNamespace({
      storage: localStorage,
      enumerateKeys: () => Object.keys(localStorage),
      basePrefix: KERNEL_SIDE_CACHE_PREFIX,
      principal,
    })
    const { httpOrigin } = serverConfig(window.location)
    expect(heldReplicas(httpOrigin)).toEqual([principal])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { capabilities: accountCapabilities, prompt: 'email-password', ...answer },
          { status },
        ),
      ),
    )
    render(<LoginGate>{child}</LoginGate>)
    await waitFor(() => expect(heldReplicas(httpOrigin)).toEqual([]))
    expect(localStorage.getItem(HOSTED_SIGN_IN_KEY)).toBeNull()
  })
  it('keeps the other workspaces when an address was never opened here', async () => {
    localStorage.setItem(HOSTED_SIGN_IN_KEY, '["[\\"ws_home\\",\\"alice\\"]"]')
    history.replaceState(null, '', '/w/mistyped')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'workspace_not_found' }, { status: 404 })),
    )
    render(<LoginGate>{child}</LoginGate>)
    await screen.findByRole('alert')
    expect(localStorage.getItem(HOSTED_SIGN_IN_KEY)).not.toBeNull()
  })
  it('admits an authenticated member even if denial reporting remains', async () => {
    vi.stubGlobal(
      'fetch',
      statusFetch({
        needsAuth: true,
        authed: true,
        capabilities: accountCapabilities,
        userId: 'alice',
        memberId: 'alice',
        syncBoundaryId: 'installation-a',
        denied: 'not_workspace_member',
      }),
    )
    render(<LoginGate>{child}</LoginGate>)
    expect(await screen.findByText('APP-READY')).toBeTruthy()
  })
})

it('opens the reported account page in the desktop system browser with the workspace return path', async () => {
  window.history.replaceState(null, '', '/w/alice/issues/one?view=full#comment')
  const beginCloudSignIn = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('__PODIUM_DESKTOP__', { platform: 'linux', beginCloudSignIn })
  vi.stubGlobal(
    'fetch',
    handoffFetch({
      needsAuth: true,
      authed: false,
      capabilities: accountCapabilities,
      prompt: 'email-password',
    }),
  )
  render(<LoginGate>{child}</LoginGate>)
  fireEvent.click(await screen.findByRole('button', { name: 'Continue with Google' }))
  await waitFor(() => expect(beginCloudSignIn).toHaveBeenCalledOnce())
  expect(beginCloudSignIn.mock.calls[0]![1]).toBe('a'.repeat(64))
  const url = new URL(beginCloudSignIn.mock.calls[0]![0])
  expect(url.origin + url.pathname).toBe('https://accounts.example/account/sign-in')
  expect(url.searchParams.get('handoff')).toBe('desktop')
  expect(url.searchParams.get('returnTo')).toBe('/w/alice/issues/one?view=full#comment')
  window.history.replaceState(null, '', '/')
})
it('keeps sign-in out of the webview when the browser opener fails', async () => {
  vi.stubGlobal('__PODIUM_DESKTOP__', {
    platform: 'linux',
    beginCloudSignIn: vi.fn().mockRejectedValue(new Error('Browser unavailable')),
  })
  vi.stubGlobal(
    'fetch',
    handoffFetch({
      needsAuth: true,
      authed: false,
      capabilities: accountCapabilities,
      prompt: 'email-password',
    }),
  )
  render(<LoginGate>{child}</LoginGate>)
  fireEvent.click(await screen.findByRole('button', { name: 'Continue with Google' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Browser unavailable')
})
it('asks an older desktop to update before starting an account handover', async () => {
  vi.stubGlobal('__PODIUM_DESKTOP__', { platform: 'linux' })
  vi.stubGlobal(
    'fetch',
    statusFetch({
      needsAuth: true,
      authed: false,
      capabilities: accountCapabilities,
      prompt: 'email-password',
    }),
  )
  render(<LoginGate>{child}</LoginGate>)
  fireEvent.click(await screen.findByRole('button', { name: 'Continue with GitHub' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Update Podium Desktop')
})

function handoffFetch(status: Parameters<typeof statusFetch>[0]) {
  const fallback = statusFetch(status)
  return vi.fn((url: RequestInfo | URL, options?: RequestInit) => {
    if (String(url).endsWith('/platform/auth/handoff/begin')) {
      expect(options).toMatchObject({ method: 'POST', credentials: 'include' })
      return Promise.resolve(
        new Response(JSON.stringify({ challenge: 'a'.repeat(64) }), { status: 200 }),
      )
    }
    return fallback(url, options)
  })
}

it('returns to the existing sign-in flow when HTTP sync reports expired auth', async () => {
  const fetchMock = statusFetch({
    needsAuth: true,
    authed: true,
    userId: 'alice',
    memberId: 'alice',
    syncBoundaryId: 'installation-a',
  })
  vi.stubGlobal('fetch', fetchMock)
  render(<LoginGate>{child}</LoginGate>)
  expect(await screen.findByText('APP-READY')).toBeTruthy()
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      needsAuth: true,
      authed: false,
      capabilities: passwordCapabilities,
      prompt: 'password',
    }),
  })
  fireEvent(window, new Event('podium:sync-auth-expired'))
  expect(await screen.findByLabelText(/password/i)).toBeTruthy()
  expect(screen.queryByText('APP-READY')).toBeNull()
})

it('ignores a late expiry from an account that is no longer mounted (POD-6292)', async () => {
  const fetchMock = statusFetch({
    needsAuth: true,
    authed: true,
    userId: 'bob',
    memberId: 'bob',
    syncBoundaryId: 'installation-a',
  })
  vi.stubGlobal('fetch', fetchMock)
  render(<LoginGate>{child}</LoginGate>)
  expect(await screen.findByText('APP-READY')).toBeTruthy()
  const probes = fetchMock.mock.calls.length
  // A request Alice's runtime sent before the switch is refused after it.
  fireEvent(
    window,
    new CustomEvent('podium:sync-auth-expired', {
      detail: { principal: JSON.stringify(['installation-a', 'alice']) },
    }),
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(screen.getByText('APP-READY')).toBeTruthy()
  expect(fetchMock.mock.calls.length).toBe(probes)
  expect(removePrincipal).not.toHaveBeenCalled()
  // Bob's own expiry still ends Bob's session.
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      needsAuth: true,
      authed: false,
      capabilities: passwordCapabilities,
      prompt: 'password',
    }),
  })
  fireEvent(
    window,
    new CustomEvent('podium:sync-auth-expired', {
      detail: { principal: JSON.stringify(['installation-a', 'bob']) },
    }),
  )
  expect(await screen.findByLabelText(/password/i)).toBeTruthy()
})

it('keeps current native registration live on foreign expiry and cancels it on own expiry', async () => {
  const principal = JSON.stringify(['installation-a', 'bob'])
  const fetchMock = statusFetch({
    needsAuth: true,
    authed: true,
    memberId: 'bob',
    syncBoundaryId: 'installation-a',
  })
  vi.stubGlobal('fetch', fetchMock)
  const registration = new ClientRegistration()
  vi.spyOn(clientRegistration, 'invalidateLogin').mockImplementation(() =>
    registration.invalidateLogin(),
  )
  function pendingRead() {
    let resolve!: (value: NativeClientRegistrationStatus) => void
    const promise = new Promise<NativeClientRegistrationStatus>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }
  const firstRead = pendingRead()
  const secondRead = pendingRead()
  const read = vi
    .fn()
    .mockReturnValueOnce(firstRead.promise)
    .mockReturnValueOnce(secondRead.promise)
  const save = vi.fn(async () => {})
  const mint = vi.fn().mockResolvedValue({ code: 'OWNER-CODE' })
  const bridge: NativeDesktopBridge = {
    platform: 'linux',
    launchMode: 'client',
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    close: vi.fn(),
    clientRegistrationStatus: read,
    registerClient: save,
  }
  const trpc = { machines: { pairingCode: { mutate: mint } } } as unknown as Trpc
  const needed = { state: 'needed', target: 'same-client', machineId: 'retained-client' } as const
  render(<LoginGate>{child}</LoginGate>)
  await screen.findByText('APP-READY')
  const first = registration.start(bridge, trpc, principal)
  fireEvent(
    window,
    new CustomEvent('podium:sync-auth-expired', {
      detail: { principal: JSON.stringify(['installation-a', 'alice']) },
    }),
  )
  firstRead.resolve(needed)
  await first
  expect(save).toHaveBeenCalledExactlyOnceWith('OWNER-CODE', 'same-client')
  expect(screen.getByText('APP-READY')).toBeTruthy()

  registration.retryAfterSignIn()
  const second = registration.start(bridge, trpc, principal)
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      needsAuth: true,
      authed: false,
      capabilities: passwordCapabilities,
      prompt: 'password',
    }),
  })
  fireEvent(window, new CustomEvent('podium:sync-auth-expired', { detail: { principal } }))
  secondRead.resolve(needed)
  await second
  expect(await screen.findByLabelText(/password/i)).toBeTruthy()
  expect(mint).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledTimes(1)
})

it("a refused account's stored data is erased before the sign-in shows again (POD-6293)", async () => {
  // Bob was disabled or signed out elsewhere while this device was offline.
  const BOB = JSON.stringify(['installation-a', 'bob'])
  const fetchMock = statusFetch({
    needsAuth: true,
    authed: true,
    userId: 'bob',
    memberId: 'bob',
    syncBoundaryId: 'installation-a',
  })
  vi.stubGlobal('fetch', fetchMock)
  render(<LoginGate>{child}</LoginGate>)
  expect(await screen.findByText('APP-READY')).toBeTruthy()
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      needsAuth: true,
      authed: false,
      capabilities: passwordCapabilities,
      prompt: 'password',
    }),
  })
  fireEvent(window, new CustomEvent('podium:sync-auth-expired', { detail: { principal: BOB } }))
  expect(await screen.findByLabelText(/password/i)).toBeTruthy()
  expect(screen.queryByText('APP-READY')).toBeNull()
  expect(removePrincipal).toHaveBeenCalledExactlyOnceWith(BOB)
})

describe('the sign-out control is offered only where a login is required (POD-6292)', () => {
  function SignOutProbe() {
    return <div>{useAccount() ? 'SIGN-OUT-OFFERED' : 'NO-SIGN-OUT'}</div>
  }
  const member = { memberId: 'alice', userId: 'alice', syncBoundaryId: 'installation-a' }

  it('offers none in open mode, which would sign straight back in', async () => {
    vi.stubGlobal('fetch', statusFetch({ needsAuth: false, authed: true, ...member }))
    render(
      <LoginGate>
        <SignOutProbe />
      </LoginGate>,
    )
    expect(await screen.findByText('NO-SIGN-OUT')).toBeTruthy()
  })

  it('offers it to a member signed in with a credential', async () => {
    vi.stubGlobal('fetch', statusFetch({ needsAuth: true, authed: true, ...member }))
    render(
      <LoginGate>
        <SignOutProbe />
      </LoginGate>,
    )
    expect(await screen.findByText('SIGN-OUT-OFFERED')).toBeTruthy()
  })
})
