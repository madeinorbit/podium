import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
/**
 * VIEWER CATCH-UP FROM THE HOST'S PICTURES — server half (POD-4912, SPEC v4 B2).
 *
 * The host puts pictures of its screen into its own output stream; the server
 * keeps, per session, the latest picture plus the bytes after it. A viewer that
 * missed anything (it attached, the pump dropped a frame to it, a reset picture
 * arrived, the controller changed, it asked for a redraw) is OWED: it gets that
 * picture, then the tail, through a pulled send sequence, and no live bytes
 * until the sequence ends. Only sessions whose last bind said `pictures` owe.
 *
 * ONLY WHILE WATCHED (POD-7760). The daemon sends a session's output only while
 * a device has its terminal attached, so the cache exists only then: a picture
 * that reaches a session nobody watches is not kept (except an ended program's
 * `end` picture), and the cache goes when the last device detaches. A viewer
 * owed with nothing cached makes the server ask for a picture at once, one ask
 * open at a time, with no timer.
 */

import { asSessionId, asUserId, firstAdminMemberId, type Geometry } from '@podium/model'
import type { ServerMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userClientPrincipal } from '../../gateway/client-principal'
import type { ClientConn } from '../../gateway/client-registry'
import { type SendSequenceSource, SequenceBinary } from '../../gateway/ordered-client-send'
import {
  configureWorkspaceRates,
  DEFAULT_WORKSPACE_RATES,
  resetWorkspaceRates,
  WorkspaceRateLimiter,
} from '../../workspace-rates'
import { SessionTerminal } from './terminal'

const SESSION = asSessionId('s-pictures')
const OWNER = asUserId(firstAdminMemberId())
const G80: Geometry = { cols: 80, rows: 24 }

type Pull = SendSequenceSource<ServerMessage>

interface Viewer extends ClientConn {
  sent: ServerMessage[]
  /** Sequences this viewer was handed and has not finished pulling. */
  pending: Pull[]
  /** Every output byte this viewer received, served or live, in order. */
  text(): string
}

const outputText = (m: ServerMessage | SequenceBinary): string | undefined => {
  if (m instanceof SequenceBinary) throw new Error('legacy viewer handed a binary frame')
  return m.type === 'outputFrame' ? Buffer.from(m.data, 'base64').toString('latin1') : undefined
}

/**
 * A legacy (JSON) viewer. `lazy` keeps every sequence it is handed for the test
 * to pull one message at a time; otherwise it drains a sequence the moment it
 * gets it, like an in-process peer.
 */
function viewer(id: string, opts: { lazy?: boolean; dropLive?: boolean } = {}): Viewer {
  const sent: ServerMessage[] = []
  const pending: Pull[] = []
  const v: Viewer = {
    id,
    principal: userClientPrincipal(id, OWNER, 'admin'),
    send: (m) => sent.push(m),
    sendStream: (m, onDrop) => {
      if (opts.dropLive) {
        onDrop?.()
        return false
      }
      sent.push(m)
      return true
    },
    sendSequence: (source) => {
      if (opts.lazy) {
        pending.push(source)
        return new Promise(() => {})
      }
      for (let m = source.next(); m !== undefined; m = source.next()) sent.push(m as ServerMessage)
      return Promise.resolve({ ok: true as const })
    },
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    viewports: new Map(),
    attached: new Set(),
    caps: new Set(),
    wireVersion: CLIENT_WIRE_VERSION,
    transcriptSubs: new Set(),
    visible: true,
    viewVisible: new Set(),
    focused: null,
    viewModes: {},
    sent,
    pending,
    text: () => sent.map((m) => outputText(m) ?? '').join(''),
  }
  return v
}

/** Pull one message from this viewer's oldest sequence; record it as received. */
function pull(v: Viewer): string | undefined {
  const source = v.pending[0]
  if (!source) throw new Error('nothing to pull')
  const m = source.next()
  if (m === undefined) {
    v.pending.shift()
    return undefined
  }
  v.sent.push(m as ServerMessage)
  return outputText(m)
}

