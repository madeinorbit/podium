/**
 * A CONCERTMASTER'S DESKTOP (POD-7526).
 *
 * A Concertmaster session can have a virtual Linux desktop on its machine: an
 * Xvfb display its agent drives with `podium desktop …` and its person watches,
 * and can take over, in the Concertmaster tab.
 *
 * Two paths cross the wire:
 *
 *  - ACTIONS: `desktopRequest` (server → the session's daemon) carries one
 *    {@link DesktopAction}; `desktopResult` answers it with the desktop's state
 *    and, for a screenshot, the PNG's path on that machine (the agent that asked
 *    runs there, so it reads the file itself). Sent only to a daemon that
 *    accepted {@link CAP_DESKTOP_V1}.
 *  - FRAMES: the `session.desktop` topic (planes/topics.ts). The daemon
 *    publishes {@link DesktopTopicPayload} while anyone watches: the state, and
 *    when the screen changed, the whole screen as a PNG.
 *
 * Coordinates are screen pixels, the same pixels as a screenshot (Anthropic
 * computer-use semantics), with (0, 0) at the top left.
 */

import { SessionIdField } from '@podium/model'
import { z } from 'zod'

/** This daemon runs desktops and answers `desktopRequest`. */
export const CAP_DESKTOP_V1 = 'desktop.v1'

export const DESKTOP_LIMITS = {
  /** Longest `type` text in one action. */
  text: 4_000,
  /** Longest `open` command. */
  command: 2_000,
  /** Longest key chord. */
  chord: 64,
  /** Most events in one `input` batch. */
  inputEvents: 64,
  /** Largest coordinate accepted (the screen bounds are checked by the desktop). */
  coordinate: 16_384,
} as const

/**
 * Where a desktop stands:
 * - `stopped`: none runs (start it with `podium desktop start` or the tab);
 * - `starting`: Xvfb is coming up;
 * - `live`: running, `display` names it;
 * - `unavailable`: this machine cannot run one, `reason` says why (Xvfb is
 *   missing, not Linux), so starting is refused until that changes;
 * - `failed`: the last start or the running desktop failed, `reason` says how;
 *   starting again is allowed.
 */
export const DesktopStateName = z.enum(['stopped', 'starting', 'live', 'unavailable', 'failed'])
export type DesktopStateName = z.infer<typeof DesktopStateName>

export const DesktopState = z.object({
  state: DesktopStateName,
  reason: z.string().max(2_000).optional(),
  /** `:90` — set while live. */
  display: z.string().max(32).optional(),
  /** The cookie file an app needs beside DISPLAY. */
  xauthority: z.string().max(4_096).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  startedAt: z.number().int().nonnegative().optional(),
  /** The person has taken over: the agent's input is refused until they hand it back. */
  takenOver: z.boolean().optional(),
})
export type DesktopState = z.infer<typeof DesktopState>

const Coordinate = z.number().int().min(0).max(DESKTOP_LIMITS.coordinate)
export const DesktopMouseButton = z.enum(['left', 'middle', 'right'])
export type DesktopMouseButton = z.infer<typeof DesktopMouseButton>
const Chord = z.string().min(1).max(DESKTOP_LIMITS.chord)

/** One event of the person's own input while they have taken over. */
export const DesktopInputEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), x: Coordinate, y: Coordinate }),
  z.object({
    type: z.literal('button'),
    x: Coordinate,
    y: Coordinate,
    /** X button: 1 left, 2 middle, 3 right. */
    button: z.number().int().min(1).max(3),
    down: z.boolean(),
  }),
  z.object({
    type: z.literal('wheel'),
    x: Coordinate,
    y: Coordinate,
    dx: z.number().int().min(-10).max(10),
    dy: z.number().int().min(-10).max(10),
  }),
  /** `key` is the browser's KeyboardEvent.key: `a`, `A`, `Enter`, `Control`, `ArrowLeft`. */
  z.object({ type: z.literal('key'), key: z.string().min(1).max(32), down: z.boolean() }),
])
export type DesktopInputEvent = z.infer<typeof DesktopInputEvent>

