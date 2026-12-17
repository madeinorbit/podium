import { ISSUE_COMMANDS, type IssueTrpc, makeRelayIssueClient } from '@podium/issue-client'
import { localServerUrl, resolveAgentRelay, resolvePort } from '@podium/runtime/config'
import type { z } from 'zod'
import {
  declareFlags,
  type FlagDeclaration,
  flagsFromZodShape,
  kebabFlag,
  mergeFlags,
  parseFlags,
  withUnknownFlagAs,
} from './argv'
import { readArtifactSource } from './artifact-source'
import { makeOperatorIssueClient, workspaceExitCode } from './operator-client'
import { cliPlanLimitMessage } from './plan-limits'
import { inferRepoPath } from './repo-inference'

/**
 * Flags valid on EVERY registry command, handled by the dispatcher itself and
 * stripped before the (strict) per-command schema sees the args (#345).
 */
const REGISTRY_GLOBAL_FLAGS = declareFlags({
  known: [],
  booleans: ['json', 'help', 'outsideScope'],
})

/**
 * What one registry command accepts: its own zod shape plus the globals above.
 *
 * DERIVED, not listed (POD-3836). This file used to carry a hand-written
 * `BOOL_FLAGS` set that had to name every value-less flag across every command,
 * and a boolean it forgot silently ate the next token as its value — POD-1545
 * was exactly that, `forceUnknownModel` spelled camel in the set and kebab in
 * the schema, so it never matched. The schema already knows; asking it is the
 * only spelling that cannot drift.
 */
export function registryFlags(cmd: { args: unknown } | undefined): FlagDeclaration {
  return cmd
    ? mergeFlags(flagsFromZodShape(cmd.args), REGISTRY_GLOBAL_FLAGS)
    : // No such command: the caller is about to be told so by name, and refusing
      // its flags first would bury that in a less useful error.
      declareFlags({ known: [], open: true })
}

/** A CLI failure that should print as `podium issue: <message>` and exit non-zero. */
export class IssueCliError extends Error {
  /** The process exit code; default 1 (POD-8015: a usage error of a status command is 2). */
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message)
  }
}

/** What one `podium issue` run printed, and the exit code it means. */
export interface IssueCliOutcome {
  readonly output: string
  readonly exitCode: number
}

/**
 * Pure argv → { command, args, positionals }. `--flag value`/`--flag=value`
 * become args; bare tokens after the command are positionals (mapped per command
 * in runIssueCli). A flag the command does not declare is an ERROR naming it and
 * the nearest valid flag — never dropped (POD-3836).
 */
export function parseIssueArgs(
  argv: string[],
  opts?: { tool?: string; commands?: readonly { name: string; args: unknown }[] },
): {
  command?: string
  args: Record<string, unknown>
  positionals: string[]
} {
  const tool = opts?.tool ?? 'issue'
  const commands = opts?.commands ?? ISSUE_COMMANDS
  const [command, ...rest] = argv
  const { args, positionals } = withUnknownFlagAs(
    (m) => new IssueCliError(m),
    () =>
      parseFlags(rest, registryFlags(commands.find((c) => c.name === command)), {
        usage: `podium ${tool}${command ? ` ${command}` : ''}`,
      }),
  )
  return { ...(command ? { command } : {}), args, positionals }
}

/** The verb, without parsing flags — safe on argv that will not parse. */
export function registryCommandOf(argv: readonly string[]): string | undefined {
  const first = argv[0]
  return first != null && !first.startsWith('-') ? first : undefined
}

function helpText(): string {
  const w = Math.max(...ISSUE_COMMANDS.map((c) => c.name.length))
  return [
    'podium issue <command> [--flags]',
    '',
    ...ISSUE_COMMANDS.map((c) => `  ${c.name.padEnd(w)}  ${c.summary}`),
    '',
    'Run `podium issue <command> --help` for that command’s flags.',
  ].join('\n')
}

/** The registry slice per-command help renders (the ISSUE_COMMANDS table). */
interface HelpableCommand {
  name: string
  summary: string
  args: unknown
  positionals?: string[]
  restKey?: string
}

