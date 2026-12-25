/**
 * THE PROMPT BOX TAKES MEDIA, AND ENTER MAKES A LINE [POD-1354].
 *
 * Both are event-routing facts a unit test cannot establish. The paste handler
 * is bound to react-native-web's real `<textarea>` node and has to intercept a
 * genuine `ClipboardEvent` carrying a File; the upload then has to reach the
 * harness daemon and come back as an absolute path the prompt can carry. And
 * the return key has to reach the field as a newline on a touch device rather
 * than firing the message — which is what it used to do.
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { startNewTask } from './_new-task'

test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Pixel Chromium proof',
)
test.setTimeout(120_000)

const ARTIFACTS = resolve(import.meta.dirname, '../../../.artifacts/POD-1354')

/** One opaque pixel — the smallest thing that is honestly a PNG. */
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function launchSession(page: import('@playwright/test').Page): Promise<void> {
  await startNewTask(page, 'Composer media proof')
  await expect(page.getByTestId('composer-bar').getByRole('textbox')).toBeVisible({
    timeout: 30_000,
  })
}

async function pastePixel(page: import('@playwright/test').Page): Promise<void> {
  // The composer's own node, not the document: the handler is bound there so a
  // paste into the PROMPT is distinguishable from a paste anywhere else.
  await page.evaluate((base64) => {
    const field = document.querySelector('textarea')
    if (!field) throw new Error('composer textarea not found')
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    const file = new File([bytes], 'pasted.png', { type: 'image/png' })
    const data = new DataTransfer()
    data.items.add(file)
    field.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    )
  }, PIXEL)
}

test('a pasted image becomes an attachment the prompt can send', async ({ page }) => {
  mkdirSync(ARTIFACTS, { recursive: true })
  await launchSession(page)

  await pastePixel(page)

  const chip = page.getByTestId('composer-attachment')
  await expect(chip).toHaveCount(1, { timeout: 20_000 })
  // Send unlocks only once the bytes are on the session's machine: an attachment
  // still uploading would put a path in the prompt that does not exist yet.
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await expect(send).toBeEnabled({ timeout: 30_000 })
  await page.screenshot({ path: resolve(ARTIFACTS, 'composer-pasted-image.png'), fullPage: true })

  await page.getByTestId('composer-bar').getByRole('textbox').fill('what is this?')
  await send.click()

  // The optimistic row carries the words and the picture, not the raw path the
  // agent receives.
  await expect(page.getByText('what is this?')).toBeVisible({ timeout: 20_000 })
  await expect(chip).toHaveCount(0)
  await page.screenshot({
    path: resolve(ARTIFACTS, 'composer-sent-with-image.png'),
    fullPage: true,
  })
})

test('a picture pasted before the server knows the new chat is held for its message', async ({
  page,
}) => {
  // The chat opens as soon as its start is queued on the phone. Hold that start
  // back, so the picture reaches the server first.
  let started = false
  let uploadedFirst = false
  await page.route(/trpc\/sync\.submit/, async (route) => {
    if ((route.request().postData() ?? '').includes('effects.create')) {
      await new Promise((resolve) => setTimeout(resolve, 6_000))
      started = true
    }
    await route.continue()
  })
  page.on('request', (request) => {
    if (request.url().includes('sessions.uploadImage')) uploadedFirst = !started
  })
  let answer = ''
  page.on('response', async (response) => {
    if (response.url().includes('sessions.uploadImage')) answer = await response.text()
  })
  await launchSession(page)
  await pastePixel(page)

  await expect(page.getByTestId('composer-attachment')).toHaveCount(1, { timeout: 20_000 })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await expect(send, `the upload's answer: ${answer}`).toBeEnabled({ timeout: 20_000 })
  expect(uploadedFirst).toBe(true)
  // Held for the message that claims it, not written to some machine.
  expect(answer).toContain('"attachment"')
})

test('Enter makes a newline on a touch keyboard instead of sending', async ({ page }) => {
  mkdirSync(ARTIFACTS, { recursive: true })
  // The demo store is enough here and costs no daemon: this is a keyboard-routing
  // fact about the field, not about delivery.
  await page.goto('/mobile/session/demo-perf?demo=1')
  const field = page.getByLabel('Message the agent…')
  await expect(field).toBeVisible({ timeout: 60_000 })

  await field.click()
  await field.pressSequentially('first line')
  await page.keyboard.press('Enter')
  await field.pressSequentially('second line')

  // Still in the field, both lines intact — the whole point: a soft keyboard has
  // no Shift to reach for, and the message used to fire half-written.
  await expect(field).toHaveValue('first line\nsecond line')

  await page.screenshot({ path: resolve(ARTIFACTS, 'composer-enter-newline.png'), fullPage: true })
})

test('a finger on typed text places the caret there, and a long press selects a word', async ({
  page,
}) => {
  await page.goto('/mobile/session/demo-perf?demo=1')
  const field = page.getByLabel('Message the agent…')
  await field.tap({ timeout: 60_000 })
  await field.pressSequentially('alpha bravo charlie')

  // Where the middle of `bravo` is drawn, in the field's own face.
  const point = await field.evaluate((node) => {
    const style = getComputedStyle(node)
    const pen = document.createElement('canvas').getContext('2d')
    if (!pen) throw new Error('No canvas to measure text with')
    pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    const box = node.getBoundingClientRect()
    return {
      x: box.left + pen.measureText('alpha bra').width - 2,
      y: box.top + Number.parseFloat(style.lineHeight) / 2,
    }
  })
  const selected = () =>
    field.evaluate((node) => {
      const { selectionStart, selectionEnd, value } = node as HTMLTextAreaElement
      return { at: selectionStart, words: value.slice(selectionStart, selectionEnd).trim() }
    })
  expect((await selected()).at).toBe('alpha bravo charlie'.length)

  await page.touchscreen.tap(point.x, point.y)
  await expect.poll(async () => (await selected()).at).toBeGreaterThan('alpha '.length)
  expect((await selected()).at).toBeLessThan('alpha bravo'.length)
  expect((await selected()).words).toBe('')

  const finger = await page.context().newCDPSession(page)
  await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
  // Longer than the browser's long press; Chromium selects as the finger lifts.
  await page.waitForTimeout(1_000)
  await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect.poll(async () => (await selected()).words).toBe('bravo')
})
