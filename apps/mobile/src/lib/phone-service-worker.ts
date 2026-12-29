/**
 * THE PHONE WEBSITE'S SERVICE WORKER (POD-7179).
 *
 * Without one, a reload of `/mobile` with no network failed before a line of
 * the app ran, although the device held its data in OPFS. The desktop shell has
 * had a precaching worker for a long time; this is the same worker for the
 * phone's dist, built by `scripts/generate-service-worker.ts` with the desktop
 * build's settings, and it updates through the same handshake.
 *
 * The pieces, all the desktop's:
 *
 *  - REGISTRATION at `/mobile/sw.js` with scope `/mobile`, so the page at
 *    `/mobile` itself is in scope (the server sends `Service-Worker-Allowed`
 *    for it). The desktop worker at `/` never answers `/mobile`
 *    (`NAVIGATION_FALLBACK_DENYLIST`), and the longer scope wins here anyway.
 *  - A NEW BUILD WAITS. The worker never skips waiting on its own, so a running
 *    page keeps the precache its lazy chunks come from. Refresh
 *    ({@link refreshPhoneBuild}) runs the shared reload handshake: revalidate,
 *    tell the waiting worker `SKIP_WAITING`, reload once it controls the page.
 *  - UNLESS THE PAGE IS THAT BUILD ALREADY ({@link takeOverOwnBuild}): the worker
 *    asks the network first for the page (POD-9395), so a plain reload brings it.
 *  - A TAKEOVER WAITS FOR BACKGROUND. Another tab's refresh must not replace a
 *    visible phone page. The shared reload latch still prevents a background
 *    takeover and an explicit refresh from navigating twice.
 *
 * Not in a development build: Metro's dev server serves no `sw.js`, and a
 * precache in front of a bundle being rebuilt is the wrong thing to have.
 */
import {
  type ReloadHandshakeResult,
  serviceWorkerContainer,
  startReloadHandshake,
} from '@podium/client-core/service-worker'
import { createLogger } from '@podium/logger'
import { navigatePhonePage } from './phone-page-lifecycle'
import { freshPhoneBuildUrl } from './phone-reload-route'
import { runsServedBuild } from './served-stamp'

export const PHONE_SERVICE_WORKER_URL = '/mobile/sw.js'
export const PHONE_SERVICE_WORKER_SCOPE = '/mobile'
const WORKER_CLEANUP_BUDGET_MS = 1_000

const swLog = createLogger('mobile:sw')
const reloadLog = createLogger('mobile:reload')

type Container = NonNullable<ReturnType<typeof serviceWorkerContainer>>

export interface PhoneServiceWorkerEnv {
  container: Container | undefined
  location: Pick<Location, 'href' | 'pathname' | 'reload' | 'replace'>
  /** A development build registers nothing. */
  dev: boolean
  /** Register now (the document has loaded) or once it has. */
  whenLoaded: (run: () => void) => void
  /** The page is the build the server serves now. */
  runsServedBuild: () => Promise<boolean>
  visibility?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
}

function browserEnv(): PhoneServiceWorkerEnv | undefined {
  if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
  return {
    container: serviceWorkerContainer(),
    location: window.location,
    visibility: document,
    runsServedBuild,
    dev: typeof __DEV__ !== 'undefined' && __DEV__,
    whenLoaded: (run) => {
      // After `load`, so the worker's precache downloads do not compete with
      // the first paint for the network.
      if (document.readyState === 'complete') run()
      else window.addEventListener('load', run, { once: true })
    },
  }
}

let reloading = false
let registered: Promise<ServiceWorkerRegistration | undefined> | undefined
/** What `register()` answered. WebKit's `getRegistration` can answer nothing on a page this very
 * worker controls: the first tab after one whose registration was refused is closed (POD-9211). */
let held: ServiceWorkerRegistration | undefined
let cancelTakeover: (() => void) | undefined

/** Reload this document, at most once, whoever asks first. */
export function reloadOnce(
  location: Pick<Location, 'reload'> | undefined = browserEnv()?.location,
  reason = 'user-refresh',
) {
  if (location) navigateOnce(() => navigatePhonePage(reason, () => location.reload()))
}

function navigateOnce(navigate: () => void): void {
  if (reloading) return
  reloading = true
  cancelTakeover?.()
  cancelTakeover = undefined
  try {
    navigate()
  } catch (error) {
    reloading = false
    throw error
  }
}

