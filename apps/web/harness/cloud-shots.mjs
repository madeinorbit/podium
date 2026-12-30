/** Run on an agent VM with the focused validation wrapper. */
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import { build } from 'vite'

const providers = process.argv.includes('--providers')
const workspace = process.argv.includes('--workspace')
const output = resolve(process.argv[2] ?? '.artifacts/cloud')
mkdirSync(output, { recursive: true })
const web = fileURLToPath(new URL('..', import.meta.url))
const env = { ...process.env }
const deps = resolve(homedir(), '.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu')
if (existsSync(deps)) env.LD_LIBRARY_PATH = [deps, env.LD_LIBRARY_PATH].filter(Boolean).join(':')
// Bundle just this fixture. A development server can reload the workspace
// route that the real sidebar writes into history during a dependency scan.
const entry = workspace ? 'harness/cloud-workspace.html' : 'harness/cloud.html'
const bundle = await build({
  configFile: resolve(web, 'vite.harness.config.ts'),
  logLevel: 'warn',
  build: {
    write: false,
    sourcemap: false,
    minify: false,
    rollupOptions: { input: resolve(web, entry) },
  },
})
const files = [bundle].flat().flatMap((part) => part.output)
const assets = new Map(files.map((file) => ['/' + file.fileName, file]))
const browser = await chromium.launch({ env, args: ['--disable-dev-shm-usage', '--no-sandbox'] })
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const file = assets.get(new URL(request.url).pathname)
    if (new URL(request.url).pathname === '/favicon.ico') return new Response(null, { status: 204 })
    if (!file) return new Response(null, { status: 404 })
    return new Response(file.type === 'chunk' ? file.code : file.source, {
      headers: { 'Content-Type': Bun.file(file.fileName).type },
    })
  },
})
try {
  const url = new URL(entry, server.url).href
  if (workspace) {
    await workspaceShots(url)
  } else
    for (const width of [1024, 390])
      for (const theme of providers ? ['light'] : ['light', 'dark']) {
        const page = await browser.newPage({
          viewport: { width, height: 844 },
          serviceWorkers: 'block',
          reducedMotion: 'reduce',
        })
        page.setDefaultNavigationTimeout(60000)
        page.setDefaultTimeout(7500)
        page.on('pageerror', (error) => console.error(error.message))
        page.on('console', (message) => {
          if (message.type() === 'error') console.error(message.text().slice(0, 350))
        })
        const shot = async (name) => {
          await page.waitForTimeout(200)
          await page.screenshot({
            path: resolve(output, [width, theme, name].join('-') + '.png'),
            fullPage: true,
            animations: 'disabled',
          })
        }
        const button = (name) => page.getByRole('button', { name, exact: true })
        const item = (name) => page.getByRole('menuitem', { name })
        const dismissOverlay = async () => {
          for (
            let depth = 0;
            depth < 3 &&
            (await page.locator('[role="menu"]:visible,[role="dialog"]:visible').count());
            depth++
          ) {
            await page.keyboard.press('Escape')
            await page.waitForTimeout(220)
          }
        }
        await page.goto(url + '?theme=' + theme)
        await page.getByText('Starting Codex').waitFor({ timeout: 60000 })
        await page.evaluate(() => document.fonts.ready)
        await expect(page.getByText('Shared by 2', { exact: false })).toBeVisible()
        await expect(page.getByText('Signing in')).toBeVisible()
        if (providers) {
          await button('New task').click()
          await item(/^Provider, Automatic/).focus()
          await page.keyboard.press('ArrowRight')
          await expect(item(/^boat.dev.*wait/)).toBeEnabled()
          await expect(item(/^Example provider/)).toBeDisabled()
          await shot('provider')
          await item(/^boat.dev.*wait/).click()
          await expect(item(/^Provider, boat.dev/)).toBeVisible()
          await page.close()
          continue
        }
        await shot('steps')
        for (const [name, option, file] of [
          ['New task', /Size, Medium/, 'size'],
          ['Add agent', /Sandbox, This task/, 'add-agent'],
          ['Sub-task', /Sandbox, Its own/, 'subtask'],
          ['Plan', null, 'disabled'],
        ]) {
          await button(name).focus()
          await page.keyboard.press('Enter')
          await item(/^Cloud/).waitFor()
          if (file === 'size') await expect(item(/^Sandbox,/)).toHaveCount(0)
          if (option) {
            await item(option).focus()
            await page.keyboard.press('ArrowRight')
            await expect(page.getByRole('menu')).toHaveCount(2)
          }
          if (file === 'add-agent' || file === 'subtask') {
            await expect(page.getByText('Another sandbox')).toBeVisible()
            await expect(item(/Join Invoices.*Running/)).toBeVisible()
          }
          await shot(file)
          await dismissOverlay()
        }
        await button('Sub-tasks run in').click()
        await item('Their own sandboxes').waitFor()
        await shot('subtask-setting')
        await dismissOverlay()
        const menu = async (row) =>
          page
            .locator('[data-state="' + row + '"]')
            .getByRole('button')
            .first()
            .click()
        await menu('Sleeping')
        await item('Wake').waitFor()
        await shot('wake')
        await dismissOverlay()
        for (const [label, file] of [
          ['Put to sleep', 'sleep'],
          ['Move to a machine', 'move'],
          ['Delete sandbox', 'delete'],
        ]) {
          await menu('Shared sandbox')
          await item(label).waitFor()
          if (file === 'sleep') {
            await expect(page.getByText('2 tasks · 2 agents')).toBeVisible()
            await shot('shared-menu')
          }
          await item(label).click()
          await page.getByRole('dialog').waitFor()
          if (file === 'sleep') {
            await expect(page.getByText('Working · Add the export action')).toBeVisible()
            await expect(page.getByText('Working · Check page breaks')).toHaveCount(0)
          }
          if (file === 'delete') {
            await expect(button('Delete sandbox')).toBeEnabled()
            await expect(page.getByText('Podium has saved this work.')).toBeVisible()
          }
          if (file === 'move') await expect(button('Laptop')).toBeEnabled()
          await shot(file)
          await dismissOverlay()
        }
        await page.goto(url + '?theme=' + theme + '&preview=missing')
        const confirm = button('Delete sandbox')
        const root = page.locator('html')
        for (const cancel of [true, false]) {
          await menu('Shared sandbox')
          await item('Delete sandbox').click()
          await expect(confirm).toHaveAccessibleDescription(
            /Podium could not look into this sandbox.*10 minutes/,
          )
          await expect(confirm).toBeEnabled()
          await expect(page.getByRole('dialog').getByRole('listitem')).toHaveText([
            'Task · Export invoices',
            'Task · Test the PDF layout',
            'Agent · Add the export action',
            'Agent · Check page breaks',
          ])
          await expect(root).not.toHaveAttribute('data-deletes')
          if (cancel) {
            await shot('delete-warning')
            await button('Cancel').click()
          } else {
            await confirm.focus()
            await page.keyboard.press('Enter')
            await expect(root).toHaveAttribute('data-deletes', '1')
          }
          await expect(page.getByRole('dialog')).toHaveCount(0)
        }
        await page.close()
        console.log('Captured', width, theme)
      }
} finally {
  await browser.close()
  await server.stop(true)
}