function terminal(geometry: Geometry = G80) {
  const toDaemon: ControlMessage[] = []
  const t = new SessionTerminal({
    sessionId: SESSION,
    agentKind: 'claude-code',
    geometry: { ...geometry },
    toDaemon: (m) => toDaemon.push(m),
  })
  return { t, toDaemon }
}

const bytes = (s: string): Buffer => Buffer.from(s, 'latin1')
const picture = (reason: 'reset' | 'cut' | 'end', text: string, g: Geometry = G80) => ({
  reason,
  cols: g.cols,
  rows: g.rows,
  bytes: bytes(text),
})
const redraws = (toDaemon: ControlMessage[]) => toDaemon.filter((m) => m.type === 'redraw')
const attachedOf = (v: Viewer) =>
  v.sent.find((m): m is Extract<ServerMessage, { type: 'attached' }> => m.type === 'attached')
const ASK = { type: 'redraw', sessionId: SESSION, replayRequired: true }

/**
 * A bound pictures session with a device watching it, served its first picture
 * (`<W>`): the state every later picture in these tests arrives in. The watcher
 * is the controller.
 */
function watchedTerminal(geometry: Geometry = G80) {
  const world = terminal(geometry)
  world.t.setPictures(true)
  const watcher = viewer('watcher')
  world.t.attachClient(watcher)
  world.t.acceptPicture(picture('reset', '<W>', geometry))
  world.toDaemon.length = 0
  return { ...world, watcher }
}

describe('picture-only catch-up (SPEC v4 B3, H6 accept)', () => {
  it.each([
    'normal',
    'alternate',
  ] as const)('a session without pictures attaches to live %s bytes only and never asks for a repaint', (mode) => {
    const { t, toDaemon } = terminal()
    t.setPictures(false)
    t.acceptOutput(bytes(`${mode === 'alternate' ? '\x1b[?1049h' : ''}HISTORY`), 1)
    const v = viewer('live')
    t.attachClient(v)
    expect(v.text()).toBe('')
    expect(attachedOf(v)).toMatchObject({ resumed: true, outputSeen: true })
    expect(redraws(toDaemon)).toEqual([])
    t.acceptOutput(bytes('LIVE'), 1)
    expect(v.text()).toBe('LIVE')
  })

  it('an attach before bind waits for it, then asks once and gets exactly picture plus live', () => {
    const { t, toDaemon } = terminal()
    const v = viewer('waiting')
    t.attachClient(v)
    t.acceptOutput(bytes('BEFORE BIND'), 1)
    expect(v.text()).toBe('')
    expect(redraws(toDaemon)).toEqual([])
    t.setPictures(true)
    expect(redraws(toDaemon)).toEqual([ASK])
    t.acceptPicture(picture('reset', '<PICTURE>'))
    t.acceptOutput(bytes('LIVE'), 1)
    expect(v.text()).toBe('<PICTURE>LIVE')
    expect(attachedOf(v)).toMatchObject({ resumed: true })
  })

  it('a bind without pictures releases a waiting viewer to live bytes without repaint', () => {
    const { t, toDaemon } = terminal()
    const v = viewer('waiting')
    t.attachClient(v)
    t.acceptOutput(bytes('BEFORE BIND'), 1)
    t.setPictures(false)
    expect(v.text()).toBe('')
    expect(redraws(toDaemon)).toEqual([])
    t.acceptOutput(bytes('LIVE'), 1)
    expect(v.text()).toBe('LIVE')
  })

  it('disabling pictures releases an owed viewer, and asks nothing more', () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    const v = viewer('owed')
    t.attachClient(v)
    expect(redraws(toDaemon)).toEqual([ASK])
    t.setPictures(false)
    expect(redraws(toDaemon)).toEqual([ASK])
    t.acceptOutput(bytes('LIVE'), 1)
    expect(v.text()).toBe('LIVE')
  })
})

