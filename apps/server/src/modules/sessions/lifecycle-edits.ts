/**
 * THE SESSION LIFECYCLE EDITS, ON ROWS (POD-6356, POD-8161): stop, hibernate, resurrect, kill,
 * create, resume, interrupt, configure, answer and a send's explicit wake, each a write on the
 * sync entry point (`records.session.*`, `effects.create`) or a record in the send's own unit.
 * No session object and no daemon link: any process serves them, and the process holding the
 * session's machine link acts on what they write.
 */

import { randomUUID } from 'node:crypto'
import { mintDeviceId, type SessionId } from '@podium/model'
import type { SyncSubmitReply } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import type { ApiEffects, ApiServices } from '../../api-services'
import { refusalKindCode } from '../../client-refusal'
import {
  attributionOf,
  type CommandPrincipal,
  connectionActor,
  onBehalfOfUser,
} from '../../command-principal'
import type { SessionStore } from '../../store'
import { answerThroughEffect, settledResult } from '../interactions/answer-submit'
import type { PendingUploadStore } from '../issues/pending-uploads'
import type { SyncWriteEntry } from '../sync-write/entry'
import type { LifecycleEditsPort } from './command-plane'
import { configureThroughEffect } from './configure-submit'
import { interruptThroughEffect } from './interrupt-submit'
import { createThroughLaunchEffect, resumeThroughLaunchEffect } from './launch-submit'
import type { SessionWriter } from './lifecycle'
import {
  type LifecycleWishes,
  refusedEdit,
  routeMutationId,
  type SelfStopMarks,
  snapshotOf,
} from './lifecycle-wish'
import { SESSION_LAUNCH_KIND } from './session-launch-kind'

/** How often a kill re-reads the revision after a concurrent edit. */
const REVISION_ATTEMPTS = 3

/** What the lifecycle edits write through: rows and records, in any process (POD-8161). */
export interface LifecycleEditParts {
  readonly syncWrite: Pick<SyncWriteEntry, 'submitDetailed'>
  readonly effects: Pick<ApiEffects, 'awaitSettled' | 'createInUnit'>
  readonly pendingUploads: Pick<PendingUploadStore, 'put' | 'discard'>
  readonly lifecycleWishes: Pick<LifecycleWishes, 'desire'>
  /** The session's lifecycle revision now, read from its row. */
  revisionOf(sessionId: SessionId): Promise<number | undefined>
  /**
   * The machine process's self-stop marks (`lifecycle-wish.ts`): taken first when an agent stops
   * itself over its relay. Absent in an api process, which holds no controller.
   */
  readonly selfStops?: SelfStopMarks
}

/** The lifecycle edits as `principal` (`records.session` and `effects.create` on the entry
 *  point) for the session routes (POD-6417). */
