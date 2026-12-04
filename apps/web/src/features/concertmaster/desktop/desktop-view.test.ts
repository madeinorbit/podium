import type { TopicState } from '@podium/client-core/socket-transport'
import type {
  DesktopAction,
  DesktopActionResult,
  DesktopFramePicture,
  DesktopTopicPayload,
} from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { DesktopView, FRAME_RETRY_MS, screenPoint } from './desktop-view'

const LIVE = { state: 'live' as const, width: 1280, height: 800 }

function world(videoEndpoint?: string) {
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
  /** The server's newest picture; a fetch answers it, or fails while `down`. */
  const server: { picture: DesktopFramePicture | null; down: boolean } = {
    picture: null,
    down: false,
  }
  const fetchFrame = vi.fn(async () => {
    if (server.down) throw new Error('fetch failed')
    return server.picture
  })
  const view = new DesktopView(hub as never, act, 's1', fetchFrame, videoEndpoint)
  const push = (value: DesktopTopicPayload) =>
    onState?.({ status: 'value', value, position: { epoch: 'e', seq: 1 } })
  const lose = () => onState?.({ status: 'unknown', since: 1 })
  return { view, hub, act, release, push, lose, answers, server, fetchFrame }
}

const picture = (seq: number, png = `png-${seq}`): DesktopFramePicture => ({
  seq,
  width: 1280,
  height: 800,
  png,
})

describe('DesktopView video and interrupted input', () => {
  it('keeps input disabled when an old picture finishes after the control link is lost', async () => {
    const { view, push, lose, fetchFrame } = world()
    let answer: (frame: DesktopFramePicture) => void = () => {}
    fetchFrame.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    view.open()
    push({ ...LIVE, takenOver: true, frame: { seq: 1, width: 1280, height: 800 } })
    lose()
    answer(picture(1))
    await vi.waitFor(() => expect(view.frame?.seq).toBe(1))
    expect(view.reconnecting).toBe(true)
    expect(view.inputAvailable).toBe(false)
    view.close()
  })
  it('uses the media endpoint without fetching PNGs, with an explicit standard-stream fallback', async () => {
    const { view, push, server, fetchFrame } = world('https://podium.test/stream/')
    view.open()
    server.picture = picture(1)
    push({ ...LIVE, streaming: 'video', frame: { seq: 1, width: 1280, height: 800 } })
    expect(view.videoUrl).toBe('https://podium.test/stream/')
    expect(fetchFrame).not.toHaveBeenCalled()
    view.selectStandardStream()
    await vi.waitFor(() => expect(view.frame?.seq).toBe(1))
    expect(view.videoUrl).toBeUndefined()
    view.retryVideo()
    expect(view.videoUrl).toBe('https://podium.test/stream/')
    expect(view.frame).toBeUndefined()
    view.close()
  })

  it('blocks input until video is live and releases held keys after its in-flight batch', async () => {
    const { view, push, act, answers } = world('https://podium.test/stream/')
    view.open()
    push({ ...LIVE, streaming: 'video', takenOver: true })
    view.input({ type: 'key', key: 'Shift', down: true })
    expect(act).not.toHaveBeenCalled()
    view.mediaConnection(true)
    view.input({ type: 'key', key: 'Shift', down: true })
    view.input({ type: 'key', key: 'a', down: true })
    view.mediaConnection(false)
    expect(view.inputAvailable).toBe(false)
    answers[0]?.({ ok: true, desktop: { ...LIVE, streaming: 'video', takenOver: true } })
    await vi.waitFor(() => expect(act).toHaveBeenCalledTimes(2))
    expect(act.mock.calls[1]?.[0]).toEqual({ kind: 'release-input' })
    answers[1]?.({ ok: true, desktop: { ...LIVE, streaming: 'video', takenOver: true } })
    view.mediaConnection(true)
    await Promise.resolve()
    expect(act).toHaveBeenCalledTimes(2)
    view.close()
  })

  it('discards unsent input across control-connection loss instead of replaying it on return', async () => {
    const { view, push, lose, act, answers } = world()
    view.open()
    push({ ...LIVE, takenOver: true })
    view.input({ type: 'move', x: 1, y: 1 })
    view.input({ type: 'button', x: 10, y: 10, button: 1, down: true })
    lose()
    answers[0]?.({ ok: true, desktop: { ...LIVE, takenOver: true } })
    await Promise.resolve()
    push({ ...LIVE, takenOver: true })
    await Promise.resolve()
    expect(act).toHaveBeenCalledTimes(1)
    view.close()
  })
})

