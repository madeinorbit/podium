import type { JSX, ReactNode, RefObject } from 'react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

/** Three viewports on either side cover compositor/wheel bursts (POD-5880).
 * Every row keeps a measured shell, not its message/menu/markdown tree. Heights
 * are never estimated or evicted: paging must not change the scrollbar's scale.
 * The inert text in a shell preserves native Find without retaining rich DOM. */
const BUFFER = 3
/** An open draws rich content only for the newest rows that fill this many
 * viewports before its first paint, so an open is not one long task (POD-9124).
 * Its older rows stay unmeasured, out of flow, until the reader comes within
 * NEAR viewports of them; they then join a batch per task, like a page of older
 * history. Nothing grows by itself after the open, so the scrollbar holds still. */
const OPEN_FILL = 2
const NEAR = 0.75
const OPEN_BATCH = 8
/** Time budget of one backfill task; its batch size adapts toward it. */
const BACKFILL_BUDGET_MS = 8
const layoutUnits = new WeakMap<Document, number>()
// Client rects lose subpixel precision at million-pixel document coordinates.
// The shell has no padding/border, so its resolved CSS height is its flow size.
const measuredHeight = (node: HTMLElement) => {
  const resolved = Number.parseFloat(getComputedStyle(node).height)
  let unit = layoutUnits.get(node.ownerDocument)
  if (!unit) {
    const probe = node.ownerDocument.createElement('div')
    probe.style.cssText =
      'position:fixed;top:0;left:0;height:0.02px;width:0;padding:0;border:0;visibility:hidden'
    node.ownerDocument.body.append(probe)
    const measured = probe.getBoundingClientRect().height
    probe.remove()
    unit = measured > 0 && measured <= 0.02 ? measured : 1 / 64
    layoutUnits.set(node.ownerDocument, unit)
  }
  // CSSOM rounds its decimal string. Recover the layout-unit fraction before
  // writing it back, or thousands of spacers accumulate a 1/64px truncation.
  return resolved ? Math.round(resolved / unit) * unit : node.getBoundingClientRect().height
}
interface Entry {
  node: HTMLDivElement
  mounted: boolean
  height: number
  text: string
  publish: (mounted: boolean, finding?: boolean) => void
  finding: boolean
  nativeProxy: boolean
  revealing: boolean
  operator: boolean
  /** Not measured yet: an open deferred it. It stays out of flow (height 0)
   * until the reader comes near it, or a reveal, Find or Select All mounts it. */
  deferred: boolean
}
function boundary(
  keys: readonly string[],
  entries: Map<string, Entry>,
  edge: number,
  bottom: boolean,
) {
  let low = 0,
    high = keys.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const box = entries.get(keys[mid]!)?.node.getBoundingClientRect()
    if (box && (bottom ? box.bottom : box.top) < edge) low = mid + 1
    else high = mid
  }
  return low
}
interface TranscriptWindow {
  register: (key: string, entry: Entry) => () => void
  /** Whether a row draws its rich content on its first render. */
  opensMounted: (key: string) => boolean
  /** A deferred row was measured; continue filling the open. */
  settled: () => void
  refresh: () => void
  schedule: () => void
  remeasure: (key: string) => void
  beginFind: () => void
}

