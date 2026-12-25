import { type APIRequestContext, expect, test } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { RELAY } from './_harness'
import { newTaskPrompt, newTaskReady, newTaskStart, openNewTask, startNewTask } from './_new-task'

/** New Task on the phone web, against a real server: what is written there is
 * kept until it is used, and using it makes exactly one session or one task. */
test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Pixel Chromium proof',
)
test.setTimeout(120_000)

const HTTP = RELAY.replace(/^ws/, 'http')

async function list<T>(request: APIRequestContext, procedure: string, input = {}): Promise<T[]> {
  const result = await request.get(
    `${HTTP}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
    { headers: TRPC_REQUEST_HEADERS },
  )
  if (!result.ok()) throw new Error(`${procedure}: ${result.status()} ${await result.text()}`)
  return (await result.json()).result.data as T[]
}
const sessionIds = async (request: APIRequestContext) =>
  (await list<{ sessionId: string }>(request, 'sessions.list')).map((row) => row.sessionId)

test('a draft survives closing and reloading, and a double tap starts it once', async ({
  page,
  request,
}) => {
  const text = `Draft launch ${Date.now().toString(36)}`
  await openNewTask(page)
  await newTaskPrompt(page).fill(text)

  // Closed without starting: a direct link has no page behind it, so it goes to Work.
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL(/\/mobile\/work(?:\?|$)/)
  await openNewTask(page)
  await expect(newTaskPrompt(page)).toHaveValue(text)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await newTaskReady(page)
  await expect(newTaskPrompt(page)).toHaveValue(text)

  const before = new Set(await sessionIds(request))
  const started = async () => (await sessionIds(request)).filter((id) => !before.has(id))
  await newTaskStart(page).dblclick()
  await expect(page).toHaveURL(/\/mobile\/session\//, { timeout: 30_000 })
  await expect.poll(async () => (await started()).length, { timeout: 30_000 }).toBe(1)
  const [sessionId] = await started()
  expect(page.url()).toContain(sessionId)
  // A second launch would be on its way by now; give it the time to show.
  await page.waitForTimeout(2_000)
  expect(await started()).toEqual([sessionId])

  // Used once, it is gone: the next New Task starts empty.
  await openNewTask(page)
  await expect(newTaskPrompt(page)).toHaveValue('')
})

test('a started task opens the chat of the session it made', async ({ page, request }) => {
  const sessionId = await startNewTask(page, `Started from phone ${Date.now().toString(36)}`)
  await expect.poll(async () => await sessionIds(request), { timeout: 30_000 }).toContain(sessionId)
})

test('Save to backlog files one task and opens it, with no agent', async ({ page, request }) => {
  const title = `Backlog from phone ${Date.now().toString(36)}`
  await openNewTask(page)
  await newTaskPrompt(page).fill(title)
  const before = await sessionIds(request)
  await page.getByRole('button', { name: 'Save to backlog', exact: true }).dblclick()

  await expect(page).toHaveURL(/\/mobile\/issue\//, { timeout: 30_000 })
  await expect(page.getByRole('button', { name: 'Task title', exact: true })).toContainText(title)
  await expect(page.getByRole('button', { name: 'Start with agent', exact: true })).toBeVisible()
  await page.waitForTimeout(2_000)
  // Two checkouts of one project list the same task, so count tasks, not rows.
  const filed: { id: string; title: string }[] = []
  for (const repoPath of await list<string>(request, 'repos.list'))
    filed.push(...(await list<{ id: string; title: string }>(request, 'issues.list', { repoPath })))
  const ids = filed.filter((issue) => issue.title === title).map((issue) => issue.id)
  expect(new Set(ids).size).toBe(1)
  expect(await sessionIds(request)).toEqual(before)
})

test('a start that fails says why on the task', async ({ page, request }) => {
  await openNewTask(page)
  await newTaskPrompt(page).fill(`Gone branch ${Date.now().toString(36)}`)
  await page.getByRole('button', { name: 'Save to backlog', exact: true }).click()
  await expect(page).toHaveURL(/\/mobile\/issue\//, { timeout: 30_000 })
  const id = decodeURIComponent(new URL(page.url()).pathname.split('/issue/')[1] ?? '')
  const saved = await request.post(`${HTTP}/trpc/issues.update`, {
    headers: TRPC_REQUEST_HEADERS,
    data: { id, patch: { parentBranch: 'no-such-branch' } },
  })
  expect(saved.ok(), await saved.text()).toBe(true)

  await page.getByRole('button', { name: 'Start with agent', exact: true }).click()
  await page.getByRole('button', { name: 'Start agent', exact: true }).click({ timeout: 30_000 })
  const failed = page.getByTestId('issue-failed-start')
  await expect(failed).toContainText('The agent did not start', { timeout: 60_000 })
  await expect(failed).toContainText('no-such-branch')
  await expect(page.getByRole('button', { name: 'Start with agent', exact: true })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('failed-start.png') })
})

test('a project on two hosts lets the machine be chosen', async ({ page, request }) => {
  test.skip(process.env.PODIUM_E2E_MULTI_MACHINE !== '1', 'requires PODIUM_E2E_MULTI_MACHINE=1')
  // The test server registers the second checkout without scanning its machine,
  // and a phone offers a machine only for a checkout the server has seen.
  const scan = await request.post(`${HTTP}/trpc/discovery.refreshRepos?batch=1`, {
    headers: TRPC_REQUEST_HEADERS,
    // As the app's client sends a call that takes no input.
    data: {},
  })
  expect(scan.ok(), await scan.text()).toBe(true)
  await openNewTask(page)
  const machine = page.getByRole('button', { name: /^Machine, / })
  await page.getByRole('button', { name: /^Project, / }).click()
  await page.getByRole('button', { name: 'shared', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Project, shared' })).toBeVisible()
  // A menu lists what was known when it opened, so a host that arrives a
  // moment later needs it opened again.
  const target = page.getByRole('button', { name: 'E2E Target', exact: true })
  await expect(async () => {
    if (!(await target.isVisible())) {
      const cancel = page.getByRole('button', { name: 'Cancel', exact: true })
      if (await cancel.isVisible()) await cancel.click()
      await machine.click({ timeout: 2_000 })
    }
    await expect(target).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  await target.click()
  await expect(page.getByRole('button', { name: 'Machine, E2E Target' })).toBeVisible()
  // The pick is part of the draft.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('button', { name: 'Machine, E2E Target' })).toBeVisible({
    timeout: 60_000,
  })
})
