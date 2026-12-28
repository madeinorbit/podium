/**
 * THE HOST'S PICTURES ON THE DAEMON'S ITEM PATH (POD-4912, SPEC v4 B2).
 *
 * A picture travels in order with DATA from the host connection to the output
 * scheduler, and skips every per-frame side effect (N5): frame counting, the
 * first-output marker, observers and the session screen. The
 * only exception is the SEED: the first reset picture after attaching at the
 * tail rebuilds the session screen. The bind says `pictures` when the server
 * accepted terminal.picture.v1. A redraw on such a session is a picture
 * request (plus Ctrl-L when hard); an old server keeps today's redraw
 * branches.
 *
 * ONE SIDE ASKS: THE SERVER (POD-7760). A bind asks the host for no picture
 * for the server; only the seed of a Terminal attached at the tail, while
 * nobody watches, so it never crosses the link. A redraw's ask is answered only
 * for a watched session.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId, type SessionId } from '@podium/model'
import type { AgentFrame, AgentPicture, DurableAttachment } from '@podium/process/screen'
import type { DaemonPtyOutputBatch } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { OutputScheduler } from '../output-scheduler'
import { testSessions } from '../session/testing.js'
import { sessionScreenFor, trackSessionSize } from '../session-screens'
import { memoryMarkers, SessionAccessStore } from './access'
import type { DaemonContext } from './context'
import { relayClientFrame, sendBind, sessionHandlers, wireBridge } from './session'

const SESSION = asSessionId('33333333-3333-4333-8333-333333333333')

/** A host attachment the test drives: DATA and pictures, in one ordered stream. */
function hostAttachment(opts: { screen: boolean; atTail: boolean }) {
  const frames = new Set<(f: AgentFrame) => void>()
  const pictures = new Set<(p: AgentPicture) => void>()
  const exits = new Set<(code: number) => void>()
  const log: string[] = []
  let seq = 0
  const attachment = {
    pid: 99,
    attachedAtTail: opts.atTail,
    onFrame: (cb: (f: AgentFrame) => void) => {
      frames.add(cb)
      return () => frames.delete(cb)
    },
    onPicture: (cb: (p: AgentPicture) => void) => {
      pictures.add(cb)
      return () => pictures.delete(cb)
    },
    onTitle: () => () => {},
    onExit: (cb: (code: number) => void) => {
      exits.add(cb)
      return () => exits.delete(cb)
    },
    write: vi.fn(),
    writeBytes: vi.fn(),
    resize: vi.fn(),
    size: () => ({ cols: 80, rows: 24 }),
    onSize: () => () => {},
    keepsScreen: () => opts.screen,
    requestPicture: vi.fn(() => {
      log.push('request')
      return opts.screen
    }),
    replay: vi.fn(async () => {}),
    dispose: vi.fn(),
  }
  return {
    attachment: attachment as unknown as DurableAttachment,
    raw: attachment,
    log,
    data(text: string) {
      const frame = { seq: seq++, data: Buffer.from(text, 'latin1') }
      for (const cb of [...frames]) cb(frame)
    },
    picture(reason: AgentPicture['reason'], text: string) {
      const p = { reason, cols: 80, rows: 24, bytes: Buffer.from(text, 'latin1') }
      for (const cb of [...pictures]) cb(p)
    },
    exit(code: number) {
      for (const cb of [...exits]) cb(code)
    },
  }
}