describe('a pictures session serves an owed viewer the picture and the tail', () => {
  it('a second device of a watched session gets the cached picture then the tail, and asks nothing', () => {
    const { t, toDaemon } = watchedTerminal()
    t.acceptOutput(bytes('OLD-1 '), 1)
    t.acceptPicture(picture('cut', '<PIC>'))
    t.acceptOutput(bytes('tail-a '), 1)
    t.acceptOutput(bytes('tail-b'), 1)
    const v = viewer('c1')
    t.attachClient(v)
    expect(attachedOf(v)).toMatchObject({ resumed: true })
    expect(v.text()).toBe('<PIC>tail-a tail-b')
    // The cache serves it: no ask reaches the machine.
    expect(redraws(toDaemon)).toEqual([])
  })

  it('serves a binary viewer binary envelopes through the pulled sequence', async () => {
    const { decodeBinaryEnvelope, PtyOutputBinaryMetadata, CAP_TERMINAL_OUTPUT_BINARY_V1 } =
      await import('@podium/protocol')
    const { t } = watchedTerminal()
    t.acceptPicture(picture('reset', '<PIC>'))
    t.acceptOutput(bytes('after'), 1)
    const frames: Uint8Array[] = []
    const v = viewer('bin')
    v.caps.add(CAP_TERMINAL_OUTPUT_BINARY_V1)
    v.sendBinary = (b) => frames.push(b)
    v.sendBinaryStream = (b) => {
      frames.push(b)
      return true
    }
    v.sendSequence = (source) => {
      for (let m = source.next(); m !== undefined; m = source.next()) {
        if (!(m instanceof SequenceBinary)) throw new Error('binary viewer got JSON output')
        frames.push(m.bytes)
      }
      return Promise.resolve({ ok: true as const })
    }
    t.attachClient(v)
    const decoded = frames.map((f) => decodeBinaryEnvelope(f, PtyOutputBinaryMetadata))
    expect(decoded.map((d) => Buffer.from(d.payload).toString('latin1'))).toEqual([
      '<PIC>',
      'after',
    ])
    expect(decoded.every((d) => d.metadata.epoch === t.epoch)).toBe(true)
    // Monotonic: the picture has its own place in the stream.
    const [pictureFrame, tailFrame] = decoded
    if (!pictureFrame || !tailFrame) throw new Error('expected two frames')
    expect(pictureFrame.metadata.seq).toBeLessThan(tailFrame.metadata.seq)
  })

  it('serves only once the picture is at the session geometry; the report serves it', () => {
    const { t, toDaemon } = watchedTerminal()
    t.acceptPicture(picture('reset', '<BIG>', { cols: 120, rows: 40 }))
    const v = viewer('c1')
    t.attachClient(v)
    expect(v.text()).toBe('')
    // A picture at another size waits for the size report; it is not asked again.
    expect(redraws(toDaemon)).toEqual([])
    t.applyDaemonGeometry({ cols: 120, rows: 40 })
    expect(v.text()).toBe('<BIG>')
  })

  it('an owed viewer gets no live bytes; bytes that arrive mid-serve reach it exactly once', () => {
    const { t } = watchedTerminal()
    t.acceptPicture(picture('reset', '<P>'))
    const v = viewer('c1', { lazy: true })
    t.attachClient(v)
    expect(pull(v)).toBe('<P>')
    t.acceptOutput(bytes('A'), 1)
    // Still owed: the live fan-out skips it, the tail carries it.
    expect(v.text()).toBe('<P>')
    expect(pull(v)).toBe('A')
    t.acceptOutput(bytes('B'), 1)
    expect(pull(v)).toBe('B')
    // The source ends and owed clears in the same call (E5): nothing between.
    expect(pull(v)).toBeUndefined()
    t.acceptOutput(bytes('C'), 1)
    expect(v.text()).toBe('<P>ABC')
  })

  it('a serve in flight reads its tail by offset across a cut', () => {
    const { t } = watchedTerminal()
    t.acceptPicture(picture('reset', '<P1>'))
    const v = viewer('c1', { lazy: true })
    t.attachClient(v)
    expect(pull(v)).toBe('<P1>')
    t.acceptOutput(bytes('A'), 1)
    t.acceptPicture(picture('cut', '<P2>'))
    t.acceptOutput(bytes('B'), 1)
    // Not the cut: the rest of this serve's own tail, from where it was.
    while (v.pending.length > 0) pull(v)
    expect(v.text()).toBe('<P1>AB')
    t.acceptOutput(bytes('C'), 1)
    expect(v.text()).toBe('<P1>ABC')
  })
})

