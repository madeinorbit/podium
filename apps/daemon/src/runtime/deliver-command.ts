/**
 * THE `session.deliver` AND `session.retract` MACHINE COMMANDS, ON THE MACHINE (POD-8062).
 *
 * `session.deliver` hands one queued row to the session's delivery queue, under the row id as its
 * turn id. The body holds no text and no bytes: the text is the command file `text`, and each
 * attachment the machine does not have yet (a chat upload held on the server) is the command file
 * `upload-<index>`, landed in the session's upload folder under its own id. Then the turn goes
 * exactly as a send frame's does (`sendRuntimeTurn`). The command ends when the delivery queue
 * HOLDS the row (it answers `queued` at once), not when the agent reads it: a busy agent never
 * blocks the session's partition. The queue's delivery events settle the row, as before.
 *
 * - A session this daemon does not drive yet (it is still starting, or the daemon restarted and
 *   has not bound it) is waited for at most {@link SESSION_DELIVER_WAIT_MS}; then the command
 *   ends `failed` `not_running` and nothing was typed.
 * - A command file the server no longer gives ends it `failed` `file-gone`: nothing was typed.
 * - A refused receipt ends it `failed` with the refusal's reason; an unproven one `unverified`.
 *
 * `onRestart: 'repeat'`: the delivery queue is keyed by the row id and keeps a durable journal
 * (`packages/harness/src/driver/delivery-queue.ts`), so a repeat of a row it already took answers
 * from the journal and never types it twice; a row it never took is typed once.
 *
 * `session.retract` pulls a row back from the delivery queue before it is typed.
 */
import { harnessInterrupt } from '@podium/harness'
import {
  type AgentSessionHandle,
  type AttachmentRef,
  injectionPayload,
} from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import { asSessionId, type SessionId } from '@podium/model'
import type { ObservationInputOrigin } from '@podium/protocol'
import {
  SESSION_DELIVER_TEXT_FILE,
  SessionDeliverCommandBody,
  type SessionDeliverCommandResult,
  SessionRetractCommandBody,
  type SessionRetractCommandResult,
  type StagedAttachmentRef,
  sessionDeliverUploadFile,
  type TurnReceipt,
} from '@podium/protocol/daemon'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import type { RuntimeTurnRequest } from './handlers'

const log = createLogger('daemon:session-deliver')

/** How long a delivery waits for the session's driver before it ends `not_running`. */
export const SESSION_DELIVER_WAIT_MS = 60_000

/** How often that wait looks again, besides every change of the session's agent state. */
export const SESSION_DELIVER_CHECK_MS = 500

export interface SessionDeliverCommandDeps {
  /** The driver handle holding the session; `undefined` while there is none. */
  handle(sessionId: SessionId): Pick<AgentSessionHandle, 'cancelDelivery'> | undefined
  /** A driverless shell's terminal, null if absent, undefined for an agent session. */
  shell?(sessionId: SessionId): Promise<ShellTerminal | null | undefined>
  /** Hear every change of a stored agent state, to look again at once. Returns the unsubscribe. */
  onStateChange?(listener: (sessionId: SessionId) => void): () => void
  /** Land one file in the session's upload folder under `source.id`. */
  landUpload(input: {
    sessionId: SessionId
    source: { bytes: Uint8Array; filename: string; mediaType: string; id: string }
  }): Promise<AttachmentRef>
  /** Deliver the turn as a send frame does (`sendRuntimeTurn`). */
  send(turn: RuntimeTurnRequest): Promise<TurnReceipt>
  waitMs?: number
  checkMs?: number
}

/** A driverless shell's live terminal, as a delivery types into it. */
export interface ShellTerminal {
  write(bytes: Uint8Array, origin: ObservationInputOrigin): void
  /**
   * A menu holds the shell (its stored agent state is `needs_user`): bytes typed now would answer
   * the wrong question (#473). Only this daemon knows; the server never holds on its copy.
   */
  waitingForAnswer(): boolean
}

const failed = (reason: string, result?: unknown): CommandRunOutcome =>
  result === undefined ? { state: 'failed', reason } : { state: 'failed', reason, result }

/**
 * Wait until the session has a driver handle: `true`, or `false` after `waitMs`, or `aborted`.
 * A number is the limit (header rule 16); the looks are cheap reads of this daemon's own map.
 */