export function useTranscriptWindow(
  keys: readonly string[],
  scrollRef: RefObject<HTMLDivElement | null>,
  layoutKey = '',
  /** Rows mounted rich at an open before filling; 0 mounts every row. */
  openRows = 0,
): TranscriptWindow {
  const entries = useRef(new Map<string, Entry>())
  const ordered = useRef<readonly string[]>(keys)
  const mounted = useRef(new Set<string>())
  const operators = useRef<readonly string[]>([])
  const previousLayoutKey = useRef(layoutKey)
  const frame = useRef<number | null>(null)
  const selectingAll = useRef(false)
  const armingSelectAll = useRef(false)
  const nativeFinding = useRef(false)
  const backfillTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fillQueued = useRef(false)
  const filling = useRef(false)
  const fillRound = useRef(0)
  const backfillBatch = useRef(OPEN_BATCH)
  // An open is a key list of which (almost) nothing is registered yet. Only
  // its newest rows mount rich; paging and arrivals keep measuring new rows
  // before paint, since the reader is looking at them.
  const openTail = useMemo(() => {
    if (openRows <= 0 || keys.length <= openRows) return null
    let known = 0
    for (const key of keys) if (entries.current.has(key) && ++known >= openRows) return null
    return new Set(keys.slice(-openRows))
  }, [keys, openRows])
  const opening = useRef(openTail)
  opening.current = openTail
  const opensMounted = useCallback(
    (key: string) => !opening.current || opening.current.has(key) || entries.current.has(key),
    [],
  )
  const register = useCallback((key: string, entry: Entry) => {
    entries.current.set(key, entry)
    if (entry.mounted) mounted.current.add(key)
    return () => {
      entries.current.delete(key)
      mounted.current.delete(key)
    }
  }, [])
  const backfillStep = useRef<() => void>(() => {})
  const kickBackfill = useCallback(() => {
    if (backfillTimer.current !== null) return
    backfillTimer.current = setTimeout(() => {
      backfillTimer.current = null
      backfillStep.current()
    }, 0)
  }, [])
  const beginFind = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll || scroll.clientHeight <= 0) return
    nativeFinding.current = true
    scroll.dispatchEvent(new Event('podium-transcript-find-start'))
    flushSync(() => {
      for (const [key, entry] of entries.current) {
        entry.mounted = true
        mounted.current.add(key)
        entry.publish(true)
      }
    })
  }, [scrollRef])
  const refresh = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll || scroll.clientHeight <= 0) return
    const viewport = scroll.getBoundingClientRect()
    const buffer = scroll.clientHeight * BUFFER
    const list = ordered.current
    // Shells stay in normal flow. Read only the logarithmic boundary probes and
    // the mounted buffer; a scroll never walks the loaded transcript's DOM.
    const first = boundary(list, entries.current, viewport.top - buffer, true)
    const last = boundary(list, entries.current, viewport.bottom + buffer, false)
    const next = new Set(list.slice(first, last))
    const selection = scroll.ownerDocument.getSelection()
    const range =
      selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null
    // Some native Find paths scroll before beforematch. Capture a committed
    // range in the inert text before replacing that exact browser-owned node.
    const proxy = selection?.anchorNode?.parentElement?.closest<HTMLElement>(
      '[data-transcript-find-proxy]',
    )
    const foundKey = proxy?.parentElement?.dataset.transcriptRow
    const found = foundKey ? entries.current.get(foundKey) : undefined
    if (range && found && !found.mounted) {
      found.finding = true
      found.mounted = true
      mounted.current.add(foundKey!)
      found.publish(true, true)
    }
    if (!range && !armingSelectAll.current) selectingAll.current = false
    if (selectingAll.current || nativeFinding.current) for (const key of list) next.add(key)
    // The shelf needs the preceding prompt even across a scrollbar jump into
    // a long turn. Prompt shells are ordered and measured like every other row.
    let low = 0,
      high = operators.current.length
    while (low < high) {
      const mid = (low + high) >>> 1
      const node = entries.current.get(operators.current[mid]!)?.node
      if (node && node.getBoundingClientRect().bottom < viewport.top + 6) low = mid + 1
      else high = mid
    }
    const prompt = operators.current[low - 1]
    if (prompt) next.add(prompt)
    for (const key of mounted.current) {
      const entry = entries.current.get(key)
      if (!entry) continue
      const node = entry.node
      // Preserve both selection endpoints and the entire selected interval,
      // focused controls, and user-opened tool/detail state across scrolling.
      if (
        range?.intersectsNode(node) ||
        node.contains(scroll.ownerDocument.activeElement) ||
        node.querySelector(
          '[data-transcript-retain], [aria-expanded="true"]:not([data-transcript-run-toggle]), [data-open="true"]:not([data-transcript-run-view]), dialog[open], details[open]',
        ) ||
        [...node.querySelectorAll('img')].some((image) => !image.complete)
      )
        next.add(key)
    }
    // A selection may span shells, including a Select All from the browser's
    // menu. Materialise the complete selected interval before native Copy.
    if (range?.intersectsNode(scroll)) {
      const endpoint = (node: Node) =>
        (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
          '[data-transcript-row]',
        )?.dataset.transcriptRow
      const a = endpoint(range.startContainer),
        b = endpoint(range.endContainer)
      const start = a ? list.indexOf(a) : 0
      const end = b ? list.indexOf(b) : list.length - 1
      for (let i = Math.max(0, start); i <= end; i++) if (list[i]) next.add(list[i]!)
    }
    let deferred = false
    for (const key of new Set([...mounted.current, ...next])) {
      const entry = entries.current.get(key)
      if (!entry) continue
      // A deferred row has no height to fold to yet; the backfill mounts it,
      // those nearest the viewport first.
      if (entry.deferred && !entry.mounted) {
        deferred = true
        continue
      }
      if (
        entry.mounted &&
        entry.height <= 0 &&
        !entry.node.hasAttribute('data-transcript-placeholder')
      )
        entry.height = measuredHeight(entry.node)
      if (next.has(key)) entry.revealing = false
      const show = next.has(key) || entry.revealing || entry.height <= 0
      if (show === entry.mounted) continue
      if (!show) {
        entry.height = measuredHeight(entry.node)
        if (!entry.finding) entry.text = entry.node.innerText ?? entry.node.textContent ?? ''
      }
      entry.mounted = show
      if (show) mounted.current.add(key)
      else mounted.current.delete(key)
      entry.publish(show)
    }
    if (deferred) kickBackfill()
  }, [scrollRef, kickBackfill])
  /** Deferred rows not mounted yet, in list order. */
  const pendingRows = useCallback(() => {
    const list = ordered.current
    const pending: string[] = []
    for (const key of list) {
      const entry = entries.current.get(key)
      if (entry?.deferred && !entry.mounted) pending.push(key)
    }
    return pending
  }, [])
  const mountRows = useCallback((rows: readonly string[]) => {
    for (const key of rows) {
      const entry = entries.current.get(key)
      if (!entry) continue
      entry.mounted = true
      mounted.current.add(key)
      entry.publish(true)
    }
  }, [])
  // Before the first paint: grow the open's rich tail until it fills the
  // viewport with room to spare. Each round is one small commit whose rows
  // report back through `settled`.
  const fillOpen = useCallback(() => {
    fillQueued.current = false
    const pending = pendingRows()
    if (!pending.length) return
    const scroll = scrollRef.current
    // A hidden scroller has no viewport to fill: measure every row as before.
    if (!scroll || scroll.clientHeight <= 0) {
      mountRows(pending)
      return
    }
    let height = 0
    const list = ordered.current
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = entries.current.get(list[i] ?? '')
      if (!entry) continue
      if (entry.deferred) break
      height += entry.height
    }
    // Rounds double, so a tail of folded (zero-height) rows still fills in a
    // few commits.
    if (height < scroll.clientHeight * OPEN_FILL)
      mountRows(pending.slice(-(OPEN_BATCH << Math.min(fillRound.current++, 4))))
    else filling.current = false
  }, [scrollRef, pendingRows, mountRows])
  const settled = useCallback(() => {
    if (fillQueued.current || !filling.current) return
    fillQueued.current = true
    queueMicrotask(fillOpen)
  }, [fillOpen])
  // After the first paint: once the reader comes near deferred rows, measure
  // them a batch per task, nearest first, and fold each batch straight back to
  // exact shells. Rows the reader is not near stay deferred.
  backfillStep.current = () => {
    const scroll = scrollRef.current
    const pending = pendingRows()
    if (!pending.length) return
    if (!scroll || scroll.clientHeight <= 0) return
    const viewport = scroll.getBoundingClientRect()
    const margin = scroll.clientHeight * NEAR
    const list = ordered.current
    const first = boundary(list, entries.current, viewport.top - margin, true)
    const last = boundary(list, entries.current, viewport.bottom + margin, false)
    const near = new Set(list.slice(first, last))
    const reachable = pending.filter((key) => near.has(key))
    if (!reachable.length) return
    const batch = backfillBatch.current
    const chosen = reachable.slice(-batch)
    const started = performance.now()
    flushSync(() => mountRows(chosen))
    flushSync(refresh)
    operators.current = list.filter((key) => entries.current.get(key)?.operator)
    const spent = performance.now() - started
    backfillBatch.current = Math.max(
      OPEN_BATCH,
      Math.min(64, Math.round((batch * BACKFILL_BUDGET_MS) / Math.max(spent, 1))),
    )
    if (reachable.length > chosen.length) kickBackfill()
  }
  const schedule = useCallback(() => {
    if (frame.current !== null) return
    frame.current = requestAnimationFrame(() => {
      frame.current = null
      flushSync(refresh)
    })
  }, [refresh])
  const remeasure = useCallback(
    (key: string) => {
      const entry = entries.current.get(key)
      if (!entry) return
      entry.height = 0
      entry.mounted = true
      mounted.current.add(key)
      entry.publish(true)
      schedule()
    },
    [schedule],
  )
  useLayoutEffect(() => {
    ordered.current = keys
    operators.current = keys.filter((key) => entries.current.get(key)?.operator)
    if (previousLayoutKey.current !== layoutKey) {
      previousLayoutKey.current = layoutKey
      for (const [key, entry] of entries.current) {
        entry.height = 0
        entry.mounted = true
        mounted.current.add(key)
        entry.publish(true)
      }
      schedule()
      return
    }
    // New page rows are measured once before paint, then immediately reduced
    // to the viewport buffer. Existing shell/row identities survive prepends.
    for (const key of mounted.current) {
      const entry = entries.current.get(key)
      if (entry && !entry.node.hasAttribute('data-transcript-placeholder'))
        entry.height = measuredHeight(entry.node)
    }
    // The shared controller restores the reading anchor before we choose the
    // new buffer. Otherwise a large prepend folds the retained viewport away
    // using the old scrollTop, then paints shells at the corrected position.
    scrollRef.current?.dispatchEvent(new Event('podium-transcript-layout'))
    refresh()
    if (openTail) {
      // The first round runs in this commit, so a hidden scroller (or a tail
      // short of the viewport) has its rows before anyone reads the DOM.
      filling.current = true
      fillRound.current = 0
      fillOpen()
    }
  }, [keys, refresh, layoutKey, schedule, scrollRef, openTail, fillOpen])
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    const update = schedule
    const selectAll = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'a' ||
        (event.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"]')
      )
        return
      if (scroll.clientHeight <= 0) return
      selectingAll.current = true
      armingSelectAll.current = true
      flushSync(() => {
        for (const [key, entry] of entries.current) {
          entry.mounted = true
          mounted.current.add(key)
          entry.publish(true)
        }
      })
      armingSelectAll.current = false
    }
    const reveal = (event: Event) => {
      const shell = (event.target as HTMLElement).closest<HTMLElement>('[data-transcript-row]')
      const entry = shell ? entries.current.get(shell.dataset.transcriptRow!) : undefined
      if (!entry) return
      flushSync(() => {
        entry.mounted = true
        entry.revealing = true
        mounted.current.add(shell!.dataset.transcriptRow!)
        entry.publish(true)
      })
      // Restore the surrounding rows before the controller moves the viewport.
      // The extra viewport covers centering a short row; a tall row keeps both
      // of its edges ready. The normal refresh releases any excess afterwards.
      const box = entry.node.getBoundingClientRect()
      const buffer = scroll.clientHeight * (BUFFER + 1)
      const list = ordered.current
      const first = boundary(list, entries.current, box.top - buffer, true)
      const last = boundary(list, entries.current, box.bottom + buffer, false)
      flushSync(() => {
        for (const key of list.slice(first, last)) {
          const neighbor = entries.current.get(key)
          if (!neighbor || neighbor.mounted) continue
          neighbor.mounted = true
          mounted.current.add(key)
          neighbor.publish(true)
        }
      })
    }
    const resize = new ResizeObserver(update)
    resize.observe(scroll)
    // Width changes invalidate measured wrapping; remeasure all loaded rows
    // once at the new width instead of reusing heights from another layout.
    let width = scroll.clientWidth
    const remeasure = () => {
      for (const [key, entry] of entries.current) {
        entry.height = 0
        entry.mounted = true
        mounted.current.add(key)
        entry.publish(true)
      }
      update()
    }
    const measureWidth = new ResizeObserver(() => {
      if (scroll.clientWidth === width) return
      width = scroll.clientWidth
      remeasure()
    })
    measureWidth.observe(scroll)
    document.fonts?.addEventListener('loadingdone', remeasure)
    const copy = () => flushSync(refresh)
    let findTimer: ReturnType<typeof setTimeout> | undefined
    const beginNativeFind = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'f' ||
        scroll.clientHeight <= 0
      )
        return
      if (findTimer !== undefined || nativeFinding.current) return
      // Let every app shortcut handler run and let the browser open its bar
      // before doing the full-row commit.
      findTimer = setTimeout(() => {
        findTimer = undefined
        if (event.defaultPrevented || !scroll.isConnected || scroll.clientHeight <= 0) return
        // Native Find owns its ranges and match count outside the document.
        // Give it the original rich rows for the session, just as Select All
        // needs them, then release everything except its committed selection.
        beginFind()
      }, 0)
    }
    const finishNativeFind = () => {
      clearTimeout(findTimer)
      findTimer = undefined
      if (!nativeFinding.current) return
      nativeFinding.current = false
      for (const entry of entries.current.values()) {
        if (!entry.finding) continue
        entry.finding = false
        entry.nativeProxy = false
        entry.publish(entry.mounted, false)
      }
      update()
    }
    const findSelection = () => {
      const selection = document.getSelection()
      if (selection && !selection.isCollapsed) finishNativeFind()
    }
    const findKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Escape') finishNativeFind()
    }
    document.addEventListener('copy', copy, true)
    scroll.addEventListener('scroll', update, { passive: true })
    scroll.addEventListener('podium-transcript-reveal', reveal)
    scroll.addEventListener('load', update, true)
    document.addEventListener('selectionchange', update)
    document.addEventListener('keydown', selectAll, true)
    document.addEventListener('focusin', update)
    window.addEventListener('keydown', beginNativeFind)
    document.addEventListener('selectionchange', findSelection)
    document.addEventListener('keyup', findKeyUp)
    return () => {
      clearTimeout(findTimer)
      resize.disconnect()
      measureWidth.disconnect()
      document.fonts?.removeEventListener('loadingdone', remeasure)
      document.removeEventListener('copy', copy, true)
      scroll.removeEventListener('scroll', update)
      scroll.removeEventListener('podium-transcript-reveal', reveal)
      scroll.removeEventListener('load', update, true)
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('keydown', selectAll, true)
      document.removeEventListener('focusin', update)
      window.removeEventListener('keydown', beginNativeFind)
      document.removeEventListener('selectionchange', findSelection)
      document.removeEventListener('keyup', findKeyUp)
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      frame.current = null
      if (backfillTimer.current !== null) clearTimeout(backfillTimer.current)
      backfillTimer.current = null
    }
  }, [refresh, schedule, scrollRef, beginFind])
  return useMemo(
    () => ({ register, opensMounted, settled, refresh, schedule, remeasure, beginFind }),
    [register, opensMounted, settled, refresh, schedule, remeasure, beginFind],
  )
}

