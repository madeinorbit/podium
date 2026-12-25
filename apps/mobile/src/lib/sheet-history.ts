import { useEffect, useEffectEvent } from 'react'

/**
 * BROWSER BACK CLOSES THE OPEN SHEET FIRST (POD-9238).
 *
 * A sheet is not a route, so Back (the button, or Safari's edge swipe) used to
 * leave the page under an open menu. Each open sheet now owns one extra history
 * entry, a MARKED copy of the page's own entry: Back pops the mark, and the
 * sheet closes instead of the page. A sheet over a sheet marks a second one, in
 * the tap that opens it: a browser's Back button skips an entry that no tap
 * made, so a mark cannot be added later for the sheet below.
 *
 * The router must never notice the marks. It keeps its own list of entries, so:
 *
 *  - closing a sheet by a tap leaves its mark on top, dead. Popping it there
 *    would race a navigation the pressed row starts in the same moment.
 *  - the next `pushState` replaces the mark on top instead of stacking on it.
 *  - `history.go(-n)` steps over the marks first.
 *  - Back from a dead mark closes the next open sheet, or leaves the page.
 *
 * So one Back is always one visible step.
 */
const MARK = 'podiumSheet'

type Closer = () => void
type SheetWindow = Pick<Window, 'history' | 'location' | 'addEventListener' | 'setTimeout'>

export interface SheetHistory {
  /** Register an open sheet; the answer unregisters it. */
  open(close: Closer): () => void
}

/** How many marks deep an entry is; 0 for a page. */
const markOf = (state: unknown): number => {
  const mark = (state as { [MARK]?: unknown } | null)?.[MARK]
  return typeof mark === 'number' ? mark : 0
}
const idOf = (state: unknown): unknown => (state as { id?: unknown } | null)?.id

export function installSheetHistory(win: SheetWindow): SheetHistory {
  const { history } = win
  const push = history.pushState.bind(history)
  const replace = history.replaceState.bind(history)
  const go = history.go.bind(history)
  /** `closing`: asked to close, still animating away; it takes no second Back. */
  const sheets: { close: Closer; closing: boolean }[] = []
  const open = () => sheets.filter((sheet) => !sheet.closing)
  let depth = markOf(history.state)
  /** The router's id of the entry on top; a mark carries its page's id. */
  let id = idOf(history.state)
  /** The page's address was replaced (a filter in it) while a mark was on top. */
  let replaced: { state: unknown; url: string } | null = null
  /** Our own `go` is under way: its popstate belongs to the router. */
  let travelling = false

  const marked = (state: unknown, mark: number) =>
    mark > 0 ? { ...(state as object | null), [MARK]: mark } : state

  /** One mark for each open sheet that has none; a dead one is used again. */
  const arm = () => {
    const wanted = open().length
    if (depth >= wanted) return
    if (depth === 0) id = idOf(history.state)
    while (depth < wanted) {
      depth += 1
      push(marked(history.state, depth), '', win.location.href)
    }
  }

  history.pushState = (state, title, url) => {
    if (depth === 0) return push(state, title, url)
    depth = 0
    replaced = null
    replace(state, title, url)
  }
  history.replaceState = (state, title, url) => {
    if (depth === 0) return replace(state, title, url)
    id = idOf(state)
    replace(marked(state, depth), title, url)
    replaced = { state, url: win.location.href }
  }
  history.go = (delta = 0) => {
    if (delta !== 0) {
      travelling = true
      win.setTimeout(() => {
        travelling = false
      }, 200)
    }
    go(delta < 0 ? delta - depth : delta)
  }
  history.back = () => history.go(-1)

  win.addEventListener(
    'popstate',
    (event) => {
      const from = { depth, id }
      depth = markOf(event.state)
      id = idOf(event.state)
      const page = replaced
      replaced = null
      if (travelling) {
        travelling = false
        return
      }
      // Only a step down the marks of one page is ours.
      if (from.depth === 0 || depth >= from.depth || from.id !== id) return
      event.stopImmediatePropagation()
      if (page) {
        replace(marked(page.state, depth), '', page.url)
        if (depth > 0) replaced = page
      }
      const sheet = open().at(-1)
      if (!sheet) {
        // Nothing was open: the person meant the page. The router hears that step.
        const rest = depth + 1
        depth = 0
        go(-rest)
        return
      }
      sheet.closing = true
      sheet.close()
      // A sheet that refused to close claims Back again.
      win.setTimeout(() => {
        sheet.closing = false
        arm()
      }, 1500)
    },
    { capture: true },
  )

  return {
    open(close) {
      const sheet = { close, closing: false }
      sheets.push(sheet)
      arm()
      return () => {
        const at = sheets.indexOf(sheet)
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
