// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const source = readFileSync(join(import.meta.dirname, 'repair.js'), 'utf8')
const reload = vi.fn()
const asked: string[] = []

function visit(answer: (url: string, seen: number) => Response | Error): void {
  document.documentElement.removeAttribute('data-first-load')
  document.head.innerHTML = `
    <script type="module" src="/assets/index.js"></script>
    <link rel="modulepreload" href="/assets/app.js">
    <link rel="stylesheet" href="/assets/index.css">`
  asked.length = 0
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url, 'http://podium.test').pathname
    const seen = asked.filter((one) => one === path).length
    asked.push(path)
    const response = answer(path, seen)
    if (response instanceof Error) throw response
    return response
  })
  Function(source)()
}

/** The browser reports what it could not load, and then that the page is complete. */
function fail(selector?: string): void {
  if (selector) document.querySelector(selector)?.dispatchEvent(new Event('error'))
  document.dispatchEvent(new Event('DOMContentLoaded'))
}

const repairing = () => document.documentElement.dataset.firstLoad === 'repairing'

beforeEach(() => {
  vi.useFakeTimers()
  sessionStorage.clear()
  reload.mockClear()
  vi.spyOn(window.location, 'reload').mockImplementation(reload)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('does nothing when every file loaded', async () => {
  visit(() => new Response('ok'))
  fail()
  await vi.runAllTimersAsync()
  expect(asked).toEqual([])
  expect(reload).not.toHaveBeenCalled()
})

it('waits as long as the server says, gets every file, and loads the page once more', async () => {
  visit((path, seen) =>
    path === '/assets/app.js' && seen === 0
      ? new Response('', { status: 429, headers: { 'retry-after': '3' } })
      : new Response('ok'),
  )
  fail('script')
  await vi.advanceTimersByTimeAsync(2_900)
  expect(repairing()).toBe(true)
  expect(reload).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(200)
  expect(reload).toHaveBeenCalledOnce()
  expect(asked.sort()).toEqual([
    '/assets/app.js',
    '/assets/app.js',
    '/assets/index.css',
    '/assets/index.js',
  ])
})

it('gives up on a server that stays away, after five tries', async () => {
  visit(() => new TypeError('Failed to fetch'))
  fail('script')
  await vi.runAllTimersAsync()
  expect(asked.filter((path) => path === '/assets/index.js')).toHaveLength(5)
  expect(repairing()).toBe(false)
  expect(reload).not.toHaveBeenCalled()
})

it('does not ask again for a file that is gone', async () => {
  visit(() => new Response('', { status: 404 }))
  fail('script')
  await vi.advanceTimersByTimeAsync(0)
  expect(asked.filter((path) => path === '/assets/index.js')).toHaveLength(1)
  expect(repairing()).toBe(false)
})

it('loads the page again at most twice in five minutes', async () => {
  for (let visits = 0; visits < 4; visits += 1) {
    visit(() => new Response('ok'))
    fail('script')
    await vi.advanceTimersByTimeAsync(0)
  }
  expect(reload).toHaveBeenCalledTimes(2)
  expect(repairing()).toBe(false)
  vi.setSystemTime(Date.now() + 5 * 60_000)
  visit(() => new Response('ok'))
  fail('script')
  await vi.advanceTimersByTimeAsync(0)
  expect(reload).toHaveBeenCalledTimes(3)
})

it('never loads the page again when it cannot count', async () => {
  vi.stubGlobal('sessionStorage', {
    getItem: () => {
      throw new Error('blocked')
    },
  })
  visit(() => new Response('ok'))
  fail('script')
  await vi.advanceTimersByTimeAsync(0)
  expect(reload).not.toHaveBeenCalled()
})

it('replaces a refused style in the page that runs', async () => {
  visit((_path, seen) => new Response('ok', { status: seen === 0 ? 503 : 200 }))
  const refused = document.querySelector('link[rel="stylesheet"]')
  fail('link[rel="stylesheet"]')
  await vi.advanceTimersByTimeAsync(1_000)
  expect(document.querySelector('link[rel="stylesheet"]')).not.toBe(refused)
  expect(document.querySelector('link[rel="stylesheet"]')?.getAttribute('href')).toBe(
    '/assets/index.css',
  )
  expect(reload).not.toHaveBeenCalled()
})
