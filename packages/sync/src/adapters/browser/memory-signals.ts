import { IDLE_FALLBACK_MS, type MemorySignals } from '../../replica/memory'

interface VisibilityPage {
  readonly visibilityState?: string
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

/**
 * The browser's signals: `requestIdleCallback` (a timer where the host has
 * none, as Safari), and the page going hidden. A browser has no memory
 * warning. The page is injected as `visibilityDocument` so tests can drive a
 * fake; omitted, the live browser document is used.
 */
export function browserMemorySignals(host?: {
  readonly requestIdleCallback?: (run: () => void, options?: { timeout: number }) => number
  readonly cancelIdleCallback?: (id: number) => void
  readonly visibilityDocument?: VisibilityPage
}): MemorySignals {
  const globals = globalThis as unknown as {
    readonly requestIdleCallback?: (run: () => void, options?: { timeout: number }) => number
    readonly cancelIdleCallback?: (id: number) => void
    readonly document?: VisibilityPage
  }
  const idleHost = host ?? globals
  return {
    requestIdle(run) {
      if (typeof idleHost.requestIdleCallback === 'function') {
        const id = idleHost.requestIdleCallback(run)
        return () => idleHost.cancelIdleCallback?.(id)
      }
      const timer = setTimeout(run, IDLE_FALLBACK_MS)
      ;(timer as { unref?: () => void }).unref?.()
      return () => clearTimeout(timer)
    },
    subscribe(listener) {
      const page = host === undefined ? globals.document : host.visibilityDocument
      if (page === undefined) return () => {}
      const onChange = (): void => {
        if (page.visibilityState === 'hidden') listener('background')
      }
      page.addEventListener('visibilitychange', onChange)
      return () => page.removeEventListener('visibilitychange', onChange)
    },
  }
}
