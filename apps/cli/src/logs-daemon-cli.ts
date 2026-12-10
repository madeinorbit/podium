/**
 * The CLI for expiring daemon log-level settings. Every command saves a value for the selected
 * registered machines; the reply includes each daemon's saved connection status. Listing is
 * still a reset. Offline delivery and restarts keep the original deadline.
 */

import { asMachineId, type MachineId, SELF_HOSTED_WORKSPACE_ID } from '@podium/model'
import { localServerUrl, resolvePort } from '@podium/runtime/config'
import { fleetLogFile } from '@podium/runtime/forwarded-log-files'
import { formatDuration, LogsLevelCliError, parseRaiseDuration } from './logs-level-cli'
import { makeOperatorIssueClient } from './operator-client'

/** The levels, restated for `logs-level-cli.ts`'s reason: this package depends
 *  on neither `@podium/commands` nor `@podium/logger`, the enum has been five
 *  words since the logger shipped, and a wrong one is refused by the schema on
 *  the way in rather than silently misapplied. */
const LEVELS = ['error', 'warn', 'info', 'debug', 'trace'] as const
export type DaemonRaiseLevel = (typeof LEVELS)[number]

/** What the daemon applies when a raise names no duration
 *  (`DEFAULT_DAEMON_LEVEL_TTL_MS`). Only ever printed. */
const DAEMON_DEFAULT_TTL_MS = 30 * 60 * 1000

/** One daemon the command reached, as `SetDaemonLevelResult` reports it. */
export interface RaisedDaemonWire {
  machineId: MachineId
  name: string
  connected: boolean
  /** Records this machine reported dropping since the server booted. */
  dropped?: number
  /** Records the SERVER dropped under its own ingestion backpressure. */
  serverDropped?: number
}

export interface SetDaemonLevelReply {
  level: string | null
  until: number
  daemons: RaisedDaemonWire[]
}

/** The one procedure this command calls. Structural, so the direct tRPC client
 *  can be handed over with a cast the way `podium quota` hands over its own. */
export interface LogsDaemonClient {
  logs: {
    setDaemonLevel: {
      mutate(input: unknown): Promise<unknown>
    }
  }
}

export interface SetDaemonLevelInput {
  level: DaemonRaiseLevel | null
  ttlMs?: number
  target?: { machineId?: MachineId }
}

export type LogsDaemonKind = 'daemons' | 'raise' | 'reset'

export interface LogsDaemonPlan {
  kind: LogsDaemonKind
  json: boolean
  input: SetDaemonLevelInput
}

export function logsDaemonHelpText(): string {
  return [
    'podium logs daemons [--json]',
    'podium logs daemon-level <level|reset> [--machine <id>] [--for <duration>] [--json]',
    '',
    'Turn up what a REMOTE MACHINE’s daemon records, and keep those records here,',
    'so a host that is misbehaving can be diagnosed without an SSH session on it.',
    'The raised daemon forwards to this server, into',
    'logs/fleet/<workspace>/<machine>.ndjson — read it with `podium logs fleet-<machine>`',
    '(add `--workspace <id>` on a host that serves more than its own workspace).',
    '',
    'Remote daemons forward warnings and errors normally. A raise adds detail and',
    'starts with the flight recorder, including the minute before the command.',
    '',
    'Verbs:',
    '  daemons               List registered machines that run agents. This is a RESET:',
    '                        it saves their boot default, including offline machines.',
    `  daemon-level <level>  Save a raised level. One of: ${LEVELS.join(', ')}.`,
    '  daemon-level reset    Save the matching daemons’ boot default.',
    '',
    'Selector:',
    '  --machine <id>        One registered machine. Absent selects all that run agents.',
    '',
    'Duration:',
    '  --for <30s|30m|2h>    Default 30 minutes, maximum 24h. The setting is saved with',
    '                        an absolute end time. The daemon applies only the time',
    '                        remaining after a reconnect or restart and expires it itself.',
    '',
    '  --json                Print the server’s reply verbatim.',
    '  --help                Show this help.',
    '',
    'The reply lists every saved target and whether its daemon is connected. A raise',
    'that matched no registered machine exits non-zero.',
  ].join('\n')
}

