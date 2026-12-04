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
 *    publishes {@link DesktopTopicPublish} while anyone watches: the state, and
 *    when the screen changed, the whole screen as a PNG. The server keeps the
 *    newest picture and hands viewers {@link DesktopTopicPayload}: the state
 *    and the frame's number only. A viewer fetches the picture itself
 *    (`desktop.frame`, over HTTP), one at a time, newest first (POD-7702).
 *
 * WHY THE PICTURE DOES NOT RIDE THE TOPIC (POD-7702): a topic value goes through
 * the socket's lossy budget (256 KiB, two bytes per JSON character), which
 * holds a base64 PNG of about 96 KiB at most. A real 1280 × 800 page is two to
 * three times that, so every value was refused, the screen froze, the server
 * closed the topic after its retries, and the daemon took that as the last
 * viewer leaving and ended the person's takeover. State and ownership are a few
 * hundred bytes and must never wait behind pixels.
 *
 * Coordinates are screen pixels, the same pixels as a screenshot (Anthropic
 * computer-use semantics), with (0, 0) at the top left.
 */

import { SessionIdField } from '@podium/model'
import { z } from 'zod'

/** This daemon runs desktops and answers `desktopRequest`. */
export const CAP_DESKTOP_V1 = 'desktop.v1'
export const CAP_DESKTOP_STREAM_V1 = 'desktop.stream.v1'
/**
 * This daemon gives each person's desktop apps their own home (POD-7732): it
 * reads `person` on `desktopRequest`, and answers `desktopHomeRequest` (the
 * person's signed-in summary, Clear sign-ins).
 */
export const CAP_DESKTOP_HOME_V1 = 'desktop.home.v1'

/**
 * The key of a person's desktop home on a machine: the folder
 * `<stateDir>/desktop/<key>/` and the provider component's `person`. The server
 * makes it from the member id (the id itself when it fits, else a digest of it),
 * so a key can never name a folder outside the desktop homes.
 */
export const DesktopPerson = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)

/** Fixed worker resources; no arbitrary URL, file path or administration API. */
export const DesktopStreamPath = z
  .string()
  .max(4096)
  .refine((path) => {
    if (!/^\/[A-Za-z0-9_./-]*$/.test(path) || path.includes('//')) return false
    if (path.split('/').some((part) => part === '.' || part === '..')) return false
    if (
      path === '/' ||
      path === '/api/status' ||
      path === '/api/health' ||
      path === '/api/websockets'
    )
      return true
    return !path.startsWith('/api/') && /\.(js|css|json|wasm|png|svg|ico|woff2|txt)$/.test(path)
  }, 'Invalid desktop stream resource')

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
  /**
   * Orders the daemon's reports of this desktop (POD-7702): every change gets a
   * higher number, and it keeps rising across daemon restarts (it follows the
   * clock). The topic and an action's answer travel separately, so a viewer keeps
   * the highest it has seen and ignores an older report that arrives later.
   */
  revision: z.number().int().nonnegative().optional(),
  /** The optional sandbox-service worker is installed on this machine. */
  streaming: z.enum(['video', 'pictures']).optional(),
})
export type DesktopState = z.infer<typeof DesktopState>

const Coordinate = z.number().int().min(0).max(DESKTOP_LIMITS.coordinate)
export const DesktopMouseButton = z.enum(['left', 'middle', 'right'])
export type DesktopMouseButton = z.infer<typeof DesktopMouseButton>
const Chord = z.string().min(1).max(DESKTOP_LIMITS.chord)