async function workspaceShots(url) {
  const failed = []
  const saved = process.argv.includes('--saved')
  for (const width of saved ? [1366] : [1366, 390])
    for (const theme of saved ? ['light'] : ['light', 'dark']) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 864 },
        serviceWorkers: 'block',
        reducedMotion: 'reduce',
      })
      page.on('pageerror', (error) =>
        console.error('workspace error', error.message.slice(0, 320), error.stack?.slice(0, 280)),
      )
      page.on('console', (message) => {
        if (message.type() === 'error') console.error(message.text().slice(0, 210))
      })
      page.setDefaultNavigationTimeout(60000)
      page.setDefaultTimeout(7500)
      const capture = async (file) => {
        await page.evaluate(() => document.fonts.ready)
        await page.waitForTimeout(300)
        await page.screenshot({
          path: resolve(output, [width, theme, file].join('-') + '.png'),
          animations: 'disabled',
        })
        console.log('Captured', width, theme, file)
      }
      const scenes = saved
        ? ['deleted', 'restored']
        : process.argv.includes('--queue')
          ? ['queued']
          : ['starting', 'failed', 'sleeping', 'composer', 'list', 'dialog', 'sign-in']
      for (const scene of scenes) {
        try {
          await page.goto(url + '?demo=1&scene=' + scene + '&theme=' + theme)
          await page
            .locator('[data-scene]')
            .first()
            .waitFor({ timeout: scene === 'starting' ? 45000 : 10000 })
          if (saved) {
            const task = page.getByTestId('issue-page')
            const text =
              scene === 'deleted'
                ? 'Your work is saved. Writing makes a new sandbox.'
                : 'Restored from the save on 2026-12-20 08:30 UTC.'
            await expect(task.getByText(text).first()).toBeVisible()
            await capture(scene)
          } else if (scene === 'queued') {
            const task = page.getByTestId('issue-page')
            await expect(
              task.getByText('Waiting for a free sandbox (2 of 2 awake)').first(),
            ).toBeVisible()
            await expect(
              task.getByRole('button', { name: 'Run on a machine instead' }).first(),
            ).toBeVisible()
            await expect(
              task.getByRole('button', { name: 'Cancel', exact: true }).first(),
            ).toBeVisible()
            await capture(scene)
            await task.getByRole('button', { name: 'Put one to sleep' }).first().click()
            const choices = page.getByRole('dialog').getByRole('button', { name: /Idle|Working/ })
            await expect(choices.nth(0)).toHaveText(/Idle/)
            await expect(choices.nth(1)).toHaveText(/Working/)
            await capture('free-place')
            await choices.nth(1).click()
            await expect(page.getByRole('dialog').getByText(/Sleep pauses/)).toBeVisible()
          } else if (scene === 'dialog') {
            const dialog = page.getByRole('dialog')
            await dialog.getByLabel('Title', { exact: true }).fill('Check the PDF layout')
            await dialog
              .getByLabel('Description', { exact: true })
              .fill('Test page breaks on invoices with 50 or more line items.')
            const machine = dialog.getByRole('button', { name: 'Machine', exact: true })
            await machine.click()
            await page.getByRole('menuitem', { name: /^Cloud/ }).click()
            await expect(machine).toHaveText('Cloud')
            await expect(
              dialog.getByRole('button', { name: 'Create', exact: true }),
            ).toBeInViewport({ ratio: 1 })
            await capture('new-task')
            await dialog.getByRole('button', { name: 'Agent', exact: true }).click()
            const codex = page.getByRole('menuitem', { name: 'Codex', exact: true })
            await expect(codex).toHaveAccessibleDescription(/Uses your Codex login/)
            await capture('agent-login')
            await codex.click()
            await machine.click()
            await expect(page.getByRole('menuitem', { name: /Sandbox,/ })).toHaveCount(0)
            await page.getByRole('menuitem', { name: /Size, Medium/ }).click()
            await page.getByRole('menuitem', { name: /Large.*8 vCPU/ }).click()
            await expect(machine).toHaveText('Cloud · Large')
            await capture('choose-size')
            await page.keyboard.press('Escape')
            await page.waitForTimeout(180)
            if (await page.getByRole('menu').count()) await page.keyboard.press('Escape')
            await capture('new-task-large')
          } else if (scene === 'sign-in') {
            const signIn = page.getByRole('button', { name: 'Sign in to Codex' })
            await expect(signIn).toBeVisible()
            await capture(scene)
            await signIn.focus()
            await page.keyboard.press('Enter')
            await expect(page.locator('html')).toHaveAttribute('data-login', 'codex/cloud-invoices')
          } else if (scene === 'composer') {
            await page.getByText('Asleep · wakes when you write').first().waitFor()
            const composer = page.locator('textarea:visible').last()
            await expect(composer).toBeEnabled()
            await composer.fill('Can you check the mobile layout too?')
            await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
            await expect(
              page.getByRole('button', { name: /Cloud · Asleep/ }).first(),
            ).toBeInViewport({ ratio: 1 })
            await capture('sleeping-composer')
          } else if (scene === 'list') {
            const list = page.getByTestId('work-scroll')
            await list.getByText('Export invoices', { exact: true }).first().waitFor()
            await list
              .getByText(/OAuth refresh loop/)
              .first()
              .waitFor()
            await expect(list.getByText(/Cloud · Starting/).first()).toBeInViewport({ ratio: 1 })
            await capture('mixed-tasks')
          } else {
            const task = page.getByTestId('issue-page')
            await task
              .getByText(
                scene === 'starting'
                  ? 'Starting sandbox'
                  : scene === 'failed'
                    ? /No sandbox is free right now/
                    : /Asleep · wakes/,
              )
              .first()
              .waitFor()
            await expect(task.getByText(/Could not load earlier activity/)).toHaveCount(0)
            await capture(scene)
          }
        } catch (error) {
          console.error('Scene failed', width, theme, scene, error.message.slice(0, 420))
          await capture(scene + '-error')
          failed.push(scene)
          if (failed.length === 1 && !(await page.locator('[data-scene]').count())) throw error
        }
      }
      await page.close()
      if (failed.length) throw new Error('Review failed scenes ' + failed.join(', '))
    }
}
