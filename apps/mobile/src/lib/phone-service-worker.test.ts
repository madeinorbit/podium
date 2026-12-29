import { RELOAD_HANDSHAKE_BUDGET_MS } from '@podium/client-core/service-worker'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { freshPhoneBuildUrl, restorePhoneReloadRoute } from './phone-reload-route'
import {
  openMovedNotice,
  PHONE_SERVICE_WORKER_SCOPE,
  PHONE_SERVICE_WORKER_URL,
  type PhoneServiceWorkerEnv,
  refreshPhoneBuild,
  registerPhoneServiceWorker,
  resetPhoneServiceWorkerForTests,
} from './phone-service-worker'

type Listener = () => void

function events() {
  const listeners = new Map<string, Set<Listener>>()
  return {
    addEventListener: vi.fn((type: string, listener: Listener) => {
      const set = listeners.get(type) ?? new Set<Listener>()
      set.add(listener)
      listeners.set(type, set)
    }),
    removeEventListener: vi.fn((type: string, listener: Listener) => {
      listeners.get(type)?.delete(listener)
    }),
    dispatch(type: string) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener()
    },
  }
}

function worker(state: ServiceWorkerState) {
  const target = events()
  const value = {
    ...target,
    state,
    scriptURL: 'https://podium.example/mobile/sw.js',
    postMessage: vi.fn(),
    become(next: ServiceWorkerState) {
      value.state = next
      target.dispatch('statechange')
    },
  }
  return value
}

type FakeWorker = ReturnType<typeof worker>

function registration(slots: { active?: FakeWorker; waiting?: FakeWorker } = {}) {
  const target = events()
  return {
    ...target,
    scope: 'https://podium.example/mobile',
    active: slots.active ?? null,
    waiting: slots.waiting ?? null,
    installing: null as FakeWorker | null,
    update: vi.fn(async () => undefined),
    unregister: vi.fn(async () => true),
  }
}

function container(controller: FakeWorker | null, reg: ReturnType<typeof registration>) {
  const target = events()
  return {
    ...target,
    controller,
    register: vi.fn(async () => reg),
    getRegistration: vi.fn(async () => reg),
  }
}

const MOBILE_URL = 'https://podium.example/mobile/work?view=live#session'
type FakeLocation = PhoneServiceWorkerEnv['location'] & {
  reload: ReturnType<typeof vi.fn>
  replace: ReturnType<typeof vi.fn>
}

function env(
  serviceWorker: ReturnType<typeof container> | undefined,
  overrides: Partial<PhoneServiceWorkerEnv> = {},
): PhoneServiceWorkerEnv & { location: FakeLocation } {
  return {
    container: serviceWorker as unknown as PhoneServiceWorkerEnv['container'],
    location: { href: MOBILE_URL, pathname: '/mobile/work', reload: vi.fn(), replace: vi.fn() },
    dev: false,
    whenLoaded: (run) => run(),
    runsServedBuild: async () => false,
    ...overrides,
  } as PhoneServiceWorkerEnv & { location: FakeLocation }
}

/** The page has asked which build is served, and acted on the answer. */
const settled = () => new Promise((done) => setTimeout(done))

afterEach(() => {
  resetPhoneServiceWorkerForTests()
  vi.useRealTimers()
})

