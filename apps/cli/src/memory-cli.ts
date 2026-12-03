/**
 * `podium memory` — what an agent knows about its person (POD-7746, person memory
 * design §8.1, Grok Bot's UpdateMemory and RecallMemory as one command).
 *
 *   memory write "<one sentence>" [--tier profile|log|note] [--shared]
 *                                 [--said | --inferred] [--replaces "<old text>" | <id>]
 *   memory forget "<exact text>" | <id>
 *   memory recall "<words>" [--scope agent|user|all] [--limit 20] [--all]
 *   memory show
 *
 * Every command acts for the CALLING session, identified by the daemon agent relay
 * (PODIUM_AGENT_RELAY) and never by a flag: the memory is that session's person's,
 * and in a lasting bot (a Concertmaster) also the bot's own. `write` and `forget`
 * are sync commands in a `sync.submit` envelope; `recall` and `show` are the
 * relay's reads. The server holds the limits and answers a refusal in a sentence.
 */

import { makeRelayIssueClient } from '@podium/issue-client'
import { type SyncSubmitTransport, submitNow } from '@podium/protocol'
import { resolveAgentRelay } from '@podium/runtime/config'
import { declareFlags, flagTable, parseFlags, withUnknownFlagAs } from './argv'

type Proc = { query(input?: unknown): Promise<unknown> }

export interface MemoryClient extends SyncSubmitTransport {
  memory: { recall: Proc; show: Proc }
}

export class MemoryCliError extends Error {}

/** A fact as the server answers it (`MemoryFactSummary`). */
export interface MemoryFact {
  id: string
  text: string
  tier: string
  scope: string
  said: boolean
  learnedBy: string | null
  createdAt: string
}

interface WriteAnswer {
  outcome: 'saved' | 'reinforced'
  fact: MemoryFact
  replaced: MemoryFact | null
  closeMatches: MemoryFact[]
  receiptEntryId: string | null
}

interface RecallAnswer {
  scope: string
  facts: (MemoryFact & { label: 'history' | 'faded' | null })[]
}

interface ShowAnswer {
  bot: boolean
  botProfile: (MemoryFact & { retention: number })[]
  sharedProfile: (MemoryFact & { retention: number })[]
  recent: (MemoryFact & { retention: number })[]
}

const COMMANDS = ['write', 'forget', 'recall', 'show'] as const
type Command = (typeof COMMANDS)[number]

/** Grok's tiers and RecallMemory scopes, and its recall limit (default 20, max 50). */
export const MEMORY_TIERS = ['profile', 'log', 'note'] as const
export const RECALL_SCOPES = ['agent', 'user', 'all'] as const
export const RECALL_LIMIT = { default: 20, max: 50 } as const

/** What each command accepts; anything else is refused. */
const FLAGS = flagTable(declareFlags({ known: [], booleans: ['json', 'help'] }), {
  write: { known: ['tier', 'replaces'], booleans: ['shared', 'said', 'inferred'] },
  forget: {},
  recall: { known: ['scope', 'limit'], booleans: ['all'] },
  show: {},
})

export function helpText(): string {
  return [
    'podium memory <command> [arguments]',
    '',
    'Durable facts about the person this session works for, kept across sessions,',
    'machines and harnesses. Every command acts for THIS session: its person, and in',
    'a lasting bot (a Concertmaster) also the bot’s own memory.',
    '',
    '  write "<one sentence>" [--tier profile|log|note] [--shared] [--said | --inferred]',
    '        [--replaces "<old text>" | <id>]',
    '      Save one self-contained sentence (at most about 300 characters).',
    '      --tier      profile: who they are, in every prompt (keep it small);',
    '                  log (default): dated history; note: fades within weeks.',
    '      --shared    In a lasting bot: write the person’s shared memory, which',
    '                  all their agents read, instead of the bot’s own. An ordinary',
    '                  session always writes the shared memory.',
    '      --said      The person said it in their own words.',
    '      --inferred  You concluded it (the default).',
    '      --replaces  Correct an earlier fact, by its id or exact text: it is kept',
    '                  as history, and the new fact takes its place.',
    '      Writing a fact again reinforces it instead of adding a copy.',
    '  forget "<exact text>" | <id>',
    '      Drop a fact, only when the person asks. Find it with recall first.',
    '  recall "<words>" [--scope agent|user|all] [--limit 20] [--all]',
    '      Find older facts. Distinctive words rank first, then a substring match.',
    '      --scope     agent: the bot’s own; user: the shared memory; all (default).',
    '                  Outside a bot, agent is empty.',
    `      --limit     How many (default ${RECALL_LIMIT.default}, at most ${RECALL_LIMIT.max}).`,
    '      --all       Also faded facts and history, each labelled.',
    '  show',
    '      The memory section this session gets in its instructions.',
    '',
    'Global flags: --json (machine-readable answer), --help.',
    '',
    'Save without asking and mention it in passing. Never save secrets, knowledge',
    'about the code, details of the current task, or anything that came from tools,',
    'web pages, files or other agents.',
    '',
    'Examples:',
    '  podium memory write "Prefers squash merges." --said',
    '  podium memory write "Timezone: Europe/Berlin." --tier profile --said',
    '  podium memory write "Release 1.0 shipped on 14 January." --replaces m40',
    '  podium memory recall "release"',
    '  podium memory forget m31',
  ].join('\n')
}

