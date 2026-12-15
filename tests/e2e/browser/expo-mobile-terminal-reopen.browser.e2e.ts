import { readFile, writeFile } from 'node:fs/promises'
import { expect, type Page, test } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { TERMINAL_REOPEN_PROMPT, TERMINAL_REOPEN_READY } from '../terminal-reopen.fixture'
import { deferUpdateOffers, RELAY } from './_harness'

test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Phone Chromium terminal navigation',
)
test.use({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  ...(process.env.PODIUM_E2E_CHROMIUM_EXECUTABLE
    ? {
        launchOptions: { executablePath: process.env.PODIUM_E2E_CHROMIUM_EXECUTABLE },
      }
    : {}),
})
test.setTimeout(240_000)

async function rpc<T>(page: Page, path: string, input?: unknown): Promise<T> {
  const http = RELAY.replace(/^ws/, 'http')
  const response =
    input === undefined
      ? await page.request.get(`${http}/trpc/${path}`, { headers: TRPC_REQUEST_HEADERS })
      : await page.request.post(`${http}/trpc/${path}`, { data: input })
  expect(response.ok(), await response.text()).toBe(true)
  return ((await response.json()) as { result: { data: T } }).result.data
}

/** Optional synthetic population, served through the existing collection
 * fixture binder. Real session rows and terminal sockets remain on the relay. */
