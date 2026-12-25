/**
 * What the phone's terminal shows for a session that runs, one that two phones
 * watch, and one that has stopped (POD-9240). The pane keeps its grid hidden
 * until the server names its size, so each of these must still end in a picture
 * or in words, never in a black screen.
 */
import { expect, type Page, test } from '@playwright/test'
import { RELAY } from './_harness'
import { startNewTask } from './_new-task'
import { openPhoneTerminal, serverCall } from './_phone-terminal'

test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Pixel Chromium proof',
)
test.setTimeout(180_000)

/** The grid as a person sees it: painted, not merely present. */
const gridOpacity = (page: Page) =>
  page
    .locator('[data-terminal-crop-viewport] > div')
    .evaluate((element) => getComputedStyle(element).opacity)

test('a second phone sees the same running terminal', async ({ page, context }) => {
  const sessionId = await startNewTask(page, 'Terminal seen from two phones')
  await openPhoneTerminal(page, sessionId)
  await expect.poll(() => gridOpacity(page)).toBe('1')

  const second = await context.newPage()
  await openPhoneTerminal(second, sessionId)
  await expect.poll(() => gridOpacity(second)).toBe('1')
  // The first one keeps its picture.
  await expect.poll(() => gridOpacity(page)).toBe('1')
  await expect(page.getByText('Attaching terminal…')).toHaveCount(0)
  await second.close()
})

test('a session ended from its menu says so in the terminal, and offers no keys', async ({
  page,
}) => {
  // A task with an agent: a draft's menu has only Delete.
  const repos = await serverCall<string[]>(page, 'repos.list')
  const cwd = repos.find((repo) => repo.includes('zz-podium-e2e-repo-')) ?? repos[0]
  const title = 'Terminal of an ended session'
  const issue = await serverCall<{ id: string }>(page, 'issues.create', {
    repoPath: cwd,
    title,
    startNow: false,
  })
  const { sessionId } = await serverCall<{ sessionId: string }>(page, 'sessions.create', {
    cwd,
    issueId: issue.id,
    agentKind: 'claude-code',
    title,
  })
  await openPhoneTerminal(page, sessionId)
  await page.goto(`/mobile/session/${sessionId}?server=${RELAY}&e2e=1`, {
    waitUntil: 'domcontentloaded',
  })
  await page.getByRole('button', { name: 'Session actions' }).click({ timeout: 60_000 })
  await page.getByRole('button', { name: 'End session', exact: true }).click()
  const status = async () =>
    (await serverCall<{ sessionId: string; status: string }[]>(page, 'sessions.list')).find(
      (row) => row.sessionId === sessionId,
    )?.status
  const confirm = page.getByText('End this session?')
  await expect
    .poll(
      async () => {
        // A session that is still at work is asked about first.
        if (await confirm.isVisible())
          await page.getByRole('button', { name: 'End session', exact: true }).last().click()
        return status()
      },
      { timeout: 60_000, intervals: [1_000] },
    )
    .toMatch(/^(exited|hibernated)$/)

  await page.goto(`/mobile/session/${sessionId}/terminal?server=${RELAY}&e2e=1`, {
    waitUntil: 'domcontentloaded',
  })
  await expect(page.getByText(/This session (is hibernated|has ended)/)).toBeVisible({
    timeout: 60_000,
  })
  await expect(page.getByRole('button', { name: /^Submit/ })).toHaveCount(0)
})
