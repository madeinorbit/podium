/**
 * AFTER THE MOVE: what the owner and the members find on Podium Cloud, checked through the
 * hosted routes and screens, with each result written down as pass or fail and its evidence.
 *
 *   bun scripts/hosted-move-rig/check.ts <step> ...
 *     owner     the owner signs in: web and phone web screens; machines online under their old
 *               ids; the three sessions still live (their processes: `rig.sh agents`); a prompt, a
 *               mail, an automation, an artifact upload and a search each work; an ended
 *               session's history opens
 *     keys      a keystroke typed into a running session's terminal on the hosted web screen
 *     screens   the deck, the board, an issue with a long history, search and a long session's
 *               chat: time to first content of each, on web (1600×1000) and phone web (iPhone 13)
 *     session   a new session on a moved machine starts and gets a prompt through
 *     machines  the manifest's machines online under their ids, every other one offline (a real
 *               workspace's own machines), and a pairing code mints
 *     worklist  the owner's Work list shows their own open tasks and keeps them for 30 s
 *     join      the runbook's "A machine that was offline" step 1: Settings → Machines → Add
 *               machine → Create command; the token after `--join` goes to RIG_OUT/join.token
 *               (owner-only), and only its length is printed
 *     isolation another account (RIG_OTHER_EMAIL, RIG_OTHER_PASSWORD, RIG_OTHER_ORG) makes a
 *               workspace of its own on the same hosted side and sees nothing of the moved one
 *     old       the old address: /health answers 410 "workspace-moved" with the new address, and a
 *               fresh browser shows "This workspace moved to Podium Cloud" (RIG_SOURCE)
 *     members   each member opens the invitation from their mail, makes their account, verifies
 *               their e-mail, accepts, and finds their own issues as theirs (the mail is read from
 *               the hosted rig's control port: RIG_CONTROL, RIG_CONTROL_TOKEN)
 *
 * RIG_ENDED_CWD, RIG_ENDED_ISSUE, RIG_ENDED_TITLE: the worktree, the task and the title of the
 * session that ended (the manifest's `queuedMailTo`).
 * Reads the setup manifest (RIG_MANIFEST) and the scripted agents' records under RIG_SOURCE_DIR
 * (the source rig's directory on this machine). Writes RIG_OUT/<step>.json and screenshots.
 *     RIG_APP, RIG_API, RIG_SLUG, RIG_OWNER_EMAIL, RIG_OWNER_PASSWORD, RIG_MEMBER_PASSWORD
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type BrowserContext, chromium, devices, type Page } from '@playwright/test'
import { CLAUDE_CODE_HARNESS_KIND } from '@podium/model'
import { chatBodyReadPath, TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from '../../apps/server/src/router'
import { longOutputOf } from './admin'

const need = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}
// biome-ignore lint/suspicious/noExplicitAny: the rig reads answers loosely and checks them itself
type Loose = any
const APP = need('RIG_APP')
const API = need('RIG_API')
const SLUG = need('RIG_SLUG')
const OUT = need('RIG_OUT')
const SOURCE_DIR = need('RIG_SOURCE_DIR')
const manifest: Loose = JSON.parse(readFileSync(need('RIG_MANIFEST'), 'utf8'))
const step = process.argv[2]
mkdirSync(OUT, { recursive: true })
const t0 = Date.now()
const results: { check: string; pass: boolean; evidence: unknown; s: number }[] = []
const record = (check: string, pass: boolean, evidence: unknown) => {
  const entry = { check, pass, evidence, s: (Date.now() - t0) / 1000 }
  results.push(entry)
  console.log(JSON.stringify(entry))
}
const attempt = async (check: string, run: () => Promise<unknown>) => {
  try {
    const evidence = await run()
    record(check, true, evidence)
  } catch (error) {
    record(check, false, String((error as Error)?.message ?? error).slice(0, 800))
  }
}
const until = async <T>(
  what: string,
  ms: number,
  probe: () => Promise<T | undefined>,
): Promise<T> => {
  const deadline = Date.now() + ms
  let last: unknown
  for (;;) {
    try {
      const value = await probe()
      if (value !== undefined) return value
    } catch (error) {
      last = error
    }
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}${last ? `: ${last}` : ''}`)
    await Bun.sleep(1500)
  }
}
let shots = 0
const shot = async (page: Page, name: string) => {
  shots++
  const file = join(OUT, `${step}-${String(shots).padStart(2, '0')}-${name}.png`)
  await page.screenshot({ path: file }).catch(() => {})
  return file
}

/** The hosted sign-in, as the account page makes it; answers the session cookie. */
async function signIn(email: string, password: string): Promise<string> {
  // The hosted side limits sign-ins per address; the checks sign in often, so a 429 waits.
  let response: Response
  for (let attempt = 1; ; attempt += 1) {
    response = await fetch(`${API}/platform/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: APP },
      body: JSON.stringify({ email, password }),
    })
    if (response.status !== 429 || attempt >= 6) break
    const after = Number(response.headers.get('retry-after') ?? Number.NaN)
    await new Promise((r) => setTimeout(r, (Number.isFinite(after) ? after : 20) * 1000))
  }
  if (!response.ok)
    throw new Error(`sign-in ${response.status}: ${(await response.text()).slice(0, 300)}`)
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ')
}
async function workspaceIdFor(cookie: string): Promise<string> {
  const response = await fetch(`${API}/platform/workspaces`, { headers: { cookie, origin: APP } })
  const body: Loose = await response.json()
  const list: Loose[] = Array.isArray(body) ? body : (body.workspaces ?? [])
  const found = list.find((w) => w.slug === SLUG)
  if (!found) throw new Error(`no workspace ${SLUG} among ${list.map((w) => w.slug).join(', ')}`)
  return found.id ?? found.workspaceId
}
function rpc(cookie: string, workspaceId: string): Loose {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `${API}/trpc`,
        headers: { ...TRPC_REQUEST_HEADERS, cookie, 'Podium-Workspace-Id': workspaceId },
      }),
    ],
  })
}
/** The prompts a scripted agent was given, from its own record on its machine. */
/** What the scripted agent of a session wrote down: its boot, every submit, its hooks. */
function records(session: { id: string; machine: string }): Loose[] {
  const file = join(SOURCE_DIR, session.machine, 'agent-home', 'records', `${session.id}.jsonl`)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}
function prompts(session: { id: string; machine: string }): string[] {
  return records(session)
    .filter((entry) => entry.t === 'submit')
    .map((entry) => String(entry.prompt))
}
/** The mail the hosted rig captured for `to` (its control port; RIG_CONTROL, RIG_CONTROL_TOKEN). */
async function mailTo(to: string): Promise<{ kind?: string; text: string }[]> {
  const response = await fetch(`${need('RIG_CONTROL')}/mail?to=${encodeURIComponent(to)}`, {
    headers: { authorization: `Bearer ${need('RIG_CONTROL_TOKEN')}` },
  })
  if (!response.ok) throw new Error(`mail ${response.status}`)
  return (await response.json()) as { kind?: string; text: string }[]
}
const linkIn = (text: string): string | undefined => /https:\/\/\S+/.exec(text)?.[0]

async function browserContext(
  mobile = false,
): Promise<{ close(): Promise<void>; context: BrowserContext }> {
  const browser = await chromium.launch()
  // The operator's real sizes: a 1600×1000 desktop window, an iPhone 13 with its user agent, so
  // the server and the shell treat it as the phone it is (a bare 390×844 window is a desktop).
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    ...(mobile ? devices['iPhone 13'] : { viewport: { width: 1600, height: 1000 } }),
  })
  return { context, close: () => browser.close() }
}
/** "Sign in to continue"'s way to the sign-in page: a link (a button on older pages). */
const continueLink = (page: Page) =>
  page
    .getByRole('link', { name: 'Sign in', exact: true })
    .or(page.getByRole('button', { name: 'Sign in', exact: true }))
    .first()
async function accountSignIn(page: Page, email: string, password: string) {
  await page.goto(`${APP}/account/sign-in`)
  await page.locator('input[name="email"]').fill(email)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 })
}

/**
 * Opens a session's pane by the screen's own address (the worktree and the pane), as a link to it
 * does. The screen keeps both in its address only while the pane is open.
 */
async function openPane(page: Page, cwd: string, id: string): Promise<void> {
  const query = `wt=${encodeURIComponent(cwd)}&pane=${encodeURIComponent(id)}`
  await page.goto(`${APP}/w/${SLUG}/workspace?${query}`)
  await page.waitForTimeout(8000)
  if (!page.url().includes(`pane=${encodeURIComponent(id)}`))
    throw new Error(`the pane did not open: ${page.url()}`)
}

/** Where the rig's sessions run (`machine-entry.ts`). */
const RUNNING_CWD = '/work'
const ownerEmail = need('RIG_OWNER_EMAIL')
const ownerPassword = need('RIG_OWNER_PASSWORD')

/**
 * Time to first content of one screen: from the navigation (or the keystroke) until `ready`
 * answers true, polled every 100 ms. A screen that shows nothing in `limitMs` fails with its shot.
 */
async function timed(
  page: Page,
  name: string,
  open: () => Promise<unknown>,
  ready: () => Promise<boolean>,
  limitMs = 60_000,
): Promise<{ firstContentMs: number; screenshot: string }> {
  const t0 = Date.now()
  await open()
  while (!(await ready().catch(() => false))) {
    if (Date.now() - t0 > limitMs) {
      throw new Error(
        `${name}: no content after ${limitMs} ms (${await shot(page, `${name}-empty`)})`,
      )
    }
    await page.waitForTimeout(100)
  }
  const firstContentMs = Date.now() - t0
  return { firstContentMs, screenshot: await shot(page, name) }
}
const shows = (page: Page, selector: string) => page.locator(selector).first().isVisible()
const textOf = async (page: Page, selector: string) =>
  (
    await page
      .locator(selector)
      .first()
      .innerText({ timeout: 200 })
      .catch(() => '')
  ).trim()

/**
 * The brief's screens, timed: the deck, the board, an issue page with a long history, search and
 * a long session's chat, on web at 1600×1000 and on phone web. The targets come from the
 * environment for the primary copy (picked by counts, never by name) and default to the rig's.
 *   RIG_SCREEN_ISSUE    an issue with a long history      RIG_SCREEN_MISSION  a task with a deck
 *   RIG_SCREEN_SESSION  a session with a long chat         RIG_SCREEN_CWD      its working folder
 *   RIG_SCREEN_SEARCH   a word search finds
 *   RIG_SCREEN_SYNTH_SESSION, RIG_SCREEN_SYNTH_CWD  a long session on a test machine (long-session.ts)
 *   RIG_SCREEN_SESSION_ISSUE/_TITLE, RIG_SCREEN_SYNTH_ISSUE/_TITLE  the task each one is opened by
 * Evidence is times and shots only; the report redacts the shots of a real workspace.
 */
async function screens(mobile: boolean): Promise<void> {
  const issue = process.env.RIG_SCREEN_ISSUE ?? manifest.issues[0].id
  const mission = process.env.RIG_SCREEN_MISSION
  const session = process.env.RIG_SCREEN_SESSION ?? manifest.sessions[0].id
  const cwd = process.env.RIG_SCREEN_CWD ?? RUNNING_CWD
  const term = process.env.RIG_SCREEN_SEARCH ?? 'rig'
  const where = mobile ? 'phone web' : 'web'
  const tag = mobile ? 'phone' : 'web'
  const { context, close } = await browserContext(mobile)
  try {
    const page = await context.newPage()
    await accountSignIn(page, ownerEmail, ownerPassword)
    await attempt(`${where}: the board, time to first content`, () =>
      timed(
        page,
        `${tag}-board`,
        () => page.goto(`${APP}/w/${SLUG}/issues`),
        () => shows(page, '[data-issue-id]'),
      ),
    )
    await attempt(`${where}: an issue with a long history, time to first content`, () =>
      timed(
        page,
        `${tag}-issue`,
        () => page.goto(`${APP}/w/${SLUG}/issues/${encodeURIComponent(issue)}`),
        async () => (await textOf(page, '[data-testid="issue-page"]')).length > 200,
      ),
    )
    // The deck shows beside a task with a mission; the rig's workspace has none.
    if (mission !== undefined) {
      await attempt(`${where}: the deck, time to first content`, () =>
        timed(
          page,
          `${tag}-deck`,
          () => page.goto(`${APP}/w/${SLUG}/issues/${encodeURIComponent(mission)}`),
          () => shows(page, '[data-testid="flight-deck-rows"]'),
        ),
      )
    } else {
      const why = 'no task with a mission named (RIG_SCREEN_MISSION)'
      console.log(JSON.stringify({ notTimed: `${where}: the deck`, why }))
    }
    if (!mobile) {
      await attempt(`${where}: search, time to the first answer`, async () => {
        await page.goto(`${APP}/w/${SLUG}/issues`)
        await page.locator('[data-issue-id]').first().waitFor({ timeout: 60_000 })
        await page.keyboard.press('Control+k')
        const input = page.getByPlaceholder('Search tasks, agents and commands…')
        // The command palette is a Labs feature (`command-palette`); off, there is nothing to time.
        if (
          !(await input.waitFor({ timeout: 5_000 }).then(
            () => true,
            () => false,
          ))
        ) {
          return { timed: false, reason: 'the command palette is off (Labs) for this account' }
        }
        return await timed(
          page,
          `${tag}-search`,
          () => input.fill(term),
          async () => (await page.locator('[role="option"]').filter({ hasText: term }).count()) > 0,
          30_000,
        )
      })
    }
    // A session with a task is opened the way an owner does: the work list filtered by the task's
    // title, the task clicked, its session's tab picked when the task has several. A session link
    // (?pane=) lost to the stored layout's focus a few seconds after the load (POD-9174, r2),
    // so the link is only the fallback for a session without a task (the rig's own runs).
    const shownPane = () => new URL(page.url()).searchParams.get('pane')
    const openByClick = async (id: string, task: string, title: string) => {
      await page.goto(`${APP}/w/${SLUG}/workspace`)
      const filter = page.getByPlaceholder('Filter tasks')
      await filter.waitFor({ timeout: 60_000 })
      await filter.fill(title)
      await page.locator(`[data-issue-row="${task}"]`).first().click({ timeout: 60_000 })
      const tab = page.locator(`[data-tab-drag-id="${id}"]`).first()
      const deadline = Date.now() + 30_000
      while (shownPane() !== id && Date.now() < deadline) {
        if (await tab.isVisible().catch(() => false)) await tab.click()
        await page.waitForTimeout(500)
      }
    }
    const chatOf = async (
      name: string,
      id: string,
      folder: string,
      task?: string,
      title?: string,
    ) => {
      const query = `wt=${encodeURIComponent(folder)}&pane=${encodeURIComponent(id)}`
      // A phone opens a session in the phone app: a session link sends it to
      // /mobile/session/<id> (hosted from POD-9175 on), whose conversation is timed.
      if (mobile) {
        const phoneConversationText = () =>
          page.evaluate(() => {
            const viewport = document.querySelector('[data-testid="conversation-viewport"]')
            if (!(viewport instanceof HTMLElement)) return 0
            let chrome = 0
            for (const id of [
              'conversation-composer-layer',
              'machine-offline-banner',
              'transcript-empty',
            ]) {
              const node = viewport.querySelector(`[data-testid="${id}"]`)
              if (node instanceof HTMLElement) chrome += node.innerText.trim().length
            }
            return viewport.innerText.trim().length - chrome
          })
        const landed = () =>
          new URL(page.url()).pathname === `/mobile/session/${encodeURIComponent(id)}`
        const pane = await timed(
          page,
          `${tag}-${name}`,
          () => page.goto(`${APP}/w/${SLUG}/workspace?pane=${encodeURIComponent(id)}`),
          async () => landed() && (await shows(page, '[data-testid="conversation-viewport"]')),
        )
        const chat = await timed(
          page,
          `${tag}-${name}-chat`,
          async () => {},
          // The conversation itself: the banner, the composer and the lifecycle card do not count,
          // nor do the grey placeholder bubbles shown while the transcript loads.
          async () => landed() && (await phoneConversationText()) > 200,
        )
        return {
          opened: 'phone app',
          paneMs: pane.firstContentMs,
          chatMs: chat.firstContentMs,
          screenshots: [pane.screenshot, chat.screenshot],
        }
      }
      const opened = task !== undefined && title !== undefined ? 'click' : 'link'
      const pane = await timed(
        page,
        `${tag}-${name}`,
        () =>
          opened === 'click'
            ? openByClick(id, task as string, title as string)
            : page.goto(`${APP}/w/${SLUG}/workspace?${query}`),
        async () =>
          shownPane() === id &&
          ((await shows(page, '.xterm:visible')) ||
            (await shows(page, '[data-testid="chat-surface"]:visible'))),
      )
      // Earlier panes stay in the page, hidden (r3): only the shown pane's switch and chat count.
      const chatTab = page.locator('[data-testid="mode-chat"]:visible').first()
      let switchedToChat = false
      const chat = await timed(
        page,
        `${tag}-${name}-chat`,
        async () => {},
        async () => {
          // A session run as a CLI opens on its terminal; the owner switches the panel to Chat.
          // Clicked until it holds.
          if (
            (await chatTab.isVisible().catch(() => false)) &&
            (await chatTab.getAttribute('aria-selected').catch(() => null)) !== 'true'
          ) {
            await chatTab.click().catch(() => {})
            switchedToChat = true
          }
          return (
            shownPane() === id &&
            (await textOf(page, '[data-testid="chat-surface"]:visible')).length > 200
          )
        },
      )
      return {
        opened,
        switchedToChat,
        paneMs: pane.firstContentMs,
        chatMs: chat.firstContentMs,
        screenshots: [pane.screenshot, chat.screenshot],
      }
    }
    await attempt(`${where}: a long session's chat, time to first content`, () =>
      chatOf(
        'session',
        session,
        cwd,
        process.env.RIG_SCREEN_SESSION_ISSUE,
        process.env.RIG_SCREEN_SESSION_TITLE,
      ),
    )
    // The primary copy's own sessions keep their chat on machines the test may not reach; a long
    // session made on a test machine before the move (long-session.ts) is timed beside them.
    const synth = process.env.RIG_SCREEN_SYNTH_SESSION
    if (synth !== undefined) {
      await attempt(`${where}: a test machine's long session's chat, time to first content`, () =>
        chatOf(
          'synth',
          synth,
          process.env.RIG_SCREEN_SYNTH_CWD ?? RUNNING_CWD,
          process.env.RIG_SCREEN_SYNTH_ISSUE,
          process.env.RIG_SCREEN_SYNTH_TITLE,
        ),
      )
    }
  } finally {
    await close()
  }
}

