import { describe, expect, it, vi } from 'vitest'
import { type DesktopClient, type DesktopResult, runDesktopCli } from './desktop-cli'

const LIVE: DesktopResult = {
  ok: true,
  desktop: {
    state: 'live',
    display: ':90',
    xauthority: '/tmp/d/Xauthority',
    width: 1280,
    height: 800,
  },
}

function client(answer: (action: Record<string, unknown>) => DesktopResult = () => LIVE) {
  const mutate = vi.fn(async (input: { action: Record<string, unknown> }) => answer(input.action))
  return { client: { desktop: { act: { mutate } } } as unknown as DesktopClient, mutate }
}

const io = { readStdin: async () => 'from stdin', sleep: async () => {} }

describe('podium desktop', () => {
  it.each([
    [['click', '10', '20'], { kind: 'click', x: 10, y: 20, button: 'left', count: 1 }],
    [
      ['click', '10', '20', '--button', 'right', '--modifiers', 'ctrl'],
      { kind: 'click', x: 10, y: 20, button: 'right', count: 1, modifiers: 'ctrl' },
    ],
    [['double-click', '5', '6'], { kind: 'click', x: 5, y: 6, button: 'left', count: 2 }],
    [['right-click', '5', '6'], { kind: 'click', x: 5, y: 6, button: 'right', count: 1 }],
    [['move', '1', '2'], { kind: 'move', x: 1, y: 2 }],
    [['drag', '1', '2', '3', '4'], { kind: 'drag', fromX: 1, fromY: 2, toX: 3, toY: 4 }],
    [['type', 'hello', 'world'], { kind: 'type', text: 'hello world' }],
    [['type', '-'], { kind: 'type', text: 'from stdin' }],
    [['key', 'ctrl+l'], { kind: 'key', keys: 'ctrl+l' }],
    [['key', 'Tab', '--repeat', '3'], { kind: 'key', keys: 'Tab', repeat: 3 }],
    [
      ['scroll', '100', '200', 'up', '--amount', '5'],
      { kind: 'scroll', x: 100, y: 200, direction: 'up', amount: 5 },
    ],
    [
      ['open', 'chromium', '--new-window', 'https://example.com'],
      { kind: 'open', command: 'chromium --new-window https://example.com' },
    ],
    [['status'], { kind: 'status' }],
  ])('%j sends %j', async (argv, action) => {
    const { client: c, mutate } = client()
    await runDesktopCli(argv, c, io)
    expect(mutate).toHaveBeenCalledWith({ action })
  })

  it('prints the screenshot path for the agent to Read', async () => {
    const { client: c } = client(() => ({
      ...LIVE,
      screenshot: { path: '/tmp/d/shot.png', width: 1280, height: 800 },
    }))
    expect(await runDesktopCli(['screenshot'], c, io)).toBe('/tmp/d/shot.png  (1280x800)')
  })

  it('adds a screenshot after an action with --screenshot', async () => {
    const { client: c, mutate } = client((action) =>
      action.kind === 'screenshot'
        ? { ...LIVE, screenshot: { path: '/tmp/d/after.png', width: 1280, height: 800 } }
        : LIVE,
    )
    const out = await runDesktopCli(['click', '1', '2', '--screenshot'], c, io)
    expect(mutate).toHaveBeenLastCalledWith({ action: { kind: 'screenshot' } })
    expect(out).toBe('ok\nscreenshot: /tmp/d/after.png  (1280x800)')
  })

  it('tells how to run an app from the shell', async () => {
    const { client: c } = client()
    expect(await runDesktopCli(['status'], c, io)).toContain(
      'DISPLAY=:90 XAUTHORITY=/tmp/d/Xauthority',
    )
  })

  it("prints the machine's refusal", async () => {
    const { client: c } = client(() => ({
      ok: false,
      error: 'Your person has taken over the desktop.',
      desktop: { state: 'live', takenOver: true },
    }))
    await expect(runDesktopCli(['type', 'x'], c, io)).rejects.toThrow('taken over')
  })

  it('refuses a malformed coordinate before sending', async () => {
    const { client: c, mutate } = client()
    await expect(runDesktopCli(['click', '10'], c, io)).rejects.toThrow(/needs X Y/)
    await expect(runDesktopCli(['click', '-1', '3'], c, io)).rejects.toThrow()
    expect(mutate).not.toHaveBeenCalled()
  })
})
