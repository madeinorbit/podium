import { expect, type Page, test } from '@playwright/test'
import { HttpBootstrapSource } from '@podium/client-core/sync-stream'
import { makeTrpc } from '../../../apps/web/src/app/trpc'
import { nativeAccountId } from '../../../packages/runtime/src/settings'
import { E2E_LONG_IDENTITY_EMAIL } from '../account-identity-fixture'
import { deferUpdateOffers, RELAY } from './_harness'

type Trpc = ReturnType<typeof makeTrpc>
type Values = Readonly<Record<string, unknown>>
type Change = { entity: string; id: string; op: string; value?: Record<string, unknown> }
interface SyncApi {
  sync: {
    submit: { mutate(input: unknown): Promise<{ outcome: string }> }
  }
}
const sync = (trpc: Trpc) => (trpc as unknown as SyncApi).sync

/** Read the two preference collections through the client's current transport. */
async function records(): Promise<Change[]> {
  const source = new HttpBootstrapSource({
    origin: RELAY.replace(/^ws/, 'http'),
    clientType: 'browser',
    streamingFetch: { fetch },
  })
  const latest = new Map<string, Change>()
  for await (const chunk of source.collections([
    { collection: 'userPreferences.all', args: {}, part: 'main' },
    { collection: 'instancePreferences.all', args: {}, part: 'main' },
  ])) {
    for (const change of chunk.changes) {
      if (change.op !== 'upsert') continue
      latest.set(`${change.entity}\n${change.entityId}`, {
        entity: change.entity,
        id: change.entityId,
        op: change.op,
        value: change.payload as Record<string, unknown> | undefined,
      })
    }
  }
  return [...latest.values()].filter((change) => change.op === 'upsert')
}

/** My personal settings record: the one `userPreferences` row I can see. */
async function myPreferences(): Promise<Change> {
  const mine = (await records()).filter((change) => change.entity === 'userPreferences')
  const [only] = mine
  if (mine.length !== 1 || only === undefined) {
    throw new Error(`expected my one settings record, saw ${mine.length}`)
  }
  return only
}

/** The instance settings record, flat by leaf path. */
async function instancePreferences(): Promise<Record<string, unknown>> {
  const record = (await records()).find((change) => change.entity === 'instancePreferences')
  if (!record?.value) throw new Error('the instance settings record is not on the log')
  return record.value
}

/** A record edit on sync.submit, as the outbox drain sends it: `null` resets a leaf. */
async function edit(trpc: Trpc, command: string, id: string, values: Values): Promise<void> {
  const patch: Record<string, unknown> = {}
  const unset: string[] = []
  for (const [path, value] of Object.entries(values)) {
    if (value === null && command === 'records.userPreferences.edit') unset.push(path)
    else patch[path] = value
  }
  const reply = await sync(trpc).submit.mutate({
    mutationId: crypto.randomUUID(),
    command,
    version: 1,
    input: { id, patch, ...(unset.length > 0 ? { unset } : {}) },
  })
  if (reply.outcome !== 'applied') throw new Error(`${command} refused: ${JSON.stringify(reply)}`)
}

/** Seed my personal settings (the `userPreferences` record). */
async function setMyPreferences(trpc: Trpc, values: Values): Promise<void> {
  const response = await fetch(`${RELAY.replace(/^ws/, 'http')}/auth/status`)
  const identity = (await response.json()) as { userId?: string }
  if (!response.ok || !identity.userId) throw new Error('the harness caller is not signed in')
  await edit(trpc, 'records.userPreferences.edit', identity.userId, values)
}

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