describe('what makes a viewer owed', () => {
  it('a reset picture owes every viewer; a cut owes none', () => {
    const { t } = watchedTerminal()
    t.acceptPicture(picture('reset', '<P1>'))
    const a = viewer('a')
    const b = viewer('b')
    t.attachClient(a)
    t.attachClient(b)
    t.acceptOutput(bytes('x'), 1)
    t.acceptPicture(picture('cut', '<CUT>'))
    t.acceptOutput(bytes('y'), 1)
    expect(a.text()).toBe('<P1>xy')
    expect(b.text()).toBe('<P1>xy')
    t.acceptPicture(picture('reset', '<P2>'))
    expect(a.text()).toBe('<P1>xy<P2>')
    expect(b.text()).toBe('<P1>xy<P2>')
  })

  it('a dropped lossy frame owes that viewer only, and catches it up exactly once', () => {
    const { t } = watchedTerminal()
    t.acceptPicture(picture('reset', '<P>'))
    const steady = viewer('steady')
    const slow = viewer('slow')
    t.attachClient(steady)
    t.attachClient(slow)
    let dropNext = true
    slow.sendStream = (m, onDrop) => {
      if (dropNext) {
        dropNext = false
        onDrop?.()
        return false
      }
      slow.sent.push(m)
      return true
    }
    t.acceptOutput(bytes('lost'), 1)
    // The drop owed it, and it was served at once: the picture, then the tail,
    // which holds the very bytes it lost.
    expect(slow.text()).toBe('<P><P>lost')
    t.acceptOutput(bytes('+'), 1)
    expect(slow.text()).toBe('<P><P>lost+')
    expect(steady.text()).toBe('<P>lost+')
  })

  it('a controller change owes every viewer', () => {
    const { t } = watchedTerminal()
    t.acceptPicture(picture('reset', '<P>'))
    const a = viewer('a')
    const b = viewer('b')
    t.attachClient(a)
    t.attachClient(b)
    const epoch = t.epoch
    t.requestControl('b')
    expect(t.epoch).toBe(epoch + 1)
    expect(a.text()).toBe('<P><P>')
    expect(b.text()).toBe('<P><P>')
  })

  it("a spectator's redraw re-owes it and asks for a picture only; the controller's sends Ctrl-L too", () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    const ctl = viewer('ctl')
    const spec = viewer('spec')
    t.attachClient(ctl)
    t.acceptPicture(picture('reset', '<P>'))
    t.attachClient(spec)
    expect(t.controllerId).toBe('ctl')
    toDaemon.length = 0
    t.redrawRequest('spec')
    expect(spec.text()).toBe('<P><P>')
    expect(ctl.text()).toBe('<P>')
    // A person's redraw always asks for a fresh picture; a spectator's never reaches the program.
    expect(redraws(toDaemon)).toEqual([ASK])
    t.redrawRequest('ctl')
    expect(ctl.text()).toBe('<P><P>')
    expect(redraws(toDaemon)).toEqual([
      ASK,
      { type: 'redraw', sessionId: SESSION, replayRequired: true, hard: true },
    ])
  })

  it("a spectator's redraw on a session without pictures does not reach the daemon either", () => {
    const { t, toDaemon } = terminal()
    t.setPictures(false)
    const ctl = viewer('ctl')
    const spec = viewer('spec')
    t.attachClient(ctl)
    t.attachClient(spec)
    toDaemon.length = 0
    t.redrawRequest('spec')
    expect(redraws(toDaemon)).toEqual([])
    t.redrawRequest('ctl')
    expect(redraws(toDaemon)).toEqual([{ type: 'redraw', sessionId: SESSION, hard: true }])
  })
})

