/**
 * A SELF-HOSTED SERVER KEEPS ITS OFFLINE START (POD-9215). Its addresses name no workspace, so the
 * web site opens the one it holds. The server is the e2e harness; the browser is real, and the
 * server is stopped, not the browser's network.
 *
 *   bun --conditions=@podium/source scripts/hosted-move-rig/self-hosted-offline.ts
 *     needs `bun run build` first (the built site of this checkout)
 *     ENGINES   webkit,chromium     OUT   screenshots
 *     PODIUM_WEBKIT_EXECUTABLE   a WebKit launcher, where the host lacks its libraries
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium, type Page, webkit } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from '../../apps/server/src/router'
import { loginTestClient } from '../../apps/server/src/test-support/client-auth'

const HERE = resolve(import.meta.dir, '../..')
const PORT = Number(process.env.PORT ?? 8941)
const ORIGIN = `http://localhost:${PORT}`
const OUT = resolve(process.env.OUT ?? join(HERE, '.self-hosted-offline'))
const PASSWORD = 'self-hosted-offline-rig'
mkdirSync(OUT, { recursive: true })
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
async function until(what: string, ms: number, probe: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await probe().catch(() => false)) return
    await sleep(200)
  }
  throw new Error(`timed out: ${what}`)
}
const text = (page: Page) => page.evaluate(() => document.body?.innerText ?? '')

const server = spawn('bun', ['--conditions=@podium/source', 'tests/e2e/serve-harness.ts'], {
  cwd: HERE,
  env: {
    ...process.env,
    PORT: String(PORT),
    PODIUM_PASSWORD: PASSWORD,
    PODIUM_DEVELOPMENT: '1',
    PODIUM_UPDATE_CHANNEL: 'edge',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
  detached: true,
})
let failed = 0
try {
  await until('the server answers', 120_000, async () => (await fetch(`${ORIGIN}/readiness`)).ok)
  const login = await loginTestClient({ origin: ORIGIN, password: PASSWORD })
  const client = createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `${ORIGIN}/trpc`,
        headers: { ...TRPC_REQUEST_HEADERS, cookie: login.cookieHeader, origin: ORIGIN },
      }),
    ],
  })
  const title = 'Task of my own server'
  let repos: string[] = []
  await until('the server lists its repositories', 60_000, async () => {
    repos = (await client.repos.list.query()) as string[]
    return repos.length > 0
  })
  const repoPath = repos.find((path) => path.includes('zz-podium-e2e-repo')) ?? repos[0]
  const made = (await client.issues.create.mutate({
    ...{ title, repoPath, startNow: false },
  } as never)) as { id: string }
  await client.issues.update.mutate({ id: made.id, patch: { stage: 'in_progress' } } as never)

  const open = await Promise.all(
    (process.env.ENGINES ?? 'webkit,chromium').split(',').map(async (engine) => {
      const executablePath = process.env.PODIUM_WEBKIT_EXECUTABLE
      const browser =
        engine === 'webkit'
          ? await webkit.launch(executablePath ? { executablePath } : {})
          : await chromium.launch({ args: ['--no-sandbox'] })
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
      await context.addCookies([
        { name: login.cookieName, value: login.cookieValue, url: ORIGIN, httpOnly: true },
      ])
      const page = await context.newPage()
      await page.goto(`${ORIGIN}/workspace`)
      await until(`${engine} shows the task`, 60_000, async () => (await text(page)).includes(title))
      await until(`${engine} saved the site`, 60_000, () =>
        page.evaluate(
          async () =>
            navigator.serviceWorker.controller?.state === 'activated' &&
            (await caches.match('/index.html', { ignoreSearch: true })) !== undefined,
        ),
      )
      // It stays open: WebKit drops a temporary browser's saved site with its last page.
      await sleep(2_000)
      return { engine, context, browser }
    }),
  )
  process.kill(-server.pid!, 'SIGTERM')
  await until('the server is gone', 30_000, () =>
    fetch(`${ORIGIN}/readiness`).then(
      () => false,
      () => true,
    ),
  )
  await Promise.all(
    open.map(async ({ engine, context, browser }) => {
      for (const path of ['/workspace', '/issues']) {
        const page = await context.newPage()
        const from = Date.now()
        const result = await page
          .goto(ORIGIN + path)
          .then(() => until('the task', 25_000, async () => (await text(page)).includes(title)))
          .then(
            () => 'PASS',
            (error: Error) => `FAIL ${error.message}`,
          )
        if (result !== 'PASS') failed++
        await page.screenshot({ path: join(OUT, `${engine}${path.replace('/', '-')}.png`) })
        console.log(`${result} ${engine} self-hosted offline ${path} ${Date.now() - from} ms`)
        await page.close()
      }
      await browser.close()
    }),
  )
} finally {
  try {
    process.kill(-server.pid!, 'SIGKILL')
  } catch {
    // Already gone.
  }
}
process.exit(failed ? 1 : 0)
