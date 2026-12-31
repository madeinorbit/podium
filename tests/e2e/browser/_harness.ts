/**
 * Shared helpers for the browser e2e specs. They drive the real Live UI against the
 * harness relay (tests/e2e/serve-harness.ts) using the `?e2e=1` test API that AgentPanel
 * exposes on `globalThis.__podium` (screenText / state / sendInput / simulateKeyboard).
 *
 * The casts below are type-only and erased at build time, so the functions passed to
 * page.evaluate() run as plain `window.__podium.…()` in the browser.
 */
import { expect, type Locator, type Page } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { loginTestClient } from '../../../apps/server/src/test-support/client-auth'
import { CodexReadinessBoundary } from '../codex-readiness'

/** ws:// origin of the harness relay; PORT lets concurrent harness runs stay isolated. */
export const RELAY =
  process.env.PODIUM_RELAY ?? `ws://localhost:${Number(process.env.PORT ?? 8799)}`
const HTTP = RELAY.replace(/^ws/, 'http')

/** Keep background release offers from covering the settings interaction under test. */
export async function deferUpdateOffers(page: Page): Promise<void> {
  await page.addLocatorHandler(
    page.getByRole('dialog', { name: 'Podium update', exact: true }),
    async (dialog) => {
      await dialog.getByRole('button', { name: 'Later', exact: true }).click()
    },
  )
}

interface PodiumTestApi {
  screenText(): string
  screenHash(opts?: { dropDim?: boolean }): string
  composerInputReady(kind: string): boolean
  state(): { cols: number; rows: number; role: string; sessionId?: string }
  sendInput(data: string): void
  simulateKeyboard(inset: number): void
}
type TestWindow = Window & { __podium?: PodiumTestApi }

