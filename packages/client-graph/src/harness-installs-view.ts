/**
 * ONE HARNESS ACTION'S ANSWER IN AN OPEN VIEW (managed installs §8; POD-8026, POD-8074).
 *
 * Two kinds of ask:
 * - the two reads, the Podium home's conversations (`home-info`) and Podium's recorded edits
 *   (`changes`), are machine queries: asked of the machine and answered at once;
 * - every action is a machine command (`harness.<action>`): this creates its record
 *   (`effects.create`; a refusal, such as no right to manage the machine, comes back at once)
 *   and reads how it ended from the record itself as it reaches this device's pool. No timer:
 *   a command waits for its machine as long as its record does, and the view's close stops
 *   the reading.
 *
 * Either way the answer is one {@link HarnessAnswer}, so a screen reads one shape. A change
 * line names a file and what kind of edit it was, never the file's content.
 */
import { randomUUID } from '@podium/client-core/id'
import {
  askMachine,
  isMachineQueryError,
  type MachineQueryApi,
  machineQueryReasonText,
} from '@podium/client-core/machine-queries'
import {
  HARNESS_COMMAND_KINDS,
  type HarnessAction,
  type HarnessActionResult,
  type HarnessCommandChange,
  type HarnessCommandResult,
  type HarnessInstallAction,
  MACHINE_QUERY_KINDS,
  type SyncSubmitTransport,
  submitNow,
} from '@podium/protocol'
import { action, when } from 'mobx'
import type { MachineHarness } from './machine-harness'
import type { EffectModel } from './models'
import { RequestAnswer } from './request-answer'

/** What an open view asks with: the machine queries and `sync.submit`. */
export type HarnessInstallClient = MachineQueryApi & SyncSubmitTransport

/** One of Podium's edits in the person's own folder, as a screen lists it. */
export interface HarnessChangeLine {
  readonly id: number
  readonly path: string
  /** What the edit was: "File created by Podium", "Podium's hooks for 3 events", … */
  readonly summary: string
  readonly status?: 'restored' | 'changed' | 'failed'
  readonly reason?: string
}

/** One answer, from a machine query or a machine command's record. */
export interface HarnessAnswer {
  readonly ok: boolean
  /** The outcome's name; a failure's reason name; `cancelled`. */
  readonly outcome?: string
  readonly error?: string
  readonly version?: string
  readonly pendingSessions?: number
  readonly homeExists?: boolean
  readonly conversations?: HarnessActionResult['conversations']
  readonly changes?: readonly HarnessChangeLine[]
  /** The command record the answer was read from. */
  readonly commandId?: string
}

// side-state: declaration: the two actions that are machine queries, fixed at load
const QUERY_ACTIONS = new Set<HarnessAction>(['home-info', 'changes'])

/**
 * "File created by Podium" and the rest. A query's edit (`changes`) also names the key and the
 * value Podium wrote, as the screens always showed it; a command's result names only the kind.
 */
function changeSummary(edit: {
  readonly kind: HarnessCommandChange['kind']
  readonly path?: readonly string[]
  readonly events?: readonly string[]
  readonly value?: unknown
}): string {
  switch (edit.kind) {
    case 'owned-file':
      return 'File created by Podium'
    case 'hook-handlers':
      return edit.events ? `Podium’s hooks for ${edit.events.length} events` : 'Podium’s hooks'
    case 'json-key':
    case 'toml-array-entry':
      return edit.path
        ? `${edit.path.join('.')} = ${JSON.stringify(edit.value)}`
        : edit.kind === 'json-key'
          ? 'A setting Podium added'
          : 'An entry Podium added'
  }
}

/** A query's answer as a screen reads it. Its edits keep their key, never their value. */
export function answerOfQuery(result: HarnessActionResult): HarnessAnswer {
  return {
    ok: result.ok,
    ...(result.outcome ? { outcome: result.outcome } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.homeExists !== undefined ? { homeExists: result.homeExists } : {}),
    ...(result.conversations ? { conversations: result.conversations } : {}),
    ...(result.changes
      ? {
          changes: result.changes.map((change) => ({
            id: change.id,
            path: change.file,
            summary: changeSummary(change.edit),
            ...(change.status ? { status: change.status } : {}),
            ...(change.reason ? { reason: change.reason } : {}),
          })),
        }
      : {}),
  }
}

