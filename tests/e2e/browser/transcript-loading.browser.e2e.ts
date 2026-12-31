import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page, test } from '@playwright/test'
import { harnessEnv } from '../harness-env'
import { gotoWorkspace, newSession, openApp, openHome } from './_harness'

/**
 * Runtime proof of the transcript-loading re-architecture (Task G1).
 *
 * The original bug: for Claude Code sessions the chat transcript was unreliable —
 * (a) it didn't load at all for some RUNNING sessions, (b) it was missing the
 * newest messages, (c) it was missing old messages. The fix makes the on-disk
 * JSONL the source of truth, served by an opaque-cursor `sessions.transcriptRead`;
 * ChatView now READS the newest window off disk for ANY status, THEN subscribes to
 * live `transcriptDelta`s — so a live session renders its transcript even when the
 * hub yields no live delta.
 *
 * Why this works against the keyecho harness: the harness launches the keyecho jig
 * (not a real `claude`), so no real transcript JSONL exists. Each case pre-seeds a
 * fixture, creates a session, then binds that exact session id to the fixture through
 * the daemon's real hook ingest. No cwd glob or ambient operator chooses a transcript.
 * The bug is proven fixed when the chat view renders that fixture's items for a
 * RUNNING (status: live) session — i.e. NOT the "No transcript yet" empty state.
 *
 * Desktop only: drives a real mouse/DOM against the chat panel; the chat toggle and
 * transcript layout are the same on mobile but the harness flow (sidebar worktree →
 * New panel) is the desktop one the other specs use.
 */
test.skip(({ isMobile }) => isMobile, 'desktop chat-panel test (real DOM against ChatView)')

// The worktree root === the cwd of a harness `New Claude` session (serve-harness
// registers this repo; the active worktree path is the session cwd). Resolve it the
// same way serve-harness.ts does, from this spec's location (tests/e2e/browser/).
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '')
const claudeSlug = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-')
// The exact bucket the daemon reads for this cwd. Unique to this worktree path, so
// it never collides with the developer's real Claude project data. Always removed
// in afterEach so the test leaves no trace under the real ~/.claude.
const BUCKET = join(homedir(), '.claude', 'projects', claudeSlug(REPO_ROOT))
const HOOKS_DIR = join(harnessEnv(Number(process.env.PORT ?? 8799)).stateDir, 'hooks')
const EVIDENCE_DIR = fileURLToPath(new URL('../../../docs/design/POD-624/', import.meta.url))

/** Bind a keyecho Claude pane to a fixture through the daemon's real hook ingest.
 * Fresh keyecho sessions have no native resume id, so current transcript routing
 * correctly refuses to guess a cwd-only file until a hook supplies its path. */
async function bindTranscript(sessionId: string, transcriptPath: string): Promise<void> {
  let baseUrl: string | undefined
  await expect
    .poll(async () => {
      const settings = await readFile(
        join(HOOKS_DIR, 'session-instructions', sessionId, `${sessionId}.json`),
        'utf8',
      ).catch(() => null)
      baseUrl = settings?.match(/"url":\s*"([^"]+\/hooks\/[^"]+)"/)?.[1]
      return baseUrl
    })
    .toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hooks\//)
  const hookUrl = baseUrl?.replace(/\/hooks\/[^/]+$/, `/hooks/${sessionId}`)
  if (!hookUrl) throw new Error('hook endpoint unavailable')
  const res = await fetch(hookUrl, {
    method: 'POST',
    body: JSON.stringify({
      hook_event_name: 'SessionStart',
      session_id: basename(transcriptPath, '.jsonl'),
      transcript_path: transcriptPath,
      cwd: REPO_ROOT,
    }),
  })
  expect(res.ok).toBe(true)
}

// ---- Fixture transcript builders (real Claude Code JSONL record shapes) ----

/** A user-prompt record. */
function userRec(uuid: string, text: string, ts: string): string {
  return JSON.stringify({
    type: 'user',
    uuid,
    timestamp: ts,
    message: { role: 'user', content: text },
  })
}
/** An assistant final-answer record (stop_reason end_turn → rendered as the answer). */
function answerRec(uuid: string, text: string, ts: string): string {
  return JSON.stringify({
    type: 'assistant',
    uuid,
    timestamp: ts,
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  })
}
/** Two adjacent tool calls + their paired results. They collapse into one chat
 * row, which is important for exercising block-index → row-index mapping. */
function toolUseRec(uuid: string, ts: string): string {
  return JSON.stringify({
    type: 'assistant',
    uuid,
    timestamp: ts,
    message: {
      role: 'assistant',
      stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'sticky-tool-1', name: 'Read', input: { file_path: '/a.ts' } },
        { type: 'tool_use', id: 'sticky-tool-2', name: 'Grep', input: { pattern: 'needle' } },
      ],
    },
  })
}
function toolResultRec(uuid: string, ts: string): string {
  return JSON.stringify({
    type: 'user',
    uuid,
    timestamp: ts,
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'sticky-tool-1', content: 'ok' },
        { type: 'tool_result', tool_use_id: 'sticky-tool-2', content: 'ok' },
      ],
    },
  })
}

