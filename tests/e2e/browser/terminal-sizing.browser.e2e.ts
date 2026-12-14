import type { APIRequestContext } from '@playwright/test'
import { expect, test } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { RELAY } from './_harness'

const HTTP = RELAY.replace(/^ws/, 'http')

/** The server's own view of a session — including what it REFUSED (POD-3239 B6),
 *  which is the only place a request that went nowhere is visible from here. */
async function serverRow(
  request: APIRequestContext,
  name: string,
): Promise<Record<string, unknown> | undefined> {
  const response = await request.get(`${HTTP}/trpc/sessions.list`, {
    headers: TRPC_REQUEST_HEADERS,
  })
  if (!response.ok()) return undefined
  const body = (await response.json()) as {
    result?: { data?: Array<Record<string, unknown>> }
  }
  return body.result?.data?.find((row) => row.name === name)
}

/**
 * THE REPORTED BUG, IN A REAL BROWSER (POD-3239, SPEC-1 acceptance).
 *
 * The complaint: switching a session from chat to the CLI shows a terminal in
 * the top-left quadrant — an 80x24 grid — for a beat before it snaps to the real
 * size. 80x24 is xterm's own constructor default, and under MODEL rule 2 no path
 * may put a buffer at anything but W, so the assertion is flat: after the switch,
 * no grid of 80x24 is ever constructed or applied.
 *
 * WHY THE FIXTURE MATTERS. `PODIUM_E2E_TERMINAL_SIZING=1` leaves the server
 * holding 132x43 — neither xterm's default nor anything this viewport measures
 * to. Against a session sitting at 80x24 these assertions would be vacuous: a
 * buffer born at W and a buffer born at the default would look identical.
 *
 * BOTH SCENARIOS FROM SPEC-0a:
 *   cold — the first-ever switch to the CLI, which MOUNTS the terminal. 0a
 *          confirmed this as a real producer of an 80x24 grid (behind the
 *          startup overlay, corrected 10-14 ms later by a fit).
 *   warm — chat, wait, back to the CLI, with the terminal still mounted. 0a
 *          found no movement here and this pins that it stays that way.
 *
 * The screenshot is an assertion too: `first-frame` is taken as soon as the
 * terminal has content on screen, and the grid it was taken at is asserted from
 * the DOM in the same breath — a picture nobody checks proves nothing.
 */
test.skip(({ isMobile }) => isMobile, 'desktop panel verification')

/**
 * SOFTWARE GL, so the screenshots below contain a terminal.
 *
 * xterm's WebGL renderer paints into a GPU canvas that headless Chromium
 * composites out of band, and `page.screenshot()` captures the page without it —
 * a flat rectangle whatever is on screen. 0a hit the same wall and reached for a
 * CDP screencast; swiftshader is the smaller answer here, and it changes nothing
 * this spec asserts (the grid, not the renderer).
 */
test.use({
  launchOptions: { args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=swiftshader'] },
})

/** The grid PODIUM_E2E_TERMINAL_SIZING leaves the server holding. */
const W = { cols: 132, rows: 43 }

interface Entry {
  event: string
  data: Record<string, unknown>
}

const trace = (page: import('@playwright/test').Page): Promise<Entry[]> =>
  page.evaluate(
    () => (globalThis.__podiumTerminalDiagnostics?.snapshot() ?? []) as unknown as Entry[],
  )

/** The grid a trace entry's view snapshot was at, when it carries one. */
const gridOf = (entry: Entry | undefined): { cols: number; rows: number } | undefined =>
  (entry?.data.view as { grid?: { cols: number; rows: number } } | undefined)?.grid

/** The size of the box xterm actually renders into. Zero until it has laid out,
 *  and renderer-independent — WebGL paints a canvas with no row elements at all,
 *  so counting `.xterm-rows > div` would be asserting which renderer loaded. */
const screenBox = (
  page: import('@playwright/test').Page,
): Promise<{ width: number; height: number }> =>
  page.evaluate(() => {
    const rect = document.querySelector('.xterm-screen')?.getBoundingClientRect()
    return { width: rect?.width ?? 0, height: rect?.height ?? 0 }
  })

/**
 * The grid xterm is at RIGHT NOW, read from the mount's own test API.
 *
 * Deliberately not from the diagnostics: every entry carries a `view` snapshot
 * taken when the entry was RECORDED, so the newest entry describes the view as
 * it was just BEFORE that entry's effect — one apply behind. That off-by-one is
 * easy to read as a stuck terminal, which is exactly the bug this spec is
 * looking for, so the live reading is the one to assert on.
 */
const currentGrid = (
  page: import('@playwright/test').Page,
): Promise<{ cols: number; rows: number } | undefined> =>
  page.evaluate(
    () =>
      (
        globalThis as {
          __podium?: { grid?(): { cols: number; rows: number } }
        }
      ).__podium?.grid?.() as { cols: number; rows: number } | undefined,
  )

/**
 * Wait until the buffer has arrived at the size this client last ASKED for.
 *
 * That is the end-state property worth waiting on — whatever a viewer last
 * asked for, the buffer ends up there — and waiting on it removes the race
 * between this test and the round trip it is measuring; a fixed timeout would
 * sample the middle of it and report a coincidence.
 *
 * Bounded. A buffer that never reaches its last ask leaves the assertions below
 * to fail on what they see, rather than this helper deciding anything.
 */
async function settle(page: import('@playwright/test').Page): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    await page.waitForTimeout(500)
    const entries = await trace(page)
    const lastAsk = entries.filter((e) => e.event === 'ask:sent').at(-1)
    const grid = gridOf(entries.at(-1))
    if (lastAsk && grid && JSON.stringify(grid) === JSON.stringify(lastAsk.data.geometry)) return
  }
}

