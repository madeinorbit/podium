/**
 * A MACHINE COMMAND'S STATUS ON THE COMMAND LINE (POD-8015).
 *
 * `podium issue remove-worktree` and `podium command show|cancel|list` read a machine command's
 * effect record through `effects.wait` and `effects.list`, which the operator's server and an
 * agent's relay both serve, and write through `sync.submit` (`effects.create`, `effects.cancel`).
 * The words are the ones every client app shows: the kind's declaration in
 * `@podium/protocol/command-status`.
 *
 * EXIT CODES. 0: it succeeded (or a list, or an accepted cancel). 1: it failed, was cancelled,
 * expired, or it is not known whether it happened. 75: it had not ended when the wait ran out
 * (EX_TEMPFAIL: ask again with `podium command show <id> --wait`). 2: a usage error.
 */

import { type SyncSubmitTransport, submitNow } from '@podium/protocol'
import {
  type CommandStatusText,
  commandStatusOf,
  commandStatusText,
  worktreeFreeStatus,
} from '@podium/protocol/command-status'

/** The longest one `effects.wait` call waits; the server refuses more. */
export const COMMAND_WAIT_CALL_MS = 25_000
/** `--wait` with no value. */
export const COMMAND_WAIT_DEFAULT_S = 60
/** The most seconds `--wait=<s>` takes. */
export const COMMAND_WAIT_MAX_S = 3600

export const EXIT_SUCCEEDED = 0
export const EXIT_ENDED_OTHERWISE = 1
export const EXIT_USAGE = 2
export const EXIT_NOT_ENDED = 75

/** A machine command's record as `effects.wait` answers it. */
export interface CommandRecordWire {
  readonly id: string
  readonly kind: string
  readonly target: { readonly kind: string; readonly id: string }
  readonly machineId?: string
  readonly cancelRequested: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly revision: number
  readonly result?: unknown
  readonly effect: {
    readonly status: string
    readonly stage?: string
    readonly error?: { readonly code: string; readonly message: string }
    readonly deadline?: string
  }
}

export interface CommandRecordReply {
  readonly record: CommandRecordWire
  readonly machineOnline?: boolean
  readonly machineName?: string
}

interface Query {
  query(input: unknown): Promise<unknown>
}

/** What these commands call: the effects reads and the sync write entry point. */
export interface CommandStatusClient {
  readonly effects?: { readonly wait: Query; readonly list: Query }
  readonly sync?: SyncSubmitTransport['sync']
}

/** A usage error: exits 2. */
export class CommandUsageError extends Error {
  readonly exitCode = EXIT_USAGE
  constructor(message: string) {
    super(message)
    this.name = 'CommandUsageError'
  }
}

/** `--wait`, `--wait=30`, `--wait 30`: the seconds to wait, or `undefined` for no wait. */
export function waitSecondsOf(value: unknown): number | undefined {
  if (value === undefined || value === false || value === 'false') return undefined
  if (value === true || value === 'true') return COMMAND_WAIT_DEFAULT_S
  const seconds = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > COMMAND_WAIT_MAX_S) {
    throw new CommandUsageError(
      `--wait takes a number of seconds from 0 to ${COMMAND_WAIT_MAX_S} (got ${String(value)})`,
    )
  }
  return seconds
}

const ENDED = new Set(['succeeded', 'failed', 'cancelled', 'expired', 'unknown'])

export const isEnded = (status: string): boolean => ENDED.has(status)

/** The exit code a record's status means. */
export function commandExitCode(status: string): number {
  if (status === 'succeeded') return EXIT_SUCCEEDED
  return isEnded(status) ? EXIT_ENDED_OTHERWISE : EXIT_NOT_ENDED
}

function effectsOf(client: CommandStatusClient): NonNullable<CommandStatusClient['effects']> {
  if (client.effects === undefined) {
    throw new Error('this server does not serve machine command status; update it')
  }
  return client.effects
}

/** One record as it stands now. */
export async function readCommand(
  client: CommandStatusClient,
  id: string,
): Promise<CommandRecordReply> {
  return (await effectsOf(client).wait.query({ id, waitMs: 0 })) as CommandRecordReply
}

/**
 * The record once it has ended, or as it stands when `seconds` run out. One `effects.wait` call
 * holds at most 25 s on the server, so a longer wait asks again; each call answers early only
 * when the record ended.
 */
export async function waitForCommand(
  client: CommandStatusClient,
  id: string,
  seconds: number,
  now: () => number = Date.now,
): Promise<CommandRecordReply> {
  const deadline = now() + seconds * 1000
  let reply = await readCommand(client, id)
  while (!isEnded(reply.record.effect.status)) {
    const left = deadline - now()
    if (left <= 0) break
    reply = (await effectsOf(client).wait.query({
      id,
      waitMs: Math.min(COMMAND_WAIT_CALL_MS, left),
    })) as CommandRecordReply
  }
  return reply
}

/** How long a start is followed while its machine is there: a start may clone a repository. */
export const START_FOLLOW_S = 600

/**
 * A start's record (POD-8365), followed while its machine is there: the record once the start
 * ended, or as it stands when its machine is away (it waits for it there) or `seconds` run out.
 */
