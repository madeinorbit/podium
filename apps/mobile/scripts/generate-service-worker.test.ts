// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { generatePhoneServiceWorker, takeOverRefusedBuild } from './generate-service-worker'

/**
 * The phone's worker (POD-7179), generated over a small export shaped like
 * Metro's: the page, a hashed entry chunk, a package font under a dot directory
 * inside `node_modules`, and the files that must stay out of the precache.
 */
const FONT = 'assets/__node_modules/.bun/geist@0.4.2/node_modules/geist/Geist.0123456789abcdef.ttf'
const IMAGE = 'assets/node_modules/expo-router/assets/arrow_down.0123456789abcdef.png'

let dist: string
let sw: string

function put(path: string, body: string): void {
  mkdirSync(dirname(join(dist, path)), { recursive: true })
  writeFileSync(join(dist, path), body)
}

beforeAll(async () => {
  dist = mkdtempSync(join(tmpdir(), 'podium-phone-sw-'))
  put(
    'index.html',
    '<!doctype html><title>Podium</title><script src="/mobile/_expo/static/js/web/entry-0123456789abcdef.js"></script>',
  )
  put('_expo/static/js/web/entry-0123456789abcdef.js', 'console.log("entry")')
  put('_expo/static/css/xterm-0123456789abcdef.css', 'body{}')
  put(FONT, 'font')
  put(IMAGE, 'image')
  put('manifest.webmanifest', '{"start_url":"/mobile"}')
  put('podium-build.json', '{"appVersion":"0.1.0"}')
  put('index.html.br', 'compressed')
  await generatePhoneServiceWorker(dist)
  sw = readFileSync(join(dist, 'sw.js'), 'utf8')
}, 120_000)

afterAll(() => rmSync(dist, { recursive: true, force: true }))

describe('the phone service worker', () => {
  it('precaches the page, its chunks, styles and package assets, dot directories too', () => {
    expect(sw).toContain('url:"index.html"')
    expect(sw).toContain('_expo/static/js/web/entry-0123456789abcdef.js')
    expect(sw).toContain('_expo/static/css/xterm-0123456789abcdef.css')
    expect(sw).toContain(`url:"${FONT}"`)
    expect(sw).toContain(`url:"${IMAGE}"`)
    expect(sw).toContain('manifest.webmanifest')
  })

  // Without one Chromium now and then fails to hand the file to the page [POD-9221].
  it('gives every precached file a revision', () => {
    expect(sw).not.toContain('revision:null')
  })

  it('never precaches the build stamp, or compressed copies', () => {
    expect(sw).not.toContain('podium-build.json')
    expect(sw).not.toContain('.br"')
  })

  it('asks the network for every /mobile page, with the precached one behind it', () => {
    expect(sw).toMatch(/fallbackURL:\s*"\/mobile\/index\.html"/)
    expect(sw).toContain(String.raw`/^\/mobile(\/|\?|$)/`)
    // Workbox's own page answers never ask the network [POD-9395].
    expect(sw).not.toContain('NavigationRoute(')
    expect(sw).toMatch(/directoryIndex:\s*null/)
  })

  it('waits for the handshake: it takes over on SKIP_WAITING, not by itself', () => {
    // One is the message handler's, the other replaces a build the server refuses (below).
    expect(sw.match(/self\.skipWaiting\(\)/g)).toHaveLength(2)
    expect(sw.startsWith(takeOverRefusedBuild())).toBe(true)
    expect(sw).toMatch(/"SKIP_WAITING"===\w+\.data\.type&&self\.skipWaiting\(\)/)
    expect(sw).toContain('self.clients.claim()')
  })

  it('is one self-contained file with no source map', () => {
    expect(sw).not.toContain('importScripts(')
    expect(sw).not.toContain('sourceMappingURL')
  })

  // scripts/write-web-build-stamp.ts rewrites exactly this entry's revision
  // (SW_INDEX_PRECACHE_ENTRY), and throws on any count but one. That module
  // does not load under this lane's resolution, so its shape is checked here.
  it('has the one index.html entry the build stamp rewrites', () => {
    expect(sw.match(/\{url:"index\.html",revision:"[0-9a-f]{32}"\}/g)).toHaveLength(1)
  })
})

describe('a build the server refuses (POD-9582, POD-9592)', () => {
  /** One browser: its Cache Storage outlives the workers that install into it. */
  function browser() {
    const notes = new Map<string, string>()
    const cache = {
      match: async (key: string) =>
        notes.has(key) ? { text: async () => notes.get(key) } : undefined,
      put: async (key: string, response: Response) => {
        notes.set(key, await response.text())
      },
    }
    const run = async (type: 'install' | 'activate', script: string, active: boolean) => {
      const handlers: Record<string, (event: unknown) => void> = {}
      let skipped = false
      const self = {
        registration: { active: active ? {} : null },
        addEventListener: (name: string, handler: (event: unknown) => void) => {
          handlers[name] = handler
        },
        skipWaiting: async () => {
          skipped = true
        },
      }
      new Function('self', 'caches', script)(self, { open: async () => cache })
      const work: Promise<unknown>[] = []
      handlers[type]?.({ waitUntil: (promise: Promise<unknown>) => work.push(promise) })
      await Promise.all(work)
      return skipped
    }
    return run
  }

  it('waits on the first install, and beside a build the server still takes', async () => {
    const run = browser()
    expect(await run('install', takeOverRefusedBuild(9, 9), false)).toBe(false)
    await run('activate', takeOverRefusedBuild(9, 9), false)
    expect(await run('install', takeOverRefusedBuild(9, 9), true)).toBe(false)
    expect(await run('install', takeOverRefusedBuild(10, 9), true)).toBe(false)
  })

  it('replaces a build below the floor, and one from before the note', async () => {
    const run = browser()
    expect(await run('install', takeOverRefusedBuild(9, 9), true)).toBe(true)
    await run('activate', takeOverRefusedBuild(9, 9), true)
    expect(await run('install', takeOverRefusedBuild(11, 10), true)).toBe(true)
  })
})