/** Render `podium <tool> <command> --help` from the command's zod object shape:
 *  usage line (positionals from the registry), summary, then one row per flag with a
 *  (required) marker for non-optional keys. Boolean flags render without `<value>`. */
export function commandHelpText(tool: string, cmd: HelpableCommand): string {
  const shape =
    ((cmd.args as { shape?: Record<string, { isOptional?: () => boolean }> }).shape ?? {}) || {}
  const pos = (cmd.positionals ?? [])
    .map((p) => ((shape[p]?.isOptional?.() ?? false) ? `[<${p}>]` : `<${p}>`))
    .join(' ')
  const rest = cmd.restKey ? ` [<${cmd.restKey}>…]` : ''
  const keys = Object.keys(shape)
  const booleans = flagsFromZodShape(cmd.args).booleans
  const flag = (k: string): string => `--${kebabFlag(k)}${booleans.has(k) ? '' : ' <value>'}`
  const w = Math.max(0, ...keys.map((k) => flag(k).length))
  return [
    `Usage: podium ${tool} ${cmd.name}${pos ? ` ${pos}` : ''}${rest}${keys.length ? ' [--flags]' : ''}`,
    '',
    `  ${cmd.summary}`,
    ...(keys.length
      ? [
          '',
          'Flags:',
          ...keys.map((k) => {
            const optional = shape[k]?.isOptional?.() ?? true
            return `  ${flag(k).padEnd(w)}${optional ? '' : '  (required)'}`
          }),
        ]
      : []),
    ...('repoPath' in shape ? ['', '(--repo-path is inferred from the cwd when omitted)'] : []),
  ].join('\n')
}

/** Shared help dispatch for the registry-driven CLIs (issue/spec): handles
 *  `--help`, `help`, and `help <command>`. Returns undefined when not a help request. */
export function registryHelp(
  tool: string,
  commands: readonly HelpableCommand[],
  overview: () => string,
  parsed: { command?: string; args: Record<string, unknown>; positionals: string[] },
): string | undefined {
  const { command, args, positionals } = parsed
  const forCommand = (name: string): string => {
    const cmd = commands.find((c) => c.name === name)
    if (!cmd) throw new IssueCliError(`unknown command: ${name}\n\n${overview()}`)
    return commandHelpText(tool, cmd)
  }
  if (args.help === true) return command && command !== 'help' ? forCommand(command) : overview()
  if (command === 'help') return positionals[0] ? forCommand(positionals[0]) : overview()
  if (!command) return overview()
  return undefined
}

/** Flags valid on EVERY command, handled by the dispatcher itself — stripped before
 *  the (strict) per-command schema sees the args, so they never trip
 *  unrecognized-key rejection (#345). */
export function stripGlobalFlags(args: Record<string, unknown>): Record<string, unknown> {
  const { json: _json, help: _help, outsideScope: _outsideScope, ...rest } = args
  return rest
}

const kebab = (k: string): string => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)

/** Render zod issues for the CLI: unrecognized keys become `unknown flag --x` with a
 *  --help pointer (the strict schemas reject them since #345); everything else keeps
 *  the field: message form. */
export function renderArgIssues(command: string, error: z.ZodError): string {
  return error.issues
    .map((i) =>
      i.code === 'unrecognized_keys'
        ? `unknown flag${i.keys.length > 1 ? 's' : ''} ${i.keys.map((k) => `--${kebab(k)}`).join(', ')} (see \`${command} --help\`)`
        : `${i.path.join('.') || 'args'}: ${i.message}`,
    )
    .join('; ')
}

/** Inject the inferred repo when the command takes a `--repoPath` and none was given.
 *  A command "needs a repo" iff its zod `args` shape has a `repoPath` key; `infer`
 *  (cwd → repo) is only consulted in that case and only when `repoPath` is absent. */
