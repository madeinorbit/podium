/** Run against vite.cloud-harness.config.ts. No backend or account needed. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { chromiumLibraryEnv } from '../../../scripts/chromium-library-env'

const out = process.argv[2]
if (!out) throw new Error('Pass the screenshot output directory')
await mkdir(out, { recursive: true })
const browser = await chromium.launch({
  args: ['--no-sandbox'],
  env: chromiumLibraryEnv(),
})
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 768 },
    deviceScaleFactor: 2,
  })
  const errors: Error[] = []
  page.on('pageerror', (error) => {
    console.error(String(error))
    errors.push(error)
  })
  page.on('response', (response) => {
    if (response.status() >= 400) console.error(response.url(), response.status())
  })
  const show = async (scene: string) => {
    await page.goto(`http://127.0.0.1:9334/cloud-harness.html#${scene}`)
    await page.getByTestId(`cloud-scene-${scene}`).waitFor({ timeout: 45000 })
    await page.evaluate(async () => document.fonts.ready)
  }
  const capture = async (name: string) => {
    await page.screenshot({ path: join(out, `phone-cloud-${name}.png`), animations: 'disabled' })
    console.log('Captured', name)
  }
  const tap = (name: string | RegExp) =>
    page.getByRole('button', { name, exact: typeof name === 'string' }).click({ timeout: 3000 })
  const saved = process.argv.includes('--saved')
  if (saved) {
    await show('deleted')
    await expect(page.getByText('Cloud · Deleted')).toBeVisible()
    await expect(page.getByText('Your work is saved. Writing makes a new sandbox.')).toBeVisible()
    await expect(page.getByRole('button', { name: /Cloud · Deleted/ })).toHaveCount(0)
    await capture('deleted')
    await show('restored')
    await expect(page.getByText('Restored from the save on 2026-12-20 08:30 UTC.')).toBeVisible()
    await capture('restored')
  }
  const deletion = process.argv.includes('--delete')
  if (deletion) {
    for (const scene of ['unreachable', 'save-failed']) {
      await show(scene)
      if (scene === 'save-failed') {
        await page.getByText(/the sandbox was not deleted/).waitFor()
        await capture('save-failed')
      }
      await tap(/^Cloud · Running/)
      await page.getByText(/boat.dev/).waitFor()
      await tap('Delete sandbox')
      if (scene === 'unreachable') {
        await page.getByText(/Podium could not look into/).waitFor()
        await expect(page.getByText('Delete without saving…')).toHaveCount(0)
        await capture('unknown')
        await tap('Cancel')
        continue
      }
      await page.getByText('Save and delete').waitFor()
      await capture('choose')
      await tap('Delete without saving…')
      await page.getByText(/permanently lose/).waitFor()
      await expect(page.locator('html')).not.toHaveAttribute('data-action')
      await capture('discard')
      await tap('Delete without saving')
      await expect(page.locator('html')).toHaveAttribute('data-action', 'deleteWithoutSaving')
    }
  }
  const queue = process.argv.includes('--queue')
  for (const scene of queue || deletion || saved ? [] : ['start', 'helper', 'child']) {
    await show(scene)
    if (scene === 'start') {
      await capture('start')
      await tap(/^Machine,/)
      await capture('machine')
      await tap('Cloud')
      await tap(/^Size,/)
      await capture('size')
    } else {
      await tap(/^Sandbox,/)
      await capture(scene)
      if (scene === 'helper') {
        await tap('Its own')
        await page.getByRole('button', { name: /^Size,/ }).waitFor({ timeout: 3000 })
        await capture('own')
      }
    }
  }
  const steps = [
    'provisioning',
    'connecting',
    'cloning',
    'signing-in',
    'sign-in',
    'agent',
    'running',
    'asleep',
    'waking',
    'failed',
  ]
  for (const scene of deletion || saved ? [] : queue ? ['host-full', 'queued'] : steps) {
    await show(scene)
    if (scene === 'host-full') {
      await page.getByText('No room for another sandbox right now').waitFor()
      await expect(page.getByRole('button', { name: 'Put one to sleep' })).toHaveCount(0)
      for (const name of ['Run on a machine instead', 'Cancel'])
        await expect(page.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
      await capture(scene)
      continue
    }
    if (scene === 'queued') {
      await page.getByText('Waiting for a free sandbox (2 of 2 awake)').waitFor()
      for (const name of ['Put one to sleep', 'Run on a machine instead', 'Cancel'])
        await expect(page.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
      await capture('queued')
      await tap('Put one to sleep')
      await page.getByRole('button', { name: 'PDF layout · Idle' }).waitFor()
      await capture('free-place')
      await tap('Login page · Working')
      await page.getByText(/Sleep pauses/).waitFor()
      continue
    }
    await capture(scene)
    if (['running', 'asleep', 'failed'].includes(scene)) {
      await tap(/^Cloud ·/)
      await capture(`${scene}-actions`)
      if (scene === 'running') {
        await tap('Put to sleep')
        await capture('confirm')
      }
    }
  }
  if (errors.length) throw errors[0]
} finally {
  await browser.close()
}
