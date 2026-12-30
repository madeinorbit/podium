import { sessionCommandPlaneInputs } from '@podium/commands'
import {
  asIssueId,
  type EffectTarget,
  type IssueId,
  IssueIdField,
  type SessionId,
} from '@podium/model'
import type { InteractionAnswer } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import {
  type CommandPrincipal,
  type ConnectionCommandPrincipal,
  memberVia,
} from '../../command-principal'
import type { UsersRepository } from '../../store/users'
import { guardConnectionReply } from '../assistant-connections/guard'
import { taskOfSession } from '../assistant-connections/reply-check'
import { defineEffectKind } from '../effects/kinds'
import type { EffectExecutor, EffectOutcome, EffectRunContext } from '../effects/registry'
import type { EffectRun } from '../effects/run-parts'
import { WRITER_NO_LONGER_ALLOWED, writerPrincipalNow, writingAgentOf } from '../effects/writer'
import { commandAccess, type IssueCaller } from '../issues/command-ctx'
import { issueRegistry } from '../issues/registry'
import { issueTarget } from '../issues/sync-write'
import { issueCommandFailure } from '../issues/work-effects'
import {
  type AnswerChoice,
  type InboxPrincipalReference,
  inboxPrincipalFromCommand,
  SYSTEM_INBOX_PRINCIPAL,
} from '../sessions/inbox'
import { rowSessionTarget, type SessionGateStore } from '../sessions/session-gate-rows'
import {
  isTargetRefused,
  NO_TARGET,
  refuseTarget,
  type SyncWriteTarget,
} from '../sync-write/registry'

import { type AnswerSettlement, answerOutcomeOf } from './answer-command'
import { SESSION_ANSWER_KIND } from './answer-submit'
import type { LiveAnswers } from './live-answers'

export {
  type AnswerSettled,
  answerRefusalError,
  answerThroughEffect,
  SESSION_ANSWER_KIND,
  SESSION_ANSWER_WAIT_MS,
  settledResult,
} from './answer-submit'

/** An answer that has not started by now would land on a later menu: unrun. */
export const SESSION_ANSWER_DEADLINE_MS = 60_000

const MenuAnswer = z
  .object({
    via: z.literal('menu'),
    interactionId: z.string().min(1).max(4096).optional(),
    skip: z.literal(true).optional(),
    // Checked against the command plane's own schema at create (`admit`).
    choices: z
      .array(z.record(z.string().max(4096), z.unknown()))
      .min(1)
      .max(4096)
      .optional(),
  })
  .strict()

const InteractionAnswerInput = z
  .object({
    via: z.literal('interaction'),
    interactionId: z.string().min(1).max(4096),
    text: z
      .string()
      .min(1)
      .max(256 * 1024)
      .optional(),
    answer: z
      .object({ kind: z.string().min(1).max(4096) })
      .passthrough()
      .optional(),
    /** Answered only while the session that asked sits on this task (POD-6329). */
    task: IssueIdField.optional(),
  })
  .strict()

const IssueAnswer = z
  .object({
    via: z.literal('issue'),
    text: z
      .string()
      .trim()
      .min(1)
      .max(256 * 1024),
    /**
     * The question the caller read (POD-6329): the answer goes only to the one this session
     * asked at this time, and only while that session is still on the task. Absent: whoever
     * asked last (the Tray).
     */
    askedBy: z.string().min(1).max(512).optional(),
    askedAt: z.string().min(1).max(64).optional(),
  })
  .strict()

const ToolAnswer = z
  .object({
    via: z.literal('tool'),
    text: z
      .string()
      .min(1)
      .max(256 * 1024),
  })
  .strict()

export const SessionAnswerInput = z.discriminatedUnion('via', [
  MenuAnswer,
  InteractionAnswerInput,
  IssueAnswer,
  ToolAnswer,
])
export type SessionAnswerInput = z.infer<typeof SessionAnswerInput>

export type DeliverMenuText = (input: {
  sessionId: SessionId
  answer: string
  principal: InboxPrincipalReference
}) => Promise<{ ok: true; choices: unknown; note?: string } | { ok: false; message: string }>

