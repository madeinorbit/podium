// A running agent's state reaching the screens (POD-9450): the sidebar and a task's flight deck
// on one page, and the phone's Work list, each following what the activity feed sends while the
// session records stay as they were. The runtimes, pools and components are the shipping ones;
// this driver writes the frames a server would send into the page's LiveStore.
//
// From apps/web:    bunx vite --config vite.sidebar.config.ts --port 55601
// From apps/mobile: bunx vite --config vite.inbox.config.ts --port 55602
// bun apps/web/harness/agent-state-recording.ts <outDir>
//   (SIDEBAR_URL, default http://localhost:55601; PHONE_URL, default http://localhost:55602)
import { mkdir } from 'node:fs/promises'
import { chromium, type Page } from '@playwright/test'
import { feedAgent } from '@podium/client-core/demo'
import type { AgentState } from '@podium/model'

const out = process.argv[2] ?? '/tmp/agent-state-recording'
const sidebar = process.env.SIDEBAR_URL ?? 'http://localhost:55601'
const phone = process.env.PHONE_URL ?? 'http://localhost:55602'
await mkdir(out, { recursive: true })

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const idle: AgentState = { state: 'idle', since: ago(60), outcome: 'done' }
const working: AgentState = { state: 'working', since: ago(3), turnStartedAt: ago(3) }
const asking: AgentState = { state: 'blocked', since: ago(0), need: { kind: 'permission' } }
const waiting: AgentState = {
  state: 'idle',
  since: ago(0),
  outcome: 'done',
  waitingOn: { agents: 0, commands: 1, timers: 0 },
}
const failed: AgentState = {
  state: 'error',
  since: ago(0),
  error: { class: 'rate_limit', retryable: true },
}

type Frame = { kind: 'snapshot' | 'update'; agents: Record<string, AgentState>; live?: boolean }

async function record(
  name: string,
  size: { width: number; height: number },
  open: (page: Page) => Promise<void>,
  machine: string,
  steps: readonly (readonly [caption: string, frame: Frame, shows: string])[],
) {
  const context = await browser.newContext({ viewport: size, recordVideo: { dir: out, size } })
  const page = await context.newPage()
  page.on('pageerror', (error) => console.error(`${name}: ${error.stack ?? error.message}`))
  await open(page).catch(async (error) => {
    await page.screenshot({ path: `${out}/${name}-not-opened.png` })
    throw error
  })
  for (const [index, [caption, { kind, agents, live = true }, shows]] of steps.entries()) {
    const entries = Object.entries(agents).map(([id, agent]) => ({
      id,
      activityAt: ago(live ? 0 : 12),
      busy: false,
      live,
      agent: feedAgent(agent),
    }))
    await page.evaluate(
      ({ kind, entries, live, machine, caption }) => {
        type Live = {
          applyTopic(kind: string, id: string, reading: unknown): void
          applyActivityFeed(frames: unknown[]): void
        }
        const page = window as unknown as { __live?: Live; __inbox?: { live(): Live } }
        const store = page.__live ?? page.__inbox?.live()
        if (!store) throw new Error('the page has no LiveStore')
        store.applyTopic('machine.condition', machine, {
          known: true,
          value: { online: live, since: null },
          at: Date.now(),
        })
        store.applyActivityFeed([
          kind === 'snapshot' ? { kind, entries } : { kind, changed: entries, removed: [] },
        ])
        const label =
          document.getElementById('recording-step') ??
          document.body.appendChild(
            Object.assign(document.createElement('div'), { id: 'recording-step' }),
          )
        label.textContent = caption
        label.setAttribute(
          'style',
          'position:fixed;left:12px;bottom:12px;z-index:9999;padding:6px 10px;border-radius:6px;background:#111;color:#fff;font:13px sans-serif',
        )
      },
      { kind, entries, live, machine, caption },
    )
    // Not the caption, which may name the same word.
    await page.locator('#root').getByText(shows).first().waitFor({ timeout: 10_000 })
    await page.waitForTimeout(1_600)
    await page.screenshot({ path: `${out}/${name}-${index + 1}.png` })
    console.log(`${name} ${index + 1}: "${caption}" shows "${shows}"`)
  }
  const video = page.video()
  await context.close()
  await video?.saveAs(`${out}/${name}.webm`)
  await video?.delete()
}

const browser = await chromium.launch()
/** `others`: agents without a task in the same checkout, which every task there also shows. */
const story = (a: string, b: string, others: readonly string[] = []) =>
  [
    [
      'Both agents are idle',
      {
        kind: 'snapshot',
        agents: Object.fromEntries([a, b, ...others].map((id) => [id, idle])),
      },
      'Idle',
    ],
    ['The first starts a turn', { kind: 'update', agents: { [a]: working } }, 'Working'],
    ['It asks for permission', { kind: 'update', agents: { [a]: asking } }, 'Needs you'],
    [
      'Its turn is over, a command runs on',
      { kind: 'update', agents: { [a]: waiting } },
      'Waiting',
    ],
    ['The second hits a limit', { kind: 'update', agents: { [b]: failed } }, 'Error'],
    ['The first works again', { kind: 'update', agents: { [a]: working, [b]: idle } }, 'Working'],
    [
      'Its machine goes offline',
      { kind: 'update', agents: { [a]: working, [b]: idle }, live: false },
      'was working',
    ],
  ] as const satisfies Parameters<typeof record>[4]

if (!process.env.PHONE_ONLY)
  await record(
    'sidebar-and-deck',
    { width: 1000, height: 760 },
    async (page) => {
      await page.goto(`${sidebar}/sidebar-harness.html?rows=6&agents=1`, { timeout: 90_000 })
      await page.locator('[data-issue-row="synthetic-1"]').first().click({ timeout: 90_000 })
      await page.waitForSelector('[data-flight-session]', { timeout: 30_000 })
    },
    'machine',
    story('synthetic-session-3', 'synthetic-session-4'),
  )
if (!process.env.SIDEBAR_ONLY)
  await record(
    'phone-work',
    { width: 430, height: 860 },
    async (page) => {
      await page.goto(`${phone}/test/inbox.browser.html?workOnly=1`, { timeout: 90_000 })
      await page.waitForFunction(
        () => (window as unknown as { __inbox?: { ready(): boolean } }).__inbox?.ready(),
        undefined,
        { timeout: 40_000 },
      )
    },
    'host-3',
    story('synthetic-session-8', 'synthetic-session-11', [
      'synthetic-guest-0',
      'synthetic-guest-1',
    ]),
  )
await browser.close()
