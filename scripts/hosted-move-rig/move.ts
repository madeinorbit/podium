/**
 * THE MOVE THROUGH THE REAL SCREENS, as the owner makes it, in a browser:
 *
 *   1. On the hosted account page: sign in, "Move a self-hosted workspace here", name the
 *      workspace, "Get an import grant", read the grant once.
 *   2. On the self-hosted web client: sign in, Settings → Machines → "Move server", choose
 *      "Podium Cloud", enter its API address and the grant, type the confirmation, "Move to Podium
 *      Cloud".
 *   3. Watch the progress until "The workspace is on Podium Cloud now" or a refusal: every step
 *      the screen shows, when it started and ended, and the bytes and rows it reports.
 *
 * Writes RIG_OUT/timeline.json and a screenshot per step (the grant is masked before any shot).
 * The old address is read every 5 s: its first 410 is the commit as an outsider sees it, and the
 * open tab is given RIG_NOTICE_MS (default 2 min) after it to show the moved notice.
 *
 *   bun scripts/hosted-move-rig/move.ts
 *     RIG_SOURCE   the self-hosted address           (http://<VM A>:18787)
 *     RIG_APP      the hosted account page's origin  (https://<VM B>:7443)
 *     RIG_API      the address entered on the self-hosted screen (https://<VM B>:7444)
 *     RIG_PASSWORD the self-hosted first administrator's password
 *     RIG_OWNER_EMAIL, RIG_OWNER_PASSWORD  the owner's hosted account
 *     RIG_SLUG     the workspace's hosted name       RIG_OUT  where evidence goes
 *     RIG_STOP_AT  optional: stop watching once this step is running (a failure run kills then)
 *     RIG_GRANT    optional: skip step 1 and use this grant (a second move after an abort)
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Page } from '@playwright/test'

const need = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}
const SOURCE = need('RIG_SOURCE')
const APP = need('RIG_APP')
const API = need('RIG_API')
const OUT = need('RIG_OUT')
const SLUG = need('RIG_SLUG')
const STOP_AT = process.env.RIG_STOP_AT
const TIMEOUT_MS = Number(process.env.RIG_MOVE_TIMEOUT_MS ?? 60 * 60_000)
const NOTICE_MS = Number(process.env.RIG_NOTICE_MS ?? 120_000)
mkdirSync(OUT, { recursive: true })
const t0 = Date.now()
const events: Record<string, unknown>[] = []
const event = (what: string, data: Record<string, unknown> = {}) => {
  const entry = { at: new Date().toISOString(), s: (Date.now() - t0) / 1000, what, ...data }
  events.push(entry)
  console.log(JSON.stringify(entry))
}
const save = () =>
  writeFileSync(
    join(OUT, 'timeline.json'),
    JSON.stringify({ slug: SLUG, api: API, events }, null, 2),
  )
let shot = 0
const screenshot = async (page: Page, name: string) => {
  shot++
  const file = join(OUT, `${String(shot).padStart(2, '0')}-${name}.png`)
  await page.screenshot({ path: file, fullPage: false }).catch(() => {})
  return file
}

const browser = await chromium.launch()
// The rig's hosted side has its own certificate authority; the browser is told to accept it.
const context = await browser.newContext({
  ignoreHTTPSErrors: true,
  viewport: { width: 1440, height: 900 },
})
try {
  // ---- 1. the grant on the hosted account page --------------------------------------------
  let grant = process.env.RIG_GRANT
  if (!grant) {
    const account = await context.newPage()
    await account.goto(`${APP}/account/sign-in`)
    await account.locator('input[name="email"]').fill(need('RIG_OWNER_EMAIL'))
    await account.locator('input[name="password"]').fill(need('RIG_OWNER_PASSWORD'))
    await account.getByRole('button', { name: 'Sign in' }).click()
    // The section is on the organization's page. A new account lands on "Name your workspace",
    // which links to it; an account with workspaces reaches it by Organizations → its name.
    const first = account.getByRole('link', { name: 'Get an import grant' })
    // Wait for a link to follow, not the list's heading: the workspace list shows its heading
    // while it loads and may then send a new account on to "Name your workspace".
    const org = account.locator('ul.link-list a[href^="/org/"]').first()
    await first.or(org).first().waitFor({ timeout: 60_000 })
    await screenshot(account, 'hosted-landing')
    if (await first.isVisible()) await first.click()
    else await org.click()
    await account
      .getByRole('heading', { name: 'Move a self-hosted workspace here' })
      .waitFor({ timeout: 60_000 })
    const section = account.locator('form', {
      has: account.getByRole('button', { name: 'Get an import grant' }),
    })
    await section.locator('input[name="slug"]').fill(SLUG)
    await screenshot(account, 'hosted-grant-form')
    await section.getByRole('button', { name: 'Get an import grant' }).click()
    const field = account.getByRole('textbox', { name: 'Import grant', exact: true })
    await field.waitFor({ timeout: 30_000 })
    grant = await field.inputValue()
    await field.evaluate((input: HTMLInputElement) => {
      input.type = 'password'
    })
    await screenshot(account, 'hosted-grant-issued')
    event('grant issued', { slug: SLUG, grantChars: grant.length })
    await account.close()
  }

  // ---- 2. the start on the self-hosted settings screen --------------------------------------
  const page = await context.newPage()
  await page.goto(SOURCE)
  // The first administrator, made by the first-run setup, has a password and no e-mail address.
  const password = page.getByLabel('Password')
  if (
    await password.waitFor({ timeout: 20_000 }).then(
      () => true,
      () => false,
    )
  ) {
    await password.fill(need('RIG_PASSWORD'))
    await screenshot(page, 'source-sign-in')
    await page.getByLabel('Log in').click()
    await password.waitFor({ state: 'detached', timeout: 30_000 })
  }
  await page.goto(`${SOURCE}/settings/machines`)
  await page.getByRole('button', { name: 'Move server' }).click({ timeout: 60_000 })
  await page.getByLabel('Podium Cloud', { exact: true }).check()
  await page.getByLabel(/^Podium Cloud (API )?address$/).fill(API)
  await page.getByLabel('Import grant').fill(grant)
  await page.getByLabel(/^Type .* to confirm$/).fill('MOVE TO PODIUM CLOUD')
  await screenshot(page, 'source-move-form')
  event('start clicked')
  await page.getByRole('button', { name: 'Move to Podium Cloud' }).click()

  // ---- 3. the progress ----------------------------------------------------------------------
  const seen = new Map<string, string>()
  let lastSent = ''
  const deadline = Date.now() + TIMEOUT_MS
  let outcome = 'timeout'
  let lastHealth = 0
  let committedAt = 0
  while (Date.now() < deadline) {
    const steps = await page
      .locator('[data-operation-step]')
      .evaluateAll((nodes) =>
        nodes.map((node) => ({
          id: node.getAttribute('data-operation-step') ?? '',
          state: node.getAttribute('data-operation-state') ?? '',
          title: (node.textContent ?? '').trim().slice(0, 120),
        })),
      )
      .catch(() => [])
    for (const step of steps) {
      if (seen.get(step.id) === step.state) continue
      seen.set(step.id, step.state)
      event('step', step)
      if (step.state === 'running' || step.state === 'failed' || step.state === 'stalled')
        await screenshot(page, `step-${step.id}-${step.state}`)
      if (STOP_AT && step.id === STOP_AT && step.state === 'running') outcome = `reached ${STOP_AT}`
    }
    const sent =
      (await page
        .getByText(/^Sent .* MB of .* MB/)
        .first()
        .textContent({ timeout: 200 })
        .catch(() => '')) ?? ''
    if (sent && sent !== lastSent) {
      lastSent = sent
      event('progress', { text: sent.trim() })
    }
    if (outcome.startsWith('reached')) break
    if (
      await page
        .getByText('The workspace is on Podium Cloud now')
        .isVisible()
        .catch(() => false)
    ) {
      outcome = 'moved'
      break
    }
    // Once the move commits, the old address answers every request "moved" (410): the open
    // screen is replaced by the notice before the progress can show its last step.
    if (
      await page
        .getByRole('heading', { name: 'This workspace moved to Podium Cloud' })
        .isVisible()
        .catch(() => false)
    ) {
      outcome = 'moved, notice shown'
      break
    }
    // At the commit the source sends its open tabs to Podium Cloud's app (POD-9151): the tab
    // leaves the old address. The API's address, or a claim page, is a person's dead end.
    const at = new URL(page.url())
    if (at.origin !== new URL(SOURCE).origin && at.protocol !== 'about:') {
      const onApp =
        at.origin === new URL(APP).origin && !at.pathname.includes('server-transfer-claim')
      // Arriving is not enough: the person must be able to go on there, at the sign-in or in
      // the workspace, not on an error page.
      let usable = false
      let headings: string[] = []
      if (onApp) {
        const signIn = await page
          .getByRole('heading', { name: /sign in|your workspaces/i })
          .or(page.locator('input[name="email"], input[name="password"]'))
          .first()
          .waitFor({ timeout: 30_000 })
          .then(
            () => true,
            () => false,
          )
        headings = await page
          .getByRole('heading')
          .allTextContents()
          .catch(() => [])
        const refused = headings.some((h) => /would not|refused|went wrong/i.test(h))
        usable = !refused && (signIn || new URL(page.url()).pathname.startsWith('/w/'))
      }
      outcome = usable
        ? 'moved, open tab on the app'
        : onApp
          ? 'moved, open tab on the app shows no way on'
          : 'moved, open tab left for another address'
      event('open tab moved', {
        origin: at.origin,
        path: at.pathname,
        onApp,
        usable,
        headings: headings.slice(0, 3),
      })
      await screenshot(page, 'open-tab-landed')
      break
    }
    // The old address answers 410 once the move committed. The open tab should then show the
    // notice; if it has not within NOTICE_MS, that is recorded and the watch ends.
    if (Date.now() - lastHealth > 5_000) {
      lastHealth = Date.now()
      const status = await fetch(`${SOURCE}/health`)
        .then((response) => response.status)
        .catch(() => 0)
      if (status === 410 && committedAt === 0) {
        committedAt = Date.now()
        event('old address answers moved', { status })
        await screenshot(page, 'open-tab-at-commit')
      }
    }
    if (committedAt && Date.now() - committedAt > NOTICE_MS) {
      outcome = 'moved, open tab shows no notice'
      break
    }
    const alert = await page
      .getByRole('alert')
      .first()
      .textContent({ timeout: 200 })
      .catch(() => null)
    if (alert && steps.some((step) => step.state === 'failed')) {
      outcome = 'failed'
      event('refusal', { text: alert.trim() })
      break
    }
    save()
    await page.waitForTimeout(500)
  }
  await screenshot(page, `source-${outcome.replace(/\s+/g, '-')}`)
  const notice = await page
    .locator('[role="status"]')
    .first()
    .textContent()
    .catch(() => null)
  event('outcome', { outcome, notice: notice?.trim().slice(0, 400) ?? null })
  save()
  // A stopped move (POD-9143): the screen says the server serves again and keeps the refusal,
  // and a reload shows both again from the operation's stored outcome.
  if (outcome === 'failed') {
    const stoppedLine = 'The move stopped. This server is serving the workspace again.'
    const shows = async () => ({
      stopped: await page
        .getByText(stoppedLine)
        .isVisible()
        .catch(() => false),
      refusal:
        (
          await page
            .getByRole('alert')
            .first()
            .textContent({ timeout: 2_000 })
            .catch(() => null)
        )
          ?.trim()
          .slice(0, 400) ?? null,
    })
    const before = await shows()
    await page.reload()
    await page
      .getByText(stoppedLine)
      .waitFor({ timeout: 30_000 })
      .catch(() => {})
    const afterReload = await shows()
    await screenshot(page, 'source-stopped-after-reload')
    event('stopped screen', { before, afterReload })
    save()
  }
  if (outcome === 'timeout') process.exitCode = 1
} catch (error) {
  // What each open screen showed when the driver gave up.
  for (const [index, open] of context.pages().entries())
    await screenshot(open, `failed-page-${index}`)
  event('driver failed', { error: String((error as Error)?.message ?? error).slice(0, 600) })
  process.exitCode = 1
} finally {
  save()
  await browser.close()
}
