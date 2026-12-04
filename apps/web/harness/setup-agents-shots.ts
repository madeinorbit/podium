/** Run through the capture wrapper: bun run capture:setup-agents -- <output-directory>. */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/setup-agents-shots'
mkdirSync(out, { recursive: true })
const server = spawn(
  process.execPath,
  ['--bun', 'x', 'vite', '--config', 'vite.setup-agents-harness.config.ts'],
  { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] },
)
let logs = ''
server.stdout.on('data', (data) => {
  logs += data.toString()
})
server.stderr.on('data', (data) => {
  logs += data.toString()
})
const cache = join(process.env.HOME ?? '', '.cache/ms-playwright')
const shell = readdirSync(cache)
  .filter((name) => name.startsWith('chromium_headless_shell-'))
  .sort()
  .at(-1)
const executablePath = shell
  ? join(cache, shell, 'chrome-headless-shell-linux64/chrome-headless-shell')
  : undefined
const origin = 'http://127.0.0.1:55662/harness/setup-agents.html'
try {
  let ready = false
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      if ((await fetch(origin)).ok) {
        ready = true
        break
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (!ready) throw new Error(`Harness did not start: ${logs}`)
  const browserEnv = { ...process.env }
  const userLib = join(
    process.env.HOME ?? '',
    '.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu',
  )
  if (existsSync(userLib)) browserEnv.LD_LIBRARY_PATH = userLib
  else delete browserEnv.LD_LIBRARY_PATH
  const browser = await chromium.launch({
    env: browserEnv,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox'],
  })
  const shots: [state: string, theme: string, width: number][] = process.argv.includes('--login')
    ? [
        ['login-signed-in', 'light', 1280],
        ['login-signed-in', 'dark', 390],
        ['login-checking', 'light', 1280],
        ['login-failed', 'light', 1280],
        ['login-failed', 'dark', 390],
      ]
    : process.argv.includes('--machine-settings')
      ? [
          ['embedded', 'light', 1440],
          ['embedded', 'light', 390],
        ]
      : [
          ['list', 'light', 1100],
          ['list', 'dark', 1100],
          ['list', 'light', 390],
          ['installing', 'light', 1100],
          ['failed', 'light', 1100],
          ['detail', 'light', 1100],
          ['detail', 'dark', 390],
          ['signin', 'light', 1100],
          ['signin', 'dark', 390],
          ['signin-select', 'light', 1100],
          ['signin-select', 'light', 390],
          ['embedded', 'light', 1280],
          ['embedded', 'dark', 390],
        ]
  try {
    for (const [state, theme, width] of shots) {
      const page = await browser.newPage({ viewport: { width, height: 900 } })
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      const selecting = state === 'signin-select'
      await page.goto(
        `${origin}?state=${selecting ? 'signin' : state}&theme=${theme}${selecting ? '&handBack=select' : ''}`,
      )
      try {
        await page.locator('[data-setup-agents]').waitFor()
        if (state.startsWith('signin')) await page.getByText('How should Codex sign in?').waitFor()
        if (state.startsWith('login-'))
          await page.locator(`[data-login-ending="${state.slice('login-'.length)}"]`).waitFor()
        if (selecting) {
          await page.getByRole('radio', { name: /Later/ }).click()
          await page.getByRole('button', { name: 'Use Codex' }).waitFor()
        }
      } catch (error) {
        throw new Error(`${state}: ${String(error)}\n${errors.join('\n')}\n${logs}`)
      }
      await page.evaluate(() => document.fonts.ready)
      await page.waitForTimeout(150)
      if (state === 'embedded') {
        const firstGap = await page
          .getByRole('heading', { name: 'Machine', exact: true })
          .evaluate((heading) => {
            const section = heading.closest('section')
            const previous = section?.previousElementSibling
            if (!section || !previous) throw new Error('Missing first Machine section')
            return section.getBoundingClientRect().top - previous.getBoundingClientRect().bottom
          })
        console.log(`Machine settings at ${width}px: first-section gap ${firstGap}px`)
        if (process.argv.includes('--expect-gap') && firstGap < 30)
          throw new Error(`Machine subtitle lost its section gap: ${firstGap}px`)
        const gap = await page
          .getByRole('heading', { name: 'Who else can run agents here' })
          .evaluate((heading) => {
            const section = heading.closest('section')
            const previous = section?.previousElementSibling
            if (!section || !previous) throw new Error('Missing Machine settings sections')
            return section.getBoundingClientRect().top - previous.getBoundingClientRect().bottom
          })
        console.log(`Machine settings at ${width}px: section gap ${gap}px`)
        if (process.argv.includes('--expect-gap') && gap < 30)
          throw new Error(`Machine settings lost its section gap: ${gap}px`)
        if (process.argv.includes('--expect-gap')) {
          await page
            .getByRole('heading', { name: 'Who else can run agents here' })
            .evaluate((heading) => {
              const section = heading.closest('section')
              const previous = section?.previousElementSibling
              if (!section || !previous) throw new Error('Missing Machine settings sections')
              previous.classList.remove('settings-section')
              section.classList.remove('settings-section')
              const rawGap =
                section.getBoundingClientRect().top - previous.getBoundingClientRect().bottom
              previous.classList.add('settings-section')
              section.classList.add('settings-section')
              if (rawGap < 30) throw new Error(`Raw settings sections lost their gap: ${rawGap}px`)
            })
        }
      }
      await page.screenshot({
        path: join(out, `${state}-${theme}-${width}.png`),
        fullPage: true,
        animations: 'disabled',
      })
      if (selecting) {
        await page.getByRole('button', { name: /All agents/ }).click()
        await page.getByText('Sign in later', { exact: true }).waitFor()
        await page.getByRole('button', { name: 'Use Codex' }).waitFor()
        await page.screenshot({
          path: join(out, `list-select-${theme}-${width}.png`),
          fullPage: true,
          animations: 'disabled',
        })
      }
      if (errors.length) throw new Error(errors.join('\n'))
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      )
      if (overflow) throw new Error(`${state} at ${width}px scrolls sideways`)
      await page.close()
    }
  } finally {
    await browser.close()
  }
  console.log(`Captured Set up agents states in ${out}`)
} finally {
  server.kill('SIGTERM')
}
