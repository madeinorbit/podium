import { expect, type Page, test } from '@playwright/test'
import { myPreferences, instancePreferences, edit, setMyPreferences } from './_preferences'
import { makeTrpc } from '../../../apps/web/src/app/trpc'
import { nativeAccountId } from '../../../packages/runtime/src/settings'
import { E2E_LONG_IDENTITY_EMAIL } from '../account-identity-fixture'
import { deferUpdateOffers, RELAY } from './_harness'

test.skip(
  ({ isMobile }) => isMobile,
  'desktop test (the Settings nav button lives in the top bar; POD-318 moved it out of the <aside> Sidebar, and POD-420 repointed these locators)',
)
test.describe.configure({ timeout: 90_000 })
test.beforeEach(async ({ page }) => deferUpdateOffers(page))

async function openShell(page: Page): Promise<void> {
  await page.addInitScript(() => {
    ;(window as Window & { __PODIUM_SKIP_SETUP__?: boolean }).__PODIUM_SKIP_SETUP__ = true
  })
  await page.goto(`/?server=${RELAY}&e2e=1`)
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 45_000,
  })
  await page.locator('aside').first().waitFor({ state: 'visible', timeout: 15_000 })
}

async function openAgents(page: Page) {
  await page.getByRole('banner').getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Agents', exact: true }).click()
  return settings
}

function section(page: Page, name: string) {
  return page
    .getByRole('dialog', { name: 'Settings' })
    .getByRole('heading', { name, exact: true })
    .locator('xpath=ancestor::section[1]')
}

function newSessionsSection(page: Page) {
  return section(page, 'New sessions')
}

function credentialsSection(page: Page) {
  return section(page, 'Your credentials')
}

test('found-login identity labels render when available', async ({ page }) => {
  const trpc = makeTrpc(RELAY.replace(/^ws/, 'http'))
  const accounts = await trpc.credentials.list.query()
  // The harness always seeds the long-identity login (POD-4730) — match that
  // address itself, never host state. A missing seed is a harness failure, so
  // fail loudly instead of skipping.
  const rows = accounts.filter((account) => account.identity.email === E2E_LONG_IDENTITY_EMAIL)
  expect(rows.length).toBeGreaterThan(0)

  await page.setViewportSize({ width: 1280, height: 900 })
  await openShell(page)
  await page
    .getByRole('banner')
    .getByRole('button', { name: 'Settings', exact: true })
    .click({ timeout: 15_000 })
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Credentials', exact: true }).click()

  const section = credentialsSection(page)
  const value = section
    .locator('.settings-entity-title .font-mono')
    .filter({ hasText: E2E_LONG_IDENTITY_EMAIL })
  await expect(value).toBeVisible()
  // The full identity fits the row without clipping, even for the long fixture.
  const layout = await value.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    whiteSpace: getComputedStyle(element).whiteSpace,
  }))
  // Overflow first: it is the design guarantee. whiteSpace pins the mechanism
  // (a nowrap "fix" must fail here too, not silently satisfy the pixels).
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1)
  expect(layout.whiteSpace).toBe('normal')
})

test('new sessions allows effort with automatic model selection', async ({ page }) => {
  const trpc = makeTrpc(RELAY.replace(/^ws/, 'http'))
  await setMyPreferences(trpc, {
    'roles.coding.accountId': nativeAccountId('codex'),
    'roles.coding.model': 'auto',
    'roles.coding.effort': 'auto',
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await openShell(page)

  await openAgents(page)
  const section = newSessionsSection(page)
  await expect(section.getByRole('button', { name: 'Model', exact: true })).toContainText('Auto')
  const effort = section.locator('fieldset[aria-label="Effort"]')
  await expect(effort).toBeVisible()
  await expect(section.getByText('Subagent model', { exact: true })).toHaveCount(0)
  await effort.getByRole('button', { name: 'Extra high', exact: true }).click()
  await expect(page.getByText('Saved', { exact: true }).last()).toBeVisible({ timeout: 10_000 })

  await expect
    .poll(async () => (await myPreferences()).value)
    .toMatchObject({ 'roles.coding.model': 'auto', 'roles.coding.effort': 'xhigh' })
})

test('new sessions exposes and persists both Grok implementation models', async ({ page }) => {
  const trpc = makeTrpc(RELAY.replace(/^ws/, 'http'))
  await setMyPreferences(trpc, {
    'roles.coding.accountId': nativeAccountId('grok'),
    'roles.coding.model': 'auto',
    'roles.coding.effort': 'auto',
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await openShell(page)

  await openAgents(page)
  const section = newSessionsSection(page)
  // The role model precedes the optional subagent model.
  // role picker is first, as in the effort test above.
  const model = section.getByRole('button', { name: 'Model', exact: true })
  await model.click()

  await expect(page.getByRole('menuitem', { name: /^(grok-4\.5|Grok 4\.5)$/ })).toBeVisible()
  const composer = page.getByRole('menuitem', {
    name: /^(grok-composer-2\.5-fast|Composer 2\.5 Fast)$/,
  })
  await expect(composer).toBeVisible()
  await composer.click()
  await expect(page.getByText('Saved', { exact: true }).last()).toBeVisible({ timeout: 10_000 })

  await expect
    .poll(async () => (await myPreferences()).value)
    .toMatchObject({
      'roles.coding.accountId': nativeAccountId('grok'),
      'roles.coding.model': 'grok-composer-2.5-fast',
    })
})

test('idle-session convergence target round-trips and renders', async ({ page }) => {
  const trpc = makeTrpc(RELAY.replace(/^ws/, 'http'))
  // hibernation is an instance leaf: the `instancePreferences` record (POD-6677).
  // A null here is the value "no cap", not a reset.
  await edit(trpc, 'records.instancePreferences.edit', 'instance', {
    'hibernation.maxIdleSessions': null,
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await openShell(page)
  await page.getByRole('banner').getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Machines', exact: true }).click()
  const input = settings.getByRole('spinbutton', { name: 'Keep at most' })
  await expect(input).toHaveValue('')
  await expect(
    settings.getByText(/Idle sessions per machine before the oldest are paused/),
  ).toBeVisible()
  await input.fill('12')
  await input.press('Enter')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await expect
    .poll(async () => (await instancePreferences())['hibernation.maxIdleSessions'])
    .toBe(12)
})
