import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { RELAY } from './_harness'
import { newTaskPrompt } from './_new-task'

test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Pixel 7 production phone proof',
)
test.use({ serviceWorkers: 'block' })
test.setTimeout(360_000)
const directory = resolve('.artifacts/POD-5439/production-phone')
const http = RELAY.replace(/^ws/, 'http')
async function rpc<T>(page: Page, procedure: string, data?: object): Promise<T> {
  const response =
    data === undefined
      ? await page.request.get(`${http}/trpc/${procedure}`, { headers: TRPC_REQUEST_HEADERS })
      : await page.request.post(`${http}/trpc/${procedure}`, { data })
  expect(response.ok(), await response.text()).toBe(true)
  return ((await response.json()) as { result: { data: T } }).result.data
}
async function legacyCounts(page: Page) {
  return page.evaluate(() => {
    const counter = Reflect.get(window, '__podiumStoreStats')
    if (!counter) throw new Error('The existing reader counter did not attach')
    if (!Reflect.get(window, '__podiumReaderProofCounterArmed') || !counter.snapshot().enabled)
      throw new Error('The reader counter was not enabled before runtime construction')
    const result = { selectors: 0, rowBuilds: 0, derivations: {} as Record<string, number> }
    for (const row of counter.snapshot().runtimes) {
      result.selectors += row.selectorRuns
      result.rowBuilds += row.rowBuilds
      for (const [name, count] of Object.entries(row.slices))
        result.derivations[name] = (result.derivations[name] ?? 0) + Number(count)
    }
    return result
  })
}
test('the production phone preserves its pool screens with zero legacy derivations from startup', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.addInitScript(() => {
    const defineProperty = Object.defineProperty
    Object.defineProperty = ((target, property, descriptor) => {
      const result = defineProperty(target, property, descriptor)
      if (target === globalThis && property === '__podiumStoreStats') {
        descriptor.value.enable()
        Reflect.set(globalThis, '__podiumReaderProofCounterArmed', true)
        Object.defineProperty = defineProperty
      }
      return result
    }) as typeof Object.defineProperty
  })
  const repositories = await rpc<string[]>(page, 'repos.list')
  const repoPath =
    repositories.find((path) => path.includes('zz-podium-e2e-repo-')) ?? repositories[0]
  expect(repoPath).toBeDefined()
  const issue = await rpc<{ id: string }>(page, 'issues.create', {
    repoPath,
    title: 'Phone reader retirement task',
    description: 'Accepted phone task details.',
    startNow: false,
  })
  await rpc(page, 'issues.update', { id: issue.id, patch: { stage: 'in_progress' } })
  const proposal = await rpc<{ id: string }>(page, 'issues.create', {
    repoPath,
    title: 'Phone reader retirement proposal',
    description: 'Accepted phone proposal summary.',
    startNow: false,
  })
  await rpc(page, 'issues.update', {
    id: proposal.id,
    patch: { stage: 'proposed', priority: 0 },
  })
  mkdirSync(directory, { recursive: true })
  const cells: { screen: string; counts: Awaited<ReturnType<typeof legacyCounts>> }[] = []
  const save = async (screen: string) => {
    // Content can be visible beneath the existing 160 ms startup crossfade.
    // Observe its real completion so stills and counts cover the settled screen.
    await expect(page.getByTestId('bootstrap-placeholder')).toHaveCount(0, { timeout: 60_000 })
    const counts = await legacyCounts(page)
    cells.push({ screen, counts })
    // Keep the measured counter even when a planted reader trips the assertion.
    writeFileSync(
      resolve(directory, 'reader-counts.json'),
      `${JSON.stringify({ source: process.env.PODIUM_PROOF_SHA, cells, pageErrors: errors }, null, 2)}\n`,
    )
    expect(counts.selectors, screen).toBe(0)
    expect(counts.rowBuilds, screen).toBe(0)
    expect(
      Object.values(counts.derivations).reduce((sum, count) => sum + count, 0),
      screen,
    ).toBe(0)
    await page.screenshot({ path: resolve(directory, `${screen}.png`), fullPage: true })
  }
  await page.goto(`/mobile/new-issue?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
  await expect(newTaskPrompt(page)).toBeVisible({ timeout: 60_000 })
  // Model and effort are in the Agent row's own menu.
  for (const field of ['Project', 'Agent', 'Machine'])
    await expect(page.getByRole('button', { name: new RegExp(`^${field}, `) })).toBeVisible()
  await save('new-task')
  await page.goto(`/mobile/issue/${issue.id}?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('button', { name: 'Task title', exact: true })).toContainText(
    'Phone reader retirement task',
    { timeout: 60_000 },
  )
  await expect(
    page.getByText('Accepted phone task details.', { exact: true }).first(),
  ).toBeVisible()
  await save('task-details')
  await page.getByRole('button', { name: 'More actions', exact: true }).click()
  await page.getByRole('button', { name: /^Start an agent/ }).click()
  for (const field of ['Agent', 'Model', 'Machine'])
    await expect(page.getByRole('button', { name: new RegExp(`^${field}, `) })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Effort, / })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Start agent', exact: true })).toBeVisible()
  await save('configured-launch')
  // The start sheet belongs to a task without an agent. Add its live session
  // only after that accepted state is captured, for the Work/mission screens.
  const session = await rpc<{ sessionId: string }>(page, 'sessions.create', {
    cwd: repoPath,
    issueId: issue.id,
    agentKind: 'claude-code',
    title: 'Phone reader retirement task',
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
  await page.goto(`/mobile/work?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
  await expect(
    page.getByRole('button', { name: /Phone reader retirement task$/ }).first(),
  ).toBeVisible({ timeout: 60_000 })
  await save('work')
  await page.goto(`/mobile/issues?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
  await expect(
    page
      .getByText('Phone reader retirement task', { exact: true })
      .filter({ visible: true })
      .first(),
  ).toBeVisible({ timeout: 60_000 })
  await save('tasks')
  const inProgress = page.getByRole('button', { name: /^In Progress, \d+ tasks?$/ })
  await expect(inProgress).toHaveAttribute('aria-expanded', 'true')
  await inProgress.click()
  await expect(inProgress).toHaveAttribute('aria-expanded', 'false')
  await page.waitForTimeout(2_000)
  await save('tasks-folded')
  await page.goto(`/mobile/issues?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
  await expect(inProgress).toHaveAttribute('aria-expanded', 'false', { timeout: 60_000 })
  await inProgress.click()
  await expect(inProgress).toHaveAttribute('aria-expanded', 'true')
  await save('tasks-preferences')
  await page.goto(`/mobile/screen-proposed?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
  // The suites of one run share a server, so another one's proposals may come first.
  const skip = page.getByRole('button', { name: 'Skip', exact: true })
  const proposed = page.getByText('Phone reader retirement proposal', { exact: true })
  await expect(skip).toBeVisible({ timeout: 60_000 })
  for (let n = 0; n < 20 && !(await proposed.isVisible()); n++) {
    await skip.click()
    await page.waitForTimeout(300)
  }
  await expect(proposed).toBeVisible()
  await expect(page.getByText('Accepted phone proposal summary.', { exact: true })).toBeVisible()
  for (const name of ['Decline', 'Skip', 'Start'])
    await expect(page.getByRole('button', { name, exact: true })).toBeVisible()
  await save('proposal-screening')
  await page.goto(`/mobile/mission/${issue.id}?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByLabel('Mission actions', { exact: true })).toBeVisible({ timeout: 60_000 })
  await expect(
    page
      .getByText('Phone reader retirement task', { exact: true })
      .filter({ visible: true })
      .first(),
  ).toBeVisible()
  await save('mission')
  await page.goto(`/mobile/mission/${issue.id}/details?server=${RELAY}`, {
    waitUntil: 'domcontentloaded',
  })
  await expect(page.getByTestId('mission-deck').filter({ visible: true })).toBeVisible({
    timeout: 60_000,
  })
  await expect(
    page
      .getByText('Phone reader retirement task', { exact: true })
      .filter({ visible: true })
      .first(),
  ).toBeVisible()
  await save('mission-details')
  await page.goto(`/mobile/session/${session.sessionId}?server=${RELAY}`, {
    waitUntil: 'domcontentloaded',
  })
  await expect(page.getByLabel('Session actions', { exact: true })).toBeVisible({ timeout: 60_000 })
  await expect(page.getByRole('textbox').last()).toBeVisible()
  await save('session')
  await page.goto(`/mobile/pulse?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByText('E2E Identity', { exact: true })).toBeVisible({ timeout: 60_000 })
  await expect(page.getByText('Memory', { exact: true }).first()).toBeVisible()
  await save('pulse')
  await page.goto(`/mobile/settings/version?server=${RELAY}&mobxMobile=0&mobxSidebar=0`, {
    waitUntil: 'domcontentloaded',
  })
  await expect(page.getByText('Sync cursor')).toBeVisible({ timeout: 60_000 })
  await expect(page.getByLabel('MobX pilot', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Experimental', { exact: true })).toHaveCount(0)
  await save('settings-obsolete-off')
  expect(errors).toEqual([])
  writeFileSync(
    resolve(directory, 'reader-counts.json'),
    `${JSON.stringify({ source: process.env.PODIUM_PROOF_SHA, cells, pageErrors: errors }, null, 2)}\n`,
  )
})