export interface SessionAnswerEffectDeps extends EffectRun {
  /** The workspace's rows: the writer's reach is checked again on them before the run. */
  store: SessionGateStore
  /** The writer's account as it is now. */
  users: Pick<UsersRepository, 'get'>
  deliverMenuText: DeliverMenuText
  /**
   * The question row once the `session.answer` command that applies an ordered answer ended, or
   * as it stands after `timeoutMs` (`awaitAnswerSettled`, POD-8064).
   */
  awaitAnswer(rowId: string, timeoutMs: number, signal: AbortSignal): Promise<AnswerSettlement>
}

/**
 * How long the `interaction` arm waits for an ordered answer's command to end (POD-8064): within
 * the caller's own wait (`SESSION_ANSWER_WAIT_MS`), so the old routes still read the
 * delivery's reply. After it the record says the answer is ordered; the row says the rest.
 */
export const ANSWER_ORDER_WAIT_MS = 45_000

const ASKER_LEFT = 'the session that asked is no longer on this task; nothing was sent'

const failed = (code: string, message: string, result?: unknown): EffectOutcome => ({
  status: 'failed',
  error: { code, message },
  ...(result !== undefined ? { result } : {}),
})

const LOST_TRACK: EffectOutcome = {
  status: 'unknown',
  error: {
    code: 'lost-track',
    message:
      'The server stopped while the answer was being delivered; check the session before answering again.',
  },
}

const issueCaller = (principal: CommandPrincipal): IssueCaller | undefined =>
  principal.kind === 'system' ? undefined : { capability: principal.capability, principal }

/** What the record's target is decided on: rows, and the issue family's own scope check. */
interface AnswerTargetReads {
  readonly store: SessionGateStore
  readonly issues: Parameters<typeof issueTarget>[0]['issues']
}

/** A session this principal may type at, by its full id (the plane's gate, on rows). */
async function sessionAnswerTarget(
  reads: AnswerTargetReads,
  sessionId: string,
  writer: CommandPrincipal,
): Promise<SyncWriteTarget> {
  if (writer.kind === 'system') return undefined
  try {
    const row = await rowSessionTarget(
      reads.store,
      writer,
      sessionId as SessionId,
      'sessions.answerAskUserQuestion',
    )
    return row?.sessionId === sessionId ? NO_TARGET : undefined
  } catch {
    return undefined
  }
}

/**
 * An outside assistant's answer (POD-9278): first a WRITE ON THE TASK by its connection, decided
 * by the guard as every reply is (POD-6328). Then the member it acts for must be allowed to
 * answer there, since the answer is theirs. A session is reached through the task it sits on.
 */
async function connectionAnswerTarget(
  reads: AnswerTargetReads,
  target: EffectTarget,
  principal: ConnectionCommandPrincipal,
): Promise<SyncWriteTarget> {
  const task =
    target.kind === 'issue'
      ? asIssueId(target.id)
      : target.kind === 'session'
        ? await taskOfSession(reads.store, target.id as SessionId)
        : undefined
  if (task === undefined) return undefined
  try {
    await guardConnectionReply(principal, commandAccess(reads.issues), task)
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error
    return refuseTarget({ kind: 'unauthorized', message: error.message })
  }
  return target.kind === 'session'
    ? await sessionAnswerTarget(reads, target.id, memberVia(principal))
    : NO_TARGET
}

/** The record's target, decided for `principal`: the issue family for an issue, the plane otherwise. */
async function answerTarget(
  reads: AnswerTargetReads,
  target: EffectTarget,
  principal: CommandPrincipal,
): Promise<SyncWriteTarget> {
  if (principal.kind === 'connection') return await connectionAnswerTarget(reads, target, principal)
  if (target.kind === 'issue') {
    const caller = issueCaller(principal)
    if (caller === undefined) return undefined
    return await issueTarget(
      { issues: reads.issues },
      issueRegistry.defs.answerQuestion,
      { id: target.id },
      caller,
    )
  }
  if (target.kind !== 'session') return undefined
  return await sessionAnswerTarget(reads, target.id, principal)
}

/** An assistant's answer names the question it read: never keys, never "whatever is asked now". */
const boundToItsQuestion = (input: SessionAnswerInput): boolean =>
  input.via === 'interaction'
    ? input.task !== undefined
    : input.via === 'issue' && input.askedBy !== undefined && input.askedAt !== undefined

/**
 * The `session.answer` kind's request half (POD-8161): who may answer, and what the answer
 * admits, decided from rows in any process. The run half is {@link registerSessionAnswerEffect}.
 */
