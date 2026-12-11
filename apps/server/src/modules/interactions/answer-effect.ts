import { sessionCommandPlaneInputs } from '@podium/commands'
import { asIssueId, type EffectTarget, type SessionId } from '@podium/model'
import type { InteractionAnswer } from '@podium/protocol'
import { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import type { RegistryModules } from '../../relay'
import type { UsersRepository } from '../../store/users'
import { publishedInputOf } from '../effects/published-input'
import type { EffectExecutor, EffectOutcome, EffectRunContext } from '../effects/registry'
import { WRITER_NO_LONGER_ALLOWED, writerPrincipalNow, writingAgentOf } from '../effects/writer'
import type { IssueCaller } from '../issues/command-ctx'
import { issueRegistry } from '../issues/registry'
import { issueTarget } from '../issues/sync-write'
import { issueCommandFailure } from '../issues/work-effects'
import { sessionCommandCtx } from '../sessions/command-ctx'
import {
  type AnswerChoice,
  type InboxPrincipalReference,
  inboxPrincipalFromCommand,
  SYSTEM_INBOX_PRINCIPAL,
} from '../sessions/inbox'
import { NO_TARGET, type SyncWriteTarget } from '../sync-write/registry'

import { SESSION_ANSWER_KIND } from './answer-submit'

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
    interactionId: z.string().min(1).optional(),
    skip: z.literal(true).optional(),
    // Checked against the command plane's own schema at create (`admit`).
    choices: z.array(z.record(z.unknown())).min(1).optional(),
  })
  .strict()

const InteractionAnswerInput = z
  .object({
    via: z.literal('interaction'),
    interactionId: z.string().min(1),
    text: z.string().min(1).optional(),
    answer: z
      .object({ kind: z.string().min(1) })
      .passthrough()
      .optional(),
  })
  .strict()

const IssueAnswer = z.object({ via: z.literal('issue'), text: z.string().trim().min(1) }).strict()

const ToolAnswer = z.object({ via: z.literal('tool'), text: z.string().min(1) }).strict()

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

export interface SessionAnswerEffectDeps {
  modules(): RegistryModules
  /** The writer's account as it is now. */
  users: Pick<UsersRepository, 'get'>
  deliverMenuText: DeliverMenuText
}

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

/** A session this principal may type at, by its full id (the plane's gate). */
async function sessionAnswerTarget(
  modules: RegistryModules,
  deps: Pick<SessionAnswerEffectDeps, 'users'>,
  sessionId: string,
  writer: CommandPrincipal,
): Promise<SyncWriteTarget> {
  if (writer.kind === 'system') return undefined
  const principal = writer
  const plane = await sessionCommandCtx(modules, principal.capability, false, 'trpc')
  try {
    const row = await plane.target(sessionId as SessionId, 'sessions.answerAskUserQuestion')
    return row?.sessionId === sessionId ? NO_TARGET : undefined
  } catch {
    return undefined
  }
}

/** The record's target, decided for `principal`: the issue family for an issue, the plane otherwise. */
async function answerTarget(
  modules: RegistryModules,
  deps: Pick<SessionAnswerEffectDeps, 'users'>,
  target: EffectTarget,
  principal: CommandPrincipal,
): Promise<SyncWriteTarget> {
  if (target.kind === 'issue') {
    const caller = issueCaller(principal)
    if (caller === undefined) return undefined
    return await issueTarget(modules, issueRegistry.defs.answerQuestion, { id: target.id }, caller)
  }
  if (target.kind !== 'session') return undefined
  return await sessionAnswerTarget(modules, deps, target.id, principal)
}

