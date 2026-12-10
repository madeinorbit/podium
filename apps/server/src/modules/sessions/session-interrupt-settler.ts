/**
 * A STOP'S RECORD ENDS WHEN ITS MACHINE COMMAND ENDS (POD-7675), IN EVERY PROCESS THAT WRITES
 * RECORDS (POD-7755).
 *
 * The `session.interrupt` command ends on whichever server process received its result, or in
 * the process whose machine command sweep expired it: a serving process, a worker-only process
 * or the self-hosted background worker child. Its `onCommandEnded` handler runs in the
 * transaction that ended it, and ends the record there with the outcome
 * {@link interruptOutcomeOf} reads from the command. The handler needs only the store and a
 * writer, so the ledger composition (`ledger-composition.ts`) registers it for every store it
 * composes: no relay, no executor and no session service is needed to end a record.
 *
 * What runs the record (the executor, its last bound and its recovery) is
 * `session-interrupt-effect.ts`, in the process that serves the person.
 */

import { createLogger, describeError } from '@podium/logger'
import type { EffectStatus } from '@podium/model'
import type { LedgerWriter } from '@podium/sync'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import { withWriteProvenance } from '../../write-provenance'
import type { EffectOutcome } from '../effects/registry'
import type { MachineCommandView } from '../machine-commands'
import { onCommandEnded } from '../machine-commands/kinds'
import { effectIdOfInterruptCommand, interruptResultOf } from './interrupt-command'

const log = createLogger('server:session-interrupt')

/** What the record's stage says while the command runs: the stop pulled a send back. */
export const RETRACTED = { requested: 'retraction' } as const

const retractedOf = (record: Pick<EffectRow, 'result'>): boolean =>
  (record.result as { requested?: unknown } | null | undefined)?.requested === 'retraction'

export const retractionDone: EffectOutcome = {
  status: 'succeeded',
  result: { ended: 'requested', requested: 'retraction' },
}

export const failed = (code: string, message: string): EffectOutcome => ({
  status: 'failed',
  error: { code, message },
})

const UNREACHABLE =
  'The machine could not be reached in time, so the stop was not delivered; it will not be delivered later.'

/**
 * How a stop's record ends for its command's end. `undefined`: the command has not ended, or it
 * was cancelled by the last bound (whoever cancelled it ends the record).
 */
export function interruptOutcomeOf(
  command: Pick<MachineCommandView, 'state' | 'reason' | 'result'>,
  record: Pick<EffectRow, 'result' | 'cancelRequested'>,
): EffectOutcome | undefined {
  const retracted = retractedOf(record)
  const judged = interruptResultOf(command)
  switch (command.state) {
    case 'succeeded':
      if (judged === 'already') {
        return retracted ? retractionDone : { status: 'succeeded', result: { ended: 'already' } }
      }
      return { status: 'succeeded', result: { ended: 'stopped', requested: 'protocol' } }
    case 'failed':
      if (judged === 'deadline') {
        return failed('deadline', command.reason ?? 'The agent did not stop in time.')
      }
      if (retracted) return retractionDone
      return failed('refused', command.reason ?? 'The machine refused the stop.')
    case 'skipped':
      return retracted ? retractionDone : failed('refused', command.reason ?? 'skipped')
    case 'expired':
      return retracted ? retractionDone : failed('unreachable', UNREACHABLE)
    case 'unknown':
      return {
        status: 'unknown',
        error: {
          code: 'lost',
          message: `The machine lost the stop (${command.reason ?? 'unknown'}); it may or may not have happened.`,
        },
      }
    case 'cancelled':
      return record.cancelRequested ? { status: 'cancelled' } : undefined
    default:
      return undefined
  }
}

export interface SessionInterruptSettlerDeps {
  /** The workspace's store: its effect records. */
  readonly store: SessionStore
  /** The writer a stop's record is settled with (origin `effects.session-interrupt`). */
  readonly writer: Pick<LedgerWriter, 'commit'>
  /** The server's clock, which the record's times are on. */
  readonly now: () => number
}

/** Every store this process writes records for, with what ends their stops' records. */
const settlers = new WeakMap<
  SessionStore,
  (command: MachineCommandView, effectId: string) => Promise<void>
>()

// The record ends when its command ends, in the transaction that ended it (POD-7675).
onCommandEnded('session.interrupt', async (command, { store }) => {
  const effectId = effectIdOfInterruptCommand(command.id)
  if (effectId === undefined) return
  await settlers.get(store)?.(command, effectId)
})

/** End `store`'s stop records when their commands end in this process. */
export function registerSessionInterruptSettler(deps: SessionInterruptSettlerDeps): void {
  const { store } = deps
  const settle = async (id: string, outcome: EffectOutcome): Promise<void> => {
    if (outcome.status === 'running') return
    const settlement =
      outcome.status === 'succeeded'
        ? outcome.result === undefined
          ? {}
          : { result: outcome.result }
        : outcome.status === 'failed' || outcome.status === 'unknown'
          ? outcome.error === undefined
            ? {}
            : { error: outcome.error }
          : {}
    await withWriteProvenance({ causationId: id }, async () => {
      await deps.writer.commit({
        write: async (scope) =>
          await store.effects.settle(
            scope,
            id,
            outcome.status as EffectStatus,
            settlement,
            deps.now(),
          ),
      })
    })
  }

  settlers.set(store, async (command, effectId) => {
    try {
      const record = await store.effects.get(effectId)
      if (record === undefined || record.status !== 'running') return
      const outcome = interruptOutcomeOf(command, record)
      if (outcome !== undefined) await settle(effectId, outcome)
    } catch (error) {
      // The command still ends; the record's last bound ends the record.
      log.warn('a stop could not end its record', { effectId, err: describeError(error) })
    }
  })
}
