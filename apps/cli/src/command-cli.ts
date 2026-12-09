/**
 * `podium command show|cancel|list` (POD-8015): a machine command's status, as its effect record
 * says. The same words every client app shows, the same exit codes as `podium issue
 * remove-worktree`: 0 succeeded, 1 failed / cancelled / expired / not known, 75 not ended when
 * the wait ran out, 2 usage. Inside an agent session it rides the session's relay.
 */
import {
  type CommandOutcome,
  type CommandStatusClient,
  CommandUsageError,
  cancelCommand,
  type IssueTrpc,
  listCommands,
  makeRelayIssueClient,
  showCommand,
  waitSecondsOf,
} from '@podium/issue-client'
import { machineByRef, type NameableMachine } from '@podium/model'
import { localServerUrl, resolveAgentRelay, resolvePort } from '@podium/runtime/config'
import { declareFlags, MissingFlagValueError, parseFlags, UnknownFlagError } from './argv'
import { exitCodeOf } from './issue-cli'
import { makeOperatorIssueClient } from './operator-client'

const HELP = `podium command — a machine command's status

  show <id> [--wait[=seconds]] [--json]   What it is doing, or how it ended. --wait follows
                                          it until it ends (60 s without a value).
  cancel <id> [--json]                    Cancel it while its kind allows (a worktree removal:
                                          until it starts on the machine).
  list --issue <id> | --session <id> | --machine <name|id> [--json]
                                          The commands about an issue or a session, or handed
                                          to a machine, newest first.

Exit codes: 0 succeeded, 1 failed/cancelled/expired/not known, 75 not ended in time, 2 usage.`

const FLAGS = {
  show: declareFlags({ known: ['wait'], booleans: ['json'] }),
  cancel: declareFlags({ known: [], booleans: ['json'] }),
  list: declareFlags({ known: ['issue', 'session', 'machine'], booleans: ['json'] }),
} as const

type Verb = keyof typeof FLAGS
const isVerb = (word: string | undefined): word is Verb =>
  word !== undefined && Object.hasOwn(FLAGS, word)

/** What `podium command` printed, and the exit code it means. */
export interface CommandCliOutcome {
  readonly output: string
  readonly exitCode: number
}

const usage = (message: string): never => {
  throw new CommandUsageError(`${message}\n\n${HELP}`)
}

function parse(verb: Verb, tokens: readonly string[]) {
  const decl = { ...FLAGS[verb], optionalValues: new Set(verb === 'show' ? ['wait'] : []) }
  try {
    return parseFlags(tokens, decl, { usage: `podium command ${verb}` })
  } catch (err) {
    if (err instanceof UnknownFlagError || err instanceof MissingFlagValueError) usage(err.message)
    throw err
  }
}

async function machineIdOf(client: IssueTrpc, ref: string): Promise<string> {
  if (!client.machines) return ref
  const machines = (await client.machines.list.query({})) as NameableMachine[]
  return machineByRef(machines, ref)?.id ?? ref
}

/** Run one `podium command` line against `client`. */
export async function runCommandCli(
  argv: readonly string[],
  client: IssueTrpc,
): Promise<CommandCliOutcome> {
  const [verb, ...rest] = argv
  if (verb === undefined || verb === 'help' || verb === '--help' || verb === '-h') {
    return { output: HELP, exitCode: 0 }
  }
  if (!isVerb(verb)) return usage(`unknown command: ${verb}`)
  const { args, positionals } = parse(verb, rest)
  const statusClient = client as unknown as CommandStatusClient
  let outcome: CommandOutcome
  if (verb === 'list') {
    if (positionals.length > 0) usage(`list takes no positional argument: ${positionals[0]}`)
    const given = (['issue', 'session', 'machine'] as const).filter(
      (key) => typeof args[key] === 'string',
    )
    if (given.length !== 1) usage('list needs exactly one of --issue, --session or --machine')
    if (typeof args.issue === 'string') {
      const issue = (await client.issues.get.query({ id: args.issue })) as { id: string } | null
      if (!issue) throw new Error(`unknown issue ${args.issue}`)
      outcome = await listCommands(statusClient, { issueId: issue.id })
    } else if (typeof args.session === 'string') {
      outcome = await listCommands(statusClient, { sessionId: args.session })
    } else {
      outcome = await listCommands(statusClient, {
        machineId: await machineIdOf(client, String(args.machine)),
      })
    }
  } else {
    const [id, extra] = positionals
    if (id === undefined) usage(`${verb} needs a command id: podium command ${verb} <id>`)
    if (extra !== undefined) usage(`${verb} takes one command id, not ${extra}`)
    outcome =
      verb === 'show'
        ? await showCommand(statusClient, id as string, waitSecondsOf(args.wait))
        : await cancelCommand(statusClient, id as string)
  }
  const output =
    args.json === true
      ? JSON.stringify({
          command: verb,
          ok: true,
          data: outcome.data,
          text: outcome.text,
          exitCode: outcome.exitCode,
        })
      : outcome.text
  return { output, exitCode: outcome.exitCode }
}

/** Entry from cli.ts: the session's relay inside an agent session, else the local server. */
export async function commandCliMain(argv: string[]): Promise<void> {
  const relay = resolveAgentRelay()
  const client = relay
    ? makeRelayIssueClient(relay, {})
    : makeOperatorIssueClient(localServerUrl(resolvePort()))
  try {
    const outcome = await runCommandCli(argv, client)
    console.log(outcome.output)
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: msg }))
    else console.error(`podium command: ${msg}`)
    process.exitCode = exitCodeOf(err)
  }
}