/** PURE: the argv a `logs daemons` / `logs daemon-level` invocation means. */
export function parseLogsDaemonArgs(argv: string[]): LogsDaemonPlan {
  const verb = argv[0]
  if (verb !== 'daemons' && verb !== 'daemon-level') {
    throw new LogsLevelCliError(`unexpected argument '${verb ?? ''}'`)
  }
  const rest = argv.slice(1)
  let json = false
  let ttlMs: number | undefined
  const target: { machineId?: MachineId } = {}
  const positional: string[] = []

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string
    if (arg === '--json') {
      json = true
      continue
    }
    // `--machine m1` and `--machine=m1` are the same flag; every other verb in
    // this CLI accepts both and an operator should not have to remember which.
    const eq = arg.indexOf('=')
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg
    const inline = arg.startsWith('--') && eq > 0 ? arg.slice(eq + 1) : undefined
    const take = (): string => {
      const value = inline ?? rest[i + 1]
      if (value === undefined || (inline === undefined && value.startsWith('-'))) {
        throw new LogsLevelCliError(`${flag} needs a value`)
      }
      if (inline === undefined) i += 1
      return value
    }
    if (flag === '--for') {
      ttlMs = parseRaiseDuration(take())
      continue
    }
    if (flag === '--machine') {
      target.machineId = asMachineId(take())
      continue
    }
    if (arg.startsWith('-')) {
      throw new LogsLevelCliError(
        `unknown option '${arg}' (see \`podium logs daemon-level --help\`)`,
      )
    }
    positional.push(arg)
  }

  const hasTarget = target.machineId !== undefined
  if (verb === 'daemons') {
    if (positional.length > 0) {
      throw new LogsLevelCliError(
        `unexpected argument '${positional[0]}' — \`podium logs daemons\` takes no selector, ` +
          'because the point of it is to find out what there is to select',
      )
    }
    if (hasTarget) {
      throw new LogsLevelCliError(
        '`podium logs daemons` takes no selector; use `podium logs daemon-level reset --machine ' +
          '<id>` to put one back',
      )
    }
    if (ttlMs !== undefined) throw new LogsLevelCliError('--for has no meaning for a listing')
    return { kind: 'daemons', json, input: { level: null } }
  }

  const level = positional[0]
  if (level === undefined) {
    throw new LogsLevelCliError(
      `podium logs daemon-level needs a level (${LEVELS.join(', ')}) or \`reset\``,
    )
  }
  if (positional.length > 1) {
    throw new LogsLevelCliError(`unexpected argument '${positional[1]}'`)
  }
  if (level === 'reset') {
    // A reset carries no deadline: the level it restores IS the daemon's
    // default, and there is nothing for a timer to undo.
    if (ttlMs !== undefined) throw new LogsLevelCliError('--for has no meaning on a reset')
    return { kind: 'reset', json, input: { level: null, ...(hasTarget ? { target } : {}) } }
  }
  if (!(LEVELS as readonly string[]).includes(level)) {
    throw new LogsLevelCliError(
      `unknown level '${level}' (expected one of: ${LEVELS.join(', ')}, or \`reset\`)`,
    )
  }
  return {
    kind: 'raise',
    json,
    input: {
      level: level as DaemonRaiseLevel,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(hasTarget ? { target } : {}),
    },
  }
}

/**
 * PURE: the file a reached daemon's records land in — built by the same function the
 * server's fleet store files them with (`fleetLogFile`), so an operator goes straight
 * from "I raised this" to "here is its file" without an `ls` in between. Kept per
 * workspace (POD-8104): this host's own unless the operator names another.
 */
export function fleetFileFor(
  daemon: RaisedDaemonWire,
  workspaceId: string = SELF_HOSTED_WORKSPACE_ID,
): string {
  return `logs/${fleetLogFile(workspaceId, daemon.machineId)}`
}

