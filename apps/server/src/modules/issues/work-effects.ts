/**
 * THE ISSUE COMMANDS THAT ACT ON MACHINES, AS EFFECT RECORDS (POD-6414, ADR 12
 * D5 E2).
 *
 * Starting an issue's work, stopping it, adding a session or a shell, cleaning
 * up its worktree and refreshing its assistant all do work outside
 * the database inside the request: a git worktree, a daemon spawn or stop, a
 * daemon's read of a branch tip, an LLM call. None of that may run inside the
 * sync write entry point's unit of work. So each is a one-off effect: a record
 * of its own kind, targeting the issue, created through `effects.create`, which
 * the runner hands to the executor below once it commits.
 *
 *   issue.begin       `issues.start`: worktree, then the first session
 *   issue.addSession  `issues.addSession` and `issues.addShell` (`shell: true`)
 *   issue.stop        `issues.stop`: every member stopped, then the worktree freed
 *   issue.cleanup     `issues.cleanup`: worktree and branch removed
 *   issue.assistant   `issues.refreshAssistant`: the LLM call
 *
 * THE WRITER AS THEY ARE NOW. Every run re-reads who wrote the record: a
 * person's active account and current role, or an agent's current capability
 * (its session's scope, delegated by its human, whose account must still be
 * active). A writer who has lost the right since is refused at run time.
 *
 * SPAWNS ARE ONCE PER ID (session.launch semantics). `issue.begin` and
 * `issue.addSession` carry the new session's id, minted on the device (or by
 * the old route). A session row already under it means an earlier run got as
 * far as the spawn: `succeeded`, nothing started. Before a spawn the writer's
 * machine `use` on the issue's machine is checked again, narrowed by the
 * writing agent's delegation.
 *
 * STOP WRITES THE DESIRED STATE. `issue.stop` never calls a stop service: it
 * writes `desired: stopped` on each member's session record through
 * `records.session.edit` as the writer, waits for the lifecycle controller's
 * action on that revision, then frees the worktree. The writing agent's own
 * session, when it is a member, is stopped last and only after its reply is on
 * the wire: the answer carries `deferredKill`, and the relay's reply hook
 * writes its `desired: stopped` (`finishSelfStop`).
 *
 * The other kinds run the issue command's own handler (`registry.ts`) with the
 * record's input and the issue as its id, so every check and every answer is
 * the one the command always had.
 *
 *  - TARGET: the issue command's own scope check on the record's issue.
 *  - READY: a daemon for the issue's machine (any machine for an issue placed
 *    nowhere yet). The assistant needs none, and neither does a stop: it writes
 *    desired states, and a member whose machine is away stops when it attaches.
 *  - RECOVER: check the world where it can say (the session row exists; the
 *    worktree is gone and nothing runs); otherwise `unknown`.
 *  - PUBLISH: the input, which holds no secret (an agent kind, a model).
 *
 * THE OLD COMMANDS ARE ADAPTERS. `IssueCommandDispatcher.run` sends these
 * commands here (every transport reaches it: the tRPC routes, the relay, MCP):
 * it creates the record through `sync.submit` as its caller, waits for it to
 * settle, and answers the command's old shape, or throws its old error. The old
 * command never does the work itself (POD-6603). Whether a machine is online is
 * not asked in the request (POD-8161): with no daemon to run it now, the record
 * waits for its machine, as a `sessions.create` record does.
 */