/** A stable shell also lets the existing minimap and scroll controller address
 * off-window rows. Rich content is mounted only while needed by the reader. */
export function TranscriptWindowRow({
  window: windowing,
  rowKey,
  index,
  geometryKey,
  children,
}: {
  window: TranscriptWindow
  rowKey: string
  index: number
  geometryKey?: string
  children: ReactNode | ((remounted: boolean) => ReactNode)
}): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const proxy = useRef<HTMLDivElement | null>(null)
  const [mounted, setMounted] = useState(() => windowing.opensMounted(rowKey))
  const [finding, setFinding] = useState(false)
  const entry = useRef<Entry | null>(null)
  const wasMounted = useRef(mounted)
  const remounted = useRef(false)
  const previousGeometryKey = useRef(geometryKey)
  if (mounted && !wasMounted.current) remounted.current = true
  const publish = useCallback((show: boolean, found?: boolean) => {
    setMounted(show)
    if (found !== undefined) setFinding(found)
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: an entry is created once per row; later mount changes go through publish.
  useLayoutEffect(() => {
    const value: Entry = {
      node: ref.current!,
      mounted,
      height: 0,
      text: '',
      publish,
      finding: false,
      nativeProxy: false,
      revealing: false,
      operator: Boolean(ref.current!.querySelector('[data-operator-prompt="true"]')),
      deferred: !mounted,
    }
    entry.current = value
    return windowing.register(rowKey, value)
  }, [rowKey, windowing, publish])
  useLayoutEffect(() => {
    if (previousGeometryKey.current === geometryKey) return
    previousGeometryKey.current = geometryKey
    // A prepend can remove the old leading day mark or change its turn seam.
    // Remeasure that boundary row, even while its rich content is offscreen.
    windowing.remeasure(rowKey)
  }, [geometryKey, rowKey, windowing])
  useLayoutEffect(() => {
    if (!mounted || !entry.current) {
      wasMounted.current = mounted
      return
    }
    entry.current.height = measuredHeight(ref.current!)
    if (entry.current.deferred) {
      // Its first rich render: what an open deferred is known only now.
      entry.current.deferred = false
      entry.current.operator = Boolean(
        entry.current.node.querySelector('[data-operator-prompt="true"]'),
      )
      windowing.settled()
    }
    if (!wasMounted.current) windowing.schedule()
    wasMounted.current = mounted
  }, [mounted, children, windowing])
  useLayoutEffect(() => {
    const node = proxy.current
    if (!node) return
    if (!finding) node.setAttribute('hidden', 'until-found')
    const found = () => {
      const selection = document.getSelection()
      if (selection?.anchorNode && !selection.isCollapsed && node.contains(selection.anchorNode)) {
        // A committed selection owns this node until its range transfers.
        entry.current!.finding = true
        flushSync(() => setFinding(true))
        ref.current!.dispatchEvent(new Event('podium-transcript-reveal', { bubbles: true }))
      } else {
        // Menu Find has no page keydown. Preserve its first range, but lock
        // that proxy out of painting/search so Blink retries in the original
        // rich rows without a duplicate hit or a collapsed wrap boundary.
        entry.current!.finding = true
        entry.current!.nativeProxy = true
        flushSync(() => setFinding(true))
        windowing.beginFind()
      }
    }
    node.addEventListener('beforematch', found)
    return () => node.removeEventListener('beforematch', found)
  }, [mounted, finding, windowing])
  useLayoutEffect(() => {
    if (!finding) return
    const finish = () => {
      entry.current!.finding = false
      setFinding(false)
      windowing.schedule()
    }
    const transfer = () => {
      const selection = document.getSelection()
      if (!ref.current || !proxy.current) return
      if (
        !selection?.anchorNode ||
        !proxy.current?.contains(selection.anchorNode) ||
        selection.isCollapsed
      )
        return
      const text = selection.toString()
      const body = ref.current!
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
      const parts: Text[] = []
      let content = ''
      while (walker.nextNode()) {
        const part = walker.currentNode as Text
        if (proxy.current.contains(part)) continue
        parts.push(part)
        content += part.data
      }
      const source = selection.getRangeAt(0)
      const prefix = source.cloneRange()
      prefix.selectNodeContents(proxy.current)
      prefix.setEnd(source.startContainer, source.startOffset)
      const needle = text.toLocaleLowerCase()
      const occurrence = prefix.toString().toLocaleLowerCase().split(needle).length - 1
      const haystack = content.toLocaleLowerCase()
      let start = -needle.length
      for (let match = 0; match <= occurrence; match++) {
        start = haystack.indexOf(needle, start + needle.length)
        if (start < 0) return
      }
      if (start < 0) return
      const range = document.createRange()
      let offset = 0
      for (const part of parts) {
        if (start >= offset && start < offset + part.length) range.setStart(part, start - offset)
        if (start + text.length > offset && start + text.length <= offset + part.length) {
          range.setEnd(part, start + text.length - offset)
          break
        }
        offset += part.length
      }
      selection.removeAllRanges()
      selection.addRange(range)
      finish()
    }
    queueMicrotask(transfer)
    document.addEventListener('selectionchange', transfer)
    document.addEventListener('pointerdown', finish, true)
    document.addEventListener('keydown', finish, true)
    return () => {
      document.removeEventListener('selectionchange', transfer)
      document.removeEventListener('pointerdown', finish, true)
      document.removeEventListener('keydown', finish, true)
    }
  }, [finding, mounted, windowing])
  return (
    <div
      ref={ref}
      data-transcript-row={rowKey}
      data-transcript-placeholder={!mounted ? '' : undefined}
      data-block={!mounted ? index : undefined}
      data-row-key={!mounted ? rowKey : undefined}
      style={{
        flexShrink: 0,
        display: 'flow-root',
        position: 'relative',
        height: mounted ? undefined : (entry.current?.height ?? 0),
        minWidth: 0,
      }}
    >
      {mounted && (typeof children === 'function' ? children(remounted.current) : children)}
      {(!mounted || finding) && (
        <div
          key="find-proxy"
          ref={proxy}
          data-transcript-find-proxy=""
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: 0,
            opacity: finding ? 0 : undefined,
            contentVisibility: finding && entry.current?.nativeProxy ? 'hidden' : undefined,
            pointerEvents: 'none',
            whiteSpace: 'pre-wrap',
          }}
        >
          {entry.current?.text}
        </div>
      )}
      {!mounted && entry.current && !entry.current.deferred && (
        <button
          data-pressable
          type="button"
          className="sr-only"
          aria-label={entry.current?.text}
          onFocus={(event) => {
            const reverse =
              event.relatedTarget instanceof Node &&
              Boolean(
                ref.current!.compareDocumentPosition(event.relatedTarget) &
                  Node.DOCUMENT_POSITION_FOLLOWING,
              )
            ref.current!.dispatchEvent(new Event('podium-transcript-reveal', { bubbles: true }))
            const controls = [
              ...ref.current!.querySelectorAll<HTMLElement>(
                'button, input, textarea, a[href], [tabindex]',
              ),
            ].filter(
              (control) =>
                control.tabIndex >= 0 &&
                !control.matches(':disabled') &&
                control.getClientRects().length > 0,
            )
            ;(reverse ? controls.at(-1) : controls[0])?.focus({ preventScroll: true })
          }}
        />
      )}
    </div>
  )
}