/**
 * The owner's Work list on web: its Open count above 0 within 60 s, held for 30 s. With two or
 * more members the list is personal (POD-6294): the owner sees the open tasks they started,
 * joined or were given, not the workspace's (POD-9147); the count is recorded.
 */
async function ownerWorkList(): Promise<void> {
  const { context, close } = await browserContext()
  try {
    const page = await context.newPage()
    await accountSignIn(page, ownerEmail, ownerPassword)
    await attempt("web: the owner's Work list shows their open tasks", async () => {
      const openCount = async () => {
        const text = await page
          .getByText(/^Open\s*\d+$/)
          .first()
          .textContent({ timeout: 500 })
          .catch(() => '')
        return Number(/\d+/.exec(text ?? '')?.[0] ?? 0)
      }
      const t0 = Date.now()
      await page.goto(`${APP}/w/${SLUG}/workspace`)
      const seen: { ms: number; open: number }[] = []
      let first = 0
      while (Date.now() - t0 < 60_000) {
        const open = await openCount()
        if (seen.at(-1)?.open !== open) seen.push({ ms: Date.now() - t0, open })
        if (open > 0) {
          first = Date.now() - t0
          break
        }
        await page.waitForTimeout(250)
      }
      if (!first)
        throw new Error(
          `no open task within 60 s: ${JSON.stringify(seen)} (${await shot(page, 'worklist-empty')})`,
        )
      // Held: a list that shows its tasks and then empties is the failure this check is for.
      while (Date.now() - t0 < first + 30_000) {
        const open = await openCount()
        if (seen.at(-1)?.open !== open) seen.push({ ms: Date.now() - t0, open })
        await page.waitForTimeout(500)
      }
      const last = seen.at(-1)?.open ?? 0
      if (last === 0)
        throw new Error(
          `the list emptied: ${JSON.stringify(seen)} (${await shot(page, 'worklist-emptied')})`,
        )
      return { firstContentMs: first, open: last, seen, screenshot: await shot(page, 'worklist') }
    })
  } finally {
    await close()
  }
}