export async function followStart(
  client: CommandStatusClient,
  id: string,
  seconds: number = START_FOLLOW_S,
  now: () => number = Date.now,
): Promise<CommandRecordReply> {
  const deadline = now() + seconds * 1000
  let reply = await readCommand(client, id)
  while (!isEnded(reply.record.effect.status) && reply.machineOnline !== false) {
    const left = deadline - now()
    if (left <= 0) break
    reply = (await effectsOf(client).wait.query({
      id,
      waitMs: Math.min(COMMAND_WAIT_CALL_MS, left),
    })) as CommandRecordReply
  }
  return reply
}

/** How a followed start stands: its result, or the line it waits on and how to follow it. */
export type StartOutcome = { readonly result: unknown } | { readonly waiting: string }

/**
 * A start that answered at once with its record (POD-8365), followed ({@link followStart}): its
 * result once it started, its failure thrown with the record's words, or what it waits for.
 */
export async function startOutcome(
  client: CommandStatusClient,
  id: string,
  seconds?: number,
): Promise<StartOutcome> {
  const reply = await followStart(client, id, seconds)
  const status = reply.record.effect.status
  if (status === 'succeeded') return { result: reply.record.result }
  const line = commandText(reply).line
  if (isEnded(status)) throw new Error(line)
  return { waiting: `${line} (follow: podium command show ${id} --wait)` }
}

/** The record's words, as every client app shows them. */
export function commandText(reply: CommandRecordReply): CommandStatusText {
  const { record } = reply
  return commandStatusText(commandStatusOf(record.kind), {
    kind: record.kind,
    status: record.effect.status,
    stage: record.effect.stage,
    error: record.effect.error,
    result: record.result,
    cancelRequested: record.cancelRequested,
    deadline: record.effect.deadline,
    machineOnline: reply.machineOnline,
    machineName: reply.machineName,
    formatTime: (iso) => iso,
  })
}

/** One record for a person: its id, title and line, then its detail. */
export function renderCommand(reply: CommandRecordReply): string {
  const text = commandText(reply)
  const head = `${reply.record.id}  ${text.title}: ${text.line}`
  return text.detail?.length ? `${head}\n${text.detail.join('\n')}` : head
}

/** What a command line verb answers: its text, its data, and its exit code. */
export interface CommandOutcome {
  readonly text: string
  readonly data: unknown
  readonly exitCode: number
}

/** A record's answer: shown, with the exit code its status means. */
export function outcomeOf(reply: CommandRecordReply): CommandOutcome {
  return {
    text: renderCommand(reply),
    data: { ...reply, text: commandText(reply) },
    exitCode: commandExitCode(reply.record.effect.status),
  }
}

/** `podium command show <id> [--wait[=s]]`. */
export async function showCommand(
  client: CommandStatusClient,
  id: string,
  waitSeconds: number | undefined,
): Promise<CommandOutcome> {
  const reply =
    waitSeconds === undefined
      ? await readCommand(client, id)
      : await waitForCommand(client, id, waitSeconds)
  return outcomeOf(reply)
}

/** `podium command cancel <id>`: 0 once the cancel is accepted; a refusal says why. */
export async function cancelCommand(
  client: CommandStatusClient,
  id: string,
): Promise<CommandOutcome> {
  await submitNow(client as SyncSubmitTransport, 'effects.cancel', { id }, { action: 'cancel it' })
  const reply = await readCommand(client, id)
  return { ...outcomeOf(reply), exitCode: EXIT_SUCCEEDED }
}

/** `podium command list --issue <ref> | --session <id> | --machine <id>`. */
export async function listCommands(
  client: CommandStatusClient,
  of: { issueId: string } | { sessionId: string } | { machineId: string },
): Promise<CommandOutcome> {
  const replies = (await effectsOf(client).list.query(of)) as CommandRecordReply[]
  return {
    text: replies.length === 0 ? 'no machine commands' : replies.map(renderCommand).join('\n'),
    data: replies.map((reply) => ({ ...reply, text: commandText(reply) })),
    exitCode: EXIT_SUCCEEDED,
  }
}

/**
 * `podium issue remove-worktree <ref> [--wait[=s]]`: ask for the removal (the server checks it
 * as it checks its own, and a refusal says why), then answer the record, after the wait.
 */
export async function removeWorktree(
  client: CommandStatusClient,
  issueId: string,
  waitSeconds: number | undefined,
  mintId: () => string,
  forced = false,
): Promise<CommandOutcome> {
  const id = mintId()
  await submitNow(
    client as SyncSubmitTransport,
    'effects.create',
    {
      id,
      kind: worktreeFreeStatus.kind,
      target: { kind: 'issue', id: issueId },
      input: forced ? { forced: true } : {},
    },
    { action: 'remove the worktree' },
  )
  if (waitSeconds === undefined) {
    const outcome = outcomeOf(await readCommand(client, id))
    return {
      ...outcome,
      text: `${outcome.text}\nFollow it with: podium command show ${id} --wait`,
      exitCode: EXIT_SUCCEEDED,
    }
  }
  return outcomeOf(await waitForCommand(client, id, waitSeconds))
}