export function registerSessionAnswerEffect(deps: SessionAnswerEffectDeps): void {
  const effects = deps.modules().effects
  if (effects === undefined) throw new Error('session answer: no effects module')

  const run = async (ctx: EffectRunContext<SessionAnswerInput>): Promise<EffectOutcome> => {
    const modules = deps.modules()
    const { record, input } = ctx
    const writer = await writerPrincipalNow(modules, deps.users, record)
    const allowed = writer && (await answerTarget(modules, deps, record.target, writer))
    if (writer === undefined || allowed === undefined || writer.kind === 'system') {
      return failed('unauthorized', WRITER_NO_LONGER_ALLOWED)
    }
    const sessionId = record.target.id as SessionId
    // An answer to the session's process waits for no move (POD-8072): refused while one is open.
    if (
      (input.via === 'menu' || input.via === 'tool') &&
      (await modules.sessions.sessionById(sessionId))?.handoffTargetMachineId
    ) {
      return failed(
        'handoff-open',
        'The session is moving to another machine; try again when it is there',
      )
    }
    switch (input.via) {
      case 'menu': {
        const outcome = await modules.sessions.answerAskUserQuestion({
          // The record's run, after its commit: the server's own.
          writer: modules.sessions.serverWriter,
          sessionId,
          ...(input.interactionId !== undefined ? { interactionId: input.interactionId } : {}),
          ...(input.choices !== undefined ? { choices: input.choices as AnswerChoice[] } : {}),
          ...(input.skip === true ? { skip: true } : {}),
          principal: inboxPrincipalFromCommand(writer),
        })
        return outcome.ok
          ? { status: 'succeeded', result: outcome }
          : failed('not-delivered', outcome.reason ?? 'the answer was not delivered', outcome)
      }
      case 'interaction': {
        const outcome = await modules.interactions.answer({
          id: input.interactionId,
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.answer !== undefined
            ? { answer: input.answer as unknown as InteractionAnswer }
            : {}),
          answeredBy: 'human',
          // The delivery's own principal, as the route always passed it; WHO
          // answered is the record's writer.
          principal: SYSTEM_INBOX_PRINCIPAL,
        })
        return outcome.ok
          ? { status: 'succeeded', result: outcome }
          : failed(outcome.reason, outcome.detail ?? outcome.reason, outcome)
      }
      case 'issue': {
        const caller = issueCaller(writer)
        if (caller === undefined) return failed('unauthorized', WRITER_NO_LONGER_ALLOWED)
        try {
          const result = await modules.issueCommands
            .forEffectRun()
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
              ? await modules.sessions.inboxPrincipalForSession(agent)
              : undefined) ?? inboxPrincipalFromCommand(writer),
        })
        return outcome.ok
          ? { status: 'succeeded', result: outcome }
          : failed('not-delivered', outcome.message, outcome)
      }
    }
  }

  const recover = async (ctx: EffectRunContext<SessionAnswerInput>): Promise<EffectOutcome> => {
    const modules = deps.modules()
    const { input, record } = ctx
    if (input.via === 'interaction') {
      const row = await modules.interactions.get(input.interactionId)
      if (row?.status === 'asked') {
        return failed(
          'interrupted',
          'The server restarted before the answer was sent; nothing was typed.',
        )
      }
      if (row?.status === 'answered' && row.deliveredVia !== 'unverified') {
        return { status: 'succeeded', result: { ok: true } }
      }
      return LOST_TRACK
    }
    if (input.via === 'issue') {
      const issue = await modules.issues.reports.getMeta(record.target.id)
      return issue !== undefined && issue !== null && !issue.needsHuman
        ? { status: 'succeeded', result: { issue } }
        : LOST_TRACK
    }
    return LOST_TRACK
  }

  const executor: EffectExecutor<SessionAnswerInput> = {
    kind: SESSION_ANSWER_KIND,
    input: SessionAnswerInput,
    deadlineMs: SESSION_ANSWER_DEADLINE_MS,
    target: async (target, principal) =>
      await answerTarget(deps.modules(), deps, target, principal),
    admit: async (input, target) => {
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
        const row = await deps.modules().interactions.get(input.interactionId)
        if (row?.sessionId !== target.id) return { kind: 'target-not-found' }
      }
      return undefined
    },
    // The feed shows how it was answered, never the answer.
    publish: publishedInputOf(SESSION_ANSWER_KIND),
    run,
    recover,
  }
  effects.executors.register(executor)
}
