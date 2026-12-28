import { chromium, devices, expect, type Page, test } from '@playwright/test'
import { newSession, openApp, podium, RELAY } from './_harness'
import { terminalState, terminalText } from './_phone-terminal'

/**
 * TWO BROWSERS ON ONE SHELL (POD-9256). Whoever types into a terminal another
 * device controls takes control, and that first input must arrive. It used to be
 * dropped, and the phone said the terminal could not be reached until a reload.
 *
 * The phone is this project's browser (Chromium or WebKit); the desk is always a
 * separate Chromium process.
 */
test.skip(({ isMobile }) => !isMobile, 'the phone project drives its own desktop browser')
test.setTimeout(240_000)

const UNREACHABLE = "This session's terminal can't be reached."

/** Type the moment the screen has text, exactly like a person who does not wait. */
const typeAtOnce = async (page: Page, text: string): Promise<void> => {
  await page.waitForFunction(
    () => {
      const api = (window as unknown as { __podium?: { screenText(): string } }).__podium
      return /\S/.test(api?.screenText() ?? '')
    },
    undefined,
    { timeout: 60_000 },
  )
  await podium.send(page, text)
}

const role = async (page: Page) => (await terminalState(page))?.role

test('a spectator’s first input arrives, and the terminal is never called unreachable', async ({
  page: phone,
}) => {
  // Every sighting counts, however short: the sentence is recorded, not sampled.
  const sightings: string[] = []
  await phone.exposeFunction('sawUnreachable', (where: string) => sightings.push(where))
  await phone.addInitScript((sentence) => {
    const report = (window as unknown as { sawUnreachable(where: string): void }).sawUnreachable
    let shown = false
    new MutationObserver(() => {
      const now = document.body?.innerText.includes(sentence) ?? false
      if (now && !shown) report(location.pathname)
      shown = now
    }).observe(document, { childList: true, subtree: true, characterData: true })
  }, UNREACHABLE)

  const deskBrowser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  try {
    const context = await deskBrowser.newContext({
      ...devices['Desktop Chrome'],
      baseURL: RELAY.replace(/^ws/, 'http'),
    })
    const desk = await context.newPage()
    await openApp(desk)
    await newSession(desk, 'Shell')
    await expect.poll(() => role(desk), { timeout: 30_000 }).toBe('controller')
    const sessionId = (await terminalState(desk))!.sessionId
    const prints = async (text: string) => {
      for (const page of [phone, desk])
        await expect.poll(() => terminalText(page), { timeout: 20_000 }).toContain(text)
    }

    await test.step('the spectating phone types', async () => {
      // The `/shell` address opens the folder's own shell; this one opens the desk's.
      await phone.goto(`/mobile/session/${sessionId}/terminal?server=${RELAY}&e2e=1`)
      await expect(phone.getByText(/Spectating/)).toBeVisible({ timeout: 60_000 })
      await typeAtOnce(phone, 'echo typed-$((40+1))\r')
      await prints('typed-41')
      await expect.poll(() => role(phone)).toBe('controller')
      await expect.poll(() => role(desk)).toBe('spectator')
    })

    await test.step('the spectating desk presses Submit on what the phone wrote', async () => {
      await podium.send(phone, 'echo desk-submit-$((40+2))')
      await expect.poll(() => terminalText(desk)).toContain('desk-submit-$')
      expect(await role(desk)).toBe('spectator')
      // The desktop's stylesheet hides this row, so the click is dispatched.
      await desk
        .locator(`[data-panel-resident][data-session="${sessionId}"] .key-actions`)
        .locator('button[title^="Submit"]')
        .dispatchEvent('click')
      await prints('desk-submit-42')
      await expect.poll(() => role(desk)).toBe('controller')
      await expect.poll(() => role(phone)).toBe('spectator')
    })

    await test.step('the phone reloads and types at once', async () => {
      await phone.reload()
      await typeAtOnce(phone, 'echo reloaded-$((40+3))\r')
      await prints('reloaded-43')
      await expect.poll(() => role(phone)).toBe('controller')
    })

    await test.step('the spectating phone presses Submit on what the desk wrote', async () => {
      await podium.send(desk, 'echo phone-submit-$((40+4))')
      await expect.poll(() => terminalText(phone)).toContain('phone-submit-$')
      await expect.poll(() => role(phone)).toBe('spectator')
      // Not `tap()`: Playwright's Linux WebKit sends no click after a tap whose
      // pointerdown was prevented, which this row does to keep the keyboard up.
      await phone
        .locator('.mobile-terminal-keyboard')
        .getByRole('button', { name: /Submit/ })
        .click()
      await prints('phone-submit-44')
      await expect.poll(() => role(phone)).toBe('controller')
    })

    expect(sightings).toEqual([])
    await expect(phone.getByText(UNREACHABLE)).toHaveCount(0)
  } finally {
    await deskBrowser.close()
  }
})
