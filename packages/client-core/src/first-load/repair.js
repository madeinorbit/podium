/**
 * THE FIRST LOAD REPAIRS ITSELF (POD-9570). Both builds write this file into the
 * head of their page as an inline script: vite.config.ts for the desktop page,
 * patch-web-html.ts for the phone's. It runs before any code of the app, so it
 * is one plain script without imports.
 *
 * A proxy between the browser and the server can refuse a file (a Cloudflare quick
 * tunnel answers 429 above 200 requests at once) or cut it off. The app then never
 * starts, and the browser keeps a module that failed once as failed until the page
 * goes away. So: ask for the page's files again with pauses until all of them have
 * arrived, which also puts them into the browser's cache, and then load the page
 * once more.
 *
 * It ends always. A file is asked for at most five times, and the page is loaded
 * again at most twice in five minutes. A file that is gone, a server that stays
 * away and a browser that is offline end in the page's own "did not start" message,
 * which waits while `data-first-load` says `repairing`.
 */
;(() => {
  const KEY = 'podium.first-load-repair'
  const PAUSES = [1000, 2000, 4000, 8000]
  const LONGEST_PAUSE = 15000
  const MAX_RELOADS = 2
  const RELOAD_WINDOW = 5 * 60000
  const AT_ONCE = 4
  const page = document.documentElement

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /** True once the whole file is here; false when asking again cannot help. */
  const arrives = async (url) => {
    for (let attempt = 0; ; attempt += 1) {
      let wait = PAUSES[attempt]
      try {
        const response = await fetch(url, { credentials: 'same-origin' })
        if (response.ok) {
          await response.arrayBuffer()
          return true
        }
        if (response.status !== 408 && response.status !== 429 && response.status < 500)
          return false
        const seconds = Number(response.headers.get('retry-after'))
        if (wait !== undefined && seconds > 0) {
          wait = Math.max(wait, Math.min(seconds * 1000, LONGEST_PAUSE))
        }
      } catch {
        // Nothing answered, or the file was cut off.
      }
      if (wait === undefined || navigator.onLine === false) return false
      await pause(wait)
    }
  }

  const allArrive = async (urls) => {
    const queue = [...urls]
    let complete = true
    const work = async () => {
      while (complete && queue.length > 0) {
        if (!(await arrives(queue.shift()))) complete = false
      }
    }
    await Promise.all(Array.from({ length: AT_ONCE }, work))
    return complete
  }

  /** Without a count that outlives the page, loading it again could go on for ever. */
  const mayReload = () => {
    try {
      const now = Date.now()
      const recent = JSON.parse(sessionStorage.getItem(KEY) || '[]').filter(
        (at) => now - at < RELOAD_WINDOW,
      )
      if (recent.length >= MAX_RELOADS) return false
      sessionStorage.setItem(KEY, JSON.stringify([...recent, now]))
      return true
    } catch {
      return false
    }
  }

  const failedStyles = new Set()
  let scriptFailed = false

  const onError = (event) => {
    const element = event.target
    if (element instanceof HTMLScriptElement && element.src) scriptFailed = true
    else if (element instanceof HTMLLinkElement && element.rel === 'stylesheet') {
      failedStyles.add(element)
    }
  }

  const repair = async () => {
    // Later scripts and styles are the app's own, and it has its own recovery for them.
    window.removeEventListener('error', onError, true)
    if (scriptFailed) {
      page.dataset.firstLoad = 'repairing'
      const files = document.querySelectorAll(
        'script[src], link[rel="modulepreload"], link[rel="stylesheet"]',
      )
      const urls = new Set(Array.from(files, (file) => file.src || file.href))
      if ((await allArrive(urls)) && mayReload()) window.location.reload()
      else delete page.dataset.firstLoad
      return
    }
    // The app runs without a style. The browser asks again for a new link element.
    for (const link of failedStyles) {
      if (await arrives(link.href)) link.replaceWith(link.cloneNode())
    }
  }

  window.addEventListener('error', onError, true)
  // The browser has run or given up on every script of the page by then.
  document.addEventListener('DOMContentLoaded', () => void repair(), { once: true })
})()
