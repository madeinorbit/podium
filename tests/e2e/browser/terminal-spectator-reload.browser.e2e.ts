import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Browser, chromium, devices, expect, type Page, test } from '@playwright/test'
import { harnessEnv } from '../harness-env'
import { newSession, openApp, podium, RELAY } from './_harness'
import { terminalState, terminalText } from './_phone-terminal'

/**
 * A PAGE THAT RELOADS SHOWS THE TERMINAL'S SCREEN (POD-9264), although the
 * program prints nothing and nobody types: also after the machine restarted
 * (every update does that) and picked its sessions up before it reached the
 * server. A spectator neither takes control nor resizes the terminal for it.
 *
 * The link from the machine to the server is cut around the restart, so this
 * needs PODIUM_E2E_LINK_B_PROXY=1; on one host the link is otherwise back
 * before the sessions are, which hides the fault.
 *
 * The phone is this project's browser (Chromium or WebKit); the other devices
 * are separate Chromium pages.
 */
test.skip(({ isMobile }) => !isMobile, 'the phone project drives its own other devices')
test.skip(() => process.env.PODIUM_E2E_LINK_B_PROXY !== '1', 'needs PODIUM_E2E_LINK_B_PROXY=1')
test.setTimeout(600_000)

const ORIGIN = RELAY.replace(/^ws/, 'http')
const { stateDir } = harnessEnv(Number(process.env.PORT ?? 8799))

const screen = async (page: Page): Promise<string> => (await terminalText(page)).trim()
const state = async (page: Page): Promise<string> => {
  const now = await terminalState(page)
  return now ? `${now.role} ${now.cols}x${now.rows}` : 'no terminal'
}
const roleIs = (page: Page, role: 'controller' | 'spectator') =>
  expect.poll(async () => (await terminalState(page))?.role, { timeout: 60_000 }).toBe(role)

const device = async (browser: Browser, name: 'Desktop Chrome' | 'Pixel 7'): Promise<Page> =>
  (await browser.newContext({ ...devices[name], baseURL: ORIGIN })).newPage()

/** Signal the test server and wait for its answer in `file`. */
async function signal(name: 'SIGHUP' | 'SIGUSR2', file: string): Promise<void> {
  const path = join(stateDir, file)
  const before = readFileSync(path, 'utf8')
  process.kill(Number(readFileSync(join(stateDir, 'harness.pid'), 'utf8')), name)
  await expect.poll(() => readFileSync(path, 'utf8'), { timeout: 60_000 }).not.toBe(before)
}