export const DesktopAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('status') }),
  z.object({ kind: z.literal('start') }),
  z.object({ kind: z.literal('stop') }),
  z.object({ kind: z.literal('screenshot') }),
  z.object({
    kind: z.literal('click'),
    x: Coordinate,
    y: Coordinate,
    button: DesktopMouseButton.optional(),
    /** 1 click, 2 double, 3 triple. */
    count: z.number().int().min(1).max(3).optional(),
    /** Keys held during the click: `ctrl`, `shift+alt`. */
    modifiers: Chord.optional(),
  }),
  z.object({ kind: z.literal('move'), x: Coordinate, y: Coordinate }),
  z.object({
    kind: z.literal('drag'),
    fromX: Coordinate,
    fromY: Coordinate,
    toX: Coordinate,
    toY: Coordinate,
    button: DesktopMouseButton.optional(),
  }),
  z.object({ kind: z.literal('type'), text: z.string().min(1).max(DESKTOP_LIMITS.text) }),
  z.object({
    kind: z.literal('key'),
    keys: Chord,
    repeat: z.number().int().min(1).max(100).optional(),
  }),
  z.object({
    kind: z.literal('scroll'),
    x: Coordinate,
    y: Coordinate,
    direction: z.enum(['up', 'down', 'left', 'right']),
    amount: z.number().int().min(1).max(50).optional(),
  }),
  z.object({ kind: z.literal('open'), command: z.string().min(1).max(DESKTOP_LIMITS.command) }),
  z.object({ kind: z.literal('cursor') }),
  /** The person's: take over (their input goes to the desktop, the agent's is refused) or hand back. */
  z.object({ kind: z.literal('takeover'), on: z.boolean() }),
  /** The person's input while they have taken over. */
  z.object({
    kind: z.literal('input'),
    events: z.array(DesktopInputEvent).min(1).max(DESKTOP_LIMITS.inputEvents),
  }),
])
export type DesktopAction = z.infer<typeof DesktopAction>
export type DesktopActionKind = DesktopAction['kind']

/** The actions an agent may send; `takeover` and `input` are the person's. */
export const DESKTOP_AGENT_ACTIONS = [
  'status',
  'start',
  'stop',
  'screenshot',
  'click',
  'move',
  'drag',
  'type',
  'key',
  'scroll',
  'open',
  'cursor',
] as const satisfies readonly DesktopActionKind[]

/** The actions the person may send from the tab. */
export const DESKTOP_PERSON_ACTIONS = [
  'status',
  'start',
  'stop',
  'takeover',
  'input',
] as const satisfies readonly DesktopActionKind[]

/** What an action answers. */
export const DesktopActionResult = z.object({
  ok: z.boolean(),
  /** A refusal or failure, as a sentence. */
  error: z.string().max(2_000).optional(),
  desktop: DesktopState,
  screenshot: z
    .object({
      path: z.string().max(4_096),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    })
    .optional(),
  cursor: z.object({ x: z.number().int(), y: z.number().int() }).optional(),
  /** `open`: the started process and where its output goes. */
  pid: z.number().int().optional(),
  log: z.string().max(4_096).optional(),
})
export type DesktopActionResult = z.infer<typeof DesktopActionResult>

/** Server → daemon: run one action on the session's desktop. */
export const DesktopRequestMessage = z.object({
  type: z.literal('desktopRequest'),
  requestId: z.string(),
  sessionId: SessionIdField,
  /** Where `open` runs and the desktop's apps start (the session's folder). */
  cwd: z.string().max(4_096).optional(),
  action: DesktopAction,
})
export type DesktopRequestMessage = z.infer<typeof DesktopRequestMessage>

/** Daemon → server: the answer to one `desktopRequest`. */
export const DesktopResultMessage = DesktopActionResult.extend({
  type: z.literal('desktopResult'),
  requestId: z.string(),
})
export type DesktopResultMessage = z.infer<typeof DesktopResultMessage>

/**
 * The `session.desktop` topic's value: the desktop's state and, while it is
 * live, the whole screen as a base64 PNG. `seq` counts the daemon's frames so a
 * viewer can skip decoding one it already shows.
 */
export const DesktopTopicPayload = DesktopState.extend({
  frame: z
    .object({
      seq: z.number().int().nonnegative(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      png: z.string().max(24 * 1024 * 1024),
      /** The pointer, drawn by the viewer. */
      cursor: z.object({ x: z.number().int(), y: z.number().int() }).optional(),
    })
    .optional(),
})
export type DesktopTopicPayload = z.infer<typeof DesktopTopicPayload>