describe('sessions without pictures, and the first bind', () => {
  it('a bind without pictures releases owed viewers to live bytes only', () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    const v = viewer('c1')
    t.attachClient(v)
    expect(v.text()).toBe('')
    t.setPictures(false)
    expect(redraws(toDaemon)).toEqual([ASK])
    t.acceptOutput(bytes('live'), 1)
    expect(v.text()).toBe('live')
  })

  it('an attach waits for the first bind and its reset picture', () => {
    const { t, toDaemon } = terminal()
    const v = viewer('c1')
    t.attachClient(v)
    t.setPictures(true)
    expect(redraws(toDaemon)).toEqual([ASK])
    t.acceptPicture(picture('reset', '<P>'))
    expect(v.text()).toBe('<P>')
  })

  it('a session without pictures never owes and never caches', () => {
    const { t } = terminal()
    t.setPictures(false)
    t.acceptOutput(bytes('shell line\r\n'), 1)
    const v = viewer('c1')
    t.attachClient(v)
    expect(attachedOf(v)?.resumed).toBe(true)
    expect(v.text()).toBe('')
  })
})

describe('bounds: the tail cap, the detach, no timer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('past max(256 KiB, 2x the picture) the cache is dropped; a serve that lost its tail is re-owed', () => {
    const { t, toDaemon } = watchedTerminal()
    t.acceptPicture(picture('reset', '<P1>'))
    const v = viewer('c1', { lazy: true })
    t.attachClient(v)
    expect(pull(v)).toBe('<P1>')
    t.acceptOutput(Buffer.alloc(200 * 1024, 0x61), 1)
    t.acceptOutput(Buffer.alloc(100 * 1024, 0x62), 1)
    // The tail passed 256 KiB: the cache is gone and so is this serve's tail.
    expect(pull(v)).toBeUndefined()
    const fresh = viewer('c2')
    t.attachClient(fresh)
    expect(fresh.text()).toBe('')
    // Nothing is cached any more: the server asked for a fresh picture, once.
    expect(redraws(toDaemon)).toEqual([ASK])
    // Still owed, both of them: the next reset picture serves them.
    t.acceptPicture(picture('reset', '<P2>'))
    for (const pending = v.pending; pending.length > 0; ) pull(v)
    expect(v.text().endsWith('<P2>')).toBe(true)
    expect(fresh.text()).toBe('<P2>')
  })

  it('the cap is twice a large picture', () => {
    const { t } = watchedTerminal()
    const big = 'P'.repeat(300 * 1024)
    t.acceptPicture(picture('reset', big))
    t.acceptOutput(Buffer.alloc(400 * 1024, 0x61), 1)
    const v = viewer('c1')
    t.attachClient(v)
    expect(v.text().length).toBe(big.length + 400 * 1024)
  })

  it('a viewer owed with nothing to serve asks at once, once, and never again on a timer', () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    const v = viewer('c1')
    t.attachClient(v)
    expect(redraws(toDaemon)).toEqual([ASK])
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(10_000)
    expect(redraws(toDaemon)).toEqual([ASK])
    t.acceptPicture(picture('reset', '<P>'))
    expect(v.text()).toBe('<P>')
    vi.advanceTimersByTime(5000)
    expect(redraws(toDaemon)).toHaveLength(1)
  })

  it('a link detach drops a live session’s cache but keeps an exited session’s', () => {
    const live = watchedTerminal()
    live.t.acceptPicture(picture('reset', '<LIVE>'))
    live.t.linkDetached()
    const a = viewer('a')
    live.t.attachClient(a)
    expect(a.text()).not.toContain('<LIVE>')
    // Until a daemon binds again the viewer waits; nothing asks a daemon that is gone.
    vi.advanceTimersByTime(5000)
    expect(redraws(live.toDaemon)).toEqual([])

    const exited = watchedTerminal()
    exited.t.acceptPicture(picture('reset', '<LAST>'))
    exited.t.stopOutput()
    exited.t.detachClient('watcher')
    exited.t.linkDetached()
    const b = viewer('b')
    exited.t.attachClient(b)
    expect(b.text()).toBe('<LAST>')
  })
})

