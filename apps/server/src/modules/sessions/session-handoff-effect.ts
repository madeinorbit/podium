/**
 * MOVING A SESSION TO ANOTHER MACHINE IS AN EFFECT RECORD (POD-6422, ADR 12 D5), and the move
 * itself is a saved record with machine commands (POD-8072, `handoff/move.ts`).
 *
 *  - RUN: opens the move (`openMove`, rows only, one transaction) as the writer is NOW (an
 *    active account, or an agent's current capability and the member it acts for), and answers
 *    `running`: the move's legs settle the record from their end handlers, in the transaction
 *    that ends each leg, in whichever process applies it. A refusal is `failed` with its
 *    message, and with the classified reason (`unauthorized`, `unreachable`, `unknown-target`)
 *    as the code when it has one, so the old routes rethrow the same refusal.
 *  - SETTLED BY ITS COMMANDS: a running record whose result names its move is never the
 *    runner's again (no recover, no expiry); a server restart changes nothing.
 *  - CANCEL: the move's cancel table (`cancelMove`), in the cancel's unit of work: before the
 *    point of no return the move rolls back; past it the cancel is refused.
 *  - RECOVER: only a run that stopped before its move was stored, so nothing moved.
 *  - THE OLD ROUTES: `sessions.handoff` over tRPC and the relay's `handoff` arm create the record
 *    as their caller and wait for it ({@link handoffThroughEffect}).
 */