describe('registerPhoneServiceWorker', () => {
  it('keeps a visible page until backgrounding and reloads once after repeated takeovers', async () => {
    const sw = container(worker('activated'), registration())
    const target = events()
    const visibility = { ...target, visibilityState: 'visible' }
    const page = env(sw, { visibility: visibility as unknown as Document })
    await registerPhoneServiceWorker(page)
    sw.dispatch('controllerchange')
    sw.dispatch('controllerchange')
    await settled()
    expect(page.location.reload).not.toHaveBeenCalled()
    visibility.visibilityState = 'hidden'
    target.dispatch('visibilitychange')
    target.dispatch('visibilitychange')
    expect(page.location.reload).toHaveBeenCalledOnce()
  })

  it('lets an explicit refresh proceed while takeover is waiting for background', async () => {
    const waiting = worker('installed')
    const reg = registration({ waiting })
    const sw = container(worker('activated'), reg)
    const target = events()
    const visibility = { ...target, visibilityState: 'visible' }
    const page = env(sw, { visibility: visibility as unknown as Document })
    await registerPhoneServiceWorker(page)
    sw.dispatch('controllerchange')
    await settled()
    const refresh = refreshPhoneBuild(page)
    await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalled())
    waiting.become('activated')
    sw.controller = waiting
    sw.dispatch('controllerchange')
    await refresh
    expect(page.location.reload).toHaveBeenCalledOnce()
    visibility.visibilityState = 'hidden'
    target.dispatch('visibilitychange')
    expect(page.location.reload).toHaveBeenCalledOnce()
  })

  it('a refresh keeps the worker that another tab already brought', async () => {
    const reg = registration({ active: worker('activated') })
    const sw = container(worker('activated'), reg)
    const visibility = { ...events(), visibilityState: 'visible' }
    const page = env(sw, { visibility: visibility as unknown as Document })
    await registerPhoneServiceWorker(page)
    sw.dispatch('controllerchange')
    await settled()
    await refreshPhoneBuild(page)
    expect(page.location.reload).toHaveBeenCalledOnce()
    expect(reg.unregister).not.toHaveBeenCalled()
  })

  it('registers /mobile/sw.js for the /mobile scope, revalidating the script every time', async () => {
    const reg = registration()
    const sw = container(null, reg)
    expect(await registerPhoneServiceWorker(env(sw))).toBe(reg)
    expect(sw.register).toHaveBeenCalledWith(PHONE_SERVICE_WORKER_URL, {
      scope: PHONE_SERVICE_WORKER_SCOPE,
      updateViaCache: 'none',
    })
  })

  it('registers nothing in a development build, off the phone path, or without a container', async () => {
    const sw = container(null, registration())
    expect(await registerPhoneServiceWorker(env(sw, { dev: true }))).toBeUndefined()
    resetPhoneServiceWorkerForTests()
    const elsewhere = env(sw)
    elsewhere.location.pathname = '/harness.html'
    expect(await registerPhoneServiceWorker(elsewhere)).toBeUndefined()
    resetPhoneServiceWorkerForTests()
    expect(await registerPhoneServiceWorker(env(undefined))).toBeUndefined()
    expect(sw.register).not.toHaveBeenCalled()
  })

  it('a failed registration resolves to nothing rather than throwing into the app', async () => {
    const sw = container(null, registration())
    sw.register.mockRejectedValueOnce(new Error('Script load failed'))
    expect(await registerPhoneServiceWorker(env(sw))).toBeUndefined()
  })

  it('reloads once when a new worker takes over a page an older one served', async () => {
    const sw = container(worker('activated'), registration())
    const page = env(sw)
    await registerPhoneServiceWorker(page)
    sw.dispatch('controllerchange')
    sw.dispatch('controllerchange')
    await settled()
    expect(page.location.reload).toHaveBeenCalledTimes(1)
  })

  it('does not reload when the first install claims an uncontrolled page, but at the next', async () => {
    const sw = container(null, registration())
    const page = env(sw)
    await registerPhoneServiceWorker(page)
    sw.dispatch('controllerchange')
    await settled()
    expect(page.location.reload).not.toHaveBeenCalled()
    sw.dispatch('controllerchange')
    await settled()
    expect(page.location.reload).toHaveBeenCalledOnce()
  })
})

describe('openMovedNotice', () => {
  it('leaves the saved copy once for the address itself, and no page of another origin', () => {
    const page = env(undefined)
    expect(openMovedNotice('https://elsewhere.example', page)).toBe(false)
    expect(page.location.replace).not.toHaveBeenCalled()
    expect(openMovedNotice('https://podium.example', page)).toBe(true)
    openMovedNotice('https://podium.example', page)
    expect(page.location.replace).toHaveBeenCalledExactlyOnceWith(freshPhoneBuildUrl(MOBILE_URL))
  })
})

