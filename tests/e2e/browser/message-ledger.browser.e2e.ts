/**
 * Message ledger dock (#237): the right rail's Messages
 * panel shows the active session's delivery ledger — sender → recipient,
 * status chip, urgency/lifecycle, message id — fed by `messages.ledger`.
 * Sends ride the real gate (operator capability via /trpc), so this drives
 * send → dispatch → ledger end-to-end in a real browser.
 */
import { expect, test } from '@playwright/test'
import { serverCall } from './_phone-terminal'
import { launchDraft, RELAY } from './_harness'

test.skip(({ isMobile }) => isMobile, 'the right dock is desktop chrome')
test.setTimeout(180_000)

test('Messages dock tab lists ledger rows for the active session', async ({ page }) => {
  // Self-sufficient open (cold harness starts can outlast gotoWorkspace's
  // 10s sidebar wait): load, wait out the boot screen, spawn one agent.
  await page.addInitScript(() => localStorage.setItem('podium.panelMode', 'native'))
  await page.goto(`/?server=${RELAY}&e2e=1`)
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 60_000,
  })
  const repoDialog = page.getByRole('dialog', { name: 'Find repositories' })
  if (await repoDialog.isVisible().catch(() => false)) {
    await repoDialog.getByRole('button', { name: 'Close' }).click()
  }
  const aside = page.locator('aside.worklist-column')
  await aside.waitFor({ state: 'visible', timeout: 60_000 })
  await launchDraft(page)
  await expect(page.locator('button[aria-label="New panel"]:visible').first()).toBeVisible({
    timeout: 30_000,
  })

  // The harness can already have sessions from other cases. Wait until
  // this specific tab exists on the server before dispatching its message.
  const active = page.locator('.native-tab-active[data-session]')
  await expect(active).toBeVisible({ timeout: 30_000 })
  const sessionId = await active.getAttribute('data-session')
  if (!sessionId) throw new Error('No active session for the ledger probe')
  await expect
    .poll(
      async () => {
        const sessions: { sessionId: string }[] = await serverCall(page, 'sessions.list')
        return sessions.some((session) => session.sessionId === sessionId)
      },
      { timeout: 30_000 },
    )
    .toBe(true)
  await serverCall(page, 'messages.send', {
    to: sessionId,
    body: 'ledger probe — hello from the operator',
    urgency: 'fyi',
  })

  // Open the Messages panel from the right rail.
  await page.getByRole('button', { name: 'Messages', exact: true }).click()
  const ledger = page.getByTestId('message-ledger')
  await expect(ledger).toBeVisible({ timeout: 15_000 })

  const row = ledger.getByTestId('ledger-row').first()
  await expect(row).toBeVisible({ timeout: 15_000 })
  await expect(row).toContainText('operator')
  // The status chip follows the delivery machine, from dispatch to confirmation.
  await expect(row.locator('.uppercase').first()).toHaveText(
    /^(dispatched|reached-machine|typing|typed|accepted|confirmed)$/,
  )
  await expect(row).toContainText('fyi')
  // Expanding a row reveals the delivery story + body.
  await row.getByRole('button').first().click()
  await expect(row).toContainText('ledger probe')

  await page.screenshot({
    path: 'test-results/message-ledger-dock.png',
    fullPage: false,
  })
})