/** Write a JSONL transcript into the daemon's cwd bucket. MUST end with a trailing
 *  newline — the reader drops a final newline-less line as a possible torn write. */
async function seedTranscript(uuid: string, lines: string[]): Promise<void> {
  await mkdir(BUCKET, { recursive: true })
  await writeFile(join(BUCKET, `${uuid}.jsonl`), `${lines.join('\n')}\n`, 'utf8')
}

// The keep-mounted panel deck leaves earlier sessions' panels in the DOM (hidden via
// display:none) across the sequential tests in this file, so several chat/native
// toggles exist. Scope to the VISIBLE one — the active session's panel, which is the
// one newSession() just brought to front. `visible=true` excludes the display:none
// panels so the locator resolves to a single element.
const chatToggle = (page: Page) =>
  page.getByRole('tab', { name: 'Chat', exact: true }).locator('visible=true')
const nativeToggle = (page: Page) =>
  page.getByRole('tab', { name: /^(Native|CLI)$/ }).locator('visible=true')

test.afterEach(async () => {
  await rm(BUCKET, { recursive: true, force: true }).catch(() => {})
})

test('(a) a RUNNING claude session renders its on-disk transcript in the chat view', async ({
  page,
}) => {
  // Heavier than a toggle check: mission spawn, two panel switches, a hook
  // bind and a full transcript render on a shared host. Give the flow room
  // beyond the 30s default instead of treating setup pressure as failure.
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 1280, height: 900 })

  // Seed a small, deterministic transcript BEFORE the session exists, so the daemon
  // discovers it the moment the claude-code session spawns (and so the on-demand
  // transcriptRead reads it immediately).
  const transcriptId = '11111111-1111-4111-8111-111111111111'
  const transcriptPath = join(BUCKET, `${transcriptId}.jsonl`)
  const t = '2026-06-20T10:00:00.000Z'
  await seedTranscript(transcriptId, [
    userRec('u-1', 'TRANSCRIPT_PROMPT_ALPHA please refactor the parser', t),
    answerRec('a-1', 'TRANSCRIPT_ANSWER_BRAVO done — extracted the cursor codec', t),
    userRec('u-2', 'TRANSCRIPT_PROMPT_CHARLIE now add a paging test', t),
    answerRec('a-2', 'TRANSCRIPT_ANSWER_DELTA added the anchored back-page read', t),
  ])

  await openHome(page)
  const releaseDialog = page.getByRole('dialog', { name: 'Development release proposal' })
  if (await releaseDialog.isVisible().catch(() => false)) {
    await releaseDialog.getByRole('button', { name: 'Hide' }).click()
  }
  const firstMission = page.getByRole('textbox', { name: 'What do you want to work on?' })
  if (!(await firstMission.isVisible())) await page.getByTestId('new-task-button').first().click()
  await firstMission.waitFor({ state: 'visible', timeout: 15_000 })
  await firstMission.fill('POD-3105 transcript reopen boundary fixture')
  await page.getByTestId('cold-start-launch').click()
  await page.locator('div[data-session][data-panel-resident]:visible').first().waitFor({
    state: 'visible',
    timeout: 20_000,
  })
  const activeId = await page
    .locator('div[data-session][data-panel-resident]:visible')
    .first()
    .getAttribute('data-session')
  expect(activeId).not.toBeNull()
  // The session is RUNNING (the keyecho PTY is live) — confirm the chat toggle is
  // offered (chatCapable) and switch to the chat view.
  await expect(chatToggle(page)).toBeVisible({ timeout: 15_000 })
  await chatToggle(page).click()

  await nativeToggle(page).click()
  await bindTranscript(activeId as string, transcriptPath)
  await chatToggle(page).click()

  // PRIMARY ASSERTION: the live session's transcript renders. This is the core bug:
  // before the fix a running session could show "No transcript yet" / blank chat.
  // Scope to the chat message markdown (`.chat-md`) — the prompt text also appears
  // as the auto-derived session TITLE in sidebar buttons, so a bare getByText would
  // match those too. Matching the rendered transcript paragraph is the real proof.
  // Scope to VISIBLE chat markdown so the keep-mounted hidden panels from other tests
  // in this file never satisfy the assertion (markers are also unique per test).
  const msg = (text: string) =>
    page.locator('.chat-md').locator('visible=true').filter({ hasText: text })
  await expect(msg('TRANSCRIPT_PROMPT_ALPHA please refactor the parser')).toBeVisible({
    timeout: 15_000,
  })
  await expect(msg('TRANSCRIPT_ANSWER_BRAVO done — extracted the cursor codec')).toBeVisible()
  // Newest messages present too (the "missing the newest" half of the bug).
  await expect(msg('TRANSCRIPT_PROMPT_CHARLIE now add a paging test')).toBeVisible()
  await expect(msg('TRANSCRIPT_ANSWER_DELTA added the anchored back-page read')).toBeVisible()

  // And it is NOT the empty state (scope to the visible panel).
  await expect(page.getByTestId('transcript-empty-state').locator('visible=true')).toHaveCount(0)

  // Exercise the real panel reopen/subscription boundary twice. The hermetic
  // component regression supplies cursor drift; this one proves that routing a
  // deterministic durable transcript through actual clicks never multiplies
  // either side of the exchange as subscriptions are torn down and restored.
  for (let cycle = 0; cycle < 2; cycle++) {
    await nativeToggle(page).click()
    await chatToggle(page).click()
    await expect(msg('TRANSCRIPT_PROMPT_ALPHA please refactor the parser')).toHaveCount(1)
    await expect(msg('TRANSCRIPT_ANSWER_BRAVO done — extracted the cursor codec')).toHaveCount(1)
    await expect(msg('TRANSCRIPT_PROMPT_CHARLIE now add a paging test')).toHaveCount(1)
    await expect(msg('TRANSCRIPT_ANSWER_DELTA added the anchored back-page read')).toHaveCount(1)
  }
})

