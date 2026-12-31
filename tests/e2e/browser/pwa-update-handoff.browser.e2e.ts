import { readFileSync, writeFileSync } from 'node:fs'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { expect, test } from '@playwright/test'
import { RELAY } from './_harness'

const OLD_VERSION = 'dev+pwa-old'
const NEW_VERSION = 'dev+pwa-new'

const WAITING_OPERATION = {
  id: 'op_pwa_handoff',
  kind: 'update',
  details: { target: { version: NEW_VERSION, channel: 'dev' } },
  state: 'waiting',
  createdBy: 'user',
  startedAt: Date.now() - 10_000,
  updatedAt: Date.now(),
  finishedAt: null,
  steps: [
    { id: 'prepare', title: 'Preparing the update', state: 'done' },
    { id: 'server', title: 'Updating your server', state: 'done' },
    { id: 'web', title: 'Serving the new app', state: 'done' },
  ],
  awaiting: [{ id: 'reload', surface: 'web', title: 'Reload this page' }],
  deferred: [],
  error: null,
}

const dist = new URL('../../../apps/web/dist/', import.meta.url)
const indexUrl = new URL('index.html', dist)
const swUrl = new URL('sw.js', dist)

type ServedFile = {
  url: URL
  bytes: Buffer
}

function servedFiles(url: URL): ServedFile[] {
  return [url, new URL(`${url.pathname}.br`, url), new URL(`${url.pathname}.gz`, url)].map(
    (candidate) => ({ url: candidate, bytes: readFileSync(candidate) }),
  )
}

function writeServed(url: URL, body: string): void {
  const bytes = Buffer.from(body)
  writeFileSync(url, bytes)
  writeFileSync(new URL(`${url.pathname}.br`, url), brotliCompressSync(bytes))
  writeFileSync(new URL(`${url.pathname}.gz`, url), gzipSync(bytes))
}

function indexBuild(source: string, version: string, marker: string): string {
  return source
    .replace(
      /<meta name="podium-version" content="[^"]+">/,
      `<meta name="podium-version" content="${version}">`,
    )
    .replace('<head>', `<head><meta name="pwa-handoff-build" content="${marker}">`)
}

function workerBuild(source: string, marker: string, activationDelayMs = 0): string {
  const withRevision = source.replace(
    /\{url:"index\.html",revision:"[^"]+"\}/,
    `{url:"index.html",revision:"pwa-handoff-${marker}"}`,
  )
  // The pre-repair worker waited for a message. The current build calls
  // skipWaiting immediately, so it cannot produce a parked old duplicate.
  // Keep the new worker's actual activation policy for the handoff.
  if (marker === 'old') {
    expect(withRevision).toContain('self.skipWaiting()')
    return withRevision.replace(
      'self.skipWaiting()',
      "self.addEventListener('message',e=>{if(e.data?.type==='SKIP_WAITING')self.skipWaiting()})",
    )
  }
  return `${withRevision}\n${
    activationDelayMs > 0
      ? `self.addEventListener('activate',event=>event.waitUntil(new Promise(resolve=>setTimeout(resolve,${activationDelayMs}))));`
      : ''
  }\n`
}

