import { asMachineId, asSessionId } from '@podium/model'
import type {
  DesktopAction,
  DesktopActionResult,
  DesktopFramePicture,
  TopicWatchMessage,
} from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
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

function service(
  over: { enabled?: boolean; marked?: boolean; live?: boolean; picture?: DesktopFramePicture } = {},
) {
  const run = vi.fn(async (_session: unknown, _action: DesktopAction) => LIVE)
  const svc = new DesktopService({
    enabled: () => over.enabled ?? true,
    isConcertmaster: async () => over.marked ?? true,
    live: (sessionId) =>
      (over.live ?? true) ? { sessionId, machineId: MACHINE, cwd: '/work' } : undefined,
    supports: () => true,
    run,
    picture: () => over.picture,
  })
  return { svc, run }
}

const mayDrive = async () => true
const mayNot = async () => false

describe('DesktopService', () => {
  it("routes the agent's action to its own live session's machine", async () => {
    const { svc, run } = service()
    expect(await svc.agent(SESSION, { kind: 'click', x: 1, y: 2 })).toBe(LIVE)
    expect(run).toHaveBeenCalledWith(
      { sessionId: SESSION, machineId: MACHINE, cwd: '/work' },
      { kind: 'click', x: 1, y: 2 },
    )
  })

  it('keeps take-over and input for the person, and their actions from the agent', async () => {
    const { svc, run } = service()
    await expect(svc.agent(SESSION, { kind: 'takeover', on: true })).rejects.toThrow(
      /for your person/,
    )
    await expect(
      svc.agent(SESSION, { kind: 'input', events: [{ type: 'move', x: 0, y: 0 }] }),
    ).rejects.toThrow(/for your person/)
    await expect(svc.person(SESSION, { kind: 'click', x: 1, y: 1 }, mayDrive)).rejects.toThrow(
      /for the agent/,
    )
    expect(run).not.toHaveBeenCalled()
    await svc.person(SESSION, { kind: 'takeover', on: true }, mayDrive)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("answers anyone but the session's own person as for an unknown session", async () => {
    const { svc, run } = service()
    await expect(svc.person(SESSION, { kind: 'start' }, mayNot)).rejects.toMatchObject({
      kind: 'not-found',
      message: 'unknown session',
    })
    expect(run).not.toHaveBeenCalled()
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

  it("serves the newest picture to the session's own person only, without asking the machine", async () => {
    const picture: DesktopFramePicture = { seq: 3, width: 2, height: 2, png: 'iVBOR' }
    const { svc, run } = service({ picture })
    expect(await svc.frame(SESSION, mayDrive)).toEqual(picture)
    await expect(svc.frame(SESSION, mayNot)).rejects.toMatchObject({ kind: 'not-found' })
    await expect(service({ enabled: false, picture }).svc.frame(SESSION, mayDrive)).rejects.toThrow(
      DESKTOP_NOT_ENABLED,
    )
    expect(await service().svc.frame(SESSION, mayDrive)).toBeUndefined()
    expect(run).not.toHaveBeenCalled()
  })

  it('stops the desktop when the mark is cleared, without asking for the mark', async () => {
    const { svc, run } = service({ marked: false })
    await svc.markCleared(SESSION)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION }), {
      kind: 'stop',
    })
  })
})

describe('DesktopTopic', () => {
  function topic(over: { machine?: boolean; online?: boolean } = {}) {
    const sent: TopicWatchMessage[] = []
    const published: unknown[] = []
    const t = new DesktopTopic({
      machineOf: () => ((over.machine ?? true) ? MACHINE : undefined),
      online: () => over.online ?? true,
      supports: () => true,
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