/** Open the Live UI home pointed at the harness relay, with the e2e test API enabled. */
export async function openHome(page: Page, surface: 'auto' | 'desktop' = 'auto'): Promise<void> {
  await deferUpdateOffers(page)
  // Force the native terminal view: these specs drive the real PTY substrate
  // (the test API lives on the mounted xterm session), so pin the panel mode
  // through the same persistence channel a user would, rather than a production
  // E2E branch in the app. Must run before app code, so before goto.
  await page.addInitScript(() => localStorage.setItem('podium.panelModeDefault', 'native'))
  // A password inherited by the isolated server enables the production cookie
  // gate. Authenticate through the real route and install its real session
  // cookie before app code opens `/auth/status` and `/client`.
  const password = process.env.PODIUM_PASSWORD?.trim()
  if (password) {
    const login = await loginTestClient({ origin: HTTP, password })
    await page.context().addCookies([
      {
        name: login.cookieName,
        value: login.cookieValue,
        url: HTTP,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
  }
  // The phone's default entry is Expo. A spec that drives the web panel
  // controls needs the same desktop escape as a user on that viewport.
  const desktop = surface === 'desktop' ? '&desktop=1' : ''
  await page.goto(`/?server=${RELAY}&e2e=1${desktop}`)
  // Wait for the app to finish its cold-start load. The loading screen shows
  // "Loading Podium…" — wait until that is GONE (i.e. the .app-loading element
  // has been removed from the DOM), which means the app shell has rendered.
  // Fallback: if the loading element never appeared, just check it's gone anyway.
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 45_000,
  })

  const repoDialog = page.getByRole('dialog', { name: 'Find repositories' })
  if (await repoDialog.isVisible().catch(() => false)) {
    await repoDialog.getByRole('button', { name: 'Close' }).click()
  }
}

/** Open the Live UI and enter a workspace. */
export async function openApp(page: Page): Promise<void> {
  await openHome(page, 'desktop')
  await gotoWorkspace(page)
}

/**
 * Enter the current task's workspace from the work list, or launch a draft
 * through the task composer when the list is empty. The panel control is the
 * workspace's ready boundary. Phone browser proofs address Expo routes directly.
 */
export async function gotoWorkspace(page: Page): Promise<void> {
  // If the "New panel" button is already visible we're already in the workspace.
  const newPanelBtn = page.locator('button[aria-label="New panel"]:visible').first()
  if (await newPanelBtn.isVisible().catch(() => false)) {
    return
  }

  // Desktop layout renders an <aside> sidebar. Mobile renders MobileApp without
  // one; there the work list is the home view, so navigate to it first.
  const sidebar = page.getByRole('complementary').first()
  const mobileShell = page.locator('.mobile-shell')
  // The loading element can disappear before the React shell mounts. Wait for
  // either real layout instead of guessing mobile when desktop is merely slow.
  await sidebar
    .or(mobileShell)
    .first()
    .waitFor({ state: 'visible', timeout: 60_000 })
    .catch(async (cause: unknown) => {
      const said = await page.locator('body').innerText()
      throw new Error(`The app showed no workspace. The page said: ${said.slice(0, 600)}`, {
        cause,
      })
    })
  const onDesktop = await sidebar.isVisible()
  const list = onDesktop ? sidebar : mobileShell
  if (!onDesktop) await page.locator('button[title="Tasks"]').click({ timeout: 15_000 })

  // The composer may already be open for an empty project. Use its stable
  // launch boundary; its accessible name changes for retries and empty prompts.
  const launch = page.getByTestId('cold-start-launch').first()
  if (await launch.isVisible()) {
    await launch.click({ timeout: 30_000 })
  } else {
    const firstRow = list.getByTestId('unified-issue-row').first()
    const rowVisible = await firstRow
      .waitFor({ state: 'visible', timeout: 15_000 })
      .then(() => true)
      .catch(() => false)
    if (rowVisible) {
      await firstRow.locator('button.flex-1').first().click()
    } else {
      await list.getByTestId('new-task-button').click({ timeout: 15_000 })
      await launch.click({ timeout: 30_000 })
    }
  }
  // Confirm the workspace loaded by waiting for the "New panel" button.
  await newPanelBtn.waitFor({ state: 'visible', timeout: 15_000 })
}

/** Launch the same empty draft that the former sidebar split button created.
 * Return the selected project label for checks that compare worklist consumers. */
export async function launchDraft(page: Page, project?: RegExp): Promise<string> {
  const composer = page.getByTestId('cold-start-deck')
  if (!(await composer.isVisible())) {
    await page.locator('aside').first().getByTestId('new-task-button').click()
  }
  const choice = composer.getByRole('button', { name: /^Project:/ })
  await expect(choice).toBeVisible()
  if (project) {
    await choice.click()
    await page.getByRole('menuitem', { name: project }).click()
    await expect(choice).toContainText(project)
  }
  const name = (await choice.innerText()).trim()
  await composer.getByTestId('cold-start-launch').click()
  return name
}

/** Open the workspace through the current task-first launch path. */
export async function openWorkspace(page: Page): Promise<void> {
  await openHome(page, 'desktop')
  await gotoWorkspace(page)
}

/**
 * Unfold the Flight Deck when it boots folded, so the engraved glow surface
 * is mounted (POD-4733). No-op when already open.
 */
export async function expandFlightDeckIfFolded(page: Page): Promise<void> {
  const shell = page.locator('[data-flight-deck-shell]')
  await expect(shell).toBeVisible({ timeout: 15_000 })
  if ((await shell.getAttribute('data-flight-deck-shell')) === 'folded')
    await page.getByRole('button', { name: 'Open flight deck', exact: true }).click()
  await expect(shell).toHaveAttribute('data-flight-deck-shell', 'open')
}

/** Every session the harness server knows, whatever a page shows. */
async function sessionIds(page: Page): Promise<ReadonlySet<string>> {
  const response = await page.request.get(`${HTTP}/trpc/sessions.list`, {
    headers: TRPC_REQUEST_HEADERS,
  })
  if (!response.ok()) throw new Error(`sessions.list -> ${response.status()}`)
  const body = (await response.json()) as { result: { data: { sessionId: string }[] } }
  return new Set(body.result.data.map((session) => session.sessionId))
}

/** Create a session of the given kind and wait for its test API to attach. */
export async function newSession(
  page: Page,
  kind: 'Claude' | 'Codex' | 'Grok' | 'Shell',
): Promise<void> {
  // The test API follows the ACTIVE panel, and an older panel may set it while the
  // new one mounts, even for the first time when it was still attaching here. So
  // wait for it to name a session the server did not have yet, not merely another
  // one than the page showed a moment ago.
  const before = await sessionIds(page)
  await page.evaluate(() => {
    delete (window as unknown as TestWindow).__podium
  })
  // One path for every kind: the workspace `+` menu lists `New Shell` after the
  // agents (NewPanelMenu). The sidebar's `New Shell in <Repo>` chip and its
  // `Choose agent and repo` menu went with f22417ba3.
  const trigger = page.locator('button[aria-label="New panel"]:visible').first()
  await trigger.press('ArrowDown', { timeout: 15_000 })
  const item = page.getByRole('menuitem', { name: `New ${kind}` })
  await item.waitFor({ state: 'visible', timeout: 10_000 })
  // The real click a user performs. A dispatched click was used to dodge the item
  // detaching as the pick re-renders the sidebar, but it does not reliably select:
  // it left the menu open with nothing spawned, and a dispatched `New Shell`
  // spawned without activating. The item may detach mid-click, so a click error
  // is not the verdict; the attach below is.
  const disabled = await item.isDisabled()
  const clicked = await item.click({ timeout: 10_000 }).then(() => true, () => false)
  const deadline = Date.now() + 20_000
  for (;;) {
    const active = await page.evaluate(
      () => (window as unknown as TestWindow).__podium?.state().sessionId,
    )
    if (active !== undefined && !before.has(active)) break
    if (Date.now() > deadline) {
      const response = await page.request.get(`${HTTP}/trpc/sessions.list`, { headers: TRPC_REQUEST_HEADERS })
      const sessions = (await response.json()).result.data as {sessionId: string; status: string}[]
      const created = sessions.filter(row => !before.has(row.sessionId))
      const states = created.map(row => row.status).join(',') || 'no new sessions'
      throw new Error(`newSession(${kind}): terminal did not attach (disabled ${disabled}, clicked ${clicked}, ${states})`)
    }
    // The test API lives on the terminal view. A panel opens in Chat when the
    // account's view default says so, and that default is synced ui-state: the
    // localStorage pin in openHome only seeds it, so one suite that picked Chat
    // puts every later suite on the lane's shared server in Chat. Pick CLI, as
    // an operator would.
    const cli = page.locator('[data-testid="mode-native"][aria-selected="false"]:visible').first()
    if (await cli.isVisible().catch(() => false)) await cli.click().catch(() => {})
    await page.waitForTimeout(250)
  }
  await page.waitForTimeout(800)
}

const CODEX_READY_QUIET_MS = 1_500

/**
 * Wait for Codex's real input boundary, not merely a non-empty terminal. A
 * redraw changes the dim-stripped screen hash and restarts the quiet window, so
 * MCP startup cannot paint a transient composer and race the synthetic send.
 */
export async function waitForCodexReady(page: Page): Promise<void> {
  const boundary = new CodexReadinessBoundary(CODEX_READY_QUIET_MS)
  await expect
    .poll(
      async () => {
        const sample = await page.evaluate(() => {
          const api = (window as unknown as TestWindow).__podium
          return {
            ready: api?.composerInputReady('codex') ?? false,
            hash: api?.screenHash({ dropDim: true }) ?? '',
          }
        })
        return boundary.observe(sample, Date.now())
      },
      { timeout: 120_000, intervals: [100, 200, 300] },
    )
    .toBe(true)
}

export const podium = {
  screen: (page: Page): Promise<string> =>
    page.evaluate(() => (window as unknown as TestWindow).__podium?.screenText() ?? ''),
  cols: (page: Page): Promise<number> =>
    page.evaluate(() => (window as unknown as TestWindow).__podium?.state().cols ?? 0),
  send: (page: Page, data: string): Promise<void> =>
    page.evaluate((d) => (window as unknown as TestWindow).__podium?.sendInput(d), data),
  /** Wait until cols differs from `prev` (the terminal has refit after a viewport change). */
  waitRefit: (page: Page, prev: number): Promise<unknown> =>
    page.waitForFunction(
      (c) => (window as unknown as TestWindow).__podium?.state().cols !== c,
      prev,
      { timeout: 10_000 },
    ),
}

/** Classify a dialog refusal without including its user-supplied values in CI. */
export async function expectCreated(dialog: Locator): Promise<void> {
  try {
    await expect(dialog).toBeHidden({ timeout: 15_000 })
  } catch (cause) {
    const message = (await dialog.locator('.text-destructive, .text-red-500, [role=alert]').allTextContents()).join(' ')
    const categories = [
      'unavailable', 'failed to fetch', 'unknown', 'not found', 'invalid', 'expected',
      'not allowed', 'permission', 'forbidden', 'unauthorized', 'unsupported', 'cannot',
      'undefined', 'not a function', 'network', 'unrecognized', 'version',
      'workspace', 'machine', 'placement', 'project', 'repo', 'branch', 'missing', 'required',
      'duplicate', 'previous', 'load failed', 'failed to parse', 'command', 'submit',
      'revision', 'conflict', 'method', 'origin', 'policy', 'offline', 'fetch',
      'mutation', 'database', 'constraint', 'key', 'read only', 'read-only', 'denied',
      'unhandled', 'serialization', 'too long', 'must', 'at least', 'maximum', 'limit',
      'headers', 'sign in', 'logged', 'operator', 'account', 'session', 'no procedure',
      'not supported', 'request', 'action', 'bad input', 'replica', 'cloud',
    ].filter(word => message.toLowerCase().includes(word))
    const buttons = await dialog.getByRole('button', {name: /Creat/}).all()
    const disabled = await Promise.all(buttons.map(b => b.isDisabled()))
    throw new Error(`Create dialog still open. Matched ${await dialog.count()}, submit disabled ${disabled.join(',')}. Refusal categories ` +
      (message ? categories.join(', ') || 'unclassified' : 'no visible refusal'), { cause })
  }
}