test('an uploaded image turn reconciles its optimistic bubble with the normalized transcript echo', async ({
  page,
}) => {
  // The workspace entry (gotoWorkspace) drives the OPEN sidebar. Below
  // SIDEBARS_FOLD_BELOW (1600, POD-1980) the sidebar auto-folds and the entry
  // has no rows to click — a setup wall, not a transcript verdict. This spec
  // owns the transcript, not the fold, so it runs wide enough to keep the
  // sidebar open.
  // Measured: setup (workspace entry, session spawn, hook bind, first render)
  // takes ~9-27s on the loaded host, and newSession's attach loop alone owns
  // 20s — the 30s default has no headroom left, so this owns 60s.
  test.setTimeout(60_000)
  await page.setViewportSize({ width: 1700, height: 900 })
  const transcriptId = '22222222-2222-4222-8222-222222222222'
  const transcriptPath = join(BUCKET, `${transcriptId}.jsonl`)
  const marker = 'ATTACHMENT_RECONCILE_ECHO merge these artifacts'
  await seedTranscript(transcriptId, [
    answerRec('attachment-ready', 'Ready for the attachment.', '2026-07-23T08:00:00.000Z'),
  ])

  await openApp(page)
  await newSession(page, 'Claude')
  // Panel-deck selector (same as case (a)): since the split-pane deck the
  // panels are absolutely-positioned rectangles carrying data-panel-resident,
  // not flex children of .flex.min-h-0.
  const activeId = await page
    .locator('div[data-session][data-panel-resident]:visible')
    .first()
    .getAttribute('data-session')
  expect(activeId).not.toBeNull()
  await bindTranscript(activeId as string, transcriptPath)
  await page.locator('[data-testid="mode-chat"]:visible').click()

  await page
    .locator('input[type="file"]')
    .last()
    .setInputFiles({
      name: 'duplicate-proof.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    })
  await page.locator('textarea:visible').last().fill(marker)
  const send = page.getByTitle('Send (Enter)').locator('visible=true')
  await expect(send).toBeEnabled()
  await send.click()

  const matchingRows = page.locator('.transcript-row:visible').filter({ hasText: marker })
  await expect(matchingRows).toHaveCount(1)
  const uploadRoot = join(harnessEnv(Number(process.env.PORT ?? 8799)).stateDir, 'uploads')
  let uploadRelative: string | undefined
  await expect
    .poll(async () => {
      uploadRelative = (await readdir(uploadRoot, { recursive: true }).catch(() => [])).find(
        (name) => name.endsWith('.png'),
      )
      return uploadRelative
    })
    .toBeTruthy()
  const uploadPath = join(uploadRoot, uploadRelative as string)

  await appendFile(
    transcriptPath,
    `${JSON.stringify({
      type: 'user',
      uuid: 'attachment-echo',
      timestamp: '2026-07-23T08:00:01.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          {
            type: 'text',
            text: `[Image #1]${marker}\n[Image: source: ${uploadPath}]`,
          },
        ],
      },
    })}\n`,
  )

  await expect(matchingRows.getByTitle(/^Open .*\.png$/)).toBeVisible({ timeout: 15_000 })
  await expect(matchingRows).toHaveCount(1)
})

test('operator prompts stick in place, push one another, and respect the appearance setting', async ({
  page,
}) => {
  // This case now drives tool disclosure, prompt disclosure, sticky geometry,
  // reduced motion and the settings toggle in one real session. Give the flow
  // headroom on the shared host instead of treating setup pressure as a product
  // timeout. Wide (see the image case above): the workspace entry needs the
  // open sidebar, which auto-folds below 1600px (POD-1980).
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 1700, height: 700 })

  const t = '2026-06-20T11:00:00.000Z'
  const firstAnswer = Array.from(
    { length: 22 },
    (_, i) => `FIRST_ANSWER_LINE_${String(i).padStart(2, '0')} explanatory response text.`,
  ).join('\n\n')
  const secondAnswer = Array.from(
    { length: 22 },
    (_, i) => `SECOND_ANSWER_LINE_${String(i).padStart(2, '0')} explanatory response text.`,
  ).join('\n\n')
  await seedTranscript('44444444-4444-4444-8444-444444444444', [
    toolUseRec('tool-call-record', t),
    toolResultRec('tool-result-record', t),
    userRec('sticky-user', 'STICKY_FIRST_PROMPT keep this visible', t),
    answerRec('sticky-answer', firstAnswer, t),
    userRec(
      'delivered-mail',
      `[podium message msg_sticky_e2e · from issue:POD-16 · to your session · reply: podium mail reply msg_sticky_e2e]
