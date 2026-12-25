import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import { installSheetHistory, type SheetHistory } from './sheet-history'

/** A browser's session history: entries, a cursor, and popstate on every traversal. */
class FakeBrowser {
  entries: { state: unknown; url: string }[] = [{ state: { id: 'work' }, url: '/work' }]
  at = 0
  left = false
  listeners: ((event: PopStateEvent) => void)[] = []
  readonly location = {} as Location
  history!: History
  constructor() {
    Object.defineProperty(this.location, 'href', { get: () => this.entries[this.at]?.url })
    this.reload()
  }
  /** A new document over the same entries: an unpatched history object. */
  reload() {
    const browser = this
    this.history = {
      get state() {
        return browser.entries[browser.at]?.state
      },
      pushState(state: unknown, _title: string, url?: string) {
        browser.entries = browser.entries.slice(0, browser.at + 1)
        browser.entries.push({ state, url: url ?? browser.location.href })
        browser.at += 1
      },
      replaceState(state: unknown, _title: string, url?: string) {
        browser.entries[browser.at] = { state, url: url ?? browser.location.href }
      },
      go: (delta: number) => browser.travel(delta),
      back: () => browser.travel(-1),
    } as unknown as History
  }
  addEventListener = (_type: string, listener: (event: PopStateEvent) => void) => {
    this.listeners.push(listener)
  }
  setTimeout = (run: () => void, ms: number) => setTimeout(run, ms)
  /** The Back button, the edge swipe, or the page's own `history.go`. */
  travel(delta: number) {
    if (this.at + delta < 0) {
      this.left = true
      return
    }
    this.at += delta
    let stopped = false
    const event = {
      state: this.entries[this.at]?.state,
      stopImmediatePropagation: () => {
        stopped = true
      },
    } as unknown as PopStateEvent
    for (const listener of this.listeners) {
      if (stopped) return
      listener(event)
    }
  }
}

let browser: FakeBrowser
let sheets: SheetHistory
let routed: Mock<(event: PopStateEvent) => string>

/** What the router does for a push and for its own back. */
const pushPage = (id: string) => browser.history.pushState({ id }, '', `/${id}`)
const urls = () => browser.entries.map((entry) => entry.url)

beforeEach(() => {
  vi.useFakeTimers()
  browser = new FakeBrowser()
  sheets = installSheetHistory(browser as unknown as Parameters<typeof installSheetHistory>[0])
  routed = vi.fn((_event: PopStateEvent) => browser.location.href)
  browser.addEventListener('popstate', routed)
  pushPage('issue')
})