export async function resolveRepoArg(
  command: string,
  args: Record<string, unknown>,
  infer: () => Promise<string | undefined>,
): Promise<Record<string, unknown>> {
  const cmd = ISSUE_COMMANDS.find((c) => c.name === command)
  const shape = (cmd?.args as { shape?: Record<string, unknown> } | undefined)?.shape ?? {}
  if (cmd && 'repoPath' in shape && args.repoPath == null) {
    const inferred = await infer()
    if (inferred) return { ...args, repoPath: inferred }
  }
  return args
}

/** The refusal for positional words a command has no place for: names them, says what
 *  the command does take, and points at quoting for text with spaces. */
function unexpectedPositionals(
  cmd: { name: string; positionals?: string[] },
  words: readonly string[],
): string {
  const quoted = words.map((word) => JSON.stringify(word)).join(' ')
  const takes = cmd.positionals?.length
    ? `takes ${cmd.positionals.map((p) => `<${p}>`).join(' ')} (quote text that has spaces)`
    : 'takes no positional arguments, only --flags'
  return `podium issue ${cmd.name}: unexpected argument${words.length > 1 ? 's' : ''} ${quoted}; it ${takes}. See podium issue ${cmd.name} --help.`
}

/** Resolve + run one issue command; returns the text to print. Failures (unknown
 *  command, invalid args, server errors) THROW — the caller maps them to a non-zero
 *  exit. `--json` renders `{command, ok, data, text}` on one line instead of text. */
export async function runIssueCli(
  argv: string[],
  client: IssueTrpc,
  opts?: { discoveryWaitMs?: number },
): Promise<string> {
  return (await runIssueCliOutcome(argv, client, opts)).output
}

/** {@link runIssueCli} with the exit code a command's result means (POD-8015). */
export async function runIssueCliOutcome(
  argv: string[],
  client: IssueTrpc,
  opts?: { discoveryWaitMs?: number },
): Promise<IssueCliOutcome> {
  const ran = (output: string, exitCode = 0): IssueCliOutcome => ({ output, exitCode })
  // `-h` ≡ `--help`; a leading `--help` reads as the `help` command (no command to attach to).
  const mapped = argv.map((a) => (a === '-h' ? '--help' : a))
  if (mapped[0] === '--help') mapped[0] = 'help'
  const parsedArgs = parseIssueArgs(mapped)
  const { command, args, positionals } = parsedArgs
  const help = registryHelp('issue', ISSUE_COMMANDS, helpText, parsedArgs)
  if (help != null) return ran(help)
  if (!command) return ran(helpText()) // unreachable (registryHelp covers it) — narrows the type
  const cmd = ISSUE_COMMANDS.find((c) => c.name === command)
  if (!cmd) throw new IssueCliError(`unknown command: ${command}\n\n${helpText()}`)
  // Positionals map onto the command's declared keys (flags win on conflict),
  // so `podium issue start 10` ≡ `podium issue start --id 10`.
  for (let i = 0; i < (cmd.positionals?.length ?? 0); i++) {
    const key = cmd.positionals![i]!
    if (args[key] == null && positionals[i] != null) args[key] = positionals[i]
  }
  // Variadic tail (issue #82): leftover positionals join into the command's restKey,
  // so `show 1 2 3` ≡ `show 1 --ids 2,3` (an explicit --ids flag wins).
  if (cmd.restKey && args[cmd.restKey] == null) {
    const rest = positionals.slice(cmd.positionals?.length ?? 0)
    if (rest.length) args[cmd.restKey] = rest.join(',')
  }
  // A word the command has no place for is an ERROR, as an unknown flag is (POD-3836),
  // never dropped (POD-9010): `search scroll` ran with no text at all, read every issue,
  // and its reply cut the machine's link.
  const unplaced = cmd.restKey ? [] : positionals.slice(cmd.positionals?.length ?? 0)
  if (unplaced.length) throw new IssueCliError(unexpectedPositionals(cmd, unplaced))
  // Fill in --repoPath from the cwd when the command takes one and it was omitted.
  // Daemon readiness can precede its first repository report. Wait on
  // reported roots only: never turn the local host or cwd into a placement.
  // Only the direct operator entry enables this; explicit machines need no wait.
  const discoveryDeadline = Date.now() + (opts?.discoveryWaitMs ?? 0)
  const reportedRepo = async (path: string): Promise<string | undefined> => {
    while (true) {
      const repoPath = await inferRepoPath(client, path)
      if (repoPath) return repoPath
      const remaining = discoveryDeadline - Date.now()
      if (command !== 'create' || args.machine != null || remaining <= 0) return undefined
      await new Promise((resolve) => setTimeout(resolve, Math.min(200, remaining)))
    }
  }
  if (
    command === 'create' &&
    args.machine == null &&
    typeof args.repoPath === 'string' &&
    (opts?.discoveryWaitMs ?? 0) > 0
  ) {
    // A read failure must not mask the create endpoint's existing refusal.
    await reportedRepo(args.repoPath).catch((error) => {
      if (workspaceExitCode(error)) throw error
    })
  }
  const resolved = await resolveRepoArg(command, args, () => reportedRepo(process.cwd()))
  const parsed = cmd.args.safeParse(stripGlobalFlags(resolved))
  if (!parsed.success) {
    throw new IssueCliError(
      `invalid args for ${command}: ${renderArgIssues(command, parsed.error)}`,
      cmd.usageExitCode,
    )
  }
  const res = await cmd.run(client, parsed.data as Record<string, unknown>, { readArtifactSource })
  const exitCode = res.exitCode ?? 0
  return ran(
    args.json === true
      ? JSON.stringify({
          command,
          ok: true,
          data: res.data ?? null,
          text: res.text,
          ...(exitCode === 0 ? {} : { exitCode }),
        })
      : res.text,
    exitCode,
  )
}