/** The runbook's join command for a machine that missed the move (see the header). */
async function joinCommand(): Promise<void> {
  const { context, close } = await browserContext()
  try {
    const page = await context.newPage()
    await accountSignIn(page, ownerEmail, ownerPassword)
    await attempt('web: Add machine gives a join command', async () => {
      await page.goto(`${APP}/w/${SLUG}/settings/machines`)
      await page.getByRole('button', { name: 'Add machine' }).click({ timeout: 60_000 })
      await page.getByRole('button', { name: /Create command/i }).click({ timeout: 30_000 })
      const token = await until('the join command', 30_000, async () => {
        const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ')
        return /--join\s+(\S+)/.exec(text)?.[1]
      })
      writeFileSync(join(OUT, 'join.token'), token, { mode: 0o600 })
      return { tokenChars: token.length }
    })
  } finally {
    await close()
  }
}

/** The brief's "a new session on one answers": a session started after the move, on the machine
 *  of the first live session, gets a prompt through to its agent. */
async function newSessionAnswers(api: Loose, cookie: string, workspaceId: string): Promise<void> {
  await attempt('a new session on a machine answers', async () => {
    const machine = manifest.sessions[0]
    // Given the stored credential (when the setup made one): its sealed secret must open here.
    const credential = manifest.credential as { id: string; sha256: string } | undefined
    const created = await api.sessions.create.mutate({
      agentKind: 'claude-code',
      cwd: '/work',
      title: `rig after-move session ${Date.now()}`,
      machineId: machine.machineId,
      ...(credential ? { credentialId: credential.id } : {}),
    })
    if (!created.sessionId) throw new Error(`sessions.create answered ${JSON.stringify(created)}`)
    const session = { id: created.sessionId as string, machine: machine.machine }
    await until('the new session to be live', 90_000, async () => {
      const status = await api.sessions.status.query({ ref: session.id })
      return status?.status === 'live' ? true : undefined
    })
    const text = `after the move: a prompt to a new session at ${new Date().toISOString()}`
    await api.sessions.sendText.mutate({ sessionId: session.id, text })
    await until('the new agent to get the prompt', 120_000, async () =>
      prompts(session).includes(text) ? true : undefined,
    )
    const boot = records(session).find((entry) => entry.t === 'boot')
    if (credential && boot?.credential !== credential.sha256) {
      throw new Error(
        `the stored credential did not reach the new session: its agent got ${boot?.credential ? 'another token' : 'no token'}`,
      )
    }
    // The session tool token: the agent lists its mounts' tools with the headers it was given.
    // A deployment that registers no tool mount provider starts agents without mounts, and so
    // without a token: nothing to prove then, and the result says so.
    const mounted = (boot?.argv as string[] | undefined)?.includes('--mcp-config') === true
    const mcp: Loose[] = mounted
      ? await until('the agent to reach its tool mounts', 60_000, async () => {
          const answers = records(session).filter((entry) => entry.t === 'mcp')
          return answers.length ? answers : undefined
        })
      : []
    if (mounted && !mcp.some((answer) => answer.status === 200 && answer.tools > 0))
      throw new Error(`the session tool token was refused: ${JSON.stringify(mcp)}`)
    // A machine upload: a long tool output goes up as a chat body with the machine upload token
    // and is read back from the api role whole.
    const marker = `rig-long-output ${session.id}`
    await api.sessions.sendText.mutate({ sessionId: session.id, text: marker })
    const expected = longOutputOf(marker)
    const sha256 = createHash('sha256').update(expected).digest('hex')
    const body = await until('the long output to be stored', 180_000, async () => {
      const response = await fetch(`${API}${chatBodyReadPath(session.id, sha256)}`, {
        headers: { cookie, origin: APP, 'Podium-Workspace-Id': workspaceId },
      })
      if (response.status === 404) return undefined
      if (!response.ok) throw new Error(`the body read answered ${response.status}`)
      return Buffer.from(await response.arrayBuffer())
    })
    if (createHash('sha256').update(body).digest('hex') !== sha256)
      throw new Error(`the stored body differs: ${body.byteLength} bytes`)
    return {
      sessionId: session.id,
      machine: session.machine,
      delivered: text,
      ...(credential ? { credentialOpened: true } : {}),
      toolToken: mounted
        ? mcp.map((answer) => ({
            server: answer.server,
            status: answer.status,
            tools: answer.tools,
          }))
        : 'no tool mounts: the agent was started without --mcp-config',
      machineUpload: { bytes: body.byteLength, sha256 },
    }
  })
}

