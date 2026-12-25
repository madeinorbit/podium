import { mkdirSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { deferUpdateOffers, podium, RELAY } from './_harness'
import { rpc, seedSession } from './_phone-profile'

test.skip(({ isMobile }) => !isMobile, 'Phone proof')
test.setTimeout(180_000)

const ARTIFACTS = resolve(import.meta.dirname, '../../../.artifacts/phone-shell')

/** The phone opens the folder's one shell, as the desktop dock does (POD-9209):
 *  a real process behind it, and the same one after a reload. */
test('Open Shell in the chat menu opens a working shell and returns to the same one', async ({
  page,
}) => {
  mkdirSync(ARTIFACTS, { recursive: true })
  await deferUpdateOffers(page)
  const session = await seedSession(page, 'Phone shell')

  await page.goto(`/mobile/session/${session.sessionId}?server=${RELAY}`)
  await page.getByRole('button', { name: 'Session actions' }).click({ timeout: 60_000 })
  const open = page.getByRole('button', { name: 'Open shell' })
  await expect(open).toBeVisible()
  await page.waitForTimeout(400)
  await page.screenshot({ path: resolve(ARTIFACTS, 'chat-menu.png') })
  await open.click()
  await expect(page).toHaveURL(new RegExp(`/mobile/session/${session.sessionId}/shell`))
  await expect(page.locator('.mobile-terminal-keyboard')).toBeVisible({ timeout: 45_000 })

  // A pushed route drops the query; reload the shell with the test API. The
  // reload asks the server again and must land on the shell already running.
  const url = `/mobile/session/${session.sessionId}/shell?server=${RELAY}&e2e=1`
  const run = async (command: string, output: string) => {
    await expect.poll(() => podium.screen(page), { timeout: 45_000 }).toMatch(/\S/)
    await podium.send(page, `${command}\r`)
    await expect.poll(() => podium.screen(page), { timeout: 20_000 }).toContain(output)
  }
  await page.goto(url)
  await run('kept=$((40 + 2)); echo "in $(basename "$PWD")"', `in ${basename(session.cwd)}`)
  await page.screenshot({ path: resolve(ARTIFACTS, 'shell.png') })
  await page.goto(url)
  await run('echo "kept=$kept"', 'kept=42')

  // Typing took control, so the shell is this phone's width, not the default 80.
  expect(await podium.cols(page)).toBeLessThan(80)
  const shells = (
    await rpc<{ agentKind: string; cwd: string; archived: boolean }[]>(page, 'sessions.list')
  ).filter((row) => row.agentKind === 'shell' && row.cwd === session.cwd && !row.archived)
  expect(shells).toHaveLength(1)

  await podium.send(page, 'exit\r')
  await expect(page.getByText('This shell has ended')).toBeVisible({ timeout: 30_000 })
  await page.screenshot({ path: resolve(ARTIFACTS, 'shell-ended.png') })
  await page.getByRole('button', { name: 'Start a new shell' }).click()
  await run('echo "kept=[$kept]"', 'kept=[]')
})

test('a short session id opens the terminal and the shell of that session', async ({ page }) => {
  await deferUpdateOffers(page)
  const { sessionId } = await seedSession(page, 'Phone short address')
  for (const screen of ['terminal', 'shell']) {
    await page.goto(`/mobile/session/${sessionId.slice(0, 8)}/${screen}?server=${RELAY}`)
    await expect(page).toHaveURL(new RegExp(`/mobile/session/${sessionId}/${screen}`), {
      timeout: 60_000,
    })
    await expect(page.locator('.mobile-terminal-keyboard')).toBeVisible({ timeout: 45_000 })
  }
})