test('a chat → CLI switch never paints the default grid, cold or warm', async ({
  page,
  request,
}) => {
  test.setTimeout(240_000)
  test.fail(
    process.env.PODIUM_E2E_TERMINAL_SIZING !== '1',
    'needs PODIUM_E2E_TERMINAL_SIZING=1 on the harness server — without a session the server already holds at a non-default grid these assertions are vacuous',
  )
  // A ROW BOUNDARY (POD-4721): at 1400x898 the box sits on one, so even a 1 px
  // late change to it moves the row count and shows up as a second resize.
  await page.setViewportSize({ width: 1400, height: 898 })
  // Start in CHAT: the switch to the CLI is the subject, so the terminal must
  // not already be mounted when the run begins.
  await page.addInitScript(() => localStorage.setItem('podium.panelModeDefault', 'chat'))
  await page.goto(`/?server=${RELAY}&e2e=1`)
  await page.waitForFunction(() => !document.querySelector('.app-loading'), undefined, {
    timeout: 60_000,
  })
  // The fixture reports W only once the session is live, which can trail the
  // harness's /health. Waited for, not raced: the one-resize count below is only
  // a count when the reveal's ask is a real change from W.
  await expect
    .poll(async () => (await serverRow(request, 'Sizing panel subject'))?.geometry, {
      timeout: 60_000,
      message: 'the server holds the fixture grid',
    })
    .toEqual(W)
  // The harness has more than one task, so the workspace does not open ours by
  // itself — click it in the sidebar, as an operator would.
  await page
    .getByRole('button', { name: /Terminal sizing subject/ })
    .first()
    .click()
  await expect(page.getByTestId('agent-panel-header')).toContainText('Sizing panel subject', {
    timeout: 60_000,
  })
  const chat = page.getByRole('tab', { name: 'Chat', exact: true }).locator('visible=true')
  const cli = page.getByRole('tab', { name: 'CLI', exact: true }).locator('visible=true')
  await expect(cli).toBeVisible({ timeout: 60_000 })
  if ((await chat.getAttribute('aria-selected')) !== 'true') await chat.click()
  await expect(chat).toHaveAttribute('aria-selected', 'true')
  // Nothing mounted yet — this is what makes the next click a COLD mount.
  await expect(page.locator('.xterm-screen')).toHaveCount(0)

  // ---- COLD ----------------------------------------------------------------
  await page.evaluate(() => globalThis.__podiumTerminalDiagnostics?.clear())
  await cli.click()
  await expect(page.locator('.xterm-screen')).toHaveCount(1, { timeout: 60_000 })

  // LET THE SWITCH FINISH BEFORE READING IT. The box-change ask is debounced by
  // 60 ms and the grid moves when the daemon's report comes back, so a trace read
  // the instant `.xterm-screen` appears would be a race between this test and the
  // thing it is measuring. Wait until the grid has been the same for two
  // consecutive reads, then read the trace once and assert against that.
  //
  // AND HOLD A WINDOW PAST `ready`. The late resize this pins (POD-4721) came
  // 0.4-1.3 s after the attach; an absence has to be given time to be absent.
  await expect(page.getByTestId('terminal-startup-overlay')).toHaveCount(0, { timeout: 60_000 })
  await page.waitForTimeout(3_000)
  await settle(page)

  const cold = await trace(page)
  const mount = cold.find((e) => e.event === 'mount')
  expect(mount, 'the switch mounted a terminal').toBeDefined()
  // THE HEADLINE. The buffer is CONSTRUCTED at W. Before POD-3239 this read
  // 80x24 on every cold mount, whatever the server was holding.
  expect(
    gridOf(mount),
    `constructed at the session grid, not at xterm's default — mount was asked for ${JSON.stringify(mount?.data.initialGeometry)}`,
  ).toEqual(W)

  // …and nothing after it ever moves the buffer to the default either.
  for (const entry of cold) {
    expect(gridOf(entry), `no 80x24 grid at any point in the switch (${entry.event})`).not.toEqual({
      cols: 80,
      rows: 24,
    })
  }
  // The ladder vocabulary is gone from the trace, not merely unused.
  const coldEvents = cold.map((e) => e.event)
  expect(coldEvents).not.toContain('fit:retry-start')
  expect(coldEvents).not.toContain('reveal:fit-mismatch')
  expect(coldEvents.some((e) => e.startsWith('anomaly:'))).toBe(false)
  // THE ASKS: ONE BOX, AND ONE APPLY (POD-4721). A cold switch used to ask for
  // two sizes — the claim, then again once the box shrank after the first frame
  // (0a saw 727 → 700 px and read it as the chrome settling). That shrink was
  // the prompt chrome under the PTY mounting on `ready`, i.e. AFTER the mount
  // had measured and asked: a second resize, a second blank of the xterm and a
  // second SIGWINCH redraw for a box that was always going to be that size. The
  // chrome is now laid out from the first frame, so the box the claim measures
  // is final.
  //
  // The browser may STATE that box more than once — the mount, its first render,
  // the font arriving and the attach are all triggers, and since POD-3190 rev 3
  // it keeps no memory of what it asked (POD-4772). The server forwards only a
  // change, so a repeat costs a frame and no resize; what must hold is that
  // every statement names the same box, and the buffer moves once.
  //
  // (0a also caught 104x31 → 104x33 → 104x31 — a size stated, left and come
  // back to — from a client comparing against the freshly constructed xterm
  // rather than W. One box rules that out too.)
  const asks = cold.filter((e) => e.event === 'ask:sent')
  const asked = asks.map((e) => `${e.data.reason as string} ${JSON.stringify(e.data.geometry)}`)
  const applied = cold.filter((e) => e.event === 'geometry:applied')
  const story = `asks: ${asked.join(' → ')}; applied: ${applied.length}`
  const boxes = new Set(asks.map((e) => JSON.stringify(e.data.geometry)))
  expect([...boxes], `the reveal states one box, already final (${story})`).toHaveLength(1)
  expect(asks[0]?.data, 'the first ask is the claim').toMatchObject({ claimControl: true })
  expect(applied, `the buffer moves once (${story})`).toHaveLength(1)

  // PAINT EVIDENCE. The terminal has a real box on screen, and the grid it is at
  // when it gets one — asserted together, so the screenshot below is a picture of
  // something that was checked rather than a picture nobody read.
  await expect(page.locator('.xterm-screen')).toBeVisible({ timeout: 30_000 })
  await expect
    .poll(async () => (await screenBox(page)).width, { timeout: 30_000 })
    .toBeGreaterThan(0)
  const coldPainted = await currentGrid(page)
  // WHERE IT ENDS UP is the size it ASKED for — this browser's box, not the
  // 132x43 it was born at. That is the model working end to end: the client
  // asked, the server forwarded, the daemon applied and reported, and the buffer
  // followed the report. What matters is that it was never at the default on the
  // way, which the scan above already pinned, and that it went there once.
  expect(coldPainted, 'never the constructor default').not.toEqual({ cols: 80, rows: 24 })
  const row = await serverRow(request, 'Sizing panel subject')
  // The CONNECTION's view of the server grid, beside the VIEW's. The two
  // disagreeing localises the fault exactly: a connection that never heard the
  // report is a transport/ordering question, one that heard it and did not apply
  // it is a mount question.
  const connection = await page.evaluate(() => {
    const api = (globalThis as { __podium?: { state(): unknown } }).__podium
    return api ? JSON.stringify(api.state()) : 'no test api'
  })
  const tail = (await trace(page))
    .slice(-24)
    .map((e) => `${e.event} ${JSON.stringify(e.data.geometry ?? gridOf(e))}`)
    .join('\n      ')
  expect(
    coldPainted,
    `the terminal ends at the size it asked for.\n    asked: ${asked.join(' → ')}\n    server: geometry=${JSON.stringify(row?.geometry)} gated=${String(row?.requestsGated ?? 0)} duplicate=${String(row?.requestsDuplicate ?? 0)}\n    connection: ${connection}\n    tail:\n      ${tail}`,
  ).toEqual(asks.at(-1)?.data.geometry)
  await page
    .getByTestId('terminal-surface')
    .screenshot({ path: 'docs/shots/pod3239-cold-first-frame.png' })

  // ---- WARM ----------------------------------------------------------------
  // Chat, a real pause, then back. The terminal stays mounted across the toggle.
  await chat.click()
  await page.waitForTimeout(3_000)
  await page.evaluate(() => globalThis.__podiumTerminalDiagnostics?.clear())
  await cli.click()
  await expect(page.locator('.xterm-screen')).toHaveCount(1, { timeout: 30_000 })
  await settle(page)

  const warm = await trace(page)
  expect(
    warm.some((e) => e.event === 'mount'),
    'the terminal stayed mounted',
  ).toBe(false)
  for (const entry of warm) {
    expect(gridOf(entry), `no 80x24 grid on the warm reveal (${entry.event})`).not.toEqual({
      cols: 80,
      rows: 24,
    })
  }
  const warmPainted = await currentGrid(page)
  expect(warmPainted, 'the warm reveal did not move the grid at all').toEqual(coldPainted)
  await page
    .getByTestId('terminal-surface')
    .screenshot({ path: 'docs/shots/pod3239-warm-first-frame.png' })
})
