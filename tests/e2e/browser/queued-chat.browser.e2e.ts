/**
 * Busy chat messages are held in the durable message ledger until the agent's
 * next turn boundary. A fresh ChatView must restore that accepted user intent,
 * not rely on the pre-refresh optimistic bubble.
 */
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { serverCall } from './_phone-terminal'
import { newSession, openApp } from './_harness'

test.skip(({ isMobile }) => isMobile, 'desktop chat-panel test')
test.setTimeout(120_000)

test('queued chat message remains visible after a page reload', async ({ page }) => {
  await openApp(page)
  await newSession(page, 'Codex')
  const chatToggle = page.getByRole('tab', { name: 'Chat', exact: true })
  let sessions: Array<{ sessionId: string; createdAt: string }> = []
  await expect
    .poll(async () => {
      sessions = await serverCall(page, 'sessions.list')
      return sessions.length
    })
    .toBeGreaterThan(0)
  const session = [...sessions].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
  if (!session) throw new Error('harness session was not created')

  await chatToggle.click()
  const composer = page.locator('textarea:visible').last()
  await composer.fill('unsent draft keeps queued delivery safe')
  await page.waitForTimeout(500)

  const sent = (await serverCall(page, 'messages.send', {
    to: session.sessionId,
    body: 'E2E_QUEUED_CHAT survives refresh',
    urgency: 'fyi',
  })) as { disposition: string }
  expect(sent.disposition).toBe('queued')

  await page.reload()
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 45_000,
  })

  const queued = page.getByTestId('queued-chat-message').filter({
    hasText: 'E2E_QUEUED_CHAT survives refresh',
  })
  await expect(queued).toBeVisible({ timeout: 15_000 })
  await expect(queued).toContainText('queued')
  await expect(page.getByText('1 message queued — delivers when the agent is ready')).toBeVisible()
  await page.screenshot({
    path: fileURLToPath(
      new URL('../../../docs/design/queued-chat-persistence-runtime.png', import.meta.url),
    ),
    fullPage: false,
  })
})