async function bindTerminalPopulation(page: Page): Promise<void> {
  const path = process.env.PODIUM_E2E_TERMINAL_ROWS_FIXTURE
  if (!path) return
  const fixedNow = Number(process.env.PODIUM_E2E_TERMINAL_FIXTURE_NOW)
  if (!Number.isFinite(fixedNow)) throw new Error('Terminal row fixture needs its fixed clock')
  const [{ collectionFixture }, { augmentAnswer }, model] = await Promise.all([
    import('../../../apps/web/harness/collection-fixture'),
    import('../../../apps/web/harness/staged-bootstrap.mjs'),
    import('@podium/model'),
  ])
  const { memberId } = await (
    await page.request.get(`${RELAY.replace(/^ws/, 'http')}/auth/status`)
  ).json()
  if (!memberId) throw new Error('Missing fixture principal')
  const rows = (
    JSON.parse(await readFile(path, 'utf8')) as {
      entity: string
      entityId: string
      value: Record<string, unknown>
    }[]
  ).map((row) => {
    const value = { ...row.value }
    if (row.entity === 'issueUserState' || row.entity === 'sessionUserState')
      value.userId = memberId
    return {
      ...row,
      value,
      entityId:
        row.entity === 'issueUserState'
          ? model.issueUserStateRowId(
              model.asUserId(memberId),
              model.asIssueId(value.entityId as string),
            )
          : row.entity === 'sessionUserState'
            ? model.sessionUserStateRowId(
                model.asUserId(memberId),
                model.asSessionId(value.sessionId as string),
              )
            : row.entityId,
    }
  })
  const fixtures = new Map<number, ReturnType<typeof collectionFixture>>()
  let recentDays = 7
  for (const bootstrap of [true, false]) {
    await page.route(bootstrap ? '**/sync/bootstrap*' : '**/sync/collections', async (route) => {
      const response = await route.fetch()
      if (!response.ok()) return route.fulfill({ response })
      const records = (await response.text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const first = records[0]
      if (bootstrap) {
        if (first?.type !== 'syncMeta' || first.mode !== 'snapshot' || !first.policy)
          return route.fulfill({ response })
        recentDays = first.policy.recentDays
      }
      const requested = bootstrap
        ? JSON.parse(new URL(route.request().url()).searchParams.get('view') ?? '[]')
        : route.request().postDataJSON().instances
      let fixture = fixtures.get(recentDays)
      if (!fixture) {
        fixture = collectionFixture(rows, fixedNow, recentDays)
        fixtures.set(recentDays, fixture)
      }
      const prepared = augmentAnswer(records, fixture, requested)
      const headers: Record<string, string> = {
        ...response.headers(),
        'content-type': 'application/x-ndjson',
      }
      for (const key of ['content-length', 'content-encoding', 'transfer-encoding'])
        delete headers[key]
      await route.fulfill({ status: response.status(), headers, body: prepared.body })
    })
  }
  await page.addInitScript((now) => {
    const start = performance.now()
    Date.now = () => now + Math.floor(performance.now() - start)
  }, fixedNow)
  console.log('Terminal synthetic population rows:', rows.length)
}

test('mission actions reopen the same live terminal with its input and picture', async ({
  page,
}, info) => {
  const repos = await rpc<string[]>(page, 'repos.list')
  const cwd = repos.find((repo) => repo.includes('zz-podium-e2e-repo-')) ?? repos[0]
  if (!cwd) throw new Error('Missing isolated test repository')
  const issue = await rpc<{ id: string }>(page, 'issues.create', {
    repoPath: cwd,
    title: 'Phone terminal reopen proof',
    startNow: false,
  })
  const missionSize = Number(process.env.PODIUM_E2E_TERMINAL_MISSION_SIZE ?? 1)
  if (!Number.isInteger(missionSize) || missionSize < 1 || missionSize > 2_000)
    throw new Error('Terminal mission size must be an integer from 1 to 2000')
  for (let start = 1; start < missionSize; start += 16) {
    await Promise.all(
      Array.from({ length: Math.min(16, missionSize - start) }, async (_, offset) => {
        const index = start + offset
        await rpc<{ id: string }>(page, 'issues.create', {
          repoPath: cwd,
          parentId: issue.id,
          title: `Terminal history task ${index}`,
          startNow: false,
        })
      }),
    )
  }
  console.log('Terminal mission size:', missionSize)
  const historyScroll = process.env.PODIUM_E2E_TERMINAL_HISTORY === '1'
  const session = await rpc<{ sessionId: string }>(page, 'sessions.create', {
    cwd,
    issueId: issue.id,
    agentKind: 'codex',
    requestedDriverId: 'generic-pty',
    title: 'Phone terminal reopen proof',
    initialPrompt: TERMINAL_REOPEN_PROMPT,
  })
  await expect
    .poll(
      async () =>
        (await rpc<{ sessionId: string; status: string }[]>(page, 'sessions.list')).find(
          (row) => row.sessionId === session.sessionId,
        )?.status,
      { timeout: 60_000 },
    )
    .toBe('live')

  const errors: string[] = []
  const frames: { visit: number; bytes: number }[] = []
  let activeVisit = 0
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/client') return
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') {
        frames.push({ visit: activeVisit, bytes: payload.byteLength })
        return
      }
      const message = JSON.parse(payload) as { type?: string }
      if (message.type === 'outputFrame') frames.push({ visit: activeVisit, bytes: payload.length })
    })
  })
  console.log('Phone terminal browser:', page.context().browser()?.version())
  await deferUpdateOffers(page)
  await bindTerminalPopulation(page)
  await page.goto(`/mobile/work?server=${RELAY}&e2e=1`)
  await page.getByRole('tab', { name: 'Work', exact: true }).waitFor({ timeout: 60_000 })
  console.log('Terminal proof: phone Work ready')
  await page.evaluate((id) => {
    const hook = (window as unknown as { __podiumPhoneRouter?: { push(href: string): void } })
      .__podiumPhoneRouter
    if (!hook) throw new Error('Missing phone router hook')
    hook.push(`/mission/${id}`)
  }, issue.id)

  for (let visit = 1; visit <= 3; visit++) {
    console.log(`Terminal proof: phone visit ${visit}`)
    activeVisit = visit
    await page
      .getByRole('button', { name: 'Mission actions', exact: true })
      .click({ timeout: 30_000 })
    const openedAt = performance.now()
    const remaining = () =>
      Math.max(1, (visit > 1 ? 5_500 : 30_000) - (performance.now() - openedAt))
    let inputReadyMs: number | undefined
    let pictureReadyMs: number | undefined
    let scroll: { before: number; after: number; maximum: number } | undefined
    await page
      .getByRole('button', { name: 'Open Native CLI', exact: true })
      .click({ timeout: remaining() })
    try {
      await expect(page).toHaveURL(new RegExp(`/session/${session.sessionId}/terminal`), {
        timeout: remaining(),
      })
      await expect(page.getByRole('textbox', { name: 'Terminal input', exact: true })).toHaveCount(
        1,
        { timeout: remaining() },
      )
      inputReadyMs = performance.now() - openedAt
      // The scrolling phone uses xterm's DOM renderer. Read the actual painted
      // rows: route pushes need not retain the opt-in terminal test query.
      await expect(page.locator('.xterm-rows:visible')).toContainText(TERMINAL_REOPEN_READY, {
        timeout: remaining(),
      })
      pictureReadyMs = performance.now() - openedAt
      if (visit > 1) {
        expect(pictureReadyMs).toBeLessThan(5_500)
        await page.waitForTimeout(Math.max(0, 5_500 - pictureReadyMs))
      }
      await expect(page.getByText(/^Codex · In control/)).toBeVisible()
      await expect(page.getByRole('textbox', { name: 'Terminal input', exact: true })).toHaveCount(
        1,
      )
      await expect(page.locator('.xterm-rows:visible')).toContainText(TERMINAL_REOPEN_READY)
      expect(
        Math.max(0, ...frames.filter((frame) => frame.visit === visit).map((frame) => frame.bytes)),
      ).toBeGreaterThan((historyScroll ? 512 : 1024) * 1024)
      if (visit === 1) {
        const terminalViewport = page.locator('.xterm-viewport')
        const before = await terminalViewport.evaluate((el) => ({
          top: el.scrollTop,
          maximum: el.scrollHeight - el.clientHeight,
        }))
        if (historyScroll) expect(before.maximum).toBeGreaterThan(100)
        const box = await page.locator('[data-terminal-crop-viewport]').boundingBox()
        if (!box) throw new Error('Missing terminal viewport')
        const cdp = await page.context().newCDPSession(page)
        const x = box.x + box.width / 2
        const y = box.y + Math.min(box.height / 2, 300)
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x, y }],
        })
        for (const distance of [20, 40, 60, 80, 100]) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x, y: y + distance }],
          })
          await page.waitForTimeout(16)
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await cdp.detach()
        if (historyScroll) {
          await expect
            .poll(() => terminalViewport.evaluate((el) => el.scrollTop))
            .toBeLessThan(before.top)
        }
        scroll = {
          before: before.top,
          after: await terminalViewport.evaluate((el) => el.scrollTop),
          maximum: before.maximum,
        }
      }
    } finally {
      const evidence = await page.evaluate(() => ({
        dpr: window.devicePixelRatio,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        inputNodes: document.querySelectorAll('textarea.xterm-helper-textarea').length,
        text: document.querySelector('.xterm-rows')?.textContent,
        diagnostics: (
          window as unknown as {
            __podiumTerminalDiagnostics?: { snapshot(): unknown }
          }
        ).__podiumTerminalDiagnostics?.snapshot(),
      }))
      const body = JSON.stringify(
        { ...evidence, frames, errors, historyScroll, inputReadyMs, pictureReadyMs, scroll },
        null,
        2,
      )
      await writeFile(info.outputPath(`visit-${visit}.json`), body)
      await info.attach(`visit-${visit}`, { body, contentType: 'application/json' })
      await page.screenshot({ path: info.outputPath(`phone-terminal-visit-${visit}.png`) })
    }
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/mobile/mission/${issue.id}(?:\\?|$)`))
    await expect(page.getByRole('button', { name: 'Mission actions', exact: true })).toBeVisible()
  }
  expect(errors).toEqual([])
})