describe('Back and an open sheet', () => {
  it('closes the sheet and stays on the page; the next Back leaves it', () => {
    let release = () => {}
    const close = vi.fn(() => release())
    release = sheets.open(close)
    browser.travel(-1)
    expect(close).toHaveBeenCalledOnce()
    expect(routed).not.toHaveBeenCalled()
    expect(browser.location.href).toBe('/issue')
    vi.advanceTimersByTime(500)
    browser.travel(-1)
    expect(routed).toHaveReturnedWith('/work')
  })

  it('costs no extra Back after a sheet closed by a tap', () => {
    sheets.open(vi.fn())()
    browser.travel(-1)
    expect(browser.location.href).toBe('/work')
    expect(routed).toHaveBeenCalledOnce()
  })

  it('reuses the entry a closed sheet left', () => {
    sheets.open(vi.fn())()
    sheets.open(vi.fn())()
    expect(urls()).toEqual(['/work', '/issue', '/issue'])
  })

  it('a row that opens a page takes the entry over', () => {
    const release = sheets.open(vi.fn())
    pushPage('session')
    release()
    expect(urls()).toEqual(['/work', '/issue', '/session'])
    browser.travel(-1)
    expect(browser.location.href).toBe('/issue')
    expect(routed).toHaveBeenCalledOnce()
  })

  it('the app’s own back button steps over it', () => {
    sheets.open(vi.fn())()
    browser.history.go(-1)
    expect(browser.location.href).toBe('/work')
    expect(routed).toHaveBeenCalledOnce()
  })

  it('closes the top sheet, then the one below, then leaves the page', () => {
    let releaseTop = () => {}
    let releaseBelow = () => {}
    const below = vi.fn(() => releaseBelow())
    const top = vi.fn(() => releaseTop())
    releaseBelow = sheets.open(below)
    releaseTop = sheets.open(top)
    // Both entries exist from the taps that opened the sheets; none comes later.
    expect(urls()).toEqual(['/work', '/issue', '/issue', '/issue'])
    browser.travel(-1)
    expect([top.mock.calls.length, below.mock.calls.length]).toEqual([1, 0])
    vi.advanceTimersByTime(1000)
    expect(browser.at).toBe(2)
    browser.travel(-1)
    expect(below).toHaveBeenCalledOnce()
    expect(browser.location.href).toBe('/issue')
    expect(routed).not.toHaveBeenCalled()
    browser.travel(-1)
    expect(browser.location.href).toBe('/work')
  })

  it('closes the lower sheet with one Back after the top one was closed by a tap', () => {
    let release = () => {}
    const below = vi.fn(() => release())
    release = sheets.open(below)
    sheets.open(vi.fn())()
    browser.travel(-1)
    expect(below).toHaveBeenCalledOnce()
    expect(browser.location.href).toBe('/issue')
    browser.travel(-1)
    expect(browser.location.href).toBe('/work')
  })

  it('a row in a sheet over a sheet opens a page; Back returns, then leaves', () => {
    const below = sheets.open(vi.fn())
    const top = sheets.open(vi.fn())
    pushPage('session')
    top()
    below()
    browser.travel(-1)
    expect(browser.location.href).toBe('/issue')
    browser.travel(-1)
    expect(browser.location.href).toBe('/work')
    expect(routed).toHaveBeenCalledTimes(2)
  })

  it('a reload under open sheets costs no Back', () => {
    sheets.open(vi.fn())
    sheets.open(vi.fn())
    browser.listeners = []
    // The new document: the entries stay, the sheets do not.
    browser.reload()
    installSheetHistory(browser as unknown as Parameters<typeof installSheetHistory>[0])
    browser.addEventListener('popstate', routed)
    browser.travel(-1)
    expect(browser.location.href).toBe('/work')
    expect(routed).toHaveBeenCalledOnce()
  })

  it('a second Back during a slow close goes to the next sheet, not the closing one', () => {
    const below = vi.fn()
    const top = vi.fn()
    sheets.open(below)
    const release = sheets.open(top)
    browser.travel(-1)
    browser.travel(-1)
    expect([top.mock.calls.length, below.mock.calls.length]).toEqual([1, 1])
    release()
    expect(routed).not.toHaveBeenCalled()
  })

  it('a sheet that refuses to close answers the next Back again', () => {
    const refuse = vi.fn()
    sheets.open(refuse)
    browser.travel(-1)
    vi.advanceTimersByTime(1500)
    browser.travel(-1)
    expect(refuse).toHaveBeenCalledTimes(2)
    expect(browser.location.href).toBe('/issue')
  })

  it('keeps an address the page changed under an open sheet', () => {
    let release = () => {}
    release = sheets.open(() => release())
    browser.history.replaceState({ id: 'issue' }, '', '/issue?filter=open')
    browser.travel(-1)
    expect(browser.location.href).toBe('/issue?filter=open')
    vi.advanceTimersByTime(500)
    browser.travel(-1)
    expect(browser.location.href).toBe('/work')
  })

  it('leaves a longer jump from the history list to the router', () => {
    pushPage('session')
    const close = vi.fn()
    sheets.open(close)
    browser.travel(-2)
    expect(close).not.toHaveBeenCalled()
    expect(routed).toHaveBeenCalledOnce()
  })
})