function world(opts: { accepted: boolean; watched?: boolean }) {
  const order: string[] = []
  const sent: DaemonMessage[] = []
  const scheduled: string[] = []
  const observed: string[] = []
  const watched = new Set<SessionId>(opts.watched ? [SESSION] : [])
  const ctx = {
    sessions: testSessions(),
    picturesAccepted: () => opts.accepted,
    send: (m: DaemonMessage) => {
      sent.push(m)
      order.push(m.type)
    },
    outputScheduler: {
      enqueue: (_id: unknown, data: Uint8Array) =>
        scheduled.push(`data:${Buffer.from(data).toString('latin1')}`),
      enqueuePicture: (_id: unknown, p: AgentPicture) =>
        scheduled.push(`picture:${p.reason}:${Buffer.from(p.bytes).toString('latin1')}`),
      isWatched: (id: SessionId) => watched.has(id),
      flushNow: vi.fn(),
      remove: vi.fn(),
      setPriority: vi.fn(),
      priorityOf: () => 1,
    },
    observers: {
      onFrame: (_id: unknown, data: Uint8Array) =>
        observed.push(Buffer.from(data).toString('latin1')),
      onResize: () => {},
      clearSession: () => {},
    },
    sessionCwdTracker: { clear: () => {} },
    access: new SessionAccessStore({ markers: memoryMarkers() }),
  } as unknown as DaemonContext
  return { ctx, sent, order, scheduled, observed, watched }
}

/**
 * The daemon over the REAL scheduler: `crossed` is what reaches the link. The
 * host answers a picture request at once with a reset, as a screen host does.
 */
function linkWorld() {
  const crossed: DaemonPtyOutputBatch[] = []
  const sent: DaemonMessage[] = []
  const outputScheduler = new OutputScheduler({
    flush: (batch) => crossed.push(batch),
    scheduleImmediate: (fn) => fn(),
  })
  const ctx = {
    sessions: testSessions(),
    picturesAccepted: () => true,
    send: (m: DaemonMessage) => sent.push(m),
    outputScheduler,
    observers: { onFrame: () => {}, onResize: () => {}, clearSession: () => {} },
    sessionCwdTracker: { clear: () => {} },
    access: new SessionAccessStore({ markers: memoryMarkers() }),
  } as unknown as DaemonContext
  return { ctx, crossed, sent, outputScheduler }
}

function answeringHost(atTail: boolean) {
  const host = hostAttachment({ screen: true, atTail })
  host.raw.requestPicture.mockImplementation(() => {
    host.picture('reset', '\x1bc\x1b[HPICTURE')
    return true
  })
  return host
}

async function screenText(ctx: DaemonContext): Promise<string> {
  const screen = sessionScreenFor(ctx, SESSION)?.screen
  await screen?.flush()
  return (screen?.lines(false) ?? []).join('\n')
}

describe('the item path', () => {
  it('a picture reaches the scheduler in order with DATA and skips every per-frame side effect', async () => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: true, atTail: false })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    host.data('one ')
    host.picture('cut', 'CUTPICTURE')
    host.data('two')
    expect(w.scheduled).toEqual(['data:one ', 'picture:cut:CUTPICTURE', 'data:two'])
    // Observers saw the bytes only.
    expect(w.observed).toEqual(['one ', 'two'])
    expect(await screenText(w.ctx)).not.toContain('CUTPICTURE')
  })

  it('the first reset picture after attaching at the tail seeds the screen; later ones do not', async () => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: true, atTail: true })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    host.data('gap')
    // A cut is not a seed: only a reset answers the request the bind makes.
    host.picture('cut', '\x1bcNOT-A-SEED')
    host.picture('reset', '\x1bc\x1b[HSEEDED SCREEN')
    host.data(' then live')
    host.picture('reset', '\x1bc\x1b[HSECOND RESET')
    expect(await screenText(w.ctx)).toContain('SEEDED SCREEN then live')
    expect(await screenText(w.ctx)).not.toContain('SECOND RESET')
    expect(w.observed).toEqual(['gap', ' then live'])
  })

  it('an attachment that did not start at the tail is never seeded', async () => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: true, atTail: false })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    host.data('from the start')
    host.picture('reset', '\x1bc\x1b[HPICTURE')
    expect(await screenText(w.ctx)).toContain('from the start')
    expect(await screenText(w.ctx)).not.toContain('PICTURE')
  })
})

