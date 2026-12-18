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
 *     members   each member opens the invitation from their mail, makes their account, accepts,
 *               and finds their own issues as theirs (RIG_INVITES: JSON {email: link})
 *
 * RIG_ENDED_TASK: the title of the task whose session ended (the manifest's `queuedMailTo`).
 * Reads the setup manifest (RIG_MANIFEST) and the scripted agents' records under RIG_SOURCE_DIR
 * (the source rig's directory on this machine). Writes RIG_OUT/<step>.json and screenshots.
 *     RIG_APP, RIG_API, RIG_SLUG, RIG_OWNER_EMAIL, RIG_OWNER_PASSWORD, RIG_MEMBER_PASSWORD
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type BrowserContext, chromium, type Page } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import type { AppRouter } from '../../apps/server/src/router'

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
  const response = await fetch(`${API}/platform/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: APP },
    body: JSON.stringify({ email, password }),
  })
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
function prompts(session: { id: string; machine: string }): string[] {
  const file = join(SOURCE_DIR, session.machine, 'agent-home', 'records', `${session.id}.jsonl`)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.t === 'submit')
    .map((entry) => String(entry.prompt))
}
async function browserContext(
  mobile = false,
): Promise<{ close(): Promise<void>; context: BrowserContext }> {
  const browser = await chromium.launch()
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true } : {}),
  })
  return { context, close: () => browser.close() }
}
async function accountSignIn(page: Page, email: string, password: string) {
  await page.goto(`${APP}/account/sign-in`)
  await page.locator('input[name="email"]').fill(email)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL((url) => !url.pathname.endsWith('/sign-in'), { timeout: 60_000 })
}

/**
 * Opens what the command palette finds for `text`, as a person does: Ctrl+K, type, pick the first
 * option that names it. Answers the option chosen; throws when none names it.
 */
async function openFromPalette(page: Page, text: string): Promise<string> {
  await page.keyboard.press('Control+k')
  const input = page.getByPlaceholder('Search tasks, agents and commands…')
  await input.waitFor({ timeout: 30_000 })
  await input.fill(text)
  const option = page.getByRole('option').filter({ hasText: text }).first()
  await option.waitFor({ timeout: 30_000 })
  const chosen = ((await option.textContent()) ?? '').trim().slice(0, 200)
  await option.click()
  await page.waitForTimeout(5000)
  return chosen
}

const ownerEmail = need('RIG_OWNER_EMAIL')
const ownerPassword = need('RIG_OWNER_PASSWORD')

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
    const text = `after the move: a prompt to ${session.title}`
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
      agentKind: 'claude-code',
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
      // An exited session of the history, opened from its task: what its chat shows today
      // (the full history of an ended session depends on POD-8468).
      const ended = { id: manifest.queuedMailTo as string, task: process.env.RIG_ENDED_TASK }
      if (!ended.task) throw new Error('RIG_ENDED_TASK names no task of the ended session')
      const chosen = await openFromPalette(page, ended.task)
      return {
        session: ended.id,
        chosen,
        url: page.url(),
        shown: (
          await page
            .locator('main')
            .first()
            .innerText()
            .catch(() => '')
        ).slice(0, 600),
        screenshot: await shot(page, 'web-ended-session'),
      }
    })
    await attempt('web: a running session opens', async () => {
      const running = manifest.sessions[0]
      const chosen = await openFromPalette(page, running.title)
      const terminal = await page
        .locator('.xterm')
        .first()
        .isVisible()
        .catch(() => false)
      if (!terminal) {
        await shot(page, 'web-running-session-no-terminal')
        throw new Error(`no terminal shown for ${running.title} (${chosen})`)
      }
      return { chosen, url: page.url(), screenshot: await shot(page, 'web-running-session') }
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
} else if (step === 'members') {
  const invites: Record<string, string> = JSON.parse(need('RIG_INVITES'))
  const password = need('RIG_MEMBER_PASSWORD')
  for (const member of manifest.members) {
    const link = invites[member.email]
    const { context, close } = await browserContext()
    try {
      const page = await context.newPage()
      await attempt(`${member.name} accepts the invitation`, async () => {
        if (!link) throw new Error(`no invitation mail for ${member.email}`)
        await page.goto(link)
        await page.waitForTimeout(2000)
        await shot(page, `${member.email}-invitation`)
        // A new person makes their account from the invitation, then accepts it.
        const create = page.getByRole('link', { name: /create|sign up/i }).first()
        if (await create.isVisible().catch(() => false)) await create.click()
        const name = page.locator('input[name="name"]')
        if (await name.isVisible().catch(() => false)) await name.fill(member.name)
        await page
          .locator('input[name="email"]')
          .fill(member.email)
          .catch(() => {})
        await page.locator('input[name="password"]').fill(password)
        await page.getByRole('button', { name: /create account|sign in/i }).click()
        await page.waitForTimeout(4000)
        await shot(page, `${member.email}-after-account`)
        const accept = page.getByRole('button', { name: /accept|join/i }).first()
        if (
          await accept.waitFor({ timeout: 15_000 }).then(
            () => true,
            () => false,
          )
        )
          await accept.click()
        await page.waitForTimeout(4000)
        return { url: page.url(), screenshot: await shot(page, `${member.email}-accepted`) }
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
      await page.goto(`${APP}/w/${SLUG}/workspace?pane=${encodeURIComponent(session.id)}`)
      await page.waitForTimeout(6000)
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
} else {
  console.error('usage: check.ts owner|keys|members')
  process.exit(2)
}
writeFileSync(join(OUT, `${step}.json`), JSON.stringify(results, null, 2))
if (results.some((r) => !r.pass)) process.exitCode = 1