async function waitForHandle(
  deps: SessionDeliverCommandDeps,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<boolean | 'aborted'> {
  if (signal.aborted) return 'aborted'
  if (deps.handle(sessionId)) return true
  const waitMs = deps.waitMs ?? SESSION_DELIVER_WAIT_MS
  const checkMs = deps.checkMs ?? SESSION_DELIVER_CHECK_MS
  return await new Promise<boolean | 'aborted'>((resolve) => {
    let done = false
    const finish = (answer: boolean | 'aborted') => {
      if (done) return
      done = true
      clearInterval(tick)
      clearTimeout(timer)
      off?.()
      signal.removeEventListener('abort', onAbort)
      resolve(answer)
    }
    const look = () => {
      if (deps.handle(sessionId)) finish(true)
    }
    const onAbort = () => finish('aborted')
    const off = deps.onStateChange?.((changed) => {
      if (changed === sessionId) look()
    })
    const tick = setInterval(look, checkMs)
    tick.unref?.()
    const timer = setTimeout(() => finish(false), waitMs)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * TYPE ONE ROW INTO A DRIVERLESS SHELL (POD-8371, POD-8383), as the server's raw transport typed
 * it: the text inside the bracketed-paste envelope (`injectionPayload`, the one boundary for
 * typed text) and Enter, after the shell's interrupt key for an `interrupt` delivery (a shell's
 * key never exits an idle shell). The errored-turn retry types exactly `continue` and Enter.
 */
function typeIntoShell(
  shell: Pick<ShellTerminal, 'write'>,
  body: SessionDeliverCommandBody,
  text: string,
): void {
  const encoder = new TextEncoder()
  if (body.origin === 'auto_continue') {
    shell.write(encoder.encode('continue\r'), body.origin)
    return
  }
  if (body.delivery === 'interrupt') {
    shell.write(encoder.encode(harnessInterrupt('shell').bytes), body.origin)
  }
  shell.write(encoder.encode(injectionPayload(text, { rawFirstTurn: false }).bytes), body.origin)
  shell.write(encoder.encode('\r'), body.origin)
}

export function sessionDeliverCommand(
  deps: SessionDeliverCommandDeps,
): CommandKindDefinition<SessionDeliverCommandBody> {
  const run = async (
    body: SessionDeliverCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    const sessionId = asSessionId(body.sessionId)
    if (context.signal.aborted) return { state: 'cancelled' }
    const shell = await deps.shell?.(sessionId)
    if (shell === null) return failed('not_running')
    if (shell === undefined) {
      const ready = await waitForHandle(deps, sessionId, context.signal)
      if (ready === 'aborted') return { state: 'cancelled' }
      if (!ready) return failed('not_running')
    }

    // The text and the uploads, read before anything is typed: a read that fails types nothing.
    const read = async (name: string): Promise<Uint8Array | CommandRunOutcome> => {
      try {
        return await context.readFile(name)
      } catch (error) {
        if (context.signal.aborted) return { state: 'cancelled' }
        log.warn('a delivery could not read its file', {
          sessionId,
          name,
          err: error instanceof Error ? error.message : String(error),
        })
        return failed('file-gone')
      }
    }
    const text = await read(SESSION_DELIVER_TEXT_FILE)
    if (!(text instanceof Uint8Array)) return text
    const decoded = new TextDecoder().decode(text)
    if (shell !== undefined) {
      if (context.signal.aborted) return { state: 'cancelled' }
      // A raw write has no journal to prove a crash did not already type it. Never replay an
      // ambiguous retry; the command runner replays a completed result from its own journal.
      if (context.repeated || body.recovery) return failed('unverified')
      // A shell has no driver to stage a file for.
      if (body.attachments?.length) return failed('unsupported')
      // Nothing typed, the row keeps its place: the server asks again (`needs_user` waits).
      if (shell.waitingForAnswer()) return failed('needs_user')
      typeIntoShell(shell, body, decoded)
      return { state: 'succeeded', result: { shellInput: 'typed' } }
    }
    const attachments: StagedAttachmentRef[] = []
    for (const [index, attachment] of (body.attachments ?? []).entries()) {
      if (attachment.path !== undefined) {
        attachments.push({ ...attachment, path: attachment.path })
        continue
      }
      const bytes = await read(sessionDeliverUploadFile(index))
      if (!(bytes instanceof Uint8Array)) return bytes
      try {
        const landed = await deps.landUpload({
          sessionId,
          source: {
            bytes,
            filename: attachment.filename,
            mediaType: attachment.mediaType,
            id: attachment.id,
          },
        })
        attachments.push({ ...attachment, path: landed.path })
      } catch (error) {
        return failed('staging_failed', {
          receipt: {
            outcome: 'refused',
            refusal: {
              reason: 'staging_failed',
              detail: error instanceof Error ? error.message : String(error),
            },
          },
        } satisfies SessionDeliverCommandResult)
      }
    }
    if (context.signal.aborted) return { state: 'cancelled' }

    const receipt = await deps.send({
      sessionId,
      turnId: body.rowId,
      rowId: body.rowId,
      deliveryRecovery: body.recovery === true,
      ...(body.held ? { held: body.held } : {}),
      ...(body.deliveryJournal ? { deliveryJournal: body.deliveryJournal } : {}),
      initialPrompt: body.initialPrompt === true,
      text: decoded,
      origin: body.origin,
      delivery: body.delivery,
      ...(attachments.length ? { attachments } : {}),
    })
    const result: SessionDeliverCommandResult = { receipt }
    switch (receipt.outcome) {
      case 'queued':
      case 'accepted':
        return { state: 'succeeded', result }
      case 'refused':
        return failed(receipt.refusal.reason, result)
      default:
        return failed('unverified', result)
    }
  }

  return { schema: SessionDeliverCommandBody, run, onRestart: 'repeat' }
}

/** `session.retract`: pull the row back from the delivery queue before it is typed. */
export function sessionRetractCommand(
  deps: Pick<SessionDeliverCommandDeps, 'handle'>,
): CommandKindDefinition<SessionRetractCommandBody> {
  const run = async (body: SessionRetractCommandBody): Promise<CommandRunOutcome> => {
    const handle = deps.handle(asSessionId(body.sessionId))
    if (!handle?.cancelDelivery) return failed('not_running')
    let answer: Awaited<ReturnType<NonNullable<typeof handle.cancelDelivery>>>
    try {
      answer = await handle.cancelDelivery(body.rowId)
    } catch (error) {
      return failed(error instanceof Error && error.message ? error.message : 'not_running')
    }
    if ('ok' in answer) {
      return {
        state: 'succeeded',
        result: { withdrawn: true } satisfies SessionRetractCommandResult,
      }
    }
    if (answer.tooLate) {
      return {
        state: 'succeeded',
        result: { withdrawn: false, tooLate: answer.tooLate } satisfies SessionRetractCommandResult,
      }
    }
    // `busy` without a stage is an older queue's "could not retract".
    return failed(answer.reason)
  }
  // A repeat asks the queue again: it answers from what it holds.
  return { schema: SessionRetractCommandBody, run, onRestart: 'repeat' }
}
