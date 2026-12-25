import { expect, type Locator, type Page } from '@playwright/test'
import { RELAY } from './_harness'

/** The phone web's New Task screen: one way in for every suite that starts there. */

export const newTaskPrompt = (page: Page): Locator =>
  page.getByRole('textbox', { name: 'Task prompt', exact: true })

export const newTaskStart = (page: Page): Locator =>
  page.getByRole('button', { name: 'Start', exact: true })

/** Opens New Task by its address and waits until a task can start. */
export async function openNewTask(page: Page): Promise<void> {
  await page.goto(`/mobile/new-issue?server=${RELAY}&e2e=1`, { waitUntil: 'domcontentloaded' })
  await newTaskReady(page)
}

/** Start is enabled once the project, the machine and a ready agent have all arrived. */
export async function newTaskReady(page: Page): Promise<void> {
  await expect(newTaskPrompt(page)).toBeVisible({ timeout: 60_000 })
  await expect(newTaskStart(page)).toBeEnabled({ timeout: 60_000 })
}

/** Starts an agent on `text` and waits for its chat; answers the session's id. */
export async function startNewTask(page: Page, text: string): Promise<string> {
  await openNewTask(page)
  await newTaskPrompt(page).fill(text)
  await newTaskStart(page).click()
  await expect(page).toHaveURL(/\/mobile\/session\//, { timeout: 30_000 })
  const id = new URL(page.url()).pathname.split('/session/')[1]?.split('/')[0]
  if (!id) throw new Error(`No session in ${page.url()}`)
  return decodeURIComponent(id)
}