import { randomUUID } from 'node:crypto'
import { sessionHandoffInput } from '@podium/commands'
import {
  asMutationId,
  asUserId,
  CLOUD_PLACE,
  CloudPlace,
  type EffectTarget,
  type HandoffRefusalReason,
  type IssueId,
  mintDeviceId,
  type Placement,
  type SessionId,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import type { ApiServices } from '../../api-services'
import { isClientRefusal } from '../../client-error-diagnostics'
import {
  type CommandPrincipal,
  onBehalfOfUser,
  userCommandPrincipal,
} from '../../command-principal'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import type { UsersRepository } from '../../store/users'
import { defineEffectKind } from '../effects/kinds'
import type { EffectExecutor, EffectOutcome } from '../effects/registry'
import type { EffectRun } from '../effects/run-parts'
import { commandEndedContext } from '../machine-commands'
import { SyncWriteRefused } from '../sync-write/entry'
import { NO_TARGET } from '../sync-write/registry'
import { cancelMove } from './handoff/move'
import { openMove, startOnTargetInstead } from './handoff/move-open'
import { HANDOFF_UNKNOWN_SESSION, type HandoffCaller, type HandoffResult } from './handoff/ports'
import { HandoffRefusalError, handoffRefusalOf } from './handoff/refusal'
import { NO_LONGER_ALLOWED } from './lifecycle-wish'

export const SESSION_HANDOFF_KIND = 'session.handoff'

/** A record that has not started by now is not the move its writer asked for. */
export const SESSION_HANDOFF_DEADLINE_MS = 2 * 60 * 1000

/** How long the old routes wait: a handoff may clone the repo on its target. */
export const SESSION_HANDOFF_WAIT_MS = 10 * 60 * 1000

/** The record's input: where the session goes (the session is the target). */
export const SessionHandoffEffectInput = sessionHandoffInput
  .pick({ machineId: true })
  .extend({ cloud: CloudPlace.pick({ size: true, provider: true }).optional() })
  .strict()
  .refine((input) => !input.cloud || input.machineId === CLOUD_PLACE)
export type SessionHandoffEffectInput = z.infer<typeof SessionHandoffEffectInput>

const REFUSAL_REASONS: ReadonlySet<string> = new Set<HandoffRefusalReason>([
  'unauthorized',
  'unreachable',
  'unknown-target',
])

/** The record code of a run that failed rather than refused (POD-7617). */
const HANDOFF_FAULT = 'failed'

/** A run's thrown refusal, kept whole in the record: the classified reason
 *  when it has one, so {@link errorOfRecord} can rebuild the same error. A
 *  refusal written for the caller is `refused`; any other throw is a fault,
 *  recorded as {@link HANDOFF_FAULT} so the caller is not handed its text as a
 *  refusal. */
function failedOf(error: unknown): EffectOutcome {
  const message = error instanceof Error ? error.message : String(error)
  const code = handoffRefusalOf(error) ?? (isClientRefusal(error) ? 'refused' : HANDOFF_FAULT)
  return { status: 'failed', error: { code, message } }
}

/** The error the route always threw for a failed record: a refusal in its own
 *  words, a fault as a plain error, which every transport answers with a
 *  generic sentence. */
export function errorOfRecord(row: Pick<EffectRow, 'error'>): Error {
  const code = row.error?.code ?? 'refused'
  const message = row.error?.message ?? 'handoff failed'
  if (REFUSAL_REASONS.has(code))
    return new HandoffRefusalError(message, code as HandoffRefusalReason)
  if (code === HANDOFF_FAULT) return new Error(message)
  return new TRPCError({ code: 'PRECONDITION_FAILED', message })
}

export interface SessionHandoffEffectDeps extends Pick<EffectRun, 'live' | 'services'> {
  /** The writer's account as it is now. */
  users: Pick<UsersRepository, 'get'>
  /** The workspace's store: the move's rows. */
  store: SessionStore
}

/** The move a running record follows: its result names it once the move is stored. */
const moveIdOf = (record: EffectRow): string | undefined => {
  const result = record.result as { moveId?: unknown } | undefined
  return typeof result?.moveId === 'string' ? result.moveId : undefined
}

/** The writing agent, when an agent wrote it (`session:<id>`). */
const agentOf = (record: EffectRow): SessionId | undefined =>
  record.actor?.startsWith('session:')
    ? (record.actor.slice('session:'.length) as SessionId)
    : undefined

/**
 * The `session.handoff` kind's request half (POD-8161): rows only, in any process. A session
 * that exists may be asked to move (the coordinator's own checks run in the run); a running
 * record that names its move is settled by the move's legs, and cancelled through the move.
 */
export const sessionHandoffKind = defineEffectKind<SessionHandoffEffectInput>({
  kind: SESSION_HANDOFF_KIND,
  // Its parsed form is the input type; zod's input form differs only by the branded id it
  // brands while parsing.
  input: SessionHandoffEffectInput as unknown as z.ZodType<SessionHandoffEffectInput>,
  deadlineMs: SESSION_HANDOFF_DEADLINE_MS,
  target: async (target: EffectTarget, principal: CommandPrincipal, ctx) => {
    if (principal.kind === 'system' || target.kind !== 'session') return undefined
    return (await ctx.store.sessions.getSession(target.id as SessionId)) !== undefined
      ? NO_TARGET
      : undefined
  },
  settledByCommand: (record) => record.status === 'running' && moveIdOf(record) !== undefined,
  cancel: async (sync, record, ctx) => {
    const moveId = record.status === 'running' ? moveIdOf(record) : undefined
    if (moveId === undefined) return undefined
    const move = await ctx.store.machineMoves.get(moveId)
    if (move === undefined || move.outcome !== null) return undefined
    const answer = await sync.ledger.commit({
      write: async (scope) => await cancelMove(commandEndedContext(ctx.store), scope, move),
    })
    if (!answer.result.ok) {
      throw new SyncWriteRefused({
        kind: 'conflict',
        message:
          answer.result.refusal === 'nothing-to-cancel'
            ? 'The move is past the point where it can be undone; it finishes on its own.'
            : 'The move changed; try again.',
      })
    }
    return (await ctx.store.effects.get(record.id)) ?? record
  },
})

export function registerSessionHandoffEffect(deps: SessionHandoffEffectDeps): void {
  const effects = deps.live().effects

  /**
   * The writer as they are NOW, as the coordinator's caller: a person's active
   * account and current role, or an agent's current capability (its session
   * gone, or its human's account disabled, and it may no longer ask).
   */
  const writerOf = async (record: EffectRow): Promise<HandoffCaller | undefined> => {
    if (record.createdBy === null) return undefined
    const user = await deps.users.get(record.createdBy)
    if (!user || user.disabledAt) return undefined
    const agent = agentOf(record)
    if (agent === undefined) {
      const principal = userCommandPrincipal(deps.live().workspaceId, asUserId(user.id), user.role)
      return { capability: principal.capability, principal }
    }
    const sessions = deps.live().sessions
    if (!(await sessions.sessionRowExists(agent))) return undefined
    const capability = await sessions.capabilityForSession(agent)
    const principal = await sessions.principalFor(capability)
    return principal.kind === 'system' ? undefined : { capability, principal }
  }

  const executor: EffectExecutor<SessionHandoffEffectInput> = {
    kind: SESSION_HANDOFF_KIND,
    run: async (ctx) => {
      const caller = await writerOf(ctx.record)
      if (caller === undefined) {
        return { status: 'failed', error: { code: 'refused', message: NO_LONGER_ALLOWED } }
      }
      const agent = agentOf(ctx.record)
      try {
        const sessionId = ctx.record.target.id as SessionId
        const owner = onBehalfOfUser(caller.principal)
        const asker = {
          requestedBy: agent ? `session:${agent}` : `user:${ctx.record.createdBy}`,
          accountableMember: owner,
        }
        if (ctx.input.machineId === CLOUD_PLACE) {
          const { services, store } = deps
          const row = await store.sessions.getSession(sessionId)
          if (!row || row.deletedAt)
            throw new TRPCError({ code: 'NOT_FOUND', message: HANDOFF_UNKNOWN_SESSION })
          if (!owner || row.ownerUserId !== owner)
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Only the session owner can move it to a new sandbox.',
            })
          const task = row.issueId
            ? await services.issues.reports.getMeta(row.issueId as IssueId)
            : undefined
          // This is the existing branch and worktree changing machines. A fresh
          // sandbox gets them through the move, without starting a second agent.
          const sandbox = await services.sandboxes.place({
            by: 'start',
            owner,
            place: { ...ctx.input.cloud, sandbox: 'own' },
            agent: row.agentKind,
            ...(task
              ? {
                  task: {
                    id: task.id as IssueId,
                    ref: await services.issues.reports.niceRef(task),
                    machineId: task.machineId ?? null,
                    place: ctx.input.cloud ? null : (task.cloudPlace ?? null),
                  },
                }
              : {}),
          })
          // A refused move must leave no sandbox, clone or login job behind.
          await store.transact(async () => {
            await sandbox.create()
            await openMove(store, {
              sessionId,
              targetMachineId: sandbox.machineId,
              asker,
              effectId: ctx.record.id,
            })
          })
          return { status: 'running' }
        }
        const move = { sessionId, targetMachineId: ctx.input.machineId, asker }
        if (await startOnTargetInstead(deps.store, move)) {
          const row = await deps.store.sessions.getSession(move.sessionId)
          return { status: 'succeeded', result: { ok: true, newCwd: row?.cwd ?? '' } }
        }
        await openMove(deps.store, { ...move, effectId: ctx.record.id })
        // The move's legs settle the record from here.
        return { status: 'running' }
      } catch (error) {
        return failedOf(error)
      }
    },
    recover: async (ctx) => {
      const row = await deps.live().sessions.sessionById(ctx.record.target.id as SessionId)
      if (row?.machineId === ctx.input.machineId) {
        return { status: 'succeeded', result: { ok: true, newCwd: row.cwd } }
      }
      if (row !== undefined && row.handoffTargetMachineId == null && row.status === 'live') {
        return {
          status: 'failed',
          error: {
            code: 'interrupted',
            message: 'The server stopped during the move; the session is still on its machine.',
          },
        }
      }
      return {
        status: 'unknown',
        error: {
          code: 'lost-track',
          message:
            'The server stopped during the move; check where the session is before moving it again.',
        },
      }
    },
  }
  effects.executors.register(executor)
}