describe('a program that ends right after its start (POD-9360)', () => {
  const run = async (output: string) => {
    const w = world({ accepted: true })
    const failed: (string | undefined)[] = []
    Object.assign(w.ctx, {
      settingsDir: mkdtempSync(join(tmpdir(), 'pod9360-end-')),
      heldSessions: {
        failsItsStart: () => true,
        startFailed: (_id: unknown, _code: number, words: string | undefined) => {
          expect(w.order).not.toContain('agentExit')
          failed.push(words)
        },
      },
    })
    const host = hostAttachment({ screen: true, atTail: false })
    wireBridge(w.ctx, SESSION, host.attachment, 'codex', 'label')
    trackSessionSize(w.ctx, SESSION, 80, 24)
    host.data(output)
    host.exit(1)
    await vi.waitFor(() => expect(w.order).toContain('agentExit'))
    expect(sessionScreenFor(w.ctx, SESSION)).toBeUndefined()
    return failed
  }

  it('its last error is read off the screen, whole, before the exit goes out', async () => {
    // As Codex 0.180.0 ends: out of its full-screen view, one line longer than the terminal.
    const reason =
      'Error: account/read failed: account/read failed: workspace routing discovery unauthorized (401) (code -32603)'
    expect(
      await run(`WARNING: a setting\r\n\x1b[?1049h\x1b[HAsk anything\x1b[?1049l${reason}\r\n`),
    ).toEqual([reason])
  })

  it('what its full-screen view shows is not taken for a reason', async () => {
    expect(await run('\x1b[?1049h\x1b[HAsk anything')).toEqual([undefined])
  })
})

describe('bind and request', () => {
  const facts = { sessionId: SESSION, cmd: 'claude', cwd: '/w', agentKind: 'claude-code' as const }

  it('a bind of an unwatched session at the tail asks only for its own seed, after the bind', () => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: true, atTail: true })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    w.order.length = 0
    host.log.length = 0
    const mark = w.order
    host.raw.requestPicture.mockImplementation(() => {
      mark.push('request')
      return true
    })
    sendBind(w.ctx, facts)
    expect(w.sent.at(-1)).toMatchObject({ type: 'bind', pictures: true })
    expect(w.order).toEqual(['bind', 'request'])
  })

  it('a bind asks for nothing when the Terminal did not attach at the tail, or a device watches', () => {
    const fresh = world({ accepted: true })
    const born = hostAttachment({ screen: true, atTail: false })
    wireBridge(fresh.ctx, SESSION, born.attachment, 'claude-code', 'label')
    sendBind(fresh.ctx, facts)
    expect(born.raw.requestPicture).not.toHaveBeenCalled()

    const watched = world({ accepted: true, watched: true })
    const adopted = hostAttachment({ screen: true, atTail: true })
    wireBridge(watched.ctx, SESSION, adopted.attachment, 'claude-code', 'label')
    sendBind(watched.ctx, facts)
    // The server's ask, which follows the bind, brings the reset that seeds it.
    expect(adopted.raw.requestPicture).not.toHaveBeenCalled()
  })

  it('a bind sends no picture by itself: the seed is dropped on the link and still seeds the screen', async () => {
    const w = linkWorld()
    const host = answeringHost(true)
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    sendBind(w.ctx, facts)
    expect(host.raw.requestPicture).toHaveBeenCalledOnce()
    expect(w.crossed).toEqual([])
    expect(await screenText(w.ctx)).toContain('PICTURE')
  })

  it('after a connect with 20 held sessions and no device attached, no picture crosses the link', () => {
    const w = linkWorld()
    const hosts = Array.from({ length: 20 }, (_, i) => {
      const id = asSessionId(`33333333-3333-4333-8333-${String(i).padStart(12, '0')}`)
      const host = answeringHost(true)
      wireBridge(w.ctx, id, host.attachment, 'claude-code', `label-${i}`)
      sendBind(w.ctx, { ...facts, sessionId: id })
      host.data('printing while nobody watches')
      host.picture('cut', 'CUT')
      return host
    })
    expect(hosts.every((h) => h.raw.requestPicture.mock.calls.length === 1)).toBe(true)
    expect(w.sent.filter((m) => m.type === 'bind')).toHaveLength(20)
    expect(w.crossed).toEqual([])
  })

  it('an old server gets a bind without pictures and no request', () => {
    const w = world({ accepted: false })
    const host = hostAttachment({ screen: true, atTail: true })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    sendBind(w.ctx, facts)
    expect(w.sent.at(-1)).toMatchObject({ type: 'bind' })
    expect(w.sent.at(-1)).not.toHaveProperty('pictures')
    expect(host.raw.requestPicture).not.toHaveBeenCalled()
  })

  it('a C host binds without pictures and is never asked', () => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: false, atTail: true })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    sendBind(w.ctx, facts)
    expect(w.sent.at(-1)).not.toHaveProperty('pictures')
    expect(host.raw.requestPicture).not.toHaveBeenCalled()
  })

  it('the birth report says pictures on a picture link', () => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: true, atTail: true })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    expect(w.sent.find((m) => m.type === 'geometryApplied')).toMatchObject({
      birth: true,
      pictures: true,
    })
  })
})

