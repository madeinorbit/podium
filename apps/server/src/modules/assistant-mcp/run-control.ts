/**
 * THE RUNNING AGENT OF A TASK (POD-9317): what the steering tools read of it and how they act on
 * it. Two halves:
 *
 *  - {@link AssistantRunReads}, on the call's context: the session's row, whether a new agent's
 *    start was asked for, and the change notices a wait hangs on. NO ACCESS CHECK: each is
 *    called only with ids taken from the deck of a task the connection's guard let through.
 *  - {@link runControl}: every act is ONE OF THE PERSON'S OWN PATHS, as in steering.ts. Stop is
 *    the `session.interrupt` record of the app's Stop button; a model change is the
 *    `session.configure` record of its model menu; a wake is the chat's own send; a new agent is
 *    `issues.addSession`. The connection's guard decides the write on the task first.
 *
 * WHAT A REVOKE STOPS. The words and a wake name the connection, and a new agent's record is the
 * connection's own, so each is checked again before it is delivered or run. A stop and a model
 * change are the member's records: they expire unsent after 5 and 60 seconds.
 *
 * NO SESSION OBJECT and nothing kept: rows are read and written, in whichever api process serves
 * the call.
 */

import {
  type AgentState,
  agentWorks,
  type IssueId,
  type MachineId,
  type SessionId,
  turnOpen,
} from '@podium/model'
import { memberVia } from '../../command-principal'
import { parseSavedReadingName } from '../../saved-reading-name'
import type { SessionStore } from '../../store'
import { guardConnectionReply } from '../assistant-connections/guard'
import { commandAccess } from '../issues/command-ctx'
import { presentOf, sessionNowOf } from '../live-readings/session-now'
import { type LocalRefreshListener, localRefreshOf } from '../local-refresh'
import { configureThroughEffect } from '../sessions/configure-submit'
import { type InterruptOutcome, interruptThroughEffect } from '../sessions/interrupt-submit'
import { sessionLaunchOf } from '../sessions/launch-submit'
import type { LifecycleOutcome } from '../sessions/lifecycle-wish'
import type { ConfigureOutcome } from '../sessions/runtime-gateway'
import { liveSessionRow } from '../sessions/session-gate-rows'
import { submitPlaneCommand } from '../sessions/sync-write'
import type { AssistantToolContext } from './tools'

/** A session as its row holds it. */
export interface RunSession {
  readonly id: SessionId
  readonly agentKind: string
  readonly machineId: MachineId
  readonly status: string
  /** What it does now, or how it stood when it stopped. */
  readonly agentState: AgentState | undefined
  /** The turn that runs or ran last, by its start; what an interrupt names. */
  readonly turn: string | undefined
  /** Whether that turn is open: it works or asks. `undefined`: nothing is known of its state. */
  readonly turnOpen: boolean | undefined
  /** A conversation is recorded: the agent can be woken where it left off. */
  readonly resumable: boolean
  /** What its driver can change while it runs; `undefined`: not reported. */
  readonly configureFields: readonly string[] | undefined
}

/** Whether a new agent's start was asked for under a session id. */
export type StartAsked = 'no' | 'under-way' | 'over'

export interface AssistantRunReads {
  session(id: SessionId): Promise<RunSession | undefined>
  /**
   * What became of the start recorded as `effectId`. `over`: it failed, or its session ended;
   * another start takes other ids.
   */
  startOf(id: SessionId, effectId: string): Promise<StartAsked>
  /**
   * Hear of changed records, written by any process. Returns the unsubscribe. What an agent does is
   * no part of its session's record (POD-9453): with the kind `session` its saved state counts too.
   */
  onChange(kinds: readonly string[], listener: LocalRefreshListener): () => void
}

