/**
 * `podium desktop` — a Concertmaster's virtual Linux desktop (POD-7526).
 *
 *   desktop status | start | stop
 *   desktop screenshot                      → prints the PNG's path (Read it)
 *   desktop click X Y [--button left|middle|right] [--modifiers ctrl+shift]
 *   desktop double-click|triple-click|right-click|middle-click X Y
 *   desktop move X Y
 *   desktop drag X1 Y1 X2 Y2
 *   desktop type "<text>"                   (`-` reads stdin)
 *   desktop key <chord> [--repeat N]        (xdotool names: Return, ctrl+l, alt+F4)
 *   desktop scroll X Y up|down|left|right [--amount N]
 *   desktop open <command…>
 *   desktop cursor
 *
 * Coordinates are screenshot pixels with (0, 0) at the top left, as in
 * Anthropic's computer-use tool. Every command acts on THIS session's desktop,
 * identified by the daemon agent relay (PODIUM_AGENT_RELAY), never by a flag.
 * The first command that needs the desktop starts it.
 */

import { makeRelayIssueClient } from '@podium/issue-client'
import { resolveAgentRelay } from '@podium/runtime/config'
import { declareFlags, flagTable, parseFlags, withUnknownFlagAs } from './argv'

type Mutation = { mutate(input?: unknown): Promise<unknown> }

export interface DesktopClient {
  desktop: { act: Mutation }
}

export class DesktopCliError extends Error {}

/** What the server answers (`DesktopActionResult` in @podium/protocol). */
export interface DesktopResult {
  ok: boolean
  error?: string
  desktop: {
    state: string
    reason?: string
    display?: string
    xauthority?: string
    width?: number
    height?: number
    takenOver?: boolean
  }
  screenshot?: { path: string; width: number; height: number }
  cursor?: { x: number; y: number }
  pid?: number
  log?: string
}

const COMMANDS = [
  'status',
  'start',
  'stop',
  'screenshot',
  'click',
  'double-click',
  'triple-click',
  'right-click',
  'middle-click',
  'move',
  'drag',
  'type',
  'key',
  'scroll',
  'open',
  'cursor',
] as const
type Command = (typeof COMMANDS)[number]

/** Commands that act; `--screenshot` adds a screenshot taken just after. */
const ACTING = new Set<Command>([
  'click',
  'double-click',
  'triple-click',
  'right-click',
  'middle-click',
  'move',
  'drag',
  'type',
  'key',
  'scroll',
  'open',
])

const FLAGS = flagTable(declareFlags({ known: [], booleans: ['json', 'help', 'screenshot'] }), {
  status: {},
  start: {},
  stop: {},
  screenshot: {},
  click: { known: ['button', 'modifiers'] },
  'double-click': { known: ['modifiers'] },
  'triple-click': { known: ['modifiers'] },
  'right-click': { known: ['modifiers'] },
  'middle-click': { known: ['modifiers'] },
  move: {},
  drag: { known: ['button'] },
  type: {},
  key: { known: ['repeat'] },
  scroll: { known: ['amount'] },
  cursor: {},
})

/** How long `--screenshot` waits for the screen to settle after an action. */
const SETTLE_MS = 400

export function helpText(): string {
  return [
    'podium desktop <command> [arguments]',
    '',
    "A Concertmaster session's own Linux desktop (1280x800), which your person",
    'watches live in the Concertmaster tab and can take over. Coordinates are',
    'screenshot pixels, (0, 0) at the top left. The first command that needs the',
    'desktop starts it.',
    '',
    '  status                         Is it running; DISPLAY and XAUTHORITY to run apps on it.',
    '  start | stop                   Start it now, or stop it (its apps close).',
    '  screenshot                     Save the screen as a PNG; prints the path to Read.',
    '  click X Y [--button left|middle|right] [--modifiers ctrl+shift]',
    '  double-click X Y | triple-click X Y | right-click X Y | middle-click X Y',
    '  move X Y                       Move the pointer.',
    '  drag X1 Y1 X2 Y2               Press at X1 Y1, move to X2 Y2, release.',
    '  type "<text>"                  Type text (`-` reads stdin).',
    '  key <chord> [--repeat N]       Press keys: Return, Tab, Escape, ctrl+l, alt+F4, ctrl+shift+t.',
    '  scroll X Y up|down|left|right [--amount N]',
    "  open browser <url>             Open the browser, on your person's kept profile on this machine.",
    '  open <command…>                Run another program on the desktop (e.g. open gimp).',
    '  cursor                         Where the pointer is.',
    '',
    '  --screenshot                   After an action, also save a screenshot (prints its path).',
    '  --json                         Print the full answer as JSON.',
    '',
    'While your person has taken over, your input is refused: wait, or ask them.',
  ].join('\n')
}

