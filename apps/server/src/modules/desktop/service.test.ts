import { asMachineId, asSessionId } from '@podium/model'
import type {
  DesktopAction,
  DesktopActionResult,
  DesktopActRequest,
  DesktopFramePicture,
  TopicWatchMessage,
} from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { CONTROL_MAY_HAVE_HAPPENED, type ControlOutcome } from '../machine-queries/service'
import {
  DESKTOP_NOT_A_CONCERTMASTER,
  DESKTOP_NOT_ENABLED,
  DesktopService,
  desktopPersonKey,
} from './service'
import { DESKTOP_MACHINE_OFFLINE, DESKTOP_NOT_RUNNING, DesktopTopic } from './topic'

const SESSION = asSessionId('s-desk')
const MACHINE = asMachineId('m-desk')
const LIVE: DesktopActionResult = { ok: true, desktop: { state: 'live', display: ':90' } }
const answered = (answer: DesktopActionResult): ControlOutcome<DesktopActionResult> => ({
  status: 'answered',
  answer,
})
const UNKNOWN: ControlOutcome<DesktopActionResult> = {
  status: 'unknown',
  message: CONTROL_MAY_HAVE_HAPPENED,
}

function service(
  over: {
    enabled?: boolean
    marked?: boolean
    live?: boolean
    picture?: DesktopFramePicture
    act?: (request: DesktopActRequest) => Promise<ControlOutcome<DesktopActionResult>>
  } = {},
) {
  const act = vi.fn(over.act ?? (async (_request: DesktopActRequest) => answered(LIVE)))
  const picture = vi.fn(async () => over.picture)
  const svc = new DesktopService({
    enabled: () => over.enabled ?? true,
    isConcertmaster: async () => over.marked ?? true,
    live: async (sessionId) =>
      (over.live ?? true)
        ? { sessionId, machineId: MACHINE, cwd: '/work', person: 'usr_ada' }
        : undefined,
    act: async (machineId, request) => {
      expect(machineId).toBe(MACHINE)
      return await act(request)
    },
    picture,
  })
  const actions = (): DesktopAction[] => act.mock.calls.map(([request]) => request.action)
  return { svc, act, actions, picture }
}

const mayDrive = async () => true
const mayNot = async () => false

describe('DesktopService', () => {
  it("acts on the agent's own running session's machine, with its folder and person", async () => {
    const { svc, act } = service()
    expect(await svc.agent(SESSION, { kind: 'click', x: 1, y: 2 })).toBe(LIVE)
    expect(act).toHaveBeenCalledWith({
      sessionId: SESSION,
      cwd: '/work',
      person: 'usr_ada',
      action: { kind: 'click', x: 1, y: 2 },
    })
  })

  it('keeps take-over and input for the person, and their actions from the agent', async () => {
    const { svc, act } = service()
    await expect(svc.agent(SESSION, { kind: 'takeover', on: true })).rejects.toThrow(
      /for your person/,
    )
    await expect(
      svc.agent(SESSION, { kind: 'input', events: [{ type: 'move', x: 0, y: 0 }] }),
    ).rejects.toThrow(/for your person/)
    await expect(svc.person(SESSION, { kind: 'click', x: 1, y: 1 }, mayDrive)).rejects.toThrow(
      /for the agent/,
    )
    expect(act).not.toHaveBeenCalled()
    await svc.person(SESSION, { kind: 'takeover', on: true }, mayDrive)
    expect(act).toHaveBeenCalledTimes(1)
  })

  it("answers anyone but the session's own person as for an unknown session", async () => {
    const { svc, act } = service()
    await expect(svc.person(SESSION, { kind: 'start' }, mayNot)).rejects.toMatchObject({
      kind: 'not-found',
      message: 'unknown session',
    })
    expect(act).not.toHaveBeenCalled()
  })

  it('needs the feature, the mark and a running session', async () => {
    await expect(
      service({ enabled: false }).svc.agent(SESSION, { kind: 'status' }),
    ).rejects.toThrow(DESKTOP_NOT_ENABLED)
    await expect(service({ marked: false }).svc.agent(SESSION, { kind: 'status' })).rejects.toThrow(
      DESKTOP_NOT_A_CONCERTMASTER,
    )
    await expect(
      service({ live: false }).svc.person(SESSION, { kind: 'start' }, mayDrive),
    ).rejects.toThrow(/not running/)
  })

  it('answers an offline machine at once, as the machine being offline (POD-8123)', async () => {
    const { svc, act } = service({
      act: async () => {
        throw new MachineQueryRefused('machine-offline')
      },
    })
    expect(await svc.agent(SESSION, { kind: 'click', x: 1, y: 1 })).toEqual({
      ok: false,
      error: "The session's machine is offline.",
      desktop: { state: 'unavailable', reason: "The session's machine is offline." },
    })
    expect(act).toHaveBeenCalledTimes(1)
  })

  it('answers a click whose end nobody knows as maybe done, and asks nothing more', async () => {
    const { svc, actions } = service({ act: async () => UNKNOWN })
    const result = await svc.agent(SESSION, { kind: 'click', x: 1, y: 1 })
    expect(result).toMatchObject({ ok: false, error: CONTROL_MAY_HAVE_HAPPENED })
    expect(actions()).toEqual([{ kind: 'click', x: 1, y: 1 }])
  })

  it('follows a start whose end nobody knows with a status read, and names the real state (5a)', async () => {
    const { svc, actions } = service({
      act: async (request) =>
        request.action.kind === 'start'
          ? UNKNOWN
          : answered({ ok: true, desktop: { state: 'live', display: ':91' } }),
    })
    const result = await svc.agent(SESSION, { kind: 'start' })
    expect(actions()).toEqual([{ kind: 'start' }, { kind: 'status' }])
    expect(result).toEqual({
      ok: false,
      error: 'The desktop may have started; status: live.',
      desktop: { state: 'live', display: ':91' },
    })
  })

  it('a stop and an open whose end nobody knows are followed by status as well', async () => {
    for (const [action, words] of [
      [{ kind: 'stop' }, 'The desktop may have stopped; status: stopped.'],
      [{ kind: 'open', command: 'xterm' }, 'The app may have opened; status: stopped.'],
    ] as const) {
      const { svc, actions } = service({
        act: async (request) =>
          request.action.kind === 'status'
            ? answered({ ok: true, desktop: { state: 'stopped' } })
            : UNKNOWN,
      })
      expect((await svc.agent(SESSION, action)).error).toBe(words)
      expect(actions()).toEqual([action, { kind: 'status' }])
    }
  })

  it('says so when the status read after an unknown start is unknown too', async () => {
    const { svc, actions } = service({ act: async () => UNKNOWN })
    const result = await svc.person(SESSION, { kind: 'start' }, mayDrive)
    expect(result.error).toBe('The desktop may have started; its status could not be read either.')
    expect(actions()).toHaveLength(2)
  })

  it("serves the link holder's newest picture to the session's own person only", async () => {
    const picture: DesktopFramePicture = { seq: 3, width: 2, height: 2, png: 'iVBOR' }
    const { svc, act } = service({ picture })
    expect(await svc.frame(SESSION, mayDrive)).toEqual(picture)
    await expect(svc.frame(SESSION, mayNot)).rejects.toMatchObject({ kind: 'not-found' })
    await expect(service({ enabled: false, picture }).svc.frame(SESSION, mayDrive)).rejects.toThrow(
      DESKTOP_NOT_ENABLED,
    )
    expect(await service().svc.frame(SESSION, mayDrive)).toBeUndefined()
    expect(act).not.toHaveBeenCalled()
  })

  it('stops the desktop when the mark is cleared, without asking for the mark', async () => {
    const { svc, actions } = service({ marked: false })
    await svc.markCleared(SESSION)
    expect(actions()).toEqual([{ kind: 'stop' }])
  })
})

