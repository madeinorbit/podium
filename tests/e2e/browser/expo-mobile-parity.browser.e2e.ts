import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { harnessScratchRepo } from '../harness-env'
import { RELAY } from './_harness'
import { newTaskPrompt, newTaskReady } from './_new-task'
import { openPhoneTerminal, terminalText as screenText, serverCall } from './_phone-terminal'

test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Pixel Chromium proof',
)
test.setTimeout(180_000)

const ARTIFACTS = resolve(import.meta.dirname, '../../../.artifacts/POD-1066')

const IME_ARTIFACTS = resolve(import.meta.dirname, '../../../.artifacts/POD-1069')

async function eventCount(page: import('@playwright/test').Page): Promise<number> {
  const matches = Array.from((await screenText(page)).matchAll(/events=(\d+)/g))
  // The buffer can retain older Ink frames in scrollback; the final header is
  // current. Both mode logs each input once from raw and once from Ink.
  return Number(matches.at(-1)?.[1] ?? 0) / 2
}

async function setVisualViewportHeight(
  page: import('@playwright/test').Page,
  height: number,
): Promise<void> {
  await page.evaluate((nextHeight) => {
    const viewport = window.visualViewport
    if (!viewport) throw new Error('visualViewport is unavailable')
    Object.defineProperty(viewport, 'height', {
      configurable: true,
      value: nextHeight,
    })
    viewport.dispatchEvent(new Event('resize'))
  }, height)
}

