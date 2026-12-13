/** Run against vite.settings-frame-harness.config.ts; fixtures make no live requests. */
import { mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const out = process.argv[2] ?? '/tmp/plan-limit-shots'
const base =
  process.env.PLAN_LIMIT_HARNESS_URL ?? 'http://localhost:55652/harness/settings-frame.html'
mkdirSync(out, { recursive: true })
const cache = join(homedir(), '.cache/ms-playwright')
const shell = readdirSync(cache).findLast((dir) => dir.startsWith('chromium_headless_shell'))
if (!shell) throw new Error('Install Playwright Chromium headless shell first.')
const browser = await chromium.launch({
  // The Bun toolchain's shared libraries must not override Chromium's system libraries.
  env: { ...process.env, LD_LIBRARY_PATH: '' },
  executablePath: join(cache, shell, 'chrome-headless-shell-linux64/chrome-headless-shell'),
  args: ['--no-sandbox'],
})
const page = await browser.newPage({
  viewport: { width: 1180, height: 820 },
  deviceScaleFactor: 1.5,
})
const errors: string[] = []
page.on('pageerror', (error) => errors.push(error.message))
try {
  await page.goto(`${base}?page=members&populated&limits&limit-refusal&hosted&nopassword`)
  await page.getByTestId('plan-and-limits').waitFor()
  await page.evaluate(() => document.fonts.ready)
  await page.getByRole('link', { name: 'Upgrade' }).waitFor()
  await page.screenshot({ path: join(out, 'plan-and-limits-admin.png') })
  await page.getByRole('button', { name: 'Invite', exact: true }).click()
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill('person@example.com')
  await page.getByRole('button', { name: /Create invite link|Send invitation/ }).click()
  await page
    .getByRole('alert')
    .filter({ hasText: "This workspace's plan allows 3 members. It has 3." })
    .waitFor()
  await page.screenshot({ path: join(out, 'invite-plan-limit.png') })
  await page.goto(`${base}?page=members&populated&limits&hosted&as=member`)
  await page.getByTestId('plan-and-limits').waitFor()
  await page.evaluate(() => document.fonts.ready)
  if (await page.getByRole('link', { name: 'Upgrade' }).count())
    throw new Error('A member was offered an admin upgrade action.')
  await page.screenshot({ path: join(out, 'plan-and-limits-member.png') })
  if (errors.length) throw new Error(errors.join('\n'))
} finally {
  await browser.close()
}
