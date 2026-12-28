/** A real browser's phone errors and unload fetches must reach the real API's files. */
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { startCoreTestCluster } from './test-support/core-test-cluster'

type ProbeWindow = Window & {
  phoneLoggingProbe: {
    ready: boolean
    renderError(): void
    fillBuffer(): void
    reload(reason: string): void
    imageSize(
      uri: string,
      headers?: Record<string, string>,
    ): Promise<{ width: number; height: number }>
  }
}

async function until(check: () => boolean, what: string) {
  const end = Date.now() + 15_000
  while (!check()) {
    if (Date.now() > end) throw new Error(`waiting for ${what}`)
    await Bun.sleep(50)
  }
}

test('phone browser records boots, global errors, render errors, reloads and process loss on disk', async () => {
  const root = resolve(import.meta.dir, '../../..')
  const mobile = createRequire(join(root, 'apps/mobile/package.json'))
  const built = await Bun.build({
    entrypoints: [join(root, 'apps/mobile/harness/crash-logging.tsx')],
    target: 'browser',
    conditions: ['@podium/source'],
    plugins: [
      {
        name: 'phone-web-platform',
        setup(builder) {
          // The error page's button reaches the haptics module, whose native half no browser
          // bundle resolves; every phone harness stubs it.
          builder.onResolve({ filter: /^expo-haptics$/ }, () => ({
            path: join(root, 'apps/mobile/harness/expo-haptics-stub.ts'),
          }))
          builder.onResolve(
            { filter: /^(react-native|react|react\/jsx-runtime|react-dom\/client)$/ },
            (args) => ({
              path: mobile.resolve(args.path === 'react-native' ? 'react-native-web' : args.path),
            }),
          )
        },
      },
    ],
  })
  if (!built.success) throw new AggregateError(built.logs, 'phone proof bundle')
  const output = built.outputs[0]
  if (!output) throw new Error('phone proof emitted no bundle')
  const bundle = await output.text()
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    selfHosted: true,
    roles: { 0: 'api' },
    env: { 0: { PODIUM_DEVELOPMENT: '1' } },
  })
  const route = cluster.route(0)
  const logDir = (await cluster.workspace(0, { op: 'logDir' })) as string
  const entries = () => {
    const clientDir = join(logDir, 'clients')
    if (!existsSync(clientDir)) return [] as Record<string, unknown>[]
    const files = readdirSync(clientDir, { recursive: true }).filter((p) =>
      String(p).endsWith('mobile.ndjson'),
    )
    return files.flatMap((p) =>
      readFileSync(join(clientDir, String(p)), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    )
  }
  const has = (text: string) => entries().some((entry) => JSON.stringify(entry).includes(text))
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/probe.js')
        return new Response(bundle, { headers: { 'content-type': 'text/javascript' } })
      if (url.pathname.startsWith('/trpc/')) {
        // Keep the full crash snapshot in flight while the final log handoff
        // runs. Two keepalive requests of this size exceed the shared quota.
        if (url.pathname === '/trpc/logs.crash') await Bun.sleep(250)
        const headers = new Headers(request.headers)
        for (const [key, value] of Object.entries(route.clientHeaders)) headers.set(key, value)
        return fetch(new URL(url.pathname + url.search, route.httpUrl), {
          method: request.method,
          headers,
          body: await request.arrayBuffer(),
        })
      }
      return new Response(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="podium-version" content="phone-proof"><style>html,body,#root{margin:0;height:100%;background:#16171a}#root{display:flex;flex-direction:column}</style><div id="root"></div><script src="/probe.js"></script>',
        { headers: { 'content-type': 'text/html' } },
      )
    },
  })
  const browser = await chromium
    .launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    })
    .catch(async (error) => {
      await proxy.stop(true)
      await cluster.close()
      throw error
    })
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
    })
    let page = await context.newPage()
    const url = `http://127.0.0.1:${proxy.port}/mobile`
    const ready = () =>
      page.waitForFunction(
        () =>
          (window as never as { phoneLoggingProbe?: { ready: boolean } }).phoneLoggingProbe?.ready,
      )
    await page.goto(url)
    await ready()
    await until(
      () => has('page boot') && has('log capture installed'),
      'boot and capture installation',
    )
    await page.evaluate(() => {
      ;(window as unknown as ProbeWindow).phoneLoggingProbe.fillBuffer()
      setTimeout(() => {
        throw new Error('phone-global-probe')
      }, 0)
    })
    await until(
      () => has('phone-global-probe') && has('window.onerror'),
      'browser error with stack',
    )
    await page.evaluate(() => {
      void Promise.reject(new Error('phone-rejection-probe'))
    })
    await until(
      () => has('phone-rejection-probe') && has('unhandledrejection'),
      'unhandled rejection',
    )
    await page.evaluate(() => (window as unknown as ProbeWindow).phoneLoggingProbe.renderError())
    await until(
      () => has('phone-render-probe') && has('react-error-boundary') && has('componentStack'),
      'React boundary with component stack',
    )
    if (process.env.PODIUM_PHONE_PROOF_SHOT)
      await page.screenshot({ path: process.env.PODIUM_PHONE_PROOF_SHOT })
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load' }),
      page.evaluate(() => (window as unknown as ProbeWindow).phoneLoggingProbe.reload('phone-explicit-probe')),
    ])
    await ready()
    await until(
      () => has('phone-explicit-probe') && has('previousPage') && has('endedCleanly'),
      'reload reason and previous page',
    )
    const beforeKill = entries().filter((entry) => entry.msg === 'page boot').length
    const cdp = await context.newCDPSession(page)
    const crashed = page.waitForEvent('crash')
    void cdp.send('Page.crash').catch(() => {})
    await crashed
    await page.close()
    page = await context.newPage()
    await page.goto(url)
    await ready()
    await until(
      () => entries().filter((entry) => entry.msg === 'page boot').length > beforeKill,
      'boot after renderer loss',
    )
    const boot = entries()
      .filter((entry) => entry.msg === 'page boot')
      .at(-1)
    expect(JSON.stringify(boot)).toContain('"endedCleanly":false')
    expect(JSON.stringify(boot)).toContain('memory')
    const size = await page.evaluate(async () =>
      (window as unknown as ProbeWindow).phoneLoggingProbe.imageSize(
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
        { Authorization: 'Bearer fixture' },
      ),
    )
    expect(size).toEqual({ width: 1, height: 1 })
    for (const marker of ['phone-global-probe', 'phone-rejection-probe', 'phone-render-probe']) {
      const error = entries().find(
        (entry) => entry.ns === 'mobile:crash' && JSON.stringify(entry).includes(marker),
      )
      expect(JSON.stringify(error)).toContain('stack')
    }
    console.log(
      'PHONE LOG PROOF:',
      entries()
        .filter((entry) =>
          ['mobile:boot', 'mobile:page', 'mobile:crash', 'mobile:reload'].includes(
            String(entry.ns),
          ),
        )
        .map((entry) => ({ ns: entry.ns, msg: entry.msg })),
    )
    await context.close()
  } finally {
    await browser.close()
    await proxy.stop(true)
    await cluster.close()
  }
}, 120_000)