/**
 * `sessions.handoff` through the effect path, as its caller (POD-6422): create a
 * `session.handoff` record, wait for it to settle, and answer the old shape or
 * throw the refusal the route always threw. It never moves a session itself.
 * LEGACY(remove-after: 2027-03): the route's callers are the CLI's
 * `podium session handoff` and apps older than the effect record.
 */
export async function handoffThroughEffect(
  services: Pick<ApiServices, 'syncWrite' | 'effects'>,
  principal: CommandPrincipal,
  input: { sessionId: SessionId; machineId: Placement },
): Promise<HandoffResult> {
  // The coordinator's own first refusal: no ambient operator.
  if (principal.kind === 'system') throw new Error('handoff requires an authenticated caller')
  const id = mintDeviceId('eff_')
  const { reply, cause } = await services.syncWrite.submitDetailed(
    {
      mutationId: asMutationId(`mut_handoff_${randomUUID()}`),
      command: 'effects.create',
      version: 1,
      input: {
        id,
        kind: SESSION_HANDOFF_KIND,
        target: { kind: 'session', id: input.sessionId },
        input: { machineId: input.machineId },
      },
    },
    principal,
    // An agent reaches it over its daemon's relay; a person over tRPC.
    principal.kind === 'agent' ? 'relay' : 'trpc',
  )
  if (reply.outcome !== 'applied') {
    if (cause !== undefined) throw cause
    // A session that does not exist, as the route's pinned throw.
    if (reply.refusal.kind === 'unauthorized' || reply.refusal.kind === 'target-not-found') {
      throw new TRPCError({ code: 'NOT_FOUND', message: HANDOFF_UNKNOWN_SESSION })
    }
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `the handoff was refused (${reply.refusal.kind})`,
    })
  }
  const settled = await services.effects.awaitSettled(id, SESSION_HANDOFF_WAIT_MS)
  if (settled?.status === 'succeeded') return settled.result as HandoffResult
  if (settled?.status === 'failed') throw errorOfRecord(settled)
  throw new TRPCError({
    code: 'TIMEOUT',
    message: `the handoff is ${settled?.status ?? 'unknown'} as effect ${id}; it shows on the session`,
  })
}