export const sessionAnswerKind = defineEffectKind<SessionAnswerInput>({
  kind: SESSION_ANSWER_KIND,
  // An outside assistant answers its own tasks' questions (POD-9278), checked at create and run.
  servesConnections: true,
  input: SessionAnswerInput,
  deadlineMs: SESSION_ANSWER_DEADLINE_MS,
  target: async (target, principal, ctx) =>
    await answerTarget({ store: ctx.store, issues: ctx.services.issues }, target, principal),
  admit: async (input, target, principal, ctx) => {
    if (principal.kind === 'connection' && !boundToItsQuestion(input)) {
      return {
        kind: 'invalid',
        message: 'an assistant answers one question it read, by its id and its task',
      }
    }
    if ((input.via === 'issue') !== (target.kind === 'issue')) {
      return {
        kind: 'invalid',
        message: 'an issue answer names its issue; any other names a session',
      }
    }
    if (input.via === 'menu') {
      const parsed = sessionCommandPlaneInputs.answerAskUserQuestion.safeParse({
        sessionId: target.id,
        ...input,
        via: undefined,
      })
      if (!parsed.success) {
        return { kind: 'invalid', details: parsed.error.issues.map((issue) => issue.message) }
      }
    }
    if (input.via === 'interaction') {
      if ((input.text === undefined) === (input.answer === undefined)) {
        return {
          kind: 'invalid',
          message: 'answer takes exactly one of `text` or `answer`',
        }
      }
      // An ask of another session fails as a missing one (no existence oracle).
      const row = await ctx.services.interactions.get(input.interactionId)
      if (row?.sessionId !== target.id) return { kind: 'target-not-found' }
    }
    return undefined
  },
})