describe('only watchers: one ask, no timer, the cache only while watched (POD-7760)', () => {
  it('three devices attaching to an unwatched session in one tick cause one ask', () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    const devices = [viewer('a'), viewer('b'), viewer('c')]
    for (const device of devices) t.attachClient(device)
    expect(redraws(toDaemon)).toEqual([ASK])
    t.acceptPicture(picture('reset', '<P>'))
    for (const device of devices) expect(device.text()).toBe('<P>')
  })

  it('a picture closes the ask: a viewer owed again with nothing cached asks again', () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    const a = viewer('a')
    t.attachClient(a)
    t.acceptPicture(picture('reset', '<P1>'))
    // The cap takes the picture: a new device is owed with nothing to serve.
    t.acceptOutput(Buffer.alloc(300 * 1024, 0x61), 1)
    t.attachClient(viewer('b'))
    expect(redraws(toDaemon)).toEqual([ASK, ASK])
  })

  it.each([
    ['a bind', (t: SessionTerminal) => t.setPictures(true)],
    ['a birth', (t: SessionTerminal) => t.setPictures(true)],
    [
      'a change of pictures',
      (t: SessionTerminal) => {
        t.setPictures(false)
        t.setPictures(true)
      },
    ],
    [
      'the loss of the link',
      (t: SessionTerminal) => {
        t.linkDetached()
        t.setPictures(true)
      },
    ],
  ] as const)('%s closes an unanswered ask, and the next terminal is asked once', (_name, reopen) => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    const a = viewer('a')
    t.attachClient(a)
    expect(redraws(toDaemon)).toEqual([ASK])
    // The daemon could not answer (no terminal yet, or not watched there).
    t.attachClient(viewer('b'))
    expect(redraws(toDaemon)).toEqual([ASK])
    reopen(t)
    expect(redraws(toDaemon)).toEqual([ASK, ASK])
    t.acceptPicture(picture('reset', '<NEW>'))
    expect(a.text()).toBe('<NEW>')
  })

  it("a person's redraw asks even while an ask is open", () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    t.attachClient(viewer('ctl'))
    expect(redraws(toDaemon)).toEqual([ASK])
    t.redrawRequest('ctl')
    expect(redraws(toDaemon)).toEqual([
      ASK,
      { type: 'redraw', sessionId: SESSION, replayRequired: true, hard: true },
    ])
  })

  it('the cache goes when the last device detaches; a later device never gets the old picture', () => {
    const { t, toDaemon, watcher } = watchedTerminal()
    t.acceptOutput(bytes('before'), 1)
    const second = viewer('second')
    t.attachClient(second)
    t.detachClient(second.id)
    // One device still watches: the cache stays.
    t.attachClient(viewer('third'))
    expect(redraws(toDaemon)).toEqual([])
    t.detachClient('third')
    t.detachClient(watcher.id)
    // Output in flight when the last device left is not kept either.
    t.acceptOutput(bytes('printed while nobody watched'), 1)
    // A late answer to an ask reaching an unwatched session is not kept.
    t.acceptPicture(picture('reset', '<STALE>'))
    const late = viewer('late')
    t.attachClient(late)
    expect(late.text()).toBe('')
    expect(redraws(toDaemon)).toEqual([ASK])
    t.acceptPicture(picture('reset', '<NOW: printed while nobody watched>'))
    t.acceptOutput(bytes(' live'), 1)
    expect(late.text()).toBe('<NOW: printed while nobody watched> live')
  })

  it('the last device leaving closes an open ask: the next device asks again', () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    t.attachClient(viewer('a'))
    t.detachClient('a')
    t.attachClient(viewer('b'))
    expect(redraws(toDaemon)).toEqual([ASK, ASK])
  })

  it('link back: devices that stayed attached are owed at the bind and served one fresh picture', () => {
    const { t, toDaemon, watcher } = watchedTerminal()
    const other = viewer('other')
    t.attachClient(other)
    t.acceptOutput(bytes('before the drop'), 1)
    t.linkDetached()
    expect(redraws(toDaemon)).toEqual([])
    // The daemon comes back and binds the session.
    t.setPictures(true)
    t.bind(G80)
    expect(redraws(toDaemon)).toEqual([ASK])
    watcher.sent.length = 0
    other.sent.length = 0
    t.acceptPicture(picture('reset', '<FRESH>'))
    t.acceptOutput(bytes('+live'), 1)
    expect(watcher.text()).toBe('<FRESH>+live')
    expect(other.text()).toBe('<FRESH>+live')
  })

  it('an ended program’s last screen is served later when a cache existed at the end', () => {
    const { t, toDaemon, watcher } = watchedTerminal()
    t.acceptOutput(bytes(' bye'), 1)
    t.stopOutput()
    t.detachClient(watcher.id)
    const later = viewer('later')
    t.attachClient(later)
    expect(later.text()).toBe('<W> bye')
    expect(redraws(toDaemon)).toEqual([])
  })

  it('an unwatched end: the end picture is kept and served to a later device; nothing asks', () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    // Not kept: a reset or cut of a session nobody watches.
    t.acceptPicture(picture('cut', '<CUT>'))
    t.acceptPicture(picture('end', '<LAST SCREEN>'))
    t.stopOutput()
    const later = viewer('later')
    t.attachClient(later)
    expect(later.text()).toBe('<LAST SCREEN>')
    expect(redraws(toDaemon)).toEqual([])
  })

  it('an end with no last screen: the attach answer, no picture, and no ask', () => {
    const { t, toDaemon } = terminal()
    t.setPictures(true)
    t.stopOutput()
    const later = viewer('later')
    t.attachClient(later)
    expect(attachedOf(later)).toBeDefined()
    expect(later.text()).toBe('')
    expect(redraws(toDaemon)).toEqual([])
  })

  it('a session without a screen host: live output from the attach on, no picture, no ask', () => {
    const { t, toDaemon } = terminal()
    t.setPictures(false)
    t.acceptOutput(bytes('unseen'), 1)
    const v = viewer('v')
    t.attachClient(v)
    t.acceptOutput(bytes('seen'), 1)
    expect(v.text()).toBe('seen')
    expect(redraws(toDaemon)).toEqual([])
  })

  it('machine offline: a device that attaches gets the attach answer, no picture, no output, and nothing is asked', () => {
    const { t, toDaemon, watcher } = watchedTerminal()
    t.detachClient(watcher.id)
    t.linkDetached()
    const v = viewer('offline')
    t.attachClient(v)
    expect(attachedOf(v)).toMatchObject({ resumed: true })
    expect(v.text()).toBe('')
    expect(v.sent.filter((m) => m.type === 'outputFrame')).toEqual([])
    expect(redraws(toDaemon)).toEqual([])
  })
})

describe("over the workspace's terminal output rate (POD-8459)", () => {
  afterEach(() => resetWorkspaceRates())

  it('a frame past the rate is not sent live; the viewer is owed the latest screen instead', () => {
    let now = 0
    // 4 bytes a second: a burst of 16.
    const limiter = new WorkspaceRateLimiter({
      rates: { ...DEFAULT_WORKSPACE_RATES, terminalOutputBytes: 4 },
      now: () => now,
    })
    configureWorkspaceRates(limiter)
    const { t, watcher } = watchedTerminal()
    t.acceptOutput(bytes('0123456789'), 1)
    expect(watcher.text()).toBe('<W>0123456789')
    // Over: not sent live. Owed, it is served the picture and the tail at once: latest wins.
    t.acceptOutput(bytes('ABCDEFGHIJ'), 1)
    expect(watcher.text()).toBe('<W>0123456789<W>0123456789ABCDEFGHIJ')
    expect(limiter.refused.terminalOutputBytes).toBe(1)
    // Once the bucket refilled, live bytes flow again.
    now = 10_000
    t.acceptOutput(bytes('+'), 1)
    expect(watcher.text()).toBe('<W>0123456789<W>0123456789ABCDEFGHIJ+')
  })
})
