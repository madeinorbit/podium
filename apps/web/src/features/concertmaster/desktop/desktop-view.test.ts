import type { TopicState } from '@podium/client-core/socket-transport'
import type { DesktopAction, DesktopActionResult, DesktopTopicPayload } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { DesktopView, screenPoint } from './desktop-view'

const LIVE = { state: 'live' as const, width: 1280, height: 800 }

function world() {
  let onState: ((state: TopicState<DesktopTopicPayload>) => void) | undefined
  const release = vi.fn()
  const hub = {
    subscribeTopic: vi.fn((_kind: string, _id: string, listener: { onState?: typeof onState }) => {
      onState = listener.onState
      return release
    }),
  }
  const answers: ((result: DesktopActionResult) => void)[] = []
  const act = vi.fn(
    (_action: DesktopAction) =>
      new Promise<DesktopActionResult>((resolve) => {
        answers.push(resolve)
      }),
  )
  const view = new DesktopView(hub as never, act, 's1')
  const push = (value: DesktopTopicPayload) =>
    onState?.({ status: 'value', value, position: { epoch: 'e', seq: 1 } })
  return { view, hub, act, release, push, answers }
}

describe('DesktopView', () => {
  it('holds the topic while open and shows its state and newest frame', () => {
    const { view, hub, release, push } = world()
    expect(view.phase).toBe('loading')
    view.open()
    expect(hub.subscribeTopic).toHaveBeenCalledWith('session.desktop', 's1', expect.anything())
    push({ state: 'stopped' })
    expect(view.phase).toBe('stopped')
    push({ ...LIVE, frame: { seq: 1, width: 1280, height: 800, png: 'AAA' } })
    expect(view.phase).toBe('live')
    expect(view.frame?.seq).toBe(1)
    push({ state: 'unavailable', reason: 'Xvfb is not installed on this machine.' })
    expect(view.frame).toBeUndefined()
    expect(view.state?.reason).toMatch(/Xvfb/)
    view.close()
    expect(release).toHaveBeenCalled()
  })

  it("runs one button action at a time and shows the machine's answer", async () => {
    const { view, act, answers } = world()
    view.open()
    const started = view.run('start')
    void view.run('stop')
    expect(act).toHaveBeenCalledTimes(1)
    expect(view.busy).toBe('start')
    answers[0]?.({
      ok: false,
      error: 'no Xvfb',
      desktop: { state: 'unavailable', reason: 'no Xvfb' },
    })
    await started
    expect(view.busy).toBeUndefined()
    expect(view.error).toBe('no Xvfb')
    expect(view.phase).toBe('unavailable')
  })

  it('sends input only while taken over, folding pointer moves behind a request in flight', async () => {
    const { view, act, push, answers } = world()
    view.open()
    push(LIVE)
    view.input({ type: 'move', x: 1, y: 1 })
    expect(act).not.toHaveBeenCalled()
    push({ ...LIVE, takenOver: true })
    view.input({ type: 'move', x: 1, y: 1 })
    expect(act).toHaveBeenCalledTimes(1)
    view.input({ type: 'move', x: 2, y: 2 })
    view.input({ type: 'move', x: 3, y: 3 })
    view.input({ type: 'button', x: 3, y: 3, button: 1, down: true })
    answers[0]?.({ ok: true, desktop: { ...LIVE, takenOver: true } })
    await vi.waitFor(() => expect(act).toHaveBeenCalledTimes(2))
    expect(act.mock.calls[1]?.[0]).toEqual({
      kind: 'input',
      events: [
        { type: 'move', x: 3, y: 3 },
        { type: 'button', x: 3, y: 3, button: 1, down: true },
      ],
    })
  })
})

describe('screenPoint', () => {
  it('maps a point on the scaled screen to screen pixels, clamped', () => {
    const rect = { left: 10, top: 20, width: 640, height: 400 }
    const screen = { width: 1280, height: 800 }
    expect(screenPoint(rect, 10, 20, screen)).toEqual({ x: 0, y: 0 })
    expect(screenPoint(rect, 330, 220, screen)).toEqual({ x: 640, y: 400 })
    expect(screenPoint(rect, 700, 500, screen)).toEqual({ x: 1279, y: 799 })
  })
})