/** One event of the person's own input while they have taken over. */
export const DesktopInputEvent = z.discriminatedUnion('type', [
  /** Committed phone keyboard/IME text, still gated by the person's takeover. */
  z.object({ type: z.literal('text'), text: z.string().min(1).max(DESKTOP_LIMITS.text) }),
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
  /** Person-only release on blur/reconnect; never replays input after a gap. */
  z.object({ kind: z.literal('release-input') }),
  /** Refresh a short PNG-view lease while another device watches video. */
  z.object({ kind: z.literal('watch-pictures') }),
  // Internal server→daemon transport operations, excluded from both actor
  // allowlists below. In particular a browser cannot choose a relay URL.
  z.object({ kind: z.literal('stream-http'), path: DesktopStreamPath }),
  z.object({ kind: z.literal('stream-connect'), ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
  z.object({
    kind: z.literal('stream-disconnect'),
    ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  }),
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
  'release-input',
  'watch-pictures',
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
  /** Finite worker asset, outside the topic's lossy picture budget. */
  stream: z
    .object({
      status: z.number().int().min(200).max(599),
      contentType: z.string().max(256),
      body: z.string().max(3 * 1024 * 1024),
    })
    .optional(),
})
export type DesktopActionResult = z.infer<typeof DesktopActionResult>

/** Server → daemon: run one action on the session's desktop. */
export const DesktopRequestMessage = z.object({
  type: z.literal('desktopRequest'),
  requestId: z.string(),
  sessionId: SessionIdField,
  /** Where `open` runs and the desktop's apps start (the session's folder). */
  cwd: z.string().max(4_096).optional(),
  /**
   * The person the session works for (POD-7732): the desktop's apps get that
   * person's own home on the machine and their kept browser profile. Absent
   * from a server older than CAP_DESKTOP_HOME_V1; the daemon then gives the
   * desktop a home of its own session, never its own user's HOME.
   */
  person: DesktopPerson.optional(),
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
 * Where a person's browser sign-ins on a machine stand (POD-7732), as the
 * Browser row of the machine's settings shows them:
 * - `ready`: `signedInSites` counts the sites they are signed in to;
 * - `not-installed`: the machine runs no desktop home component, so it can
 *   neither count nor clear them (its desktops still keep their own home);
 * - `unsupported`: Podium on the machine is too old to say;
 * - `offline`: the machine is not connected.
 */
export const DesktopBrowserState = z.enum(['ready', 'not-installed', 'unsupported', 'offline'])
export type DesktopBrowserState = z.infer<typeof DesktopBrowserState>

export const DesktopBrowserSummary = z.object({
  state: DesktopBrowserState,
  /** Distinct sites with a sign-in cookie, over the person's profiles and copies. */
  signedInSites: z.number().int().nonnegative().optional(),
  /** A failure, as a sentence. */
  error: z.string().max(2_000).optional(),
})
export type DesktopBrowserSummary = z.infer<typeof DesktopBrowserSummary>

/**
 * Server → daemon: the person's signed-in summary, or Clear sign-ins (POD-7732).
 * Sent only to a daemon that accepted CAP_DESKTOP_HOME_V1. `person` is the
 * caller's own key, never one a caller supplied.
 */
export const DesktopHomeRequestMessage = z.object({
  type: z.literal('desktopHomeRequest'),
  requestId: z.string(),
  person: DesktopPerson,
  op: z.enum(['summary', 'clear']),
})
export type DesktopHomeRequestMessage = z.infer<typeof DesktopHomeRequestMessage>

/** Daemon → server: the answer to one `desktopHomeRequest`, the summary after the op. */
export const DesktopHomeResultMessage = DesktopBrowserSummary.extend({
  type: z.literal('desktopHomeResult'),
  requestId: z.string(),
  ok: z.boolean(),
})
export type DesktopHomeResultMessage = z.infer<typeof DesktopHomeResultMessage>

/** The longest base64 PNG the daemon publishes. */
const DESKTOP_PNG_MAX = 24 * 1024 * 1024

const DesktopCursor = z.object({ x: z.number().int(), y: z.number().int() })

/** Which picture of the screen is newest, without the picture. */
export const DesktopFrameInfo = z.object({
  /** Counts the daemon's pictures; a viewer fetches one it does not show yet. */
  seq: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** The pointer, drawn by the viewer. */
  cursor: DesktopCursor.optional(),
})
export type DesktopFrameInfo = z.infer<typeof DesktopFrameInfo>

/** One picture of the screen: a base64 PNG. */
export const DesktopFramePicture = DesktopFrameInfo.extend({
  png: z.string().max(DESKTOP_PNG_MAX),
})
export type DesktopFramePicture = z.infer<typeof DesktopFramePicture>

/**
 * What the daemon publishes on `session.desktop`: the desktop's state and,
 * while it is live, the whole screen as a base64 PNG. Only the server reads it.
 */
export const DesktopTopicPublish = DesktopState.extend({
  frame: DesktopFramePicture.optional(),
})
export type DesktopTopicPublish = z.infer<typeof DesktopTopicPublish>

/**
 * The `session.desktop` topic's value, as viewers get it: the desktop's state
 * and, while it is live, which picture is newest. Small by design, so it always
 * fits the socket; the picture itself is `desktop.frame`'s answer.
 */
export const DesktopTopicPayload = DesktopState.extend({
  frame: DesktopFrameInfo.optional(),
})
export type DesktopTopicPayload = z.infer<typeof DesktopTopicPayload>