if (step === 'owner') {
  const cookie = await signIn(ownerEmail, ownerPassword)
  const workspaceId = await workspaceIdFor(cookie)
  const api = rpc(cookie, workspaceId)
  record('owner signs in and finds the workspace', true, { slug: SLUG, workspaceId })

  await attempt('both daemons connected under their old ids', async () => {
    const machines: Loose[] = await until('both daemons online', 180_000, async () => {
      const rows: Loose[] = await api.machines.list.query()
      const want = manifest.sessions.map((s: Loose) => s.machineId)
      return want.every((id: string) => rows.some((m) => m.id === id && m.online))
        ? rows
        : undefined
    })
    return machines.map((m) => ({ id: m.id, name: m.name, online: m.online }))
  })
  // Minted with the workspace's moved keys (POD-9144/9145): never shown, only its length.
  await attempt('a pairing code mints', async () => {
    const answer: Loose = await api.machines.pairingCode.mutate({})
    if (typeof answer?.code !== 'string' || answer.code.length < 8)
      throw new Error(`machines.pairingCode answered without a code (${Object.keys(answer ?? {})})`)
    return { codeChars: answer.code.length }
  })
  // The agent processes themselves (the same ones, started before the move) are read on the
  // machines' host: `rig.sh agents`.
  await attempt('the three sessions are still live', async () => {
    const states: Record<string, string> = {}
    for (const session of manifest.sessions) {
      const status = await api.sessions.status.query({ ref: session.id })
      states[session.title] = status.status
      if (status.status !== 'live') throw new Error(`${session.title} is ${status.status}`)
    }
    return { states }
  })
  const before = Object.fromEntries(manifest.sessions.map((s: Loose) => [s.id, prompts(s).length]))
  await attempt('a prompt works', async () => {
    const session = manifest.sessions[0]
    const text = `after the move: a prompt to ${session.title} at ${new Date().toISOString()}`
    await api.sessions.sendText.mutate({ sessionId: session.id, text })
    await until('the agent to get the prompt', 120_000, async () =>
      prompts(session).includes(text) ? true : undefined,
    )
    const all = prompts(session)
    return {
      delivered: text,
      promptsBefore: before[session.id],
      promptsNow: all.length,
      last3: all.slice(-3),
    }
  })
  await newSessionAnswers(api, cookie, workspaceId)
  await attempt('a mail works', async () => {
    const session = manifest.sessions[1]
    const body = `after the move: a mail to ${session.title}`
    const sent = await api.messages.send.mutate({ to: session.id, body, urgency: 'next-turn' })
    await until('the agent to get the mail', 180_000, async () =>
      prompts(session).some((p) => p.includes(body)) ? true : undefined,
    )
    return { sent: sent?.id ?? sent, delivered: true }
  })
  await attempt('an automation works', async () => {
    const session = manifest.sessions[2]
    const prompt = `after the move: an automation for ${session.title}`
    const made = await api.automations.create.mutate({
      name: 'rig after-move one-off',
      scheduleKind: 'once',
      runAt: new Date(Date.now() + 70_000).toISOString(),
      targetSessionId: session.id,
      agentKind: CLAUDE_CODE_HARNESS_KIND,
      prompt,
      enabled: true,
    })
    await until('the automation to fire', 300_000, async () =>
      prompts(session).some((p) => p.includes(prompt)) ? true : undefined,
    )
    return { automation: made?.id ?? made, fired: true }
  })
  await attempt('an artifact upload works', async () => {
    const issueId = manifest.issues[0].id
    const bytes = Buffer.from(`# After the move\n\n${'uploaded on Podium Cloud\n'.repeat(200)}`)
    const uploadId = crypto.randomUUID()
    const apply = (upload: Loose) =>
      api.issues.panelApply.mutate({ id: issueId, op: 'artifact-upload', upload })
    await apply({
      action: 'begin',
      uploadId,
      path: 'after-move.md',
      entry: 'after-move.md',
      files: [{ path: 'after-move.md', size: bytes.length }],
      title: 'after-move.md',
    })
    await apply({
      action: 'chunk',
      uploadId,
      file: 'after-move.md',
      offset: 0,
      dataBase64: bytes.toString('base64'),
    })
    const committed = await apply({ action: 'commit', uploadId })
    return { issueId, bytes: bytes.length, committed: JSON.stringify(committed).slice(0, 300) }
  })
  await attempt('a search works', async () => {
    const rows: Loose[] = await api.issues.search.query({ text: 'zanzibar1' })
    const titles = rows.map((r) => r.title)
    if (titles.length < 3) throw new Error(`3 issues expected, found ${JSON.stringify(titles)}`)
    const history: Loose[] = await api.issues.search.query({
      text: manifest.historySearch ?? 'session',
    })
    return { zanzibar1: titles, historyHits: history.length }
  })

  // The screens.
  const { context, close } = await browserContext()
  try {
    const page = await context.newPage()
    await accountSignIn(page, ownerEmail, ownerPassword)
    await shot(page, 'account-workspaces')
    await attempt('web: the workspace opens', async () => {
      await page.goto(`${APP}/w/${SLUG}/`)
      await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {})
      await page.waitForTimeout(4000)
      return { url: page.url(), screenshot: await shot(page, 'web-workspace') }
    })
    await attempt('web: an ended session of the history opens', async () => {
      // An exited session of the history (the full history of an ended session depends on
      // POD-8468): by its pane address, then from its task's page, as a person reaches it.
      const ended = manifest.queuedMailTo as string
      const cwd = process.env.RIG_ENDED_CWD
      const issue = process.env.RIG_ENDED_ISSUE
      if (!cwd || !issue) throw new Error('RIG_ENDED_CWD and RIG_ENDED_ISSUE are required')
      const composer = page.getByPlaceholder('What should change, and why?')
      await openPane(page, cwd, ended).catch(() => {})
      const byAddress = !(await composer.isVisible().catch(() => false))
      const addressShot = await shot(page, 'web-ended-session-by-address')
      await page.goto(`${APP}/w/${SLUG}/issues/${encodeURIComponent(issue)}`)
      await page.waitForTimeout(8000)
      const taskShot = await shot(page, 'web-ended-session-task')
      // The task's sessions list names it by its title; a person clicks it there.
      const title = process.env.RIG_ENDED_TITLE ?? ''
      let fromTask = false
      if (title) {
        const taskUrl = page.url()
        await page.getByText(title, { exact: true }).first().click({ timeout: 30_000 })
        await page.waitForTimeout(6000)
        // Opened: the screen moved to the session's pane, its chat or its terminal.
        fromTask =
          page.url() !== taskUrl ||
          (await page
            .locator('.xterm, [data-testid="mode-chat"]')
            .first()
            .isVisible()
            .catch(() => false))
      }
      const openedShot = await shot(page, 'web-ended-session-opened')
      const shown = (
        await page
          .locator('main')
          .first()
          .innerText()
          .catch(() => '')
      ).slice(0, 800)
      const evidence = { byAddress, fromTask, url: page.url(), shown }
      if (!byAddress && !fromTask) {
        throw new Error(
          `the ended session opened neither by its address nor from its task: ${JSON.stringify(evidence)} (${addressShot}, ${taskShot}, ${openedShot})`,
        )
      }
      return { session: ended, ...evidence, screenshots: [addressShot, taskShot, openedShot] }
    })
    await attempt('web: a running session opens', async () => {
      const running = manifest.sessions[0]
      await openPane(page, RUNNING_CWD, running.id)
      const terminal = await page
        .locator('.xterm')
        .first()
        .isVisible()
        .catch(() => false)
      if (!terminal) {
        await shot(page, 'web-running-session-no-terminal')
        throw new Error(`no terminal shown for ${running.title}`)
      }
      const cli = await shot(page, 'web-running-session')
      // The chat view: the turns before the move and after it, in one history.
      await page.getByTestId('mode-chat').click()
      await page.waitForTimeout(4000)
      return { url: page.url(), screenshots: [cli, await shot(page, 'web-running-session-chat')] }
    })
  } finally {
    await close()
  }
  const phone = await browserContext(true)
  try {
    const page = await phone.context.newPage()
    await accountSignIn(page, ownerEmail, ownerPassword)
    await attempt('phone web: the workspace opens', async () => {
      await page.goto(`${APP}/mobile/`)
      await page.waitForTimeout(6000)
      return { url: page.url(), screenshot: await shot(page, 'phone-web') }
    })
  } finally {
    await phone.close()
  }
} else if (step === 'machines') {
  // A real workspace (the primary copy): its own machines must stay offline, the paired test
  // machines (manifest.sessions) online under their ids. Counts only: the names are private.
  const cookie = await signIn(ownerEmail, ownerPassword)
  const api = rpc(cookie, await workspaceIdFor(cookie))
  const want: string[] = manifest.sessions.map((s: Loose) => s.machineId)
  await attempt('the test machines are online under their ids, the others offline', async () => {
    const rows: Loose[] = await until('the test machines online', 600_000, async () => {
      const list: Loose[] = await api.machines.list.query()
      return want.every((id) => list.some((m) => m.id === id && m.online)) ? list : undefined
    })
    const others = rows.filter((m) => !want.includes(m.id))
    if (others.some((m) => m.online))
      throw new Error(`${others.filter((m) => m.online).length} other machine(s) online`)
    return { testMachinesOnline: want.length, otherMachines: others.length, otherOnline: 0 }
  })
  await attempt('a pairing code mints', async () => {
    const answer: Loose = await api.machines.pairingCode.mutate({})
    if (typeof answer?.code !== 'string' || answer.code.length < 8)
      throw new Error(`machines.pairingCode answered without a code (${Object.keys(answer ?? {})})`)
    return { codeChars: answer.code.length }
  })
} else if (step === 'screens') {
  await screens(false)
  await screens(true)
} else if (step === 'join') {
  await joinCommand()
} else if (step === 'worklist') {
  await ownerWorkList()
} else if (step === 'session') {
  const cookie = await signIn(ownerEmail, ownerPassword)
  const workspaceId = await workspaceIdFor(cookie)
  await newSessionAnswers(rpc(cookie, workspaceId), cookie, workspaceId)
} else if (step === 'members') {
  const password = need('RIG_MEMBER_PASSWORD')
  for (const member of manifest.members) {
    const { context, close } = await browserContext()
    try {
      const page = await context.newPage()
      await attempt(`${member.name} accepts the invitation`, async () => {
        // The invitation the import sent, from the hosted rig's mail.
        const invitation = (await mailTo(member.email)).findLast(
          (mail) => mail.kind === 'workspace-invitation',
        )
        const link = invitation && linkIn(invitation.text)
        if (!link) throw new Error(`no invitation mail for ${member.email}`)
        await page.goto(link)
        await page.waitForTimeout(2000)
        await shot(page, `${member.email}-1-invitation`)
        // "Sign in to continue". A person who has an account already (an earlier run on the same
        // hosted side made it; a workspace purge keeps accounts) signs in; a new person signs up.
        await continueLink(page).click()
        await page.locator('input[name="email"]').fill(member.email)
        await page.locator('input[name="password"]').fill(password)
        await page.getByRole('button', { name: 'Sign in', exact: true }).click()
        const hadAccount = await page
          .waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 8000 })
          .then(
            () => true,
            () => false,
          )
        if (!hadAccount) {
          await page.getByRole('link', { name: 'Create an account' }).click()
          await page.locator('input[name="name"]').fill(member.name)
          await page.locator('input[name="email"]').fill(member.email)
          await page.locator('input[name="password"]').fill(password)
          await page.getByRole('button', { name: 'Create account' }).click()
          await page.getByRole('heading', { name: 'Check your email' }).waitFor({ timeout: 30_000 })
          await shot(page, `${member.email}-2-check-your-email`)
          // The verification link from the mail; it may ask for the password once more.
          const verification = await until('the verification mail', 60_000, async () => {
            const mail = (await mailTo(member.email)).findLast(
              (m) => m.kind !== 'workspace-invitation' && /verif/i.test(`${m.kind} ${m.text}`),
            )
            return mail && linkIn(mail.text)
          })
          await page.goto(verification)
          const confirm = page.getByRole('button', { name: 'Verify email' })
          if (await confirm.isVisible({ timeout: 5000 }).catch(() => false)) {
            await page.locator('input[name="password"]').fill(password)
            await confirm.click()
          }
          await page.getByRole('heading', { name: 'Email verified' }).waitFor({ timeout: 30_000 })
          await shot(page, `${member.email}-3-verified`)
        }
        // Back to the invitation, signed in: accept it.
        await page.goto(link)
        await page.waitForTimeout(2000)
        const signIn = continueLink(page)
        if (await signIn.isVisible().catch(() => false)) {
          await signIn.click()
          await page.locator('input[name="email"]').fill(member.email)
          await page.locator('input[name="password"]').fill(password)
          await page.getByRole('button', { name: 'Sign in', exact: true }).click()
          await page.waitForTimeout(3000)
        }
        await shot(page, `${member.email}-4-invitation-signed-in`)
        await page
          .getByRole('button', { name: /accept|join/i })
          .first()
          .click({ timeout: 30_000 })
        await page.waitForTimeout(4000)
        return {
          hadAccount,
          url: page.url(),
          screenshot: await shot(page, `${member.email}-5-accepted`),
        }
      })
      await attempt(`${member.name} finds their own issues as theirs`, async () => {
        const cookie = await signIn(member.email, password)
        const workspaceId = await workspaceIdFor(cookie)
        const api = rpc(cookie, workspaceId)
        const rows: Loose[] = await api.issues.search.query({ text: `${member.name}: rig issue` })
        const mine = manifest.issues
          .filter((i: Loose) => i.owner === member.name)
          .map((i: Loose) => i.id)
        const found = rows.filter((r) => mine.includes(r.id))
        if (found.length !== mine.length) throw new Error(`found ${found.length} of ${mine.length}`)
        const owners = [...new Set(found.map((r) => r.ownerUserId ?? r.owner?.id))]
        return { found: found.map((r) => r.title), ownerIds: owners }
      })
    } finally {
      await close()
    }
  }
} else if (step === 'keys') {
  const { context, close } = await browserContext()
  try {
    const page = await context.newPage()
    await accountSignIn(page, ownerEmail, ownerPassword)
    const session = manifest.sessions[0]
    await attempt('a terminal keystroke works', async () => {
      await openPane(page, RUNNING_CWD, session.id)
      // The terminal view (a person may have left the session on its chat view).
      const cli = page.getByTestId('mode-native')
      if (await cli.isVisible().catch(() => false)) await cli.click()
      const terminal = page.locator('.xterm').first()
      await terminal.click()
      const text = `keys after the move ${Date.now()}`
      await page.keyboard.type(text, { delay: 20 })
      await page.keyboard.press('Enter')
      await until('the agent to get the typed line', 60_000, async () =>
        prompts(session).some((p) => p.includes(text)) ? true : undefined,
      )
      return { typed: text, screenshot: await shot(page, 'terminal-typed') }
    })
  } finally {
    await close()
  }
} else if (step === 'isolation') {
  // Another account's own workspace on the same hosted side sees nothing of the moved one.
  const otherEmail = need('RIG_OTHER_EMAIL')
  const otherPassword = need('RIG_OTHER_PASSWORD')
  const otherOrg = need('RIG_OTHER_ORG')
  const nativeSlug = `${SLUG}-native`
  const movedId = await workspaceIdFor(await signIn(ownerEmail, ownerPassword))
  const other = await signIn(otherEmail, otherPassword)
  let nativeId = ''
  await attempt('another account makes a workspace of its own', async () => {
    const response = await fetch(`${API}/platform/workspaces`, {
      method: 'POST',
      headers: { cookie: other, origin: APP, 'content-type': 'application/json' },
      body: JSON.stringify({ slug: nativeSlug, organizationId: otherOrg }),
    })
    const body: Loose = await response.json().catch(() => null)
    if (response.status !== 201) throw new Error(`${response.status} ${JSON.stringify(body)}`)
    nativeId = await until('the native workspace to be listed', 120_000, async () => {
      const listed = await fetch(`${API}/platform/workspaces`, {
        headers: { cookie: other, origin: APP },
      }).then((r) => r.json() as Promise<Loose>)
      const list: Loose[] = Array.isArray(listed) ? listed : (listed.workspaces ?? [])
      const found = list.find((w) => w.slug === nativeSlug)
      return found ? String(found.id ?? found.workspaceId) : undefined
    })
    return { slug: nativeSlug, id: nativeId }
  })
  await attempt('the other account lists only its own workspace', async () => {
    const listed: Loose = await fetch(`${API}/platform/workspaces`, {
      headers: { cookie: other, origin: APP },
    }).then((r) => r.json())
    const slugs = (Array.isArray(listed) ? listed : (listed.workspaces ?? [])).map(
      (w: Loose) => w.slug,
    )
    if (slugs.includes(SLUG)) throw new Error(`lists the moved workspace: ${slugs.join(', ')}`)
    return { slugs }
  })
  await attempt('the moved workspace refuses the other account', async () => {
    const answer = await rpc(other, movedId)
      .issues.search.query({ text: 'rig issue' })
      .then(
        (rows: Loose[]) => ({ refused: false, rows: rows.length }),
        (error: Loose) => ({ refused: true, error: String(error?.message ?? error).slice(0, 200) }),
      )
    if (!answer.refused) throw new Error(`answered ${answer.rows} rows`)
    return answer
  })
  await attempt('the native workspace holds none of the moved rows', async () => {
    const api = rpc(other, nativeId)
    const issues: Loose[] = await until('the native workspace to answer', 120_000, () =>
      api.issues.search.query({ text: 'rig issue' }),
    )
    const machines: Loose[] = await api.machines.list.query()
    const movedMachineIds: string[] = manifest.sessions.map((s: Loose) => s.machineId)
    const shared = machines.filter((m: Loose) => movedMachineIds.includes(m.id))
    if (issues.length || shared.length)
      throw new Error(`issues ${issues.length}, moved machines ${shared.length}`)
    return { issues: issues.length, machines: machines.length }
  })
  const { context, close } = await browserContext()
  try {
    const page = await context.newPage()
    await attempt('web: the other account cannot open the moved workspace', async () => {
      await accountSignIn(page, otherEmail, otherPassword)
      await page.goto(`${APP}/w/${SLUG}/workspace`)
      await page.waitForTimeout(5000)
      const leaked = await page
        .getByText(/rig issue/)
        .first()
        .isVisible()
        .catch(() => false)
      const screenshot = await shot(page, 'other-account-moved-slug')
      if (leaked) throw new Error(`moved issues visible (${screenshot})`)
      return { url: page.url(), screenshot }
    })
  } finally {
    await close()
  }
} else if (step === 'old') {
  // The old address after the move, as an app and as a person with a fresh browser find it.
  const source = need('RIG_SOURCE')
  await attempt('old address: /health answers moved', async () => {
    const response = await fetch(`${source}/health`)
    const body: Loose = await response.json().catch(() => null)
    if (response.status !== 410 || body?.error !== 'workspace-moved')
      throw new Error(`answered ${response.status} ${JSON.stringify(body)?.slice(0, 300)}`)
    if (!String(body.movedTo ?? '').startsWith(API))
      throw new Error(`movedTo is ${body.movedTo}, not ${API}`)
    // The app's address beside it, for a person (POD-9151): never the API's.
    if (new URL(String(body.appUrl ?? API)).origin !== new URL(APP).origin)
      throw new Error(`appUrl is ${body.appUrl ?? 'missing'}, not ${APP}`)
    return { status: response.status, movedTo: body.movedTo, appUrl: body.appUrl }
  })
  const { context, close } = await browserContext()
  try {
    const page = await context.newPage()
    await attempt('old address: a fresh browser shows the moved notice', async () => {
      await page.goto(source)
      await page
        .getByRole('heading', { name: 'This workspace moved to Podium Cloud' })
        .waitFor({ timeout: 30_000 })
      const links = await page
        .locator('a[href]')
        .evaluateAll((nodes) => nodes.map((node) => (node as HTMLAnchorElement).href))
      // A person follows the link to the app, not to the API (POD-9151).
      // The app serves the workspace under its slug: the link opens the moved workspace.
      const workspacePage = `${new URL(APP).origin}/w/${encodeURIComponent(SLUG)}/`
      if (!links.includes(workspacePage))
        throw new Error(
          `the notice links ${links.join(', ')}, not the workspace at ${workspacePage}`,
        )
      return { links, screenshot: await shot(page, 'old-address-notice') }
    })
  } finally {
    await close()
  }
} else {
  console.error('usage: check.ts owner|screens|worklist|join|session|keys|members|isolation|old')
  process.exit(2)
}
writeFileSync(join(OUT, `${step}.json`), JSON.stringify(results, null, 2))
if (results.some((r) => !r.pass)) process.exitCode = 1