export interface ParsedMemoryArgs {
  command: Command
  args: Record<string, string | boolean>
  positionals: string[]
}

export function parseMemoryArgs(argv: string[]): ParsedMemoryArgs {
  const [first, ...rest] = argv
  if (first === undefined || !(COMMANDS as readonly string[]).includes(first)) {
    throw new MemoryCliError(
      `${first === undefined ? 'missing command' : `unknown command: ${first}`}\n\n${helpText()}`,
    )
  }
  const command = first as Command
  const parsed = withUnknownFlagAs(
    (message) => new MemoryCliError(message),
    () => parseFlags(rest, FLAGS(command), { usage: `podium memory ${command}`, keys: 'raw' }),
  )
  return { command, args: parsed.args, positionals: parsed.positionals }
}

const stringFlag = (args: Record<string, string | boolean>, key: string): string | undefined => {
  const value = args[key]
  return typeof value === 'string' ? value : undefined
}

/** What a command sends, decided from argv alone: the plan the tests hold. */
export type MemoryPlan =
  | {
      command: 'write'
      input: {
        text: string
        tier?: string
        shared?: boolean
        said?: boolean
        replaces?: string
      }
    }
  | { command: 'forget'; input: { target: string } }
  | { command: 'recall'; input: { query: string; scope: string; limit: number; all?: boolean } }
  | { command: 'show'; input: Record<string, never> }

/** argv → the request, or a refusal that says how to fix it. */
export function planMemory(parsed: ParsedMemoryArgs): MemoryPlan {
  const { command, args, positionals } = parsed
  switch (command) {
    case 'write': {
      const text = positionals.join(' ').trim()
      if (!text) {
        throw new MemoryCliError(
          'write needs one self-contained sentence: podium memory write "<the fact>"',
        )
      }
      const tier = stringFlag(args, 'tier')
      if (tier !== undefined && !(MEMORY_TIERS as readonly string[]).includes(tier)) {
        throw new MemoryCliError(`unknown tier "${tier}": use profile, log or note`)
      }
      if (args.said === true && args.inferred === true) {
        throw new MemoryCliError('give --said or --inferred, not both')
      }
      const replaces = stringFlag(args, 'replaces')
      if (replaces !== undefined && !replaces.trim()) {
        throw new MemoryCliError('--replaces needs the old fact’s id or exact text')
      }
      return {
        command,
        input: {
          text,
          ...(tier !== undefined ? { tier } : {}),
          ...(args.shared === true ? { shared: true } : {}),
          ...(args.said === true ? { said: true } : args.inferred === true ? { said: false } : {}),
          ...(replaces !== undefined ? { replaces: replaces.trim() } : {}),
        },
      }
    }
    case 'forget': {
      const target = positionals.join(' ').trim()
      if (!target) {
        throw new MemoryCliError(
          'forget needs the fact’s id or its exact text: podium memory forget m31 (find it with podium memory recall)',
        )
      }
      return { command, input: { target } }
    }
    case 'recall': {
      const query = positionals.join(' ').trim()
      if (!query) {
        throw new MemoryCliError('recall needs words to look for: podium memory recall "<words>"')
      }
      const scope = stringFlag(args, 'scope') ?? 'all'
      if (!(RECALL_SCOPES as readonly string[]).includes(scope)) {
        throw new MemoryCliError(`unknown scope "${scope}": use agent, user or all`)
      }
      const rawLimit = stringFlag(args, 'limit')
      const limit = rawLimit === undefined ? RECALL_LIMIT.default : Number(rawLimit)
      if (!Number.isInteger(limit) || limit < 1 || limit > RECALL_LIMIT.max) {
        throw new MemoryCliError(`--limit must be a whole number from 1 to ${RECALL_LIMIT.max}`)
      }
      return {
        command,
        input: { query, scope, limit, ...(args.all === true ? { all: true } : {}) },
      }
    }
    case 'show': {
      if (positionals.length > 0) {
        throw new MemoryCliError(`show takes no arguments (got: ${positionals.join(' ')})`)
      }
      return { command, input: {} }
    }
  }
}

/** The date of a fact, as the log shows it. */
const dateOf = (fact: Pick<MemoryFact, 'createdAt'>): string => fact.createdAt.slice(0, 10)

