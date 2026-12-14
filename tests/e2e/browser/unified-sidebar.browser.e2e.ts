import { type APIRequestContext, expect, type Page, test } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { expandFlightDeckIfFolded, openHome, RELAY } from './_harness'

/** Task creation and width persistence on the current flat sidebar. Fleet
 * hierarchy and disclosure belong to the Flight Deck beside the workspace. */
test.skip(({ isMobile }) => isMobile, 'desktop test (the <aside> Sidebar is desktop-only)')
test.setTimeout(120_000)

const HTTP = RELAY.replace(/^ws/, 'http')

async function rpc<T>(
  request: APIRequestContext,
  proc: string,
  input?: unknown,
  method: 'post' | 'get' = 'post',
): Promise<T> {
  const response =
    method === 'post'
      ? await request.post(`${HTTP}/trpc/${proc}`, { data: input ?? {} })
      : await request.get(`${HTTP}/trpc/${proc}`, { headers: TRPC_REQUEST_HEADERS })
  if (!response.ok()) throw new Error(`${proc} → ${response.status()}: ${await response.text()}`)
  const body = (await response.json()) as { result?: { data?: T } }
  return body.result?.data as T
}

async function openShell(page: Page): Promise<void> {
  await openHome(page)
  await page.locator('aside').first().waitFor({ state: 'visible', timeout: 60_000 })
}

test('sidebar New task configures and launches work through the composer', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await openShell(page)
  const aside = page.locator('aside').first()
  await expect(aside.getByRole('button', { name: 'Issues', exact: true })).toHaveCount(0)
  await expect(aside.getByRole('button', { name: 'Choose agent and repo' })).toHaveCount(0)

  await aside.getByTestId('new-task-button').click()
  const composer = page.getByTestId('cold-start-deck')
  await expect(composer.getByLabel('What do you want to work on?')).toBeVisible()
  await composer.getByRole('button', { name: 'Agent', exact: true }).click()
  await page.getByRole('menuitem', { name: /^Claude/ }).click()
  await expect(composer.getByRole('button', { name: 'Agent', exact: true })).toContainText('Claude')
  await composer.getByRole('button', { name: /^Project:/ }).click()
  await expect(page.getByRole('menuitem').first()).toBeVisible()
  await page.getByRole('menuitem').first().click()

  const rowsBefore = await aside.getByTestId('unified-issue-row').count()
  await composer.getByTestId('cold-start-launch').click()
  await expect
    .poll(() => aside.getByTestId('unified-issue-row').count(), { timeout: 30_000 })
    .toBeGreaterThan(rowsBefore)
  await expect(page.getByRole('button', { name: 'New panel', exact: true })).toBeVisible()

  await aside.getByTestId('new-task-button').click()
  const title = `Browser task ${Date.now().toString(36)}`
  await composer.getByLabel('What do you want to work on?').fill(title)
  const beforePrompt = await aside.getByTestId('unified-issue-row').count()
  const launch = page.waitForRequest((request) => {
    if (!request.url().includes('sync.submit')) return false
    return JSON.stringify(request.postDataJSON()).includes(title)
  })
  await composer.getByTestId('cold-start-launch').click()
  expect((await launch).postData()).toContain(title)
  await expect
    .poll(() => aside.getByTestId('unified-issue-row').count(), { timeout: 30_000 })
    .toBeGreaterThan(beforePrompt)
  await expect(page.getByRole('button', { name: 'New panel', exact: true })).toBeVisible()
})

test('sidebar width is draggable via the right-edge handle and persists', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await openShell(page)
  const aside = page.locator('aside').first()
  const handle = page.getByRole('separator', { name: 'Resize sidebar' })
  await expect(handle).toBeVisible({ timeout: 10_000 })

  // Begin at the minimum so a positive drag has room under the current cap.
  await handle.press('Home')
  const before = (await aside.boundingBox())?.width ?? 0
  const hb = await handle.boundingBox()
  expect(hb).not.toBeNull()
  if (!hb) return
  const y = hb.y + 200
  await page.mouse.move(hb.x + hb.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(hb.x + hb.width / 2 + 80, y, { steps: 8 })
  await page.mouse.up()

  const after = (await aside.boundingBox())?.width ?? 0
  expect(after).toBeGreaterThan(before + 60)

  // Width persists to localStorage and survives a reload.
  await page.reload()
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 60_000,
  })
  const reloaded = (await page.locator('aside').first().boundingBox())?.width ?? 0
  expect(Math.abs(reloaded - after)).toBeLessThan(3)
})