/** An ended command's record as a screen reads it. */
export function answerOfCommand(effect: EffectModel): HarnessAnswer {
  const result = (effect.result ?? {}) as HarnessCommandResult
  const facts = {
    commandId: effect.id,
    ...(result.version ? { version: result.version } : {}),
    ...(result.pendingSessions ? { pendingSessions: result.pendingSessions } : {}),
    ...(result.changes
      ? {
          changes: result.changes.map((change) => ({
            id: change.id,
            path: change.path,
            summary: changeSummary({ kind: change.kind }),
            ...(change.status ? { status: change.status } : {}),
            ...(change.reason ? { reason: change.reason } : {}),
          })),
        }
      : {}),
  }
  // A run that fell short (edits not undone) ended its record `failed`, its result kept.
  if (effect.status === 'succeeded') {
    return { ok: true, ...(result.outcome ? { outcome: result.outcome } : {}), ...facts }
  }
  if (effect.status === 'cancelled') return { ok: false, outcome: 'cancelled', ...facts }
  // The reason's declared words, then the machine's own (`detail`), as one sentence or two.
  const words = [effect.error?.message, result.detail].filter(Boolean).join(' ')
  return {
    ok: false,
    ...(effect.error?.code ? { outcome: effect.error.code } : {}),
    error: words || effect.statusText?.line || 'It did not run.',
    ...facts,
  }
}

/** The command kind of an action. */
export function harnessCommandKind(next: HarnessInstallAction): string {
  return HARNESS_COMMAND_KINDS[next]
}

/** An action answer belongs to its open view; machine facts arrive through inventory sync. */
export class HarnessInstallAnswer extends RequestAnswer<HarnessAnswer> {
  /** Stops reading a command's record when the view closes or asks again. */
  private reading: AbortController | undefined

  async run(
    client: HarnessInstallClient,
    row: MachineHarness,
    next: HarnessAction,
    confirmedConversations?: string[],
  ): Promise<void> {
    this.reading?.abort()
    const reading = new AbortController()
    this.reading = reading
    await this.load(async () => {
      if (QUERY_ACTIONS.has(next)) return answerOfQuery(await ask(client, row, next))
      const id = `eff_${randomUUID()}`
      await submitNow(
        client,
        'effects.create',
        {
          id,
          kind: harnessCommandKind(next as HarnessInstallAction),
          target: { kind: 'machine', id: row.machine.id },
          input: {
            harness: row.kind,
            ...(confirmedConversations ? { confirmedConversations } : {}),
          },
        },
        { action: row.actionLabel(next).toLowerCase() },
      )
      return answerOfCommand(await ended(row, id, reading.signal))
    }, true)
  }

  @action override cancel(): void {
    this.reading?.abort()
    super.cancel()
  }

  @action override close(): void {
    this.reading?.abort()
    super.close()
  }
}

async function ask(
  client: HarnessInstallClient,
  row: MachineHarness,
  next: HarnessAction,
): Promise<HarnessActionResult> {
  try {
    return await askMachine(
      client,
      next === 'home-info'
        ? MACHINE_QUERY_KINDS.harnessHomeInfo
        : MACHINE_QUERY_KINDS.harnessChanges,
      row.machine.id,
      { harness: row.kind },
    )
  } catch (error) {
    if (isMachineQueryError(error)) {
      throw new Error(machineQueryReasonText(error, row.machine.name) ?? error.message)
    }
    throw error
  }
}

/** The record `id` on the row's machine once it has ended. Data only: no timer of its own. */
async function ended(row: MachineHarness, id: string, signal: AbortSignal): Promise<EffectModel> {
  let found: EffectModel | undefined
  await when(
    () => {
      const effect = row.machine.commandStatuses.find((record) => record.id === id)
      if (effect === undefined || effect.inFlight) return false
      found = effect
      return true
    },
    { signal },
  )
  if (!found) throw new Error('The answer was not read.')
  return found
}