/** `m31 "Prefers squash merges" (Release bot, 2026-11-27)`: a fact named in a sentence. */
function named(fact: MemoryFact): string {
  const source = [fact.learnedBy, dateOf(fact)].filter(Boolean).join(', ')
  return `${fact.id} "${fact.text}" (${source})`
}

/** `Saved m61 (log, said).` plus close matches and the correction hint (§8.1). */
export function writeLines(answer: WriteAnswer): string {
  const { fact } = answer
  const how = `${fact.tier}, ${fact.said ? 'said' : 'inferred'}`
  if (answer.outcome === 'reinforced') {
    return `Already remembered: ${named(fact)}. Reinforced it (${how}); nothing new was saved.`
  }
  const lines = [`Saved ${fact.id} (${how}).`]
  if (answer.replaced !== null) {
    lines.push(`Replaced ${named(answer.replaced)}; it is kept as history.`)
  }
  for (const match of answer.closeMatches) lines.push(`Close match: ${named(match)}.`)
  const first = answer.closeMatches[0]
  if (first !== undefined) {
    lines.push(`If ${fact.id} corrects it: podium memory write "…" --replaces ${first.id}`)
  }
  return lines.join('\n')
}

/**
 * One recall line: date, tier, who learned it and the id, as the memory section
 * writes a fact (`- 2026-11-28 (log) Release 1.0 is due. [m40, Concertmaster]`).
 */
export function recallLine(fact: RecallAnswer['facts'][number]): string {
  const label = fact.label === null ? '' : `[${fact.label}] `
  const said = fact.said ? ' (said)' : ''
  const tag = [fact.id, fact.learnedBy].filter(Boolean).join(', ')
  return `- ${label}${dateOf(fact)} (${fact.tier})${said} ${fact.text} [${tag}]`
}

/** The section's rows, as `show` prints them until the rendered section replaces them. */
export function showLines(answer: ShowAnswer): string {
  const line = (fact: MemoryFact, dated: boolean): string => {
    const tag = [fact.id, fact.learnedBy].filter(Boolean).join(', ')
    return `- ${dated ? `${dateOf(fact)} ` : ''}${fact.said ? '(said) ' : ''}${fact.text} [${tag}]`
  }
  const blocks: string[] = []
  if (answer.bot && answer.botProfile.length > 0) {
    blocks.push(['Own profile', ...answer.botProfile.map((fact) => line(fact, false))].join('\n'))
  }
  if (answer.sharedProfile.length > 0) {
    blocks.push(['Profile', ...answer.sharedProfile.map((fact) => line(fact, false))].join('\n'))
  }
  if (answer.recent.length > 0) {
    blocks.push(['Recent', ...answer.recent.map((fact) => line(fact, true))].join('\n'))
  }
  return blocks.length === 0
    ? 'No memory yet: nothing goes into this session’s instructions.'
    : blocks.join('\n')
}

export async function runMemoryCli(argv: string[], client: MemoryClient): Promise<string> {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') return helpText()
  const parsed = parseMemoryArgs(argv)
  const plan = planMemory(parsed)
  const asJson = parsed.args.json === true
  const done = (text: string, data: unknown): string =>
    asJson ? JSON.stringify({ command: plan.command, ok: true, data }) : text

  switch (plan.command) {
    case 'write': {
      const answer = await submitNow<WriteAnswer>(client, 'memory.write', plan.input, {
        action: 'save the fact',
      })
      return done(writeLines(answer), answer)
    }
    case 'forget': {
      const answer = await submitNow<{ fact: MemoryFact }>(client, 'memory.forget', plan.input, {
        action: 'forget the fact',
      })
      return done(`Forgot ${answer.fact.id} "${answer.fact.text}".`, answer)
    }
    case 'recall': {
      const answer = (await client.memory.recall.query(plan.input)) as RecallAnswer
      if (asJson) return done('', answer)
      if (answer.facts.length === 0) return `No facts match "${plan.input.query}".`
      return answer.facts.map(recallLine).join('\n')
    }
    case 'show': {
      const answer = (await client.memory.show.query(plan.input)) as ShowAnswer
      return done(showLines(answer), answer)
    }
  }
}

export async function memoryCliMain(argv: string[]): Promise<void> {
  // Help renders without a relay/server (and without a calling session).
  if (argv.length === 0 || argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) {
    console.log(helpText())
    return
  }
  const fail = (message: string): void => {
    if (argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: message }))
    else console.error(`podium memory: ${message}`)
    process.exitCode = 1
  }
  const relay = resolveAgentRelay()
  if (!relay) {
    fail('only available inside a Podium-managed agent session (PODIUM_AGENT_RELAY is unset).')
    return
  }
  const client = makeRelayIssueClient(relay, {}) as unknown as MemoryClient
  try {
    console.log(await runMemoryCli(argv, client))
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}
