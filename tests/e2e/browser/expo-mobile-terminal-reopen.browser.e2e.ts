import { writeFile } from 'node:fs/promises'
import { devices, expect, type Page, test } from '@playwright/test'
import { TERMINAL_REOPEN_PROMPT, TERMINAL_REOPEN_READY } from '../terminal-reopen.fixture'
import { podium, RELAY } from './_harness'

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
      ? await page.request.get(`${http}/trpc/${path}`)
      : await page.request.post(`${http}/trpc/${path}`, { data: input })
  expect(response.ok(), await response.text()).toBe(true)
  return ((await response.json()) as { result: { data: T } }).result.data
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
  const browser = page.context().browser()
  if (!browser) throw new Error('Missing phone browser')
  const desktopContext = await browser.newContext({
    ...devices['Desktop Chrome'],
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 2,
    baseURL: RELAY.replace(/^ws/, 'http'),
  })
  try {
    const desktop = await desktopContext.newPage()
    await desktop.addInitScript(() => localStorage.setItem('podium.panelModeDefault', 'native'))
    await desktop.goto(
      `/workspace?wt=${encodeURIComponent(cwd)}&pane=${session.sessionId}&server=${RELAY}&e2e=1&desktop=1`,
    )
    await expect
      .poll(() => podium.screen(desktop), { timeout: 30_000 })
      .toContain(TERMINAL_REOPEN_READY)
    console.log('Terminal proof: desktop native ready')
    await desktop.getByTestId('mode-chat').click()
    await expect(desktop.locator('.xterm')).toHaveCount(1)
    await expect(desktop.getByTestId('terminal-surface')).toBeHidden()
    console.log('Terminal proof: desktop CLI retained in Chat')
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
      await page.getByRole('button', { name: 'Open Native CLI', exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/session/${session.sessionId}/terminal`))
      try {
        // The scrolling phone uses xterm's DOM renderer. Read the actual painted
        // rows: route pushes need not retain the opt-in terminal test query.
        await expect(page.locator('.xterm-rows:visible')).toContainText(TERMINAL_REOPEN_READY, {
          timeout: 30_000,
        })
        if (visit > 1) await page.waitForTimeout(5_500)
        await expect(page.getByText(/^Codex · In control/)).toBeVisible()
        await expect(
          page.getByRole('textbox', { name: 'Terminal input', exact: true }),
        ).toHaveCount(1)
        await expect(page.locator('.xterm-rows:visible')).toContainText(TERMINAL_REOPEN_READY)
        expect(
          Math.max(
            0,
            ...frames.filter((frame) => frame.visit === visit).map((frame) => frame.bytes),
          ),
        ).toBeGreaterThan(1024 * 1024)
        if (visit === 1) {
          const box = await page.locator('[data-terminal-crop-viewport]').boundingBox()
          if (!box) throw new Error('Missing terminal viewport')
          const cdp = await page.context().newCDPSession(page)
          const x = box.x + box.width / 2
          const y = box.y + Math.min(box.height / 2, 300)
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x, y }],
          })
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x, y: y + 100 }],
          })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await cdp.detach()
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
        const body = JSON.stringify({ ...evidence, frames, errors }, null, 2)
        await writeFile(info.outputPath(`visit-${visit}.json`), body)
        await info.attach(`visit-${visit}`, { body, contentType: 'application/json' })
        await page.screenshot({ path: info.outputPath(`phone-terminal-visit-${visit}.png`) })
      }
      await page.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/mobile/mission/${issue.id}(?:\\?|$)`))
      await expect(page.getByRole('button', { name: 'Mission actions', exact: true })).toBeVisible()
      await expect(page.locator('textarea.xterm-helper-textarea')).toHaveCount(0, {
        timeout: 10_000,
      })
    }
    expect(errors).toEqual([])
  } finally {
    await desktopContext.close()
  }
})