export function registerSessionAnswerEffect(deps: SessionAnswerEffectDeps): void {
  const effects = deps.live().effects

  /**
   * The Tray answer's delivery, bound to the question its writer read (POD-6329): checked at the
   * last step before anything is typed, on the asker the command itself is about to answer.
   */
  const toTheQuestionRead =
    (
      input: Extract<SessionAnswerInput, { via: 'issue' }>,
      issueId: IssueId,
    ): LiveAnswers['answerSessionQuestion'] =>
    async (writer, asker, answer, caller) => {
      if (input.askedBy !== undefined || input.askedAt !== undefined) {
        const asked = await deps.services.issues.reports.getMeta(issueId)
        if (
          (input.askedBy !== undefined && input.askedBy !== asker) ||
          (input.askedAt !== undefined && input.askedAt !== asked?.humanQuestionAskedAt)
        ) {
          return { ok: false, message: 'the question changed since it was read; nothing was sent' }
        }
        if ((await taskOfSession(deps.store, asker)) !== issueId) {
          return { ok: false, message: ASKER_LEFT }
        }
      }
      return await deps.live().answers.answerSessionQuestion(writer, asker, answer, caller)
    }

  const run = async (ctx: EffectRunContext<SessionAnswerInput>): Promise<EffectOutcome> => {
    const { services } = deps
    const live = deps.live()
    const { record, input } = ctx
    const writer = await writerPrincipalNow(live, deps.users, record, services.assistantConnections)
    const allowed =
      writer &&
      (await answerTarget({ store: deps.store, issues: services.issues }, record.target, writer))
    if (writer === undefined || allowed === undefined || writer.kind === 'system') {
      return failed('unauthorized', WRITER_NO_LONGER_ALLOWED)
    }
    if (isTargetRefused(allowed)) {
      return failed('unauthorized', allowed.syncWriteRefused.message ?? WRITER_NO_LONGER_ALLOWED)
    }
    // An assistant's answer is its member's from here on, marked with the connection it came
    // through, so what it stores on the way to the agent is checked again (POD-9278).
    const actor = writer.kind === 'connection' ? memberVia(writer) : writer
    const sessionId = record.target.id as SessionId
    // An answer to the session's process waits for no move (POD-8072): refused while one is open.
    if (
      (input.via === 'menu' || input.via === 'tool') &&
      (await live.sessions.sessionById(sessionId))?.handoffTargetMachineId
    ) {
      return failed(
        'handoff-open',
        'The session is moving to another machine; try again when it is there',
      )
    }
    switch (input.via) {
      case 'menu': {
        const outcome = await live.sessions.answerAskUserQuestion({
          // The record's run, after its commit: the server's own.
          writer: live.sessions.serverWriter,
          sessionId,
          ...(input.interactionId !== undefined ? { interactionId: input.interactionId } : {}),
          ...(input.choices !== undefined ? { choices: input.choices as AnswerChoice[] } : {}),
          ...(input.skip === true ? { skip: true } : {}),
          principal: inboxPrincipalFromCommand(actor),
        })
        return outcome.ok
          ? { status: 'succeeded', result: outcome }
          : failed('not-delivered', outcome.reason ?? 'the answer was not delivered', outcome)
      }
      case 'interaction': {
        if (
          input.task !== undefined &&
          (await taskOfSession(deps.store, sessionId)) !== input.task
        ) {
          return failed('asker-left', ASKER_LEFT)
        }
        const asked = await services.interactions.answer(
          {
            id: input.interactionId,
            ...(input.text !== undefined ? { text: input.text } : {}),
            ...(input.answer !== undefined
              ? { answer: input.answer as unknown as InteractionAnswer }
              : {}),
            answeredBy: 'human',
            // The delivery's own principal, as the route always passed it; WHO
            // answered is the record's writer.
            principal: {
              ...SYSTEM_INBOX_PRINCIPAL,
              ...(actor.kind === 'user' && actor.via ? { viaConnection: actor.via } : {}),
            },
            ...(actor.kind === 'user' ? { person: inboxPrincipalFromCommand(actor) } : {}),
          },
          // Typed into the resident session where the driver does not apply it (POD-8167).
          live.answers,
        )
        // ORDERED, NOT CONFIRMED (POD-8064): the driver applies it as a machine command. Wait for
        // its end through the question's row, at most ANSWER_ORDER_WAIT_MS, and answer the row's
        // state; nothing here holds the command.
        const outcome =
          asked.ok && asked.ordered === true
            ? answerOutcomeOf(
                await deps.awaitAnswer(input.interactionId, ANSWER_ORDER_WAIT_MS, ctx.signal),
              )
            : asked
        return outcome.ok
          ? { status: 'succeeded', result: outcome }
          : failed(outcome.reason, outcome.detail ?? outcome.reason, outcome)
      }
      case 'issue': {
        const caller = issueCaller(actor)
        if (caller === undefined) return failed('unauthorized', WRITER_NO_LONGER_ALLOWED)
        try {
          // The tray's answer is typed into the asking session: this process's (POD-8167).
          const result = await services.issueCommands
            .forEffectRun({
              answerSessionQuestion: toTheQuestionRead(input, asIssueId(record.target.id)),
            })
            .run(caller, 'answerQuestion', issueRegistry.defs.answerQuestion, {
              id: asIssueId(record.target.id),
              answer: input.text,
            })
          return { status: 'succeeded', result }
        } catch (error) {
          return issueCommandFailure(error)
        }
      }
      case 'tool': {
        const agent = writingAgentOf(record)
        const outcome = await deps.deliverMenuText({
          sessionId,
          answer: input.text,
          principal:
            (agent !== undefined
              ? await live.sessions.inboxPrincipalForSession(agent)
              : undefined) ?? inboxPrincipalFromCommand(actor),
        })
        return outcome.ok
          ? { status: 'succeeded', result: outcome }
          : failed('not-delivered', outcome.message, outcome)
      }
    }
  }

  const recover = async (ctx: EffectRunContext<SessionAnswerInput>): Promise<EffectOutcome> => {
    const { services } = deps
    const { input, record } = ctx
    if (input.via === 'interaction') {
      const row = await services.interactions.get(input.interactionId)
      if (row?.status === 'asked') {
        return failed(
          'interrupted',
          'The server restarted before the answer was sent; nothing was typed.',
        )
      }
      // Ordered: its machine command applies it, and its end writes the row (POD-8064).
      if (row?.status === 'answered' && row.deliveredVia === 'ordered') {
        return { status: 'succeeded', result: { ok: true, ordered: true } }
      }
      if (row?.status === 'answered' && row.deliveredVia !== 'unverified') {
        return { status: 'succeeded', result: { ok: true } }
      }
      return LOST_TRACK
    }
    if (input.via === 'issue') {
      const issue = await services.issues.reports.getMeta(record.target.id)
      return issue !== undefined && issue !== null && !issue.needsHuman
        ? { status: 'succeeded', result: { issue } }
        : LOST_TRACK
    }
    return LOST_TRACK
  }

  const executor: EffectExecutor<SessionAnswerInput> = {
    kind: SESSION_ANSWER_KIND,
    run,
    recover,
  }
  effects.executors.register(executor)
}
