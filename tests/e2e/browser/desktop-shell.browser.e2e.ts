import { expect, test } from '@playwright/test'
import { expandFlightDeckIfFolded, openApp } from './_harness'

test.skip(({ isMobile }) => isMobile, 'desktop shell interaction coverage')

test('desktop shell controls, Flight Deck folding, dock switching, and widths persist', async ({
  page,
}) => {
  // Saved dock choice is visible above the responsive fold breakpoint. The
  // compact-viewport behavior has its own case below.
  await page.setViewportSize({ width: 1800, height: 1000 })
  await openApp(page)
  await expandFlightDeckIfFolded(page)

  const header = page.getByTestId('desktop-topbar')
  await expect(header).toBeVisible()
  expect(Math.round((await header.boundingBox())?.height ?? 0)).toBe(48)
  await expect(page.locator('.desktop-shell > .desktop-shell-row')).toBeVisible()
  await expect(page.locator('.desktop-shell > :text("agents active")')).toHaveCount(0)

  await page.getByRole('button', { name: 'Tasks', exact: true }).click()
  await expect(page).toHaveURL(/\/issues/)
  await header.getByRole('button', { name: 'Work', exact: true }).click()
  await expect(page).toHaveURL(/\/$|\/?\?/)

  for (const name of ['Workflows', 'Automations']) {
    await expect(header.getByRole('button', { name, exact: true })).toBeVisible()
  }
  await expect(header.getByRole('button', { name: 'Issue context' })).toHaveCount(0)
  await expect(header.getByRole('button', { name: 'New agent' })).toHaveCount(0)

  await expect(page.locator('[data-resizable-column="podium:sidebar:width"]')).toHaveAttribute(
    'data-width',
    '306',
  )

  await page.getByTitle('Collapse Flight Deck').click()
  await expect(page.getByRole('complementary', { name: 'Folded Flight Deck' })).toBeVisible()

  await page.reload()
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 45_000,
  })
  await expect(page.getByRole('complementary', { name: 'Folded Flight Deck' })).toBeVisible()

  await expect(page.locator('[data-resizable-column="podium:sidebar:width"]')).toHaveAttribute(
    'data-width',
    '306',
  )
  await page.getByRole('button', { name: 'Open flight deck', exact: true }).click()
  await expect(page.locator('[data-flight-deck-shell="open"]')).toBeVisible()

  // Folding keeps the column in place.
  await page.getByTitle('Collapse Flight Deck').click()
  const folded = page.getByRole('complementary', { name: 'Folded Flight Deck' })
  await expect(folded).toBeVisible()
  await expect.poll(async () => Math.round((await folded.boundingBox())?.width ?? 0)).toBe(44)

  await page.getByRole('button', { name: 'Open flight deck', exact: true }).click()
  await expect(page.locator('[data-flight-deck-shell="open"]')).toBeVisible()

  await page.getByRole('button', { name: 'Files', exact: true }).click()
  await expect(page.locator('[data-right-dock-panel="files"]')).toBeVisible()
  await page.getByRole('button', { name: 'Git', exact: true }).click()
  await expect(page.locator('[data-right-dock-panel="git"]')).toBeVisible()
  await expect(page.locator('[data-right-dock-panel="files"]')).toHaveCount(0)

  const dock = page.locator('[data-resizable-column="podium:rightdock:width"]')
  await expect(dock).toHaveAttribute('data-width', '316')
  const resizeDock = page.getByRole('separator', { name: 'Resize right dock' })
  const dockHandle = await resizeDock.boundingBox()
  if (!dockHandle) throw new Error('dock resize handle not measurable')
  await page.mouse.move(dockHandle.x + dockHandle.width / 2, dockHandle.y + 200)
  await page.mouse.down()
  await page.mouse.move(dockHandle.x + dockHandle.width / 2 - 120, dockHandle.y + 200, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => dock.getAttribute('data-width').then(Number)).toBeGreaterThan(316)
  const resizedDockWidth = Number(await dock.getAttribute('data-width'))

  await page.reload()
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 45_000,
  })
  await expect(page.locator('[data-right-dock-panel="git"]')).toBeVisible()
  await expect(page.locator('[data-resizable-column="podium:rightdock:width"]')).toHaveAttribute(
    'data-width',
    String(resizedDockWidth),
  )
  expect(Math.round((await page.getByTestId('right-rail').boundingBox())?.width ?? 0)).toBe(46)

  // The paper redesign separates these columns by tone and keeps them
  // borderless. The Task rail control still opens its existing dock panel.
  const rail = page.getByTestId('right-rail')
  const dockShell = page.locator('.right-dock-shell')
  expect(await rail.evaluate((el) => getComputedStyle(el).borderLeftWidth)).toBe('0px')
  expect(await dockShell.evaluate((el) => getComputedStyle(el).borderLeftWidth)).toBe('0px')
  expect(await rail.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
    await dockShell.evaluate((el) => getComputedStyle(el).backgroundColor),
  )
  const issueCell = rail.getByRole('button', { name: 'Task', exact: true })
  await expect(issueCell).toBeVisible()
  await issueCell.click()
  await expect(issueCell).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('[data-right-dock-panel="issue"]')).toBeVisible()
})