export function lifecycleEditsFor(
  parts: LifecycleEditParts,
  principal: CommandPrincipal,
  overrideScope: boolean | undefined,
  /** The send's own writer, for the wake record it creates in its unit. */
  writer?: SessionWriter,
): LifecycleEditsPort {
  const submit = async (command: string, input: unknown) =>
    (
      await parts.syncWrite.submitDetailed(
        {
          mutationId: routeMutationId(),
          command,
          version: 1,
          input,
          ...(overrideScope === true ? { confirmed: true as const } : {}),
        },
        principal,
        'trpc',
      )
    ).reply
  /**
   * Submit `command` against the record's current revision. A `conflict` means a
   * newer edit landed between the read and the submit; the route asks again, as
   * the app's outbox does, a bounded number of times.
   */
  const submitAtRevision = async (
    sessionId: SessionId,
    command: string,
    input: (revision: number) => Record<string, unknown>,
  ): Promise<SyncSubmitReply | undefined> => {
    let reply: SyncSubmitReply | undefined
    for (let attempt = 0; attempt < REVISION_ATTEMPTS; attempt++) {
      const revision = await parts.revisionOf(sessionId)
      if (revision === undefined) return undefined
      reply = await submit(command, input(revision))
      if (reply.outcome === 'applied' || reply.refusal.kind !== 'conflict') return reply
    }
    return reply
  }
  return {
    // A wish, by row (POD-8158): written here, acted on by the process that holds the
    // session's machine link. In this process the controller's self-stop mark is taken first.
    desire: async (sessionId, desired, force) =>
      await parts.lifecycleWishes.desire(principal, overrideScope, sessionId, desired, force, {
        selfStops: parts.selfStops,
      }),
    kill: async (sessionId) => {
      const reply = await submitAtRevision(sessionId, 'records.session.remove', (revision) => ({
        id: sessionId,
        expectedRevision: revision,
      }))
      // No row: already gone, which is kill's pinned no-op.
      if (reply === undefined || reply.outcome === 'applied') return
      if (reply.refusal.kind === 'target-not-found') return
      throw new TRPCError({
        code: refusalKindCode(reply.refusal.kind),
        message: refusedEdit(reply.refusal).reason,
      })
    },
    // `sessions.create` as a `session.launch` effect record (POD-6398).
    create: async (input) => await createThroughLaunchEffect(parts, principal, input),
    // `sessions.interrupt` as a `session.interrupt` effect record (POD-6397).
    interrupt: async (input) => await interruptThroughEffect(parts, principal, input),
    // `sessions.configure` as a `session.configure` machine command (POD-8065).
    configure: async (input) => await configureThroughEffect(parts, principal, input),
    // `sessions.answerAskUserQuestion` as a `session.answer` record (POD-6415).
    answer: async ({ sessionId, interactionId, choices, skip }) => {
      const settled = await answerThroughEffect(
        parts,
        principal,
        { kind: 'session', id: sessionId },
        {
          via: 'menu',
          ...(interactionId !== undefined ? { interactionId } : {}),
          ...(choices !== undefined ? { choices: choices as Record<string, unknown>[] } : {}),
          ...(skip === true ? { skip: true } : {}),
        },
        overrideScope ? { confirmed: true } : {},
      )
      if (settled.kind === 'refused') return { ok: false }
      const answer = settledResult(settled)
      return 'result' in answer
        ? (answer.result as { ok: boolean; reason?: string })
        : { ok: false, reason: answer.message }
    },
    // `sessions.resume` as a `session.launch` record with a resume ref (POD-6416).
    resume: async (input) => await resumeThroughLaunchEffect(parts, principal, input),
    // A chat send's explicit wake (POD-6415): a `session.launch` resume record
    // created in the SEND's own unit of work, under a fresh target id; its run
    // lands on the parked row that holds the conversation and wakes it with
    // the caller's choice.
    wakeWith: async ({ session, wake }) => {
      if (writer === undefined) throw new Error('a wake is created in its send: no writer')
      await parts.effects.createInUnit(writer, {
        id: mintDeviceId('eff_'),
        kind: SESSION_LAUNCH_KIND,
        target: { kind: 'session', id: randomUUID() },
        input: {
          agentKind: session.agentKind,
          cwd: session.cwd,
          resume: session.resume,
          conversationId: session.resume.value,
          ...(session.machineId !== undefined ? { machineId: session.machineId } : {}),
          wake,
        },
        createdBy: onBehalfOfUser(principal),
        // Woken for the member by their assistant (POD-9317): the run asks whether it is still
        // connected before it starts anything.
        actor:
          principal.kind === 'user' && principal.via
            ? connectionActor(principal.via)
            : attributionOf(principal).actor,
      })
    },
  }
}

/** The edits' parts in any process: the api services and the session's row. */
export function rowLifecycleEditParts(
  store: Pick<SessionStore, 'sessions'>,
  services: Pick<ApiServices, 'syncWrite' | 'effects' | 'pendingUploads' | 'lifecycleWishes'>,
): LifecycleEditParts {
  return {
    syncWrite: services.syncWrite,
    effects: services.effects,
    pendingUploads: services.pendingUploads,
    lifecycleWishes: services.lifecycleWishes,
    revisionOf: async (sessionId) =>
      snapshotOf(await store.sessions.getSession(sessionId))?.lifecycle.revision,
  }
}
