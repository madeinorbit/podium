import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { startNewTask } from './_new-task'
import { openPhoneTerminal } from './_phone-terminal'

test.skip(({ isMobile }) => !isMobile, 'mobile browser proof')
test.setTimeout(180_000)

const ARTIFACTS = resolve(import.meta.dirname, '../../../.artifacts/POD-1149')
const VIEWPORT_ARTIFACTS = resolve(import.meta.dirname, '../../../.artifacts/POD-425')

test('Expo native agent view keeps rapid TUI redraws legible', async ({ page }) => {
  mkdirSync(ARTIFACTS, { recursive: true })

  await openPhoneTerminal(page, await startNewTask(page, 'Terminal rendering proof'))

  // A grid that scrolls inside the page is drawn in the DOM: xterm's canvas does
  // not repaint what such a scroll reveals (terminal-client/session-mount).
  await expect.poll(() => terminalRenderer(page)).toBe('dom')
  expect(await terminalFontFamily(page)).toContain('GeistMono_400Regular')
  const terminalBox = await page.locator('.xterm').boundingBox()
  expect(terminalBox).not.toBeNull()
  expect(terminalBox?.y ?? 0).toBeGreaterThanOrEqual(0)
  expect((terminalBox?.y ?? 0) + (terminalBox?.height ?? 0)).toBeLessThanOrEqual(
    page.viewportSize()?.height ?? 0,
  )
  await expect(page.locator('.xterm')).toBeVisible()
  expect(await terminalEventCount(page, 'mount')).toBe(1)

  const terminal = page.locator('.xterm')
  const input = terminal.locator('.xterm-helper-textarea')
  await input.focus()
  await page.keyboard.type('redraw-stability-abcdefghijklmnopqrstuvwxyz', { delay: 12 })
  await page.waitForTimeout(1_200)

  await expect
    .poll(async () => {
      const text = await terminalScreenText(page)
      return /\[raw\]\s+7a\s+z/.test(text)
    })
    .toBe(true)
  expect(await terminalScreenText(page)).toMatch(/\[raw\]\s+7a\s+z/)

  await page.screenshot({
    path: resolve(ARTIFACTS, 'expo-terminal-redraw.png'),
    fullPage: true,
  })
  mkdirSync(VIEWPORT_ARTIFACTS, { recursive: true })
  await page.screenshot({
    path: resolve(VIEWPORT_ARTIFACTS, 'mobile-terminal-viewport.png'),
    fullPage: true,
  })
})

async function terminalFontFamily(page: import('@playwright/test').Page): Promise<string> {
  return page.evaluate(() => {
    const entries = (
      window as unknown as {
        __podium?: {
          diagnostics(): Array<{ data?: { view?: { font?: { family?: string } } } }>
        }
      }
    ).__podium?.diagnostics()
    return (
      entries?.findLast((entry) => entry.data?.view?.font?.family)?.data?.view?.font?.family ?? ''
    )
  })
}

async function terminalScreenText(page: import('@playwright/test').Page): Promise<string> {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          __podium?: { screenText(): string }
        }
      ).__podium?.screenText() ?? '',
  )
}

async function terminalRenderer(
  page: import('@playwright/test').Page,
): Promise<string | undefined> {
  return page.evaluate(() => {
    const entries = (
      window as unknown as {
        __podium?: {
          diagnostics(): Array<{ data?: { view?: { renderer?: string } } }>
        }
      }
    ).__podium?.diagnostics()
    return entries?.findLast((entry) => entry.data?.view?.renderer)?.data?.view?.renderer
  })
}

async function terminalEventCount(
  page: import('@playwright/test').Page,
  event: string,
  next?: boolean,
): Promise<number> {
  return page.evaluate(
    ({ event, next }) => {
      const entries = (
        window as unknown as {
          __podium?: {
            diagnostics(): Array<{ event: string; data?: { next?: boolean } }>
          }
        }
      ).__podium?.diagnostics()
      return (
        entries?.filter(
          (entry) => entry.event === event && (next === undefined || entry.data?.next === next),
        ).length ?? 0
      )
    },
    { event, next },
  )
}