describe('a redraw on a picture session', () => {
  it.each([
    'normal',
    'alternate',
  ] as const)('a C host on a picture-capable link gets no %s replay or snapshot', async (mode) => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: false, atTail: true })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    host.data(`${mode === 'alternate' ? '\x1b[?1049h' : ''}OLD SCREEN`)
    await sessionScreenFor(w.ctx, SESSION)?.screen.flush()
    w.scheduled.length = 0
    sessionHandlers.redraw(w.ctx, { type: 'redraw', sessionId: SESSION, replayRequired: true })
    expect(w.scheduled).toEqual([])
    expect(host.raw.replay).not.toHaveBeenCalled()
    expect(host.raw.requestPicture).not.toHaveBeenCalled()
    host.data('live')
    expect(w.scheduled).toEqual(['data:live'])
  })

  it('a C host still accepts the user Ctrl-L without replaying on a picture-capable link', () => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: false, atTail: true })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    sessionHandlers.redraw(w.ctx, {
      type: 'redraw',
      sessionId: SESSION,
      replayRequired: true,
      hard: true,
    })
    expect(host.raw.writeBytes).toHaveBeenCalledOnce()
    expect([...(host.raw.writeBytes.mock.calls[0]?.[0] as Uint8Array)]).toEqual([0x0c])
    expect(host.raw.replay).not.toHaveBeenCalled()
    expect(w.scheduled).toEqual([])
  })

  it('replayRequired asks the host for a picture instead of a snapshot or ring replay', () => {
    const w = world({ accepted: true, watched: true })
    const host = hostAttachment({ screen: true, atTail: false })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    host.data('\x1b[?1049h\x1b[HALT SCREEN')
    w.scheduled.length = 0
    sessionHandlers.redraw(w.ctx, { type: 'redraw', sessionId: SESSION, replayRequired: true })
    expect(host.raw.requestPicture).toHaveBeenCalledOnce()
    expect(w.scheduled).toEqual([])
    expect(host.raw.replay).not.toHaveBeenCalled()
    expect(host.raw.writeBytes).not.toHaveBeenCalled()
  })

  it('hard sends exactly one Ctrl-L and asks for nothing else', () => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: true, atTail: false })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    sessionHandlers.redraw(w.ctx, { type: 'redraw', sessionId: SESSION, hard: true })
    expect(host.raw.writeBytes).toHaveBeenCalledOnce()
    expect([...(host.raw.writeBytes.mock.calls[0]?.[0] as Uint8Array)]).toEqual([0x0c])
    expect(host.raw.requestPicture).not.toHaveBeenCalled()
  })

  it('Windows hard redraw paints from a picture without clearing the console or resizing', () => {
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const w = world({ accepted: true, watched: true })
      const host = hostAttachment({ screen: true, atTail: false })
      wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
      sessionHandlers.redraw(w.ctx, { type: 'redraw', sessionId: SESSION, hard: true })
      expect(host.raw.requestPicture).toHaveBeenCalledOnce()
      expect(host.raw.writeBytes).not.toHaveBeenCalled()
      expect(host.raw.resize).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    }
  })

  it('an ask for a session nobody watches asks the host for nothing (POD-7760)', () => {
    const w = world({ accepted: true })
    const host = hostAttachment({ screen: true, atTail: false })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    sessionHandlers.redraw(w.ctx, { type: 'redraw', sessionId: SESSION, replayRequired: true })
    expect(host.raw.requestPicture).not.toHaveBeenCalled()
    expect(w.scheduled).toEqual([])
  })

  it('an ask for a session with no terminal yet does nothing', () => {
    const w = world({ accepted: true, watched: true })
    sessionHandlers.redraw(w.ctx, { type: 'redraw', sessionId: SESSION, replayRequired: true })
    expect(w.scheduled).toEqual([])
    expect(w.sent).toEqual([])
  })

  it('an old server keeps the snapshot branch', async () => {
    const w = world({ accepted: false })
    const host = hostAttachment({ screen: true, atTail: false })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    host.data('\x1b[?1049h\x1b[HALT SCREEN')
    await sessionScreenFor(w.ctx, SESSION)?.screen.flush()
    w.scheduled.length = 0
    sessionHandlers.redraw(w.ctx, { type: 'redraw', sessionId: SESSION, replayRequired: true })
    expect(host.raw.requestPicture).not.toHaveBeenCalled()
    expect(w.scheduled.join('')).toContain('ALT SCREEN')
  })
})