test('a reloaded page shows the terminal without anyone typing', async ({ page: phone }) => {
  /** What each reloaded page showed; every case runs, so one run says which are hit. */
  const seen: Record<string, string> = {}
  const shows = async (name: string, page: Page, wanted: string | RegExp): Promise<void> => {
    const match = async () => {
      const text = await screen(page)
      return typeof wanted === 'string' ? text === wanted && text !== '' : wanted.test(text)
    }
    const ok = await expect
      .poll(match, { timeout: 10_000 })
      .toBe(true)
      .then(() => true)
      .catch(() => false)
    seen[name] = ok ? 'shown' : `NOT shown: ${JSON.stringify((await screen(page)).slice(-80))}`
  }
  /** `spectator` reloads while `controller` drives; nobody's role or size moves. */
  const spectatorReloads = async (name: string, spectator: Page, controller: Page) => {
    await roleIs(controller, 'controller')
    await roleIs(spectator, 'spectator')
    const [driving, watching] = [await state(controller), await state(spectator)]
    const wanted = await screen(controller)
    expect(wanted).not.toBe('')
    await spectator.reload()
    await roleIs(spectator, 'spectator')
    await shows(name, spectator, wanted)
    expect(await state(controller)).toBe(driving)
    expect(await state(spectator)).toBe(watching)
  }
  let marks = 0
  /** The controller prints a line of its own; everyone attached gets it live. */
  const print = async (controller: Page, ...others: Page[]): Promise<RegExp> => {
    const n = ++marks
    await podium.send(controller, `echo mark-$((${n}+100))\r`)
    const line = new RegExp(`mark-${n + 100}`)
    for (const page of [controller, ...others])
      await expect.poll(() => screen(page), { timeout: 20_000 }).toMatch(line)
    return line
  }
  const onlyPrompt = async (controller: Page, ...others: Page[]) => {
    await podium.send(controller, 'clear\r')
    for (const page of [controller, ...others])
      await expect.poll(() => screen(page), { timeout: 20_000 }).toMatch(/^[^\n]+$/)
  }

  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  try {
    const desk = await device(browser, 'Desktop Chrome')
    await openApp(desk)
    await newSession(desk, 'Claude')
    await expect.poll(() => screen(desk), { timeout: 30_000 }).toContain('keyecho')
    const agentId = (await terminalState(desk))!.sessionId
    await newSession(desk, 'Shell')
    await expect.poll(() => screen(desk), { timeout: 30_000 }).not.toBe('')
    const shellId = (await terminalState(desk))!.sessionId
    const terminal = (id: string) => `/mobile/session/${id}/terminal?server=${RELAY}&e2e=1`

    await phone.goto(terminal(shellId))
    await roleIs(phone, 'spectator')
    await spectatorReloads('new shell: a phone beside a desk', phone, desk)

    await test.step('the machine restarts and is back before its link is', async () => {
      await signal('SIGHUP', 'link-b')
      await signal('SIGUSR2', 'daemon-restart-serial')
      await signal('SIGHUP', 'link-b')
      await expect(async () => {
        await podium.send(desk, 'echo back-$((40+2))\r')
        await expect.poll(() => screen(desk), { timeout: 3_000 }).toContain('back-42')
      }).toPass({ timeout: 90_000 })
      await desk.waitForTimeout(3_000)
    })

    await onlyPrompt(desk, phone)
    await spectatorReloads('one prompt: a phone beside a desk', phone, desk)
    await print(desk)
    await spectatorReloads('more text: a phone beside a desk', phone, desk)

    await phone.goto('about:blank')
    const alone = await print(desk)
    await desk.reload()
    await roleIs(desk, 'controller')
    await shows('a desk alone', desk, alone)

    await phone.goto(terminal(shellId))
    await roleIs(phone, 'spectator')
    await print(phone, desk)
    await roleIs(phone, 'controller')
    await desk.reload()
    // A desk takes control when it opens, so the terminal gets its size: the shell
    // draws its wrapped prompt again, over the line printed last.
    await roleIs(desk, 'controller')
    await shows('a desk beside a phone that drives', desk, /echo mark-/)
    await shows('the same, as the phone shows it', desk, await screen(phone))

    const second = await device(browser, 'Pixel 7')
    await second.goto(terminal(shellId))
    await roleIs(second, 'spectator')
    await desk.goto('about:blank')
    await print(second, phone)
    await roleIs(second, 'controller')
    await onlyPrompt(second, phone)
    await spectatorReloads('one prompt: a phone beside a phone', phone, second)

    await second.goto('about:blank')
    const single = await print(phone)
    await phone.reload()
    await roleIs(phone, 'controller')
    await shows('a phone alone', phone, single)

    await phone.goto(terminal(agentId))
    await roleIs(phone, 'controller')
    await second.goto(terminal(agentId))
    await roleIs(second, 'spectator')
    await shows('an agent: a second phone opens it', second, /keyecho/)
    await second.reload()
    await roleIs(second, 'spectator')
    await shows('an agent: the second phone reloads', second, /keyecho/)
  } finally {
    await browser.close()
    console.log(`what each page showed:\n${JSON.stringify(seen, null, 2)}`)
  }
  expect(Object.entries(seen).filter(([, result]) => result !== 'shown')).toEqual([])
})