describe('DesktopView', () => {
  it('holds the topic while open, shows its state, and fetches the picture it names', async () => {
    const { view, hub, release, push, server, fetchFrame } = world()
    expect(view.phase).toBe('loading')
    view.open()
    expect(hub.subscribeTopic).toHaveBeenCalledWith('session.desktop', 's1', expect.anything())
    push({ state: 'stopped' })
    expect(view.phase).toBe('stopped')
    server.picture = picture(1, 'AAA')
    push({ ...LIVE, frame: { seq: 1, width: 1280, height: 800, cursor: { x: 5, y: 6 } } })
    expect(view.phase).toBe('live')
    await vi.waitFor(() => expect(view.frame?.seq).toBe(1))
    expect(view.frame).toMatchObject({ png: 'AAA', cursor: { x: 5, y: 6 } })
    expect(fetchFrame).toHaveBeenCalledTimes(1)
    // The pointer moved, the picture did not: nothing to fetch.
    push({ ...LIVE, frame: { seq: 1, width: 1280, height: 800, cursor: { x: 7, y: 8 } } })
    expect(view.frame?.cursor).toEqual({ x: 7, y: 8 })
    expect(fetchFrame).toHaveBeenCalledTimes(1)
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

describe('DesktopView (POD-7702)', () => {
  it('fetches one picture at a time, and the newest after a burst', async () => {
    const { view, push, server, fetchFrame } = world()
    view.open()
    let answer: (value: DesktopFramePicture) => void = () => {}
    fetchFrame.mockImplementationOnce(
      () =>
        new Promise<DesktopFramePicture>((resolve) => {
          answer = resolve
        }),
    )
    push({ ...LIVE, frame: { seq: 1, width: 1280, height: 800 } })
    push({ ...LIVE, frame: { seq: 2, width: 1280, height: 800 } })
    push({ ...LIVE, frame: { seq: 3, width: 1280, height: 800 } })
    expect(fetchFrame).toHaveBeenCalledTimes(1)
    server.picture = picture(3)
    answer(picture(1))
    await vi.waitFor(() => expect(view.frame?.seq).toBe(3))
    expect(fetchFrame).toHaveBeenCalledTimes(2)
  })

  it('a frame number that starts again (a new daemon) is still fetched', async () => {
    const { view, push, server } = world()
    view.open()
    server.picture = picture(40)
    push({ ...LIVE, frame: { seq: 40, width: 1280, height: 800 } })
    await vi.waitFor(() => expect(view.frame?.seq).toBe(40))
    server.picture = picture(1, 'fresh')
    push({ ...LIVE, frame: { seq: 1, width: 1280, height: 800 } })
    await vi.waitFor(() => expect(view.frame?.png).toBe('fresh'))
  })

  it('an older topic value cannot undo the takeover its answer reported', async () => {
    const { view, act, push, answers } = world()
    view.open()
    push({ ...LIVE, revision: 10 })
    const taking = view.run('takeover')
    expect(act).toHaveBeenCalledWith({ kind: 'takeover', on: true })
    answers[0]?.({ ok: true, desktop: { ...LIVE, takenOver: true, revision: 11 } })
    await taking
    expect(view.takenOver).toBe(true)
    // A value published before the takeover arrives late.
    push({ ...LIVE, revision: 10 })
    expect(view.takenOver).toBe(true)
    // A newer one still applies: the person handed back elsewhere.
    push({ ...LIVE, revision: 12 })
    expect(view.takenOver).toBe(false)
    // So does a value with no revision (the server's own: machine offline).
    push({ state: 'unavailable', reason: "The session's machine is offline." })
    expect(view.phase).toBe('unavailable')
  })

  it('an answer older than the topic does not undo the topic either', async () => {
    const { view, push, answers } = world()
    view.open()
    const taking = view.run('takeover')
    push({ ...LIVE, takenOver: true, revision: 20 })
    push({ ...LIVE, revision: 21 })
    answers[0]?.({ ok: true, desktop: { ...LIVE, takenOver: true, revision: 20 } })
    await taking
    expect(view.takenOver).toBe(false)
  })

  it('says it is reconnecting while the connection is lost or the picture cannot be fetched', async () => {
    vi.useFakeTimers()
    try {
      const { view, push, lose, server, fetchFrame } = world()
      view.open()
      server.picture = picture(1)
      push({ ...LIVE, frame: { seq: 1, width: 1280, height: 800 } })
      await vi.waitFor(() => expect(view.frame?.seq).toBe(1))
      expect(view.reconnecting).toBe(false)
      lose()
      expect(view.reconnecting).toBe(true)
      expect(view.frame?.seq).toBe(1)
      server.down = true
      push({ ...LIVE, frame: { seq: 2, width: 1280, height: 800 } })
      await vi.advanceTimersByTimeAsync(0)
      expect(view.reconnecting).toBe(true)
      expect(view.frame?.seq).toBe(1)
      server.down = false
      server.picture = picture(2)
      await vi.advanceTimersByTimeAsync(FRAME_RETRY_MS)
      expect(view.frame?.seq).toBe(2)
      expect(view.reconnecting).toBe(false)
      expect(fetchFrame).toHaveBeenCalledTimes(3)
      view.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('DesktopView large view (POD-7724)', () => {
  it('Take over opens the large view once the machine confirms; Hand back closes it at once', async () => {
    const { view, act, push, answers } = world()
    view.open()
    push({ ...LIVE, revision: 1 })
    expect(view.enlarged).toBe(false)
    const taking = view.run('takeover')
    // Not before the answer: a refusal must not flash the large view open.
    expect(view.enlarged).toBe(false)
    answers[0]?.({ ok: true, desktop: { ...LIVE, takenOver: true, revision: 2 } })
    await taking
    expect(view.takenOver).toBe(true)
    expect(view.enlarged).toBe(true)
    const handing = view.run('handback')
    expect(act).toHaveBeenLastCalledWith({ kind: 'takeover', on: false })
    expect(view.enlarged).toBe(false)
    answers[1]?.({ ok: true, desktop: { ...LIVE, revision: 3 } })
    await handing
    expect(view.enlarged).toBe(false)
  })

  it('Hand back closes the large view the person had opened themselves too, even if it fails', async () => {
    const { view, push, answers } = world()
    view.open()
    push({ ...LIVE, takenOver: true, revision: 1 })
    view.enlarge(true)
    expect(view.enlarged).toBe(true)
    const handing = view.run('handback')
    expect(view.enlarged).toBe(false)
    answers[0]?.({ ok: false, error: 'busy', desktop: { ...LIVE, takenOver: true, revision: 1 } })
    await handing
    expect(view.takenOver).toBe(true)
    expect(view.enlarged).toBe(false)
  })

  it('a refused or failed take over opens nothing', async () => {
    const { view, act, push, answers } = world()
    view.open()
    push({ ...LIVE, revision: 1 })
    const refused = view.run('takeover')
    answers[0]?.({
      ok: false,
      error: 'The agent is mid-action.',
      desktop: { ...LIVE, revision: 1 },
    })
    await refused
    expect(view.enlarged).toBe(false)
    expect(view.error).toMatch(/mid-action/)
    act.mockRejectedValueOnce(new Error('offline'))
    await view.run('takeover')
    expect(view.enlarged).toBe(false)
    expect(view.error).toBe('offline')
  })

  it('a take over whose answer is older than the topic (control already gone) opens nothing', async () => {
    const { view, push, answers } = world()
    view.open()
    const taking = view.run('takeover')
    push({ ...LIVE, revision: 21 })
    answers[0]?.({ ok: true, desktop: { ...LIVE, takenOver: true, revision: 20 } })
    await taking
    expect(view.takenOver).toBe(false)
    expect(view.enlarged).toBe(false)
  })

  it("follows this screen's clicks only: a take over or hand back from another device leaves the size alone", () => {
    const { view, push } = world()
    view.open()
    push({ ...LIVE, revision: 1 })
    push({ ...LIVE, takenOver: true, revision: 2 })
    expect(view.enlarged).toBe(false)
    view.enlarge(true)
    push({ ...LIVE, revision: 3 })
    expect(view.takenOver).toBe(false)
    expect(view.enlarged).toBe(true)
  })

  it('closes when the desktop stops being live, and cannot open while it is not', () => {
    const { view, push } = world()
    view.open()
    push(LIVE)
    view.enlarge(true)
    push({ state: 'stopped' })
    expect(view.enlarged).toBe(false)
    view.enlarge(true)
    expect(view.enlarged).toBe(false)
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
