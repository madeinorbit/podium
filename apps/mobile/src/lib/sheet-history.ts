import { useEffect, useEffectEvent } from 'react'

/**
 * BROWSER BACK CLOSES THE OPEN SHEET FIRST (POD-9238).
 *
 * A sheet is not a route, so Back (the button, or Safari's edge swipe) used to
 * leave the page under an open menu. An open sheet now owns one extra history
 * entry, a MARKED copy of the page's own entry: Back pops the mark, and the
 * sheet closes instead of the page.
 *
 * The router must never notice the mark. It keeps its own list of entries, so:
 *
 *  - closing a sheet by a tap leaves the mark on top, dead. Popping it there
 *    would race a navigation the pressed row starts in the same moment.
 *  - the next `pushState` replaces a mark instead of stacking on it.
 *  - `history.go(-n)` from a marked entry goes one further.
 *  - Back onto the page from a dead mark continues to the entry before it.
 *
 * So a mark only ever sits on top, and one Back is always one visible step.
 */
const MARK = 'podiumSheet'

type Closer = () => void
type SheetWindow = Pick<Window, 'history' | 'location' | 'addEventListener' | 'setTimeout'>

export interface SheetHistory {
  /** Register an open sheet; the answer unregisters it. */
  open(close: Closer): () => void
}

const isMarked = (state: unknown): boolean =>
  typeof state === 'object' && state !== null && MARK in state
const idOf = (state: unknown): unknown =>
  typeof state === 'object' && state !== null ? (state as { id?: unknown }).id : undefined

export function installSheetHistory(win: SheetWindow): SheetHistory {
  const { history } = win
  const push = history.pushState.bind(history)
  const replace = history.replaceState.bind(history)
  const go = history.go.bind(history)
  const sheets: Closer[] = []
  let marked = isMarked(history.state)
  /** The router's id of the entry on top; a mark carries its page's id. */
  let id = idOf(history.state)
  /** The page was replaced (a filter in its URL) while its mark was on top. */
  let replaced: { state: unknown; url: string } | null = null
  /** Our own `go` is under way: its popstate belongs to the router. */
  let travelling = false

  const arm = () => {
    if (marked) return
    id = idOf(history.state)
    push({ ...(history.state as object | null), [MARK]: true }, '', win.location.href)
    marked = true
  }

  history.pushState = (state, title, url) => {
    if (!marked) return push(state, title, url)
    marked = false
    replaced = null
    replace(state, title, url)
  }
  history.replaceState = (state, title, url) => {
    if (!marked) return replace(state, title, url)
    id = idOf(state)
    replace({ ...(state as object | null), [MARK]: true }, title, url)
    replaced = { state, url: win.location.href }
  }
  history.go = (delta = 0) => {
    if (delta !== 0) {
      travelling = true
      win.setTimeout(() => {
        travelling = false
      }, 200)
    }
    go(marked && delta < 0 ? delta - 1 : delta)
  }
  history.back = () => history.go(-1)

  win.addEventListener(
    'popstate',
    (event) => {
      const from = { marked, id }
      marked = isMarked(event.state)
      id = idOf(event.state)
      const page = replaced
      replaced = null
      if (travelling) {
        travelling = false
        return
      }
      // Only the step from a mark onto its own page is ours.
      if (!from.marked || marked || from.id !== id) return
      event.stopImmediatePropagation()
      if (page) replace(page.state, '', page.url)
      const close = sheets.at(-1)
      if (!close) {
        go(-1)
        return
      }
      close()
      // A sheet below this one, or one that refused to close, owns the next Back.
      win.setTimeout(() => {
        if (sheets.length > 0) arm()
      }, 400)
    },
    { capture: true },
  )

  return {
    open(close) {
      sheets.push(close)
      arm()
      return () => {
        const at = sheets.lastIndexOf(close)
        if (at >= 0) sheets.splice(at, 1)
      }
    },
  }
}

let installed: SheetHistory | undefined

/** Before the router reads its first entry; idempotent. */
export function phoneSheetHistory(): SheetHistory | undefined {
  if (typeof window === 'undefined' || typeof window.history?.pushState !== 'function')
    return undefined
  installed ??= installSheetHistory(window)
  return installed
}

/** While `visible`, Back runs `onClose` instead of leaving the page. */
export function useBackCloses(visible: boolean, onClose: (() => void) | undefined): void {
  const close = useEffectEvent(() => onClose?.())
  const owns = visible && onClose !== undefined
  useEffect(() => {
    if (!owns) return
    return phoneSheetHistory()?.open(() => close())
  }, [owns])
}