interface Parsed {
  command: Command
  args: Record<string, string | boolean>
  positionals: string[]
}

export function parseDesktopArgs(argv: string[]): Parsed {
  const [first, ...rest] = argv
  if (first === undefined || !(COMMANDS as readonly string[]).includes(first)) {
    throw new DesktopCliError(
      `${first === undefined ? 'missing command' : `unknown command: ${first}`}\n\n${helpText()}`,
    )
  }
  const command = first as Command
  // `open` passes its command through untouched, flags included.
  if (command === 'open') {
    const own = rest.filter((arg) => arg === '--json' || arg === '--screenshot')
    const commandWords = rest.filter((arg) => arg !== '--json' && arg !== '--screenshot')
    return {
      command,
      args: Object.fromEntries(own.map((flag) => [flag.slice(2), true])),
      positionals: commandWords,
    }
  }
  const parsed = withUnknownFlagAs(
    (message) => new DesktopCliError(message),
    () => parseFlags(rest, FLAGS(command), { usage: `podium desktop ${command}`, keys: 'raw' }),
  )
  return { command, args: parsed.args, positionals: parsed.positionals }
}

function coordinates(command: Command, positionals: string[], count: number): number[] {
  const values = positionals.slice(0, count).map((raw) => Number(raw))
  if (values.length < count || values.some((value) => !Number.isInteger(value) || value < 0)) {
    const shape = count === 4 ? 'X1 Y1 X2 Y2' : 'X Y'
    throw new DesktopCliError(
      `${command} needs ${shape} as whole screen pixels (for example: podium desktop ${command} ${count === 4 ? '100 200 300 200' : '640 400'})`,
    )
  }
  return values
}

const intFlag = (args: Record<string, string | boolean>, key: string): number | undefined => {
  const raw = args[key]
  if (typeof raw !== 'string') return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1)
    throw new DesktopCliError(`--${key} must be a whole number`)
  return value
}

const stringFlag = (args: Record<string, string | boolean>, key: string): string | undefined => {
  const value = args[key]
  return typeof value === 'string' ? value : undefined
}

const CLICKS: Partial<Record<Command, { count: number; button: string }>> = {
  'double-click': { count: 2, button: 'left' },
  'triple-click': { count: 3, button: 'left' },
  'right-click': { count: 1, button: 'right' },
  'middle-click': { count: 1, button: 'middle' },
}

/** The action a command sends. */
export async function actionFor(
  parsed: Parsed,
  io: DesktopCliIo,
): Promise<Record<string, unknown>> {
  const { command, args, positionals } = parsed
  switch (command) {
    case 'status':
    case 'start':
    case 'stop':
    case 'screenshot':
    case 'cursor':
      return { kind: command }
    case 'click':
    case 'double-click':
    case 'triple-click':
    case 'right-click':
    case 'middle-click': {
      const [x, y] = coordinates(command, positionals, 2)
      const preset = CLICKS[command]
      const button = preset?.button ?? stringFlag(args, 'button') ?? 'left'
      if (!['left', 'middle', 'right'].includes(button)) {
        throw new DesktopCliError('--button must be left, middle or right')
      }
      const modifiers = stringFlag(args, 'modifiers')
      return {
        kind: 'click',
        x,
        y,
        button,
        count: preset?.count ?? 1,
        ...(modifiers ? { modifiers } : {}),
      }
    }
    case 'move': {
      const [x, y] = coordinates(command, positionals, 2)
      return { kind: 'move', x, y }
    }
    case 'drag': {
      const [fromX, fromY, toX, toY] = coordinates(command, positionals, 4)
      const button = stringFlag(args, 'button')
      return { kind: 'drag', fromX, fromY, toX, toY, ...(button ? { button } : {}) }
    }
    case 'type': {
      const typed = positionals.join(' ')
      const text = typed === '-' ? await io.readStdin() : typed
      if (text.length === 0) {
        throw new DesktopCliError('type needs text: podium desktop type "hello" (or `-` for stdin)')
      }
      return { kind: 'type', text }
    }
    case 'key': {
      const keys = positionals.join(' ').trim()
      if (!keys) throw new DesktopCliError('key needs a key or chord: podium desktop key ctrl+l')
      const repeat = intFlag(args, 'repeat')
      return { kind: 'key', keys, ...(repeat ? { repeat } : {}) }
    }
    case 'scroll': {
      const [x, y] = coordinates(command, positionals, 2)
      const direction = positionals[2] ?? 'down'
      if (!['up', 'down', 'left', 'right'].includes(direction)) {
        throw new DesktopCliError('scroll direction must be up, down, left or right')
      }
      const amount = intFlag(args, 'amount')
      return { kind: 'scroll', x, y, direction, ...(amount ? { amount } : {}) }
    }
    case 'open': {
      const commandLine = positionals.join(' ').trim()
      if (!commandLine)
        throw new DesktopCliError('open needs a command: podium desktop open browser https://…')
      return { kind: 'open', command: commandLine }
    }
  }
}

