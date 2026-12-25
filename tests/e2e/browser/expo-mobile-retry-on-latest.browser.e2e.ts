import { type APIRequestContext, expect, type Route, test } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { RELAY } from './_harness'
import { replicaDurable } from './_phone-profile'

/**
 * "Retry on latest" in the phone's Settings, against the real server: every
 * answer here is the server's own. The browser only holds the rename against the
 * revision it was opened on, as an edit that guards its text does, so that a
 * second writer makes it a real conflict.
 */
test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Pixel Chromium proof',
)
test.use({ serviceWorkers: 'block' })
test.setTimeout(180_000)
const HTTP = RELAY.replace(/^ws/, 'http')
const SYNC_SUBMIT = /\/trpc\/[^?]*sync\.submit/

interface Submitted {
  input: { patch?: { title?: string }; expectedRevision?: number }
}

async function rpc<T>(
  request: APIRequestContext,
  procedure: string,
  input: unknown,
  query = false,
): Promise<T> {
  const result = query
    ? await request.get(
        `${HTTP}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`,
        { headers: TRPC_REQUEST_HEADERS },
      )
    : await request.post(`${HTTP}/trpc/${procedure}`, { data: input })
  if (!result.ok()) throw new Error(`${procedure}: ${result.status()} ${await result.text()}`)
  return (await result.json()).result.data as T
}

test('a rename somebody else saved before goes through on Retry on latest, after a second conflict too', async ({
  page,
  context,
  request,
}) => {
  const repos = await rpc<string[]>(request, 'repos.list', {}, true)
  const title = `Retry on latest ${Date.now().toString(36)}`
  const mine = `${title} mine`
  const issue = await rpc<{ id: string }>(request, 'issues.create', {
    repoPath: repos[0],
    title,
    startNow: true,
  })
  const current = () =>
    rpc<{ title: string; revision: number }>(request, 'issues.get', { id: issue.id }, true)
  const someoneElseSaves = (theirs: string) =>
    rpc(request, 'issues.update', { id: issue.id, patch: { title: theirs } })
  try {
    await page.goto(`/mobile/settings/version?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText('Sync cursor')).toBeVisible({ timeout: 60_000 })
    await replicaDurable(page)
    await page.goto(`/mobile/work?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
    const row = page.getByRole('button', { name: new RegExp(`^(?:[A-Z]+-\\d+|#\\d+) ${title}`) })
    await expect(row).toBeVisible({ timeout: 60_000 })

    const opened = (await current()).revision
    const renames: { named: number | undefined; answer: string }[] = []
    let guarded = true
    await page.route(SYNC_SUBMIT, async (route: Route) => {
      const body = (route.request().postDataJSON() ?? {}) as Record<string, Submitted>
      const commands = ('input' in body ? [body] : Object.values(body)) as Submitted[]
      const rename = commands.find((command) => command.input?.patch?.title === mine)
      if (rename === undefined) return await route.continue()
      const named = rename.input.expectedRevision
      if (guarded && named === undefined) rename.input.expectedRevision = opened
      const response = await route.fetch({ postData: JSON.stringify(body) })
      const text = await response.text()
      renames.push({
        named,
        answer: /"outcome":"applied"/.test(text)
          ? 'applied'
          : (/"kind":"([a-z-]+)"/.exec(text)?.[1] ?? text),
      })
      await route.fulfill({ response, body: text })
    })

    const cdp = await context.newCDPSession(page)
    await row.click({ trial: true })
    const box = await row.boundingBox()
    if (!box) throw new Error('Missing phone work row')
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    })
    await expect(page.getByRole('button', { name: 'Rename', exact: true })).toBeVisible()
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    await page.getByRole('button', { name: 'Rename', exact: true }).tap()
    await page.getByRole('textbox', { name: 'Rename task', exact: true }).fill(mine)
    await someoneElseSaves(`${title} theirs`)
    await page.getByRole('button', { name: 'Rename', exact: true }).tap()
    await expect.poll(() => renames).toEqual([{ named: undefined, answer: 'conflict' }])

    await page.goto(`/mobile/settings?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
    const card = page.getByTestId('outbox-recovery-card')
    const retry = card.getByRole('button', { name: 'Retry on latest', exact: true })
    await expect(card).toContainText(mine, { timeout: 30_000 })
    await expect(card).toContainText('Someone else saved first')

    // A second writer in between: refused again, and the Retry is still there.
    await someoneElseSaves(`${title} theirs again`)
    await retry.tap()
    await expect.poll(() => renames.map((sent) => sent.answer)).toEqual(['conflict', 'conflict'])
    await expect(retry).toBeVisible()
    expect((await current()).title).toBe(`${title} theirs again`)

    guarded = false
    await retry.tap()
    await expect.poll(() => renames).toHaveLength(3)
    expect(renames[2]).toEqual({ named: undefined, answer: 'applied' })
    await expect(card).toHaveCount(0)
    expect((await current()).title).toBe(mine)
    await page.goto(`/mobile/work?server=${RELAY}`, { waitUntil: 'domcontentloaded' })
    const renamed = page.getByRole('button', { name: new RegExp(`^\\S+ ${mine}$`) })
    await expect(renamed).toBeVisible({ timeout: 30_000 })
    await expect(renamed.getByTestId('not-saved')).toHaveCount(0)
  } finally {
    await rpc(request, 'issues.delete', { id: issue.id })
  }
})