test('fleets fold in the Flight Deck and unattached sessions stay out of the sidebar', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const repos = await rpc<string[]>(request, 'repos.list', undefined, 'get')
  const repoPath = repos[0]
  if (!repoPath) throw new Error('harness registered no repo')

  const stamp = Date.now().toString(36)
  const parentTitle = `Fleet hierarchy ${stamp}`
  const branchTitle = `Fleet branch ${stamp}`
  const childTitle = `Fleet child ${stamp}`
  const parent = await rpc<{ id: string }>(request, 'issues.create', {
    repoPath,
    title: parentTitle,
    startNow: true,
    defaultAgent: 'claude-code',
    defaultModel: 'auto',
    defaultEffort: 'auto',
  })
  const container = await rpc<{ id: string }>(request, 'issues.create', {
    repoPath,
    title: branchTitle,
    parentId: parent.id,
    startNow: false,
    defaultAgent: 'claude-code',
    defaultModel: 'auto',
    defaultEffort: 'auto',
  })
  await rpc<{ id: string }>(request, 'issues.create', {
    repoPath,
    title: childTitle,
    parentId: container.id,
    startNow: true,
    defaultAgent: 'claude-code',
    defaultModel: 'auto',
    defaultEffort: 'auto',
  })

  await expect
    .poll(
      async () =>
        (
          await rpc<Array<{ sessionId: string; cwd: string; issueId?: string }>>(
            request,
            'sessions.list',
            undefined,
            'get',
          )
        ).some((session) => session.issueId === parent.id),
      { timeout: 30_000 },
    )
    .toBe(true)
  const parentSession = (
    await rpc<Array<{ sessionId: string; cwd: string; issueId?: string }>>(
      request,
      'sessions.list',
      undefined,
      'get',
    )
  ).find((session) => session.issueId === parent.id)
  if (!parentSession) throw new Error('parent session did not materialize')
  await rpc(request, 'sessions.create', {
    agentKind: 'claude-code',
    cwd: parentSession.cwd,
    issueId: parent.id,
    title: `Fleet peer ${stamp}`,
  })
  await rpc(request, 'sessions.create', {
    agentKind: 'claude-code',
    cwd: repoPath,
    title: `Abandoned session sentinel ${stamp}`,
  })

  await openShell(page)
  const aside = page.locator('aside').first()
  const parentRow = aside.getByTestId('unified-issue-row').filter({ hasText: parentTitle }).first()
  await expect(parentRow).toBeVisible({ timeout: 30_000 })
  // The calm sidebar draws one flat mission row. The Flight Deck owns its
  // task hierarchy, session roster and disclosures (POD-2074). The mission
  // root is its header; the nested branch is the foldable task strip.
  await expect(parentRow.getByTestId('issue-fleet-summary')).toHaveCount(0)
  await expect(parentRow.getByTestId('started-by-children')).toHaveCount(0)
  await expect(aside.getByText(branchTitle)).toHaveCount(0)
  await expect(aside.getByText(childTitle)).toHaveCount(0)
  await parentRow.locator('button.flex-1').first().click()
  await expandFlightDeckIfFolded(page)
  const deck = page.getByTestId('flight-deck-scroller')
  const branch = deck.locator(`[data-flight-issue="${container.id}"]`)
  await expect(branch).toBeVisible({ timeout: 30_000 })
  const expand = branch.getByRole('button', { name: `Expand ${branchTitle}`, exact: true })
  if (await expand.isVisible()) await expand.click()
  await expect(deck.getByText(childTitle, { exact: true })).toBeVisible()
  await branch.getByRole('button', { name: `Collapse ${branchTitle}`, exact: true }).click()
  await expect(deck.getByText(childTitle, { exact: true })).toBeHidden()
  await branch.getByRole('button', { name: `Expand ${branchTitle}`, exact: true }).click()
  await expect(deck.getByText(childTitle, { exact: true })).toBeVisible()

  await expect(aside.getByText(`Abandoned session sentinel ${stamp}`)).toHaveCount(0)
  await expect(aside.getByTestId('unified-worktree-row')).toHaveCount(0)
  await aside.screenshot({ path: 'test-results/sidebar-fleet-hierarchy.png' })
})
