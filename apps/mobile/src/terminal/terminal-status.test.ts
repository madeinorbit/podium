import { describe, expect, it } from 'vitest'
import { terminalControlView } from './terminal-control'
import { terminalStatusLine } from './terminal-status'

/**
 * The shared pane decisions both renderers speak — the react-native-web pane
 * and the native pane's DOM component. The WORDS are pinned exactly because
 * terminal-pane.test.tsx (web) and the webview page both query/render them;
 * a drifted sentence would pass one surface and lie on the other.
 */
describe('terminalStatusLine', () => {
  const base = { connected: true, spawnPending: false, ready: true, outputSeen: true }

  it('walks the four waits in precedence order', () => {
    expect(terminalStatusLine({ ...base, connected: false })).toBe('Connecting terminal…')
    // The spawn wait outranks the attach wait: the create path waits on the
    // SERVER, and "Attaching" would name a step that has not begun (POD-1613).
    expect(
      terminalStatusLine({ ...base, spawnPending: true, ready: false, outputSeen: false }),
    ).toBe('Starting agent…')
    expect(terminalStatusLine({ ...base, ready: false, outputSeen: false })).toBe(
      'Attaching terminal…',
    )
    // The child's wait, from the server's durable output counter (POD-393).
    expect(terminalStatusLine({ ...base, outputSeen: false })).toBe('Attached — no output yet…')
  })

  it('says nothing once the terminal itself is the affordance', () => {
    expect(terminalStatusLine(base)).toBeNull()
  })

  it('names an offline machine first, before any of the four waits (POD-7760)', () => {
    const offline = 'Build box is offline. No live terminal until it reconnects.'
    expect(terminalStatusLine({ ...base, offlineMachine: 'Build box' })).toBe(offline)
    expect(
      terminalStatusLine({
        offlineMachine: 'Build box',
        connected: false,
        spawnPending: true,
        ready: false,
        outputSeen: false,
      }),
    ).toBe(offline)
    expect(terminalStatusLine({ ...base, offlineMachine: 'Build box', outputSeen: false })).toBe(
      offline,
    )
  })

  it('an unknown or online machine shows no offline line', () => {
    expect(terminalStatusLine({ ...base, offlineMachine: null })).toBeNull()
    expect(terminalStatusLine({ ...base, offlineMachine: undefined, ready: false })).toBe(
      'Attaching terminal…',
    )
  })

  it('names a refused attach before anything else, since no wait can end it (POD-7988)', () => {
    const waiting = { connected: false, spawnPending: true, ready: false, outputSeen: false }
    expect(terminalStatusLine({ ...base, refusal: 'unsupported' })).toBe(
      'This session runs without a terminal. Follow it in the chat.',
    )
    expect(
      terminalStatusLine({ ...waiting, offlineMachine: 'Build box', refusal: 'unsupported' }),
    ).toBe('This session runs without a terminal. Follow it in the chat.')
    expect(terminalStatusLine({ ...base, refusal: 'unauthorized' })).toBe(
      "You don't have access to this session's terminal.",
    )
    expect(terminalStatusLine({ ...base, refusal: 'unreachable' })).toBe(
      "This session's terminal can't be reached.",
    )
    expect(terminalStatusLine({ ...base, refusal: null })).toBeNull()
  })

  it('lets disconnection outrank everything — one sentence at a time', () => {
    expect(
      terminalStatusLine({ connected: false, spawnPending: true, ready: false, outputSeen: false }),
    ).toBe('Connecting terminal…')
  })
})

describe('terminalControlView', () => {
  it('is the server snapshot and nothing else: who drives, on which grid', () => {
    expect(terminalControlView({ role: 'spectator', cols: 103, rows: 28 })).toEqual({
      role: 'spectator',
      cols: 103,
      rows: 28,
    })
    expect(terminalControlView({ role: 'controller', cols: 62, rows: 36 })).toEqual({
      role: 'controller',
      cols: 62,
      rows: 36,
    })
  })

  it('has no "fitting" state to wedge in: an unanswered claim leaves the view where the server put it (POD-3190 rev 3)', () => {
    // The old view read `requestedGeometry` and said "fitting" until the
    // server's grid matched it. A refused ask is never answered, so it never
    // ended. The view now ignores anything but the server's own fields.
    const pendingClaim = {
      role: 'spectator' as const,
      cols: 103,
      rows: 28,
      requestedGeometry: { cols: 62, rows: 36 },
    }
    expect(terminalControlView(pendingClaim)).toEqual({ role: 'spectator', cols: 103, rows: 28 })
  })
})
