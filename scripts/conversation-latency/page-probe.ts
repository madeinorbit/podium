/**
 * THE CLOCK POINTS IN THE PAGE (POD-9062), installed by the check before any app code runs
 * (`page.addInitScript(installLatencyProbe)`), never by the app itself.
 *
 * Marks (`performance.mark`, read back with `__lb.marks()`):
 *   `lb:tap`            a pointer goes down anywhere (capture phase), at the event's own time;
 *   `lb:socket-open`    a WebSocket of the page opens;
 *   `lb:following`      a frame carrying `transcriptFollowing` arrives on a page socket.
 *
 * THE READABLE FRAME. `__lb.watch(spec)` looks at every frame, after it is painted (a message
 * posted from the frame's animation callback runs once the frame's rendering is done, when
 * layout is clean and reads are cheap), and settles on the FIRST frame where:
 *   - the element holding `spec.marker`'s text is on screen, inside its scrolling container;
 *   - no placeholder (`spec.placeholders`) is on screen inside that container;
 *   - for `pageUp`, the row that was at the top before the gesture has moved down by most of a
 *     page (the page above it is what is shown);
 *   - and the two frames after it show the same thing (same scroll position, content height
 *     and marker position): the content stays put.
 * It answers that frame's time (when the check ran, right after its paint), as epoch ms too.
 *
 * COST. Every check times itself; `__lb.costs()` answers them, so the report can say what the
 * measuring adds to a frame.
 */
export interface WatchSpec {
  /** Text that is on screen once the wanted content is. */
  readonly marker: string
  /** Selectors of placeholder content: shapes standing in for rows not drawn yet. */
  readonly placeholders: string
  /** Start: the next pointer-down (`tap`), or now (`now`). */
  readonly start: 'tap' | 'now'
  readonly timeoutMs: number
  /** Scroll the marker's container up one page first, and wait for the page above. */
  readonly pageUp?: boolean
}

export interface WatchResult {
  readonly ok: boolean
  readonly reason?: string
  /** performance.now() of the start (tap or call). */
  readonly startedAt: number
  /** performance.now() of the readable frame's check. */
  readonly readableAt?: number
  /** Epoch ms of the readable frame (timeOrigin + readableAt). */
  readonly readableEpoch?: number
  readonly frames: number
  /**
   * What the frames showed, as changes only: [ms since the start, state]. States: `no-marker`
   * (the item is not in the page), `off-screen`, `placeholder` (an unfilled row on screen),
   * `readable` (first frame with real rows on screen), `moving` (they moved), `still`, `paging` (page-up not done yet).
   */
  readonly steps?: readonly (readonly [number, string])[]
  /** The container scrolled (pageUp): which rows a page-up reached. */
  readonly detail?: Record<string, unknown>
}

