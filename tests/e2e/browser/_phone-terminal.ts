import { expect, type Page } from '@playwright/test'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { RELAY } from './_harness'

/**
 * The phone web's terminal, for every suite that drives it. Its test hook
 * (`globalThis.__podium`) needs `?e2e=1` in the address, and a route pushed by a
 * tap does not carry the query on, so the terminal is opened by its address.
 */
interface TerminalState {
  sessionId: string
  cols: number
  rows: number
  role: string
}
type Hook = { __podium?: { screenText(): string; state(): TerminalState } }

export const terminalText = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as Hook).__podium?.screenText() ?? '')

export const terminalState = (page: Page): Promise<TerminalState | undefined> =>
  page.evaluate(() => (window as unknown as Hook).__podium?.state())

/** Opens the session's terminal and waits for the harness program's own picture. */
export async function openPhoneTerminal(page: Page, sessionId: string): Promise<void> {
  await page.goto(`/mobile/session/${sessionId}/terminal?server=${RELAY}&e2e=1`, {
    waitUntil: 'domcontentloaded',
  })
  await expect.poll(() => terminalText(page), { timeout: 60_000 }).toContain('keyecho')
  // The picture is on the screen, not only in the buffer.
  await expect(page.locator('.xterm-screen:visible')).toHaveCount(1)
  await expect(page.getByText('Attaching terminal…')).toHaveCount(0)
}

const HTTP = RELAY.replace(/^ws/, 'http')

/** One call to the test server, as the page's own user. */
export async function serverCall<T>(page: Page, path: string, input?: unknown): Promise<T> {
  const response =
    input === undefined
      ? await page.request.get(`${HTTP}/trpc/${path}`, { headers: TRPC_REQUEST_HEADERS })
      : await page.request.post(`${HTTP}/trpc/${path}`, { data: input })
  expect(response.ok(), await response.text()).toBe(true)
  return ((await response.json()) as { result: { data: T } }).result.data
}
