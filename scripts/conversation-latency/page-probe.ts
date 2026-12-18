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
  /**
   * Selectors of the transcript containers the marker is looked for in (the whole page when
   * none is there): keeps the frame check cheap while the item is not drawn yet.
   */
  readonly roots?: string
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

  const visibleRect = (el: Element): DOMRect | undefined => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 ? r : undefined
  }
  const scrollerOf = (el: Element): HTMLElement | undefined => {
    for (let node = el.parentElement; node; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight + 1) {
        const overflow = getComputedStyle(node).overflowY
        if (overflow === 'auto' || overflow === 'scroll') return node
      }
    }
    return undefined
  }
  /** The element last found per marker: re-checked first, so a found row costs no search. */
  const lastFound = new Map<string, Element>()
  const findMarker = (marker: string, roots?: string): Element | undefined => {
    const cached = lastFound.get(marker)
    if (cached?.isConnected && visibleRect(cached) && cached.textContent?.includes(marker))
      return cached
    const scopes: Node[] = roots ? Array.from(document.querySelectorAll(roots)) : []
    if (scopes.length === 0) scopes.push(document.body)
    for (const scope of scopes) {
      // A kept-mounted hidden panel has no box: skip it whole.
      if (scope !== document.body && !visibleRect(scope as Element)) continue
      const found = document.evaluate(
        `.//text()[contains(., ${JSON.stringify(marker)})]`,
        scope,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null,
      )
      // A kept-mounted hidden panel can hold the same text: the first one on screen counts.
      for (let i = 0; i < found.snapshotLength; i++) {
        const el = found.snapshotItem(i)?.parentElement
        if (el && visibleRect(el)) {
          lastFound.set(marker, el)
          return el
        }
      }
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
      let startedAt = spec.start === 'now' ? performance.now() : Number.NaN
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
        channel.port1.close()
        resolve({ ...result, steps })
      }
      if (spec.pageUp) {
        const kept =
          lastScroller?.isConnected && visibleRect(lastScroller) ? lastScroller : undefined
        const el = kept ? undefined : findMarker(spec.marker, spec.roots)
        const scroller = kept ?? (el ? scrollerOf(el) : undefined)
        if (!scroller) {
          finish({ ok: false, reason: 'pageUp: no marker or scroller', startedAt, frames })
          return
        }
        lastScroller = scroller
        // The row at the top edge before the gesture (a web row's shell outlives its content).
        const box = scroller.getBoundingClientRect()
        const leaf = document.elementFromPoint(box.left + box.width / 2, box.top + 4)
        const hit = leaf && scroller.contains(leaf) && leaf !== scroller ? leaf : el
        if (!hit) {
          finish({ ok: false, reason: 'pageUp: nothing at the top edge', startedAt, frames })
          return
        }
        const top = hit.closest('[data-transcript-row]') ?? hit
        anchor = {
          el: top,
          top: top.getBoundingClientRect().top,
          page: scroller.clientHeight,
          scroller,
        }
        scroller.scrollTop = Math.max(0, scroller.scrollTop - scroller.clientHeight)
        startedAt = performance.now()
      }
      channel.port1.onmessage = () => {
        if (done) return
        const t0 = performance.now()
        let sig: string | undefined
        if (Number.isNaN(startedAt)) {
          const tap = performance.getEntriesByName('lb:tap').at(-1)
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
            const el = findMarker(spec.marker, spec.roots)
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
        costs.push(performance.now() - t0)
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
      const armedAt = performance.now()
      requestAnimationFrame(tick)
      // A tap that never comes must not wait forever.
      setTimeout(() => {
        if (!done && Number.isNaN(startedAt))
          finish({ ok: false, reason: 'no tap', startedAt, frames })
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
      for (const name of ['lb:tap', 'lb:socket-open', 'lb:following']) performance.clearMarks(name)
    },
    timeOrigin: performance.timeOrigin,
  }
}