describe('an end nobody watches', () => {
  it('sends its end and no picture (POD-9264)', async () => {
    const w = world({ accepted: true })
    Object.assign(w.ctx, {
      backend: 'host',
      durable: { has: async () => false },
      settingsDir: mkdtempSync(join(tmpdir(), 'pod9264-end-')),
      portableStateFence: { runSync: (fn: () => void) => fn() },
    })
    const host = hostAttachment({ screen: true, atTail: false })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    host.data('\x1b[HLAST WORDS')
    w.order.length = 0
    host.exit(0)
    await vi.waitFor(() => expect(w.order).toEqual(['agentExit']))
    expect(w.scheduled).toEqual(['data:\x1b[HLAST WORDS'])
    expect(sessionScreenFor(w.ctx, SESSION)).toBeUndefined()
  })
})

describe("an unwatched session's output (POD-7760)", () => {
  function recordingWorld() {
    const w = linkWorld()
    const observed: number[] = []
    const active: number[] = []
    const ctx = Object.assign(w.ctx, {
      observers: {
        onFrame: (_id: unknown, data: Uint8Array) => observed.push(data.byteLength),
        onResize: () => {},
        clearSession: () => {},
      },
      activity: { output: () => active.push(1), terminalEnded: () => {} },
    }) as DaemonContext
    return { ...w, ctx, observed, active }
  }

  it('10,000 frames of a headed session nobody watches cross nothing; the screen, observers and activity see each one', async () => {
    const w = recordingWorld()
    const host = hostAttachment({ screen: true, atTail: false })
    wireBridge(w.ctx, SESSION, host.attachment, 'claude-code', 'label')
    for (let i = 0; i < 10_000; i++) host.data(i === 9_999 ? '\r\nLAST\r\n' : 'x')
    expect(w.crossed).toEqual([])
    expect(w.observed).toHaveLength(10_000)
    expect(w.active).toHaveLength(10_000)
    expect(await screenText(w.ctx)).toContain('LAST')
  })

  it("a client terminal's frames port follows the same rule: watched sends, unwatched drops, its model sees all", async () => {
    const w = recordingWorld()
    relayClientFrame(w.ctx, SESSION, Buffer.from('before '))
    expect(w.crossed).toEqual([])
    w.outputScheduler.setPriority(SESSION, 1, true)
    relayClientFrame(w.ctx, SESSION, Buffer.from('watched '))
    expect(w.crossed.map((b) => Buffer.from(b.bytes).toString())).toEqual(['watched '])
    // Held at tier 2, then the last device goes: the held output is dropped.
    w.outputScheduler.setPriority(SESSION, 2, true)
    relayClientFrame(w.ctx, SESSION, Buffer.from('held '))
    w.outputScheduler.setPriority(SESSION, 2, false)
    relayClientFrame(w.ctx, SESSION, Buffer.from('after'))
    expect(w.crossed).toHaveLength(1)
    expect(w.active).toHaveLength(4)
    expect(await screenText(w.ctx)).toContain('before watched held after')
  })
})