export function assistantRunReads(store: SessionStore): AssistantRunReads {
  return {
    session: async (id) => {
      const row = await liveSessionRow(store, id)
      if (row === undefined) return undefined
      const { agentState } = presentOf(row, await sessionNowOf(store, id))
      return {
        id: row.id,
        agentKind: row.agentKind,
        machineId: row.machineId,
        status: row.status,
        agentState,
        turn: agentState?.turnStartedAt,
        turnOpen: agentState && turnOpen(agentState),
        resumable: Boolean(row.resumeKind && row.resumeValue),
        configureFields: row.boundDriverCapabilities?.configureFields,
      }
    },
    startOf: async (id, effectId) => {
      const row = await store.sessions.getSession(id)
      if (row !== undefined) {
        return row.deletedAt || row.archived || row.status === 'exited' ? 'over' : 'under-way'
      }
      const asked = (await store.effects.get(effectId))?.status
      if (asked === undefined) return 'no'
      if (asked === 'pending' || asked === 'running') return 'under-way'
      // It wrote the session's own launch, which writes the row or fails.
      const launch = asked === 'succeeded' ? await sessionLaunchOf(store, id) : undefined
      const status = launch && (await store.effects.get(launch))?.status
      return status === 'pending' || status === 'running' ? 'under-way' : 'over'
    },
    onChange: (kinds, listener) => {
      const offRecords = localRefreshOf(store).on(kinds, listener)
      if (!kinds.includes('session')) return offRecords
      const offStates = store.database.wakeUps.subscribeSavedReadings(
        store.workspaceId,
        (names) => {
          // No names: the transport reconnected, and any state may have changed.
          if (names === undefined) return void listener({ kind: 'session', all: true })
          const ids = names.flatMap((name) => {
            const reading = parseSavedReadingName(name)
            return reading?.topic === 'session.agentState' ? [reading.recordId] : []
          })
          if (ids.length > 0) void listener({ kind: 'session', ids })
        },
      )
      return () => {
        offRecords()
        offStates()
      }
    },
  }
}

export const isRunning = (session: RunSession): boolean =>
  session.status === 'live' || session.status === 'starting'

export const isWorking = (session: RunSession): boolean =>
  isRunning(session) && session.agentState !== undefined && agentWorks(session.agentState)

/** Whether there may be a turn to stop: one is open, or nothing is known of its state. */
export const mayHaveTurn = (session: RunSession): boolean =>
  isRunning(session) && session.turnOpen !== false

/** What the task's next agent runs, on the task's own fields. */
export interface TaskProfile {
  readonly defaultAgent?: string
  readonly defaultModel?: string
  readonly defaultEffort?: string
}

export function runControl(ctx: AssistantToolContext) {
  const { principal, services } = ctx
  const member = memberVia(principal)
  const writeTask = async (task: IssueId): Promise<void> =>
    await guardConnectionReply(principal, commandAccess(services.issues), task)
  /** One issue command as the member, on a task the guard let the connection write. */
  const asMember = async (proc: string, input: unknown): Promise<unknown> =>
    await services.issueCommands.dispatch(
      { capability: member.capability, principal: member },
      'issues',
      proc,
      input,
      'mcp',
    )
  return {
    /** Stop `turn`, as the app's Stop button; a newer one runs on. */
    async stopTurn(
      task: IssueId,
      sessionId: SessionId,
      turn: string | undefined,
    ): Promise<InterruptOutcome> {
      await writeTask(task)
      return await interruptThroughEffect(services, member, {
        sessionId,
        ...(turn ? { turn } : {}),
      })
    },
    /** Change the model or the effort of a running session, as the app's model menu. */
    async configure(
      task: IssueId,
      sessionId: SessionId,
      choice: { model?: string; effort?: string },
    ): Promise<ConfigureOutcome> {
      await writeTask(task)
      return await configureThroughEffect(services, member, { sessionId, ...choice })
    },
    /** Put an idle agent to sleep; its conversation and its files stay. */
    async park(task: IssueId, sessionId: SessionId): Promise<LifecycleOutcome> {
      await writeTask(task)
      return await services.lifecycleWishes.desire(
        member,
        undefined,
        sessionId,
        'hibernated',
        false,
      )
    },
    /** Wake a sleeping agent on another model or effort, with the person's words. */
    async wakeOn(
      task: IssueId,
      sessionId: SessionId,
      text: string,
      choice: { model?: string; effort?: string },
    ): Promise<{ ok: boolean; reason?: string }> {
      await writeTask(task)
      return (await submitPlaneCommand(services, member, 'trpc', {
        command: 'sessions.resumeAndSend',
        input: { sessionId, text, ...choice },
      })) as { ok: boolean; reason?: string }
    },
    /** What the task's next agent starts with. */
    async setProfile(task: IssueId, patch: TaskProfile): Promise<void> {
      await writeTask(task)
      await asMember('update', { id: task, patch })
    },
    /** The task's lead is asleep and another agent takes over: no session holds the lead. */
    async clearLead(task: IssueId): Promise<void> {
      await writeTask(task)
      await asMember('setCoordinator', { id: task, sessionId: null })
    },
    /** One more agent on the task, on its branch, as the connection's own record. */
    async addAgent(
      task: IssueId,
      start: { sessionId: SessionId; mutationId: string; prompt: string },
    ): Promise<void> {
      await ctx.issueCommand('addSession', { id: task, ...start })
    },
  }
}