describe('refreshPhoneBuild', () => {
  it('reloads a page no worker can serve', async () => {
    const page = env(undefined)
    await refreshPhoneBuild(page)
    expect(page.location.reload).toHaveBeenCalledTimes(1)
  })

  it('hands over to the waiting build, then reloads once, with the takeover listener too', async () => {
    const active = worker('activated')
    const waiting = worker('installed')
    const reg = registration({ active, waiting })
    const sw = container(active, reg)
    const page = env(sw)
    await registerPhoneServiceWorker(page)
    const result = refreshPhoneBuild(page)
    await vi.waitFor(() =>
      expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }),
    )
    expect(page.location.reload).not.toHaveBeenCalled()
    waiting.become('activated')
    sw.controller = waiting
    sw.dispatch('controllerchange')
    expect((await result)?.outcome).toBe('reloading')
    expect(page.location.reload).toHaveBeenCalledTimes(1)
  })

  // POD-9211: WebKit, in the first tab after one whose registration was refused.
  it('hands over with the registration it was given when the browser finds none', async () => {
    const waiting = worker('installed')
    const reg = registration({ active: worker('activated'), waiting })
    const sw = container(worker('activated'), reg)
    sw.getRegistration.mockResolvedValue(undefined as never)
    const page = env(sw)
    await registerPhoneServiceWorker(page)
    const done = refreshPhoneBuild(page)
    await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledOnce())
    sw.controller = waiting
    sw.dispatch('controllerchange')
    await done
    expect(page.location.reload).toHaveBeenCalledOnce()
    expect(page.location.replace).not.toHaveBeenCalled()
  })

  it('with no replacement, unregisters and navigates to the network entry', async () => {
    const active = worker('activated')
    const reg = registration({ active })
    const sw = container(active, reg)
    const page = env(sw)
    await registerPhoneServiceWorker(page)
    expect((await refreshPhoneBuild(page))?.outcome).toBe('reloading')
    expect(reg.unregister).toHaveBeenCalledTimes(1)
    expect(page.location.replace).toHaveBeenCalledOnce()
    expect(new URL(page.location.replace.mock.calls[0]?.[0]).pathname).toBe('/mobile-reload')
    expect(page.location.reload).not.toHaveBeenCalled()
  })

  it('uses the network entry even while the worker update and unregister are pending', async () => {
    vi.useFakeTimers()
    const active = worker('activated')
    const reg = registration({ active })
    reg.update.mockImplementation(() => new Promise(() => {}))
    reg.unregister.mockImplementation(() => new Promise(() => {}))
    const page = env(container(active, reg))
    await registerPhoneServiceWorker(page)

    const result = refreshPhoneBuild(page)
    await vi.advanceTimersByTimeAsync(RELOAD_HANDSHAKE_BUDGET_MS)
    expect(reg.unregister).toHaveBeenCalledOnce()
    expect(page.location.replace).not.toHaveBeenCalled()
    await vi.runAllTimersAsync()

    expect((await result)?.outcome).toBe('reloading')
    expect(page.location.replace).toHaveBeenCalledWith(freshPhoneBuildUrl(MOBILE_URL))
    expect(page.location.reload).not.toHaveBeenCalled()
  })

  it('starts the handshake even while registration at startup is pending', async () => {
    const active = worker('activated')
    const reg = registration({ active })
    const sw = container(active, reg)
    sw.register.mockImplementation(() => new Promise(() => {}))
    const page = env(sw)
    void registerPhoneServiceWorker(page)

    expect((await refreshPhoneBuild(page))?.outcome).toBe('reloading')
    expect(reg.update).toHaveBeenCalledOnce()
    expect(page.location.replace).toHaveBeenCalledOnce()
  })
})

describe('phone reload route', () => {
  // The page came from the network, by a reload (POD-9395) or by the network entry of a slow
  // Refresh (POD-9211), and its worker is still downloading. Nobody else would ask it to take over.
  it('a page newer than its worker hands over once that is installed, without a reload', async () => {
    const installing = worker('installing')
    const reg = registration({ active: worker('activated') })
    reg.installing = installing
    const sw = container(worker('activated'), reg)
    let newest = true
    const page = env(sw, { runsServedBuild: async () => newest })
    await registerPhoneServiceWorker(page)
    expect(installing.postMessage).not.toHaveBeenCalled()
    installing.become('installed')
    await settled()
    expect(installing.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'SKIP_WAITING' })
    sw.dispatch('controllerchange')
    await settled()
    expect(page.location.reload).not.toHaveBeenCalled()
    // The next release, taken by another tab, is a takeover like any other.
    newest = false
    sw.dispatch('controllerchange')
    await settled()
    expect(page.location.reload).toHaveBeenCalledOnce()
  })

  it('a page of an older build leaves a new worker waiting', async () => {
    const waiting = worker('installed')
    const page = env(container(worker('activated'), registration({ waiting })))
    await registerPhoneServiceWorker(page)
    await settled()
    expect(waiting.postMessage).not.toHaveBeenCalled()
  })

  it('restores the original path, query and fragment from the network-only entry', () => {
    const href = freshPhoneBuildUrl(MOBILE_URL)
    const replaceState = vi.fn()
    restorePhoneReloadRoute({ location: { href }, history: { state: null, replaceState } })
    expect(replaceState).toHaveBeenCalledWith(null, '', '/mobile/work?view=live#session')
  })

  it.each([
    'https://foreign.example/mobile',
    '/settings',
    '%',
  ])('falls back to Mobile Web for %s', (route) => {
    const href = `https://podium.example/mobile-reload#${route}`
    const replaceState = vi.fn()
    restorePhoneReloadRoute({ location: { href }, history: { state: null, replaceState } })
    expect(replaceState).toHaveBeenCalledWith(null, '', '/mobile')
  })
})