import { randomUUID } from 'node:crypto'
import { ADDED_SESSION_PROMPT_MAX } from '@podium/commands'
import {
  asMutationId,
  type IssueId,
  type MutationId,
  mintDeviceId,
  NewSessionId,
  type SessionId,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { isUnexpectedFailure } from '../../client-error-diagnostics'
import { clientRefusalCode } from '../../client-refusal'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import {
  checkMachineUse,
  type MachineOwnershipIndex,
  machineAccessMessage,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import type { UsersRepository } from '../../store/users'
import { defineEffectKind } from '../effects/kinds'
import type { EffectExecutor, EffectOutcome } from '../effects/registry'
import type { EffectRun } from '../effects/run-parts'
import {
  agentCommandPrincipal,
  WRITER_NO_LONGER_ALLOWED,
  type WriterReads,
  writerPrincipalNow,
  writingAgentOf,
} from '../effects/writer'
import { runSessionLaunchNow, sessionStartAsked } from '../sessions/launch-submit'
import type { SessionLifecycle } from '../sessions/lifecycle'
import { storedMachineOwnership } from '../sessions/session-gate-rows'
import { refusalAsTrpcError } from '../sync-write/route-adapter'
import { commandAccess, type IssueCaller } from './command-ctx'
import type { IssueEffectRunServices } from './git-effects'
import { type AnyIssueCommandDef, guardIssueCommand, issueRegistry } from './registry'
import { isIssueNotFound } from './service/not-found'
import { IssueRefusal, isIssueForbidden, isIssueRefusal } from './service/refusal'
import { issueTarget } from './sync-write'
import { worktreeMachineUseRefusal } from './worktree-access'

/** The commands that run as effect records, by procedure name, with their kind. */
export const ISSUE_WORK_EFFECT_KIND = {
  start: 'issue.begin',
  stop: 'issue.stop',
  addSession: 'issue.addSession',
  addShell: 'issue.addSession',
  cleanup: 'issue.cleanup',
  refreshAssistant: 'issue.assistant',
  /** The Tray's answer (POD-6415): the one answer kind, its target the issue
   *  (`modules/interactions/answer-effect.ts` registers it). */
  answerQuestion: 'session.answer',
} as const

export type IssueWorkCommand = keyof typeof ISSUE_WORK_EFFECT_KIND
export type IssueWorkKind = (typeof ISSUE_WORK_EFFECT_KIND)[IssueWorkCommand]

export const isIssueWorkCommand = (name: string): name is IssueWorkCommand =>
  Object.hasOwn(ISSUE_WORK_EFFECT_KIND, name)

/** The kinds whose work runs on the issue's machine: the caller must be allowed to use it. */
const USES_MACHINE: ReadonlySet<IssueWorkKind> = new Set([
  ISSUE_WORK_EFFECT_KIND.start,
  ISSUE_WORK_EFFECT_KIND.addSession,
])

/**
 * Every issue command whose write is an effect record: the work above and the
 * git actions (`git-effects.ts`: `action`). Its tRPC route is an
 * adapter onto `effects.create` (POD-6603), as `files.write`'s is.
 */
export const ISSUE_EFFECT_RECORD_COMMANDS: readonly string[] = [
  ...Object.keys(ISSUE_WORK_EFFECT_KIND),
  'action',
]

export const runsAsEffectRecord = (name: string): boolean =>
  ISSUE_EFFECT_RECORD_COMMANDS.includes(name)

/** How long a record may wait to start: a machine that has not attached by then
 *  will not, for work a person is waiting on. */
export const ISSUE_WORK_DEADLINE_MS = 10 * 60 * 1000

/** The commands that start a session: they answer at once with their record (POD-8365). */
type IssueStartCommand = 'start' | 'addSession' | 'addShell'
const isIssueStart = (name: IssueWorkCommand): name is IssueStartCommand =>
  name === 'start' || name === 'addSession' || name === 'addShell'

/** How long the old command waits for its record. */
const WAIT_MS: Readonly<Record<Exclude<IssueWorkCommand, IssueStartCommand>, number>> = {
  stop: 5 * 60 * 1000,
  cleanup: 5 * 60 * 1000,
  refreshAssistant: 2 * 60 * 1000,
  answerQuestion: 60 * 1000,
}

function defOf(name: IssueWorkCommand): AnyIssueCommandDef {
  const def = (issueRegistry.defs as Record<string, AnyIssueCommandDef>)[name]
  if (def === undefined) throw new Error(`issue work effects: no issue command named ${name}`)
  return def
}

const objectOf = (name: IssueWorkCommand) => defOf(name).input as unknown as z.AnyZodObject

// ---------------------------------------------------------------------------
// The record inputs: the command's own fields, without the issue (the target)
// and the route's dedup key (the record's id is its identity).
// ---------------------------------------------------------------------------

export const IssueBeginInput = objectOf('start')
  .omit({ id: true, mutationId: true, sessionId: true })
  .extend({ sessionId: NewSessionId })
  .strict()
export type IssueBeginInput = z.infer<typeof IssueBeginInput>

export const IssueAddSessionInput = z
  .object({
    agentKind: z.string().max(4096).optional(),
    forceUnknownModel: z.boolean().optional(),
    /** The credential reference (`issues.addSession`'s own field); not a secret. */
    credential: z.string().trim().min(1).max(200).optional(),
    /** A shell (`issues.addShell`): no agent, no model. */
    shell: z.boolean().optional(),
    /** The agent's first turn (`issues.addSession`'s own field); never on the feed. */
    prompt: z.string().min(1).max(ADDED_SESSION_PROMPT_MAX).optional(),
    sessionId: NewSessionId,
  })
  .strict()
export type IssueAddSessionInput = z.infer<typeof IssueAddSessionInput>

export const IssueStopInput = z.object({ force: z.boolean().optional() }).strict()
export type IssueStopInput = z.infer<typeof IssueStopInput>

const Nothing = z.object({}).strict()

/** A handler's error, as the code the old command answers it with again. */
const REFUSED = 'refused'
const NOT_FOUND = 'not-found'

const failed = (code: string, message: string): EffectOutcome => ({
  status: 'failed',
  error: { code, message },
})

/** An issue command's thrown refusal as a failed outcome, read back by {@link answerOf}. */
export const issueCommandFailure = (error: unknown): EffectOutcome => failedOf(error)

function failedOf(error: unknown): EffectOutcome {
  const message = error instanceof Error ? error.message : String(error)
  if (isIssueRefusal(error)) return failed(REFUSED, message)
  if (isIssueNotFound(error)) return failed(NOT_FOUND, message)
  if (isIssueForbidden(error)) return failed('FORBIDDEN', message)
  // A fault tRPC wrapped stays a fault: rebuilt as a coded error its text
  // would read as a sentence for the caller (POD-7617).
  if (error instanceof TRPCError && !isUnexpectedFailure(error)) return failed(error.code, message)
  const branded = clientRefusalCode(error)
  if (branded !== undefined) return failed(branded, message)
  return failed('failed', message)
}

const LOST_TRACK: EffectOutcome = {
  status: 'unknown',
  error: {
    code: 'lost-track',
    message: 'The server stopped while this ran; check the issue before running it again.',
  },
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface IssueWorkEffectDeps extends EffectRun {
  /** The writer's account as it is now. */
  readonly users: Pick<UsersRepository, 'get'>
  /** Whether a spawn was asked for: its session row, or its `session.launch` record. */
  readonly store: Pick<SessionStore, 'sessions' | 'effects'>
}

function callerOf(principal: CommandPrincipal): IssueCaller | undefined {
  if (principal.kind === 'system') return undefined
  return { capability: principal.capability, principal }
}

/** Machine USE is an explicit grant, including for admins. It is checked
 * before reachability so an invisible machine does not become an oracle. */
async function requireIssueMachineUse(
  services: Pick<IssueEffectRunServices, 'issues'>,
  caller: IssueCaller,
  issueId: string,
  /**
   * Where machine `use` is decided. The run's recheck: the machine process's fleet, with an
   * implicit placement resolved there. The request's: the stored machines and grants, and only
   * a machine the issue already names (pinned, or its profile's); an implicit placement is the
   * run's to check (POD-8161: an api process places nothing).
   */
  on:
    | { readonly ownership: () => Promise<MachineOwnershipIndex> }
    | { readonly rows: SessionStore },
): Promise<void> {
  const principal = caller.principal
  const human = principal ? onBehalfOfUser(principal) : null
  if (!principal || human === null) {
    throw new TRPCError({ code: 'FORBIDDEN', message: WRITER_NO_LONGER_ALLOWED })
  }
  // An unstarted task can inherit a profile's machine. Check the same choice
  // its start makes, under the starting human, instead of only an explicit pin.
  const machineId =
    'rows' in on
      ? await services.issues.gitWorkflow.namedWorkMachine(issueId, human)
      : await services.issues.gitWorkflow.workMachine(issueId, human)
  if (machineId === undefined) return
  const ownership = 'rows' in on ? await storedMachineOwnership(on.rows) : await on.ownership()
  const failure = checkMachineUse(principal, machineId, ownership)
  if (failure !== undefined) {
    throw new TRPCError({
      code: failure === 'absent' ? 'NOT_FOUND' : 'FORBIDDEN',
      message: machineAccessMessage(failure, machineId, ownership.rowFor(machineId)?.name),
    })
  }
}

/**
 * An issue effect's writer as they are NOW, as the issue family's caller: a
 * person's active account and current role, or an agent's current capability.
 * Undefined when the writer may no longer act. Shared with the artifact effects.
 */
export async function effectWriterOf(
  deps: Pick<IssueWorkEffectDeps, 'live' | 'users' | 'services'>,
  record: EffectRow,
): Promise<IssueCaller | undefined> {
  const principal = await writerPrincipalNow(
    deps.live(),
    deps.users,
    record,
    deps.services.assistantConnections,
  )
  // A delegation may narrow or disappear; it cannot move an old effect to
  // another human after an account switch.
  if (principal === undefined || onBehalfOfUser(principal) !== record.createdBy) return undefined
  const caller = callerOf(principal)
  // The run is a second act: a task moved out of the assistant's list, or a repository taken
  // off its policy, since it asked (its machine was offline) is refused now (POD-9275).
  if (caller !== undefined && principal.kind === 'connection') {
    const name = CONNECTION_WORK.get(record.kind)
    if (name === undefined || notForConnections(record)) return undefined
    try {
      await guardIssueCommand(caller, commandAccess(deps.services.issues), name, defOf(name), {
        id: record.target.id,
      })
    } catch (error) {
      if (error instanceof TRPCError) return undefined
      throw error
    }
  }
  return caller
}

/** An assistant adds agents only: no shell, and no choice of the login one runs on. */
function notForConnections(record: EffectRow): boolean {
  if (record.kind !== ISSUE_WORK_EFFECT_KIND.addSession) return false
  const input = IssueAddSessionInput.safeParse(record.input)
  return !input.success || input.data.shell === true || input.data.credential !== undefined
}

/** The issue work an outside assistant may ask for (POD-9275), by record kind. */
const CONNECTION_WORK: ReadonlyMap<string, 'start' | 'stop' | 'addSession'> = new Map([
  [ISSUE_WORK_EFFECT_KIND.start, 'start'],
  [ISSUE_WORK_EFFECT_KIND.addSession, 'addSession'],
  [ISSUE_WORK_EFFECT_KIND.stop, 'stop'],
])

// ---------------------------------------------------------------------------
// The kinds' request half (POD-8161): the issue command's own scope check on the record's issue,
// through the api services in any process. The runs are registered by the machine process.
// ---------------------------------------------------------------------------

const workKind = <In>(
  name: 'start' | 'addSession' | 'stop' | 'refreshAssistant',
  input: z.ZodType<In, z.ZodTypeDef, unknown>,
) =>
  defineEffectKind<In>({
    kind: ISSUE_WORK_EFFECT_KIND[name],
    input,
    deadlineMs: ISSUE_WORK_DEADLINE_MS,
    ...(CONNECTION_WORK.has(ISSUE_WORK_EFFECT_KIND[name])
      ? { servesConnections: true as const }
      : {}),
    // A start waits for the machine the issue's rows name, as its writer would get it
    // (POD-8365); an implicit placement names none, and the line says "the machine".
    ...(USES_MACHINE.has(ISSUE_WORK_EFFECT_KIND[name])
      ? {
          machine: async (_input: In, record, ctx) =>
            await ctx.services.issues.gitWorkflow
              .namedWorkMachine(record.target.id, record.createdBy ?? undefined)
              .catch(() => undefined),
        }
      : {}),
    target: async (target, principal, ctx) => {
      const caller = callerOf(principal)
      if (caller === undefined || target.kind !== 'issue') return undefined
      return await issueTarget(
        { issues: ctx.services.issues },
        defOf(name),
        { id: target.id },
        caller,
        name,
      )
    },
  })

export const ISSUE_WORK_KINDS = [
  workKind('start', IssueBeginInput as unknown as z.ZodType<IssueBeginInput>),
  workKind('addSession', IssueAddSessionInput as unknown as z.ZodType<IssueAddSessionInput>),
  // No machine gate: it writes desired states, which the controller acts on when each session's
  // machine is there.
  workKind('stop', IssueStopInput as unknown as z.ZodType<IssueStopInput>),
  // Podium's own model call: no machine.
  workKind('refreshAssistant', Nothing as unknown as z.ZodType<object>),
] as const

export function registerIssueWorkEffects(deps: IssueWorkEffectDeps): void {
  const effects = deps.live().effects

  /** The writer as they are NOW, as the issue family's caller. */
  const writerOf = async (record: EffectRow): Promise<IssueCaller | undefined> =>
    await effectWriterOf(deps, record)

  /** Recheck explicit machine USE for the same human at the moment it runs. */
  const mayUseIssueMachine = async (record: EffectRow, caller: IssueCaller): Promise<boolean> => {
    try {
      await requireIssueMachineUse(deps.services, caller, record.target.id, {
        ownership: async () => await ownershipSnapshotFromMachines(deps.live().machines),
      })
      return true
    } catch (error) {
      if (error instanceof TRPCError) return false
      throw error
    }
  }

  // The start or add-session wrote the session's launch record in its transaction (POD-8400):
  // the record, or the row its run wrote, means it got that far.
  const sessionExists = async (id: string) => await sessionStartAsked(deps.store, id)

  /** Run one issue command's own handler as the writer, with the issue as its id. */
  const runHandler = async (
    record: EffectRow,
    caller: IssueCaller,
    name: IssueWorkCommand,
    input: Record<string, unknown>,
  ): Promise<EffectOutcome> => {
    const def = defOf(name)
    try {
      const parsed: unknown = def.input.parse({ ...input, id: record.target.id })
      // The assistant's model call is this process's (`issue.assistant`, POD-8167).
      const result = await deps.services.issueCommands
        .forEffectRun({ complete: deps.live().modelCall })
        .run(caller, name, def, parsed)
      return { status: 'succeeded', result: result ?? null }
    } catch (error) {
      return failedOf(error)
    }
  }

  // ---- issue.begin / issue.addSession: a spawn, once per session id --------

  const spawnOnce = async (
    record: EffectRow,
    name: 'start' | 'addSession' | 'addShell',
    input: Record<string, unknown> & { sessionId: string },
  ): Promise<EffectOutcome> => {
    if (await sessionExists(input.sessionId)) {
      return {
        status: 'succeeded',
        result: { sessionId: input.sessionId, output: 'already started' },
      }
    }
    const caller = await writerOf(record)
    if (caller === undefined) return failed(REFUSED, WRITER_NO_LONGER_ALLOWED)
    if (!(await mayUseIssueMachine(record, caller)))
      return failed(REFUSED, WRITER_NO_LONGER_ALLOWED)
    const outcome = await runHandler(record, caller, name, input)
    // Its session's launch, written by that run, ends before this record does.
    if (outcome.status === 'succeeded') await runSessionLaunchNow(deps, input.sessionId)
    return outcome
  }

  const spawnRecover = async (sessionId: string): Promise<EffectOutcome> =>
    (await sessionExists(sessionId))
      ? { status: 'succeeded', result: { sessionId } }
      : // The session's launch record and the issue's planned worktree are written in one
        // transaction (POD-8068, POD-8400): neither means nothing was written.
        failed('interrupted', 'The server stopped before the session started; nothing was started.')

  const begin: EffectExecutor<IssueBeginInput> = {
    kind: ISSUE_WORK_EFFECT_KIND.start,
    run: async (ctx) =>
      await spawnOnce(ctx.record, 'start', ctx.input as IssueBeginInput & { sessionId: string }),
    recover: async (ctx) => await spawnRecover(String(ctx.input.sessionId)),
  }

  const addSession: EffectExecutor<IssueAddSessionInput> = {
    kind: ISSUE_WORK_EFFECT_KIND.addSession,
    run: async (ctx) => {
      const { shell, agentKind, forceUnknownModel, credential, prompt, sessionId } = ctx.input
      return shell === true
        ? await spawnOnce(ctx.record, 'addShell', { sessionId })
        : await spawnOnce(ctx.record, 'addSession', {
            sessionId,
            ...(agentKind !== undefined ? { agentKind } : {}),
            ...(forceUnknownModel !== undefined ? { forceUnknownModel } : {}),
            ...(credential !== undefined ? { credential } : {}),
            ...(prompt !== undefined ? { prompt } : {}),
          })
    },
    recover: async (ctx) => await spawnRecover(ctx.input.sessionId),
  }

  // ---- issue.stop: desired `stopped` on each member, then the worktree -----

  const stopRun = async (record: EffectRow, input: IssueStopInput): Promise<EffectOutcome> => {
    const caller = await writerOf(record)
    if (!caller?.principal) return failed(REFUSED, WRITER_NO_LONGER_ALLOWED)
    const ownedBy = onBehalfOfUser(caller.principal)
    if (!ownedBy) return failed(REFUSED, WRITER_NO_LONGER_ALLOWED)
    const result = await deps.live().issueSessionLifecycle.stopIssue({
      issueId: record.target.id as IssueId,
      principal: caller.principal,
      ownedBy,
      force: input.force,
      callerSessionId: writingAgentOf(record),
    })
    if (!result.ok)
      return {
        status: 'failed',
        error: { code: 'refused', message: result.reason ?? 'Stop refused' },
        result,
      }
    return {
      status: 'succeeded',
      result: {
        ...result,
        ...(result.deferredKill ? { selfStopPending: true, force: input.force === true } : {}),
      },
    }
  }

  const stop: EffectExecutor<IssueStopInput> = {
    kind: ISSUE_WORK_EFFECT_KIND.stop,
    run: async (ctx) => await stopRun(ctx.record, ctx.input),
    // Stopped and freed: done. Anything else the controller may still be acting
    // on; the person looks and stops again (a second stop is harmless).
    recover: async (ctx) => {
      const issue = await deps.services.issues.reports.getMeta(ctx.record.target.id)
      if (!issue) return LOST_TRACK
      const running = (
        await deps.live().sessions.readSessionFactsByIssue(issue.worktreePath ?? null, issue.id)
      ).filter((row) => row.status === 'live' || row.status === 'starting')
      return issue.worktreePath == null && running.length === 0
        ? { status: 'succeeded', result: { ok: true, stopped: [], worktreeFreed: true } }
        : LOST_TRACK
    },
  }

  // ---- issue.cleanup / issue.assistant: the handler as is ------

  const plain = (
    name: 'refreshAssistant',
    opts: { recover?: EffectExecutor<object>['recover'] },
  ): EffectExecutor<object> => ({
    kind: ISSUE_WORK_EFFECT_KIND[name],
    run: async (ctx) => {
      const caller = await writerOf(ctx.record)
      if (caller === undefined) return failed(REFUSED, WRITER_NO_LONGER_ALLOWED)
      return await runHandler(ctx.record, caller, name, {})
    },
    recover: opts.recover ?? (async () => LOST_TRACK),
  })

  effects.executors.register(begin)
  effects.executors.register(addSession)
  effects.executors.register(stop)
  effects.executors.register(plain('refreshAssistant', {}))

  // A machine attached: its waiting records can run now rather than at the sweep.
  const kinds = new Set<string>(Object.values(ISSUE_WORK_EFFECT_KIND))
  deps.live().bus.on('machine.connected', () => {
    for (const kind of kinds) {
      if (
        kind === ISSUE_WORK_EFFECT_KIND.refreshAssistant ||
        kind === ISSUE_WORK_EFFECT_KIND.answerQuestion
      ) {
        continue
      }
      effects.runner.poke(kind).catch(() => undefined)
    }
  })
}

/**
 * Store the writing agent's deferred park after its stop reply is on the wire.
 * The stop already saved its row and the worktree intent is copied to that park.
 */
export async function finishSelfStop(
  services: WriterReads & {
    readonly sessions: Pick<SessionLifecycle, 'finalizeDeferredStopKill'>
  },
  sessionId: SessionId,
  _force: boolean,
): Promise<void> {
  const principal = await agentCommandPrincipal(services, sessionId)
  if (principal === undefined) return
  await services.sessions.finalizeDeferredStopKill(sessionId)
}

// ---------------------------------------------------------------------------
// The old commands as adapters
// ---------------------------------------------------------------------------

/** What an issue's start answers at once (POD-8365): its issue, its session and its record. */
export interface IssueStartAccepted {
  readonly ok: true
  readonly seq?: number
  readonly sessionId: string
  /** The start's record: `effects.wait` reads it, `podium command show` follows it. */
  readonly effectId: string
}

export interface IssueWorkEffectPort {
  /** Run one command as an effect record, as this caller. A start answers at once with its
   *  record ({@link IssueStartAccepted}, POD-8365); the others answer as they always did. */
  run(caller: IssueCaller, name: IssueWorkCommand, input: unknown): Promise<unknown>
}

/** Resolve the command's issue ref within the caller's repository. */
async function issueOf(
  services: IssueEffectRunServices,
  caller: IssueCaller,
  _name: IssueWorkCommand,
  ref: string | undefined,
): Promise<IssueId> {
  const scope = caller.capability.scope
  if (ref !== undefined) {
    const repoPath =
      scope.kind === 'subtree'
        ? ((await services.issues.reports.getMeta(scope.rootId))?.repoPath ?? undefined)
        : undefined
    return await services.issues.reports.resolveRef(ref, repoPath)
  }
  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: 'no issue bound to this caller; pass an issue id',
  })
}

/** The record's input for one old command's input. */
function recordInputOf(name: IssueWorkCommand, rest: Record<string, unknown>): object {
  switch (name) {
    case 'start':
      return { ...rest, sessionId: rest.sessionId ?? randomUUID() }
    case 'addSession':
      return { ...rest, sessionId: rest.sessionId ?? randomUUID() }
    case 'addShell':
      return { shell: true, sessionId: rest.sessionId ?? randomUUID() }
    case 'stop':
      return rest.force === true ? { force: true } : {}
    case 'answerQuestion':
      return { via: 'issue', text: rest.answer }
    default:
      return {}
  }
}

export function issueWorkEffectPort(deps: {
  services(): IssueEffectRunServices
  /** The workspace's rows: the request's machine `use` check (POD-8161). */
  readonly store: SessionStore
}): IssueWorkEffectPort {
  return {
    run: async (caller, name, input) => {
      const services = deps.services()
      const effects = services.effects
      const principal = caller.principal
      if (effects === undefined || principal === undefined) {
        throw new Error(`issues.${name}: the effect path is not wired`)
      }
      const {
        id: ref,
        mutationId,
        ...rest
      } = (input ?? {}) as { id?: string; mutationId?: MutationId } & Record<string, unknown>
      const issueId = await issueOf(services, caller, name, ref)
      if (name === 'cleanup') {
        const store = deps.store
        const row = await store.issues.getIssue(issueId)
        if (row) {
          const machineId =
            row.machineId ??
            (row.repoId ? await store.repos.reportingMachineFor(row.repoId, row.repoPath) : null)
          const access = await worktreeMachineUseRefusal(store, machineId, principal)
          if (access) throw refusalAsTrpcError('issues.cleanup', access)
        }
        await guardIssueCommand(caller, commandAccess(services.issues), name, defOf(name), {
          id: issueId,
        })
        const refusal = await services.issues.gitWorkflow.answerWithoutMachine('cleanup', issueId)
        if (refusal !== undefined) return refusal
      }
      const kind = ISSUE_WORK_EFFECT_KIND[name]
      // Machine grants (including acknowledged shared USE) authorize execution;
      // administration and an outside-scope confirmation never supply USE.
      if (USES_MACHINE.has(kind)) {
        await requireIssueMachineUse(services, caller, issueId, { rows: deps.store })
      }
      // A retry of the same command (its mutationId) writes the same record,
      // when that id can be one (a device id is its kind's prefix and a UUID).
      const id =
        mutationId !== undefined && UUID.test(mutationId)
          ? `eff_${mutationId}`
          : mintDeviceId('eff_')
      const recordInput = recordInputOf(name, rest)
      const { reply, cause } = await services.syncWrite.submitDetailed(
        {
          mutationId: asMutationId(mutationId ?? `mut_${name}_${randomUUID()}`),
          command: 'effects.create',
          version: 1,
          input: {
            id,
            kind,
            target: { kind: 'issue', id: issueId },
            input: recordInput,
          },
          ...(caller.overrideScope === true ? { confirmed: true as const } : {}),
        },
        principal,
        // An agent reaches the issue commands over the daemon relay; a person over
        // tRPC (the apps, the CLI over HTTP, in-process MCP).
        principal.kind === 'agent' ? 'relay' : 'trpc',
      )
      if (reply.outcome !== 'applied') {
        if (cause !== undefined) throw cause
        // A missing or unreachable issue answers as the old route did (a 404 or a
        // 403), refused at the target check before any record exists.
        if (reply.refusal.kind === 'target-not-found' || reply.refusal.kind === 'unauthorized') {
          throw refusalAsTrpcError(`issues.${name}`, reply.refusal)
        }
        throw new IssueRefusal(`issues.${name} was refused (${reply.refusal.kind})`)
      }
      if (name === 'cleanup') return { ok: true, output: 'worktree cleanup asked', effectId: id }
      // A start answers at once with its record (POD-8365): the machine process runs it when
      // the issue's machine is there; `effects.wait` says what it waits for.
      if (isIssueStart(name)) {
        const seq = (await services.issues.reports.getMeta(issueId))?.seq
        return {
          ok: true,
          ...(seq !== undefined ? { seq } : {}),
          sessionId: (recordInput as { sessionId: string }).sessionId,
          effectId: id,
        } satisfies IssueStartAccepted
      }
      return answerOf(name, id, await effects.awaitSettled(id, WAIT_MS[name]))
    },
  }
}

/** The old command's answer for a settled (or still running) record. */
function answerOf(name: IssueWorkCommand, id: string, row: EffectRow | undefined): unknown {
  if (row === undefined) throw new Error(`issues.${name}: effect ${id} is gone`)
  switch (row.status) {
    case 'succeeded':
      return row.result ?? undefined
    case 'failed': {
      const code = row.error?.code ?? 'failed'
      const message = row.error?.message ?? `issues.${name} failed`
      if (code === REFUSED) throw new IssueRefusal(message)
      if (code === NOT_FOUND) throw new TRPCError({ code: 'NOT_FOUND', message })
      // A stored internal error is a fault, whatever an older run wrote with it.
      if (isTrpcCode(code) && code !== 'INTERNAL_SERVER_ERROR')
        throw new TRPCError({ code, message })
      throw new Error(message)
    }
    case 'pending':
    case 'running':
      throw new TRPCError({
        code: 'TIMEOUT',
        message: `issues.${name} is still running as effect ${id}${row.stage ? ` (${row.stage})` : ''}; its status shows on the issue`,
      })
    default:
      throw new Error(`issues.${name} ${row.status}: ${row.error?.message ?? ''}`.trim())
  }
}

const TRPC_CODES = new Set<string>([
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'TOO_MANY_REQUESTS',
  'INTERNAL_SERVER_ERROR',
  'TIMEOUT',
  'PAYLOAD_TOO_LARGE',
  'METHOD_NOT_SUPPORTED',
  'UNPROCESSABLE_CONTENT',
  'CLIENT_CLOSED_REQUEST',
  'NOT_IMPLEMENTED',
])

const isTrpcCode = (code: string): code is TRPCError['code'] => TRPC_CODES.has(code)
