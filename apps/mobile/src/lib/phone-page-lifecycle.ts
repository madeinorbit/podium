import { flushLogsBeforeUnload } from '@podium/client-core/logging'
import { createLogger } from '@podium/logger'

export const PHONE_PAGE_KEY = 'podium.phone.page.v1'
const log = createLogger('mobile:page')
const reloadLog = createLogger('mobile:reload')

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>
export interface PhonePageState {
  version: string
  bootAt: number
  lastSeenAt: number
  uptimeMs: number
  visibility: string
  pagehide: boolean
  persisted?: boolean
  reloadReason?: string
  memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number }
}

export interface PhonePageEnv {
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>
  document: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> & {
    wasDiscarded?: boolean
  }
  performance: Pick<Performance, 'now' | 'getEntriesByType'> & {
    memory?: PhonePageState['memory']
  }
  sessionStorage?: StorageLike
  localStorage?: StorageLike
  now(): number
}

export function browserPhonePageEnv(): PhonePageEnv | undefined {
  if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
  // Storage getters themselves can throw in private browsing or a denied origin.
  let session: StorageLike | undefined
  let local: StorageLike | undefined
  try {
    session = window.sessionStorage
  } catch {}
  try {
    local = window.localStorage
  } catch {}
  return {
    window,
    document,
    performance,
    sessionStorage: session,
    localStorage: local,
    now: Date.now,
  }
}

function read(storage?: StorageLike): PhonePageState | undefined {
  try {
    const state = JSON.parse(storage?.getItem(PHONE_PAGE_KEY) ?? 'null') as PhonePageState | null
    if (state && typeof state.bootAt === 'number' && typeof state.lastSeenAt === 'number')
      return state
  } catch {}
  return undefined
}

let active: { reload(reason: string): void; snapshot(): PhonePageState } | undefined

/** A missing pagehide is evidence of an unobserved end, not proof of an OOM kill. */
export function installPhonePageLifecycle(version: string, env: PhonePageEnv) {
  const tabPrevious = read(env.sessionStorage)
  const previous = tabPrevious ?? read(env.localStorage)
  const started = env.performance.now()
  const state: PhonePageState = {
    version,
    bootAt: env.now(),
    lastSeenAt: env.now(),
    uptimeMs: 0,
    visibility: env.document.visibilityState,
    pagehide: false,
  }
  function checkpoint() {
    state.lastSeenAt = env.now()
    state.uptimeMs = Math.round(env.performance.now() - started)
    state.visibility = env.document.visibilityState
    const memory = env.performance.memory
    if (memory)
      state.memory = {
        usedJSHeapSize: memory.usedJSHeapSize,
        totalJSHeapSize: memory.totalJSHeapSize,
        jsHeapSizeLimit: memory.jsHeapSizeLimit,
      }
    for (const storage of [env.sessionStorage, env.localStorage]) {
      try {
        storage?.setItem(PHONE_PAGE_KEY, JSON.stringify(state))
      } catch {}
    }
  }
  const owner = {
    reload(reason: string) {
      state.reloadReason = reason
      checkpoint()
    },
    snapshot() {
      checkpoint()
      return { ...state }
    },
  }
  active = owner
  checkpoint()
  const navigation = env.performance.getEntriesByType('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined
  log.info('page boot', {
    ...state,
    navigationType: navigation?.type ?? 'unknown',
    wasDiscarded: env.document.wasDiscarded ?? null,
    previousPage: previous
      ? {
          ...previous,
          endedCleanly: previous.pagehide === true,
          // The origin fallback can describe another tab. Never call that a confirmed kill.
          scope: tabPrevious ? 'tab' : 'origin',
        }
      : null,
  })
  const hidden = () => {
    checkpoint()
    if (env.document.visibilityState !== 'hidden') return
    log.info('page hidden', { ...state })
    flushLogsBeforeUnload()
  }
  const pagehide = (event: PageTransitionEvent) => {
    state.pagehide = true
    state.persisted = event.persisted
    checkpoint()
    log.info('page hide', { ...state })
    flushLogsBeforeUnload()
  }
  const pageshow = (event: PageTransitionEvent) => {
    if (!event.persisted) return
    state.pagehide = false
    state.persisted = false
    checkpoint()
    log.info('page restored from back-forward cache', { ...state })
  }
  env.document.addEventListener('visibilitychange', hidden)
  env.window.addEventListener('pagehide', pagehide)
  env.window.addEventListener('pageshow', pageshow)
  const heartbeat = setInterval(() => {
    if (env.document.visibilityState === 'visible') checkpoint()
  }, 15_000)
  return () => {
    clearInterval(heartbeat)
    env.document.removeEventListener('visibilitychange', hidden)
    env.window.removeEventListener('pagehide', pagehide)
    env.window.removeEventListener('pageshow', pageshow)
    if (active === owner) active = undefined
  }
}

export function phonePageContext(): Record<string, unknown> {
  return active ? { page: active.snapshot() } : {}
}

/** Every app-initiated replacement of the phone document passes this seam. */
export function navigatePhonePage(reason: string, navigate: () => void): void {
  active?.reload(reason)
  reloadLog.info('page reload requested', { reason, ...phonePageContext() })
  flushLogsBeforeUnload()
  navigate()
}