/** Entry used by scripts/cli.ts: build a client and run, printing the result.
 *  A constrained agent's process gets PODIUM_AGENT_RELAY (a daemon endpoint bound to its
 *  session id) — its calls ride the daemon, which applies scope. Otherwise the operator CLI
 *  talks to the local server directly. `--outside-scope` rides through to the daemon; the
 *  session id is bound in the relay URL, so there is deliberately no `--session` flag.
 *  Ordinary failures exit 1, workspace suspension exits 51 and deletion exits 41; with `--json` the error is a JSON object on stdout. */
export async function issueCliMain(argv: string[]): Promise<void> {
  const relay = resolveAgentRelay()
  const outsideScope = argv.includes('--outside-scope')
  // The session-injected relay wins over PODIUM_STATE_DIR/PODIUM_PORT targeting.
  // Say so instead of silently routing to the session's server (footgun when
  // driving an isolated instance from inside an agent session). Set PODIUM_NO_RELAY=1 to
  // bypass the inherited relay and target this instance directly.
  if (relay && process.env.PODIUM_STATE_DIR)
    console.error(
      'podium issue: routing via this session’s agent relay (PODIUM_STATE_DIR/PODIUM_PORT ignored; set PODIUM_NO_RELAY=1 to target another instance explicitly)',
    )
  const client = relay
    ? makeRelayIssueClient(relay, { outsideScope })
    : makeOperatorIssueClient(localServerUrl(resolvePort()))
  try {
    const outcome = await runIssueCliOutcome(argv, client, {
      discoveryWaitMs: relay ? 0 : 5_000,
    })
    console.log(outcome.output)
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode
  } catch (err) {
    const msg =
      (await cliPlanLimitMessage(err)) ?? (err instanceof Error ? err.message : String(err)) // plan_limit_reached from issue artifact --add.
    if (argv.includes('--json')) {
      const command = registryCommandOf(argv)
      console.log(JSON.stringify({ ...(command ? { command } : {}), ok: false, error: msg }))
    } else {
      console.error(`podium issue: ${msg}`)
    }
    process.exitCode = exitCodeOf(err)
  }
}

/** A failure's exit code: its own when it carries one (a usage error is 2), else 1. */
export function exitCodeOf(err: unknown): number {
  const workspace = workspaceExitCode(err)
  if (workspace) return workspace
  const code = (err as { exitCode?: unknown } | null)?.exitCode
  return typeof code === 'number' && Number.isInteger(code) && code > 0 ? code : 1
}