DELIVERED_AGENT_MAIL must not replace the operator prompt
[end podium message msg_sticky_e2e]STICKY_SECOND_PROMPT push the first away while preserving the approved operator context shelf. This deliberately long instruction verifies that the shelf stays compact across multiple clauses, keeps the active brief legible, and offers a reachable disclosure without covering the transcript beneath it.`,
      t,
    ),
    answerRec('sticky-answer-2', secondAnswer, t),
  ])

  await openApp(page)
  await newSession(page, 'Claude')
  // Panel-deck selector (same as case (a)): see the image case above.
  const activeId = await page
    .locator('div[data-session][data-panel-resident]:visible')
    .first()
    .getAttribute('data-session')
  expect(activeId).not.toBeNull()
  await bindTranscript(
    activeId as string,
    join(BUCKET, '44444444-4444-4444-8444-444444444444.jsonl'),
  )
  const chatMode = page.locator('[data-testid="mode-chat"]:visible')
  await expect(chatMode).toBeVisible({ timeout: 15_000 })
  await chatMode.click()

  // A dev-build update notice can arrive independently of this transcript.
  // Dismiss it before review capture so it neither obscures the expanded tool
  // detail nor intercepts the disclosure controls this case owns.
  const updateDialog = page.getByRole('dialog', { name: 'Podium update' })
  if (await updateDialog.isVisible().catch(() => false)) {
    await updateDialog.getByRole('button', { name: 'Later' }).click()
  }

  const scroller = page
    .locator('div.overflow-y-auto')
    .filter({ has: page.locator('.transcript-row') })
    .locator('visible=true')
    .first()
  const firstPrompt = scroller
    .locator('.transcript-row')
    .filter({ hasText: 'STICKY_FIRST_PROMPT keep this visible' })
  const secondPrompt = scroller
    .locator('.transcript-row')
    .filter({ hasText: 'STICKY_SECOND_PROMPT push the first away' })
  // Earlier prompts outside the mounted window have only a placeholder.
  // Reader input also releases follow-tail before the geometry checks below.
  await scroller.hover({ timeout: 15_000 })
  await page.mouse.wheel(0, -10000)
  await expect(firstPrompt).toBeAttached({ timeout: 15_000 })
  await expect(secondPrompt).toBeAttached()
  await expect(firstPrompt).toHaveAttribute('data-operator-prompt', 'true')
  await expect(secondPrompt).toHaveAttribute('data-operator-prompt', 'true')
  // The pin left the column (POD-993 round 2): a row that may ride the shelf
  // carries data-pinnable, and the shelf itself is the only overlay — there is
  // no per-row backdrop and no duplicate prompt surface any more.
  await expect(firstPrompt).toHaveAttribute('data-pinnable', 'true')
  await expect(secondPrompt).toHaveAttribute('data-pinnable', 'true')
  // Delivered mail arrives folded: one envelope group, marked internal, never
  // an operator prompt — unfolding reveals the note without promoting it.
  const deliveredMail = scroller.locator('[data-testid="message-envelope"]')
  await expect(deliveredMail).toHaveCount(1)
  await expect(deliveredMail).not.toHaveAttribute('data-operator-prompt', 'true')
  await expect(deliveredMail).toHaveAttribute('data-internal-message', 'true')
  await expect(deliveredMail).toContainText('POD-16')
  const mailToggle = deliveredMail.getByTestId('message-envelope-toggle')
  await expect(mailToggle).toHaveAttribute('aria-expanded', 'false')
  await mailToggle.click()
  await expect(mailToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(deliveredMail).toContainText(
    'DELIVERED_AGENT_MAIL must not replace the operator prompt',
  )
  await expect(deliveredMail).not.toHaveAttribute('data-operator-prompt', 'true')
  await mailToggle.click()
  await expect(mailToggle).toHaveAttribute('aria-expanded', 'false')

  // A real click unfolds and refolds the settled tool run. The batch stays one
  // transcript/minimap row while its detail is disclosed in place.
  const workLine = scroller.locator('.work-line').first()
  const workLineToggle = workLine.locator('.work-line-row')
  await scroller.evaluate((el) => {
    el.scrollTop = 0
  })
  await workLineToggle.click()
  await expect(workLine).toHaveAttribute('data-open', 'true')
  await mkdir(EVIDENCE_DIR, { recursive: true })
  await page.screenshot({
    path: join(EVIDENCE_DIR, 'transcript-chat-tool-detail.png'),
    fullPage: false,
  })
  await workLineToggle.click()
  await expect(workLine).toHaveAttribute('data-open', 'false')

  // THE SHELF (POD-993 round 2). The pin is a shelf over the feed, not a row
  // stuck in it: a brief that scrolls off the top parks on the shelf, and the
  // next brief takes over once it has left too — one shelf, never a duplicate
  // overlay. The shelf clamps a long brief to three lines and keeps its
  // disclosure control reachable; both directions are exercised below.
  const shelf = page.getByTestId('pinned-brief')
  // Start at the very top: no brief has left yet, so there is no shelf. Park
  // via a move that always fires — a set-to-0 when already at 0 is a silent
  // no-op that would leave the shelf showing its load-time brief.
  await scroller.evaluate((el) => {
    el.scrollTop = 2
  })
  await expect(shelf).toHaveCount(0)
  const geometry = await scroller.evaluate((el) => {
    const prompts = Array.from(el.querySelectorAll<HTMLElement>('[data-operator-prompt="true"]'))
    const first = prompts.find((row) => row.textContent?.includes('STICKY_FIRST_PROMPT'))
    const second = prompts.find((row) => row.textContent?.includes('STICKY_SECOND_PROMPT'))
    if (!first || !second) throw new Error('operator prompt rows not found')
    return {
      firstTop: first.offsetTop,
      firstHeight: first.offsetHeight,
      secondTop: second.offsetTop,
      secondHeight: second.offsetHeight,
    }
  })
  // Scroll the first brief fully off the top: the shelf carries it, and it is
  // the only brief surface on screen.
  await scroller.evaluate((el, { firstTop, firstHeight }) => {
    el.scrollTop = firstTop + firstHeight + 8
  }, geometry)
  await expect(shelf.filter({ hasText: 'STICKY_FIRST_PROMPT keep this visible' })).toBeVisible()
  await expect(shelf).toHaveCount(1)
  // As the next operator turn leaves too, it pushes the first one off the
  // shelf — the handoff.
  await scroller.evaluate((el, { secondTop, secondHeight }) => {
    el.scrollTop = secondTop + secondHeight + 8
  }, geometry)
  await expect(
    shelf.filter({ hasText: 'STICKY_SECOND_PROMPT push the first away' }),
  ).toBeVisible()
  await expect(shelf).toHaveCount(1)
  await page.screenshot({
    path: join(EVIDENCE_DIR, 'transcript-chat-sticky-context.png'),
    fullPage: false,
  })

  // The second brief is deliberately long, so the shelf offers its control.
  // Exercise both directions on the shelf's own toggle.
  const promptToggle = shelf.getByTestId('prompt-expand-toggle')
  await expect(promptToggle).not.toHaveAttribute('data-idle', 'true')
  await expect(promptToggle).toHaveText('Show full')
  await promptToggle.click()
  await expect(promptToggle).toHaveText('Show less')
  await expect(shelf.locator('.brief-shelf')).toHaveAttribute('data-open', 'true')
  await promptToggle.click()
  await expect(promptToggle).toHaveText('Show full')

  // The shelf's entrance is removed under reduced-motion; its tracking itself
  // remains direct and unanimated in every mode.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(promptToggle).toHaveCSS('transition-property', 'none')

  // The default-on behavior can be disabled in the real Appearance surface.
  // Navigate straight to the tab under test: opening the unrelated top-bar
  // utility is covered by the settings browser lane, while this case owns the
  // switch, its save boundary, and the transcript response to that preference.
  const settingsUrl = new URL(page.url())
  settingsUrl.pathname = '/settings/appearance'
  await page.goto(settingsUrl.toString())
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await expect(settings).toBeVisible({ timeout: 20_000 })
  const stickySwitch = settings.getByRole('switch', { name: 'Sticky prompts' })
  await expect(stickySwitch).toBeChecked()
  await stickySwitch.click()
  await expect(stickySwitch).not.toBeChecked()
  // Appearance preferences are device-local UI-state and persist immediately;
  // they do not participate in the server-settings save bar. The transcript
  // behavior below is the end-to-end persistence assertion.
  await settings.getByRole('button', { name: 'Close settings' }).click()
  await expect(settings).toBeHidden()
  await gotoWorkspace(page)
  // Earlier prompts outside the mounted window have only a placeholder.
  // Reader input also releases follow-tail before the geometry checks below.
  await scroller.hover({ timeout: 15_000 })
  await page.mouse.wheel(0, -10000)
  await expect(firstPrompt).toBeAttached({ timeout: 15_000 })
  // With the preference off there is no shelf: the same scroll that parked the
  // first brief above leaves nothing behind, and the row itself scrolls away
  // like any other.
  await scroller.evaluate((el, top) => {
    el.scrollTop = top + 24
  }, geometry.firstTop)
  await expect(shelf).toHaveCount(0)
  await expect
    .poll(async () => {
      const [prompt, viewport] = await Promise.all([
        firstPrompt.boundingBox(),
        scroller.boundingBox(),
      ])
      return !!prompt && !!viewport && prompt.y < viewport.y - 2
    })
    .toBe(true)
})

test('(c) scroll-to-top pages older history off disk with no gaps or duplicates', async ({
  page,
}) => {
  // Heavier than the others: a 1400-item transcript + many scroll-to-top paging
  // passes (each does a disk read + worker recompute + hundreds of new rows).
  // Wide (see the image case above): the workspace entry needs the open
  // sidebar, which auto-folds below 1600px (POD-1980). Measured on the loaded
  // host: a back-page lands in seconds quiet, ~60-90s loaded — three pages to
  // reach ordinal 50, so the poll below owns 300s and the test 480s.
  test.setTimeout(480_000)
  await page.setViewportSize({ width: 1700, height: 900 })

  // Build a transcript LONGER than the initial read window (INITIAL_LIMIT = 200
  // items since POD-1631) so the first read returns hasMore:true and scroll-to-top
  // must fetch older pages off disk via the cursor anchor. Each user turn carries
  // a unique, monotonically-increasing marker so we can detect any gap or
  // duplicate after paging. 700 user+answer pairs = 1400 items, three 400-item
  // back-pages past the initial window.
  const PAIRS = 700
  const lines: string[] = []
  const base = Date.parse('2026-06-20T00:00:00.000Z')
  for (let i = 0; i < PAIRS; i++) {
    const ts = new Date(base + i * 1000).toISOString()
    // Zero-padded ordinal makes "MARK-0000" .. "MARK-0699" both unique and sortable.
    const mark = `MARK-${String(i).padStart(4, '0')}`
    lines.push(userRec(`u-${i}`, `${mark} prompt number ${i}`, ts))
    lines.push(answerRec(`a-${i}`, `answer for ${mark}`, ts))
  }
  const transcriptId = '22222222-2222-4222-8222-222222222222'
  const transcriptPath = join(BUCKET, `${transcriptId}.jsonl`)
  await seedTranscript(transcriptId, lines)

  await openApp(page)
  await newSession(page, 'Claude')
  // Panel-deck selector (same as case (a)): see the image case above.
  const activeId = await page
    .locator('div[data-session][data-panel-resident]:visible')
    .first()
    .getAttribute('data-session')
  expect(activeId).not.toBeNull()
  await bindTranscript(activeId as string, transcriptPath)
  await expect(chatToggle(page)).toBeVisible({ timeout: 15_000 })
  await chatToggle(page).click()

  // Read every rendered prompt ordinal straight from the DOM (uniquely numbered),
  // so we can reason about the window precisely without locator timing races.
  // (The first prompt also becomes the session title in sidebar buttons, so we key
  // off the transcript markdown text, not a bare page-wide getByText.) Only count
  // VISIBLE .chat-md (offsetParent !== null) so the keep-mounted hidden panels from
  // earlier tests in this file never contribute — and never the shelf's own copy:
  // `.brief-shelf-text` is also `.chat-md`, so a parked brief would double-count
  // its marker against the row still holding it.
  const renderedOrdinals = (): Promise<number[]> =>
    page.evaluate(() => {
      const out: number[] = []
      for (const el of Array.from(document.querySelectorAll('.chat-md:not(.brief-shelf-text)'))) {
        if ((el as HTMLElement).offsetParent === null) continue
        const m = el.textContent?.match(/MARK-(\d{4}) prompt number/)
        if (m) out.push(Number(m[1]))
      }
      return out
    })

  // The read returns the newest INITIAL_LIMIT (1000) items and ChatView bounds the
  // DOM to RENDER_WINDOW (300) rows; the rendered window settles to the newest ~300
  // prompts. Wait for that to settle (newest MARK-0699 present AND the window
  // clamped so the oldest rendered ordinal is well inside the newest half) before
  // probing — the initial mount briefly holds the full list before clamping, which
  // would make a naive "MARK-0050 absent" check flaky. Generous timeout: this runs
  // after other sessions exist on the shared relay, so the spawn + first read can be
  // slower than in isolation.
  await expect
    .poll(
      async () => {
        const ords = await renderedOrdinals()
        if (ords.length === 0) return false
        const hi = Math.max(...ords)
        const lo = Math.min(...ords)
        // Newest present and the window has clamped (the bounded ~300-row window means
        // the oldest rendered ordinal is well inside the newest half, never near 50).
        return hi === 699 && ords.length <= 320 && lo >= 400
      },
      { timeout: 60_000, intervals: [250, 500, 1000] },
    )
    .toBe(true)

  // The newest marker is present; an OLD marker beyond the initial 1000-item window
  // (it can only appear after a disk back-page) is NOT yet rendered. Read from the
  // settled DOM snapshot (the window can re-clamp on a ResizeObserver tick, so a
  // single querySelectorAll read is more stable here than a visibility locator).
  const initial = await renderedOrdinals()
  expect(initial, 'newest marker 699 in the initial window').toContain(699)
  expect(initial, 'MARK-0050 not in the settled initial window').not.toContain(50)

  // Scroll to the very top repeatedly; each pass reveals more locally-held rows, then
  // autoloads an older disk page (anchored read) and prepends it. Drive it until the
  // out-of-initial-window marker (50) appears, proving the disk back-page landed.
  // Scope the scroller to the VISIBLE chat panel — the keep-mounted hidden panels
  // from earlier tests also have an overflow-y-auto scroller, and scrolling a hidden
  // one does nothing (this was a real flake: `.first()` grabbed a hidden scroller).
  // The scroll controller ignores programmatic jumps when following the
  // tail. Wheel upward as a reader would, including at a clamped top edge.
  const scroller = page
    .locator('div.overflow-y-auto')
    .filter({ has: page.locator('.transcript-row') })
    .locator('visible=true')
    .first()
  await scroller.hover()
  let iters = 0
  await expect
    .poll(
      async () => {
        await page.mouse.wheel(0, -10000)
        // A back-page costs tens of seconds on the loaded host (disk + worker
        // recompute + hundreds of new rows); a 1s cadence polls the outcome
        // without taxing the very render it waits for. Progress is logged, so a
        // stall says which page it stopped after.
        await page.waitForTimeout(1000)
        const ords = await renderedOrdinals()
        iters += 1
        if (iters % 30 === 0) {
          console.log(
            `(c) paging progress: iter=${iters} rendered=${ords.length} lo=${ords.length ? Math.min(...ords) : '-'}`,
          )
        }
        return ords.includes(50)
      },
      // Measurement budget (see above): ~60-90s per 400-item back-page on the
      // loaded host, three pages to reach ordinal 50.
      { timeout: 300_000 },
    )
    .toBe(true)

  // The preceding pinned prompt may stay mounted beyond the contiguous
  // window. Check the intervening shells too, via their native Find text.
  // Read only one representation per row to avoid counting the Find proxy
  // twice while it transitions back to a mounted prompt.
  const rendered = await scroller.locator('[data-transcript-row]').evaluateAll((rows) =>
    rows.flatMap((row) => {
      const selector = row.hasAttribute('data-transcript-placeholder')
        ? '[data-transcript-find-proxy]'
        : '.chat-md:not(.brief-shelf-text)'
      return Array.from(row.querySelectorAll(selector)).flatMap((node) => {
        const match = node.textContent?.match(/MARK-(\d{4}) prompt number/)
        return match ? [Number(match[1])] : []
      })
    }),
  )
  expect(rendered.length, 'some markers rendered').toBeGreaterThan(0)
  const unique = new Set(rendered)
  expect(unique.size, 'no duplicate markers across the paging seam').toBe(rendered.length)
  const sorted = [...unique].sort((a, b) => a - b)
  const lo = Math.min(...sorted)
  const hi = Math.max(...sorted)
  // The loaded markers must form a contiguous ascending run lo..hi — any missing
  // ordinal in between is a gap introduced by paging.
  expect(sorted, `markers ${lo}..${hi} contiguous (no gap)`).toEqual(
    Array.from({ length: hi - lo + 1 }, (_, k) => lo + k),
  )
})

/**
 * (re-seed) The transcript survives a fresh ChatView mount that re-reads off disk.
 *
 * SCOPE / HONESTY: a true server-PROCESS restart (or a daemon reattach re-seed) is
 * NOT drivable from this browser harness — the server + daemon run as an external
 * Playwright `webServer` the spec cannot signal, and the only control plane the page
 * exposes (`__podium`) has no restart/detach hook. Those paths are covered by the
 * daemon/server unit + integration tests (apps/daemon/src/daemon.test.ts re-seeds the
 * tail on reattach; apps/server/src/relay.test.ts covers the read routing). What this
 * scenario DOES prove at runtime is the client-visible re-seed: toggling chat → native
 * → chat fully UNMOUNTS and re-MOUNTS ChatView, so its read-then-subscribe effect runs
 * again from scratch and must re-populate the transcript from disk (not leave it blank).
 * This is the same code path a reconnect / panel re-mount exercises, and it would
 * regress to an empty chat if the read-then-subscribe seeding were broken.
 */
test('(re-seed) the transcript re-loads on a fresh ChatView mount (chat→native→chat)', async ({
  page,
}) => {
  // Wide (see the image case above): the workspace entry needs the open
  // sidebar, which auto-folds below 1600px (POD-1980). Same measured setup
  // cost as the image case: 60s.
  test.setTimeout(60_000)
  await page.setViewportSize({ width: 1700, height: 900 })

  const t = '2026-06-21T09:00:00.000Z'
  const transcriptId = '33333333-3333-4333-8333-333333333333'
  const transcriptPath = join(BUCKET, `${transcriptId}.jsonl`)
  await seedTranscript(transcriptId, [
    userRec('u-1', 'RESEED_PROMPT_ECHO investigate the reattach path', t),
    answerRec('a-1', 'RESEED_ANSWER_FOXTROT re-seeded the tail on reattach', t),
  ])

  await openApp(page)
  await newSession(page, 'Claude')
  // Panel-deck selector (same as case (a)): see the image case above.
  const activeId = await page
    .locator('div[data-session][data-panel-resident]:visible')
    .first()
    .getAttribute('data-session')
  expect(activeId).not.toBeNull()
  await bindTranscript(activeId as string, transcriptPath)
  await expect(chatToggle(page)).toBeVisible({ timeout: 15_000 })
  await chatToggle(page).click()

  // Scope to VISIBLE chat markdown + this test's unique markers so the keep-mounted
  // hidden panels from other tests never satisfy the assertion.
  const msg = (text: string) =>
    page.locator('.chat-md').locator('visible=true').filter({ hasText: text })
  // First mount renders the transcript.
  await expect(msg('RESEED_PROMPT_ECHO investigate the reattach path')).toBeVisible({
    timeout: 15_000,
  })

  // Switch to native (unmounts ChatView), then back to chat (a brand-new ChatView
  // instance whose read-then-subscribe effect must re-seed from disk).
  await nativeToggle(page).click()
  // ChatView is gone — this test's transcript message is no longer in the visible DOM.
  await expect(msg('RESEED_PROMPT_ECHO investigate the reattach path')).toHaveCount(0, {
    timeout: 10_000,
  })
  await chatToggle(page).click()

  // The freshly-mounted ChatView must re-read and re-render the transcript — not the
  // empty state.
  await expect(msg('RESEED_PROMPT_ECHO investigate the reattach path')).toBeVisible({
    timeout: 15_000,
  })
  await expect(msg('RESEED_ANSWER_FOXTROT re-seeded the tail on reattach')).toBeVisible()
  await expect(page.getByTestId('transcript-empty-state').locator('visible=true')).toHaveCount(0)
})

test('search deepens the loaded window so a match older than the initial read is still found (POD-1631)', async ({
  page,
}) => {
  // Wide (see the image case above): the workspace entry needs the open
  // sidebar, which auto-folds below 1600px (POD-1980). Same measured setup
  // cost as the image case (newSession overflowed the 30s default once): 60s.
  test.setTimeout(60_000)
  await page.setViewportSize({ width: 1700, height: 900 })

  // POD-1631 cut the initial read from 1000 items to 200 (p50 69ms → 21ms) because
  // a screen shows a fraction of either. Matching, however, runs over LOADED blocks
  // — so the shallower window would silently narrow search recall unless typing a
  // query back-pages the loaded window to search depth. This proves the whole loop
  // through the real stack: the initial read really is shallow (the old marker is
  // NOT matched at first) and the deepen really repairs it (it IS matched after).
  const transcriptId = '77777777-7777-4777-8777-777777777777'
  const transcriptPath = join(BUCKET, `${transcriptId}.jsonl`)
  const t = '2026-08-04T04:00:00.000Z'
  const OLD_MARKER = 'DEEPEN_MARKER_ZULU buried far above the initial window'
  // 500 records: the marker is the OLDEST, so it sits ~300 items beyond the newest
  // 200 the initial read takes — reachable only after the search deepen back-pages.
  const lines = [userRec('deep-0', OLD_MARKER, t)]
  for (let i = 1; i < 500; i++) {
    lines.push(
      i % 2 === 0
        ? userRec(`deep-${i}`, `filler prompt ${i}`, t)
        : answerRec(`deep-${i}`, `filler answer ${i}`, t),
    )
  }
  await seedTranscript(transcriptId, lines)

  await openApp(page)
  await newSession(page, 'Claude')
  // Panel-deck selector (same as case (a)): see the image case above.
  const activeId = await page
    .locator('div[data-session][data-panel-resident]:visible')
    .first()
    .getAttribute('data-session')
  expect(activeId).not.toBeNull()
  await bindTranscript(activeId as string, transcriptPath)

  await expect(chatToggle(page)).toBeVisible({ timeout: 15_000 })
  await chatToggle(page).click()
  // The newest end rendered — the window is loaded and we are measuring search, not
  // a still-empty transcript.
  await expect(
    page.locator('.chat-md').locator('visible=true').filter({ hasText: 'filler answer 499' }),
  ).toBeVisible({ timeout: 15_000 })

  // Find is a mode entered from the rail (POD-413 moved it out of the permanent
  // header, and the placeholder moved with it) — open it before typing. Scope
  // to the visible panel: earlier tests' panels stay mounted but hidden.
  await page
    .getByRole('button', { name: 'Find in transcript' })
    .locator('visible=true')
    .click()
  const searchBox = page.getByPlaceholder('Find in transcript…').locator('visible=true')
  // A term present ONLY in the newest window matches immediately — the counter works
  // and the shallow window is genuinely loaded.
  await searchBox.fill('filler answer 499')
  await expect(page.getByText('1/1', { exact: true }).locator('visible=true')).toBeVisible({
    timeout: 10_000,
  })

  // Now the buried marker. Typing it kicks off the deepen; the count settles at 1/1
  // once the back-pages land. Before POD-1631's ensureSearchDepth this stayed at 0
  // forever (nothing but a scroll to the very top could repair it).
  await searchBox.fill('DEEPEN_MARKER_ZULU')
  await expect(page.getByText('1/1', { exact: true }).locator('visible=true')).toBeVisible({
    timeout: 20_000,
  })
})
