/** Opt-in real-keyboard proof used by handoff-transfer.e2e.test.ts.
 * Build the clients first, then set PODIUM_E2E_HANDOFF_BROWSER=1 on test:file.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Browser, chromium, type Page, type WebSocketRoute } from '@playwright/test'
import type { SessionId } from '@podium/model'
import { BinaryEnvelopeHeader, decodeBinaryEnvelope, topicKey } from '@podium/protocol'

export class HandoffTerminalBrowser {
  private readonly events: unknown[] = []
  private serverTerminal: unknown
  private feedPaused = false
  private readonly feeds: WebSocketRoute[] = []

  private constructor(
    private readonly browser: Browser,
    readonly page: Page,
    private readonly origin: string,
    private readonly sessionId: SessionId,
  ) {}

  static async open(
    origin: string,
    sessionId: SessionId,
    cookie?: string,
  ): Promise<HandoffTerminalBrowser> {
    const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
    let page: Page | undefined
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      if (cookie) {
        const equals = cookie.indexOf('=')
        await context.addCookies([
          { name: cookie.slice(0, equals), value: cookie.slice(equals + 1), url: origin },
        ])
      }
      await context.addInitScript(() => localStorage.setItem('podium.panelModeDefault', 'native'))
      page = await context.newPage()
      const proof = new HandoffTerminalBrowser(browser, page, origin, sessionId)
      await page.routeWebSocket(/\/feed(?:\?|$)/, (socket) => {
        if (proof.feedPaused) {
          void socket.close({ code: 1012, reason: 'handoff feed gap' })
        } else {
          socket.connectToServer()
          proof.feeds.push(socket)
        }
      })
      page.on('websocket', (socket) => {
        socket.on('framesent', ({ payload }) => {
          if (typeof payload !== 'string') {
            const { metadata, payload: bytes } = decodeBinaryEnvelope(payload, BinaryEnvelopeHeader)
            proof.events.push({
              at: Date.now(),
              direction: 'sent',
              frame: metadata,
              bytes: bytes.byteLength,
            })
            return
          }
          const frame = JSON.parse(payload)
          if (frame.type === 'input')
            proof.events.push({
              at: Date.now(),
              direction: 'sent',
              frame: { type: frame.type, sessionId: frame.sessionId },
              bytes: Buffer.from(frame.data, 'base64').length,
            })
          else if (['attach', 'detach', 'requestControl', 'viewportRequest'].includes(frame.type))
            proof.events.push({ at: Date.now(), direction: 'sent', frame })
        })
        socket.on('framereceived', ({ payload }) => {
          if (typeof payload !== 'string') return
          try {
            const frame = JSON.parse(payload)
            if (
              ['topicSnapshot', 'topicUpdate'].includes(frame.type) &&
              frame.key === topicKey('session.terminalState', sessionId)
            ) {
              proof.serverTerminal = frame.payload
              proof.events.push({ at: Date.now(), direction: 'received', frame })
            }
            if (['attached', 'terminalOutcome', 'controllerChanged'].includes(frame.type))
              proof.events.push({ at: Date.now(), direction: 'received', frame })
          } catch {}
        })
      })
      page.on('pageerror', (error) => proof.events.push({ error: error.message }))
      await page.goto(`${origin}/?e2e=1&pane=${sessionId}`)
      console.log(`[handoff-terminal] browser opened ${page.url()}`)
      await page
        .getByTestId('unified-issue-row')
        .filter({ hasText: 'QA shared transfer' })
        .locator('button.flex-1')
        .first()
        .click({ timeout: 45_000 })
      await page.getByTestId('mode-native').click()
      await proof.ready(page)
      return proof
    } catch (error) {
      if (page) {
        console.error(
          `[handoff-terminal] browser setup failed: ${await page
            .locator('body')
            .innerText()
            .catch(() => '')}`,
        )
        const evidence = process.env.PODIUM_E2E_HANDOFF_EVIDENCE
        if (evidence) {
          mkdirSync(evidence, { recursive: true })
          await page
            .screenshot({ path: join(evidence, 'browser-setup-failed.png') })
            .catch(() => {})
        }
      }
      await browser.close()
      throw error
    }
  }

  private async ready(page: Page): Promise<void> {
    await page.waitForFunction(
      (id) => {
        const state = (
          window as unknown as {
            __podium?: {
              state(): { sessionId: string; connected: boolean; cols?: number }
            }
          }
        ).__podium?.state()
        return state?.sessionId === id && state.connected && state.cols !== undefined
      },
      this.sessionId,
      { timeout: 45_000 },
    )
    await page.locator('.xterm-screen:visible').last().waitFor()
  }

  async type(prompt: string, page = this.page): Promise<void> {
    // A user can type into the visible screen even when the last attach was
    // refused. Requiring an acknowledged grid here hides that exact failure.
    await page.locator('.xterm-screen:visible').last().waitFor()
    await page.locator('.xterm:visible').last().locator('.xterm-helper-textarea').focus()
    await page.keyboard.type(prompt, { delay: 4 })
    await page.keyboard.press('Enter')
  }

  async handoff(target: string): Promise<void> {
    const row = this.page.getByTestId('unified-issue-row').filter({ hasText: 'QA shared transfer' })
    await row.locator('button.flex-1').first().click({ button: 'right' })
    const menu = this.page.getByRole('menu', { name: 'Task actions', exact: true })
    await menu.waitFor()
    console.log(`[handoff-terminal] issue menu: ${await menu.innerText()}`)
    await this.snapshot('handoff-menu', undefined)
    await this.page.getByRole('menuitem', { name: 'Handoff', exact: true }).hover()
    await this.page.getByRole('menuitem', { name: target, exact: true }).click()
    await this.snapshot('handoff-clicked', undefined)
  }

  async pauseFeed(): Promise<void> {
    this.feedPaused = true
    await Promise.all(
      this.feeds.map((socket) => socket.close({ code: 1012, reason: 'handoff feed gap' })),
    )
    await this.snapshot('feed-paused', undefined)
  }

  async resumeFeed(machineName: string): Promise<void> {
    this.feedPaused = false
    await this.page
      .getByTestId('agent-panel-header')
      .getByText(machineName, { exact: true })
      .waitFor({ timeout: 45_000 })
  }

  async snapshot(label: string, server: unknown): Promise<void> {
    const browser = await this.page.evaluate(() => {
      const api = (
        window as unknown as {
          __podium?: {
            state(): unknown
            diagnostics(): unknown
          }
        }
      ).__podium
      return { state: api?.state(), diagnostics: api?.diagnostics() }
    })
    this.events.push({ label, server, serverTerminal: this.serverTerminal, browser })
    console.log(
      `[handoff-terminal] ${JSON.stringify({ label, server, serverTerminal: this.serverTerminal, state: browser.state })}`,
    )
    const evidence = process.env.PODIUM_E2E_HANDOFF_EVIDENCE
    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      await this.page.screenshot({ path: join(evidence, `${label}.png`) })
      writeFileSync(join(evidence, 'terminal-events.json'), JSON.stringify(this.events, null, 2))
    }
  }

  async freshPrompt(prompt: string): Promise<void> {
    const context = await this.browser.newContext({ viewport: { width: 1280, height: 900 } })
    await context.addInitScript(() => localStorage.setItem('podium.panelModeDefault', 'native'))
    await context.addCookies(await this.page.context().cookies())
    const page = await context.newPage()
    await page.goto(`${this.origin}/?e2e=1&pane=${this.sessionId}`)
    await page
      .getByTestId('unified-issue-row')
      .filter({ hasText: 'QA shared transfer' })
      .locator('button.flex-1')
      .first()
      .click({ timeout: 45_000 })
    await this.ready(page)
    await this.type(prompt, page)
  }

  async close(): Promise<void> {
    await this.browser.close()
  }
}