export function installLatencyProbe(): void {
  const w = window as unknown as Record<string, unknown>
  if (w.__lb) return
  const costs: number[] = []
  const NativeSocket = window.WebSocket
  class ProbedSocket extends NativeSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols)
      this.addEventListener('open', () =>
        performance.mark('lb:socket-open', { detail: String(url) }),
      )
      this.addEventListener('message', (event: MessageEvent) => {
        const data = event.data
        if (typeof data === 'string' && data.includes('"transcriptFollowing"'))
          performance.mark('lb:following')
      })
    }
  }
  window.WebSocket = ProbedSocket as unknown as typeof WebSocket
  window.addEventListener(
    'pointerdown',
    (event) => performance.mark('lb:tap', { startTime: event.timeStamp }),
    { capture: true },
  )
  // Paging back is a real wheel gesture: the app loads older items on reader input only.
  window.addEventListener(
    'wheel',
    (event) => performance.mark('lb:wheel', { startTime: event.timeStamp }),
    { capture: true, passive: true },
  )
  /** Where the next page-up gesture goes: the middle of the transcript scroller. */
  let gesturePoint: { x: number; y: number; page: number } | undefined

  const visibleRect = (el: Element): DOMRect | undefined => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 ? r : undefined
  }
  /** The scroller of an element, kept per element: the walk reads styles and boxes. */
  const scrollers = new WeakMap<Element, HTMLElement | null>()
  const scrollerOf = (el: Element): HTMLElement | undefined => {
    const kept = scrollers.get(el)
    if (kept !== undefined && (kept === null || kept.isConnected)) return kept ?? undefined
    let found: HTMLElement | null = null
    for (let node = el.parentElement; node; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight + 1) {
        const overflow = getComputedStyle(node).overflowY
        if (overflow === 'auto' || overflow === 'scroll') {
          found = node
          break
        }
      }
    }
    scrollers.set(el, found)
    return found ?? undefined
  }

  /**
   * The elements holding the watched marker, kept by a MutationObserver: a frame looks only at
   * them instead of searching the page. Observer time is charged to the next frame's cost.
   */
  let tracked: { marker: string; holders: Set<Element>; observer: MutationObserver } | undefined
  let pendingCost = 0
  const holdersIn = (root: Node, marker: string, into: Set<Element>): void => {
    if (root.nodeType === Node.TEXT_NODE) {
      if ((root as Text).data.includes(marker) && root.parentElement) into.add(root.parentElement)
      return
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return
    if (!(root.textContent ?? '').includes(marker)) return
    const found = document.evaluate(
      `.//text()[contains(., ${JSON.stringify(marker)})]`,
      root,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null,
    )
    for (let i = 0; i < found.snapshotLength; i++) {
      const parent = found.snapshotItem(i)?.parentElement
      if (parent) into.add(parent)
    }
  }
  const track = (marker: string) => {
    if (tracked?.marker === marker) return tracked
    untrack()
    const t0 = performance.now()
    const holders = new Set<Element>()
    holdersIn(document.body, marker, holders)
    const observer = new MutationObserver((records) => {
      const t = performance.now()
      for (const record of records) {
        if (record.type === 'characterData') holdersIn(record.target, marker, holders)
        else for (const node of record.addedNodes) holdersIn(node, marker, holders)
      }
      pendingCost += performance.now() - t
    })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    pendingCost += performance.now() - t0
    tracked = { marker, holders, observer }
    return tracked
  }
  const untrack = () => {
    tracked?.observer.disconnect()
    tracked = undefined
  }
  /** The first holder of the marker on screen (a kept-mounted hidden panel can hold it too). */
  const findMarker = (marker: string): Element | undefined => {
    const { holders } = track(marker)
    for (const el of holders) {
      if (!el.isConnected || !(el.textContent ?? '').includes(marker)) {
        holders.delete(el)
        continue
      }
      if (visibleRect(el)) return el
    }
    return undefined
  }
  /** A placeholder on screen in `box`: binary search over rows in document order. */
  const placeholderOnScreen = (selectors: string, scope: Element, box: DOMRect): boolean => {
    const list = scope.querySelectorAll(selectors)
    let lo = 0
    let hi = list.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const r = list[mid]!.getBoundingClientRect()
      if (r.height === 0 && r.width === 0) {
        // Not laid out (hidden): fall back to a linear look at this small list.
        for (const el of list) {
          const v = visibleRect(el)
          if (v && v.bottom > box.top && v.top < box.bottom) return true
        }
        return false
      }
      if (r.bottom <= box.top) lo = mid + 1
      else if (r.top >= box.bottom) hi = mid - 1
      else return true
    }
    return false
  }

  /** The transcript scroller last measured in: paging keeps it after the marker row unmounts. */
  let lastScroller: HTMLElement | undefined
  let current: Promise<WatchResult> | undefined
  const watch = (spec: WatchSpec): void => {
    current = new Promise<WatchResult>((resolve) => {
      let startedAt = spec.start === 'now' && !spec.pageUp ? performance.now() : Number.NaN
      let frames = 0
      let candidate: { at: number; sig: string; same: number } | undefined
      let anchor: { el: Element; top: number; page: number; scroller: HTMLElement } | undefined
      let done = false
      const steps: [number, string][] = []
      const step = (state: string) => {
        if (steps.length < 40 && steps.at(-1)?.[1] !== state)
          steps.push([Math.round(performance.now() - startedAt), state])
      }
      const deadline = () => (Number.isNaN(startedAt) ? Infinity : startedAt + spec.timeoutMs)
      const channel = new MessageChannel()
      const finish = (result: WatchResult) => {
        done = true
        untrack()
        channel.port1.close()
        resolve({ ...result, steps })
      }
      if (spec.pageUp) {
        const kept =
          lastScroller?.isConnected && visibleRect(lastScroller) ? lastScroller : undefined
        const el = kept ? undefined : findMarker(spec.marker)
        const scroller = kept ?? (el ? scrollerOf(el) : undefined)
        if (!scroller) {
          finish({ ok: false, reason: 'pageUp: no marker or scroller', startedAt, frames })
          return
        }
        lastScroller = scroller
        // The row nearest the top edge before the gesture (a web row's shell outlives its
        // content). An overlay or a gap can sit at the very top: look a little further down.
        const box = scroller.getBoundingClientRect()
        let hit: Element | undefined
        const seen: string[] = []
        for (let dy = 4; !hit && dy < box.height / 2; dy += 24)
          for (const x of [box.left + box.width / 2, box.left + 48]) {
            const leaf = document.elementFromPoint(x, box.top + dy)
            if (seen.length < 6)
              seen.push(
                leaf
                  ? `${leaf.tagName.toLowerCase()}.${String(leaf.className).slice(0, 40)}[${leaf.getAttribute('data-testid') ?? ''}]${scroller.contains(leaf) ? '' : ' (outside)'}`
                  : 'none',
              )
            if (leaf && leaf !== scroller && scroller.contains(leaf)) {
              hit = leaf
              break
            }
          }
        hit ??= el
        if (!hit) {
          finish({
            ok: false,
            reason:
              scroller.scrollTop === 0
                ? 'pageUp: at the top, no row on screen'
                : 'pageUp: nothing at the top edge',
            startedAt,
            frames,
            detail: {
              scrollTop: scroller.scrollTop,
              scrollHeight: scroller.scrollHeight,
              clientHeight: scroller.clientHeight,
              rows: scroller.querySelectorAll('[data-transcript-row]').length,
              seen,
            },
          })
          return
        }
        const top = hit.closest('[data-transcript-row]') ?? hit
        anchor = {
          el: top,
          top: top.getBoundingClientRect().top,
          page: scroller.clientHeight,
          scroller,
        }
        // The test script now wheels one page up there; the clock starts at that wheel event.
        gesturePoint = {
          x: box.left + box.width / 2,
          y: box.top + box.height / 2,
          page: scroller.clientHeight,
        }
      }
      channel.port1.onmessage = () => {
        if (done) return
        const t0 = performance.now()
        let sig: string | undefined
        if (Number.isNaN(startedAt)) {
          const tap = performance.getEntriesByName(spec.pageUp ? 'lb:wheel' : 'lb:tap').at(-1)
          if (tap && tap.startTime >= armedAt) startedAt = tap.startTime
        }
        if (!Number.isNaN(startedAt)) {
          frames++
          if (anchor) {
            // The gesture asked for the page above: once older rows came in and the container
            // could not go up a full page at first, finish the gesture as the person would.
            const moved = anchor.el.isConnected
              ? anchor.el.getBoundingClientRect().top - anchor.top
              : Infinity
            if (moved < anchor.page * 0.9 && anchor.scroller.scrollTop > 0)
              anchor.scroller.scrollTop = Math.max(
                0,
                anchor.scroller.scrollTop - (anchor.page - moved),
              )
            const box = anchor.scroller.getBoundingClientRect()
            const enough = moved >= anchor.page * 0.9 || anchor.scroller.scrollTop === 0
            if (!enough) step('paging')
            else if (placeholderOnScreen(spec.placeholders, anchor.scroller, box))
              step('placeholder')
            else
              sig = `${anchor.scroller.scrollTop}|${anchor.scroller.scrollHeight}|${Math.round(moved)}`
          } else {
            const el = findMarker(spec.marker)
            const scroller = el && scrollerOf(el)
            if (scroller) lastScroller = scroller
            const r = el && visibleRect(el)
            if (el && r) {
              const box = scroller
                ? scroller.getBoundingClientRect()
                : new DOMRect(0, 0, innerWidth, innerHeight)
              const inView = r.bottom > box.top && r.top < box.bottom
              if (!inView) step('off-screen')
              else if (placeholderOnScreen(spec.placeholders, scroller ?? document.body, box))
                step('placeholder')
              else
                sig = `${scroller?.scrollTop ?? 0}|${scroller?.scrollHeight ?? 0}|${Math.round(r.top)}`
            } else step(el ? 'off-screen' : 'no-marker')
          }
        }
        // Charged: this check, and the observer's work since the last one.
        if (!Number.isNaN(startedAt) || pendingCost > 0)
          costs.push(performance.now() - t0 + pendingCost)
        pendingCost = 0
        if (sig === undefined) candidate = undefined
        else if (candidate && candidate.sig === sig) candidate.same++
        else {
          step(candidate ? 'moving' : 'readable')
          candidate = { at: t0, sig, same: 0 }
        }
        if (candidate?.same === 2) step('still')
        if (candidate && candidate.same >= 2) {
          finish({
            ok: true,
            startedAt,
            readableAt: candidate.at,
            readableEpoch: performance.timeOrigin + candidate.at,
            frames,
          })
          return
        }
        if (performance.now() > deadline()) {
          finish({ ok: false, reason: 'timeout', startedAt, frames })
          return
        }
        requestAnimationFrame(tick)
      }
      const tick = () => {
        if (!done) channel.port2.postMessage(0)
      }
      // Track the marker from now on: the tap's first frames then look at no page-wide search.
      if (!spec.pageUp) track(spec.marker)
      const armedAt = performance.now()
      requestAnimationFrame(tick)
      // A tap that never comes must not wait forever.
      setTimeout(() => {
        if (!done && Number.isNaN(startedAt))
          finish({ ok: false, reason: spec.pageUp ? 'no wheel' : 'no tap', startedAt, frames })
      }, 30_000)
    })
  }

  w.__lb = {
    watch,
    result: () => current,
    costs: () => costs.splice(0),
    marks: () =>
      performance
        .getEntriesByType('mark')
        .filter((m) => m.name.startsWith('lb:'))
        .map((m) => ({ name: m.name, at: m.startTime })),
    clearMarks: () => {
      for (const name of ['lb:tap', 'lb:wheel', 'lb:socket-open', 'lb:following'])
        performance.clearMarks(name)
    },
    gesturePoint: () => {
      const point = gesturePoint
      gesturePoint = undefined
      return point
    },
    timeOrigin: performance.timeOrigin,
  }
}