export interface DesktopCliIo {
  readStdin(): Promise<string>
  sleep(ms: number): Promise<void>
}

function statusLine(result: DesktopResult): string {
  const d = result.desktop
  switch (d.state) {
    case 'live': {
      const lines = [
        `desktop live on ${d.display} (${d.width}x${d.height})${d.takenOver ? ' — your person has taken over' : ''}`,
      ]
      if (d.display && d.xauthority) {
        lines.push(`run an app on it: DISPLAY=${d.display} XAUTHORITY=${d.xauthority} <command> &`)
      }
      return lines.join('\n')
    }
    case 'unavailable':
      return `desktop unavailable: ${d.reason ?? 'unknown reason'}`
    case 'failed':
      return `desktop failed: ${d.reason ?? 'unknown reason'} (\`podium desktop start\` tries again)`
    case 'starting':
      return 'desktop starting'
    default:
      return 'no desktop running (`podium desktop start`, or any command, starts it)'
  }
}

export async function runDesktopCli(
  argv: string[],
  client: DesktopClient,
  io: DesktopCliIo,
): Promise<string> {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') return helpText()
  const parsed = parseDesktopArgs(argv)
  const { command, args } = parsed
  const act = async (action: Record<string, unknown>): Promise<DesktopResult> => {
    const result = (await client.desktop.act.mutate({ action })) as DesktopResult
    if (!result.ok) throw new DesktopCliError(result.error ?? statusLine(result))
    return result
  }
  const result = await act(await actionFor(parsed, io))
  let after: DesktopResult | undefined
  if (args.screenshot === true && ACTING.has(command)) {
    await io.sleep(SETTLE_MS)
    after = await act({ kind: 'screenshot' })
  }
  if (args.json === true) {
    return JSON.stringify({
      command,
      ok: true,
      data: result,
      ...(after ? { screenshot: after.screenshot } : {}),
    })
  }
  const lines: string[] = []
  switch (command) {
    case 'status':
    case 'start':
    case 'stop':
      lines.push(statusLine(result))
      break
    case 'screenshot':
      if (result.screenshot) {
        lines.push(
          `${result.screenshot.path}  (${result.screenshot.width}x${result.screenshot.height})`,
        )
      }
      break
    case 'cursor':
      if (result.cursor) lines.push(`${result.cursor.x} ${result.cursor.y}`)
      break
    case 'open':
      lines.push(`started (pid ${result.pid}); its output goes to ${result.log}`)
      break
    default:
      lines.push('ok')
  }
  if (after?.screenshot) {
    lines.push(
      `screenshot: ${after.screenshot.path}  (${after.screenshot.width}x${after.screenshot.height})`,
    )
  }
  return lines.join('\n')
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

export async function desktopCliMain(argv: string[]): Promise<void> {
  if (argv.length === 0 || argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) {
    console.log(helpText())
    return
  }
  const fail = (message: string): void => {
    if (argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: message }))
    else console.error(`podium desktop: ${message}`)
    process.exitCode = 1
  }
  const relay = resolveAgentRelay()
  if (!relay) {
    fail('only available inside a Podium-managed agent session (PODIUM_AGENT_RELAY is unset).')
    return
  }
  const client = makeRelayIssueClient(relay, {}) as unknown as DesktopClient
  try {
    console.log(
      await runDesktopCli(argv, client, {
        readStdin: readAllStdin,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      }),
    )
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}