test('all open workspace columns yield to a compact viewport before the right rail', async ({
  page,
}) => {
  await openApp(page)
  await expandFlightDeckIfFolded(page)

  // Exercise the most hostile saved layout: in a small laptop window, every
  // resizable column asks for its maximum width.
  // The saved widths remain preferences; flex layout must compress the remaining
  // content columns so the fixed rail is still the final 46px on screen.
  await page.setViewportSize({ width: 1100, height: 700 })
  await page.getByRole('separator', { name: 'Resize sidebar' }).press('End')
  await page.getByRole('separator', { name: 'Resize Flight Deck' }).press('End')
  const rail = page.getByTestId('right-rail')
  const filesButton = rail.getByRole('button', { name: 'Files', exact: true })
  await expect(rail).toBeInViewport()
  await expect(filesButton).toBeInViewport()
  await filesButton.click()
  await page.getByRole('separator', { name: 'Resize right dock' }).press('End')
  await page.evaluate(() => new Promise(requestAnimationFrame))

  const geometry = await page.evaluate(() => {
    const selectors = [
      '[data-resizable-column="podium:sidebar:width"]',
      '[data-resizable-column="podium:flightDeck:fullWidth"]',
      '.native-agents-pane',
      '[data-resizable-column="podium:rightdock:width"]',
      '[data-testid="right-rail"]',
    ]
    const boxes = selectors.map((selector) => {
      const element = document.querySelector(selector)
      if (!element) return null
      const box = element.getBoundingClientRect()
      return { selector, left: box.left, right: box.right, width: box.width }
    })
    return {
      boxes,
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      scrollX: window.scrollX,
      row: (() => {
        const element = document.querySelector('.desktop-shell-row')
        return element
          ? {
              clientWidth: element.clientWidth,
              scrollWidth: element.scrollWidth,
              scrollLeft: element.scrollLeft,
            }
          : null
      })(),
    }
  })

  expect(geometry.scrollWidth).toBe(geometry.clientWidth)
  expect(geometry.scrollX).toBe(0)
  expect(geometry.row?.scrollWidth).toBe(geometry.row?.clientWidth)
  expect(geometry.row?.scrollLeft).toBe(0)
  expect(geometry.boxes.every(Boolean)).toBe(true)
  for (const box of geometry.boxes) {
    if (!box) continue
    expect(box.left, `${box.selector} starts outside the viewport`).toBeGreaterThanOrEqual(0)
    expect(box.right, `${box.selector} ends outside the viewport`).toBeLessThanOrEqual(
      geometry.clientWidth + 1,
    )
    expect(box.width, `${box.selector} collapsed completely`).toBeGreaterThan(0)
  }

  const railBox = geometry.boxes.at(-1)
  expect(Math.round(railBox?.width ?? 0)).toBe(46)
  expect(Math.round(railBox?.right ?? 0)).toBe(geometry.clientWidth)
})