/** Register the phone's worker. Idempotent; resolves undefined when none is registered. */
export function registerPhoneServiceWorker(
  env: PhoneServiceWorkerEnv | undefined = browserEnv(),
): Promise<ServiceWorkerRegistration | undefined> {
  if (registered) return registered
  if (!env || env.dev || !env.container) {
    registered = Promise.resolve(undefined)
    return registered
  }
  const { container, location } = env
  // Only the served phone website: a harness page or a preview on another
  // path has no worker beside it.
  if (!location.pathname.startsWith(PHONE_SERVICE_WORKER_SCOPE)) {
    registered = Promise.resolve(undefined)
    return registered
  }
  let servedByWorker = container.controller !== null
  container.addEventListener('controllerchange', async () => {
    // A first install claims an uncontrolled page: nothing it runs came from an
    // older precache, so there is nothing to reload for. The next one replaces that.
    if (!servedByWorker) {
      servedByWorker = true
      return
    }
    // Its own build's worker taking over replaces nothing this page runs.
    if (await env.runsServedBuild()) return
    if (reloading || cancelTakeover) return
    const visibility = env.visibility
    if (visibility?.visibilityState === 'visible') {
      swLog.info('phone build takeover deferred until page is hidden')
      const onHidden = () => {
        if (visibility.visibilityState === 'hidden') reloadOnce(location, 'service-worker-takeover')
      }
      visibility.addEventListener('visibilitychange', onHidden)
      cancelTakeover = () => visibility.removeEventListener('visibilitychange', onHidden)
    } else reloadOnce(location, 'service-worker-takeover')
  })
  registered = new Promise((resolve) => {
    env.whenLoaded(() => {
      container
        .register(PHONE_SERVICE_WORKER_URL, {
          scope: PHONE_SERVICE_WORKER_SCOPE,
          updateViaCache: 'none',
        })
        .then(
          // A browser with workers switched off by a policy or an extension can
          // answer nothing, although the type says it cannot.
          (registration: ServiceWorkerRegistration | undefined) => {
            if (!registration) {
              swLog.info('service worker not available')
              resolve(undefined)
              return
            }
            swLog.info('service worker registered', {
              scope: registration.scope,
              controlled: container.controller !== null,
              waiting: registration.waiting?.state,
            })
            held = registration
            takeOverOwnBuild(registration, env.runsServedBuild)
            resolve(registration)
          },
          (error: unknown) => {
            swLog.error('service worker registration failed', { err: error })
            resolve(undefined)
          },
        )
    })
  })
  return registered
}

/**
 * A PAGE THAT IS NEWER THAN ITS WORKER. The page came from the network, by a
 * reload (POD-9395) or by a Refresh whose handover ran out of time (POD-9211),
 * and the worker of the same build is still downloading or already waiting. It
 * would wait for good behind the old one, and a start without a network would
 * open the old build again. This page runs the new build already, so its worker
 * takes over as soon as it is installed. For any other page it keeps waiting.
 */
function takeOverOwnBuild(
  registration: ServiceWorkerRegistration,
  runsServedBuild: PhoneServiceWorkerEnv['runsServedBuild'],
): void {
  const takeOver = (worker: ServiceWorker) => {
    const ask = async () => {
      if (worker.state === 'installed' && (await runsServedBuild()))
        worker.postMessage({ type: 'SKIP_WAITING' })
    }
    worker.addEventListener('statechange', ask)
    void ask()
  }
  const next = registration.installing ?? registration.waiting
  if (next) takeOver(next)
  registration.addEventListener('updatefound', () => {
    if (registration.installing) takeOver(registration.installing)
  })
}

/**
 * Take the build the server now serves: the shared handshake swaps the waiting
 * worker in and reloads. A page no worker serves just reloads. If the handoff
 * stalls, use the network entry: the old worker can keep serving stale HTML
 * while its registration is busy, even after the handshake times out.
 */
export async function refreshPhoneBuild(
  env: PhoneServiceWorkerEnv | undefined = browserEnv(),
  reason = 'user-refresh',
): Promise<ReloadHandshakeResult | undefined> {
  if (!env) return undefined
  const { container, location } = env
  // Another tab already brought the new worker, and this page put off its own
  // reload. The handshake would find no replacement and remove that worker.
  const takenOver = cancelTakeover !== undefined && !held?.waiting && !held?.installing
  if (!container || takenOver) {
    reloadOnce(location, reason)
    return undefined
  }
  // The handshake already bounds discovery. Waiting for the startup register()
  // promise first would let a busy browser stall before that timer even starts.
  return await startReloadHandshake({
    log: reloadLog,
    serviceWorker: container,
    trigger: 'panel',
    registration: held ?? null,
    reload: () => reloadOnce(location, reason),
    recover: () => recoverPhoneBuild(container, location, reason),
  })
}

/**
 * The workspace moved to Podium Cloud, and the page that says so is what this address now serves
 * (POD-9208). It is outside the worker's reach, as every network entry is. Answers false on a phone
 * app, and on a page another origin serves.
 */
export function openMovedNotice(
  httpOrigin: string,
  env: PhoneServiceWorkerEnv | undefined = browserEnv(),
): boolean {
  const location = env?.location
  if (!location || new URL(location.href).origin !== httpOrigin) return false
  navigateOnce(() =>
    navigatePhonePage('workspace-moved', () => location.replace(freshPhoneBuildUrl(location.href))),
  )
  return true
}

async function recoverPhoneBuild(
  container: Container,
  location: PhoneServiceWorkerEnv['location'],
  reason: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let expired = false
  const unregister = async () => {
    const current = held ?? (await container.getRegistration(PHONE_SERVICE_WORKER_SCOPE))
    // getRegistration can return the desktop worker if no phone worker exists.
    if (!expired && current && new URL(current.scope).pathname === PHONE_SERVICE_WORKER_SCOPE)
      await current.unregister()
  }
  try {
    await Promise.race([
      unregister(),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          expired = true
          resolve()
        }, WORKER_CLEANUP_BUDGET_MS)
      }),
    ])
  } catch (error) {
    reloadLog.warn('phone worker cleanup failed', { err: error })
  } finally {
    clearTimeout(timer)
  }
  navigateOnce(() =>
    navigatePhonePage(`${reason}:service-worker-recovery`, () =>
      location.replace(freshPhoneBuildUrl(location.href)),
    ),
  )
}

/** Tests only: forget the registration and the reload latch. */
export function resetPhoneServiceWorkerForTests(): void {
  cancelTakeover?.()
  cancelTakeover = undefined
  reloading = false
  registered = undefined
  held = undefined
}