function describe(daemon: RaisedDaemonWire): string {
  // The machine id is what the next call is typed against (`--machine …`), so it
  // sits alone in its own column rather than in the run of key=values.
  const meta = [`name=${daemon.name}`, `connected=${daemon.connected}`]
  // A drop count is the difference between "this daemon went quiet" and "this
  // daemon's queue overflowed", which are opposite diagnoses — so it is on the
  // line the operator reads BEFORE they go looking at the file. The two counts
  // are named apart because they have different fixes: `dropped` is a lossy link
  // or a daemon louder than its socket, `serverDropped` is this server unable to
  // keep up with what it accepted.
  if (daemon.dropped !== undefined) meta.push(`dropped=${daemon.dropped}`)
  if (daemon.serverDropped !== undefined) meta.push(`serverDropped=${daemon.serverDropped}`)
  return `  ${daemon.machineId}  ${meta.join(' ')}`.trimEnd()
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

/** PURE: the reply as the operator needs to read it — the REACHED LIST, never a
 *  bare ok. */
export function renderSetDaemonLevelReply(
  kind: LogsDaemonKind,
  reply: SetDaemonLevelReply,
  opts: { ttlMs?: number },
): string {
  const { daemons } = reply
  if (kind === 'raise') {
    if (daemons.length === 0) {
      return [
        'No registered machine matched. No setting was saved.',
        'Run `podium machines` to see the registered machines.',
      ].join('\n')
    }
    const window = opts.ttlMs
      ? formatDuration(opts.ttlMs)
      : `${formatDuration(DAEMON_DEFAULT_TTL_MS)} (the default)`
    return [
      `Saved ${reply.level} for ${plural(daemons.length, 'daemon')} for ${window}:`,
      ...daemons.map(describe),
      `Expires at ${new Date(reply.until).toISOString()}; offline daemons apply only the remaining time.`,
      '',
      'Reproduce the problem, then read:',
      ...[...new Set(daemons.map((daemon) => fleetFileFor(daemon)))].map((f) => `  ${f}`),
      'The first batch is the daemon’s flight recorder, so the file starts before now.',
      'It turns itself back down when the window expires; `podium logs daemon-level reset`',
      'is sooner.',
    ].join('\n')
  }
  if (kind === 'reset') {
    if (daemons.length === 0) {
      return 'No registered machine matched. No reset was saved.'
    }
    return [
      `Saved the boot default for ${plural(daemons.length, 'daemon')}; connected daemons reset now:`,
      ...daemons.map(describe),
    ].join('\n')
  }
  if (daemons.length === 0) {
    return [
      'No registered machines run agents.',
      '`podium machines` lists all registered machines.',
    ].join('\n')
  }
  return [
    `Saved the boot default for ${plural(daemons.length, 'daemon')}:`,
    ...daemons.map(describe),
    '',
    'Listing IS a reset — it saves the default for every registered machine that runs',
    'agents, including offline machines when they reconnect.',
    'Raise one with `podium logs daemon-level debug --machine <id>`.',
  ].join('\n')
}

export interface LogsDaemonResult {
  text: string
  /** False when a RAISE reached nothing — the one outcome that must not read as
   *  success. A listing and a reset are honest at zero. */
  ok: boolean
}

const isHelp = (argv: string[]): boolean =>
  argv.includes('--help') || argv.includes('-h') || argv[1] === 'help'

export async function runLogsDaemonCli(
  argv: string[],
  client: LogsDaemonClient,
): Promise<LogsDaemonResult> {
  if (isHelp(argv)) return { text: logsDaemonHelpText(), ok: true }
  const plan = parseLogsDaemonArgs(argv)
  const reply = (await client.logs.setDaemonLevel.mutate(plan.input)) as SetDaemonLevelReply
  const ok = plan.kind !== 'raise' || reply.daemons.length > 0
  const command = plan.kind === 'daemons' ? 'logs daemons' : 'logs daemon-level'
  const window = plan.input.ttlMs !== undefined ? { ttlMs: plan.input.ttlMs } : {}
  return {
    text: plan.json
      ? JSON.stringify({ command, ok, data: reply })
      : renderSetDaemonLevelReply(plan.kind, reply, window),
    ok,
  }
}

/** The `podium logs daemons` / `podium logs daemon-level` entry point. */
export async function logsDaemonCliMain(argv: string[]): Promise<void> {
  const json = argv.includes('--json')
  const fail = (message: string): void => {
    if (json) console.log(JSON.stringify({ command: `logs ${argv[0]}`, ok: false, error: message }))
    else console.error(`podium logs ${argv[0]}: ${message}`)
    process.exitCode = 1
  }
  if (isHelp(argv)) {
    console.log(logsDaemonHelpText())
    return
  }
  try {
    const client = makeOperatorIssueClient(
      localServerUrl(resolvePort()),
    ) as unknown as LogsDaemonClient
    const result = await runLogsDaemonCli(argv, client)
    console.log(result.text)
    if (!result.ok) process.exitCode = 1
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fail(
      error instanceof LogsLevelCliError
        ? message
        : // The far end is this host's server. "fetch failed" on its own sends a
          // reader to check their network; the likely cause is that nothing is
          // listening, which they can check in one command.
          `${message} (this command talks to the local server over /trpc — is it running? \`podium status\`)`,
    )
  }
}
