/** Run on an agent VM with the settings harness. Only the fixture above supplies data. */
import { mkdirSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from '@playwright/test'

const output = resolve(process.argv[2] ?? '/tmp/cloud-settings-shots')
mkdirSync(output, { recursive: true })
const cache = `${process.env.HOME}/.cache/ms-playwright`
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
const server = Bun.spawn(
  [
    'bun',
    'x',
    '--bun',
    'vite',
    '--config',
    'vite.settings-frame-harness.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    '55769',
  ],
  {
    cwd: resolve(import.meta.dir, '..'),
    stdout: 'ignore',
    stderr: 'inherit',
  },
)
const url = 'http://127.0.0.1:55769/harness/settings-frame.html?page=cloud'
try {
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error('Settings harness did not start')
    if (
      await fetch(url)
        .then((response) => response.ok)
        .catch(() => false)
    )
      break
    await Bun.sleep(200)
  }
  const browser = await chromium.launch({
    env: { ...process.env, LD_LIBRARY_PATH: process.env.CHROMIUM_LIBS ?? '' },
    executablePath: shell
      ? `${cache}/${shell}/chrome-headless-shell-linux64/chrome-headless-shell`
      : undefined,
  })
  try {
    const providers = process.argv.includes('--providers')
    const deletion = process.argv.includes('--delete')
    for (const width of deletion ? [1366] : [1280, 390])
      for (const theme of deletion || providers ? ['light'] : ['light', 'dark']) {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          deviceScaleFactor: 1,
        })
        const errors: string[] = []
        page.on('pageerror', (error) => {
          errors.push(error.message)
          console.error(error.message.slice(0, 250))
        })
        page.setDefaultTimeout(30_000)
        const shot = async (state: string, expand = false) => {
          await page.evaluate(() => document.fonts.ready)
          const pane = page.locator('.settings-pane-scroll')
          if (expand) {
            const content = await pane.evaluate((element) => element.scrollHeight)
            await page.setViewportSize({ width, height: Math.max(900, content + 190) })
          }
          const overflow = await pane.evaluate(
            (element) => element.scrollWidth - element.clientWidth,
          )
          if (
            expand &&
            (await pane.evaluate((element) => element.scrollHeight - element.clientHeight > 1))
          ) {
            throw new Error(`${state} did not fit vertically`)
          }
          if (overflow > 1) throw new Error(`${state} overflows horizontally by ${overflow}px`)
          if (errors.length) throw new Error(errors.join('\n'))
          await page.screenshot({
            path: `${output}/${state}-${theme}-${width}.png`,
            animations: 'disabled',
          })
          if (expand) await page.setViewportSize({ width, height: 900 })
          console.log('Captured', state, theme, width)
        }
        if (providers) {
          await page.goto(`${url}&theme=light&populated`)
          const handle = (name: string) => page.getByRole('button', { name: 'Reorder ' + name })
          await handle('boat.dev').scrollIntoViewIfNeeded()
          await handle('boat.dev').press('ArrowUp')
          await page.getByText('1. boat.dev', { exact: true }).waitFor()
          await handle('Cloudkin').dragTo(handle('boat.dev'))
          await page.getByText('1. Cloudkin', { exact: true }).waitFor()
          await page.locator('.settings-pane-scroll').evaluate((element) => {
            element.scrollTop = element.scrollHeight
          })
          await page.mouse.move(0, 0)
          await shot('order')
          await page.close()
          continue
        }
        if (deletion) {
          for (const scene of ['unreachable', 'save-failed']) {
            await page.goto(`${url}&theme=${theme}&populated&as=member&${scene}`)
            const running = page.getByRole('button', { name: /Cloud · Running/ })
            await running.waitFor()
            if (scene === 'save-failed') {
              await page.getByText(/the sandbox was not deleted/).waitFor()
              await running.locator('xpath=ancestor::tr').getByText('boat.dev').waitFor()
              await shot('save-failed')
            }
            await running.click()
            await page.getByRole('menuitem', { name: 'Delete sandbox' }).click()
            if (scene === 'unreachable') {
              await page.getByText(/Podium could not look into/).waitFor()
              await shot('unknown')
              continue
            }
            const review = page.getByRole('button', { name: 'Delete without saving…', exact: true })
            await review.waitFor()
            await shot('choose')
            await review.click()
            await page.getByText(/permanently lose/).waitFor()
            await shot('discard')
          }
          await page.close()
          continue
        }
        for (const [state, query] of [
          ['admin', 'populated'],
          ['member', 'populated&as=member'],
          ['setup', 'populated&as=member&sandbox'],
          ['empty', 'as=member'],
          ['unavailable', 'unavailable'],
          ['retry', 'populated&capacity-error'],
        ] as const) {
          await page.goto(`${url}&theme=${theme}&${query}`)
          await page.getByRole('heading', { name: 'Your sandboxes' }).waitFor()
          await page.getByText('Git tokens', { exact: true }).waitFor()
          if (state === 'admin' || state === 'member' || state === 'retry') {
            await page.getByText('Team projects', { exact: false }).first().waitFor()
            await page.getByText('Export invoices', { exact: true }).waitFor()
            if (state === 'admin') await page.getByText('At capacity', { exact: true }).waitFor()
            if (state === 'retry') await page.getByText('Provider status is unavailable.').waitFor()
          }
          if (state === 'setup') {
            await page.getByText('What goes to a sandbox').click()
            await page.getByText('Saved files and MCP servers').click()
            await page.locator('.settings-pane-scroll').evaluate((element) => {
              element.scrollTop = 0
            })
          }
          if (state === 'empty')
            await page.getByRole('button', { name: 'New task in the cloud' }).waitFor()
          if (state === 'unavailable') await page.getByText('No providers configured.').waitFor()
          if (
            (state === 'member' || state === 'empty') &&
            (await page.getByText('Provider order and limits').count())
          )
            throw new Error('Provider details visible to member')
          await shot(state, true)
          if (state !== 'admin') continue
          for (const [label, action, shotName] of [
            [/Cloud · Asleep/, 'Wake', 'wake'],
            [/Cloud · Starting/, 'Put to sleep', 'starting'],
            [/Cloud · Failed/, 'Retry', 'failed'],
          ] as const) {
            await page.getByRole('button', { name: label }).click()
            await page.getByRole('menuitem', { name: action }).waitFor()
            await shot(shotName)
            await page.keyboard.press('Escape')
          }
          await page.getByRole('button', { name: /Cloud · Running/ }).click()
          await page.getByRole('menuitem', { name: 'Put to sleep' }).waitFor()
          await shot('menu')
          await page.getByRole('menuitem', { name: 'Delete sandbox' }).click()
          await page.getByText('Podium has saved this work.').waitFor()
          await shot('delete')
          await page.getByRole('button', { name: 'Cancel', exact: true }).click()
          await page.getByRole('button', { name: /Sleep time for Rebuild/ }).click()
          await page.getByRole('switch', { name: /Stay awake/ }).waitFor()
          await shot('stay-awake')
          await page.locator('.settings-flow-back').click()
          await page.getByRole('button', { name: /Sleep time for Export/ }).click()
          await page.getByText('Sleep when idle for', { exact: true }).waitFor()
          await shot('sleep')
          await page.locator('.settings-flow-back').click()
          await page.getByRole('button', { name: 'Add git token' }).click()
          await page.getByLabel('Git host').waitFor()
          await shot('git')
        }
        await page.close()
      }
  } finally {
    await browser.close()
  }
} finally {
  server.kill()
  await server.exited
}