describe('DesktopTopic', () => {
  function topic(over: { machine?: boolean; online?: boolean } = {}) {
    const sent: TopicWatchMessage[] = []
    const published: unknown[] = []
    const t = new DesktopTopic({
      machineOf: () => ((over.machine ?? true) ? MACHINE : undefined),
      online: () => over.online ?? true,
      send: (_machine, frame) => sent.push(frame),
      publish: (_id, value) => published.push(value),
    })
    return { t, sent, published }
  }

  it("watches on the live session's machine and holds the newest value for late viewers", () => {
    const { t, sent, published } = topic()
    t.start(SESSION)
    expect(sent).toEqual([{ type: 'topicWatch', key: `session.desktop:${SESSION}`, on: true }])
    expect(t.machineOf(SESSION)).toBe(MACHINE)
    t.receive(SESSION, { state: 'live' })
    expect(published).toEqual([{ state: 'live' }])
    expect(t.snapshot(SESSION)).toEqual({ state: 'live' })
    t.stop(SESSION)
    expect(sent[1]).toMatchObject({ on: false })
    expect(t.snapshot(SESSION)).toBeUndefined()
    t.receive(SESSION, { state: 'live' })
    expect(published).toHaveLength(1)
  })

  it('keeps the picture on the server and gives viewers its number only (POD-7702)', () => {
    const { t, published } = topic()
    t.start(SESSION)
    // A real 1280 x 800 page: ~294 KB of PNG, far past the socket's lossy budget.
    const png = 'A'.repeat(392_000)
    const frame = { seq: 7, width: 1280, height: 800, png, cursor: { x: 1, y: 2 } }
    t.receive(SESSION, { state: 'live', takenOver: true, revision: 5, frame })
    const viewer = {
      state: 'live',
      takenOver: true,
      revision: 5,
      frame: { ...frame, png: undefined },
    }
    delete (viewer.frame as { png?: string }).png
    expect(published).toEqual([viewer])
    expect(JSON.stringify(published[0]).length).toBeLessThan(200)
    expect(t.snapshot(SESSION)).toEqual(viewer)
    expect(t.frame(SESSION)).toEqual(frame)
    // A reattach keeps what viewers already have.
    t.start(SESSION)
    expect(t.frame(SESSION)).toEqual(frame)
    // No longer live: no picture.
    t.receive(SESSION, { state: 'stopped', revision: 6 })
    expect(t.frame(SESSION)).toBeUndefined()
    t.stop(SESSION)
    expect(t.frame(SESSION)).toBeUndefined()
  })

  it('says why no desktop can come: a parked session, an offline machine', () => {
    const parked = topic({ machine: false })
    parked.t.start(SESSION)
    expect(parked.sent).toEqual([])
    expect(parked.t.snapshot(SESSION)).toEqual(DESKTOP_NOT_RUNNING)
    const offline = topic({ online: false })
    offline.t.start(SESSION)
    expect(offline.sent).toEqual([])
    expect(offline.t.snapshot(SESSION)).toEqual(DESKTOP_MACHINE_OFFLINE)
  })
})

describe('the desktop home key (POD-7732)', () => {
  it('keys a member id that is no safe folder name by its digest', () => {
    expect(desktopPersonKey('usr_ok-1')).toBe('usr_ok-1')
    expect(desktopPersonKey('a/../b')).toMatch(/^m-[0-9a-f]{40}$/)
  })
})