test('Expo New Work, task agent creation, and full terminal keyboard work end to end', async ({
  page,
}) => {
  mkdirSync(ARTIFACTS, { recursive: true })
  mkdirSync(IME_ARTIFACTS, { recursive: true })

  // Chromium's headless build does not expose Web Speech. Supply the browser
  // contract so the real voice hook and its start/stop UI can be exercised.
  await page.addInitScript(() => {
    class SpeechRecognitionFake {
      lang = ''
      continuous = false
      interimResults = false
      onresult: ((event: unknown) => void) | null = null
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      start() {}
      stop() {
        this.onend?.()
      }
    }
    ;(
      globalThis as unknown as { SpeechRecognition: typeof SpeechRecognitionFake }
    ).SpeechRecognition = SpeechRecognitionFake
  })

  // The Work tab's plus opens New Task. File a task without an agent there, then
  // start one from the task itself, through the sheet a person uses.
  await page.goto(`/mobile/work?server=${RELAY}&e2e=1`)
  await page.getByRole('button', { name: 'New work', exact: true }).click({ timeout: 60_000 })
  await newTaskReady(page)
  const title = `Expo agent parity ${Date.now()}`
  await newTaskPrompt(page).fill(title)
  await page.screenshot({ path: resolve(ARTIFACTS, 'new-task.png'), fullPage: true })
  await page.getByRole('button', { name: 'Save to backlog', exact: true }).click()
  await expect(page).toHaveURL(/\/mobile\/issue\//, { timeout: 30_000 })
  const issueId = decodeURIComponent(new URL(page.url()).pathname.split('/issue/')[1] ?? '')
  expect(issueId).not.toBe('')
  // The phone remembers its project. Only the scratch repository always has
  // main. A detached lane checkout already has its own valid parent configured.
  const task = await page.request.get('/trpc/issues.get', {
    headers: TRPC_REQUEST_HEADERS,
    params: { input: JSON.stringify({ id: issueId }) },
  })
  expect(task.ok()).toBe(true)
  const { repoPath } = (await task.json()).result.data
  if (repoPath === harnessScratchRepo(Number(process.env.PORT ?? 8799))) {
    await serverCall(page, 'issues.update', { id: issueId, patch: { parentBranch: 'main' } })
  }
  await page.getByRole('button', { name: 'Start with agent', exact: true }).click()
  await page.screenshot({ path: resolve(ARTIFACTS, 'add-agent-to-task.png'), fullPage: true })
  await page.getByRole('button', { name: 'Start agent', exact: true }).click({ timeout: 30_000 })

  type TaskSession = {
    sessionId: string
    issueId?: string
    status: string
    spawnFailure?: string
  }
  let started: TaskSession | undefined
  await expect
    .poll(
      async () => {
        const rows = await serverCall<TaskSession[]>(page, 'sessions.list')
        started = rows.find((row) => row.issueId === issueId)
        // A failed start names its reason here instead of timing out unexplained.
        return started?.spawnFailure ?? started?.status
      },
      { timeout: 60_000 },
    )
    .toBe('live')
  const sessionId = (started as TaskSession | undefined)?.sessionId ?? ''

  // The real harness program in a real terminal. The controls below are
  // clicked, not invoked via APIs.
  await openPhoneTerminal(page, sessionId)

  const actions = page.locator('.mobile-terminal-keyboard .key-actions:visible')
  const toolbar = page.locator('.mobile-terminal-keyboard .toolbar:visible')
  await expect(actions.getByRole('button', { name: /Submit/ })).toBeVisible()
  await expect(actions.getByRole('button', { name: /Newline/ })).toBeVisible()
  await expect(actions.getByRole('button', { name: /Paste/ })).toBeVisible()
  await expect(actions.getByRole('button', { name: /Arrow keys/ })).toBeVisible()
  await expect(actions.getByRole('button', { name: /Voice input/ })).toBeVisible()
  for (const key of [
    'Ctrl',
    'Esc',
    'Tab',
    '⇧Tab',
    '^C',
    '^D',
    '^R',
    '^L',
    '^Z',
    '~',
    '/',
    '|',
    '-',
  ]) {
    await expect(toolbar.locator(`button[data-key="${key}"]`)).toBeAttached()
  }

  const mic = actions.getByRole('button', { name: /Voice input/ })
  await mic.click()
  await expect(actions.getByRole('button', { name: 'Stop voice input' })).toBeVisible()
  await actions.getByRole('button', { name: 'Stop voice input' }).click()

  let seen = ''
  await toolbar.locator('button[data-key="Esc"]').click()
  await expect
    .poll(async () => {
      seen += await screenText(page)
      return /Escape|Esc|\b1b\b/i.test(seen)
    })
    .toBe(true)

  await actions.getByRole('button', { name: /Submit/ }).click()
  await expect
    .poll(async () => {
      seen += await screenText(page)
      return /Enter|Return|\b0d\b/i.test(seen)
    })
    .toBe(true)

  await actions.getByRole('button', { name: /Newline/ }).click()
  await expect
    .poll(async () => {
      seen += await screenText(page)
      return /Alt\+Enter|1b 0d|Escape.*(?:Enter|Return)/i.test(seen)
    })
    .toBe(true)

  const dpad = actions.getByRole('button', { name: /Arrow keys/ })
  await expect(dpad).toHaveCSS('background-color', 'rgb(22, 22, 28)')
  await expect(dpad).toHaveCSS('border-color', 'rgb(46, 46, 56)')
  await expect(dpad.locator('.ask-g')).toHaveCount(4)
  for (const glyph of await dpad.locator('.ask-g').all()) {
    await expect(glyph).toHaveCSS('color', 'rgb(154, 154, 168)')
  }

  const dpadBox = await dpad.boundingBox()
  expect(dpadBox).not.toBeNull()
  expect(dpadBox?.width).toBeCloseTo(44, 0)
  expect(dpadBox?.height).toBeCloseTo(36, 0)
  if (!dpadBox) throw new Error('D-pad has no browser geometry')

  const originX = dpadBox.x + dpadBox.width / 2
  const originY = dpadBox.y + dpadBox.height / 2

  // A short drag remains in the precision zone: immediate emit, slow repeat.
  const nearStart = await eventCount(page)
  await page.mouse.move(originX, originY)
  await page.mouse.down()
  await page.mouse.move(originX + 18, originY, { steps: 4 })
  await page.waitForTimeout(1_250)
  await page.mouse.up()
  let nearRepeats = 0
  await expect
    .poll(async () => {
      nearRepeats = (await eventCount(page)) - nearStart
      return nearRepeats
    })
    .toBeGreaterThanOrEqual(3)
  expect(nearRepeats).toBeLessThanOrEqual(6)

  // The same gesture at the constrained screen edge accelerates toward the
  // historical ~15 cps edge-hold rate. Keep the pointer down for visual proof.
  const edgeStart = await eventCount(page)
  await page.mouse.move(originX, originY)
  await page.mouse.down()
  const viewportWidth = page.viewportSize()?.width ?? 393
  await page.mouse.move(Math.min(viewportWidth - 11, originX + 76), originY, { steps: 6 })
  const overlay = page.locator('.ask-float.visible')
  await expect(overlay).toBeVisible()
  await expect(overlay.locator('.ask-float-bubble')).toHaveCSS('border-color', 'rgb(42, 42, 52)')
  await expect(overlay.locator('.ask-float-bubble')).toHaveCSS('width', '68px')
  await expect(overlay.locator('.ask-float-bubble')).toHaveCSS('height', '68px')
  await page.waitForTimeout(1_250)
  await page.screenshot({
    path: resolve(ARTIFACTS, 'expo-terminal-dpad-drag.png'),
    fullPage: true,
  })
  await page.mouse.up()
  let edgeRepeats = 0
  await expect
    .poll(async () => {
      edgeRepeats = (await eventCount(page)) - edgeStart
      return edgeRepeats
    })
    .toBeGreaterThan(nearRepeats + 4)

  // Direction changes happen under one continuous finger drag after the
  // original 50 ms switch gate, rather than requiring separate taps.
  const switchStart = await eventCount(page)
  await page.mouse.move(originX, originY)
  await page.mouse.down()
  await page.mouse.move(originX + 42, originY, { steps: 3 })
  await page.mouse.move(originX, originY - 42, { steps: 3 })
  await page.waitForTimeout(70)
  await page.mouse.move(originX, originY - 44)
  await page.mouse.up()
  await expect.poll(async () => (await eventCount(page)) - switchStart).toBeGreaterThanOrEqual(2)
  await expect
    .poll(async () => {
      seen += await screenText(page)
      return /Right|1b 5b 43/i.test(seen) && /Up|1b 5b 41/i.test(seen)
    })
    .toBe(true)

  const pasteMarker = `expo-paste-${Date.now()}`
  await actions.getByRole('button', { name: /Paste/ }).click()
  const pasteTarget = page.getByRole('textbox', { name: 'Paste target' })
  await expect(pasteTarget).toBeVisible()
  await pasteTarget.evaluate((element, text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData }))
  }, pasteMarker)
  await expect
    .poll(async () => {
      seen += await screenText(page)
      return seen.includes(pasteMarker)
    })
    .toBe(true)

  // One-shot Ctrl remains armed through the click, transforms one soft-keyboard
  // letter, and automatically releases after the terminal receives it.
  const ctrl = toolbar.locator('button[data-key="Ctrl"]')
  await ctrl.click()
  await expect(ctrl).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.type('a')
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false')
  await expect
    .poll(async () => {
      seen += await screenText(page)
      return /Ctrl\+A|\b01\b/i.test(seen)
    })
    .toBe(true)

  // iOS keeps innerHeight at the layout viewport while the OS keyboard shrinks
  // visualViewport. The whole Expo root must follow that visible height so the
  // terminal refits and the accessory sits directly on top of the IME.
  const layoutHeight = await page.evaluate(() => window.innerHeight)
  const visibleHeight = layoutHeight - 340
  await setVisualViewportHeight(page, visibleHeight)

  const viewportRoot = page.locator('[data-mobile-visual-viewport-root]')
  await expect
    .poll(() =>
      viewportRoot.evaluate((element) => Math.round(element.getBoundingClientRect().height)),
    )
    .toBe(visibleHeight)
  await expect
    .poll(() => toolbar.evaluate((element) => Math.round(element.getBoundingClientRect().bottom)))
    .toBe(visibleHeight)
  const actionTop = await actions.evaluate((element) => element.getBoundingClientRect().top)
  await expect
    .poll(() =>
      page
        .locator('.xterm-screen:visible')
        .evaluate((element) => Math.round(element.getBoundingClientRect().bottom)),
    )
    .toBeLessThanOrEqual(Math.round(actionTop + 1))

  const viewport = page.viewportSize()
  if (!viewport) throw new Error('Pixel project has no viewport')
  await page.screenshot({
    path: resolve(IME_ARTIFACTS, 'expo-keyboard-above-ime.png'),
    clip: { x: 0, y: 0, width: viewport.width, height: visibleHeight },
  })

  await setVisualViewportHeight(page, layoutHeight)
  await expect
    .poll(() => toolbar.evaluate((element) => Math.round(element.getBoundingClientRect().bottom)))
    .toBe(layoutHeight)

  await page.screenshot({ path: resolve(ARTIFACTS, 'expo-terminal-keyboard.png'), fullPage: true })
})