test('one Reload waits for the real replacement worker and opens the new shell', async ({
  page,
  browserName,
  isMobile,
}) => {
  test.skip(
    !['chromium', 'webkit'].includes(browserName) || isMobile,
    'This proof targets the desktop service-worker boundary.',
  )

  test.setTimeout(60_000)
  const originals = [...servedFiles(indexUrl), ...servedFiles(swUrl)]
  const originalIndex = originals.find(({ url }) => url.pathname.endsWith('/index.html'))!.bytes
  const originalWorker = originals.find(({ url }) => url.pathname.endsWith('/sw.js'))!.bytes

  writeServed(indexUrl, indexBuild(originalIndex.toString(), OLD_VERSION, 'old'))
  writeServed(swUrl, workerBuild(originalWorker.toString(), 'old'))

  // WebKit's service-worker-controlled requests bypass Playwright page routes.
  // Mock only the window's update metadata fetches, leaving worker script checks,
  // precache fetches, and document navigations on the real network boundary.
  await page.addInitScript(
    ({ version, operation }) => {
      const networkFetch = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href)
        if (url.pathname === '/version') {
          return Response.json({
            appVersion: version,
            target: { version, critical: false, artifacts: {} },
          })
        }
        const procedures = decodeURIComponent(url.pathname.split('/trpc/')[1] ?? '').split(',')
        if (
          !procedures.some((name) =>
            [
              'operations.active',
              'operations.history',
              'updates.fleet',
              'updates.proposal',
            ].includes(name),
          )
        )
          return networkFetch(input, init)
        const response = await networkFetch(input, init)
        const entries = await response.json()
        const finished =
          document.querySelector('meta[name="pwa-handoff-build"]')?.getAttribute('content') ===
          'new'
        return Response.json(
          procedures.map((name, index) => {
            const current = entries[index] ?? {}
            const withData = (data: unknown) => ({ result: { ...current.result, data } })
            if (name === 'operations.active') return withData(finished ? null : operation)
            if (name === 'operations.history') return withData([])
            if (name === 'updates.proposal') return withData(null)
            if (name === 'updates.fleet')
              return withData({
                total: 0,
                behind: 0,
                converging: 0,
                failed: 0,
                targetVersion: version,
                machines: [],
              })
            return current
          }),
          { status: response.status },
        )
      }
    },
    { version: NEW_VERSION, operation: WAITING_OPERATION },
  )

  try {
    await page.goto(`/?server=${RELAY}&e2e=1`)
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js')
      await navigator.serviceWorker.ready
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve) =>
          navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), {
            once: true,
          }),
        )
      }
    })
    await page.reload()
    expect(await page.locator('meta[name="pwa-handoff-build"]').getAttribute('content')).toBe('old')

    // A script-URL change deterministically installs byte-identical old worker
    // bytes in the same scope, reproducing WebKit's parked duplicate topology.
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js?parked-duplicate')
    })
    // WebKit can resolve register before exposing an installing worker. Wait
    // for the duplicate itself to park before changing the served bytes.
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const worker = (await navigator.serviceWorker.getRegistration())?.waiting
          return worker?.state === 'installed' && worker.scriptURL.endsWith('?parked-duplicate')
        }),
      )
      .toBe(true)
    writeServed(indexUrl, indexBuild(originalIndex.toString(), NEW_VERSION, 'new'))
    writeServed(swUrl, workerBuild(originalWorker.toString(), 'new', 4_000))

    const panel = page.getByRole('dialog', { name: 'Podium update' })
    const reload = panel.getByRole('button', { name: 'Reload', exact: true })
    await expect(reload).toBeVisible({ timeout: 30_000 })
    expect(
      await page.evaluate(async () => {
        return (await navigator.serviceWorker.getRegistration())?.waiting?.state ?? null
      }),
    ).toBe('installed')

    let navigations = 0
    // History API changes also emit framenavigated. Count full document loads.
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations += 1
    })
    const firstDocument = page.waitForResponse(
      (response) =>
        response.request().isNavigationRequest() && response.frame() === page.mainFrame(),
    )
    const navigated = page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame())
    await reload.click()
    const firstHtml = await (await firstDocument).text()
    expect(firstHtml).toContain('<meta name="pwa-handoff-build" content="new">')
    await navigated
    await page.waitForLoadState('domcontentloaded')

    // Read immediately after the FIRST navigation. A polling assertion could
    // accidentally pass after a second navigation and recreate the old guard
    // that could not go red.
    expect(await page.locator('meta[name="pwa-handoff-build"]').getAttribute('content')).toBe('new')
    expect(await page.locator('meta[name="podium-version"]').getAttribute('content')).toBe(
      NEW_VERSION,
    )
    await page.waitForTimeout(1_000)
    expect(navigations).toBe(1)
    await expect(panel).toHaveCount(0, { timeout: 30_000 })
    await expect(page.getByTestId('wire-skew-banner')).toHaveCount(0)
  } finally {
    await page
      .evaluate(async () => {
        for (const registration of await navigator.serviceWorker.getRegistrations()) {
          await registration.unregister()
        }
        for (const key of await caches.keys()) await caches.delete(key)
      })
      .catch(() => undefined)
    for (const { url, bytes } of originals) writeFileSync(url, bytes)
  }
})
