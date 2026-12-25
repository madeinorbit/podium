import { expect, test } from '@playwright/test'
import { RELAY } from './_harness'
import { newTaskPrompt, newTaskReady } from './_new-task'

test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Pixel Chromium proof',
)
test.setTimeout(180_000)

test('Expo mobile replica survives reload or surfaces degraded storage', async ({
  page,
  context,
}) => {
  let blockFeed = false
  let blockedHttpRequests = 0
  let issueUpdateRequests = 0

  // Keep the initial create and feed replication real. Once the task is visible,
  // cut both catch-up HTTP and the live socket so the reload can only succeed from
  // the OPFS-backed replica.
  await page.route(/\/trpc(?:\/|$)/, async (route) => {
    // The edit goes out on sync.submit, which names its command in the body.
    if (route.request().postData()?.includes('issues.update')) issueUpdateRequests += 1
    if (!blockFeed) {
      await route.continue()
      return
    }
    blockedHttpRequests += 1
    await route.abort()
  })
  await page.routeWebSocket(/\/client(?:\?|$)/, (websocket) => {
    if (blockFeed) {
      void websocket.close({ code: 1001, reason: 'local replica reload proof' })
      return
    }
    websocket.connectToServer()
  })

  const response = await page.goto(`/mobile?server=${RELAY}&e2e=1`, {
    waitUntil: 'domcontentloaded',
  })
  expect(response).not.toBeNull()
  expect(response?.headers()).toMatchObject({
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'credentialless',
    'cross-origin-resource-policy': 'same-origin',
  })
  await expect(page.getByRole('tab', { name: 'Tasks', exact: true })).toBeVisible({
    timeout: 60_000,
  })
  await expect
    .poll(
      () =>
        page.evaluate(() => ({
          isolated: globalThis.crossOriginIsolated,
          sharedArrayBuffer: typeof globalThis.SharedArrayBuffer,
        })),
      { timeout: 30_000 },
    )
    .toEqual({ isolated: true, sharedArrayBuffer: 'function' })

  await page.getByRole('tab', { name: 'Tasks', exact: true }).click()
  await page.getByRole('button', { name: 'New task', exact: true }).first().click()
  await newTaskReady(page)

  const title = `Expo persistence reload ${Date.now()}`
  await newTaskPrompt(page).fill(title)
  await page.getByRole('button', { name: 'Save to backlog', exact: true }).click()

  await expect(page.getByRole('button', { name: 'Task title', exact: true })).toContainText(title, {
    timeout: 30_000,
  })
  // A phone uses the durable compatibility queue rather than web's kernel
  // outbox. Cut the network before the write: the stage can repaint only if the
  // mobile store really surfaced updateIssue and its overlay, then reconnect
  // and observe the shared executor deliver the queued command.
  issueUpdateRequests = 0
  await context.setOffline(true)
  await page.getByRole('button', { name: 'Stage backlog — change' }).click()
  await page.getByRole('button', { name: 'Planning', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Stage Planning — change' })).toBeVisible({
    timeout: 2_000,
  })
  expect(issueUpdateRequests).toBe(0)
  await context.setOffline(false)
  await expect.poll(() => issueUpdateRequests, { timeout: 30_000 }).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await page.getByRole('tab', { name: 'Work', exact: true }).click()
  const taskRow = page.getByRole('button', { name: new RegExp(title) })
  await expect(taskRow).toBeVisible({ timeout: 30_000 })

  blockFeed = true
  await page.reload({ waitUntil: 'domcontentloaded' })

  await expect(page.getByRole('tab', { name: 'Work', exact: true })).toBeVisible({
    timeout: 60_000,
  })
  const storageNotice = page.getByText(
    /Offline entity storage is unavailable|Offline changes may not survive/,
  )
  let storageMode = 'loading'
  await expect
    .poll(
      async () => {
        storageMode = 'loading'
        if (await taskRow.isVisible()) storageMode = 'durable'
        else if (await storageNotice.isVisible()) storageMode = 'degraded'
        return storageMode
      },
      { timeout: 60_000 },
    )
    .toMatch(/durable|degraded/)
  if (storageMode === 'durable') await expect(taskRow).toBeVisible()
  else await expect(storageNotice).toBeVisible()
  console.log('[expo-mobile-persistence] reload storage mode: ' + storageMode)
  await expect.poll(() => blockedHttpRequests, { timeout: 30_000 }).toBeGreaterThan(0)
})
