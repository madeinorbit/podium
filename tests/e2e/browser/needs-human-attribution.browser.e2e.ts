import { expect, test } from '@playwright/test'
import { openHome } from './_harness'

/**
 * A real delegated ask renders its server-stamped actor and distinct human in
 * NeedsHumanBanner (POD-8348). The flat worklist has no session roster.
 * serve-harness creates the bindings and sends issues.setNeedsHuman through
 * agent relay; it never supplies either half of the attribution pair.
 */
test.skip(({ isMobile }) => isMobile, 'desktop issue-detail verification')

test('a delegated human ask shows the acting agent AND the human it acted for', async ({
  page,
}) => {
  test.setTimeout(180_000)
  test.fail(
    process.env.PODIUM_E2E_SESSION_ATTRIBUTION !== '1',
    'needs PODIUM_E2E_SESSION_ATTRIBUTION=1 on the harness server to create the delegated ask',
  )
  await page.setViewportSize({ width: 1280, height: 900 })
  await openHome(page)
  const issueRow = page
    .getByRole('complementary')
    .getByRole('button', { name: /^Delegated human ask\b/ })
    .first()
  // The harness listens before its daemon finishes the delegated binding.
  await expect(issueRow).toBeVisible({ timeout: 120_000 })
  // A normal worklist click opens the attached agent. Its context-menu action opens
  // the task page, where the server-stamped question and attribution are rendered.
  const openTask = async () => {
    await issueRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in tasks', exact: true }).click()
    await expect(page.getByTestId('issue-page')).toBeVisible()
  }
  await openTask()
  const banner = page.getByTestId('needs-human')
  await expect(banner).toBeVisible({ timeout: 30_000 })
  await expect(banner).toContainText('Ship the delegated change?')
  await expect(banner.getByTestId('attribution-pair')).toHaveCount(1)
  const actor = banner.getByTestId('attribution-actor')
  const onBehalfOf = banner.getByTestId('attribution-on-behalf-of')
  await expect(actor).toBeVisible()
  await expect(actor).toHaveAttribute('title', /^agent — the actor: /)
  await expect(onBehalfOf).toBeVisible()
  const actorText = ((await actor.textContent()) ?? '').trim()
  const behalfText = ((await onBehalfOf.textContent()) ?? '').trim()
  expect(actorText.length).toBeGreaterThan(0)
  expect(behalfText).toMatch(/^for \S/)
  expect(behalfText).not.toContain(actorText)
  if (process.env.PODIUM_E2E_ATTRIBUTION_SHOT)
    await banner.screenshot({ path: process.env.PODIUM_E2E_ATTRIBUTION_SHOT })

  // A fresh device load and another real task-page open preserve both halves.
  await page.reload()
  await expect(issueRow).toBeVisible({ timeout: 60_000 })
  await openTask()
  await expect(actor).toHaveText(actorText)
  await expect(onBehalfOf).toHaveText(behalfText)
})
