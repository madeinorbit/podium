/**
 * THE EFFECT EXECUTORS, REGISTERED BY THE MACHINE PROCESS ONLY (POD-8161, design "API without
 * session objects" 3.4).
 *
 * An effect kind's request half is data (`modules/effects/kind-table.ts`): every process
 * creates, cancels and dismisses records with it. Its run half, the executor (`ready`, `run`,
 * `recover`), is registered here, by the live part of the machine process, on its workspace's
 * executor registry, and only its runner (`effects-runner.ts`) runs it. An api or worker process
 * never calls this: its registry stays empty.
 */

import type { ApiServices } from '../api-services'
import type { ApprovalService } from '../modules/approvals/service'
import type { EffectExecutorRegistry } from '../modules/effects/registry'
import { registerDiscoveryEffects } from '../modules/fleet/discovery-effects'
import { registerServerMoveEffect } from '../modules/fleet/server-move-effect'
import { registerMachineUpdateEffect } from '../modules/fleet/update-effect'
import { awaitAnswerSettled } from '../modules/interactions/answer-command'
import {
  type DeliverMenuText,
  registerSessionAnswerEffect,
} from '../modules/interactions/answer-effect'
import { registerIssueArtifactEffects } from '../modules/issues/artifact-effects'
import { registerIssueStartEffect } from '../modules/issues/start-effect'
import { registerIssueWorkEffects } from '../modules/issues/work-effects'
import type { LocalRefreshFeed } from '../modules/local-refresh'
import type { OperationEngine } from '../modules/operations/engine'
import { registerSessionHandoffEffect } from '../modules/sessions/session-handoff-effect'
import { registerSessionLaunchEffect } from '../modules/sessions/session-launch-effect'
import { registerUpdateEffect, type UpdateEffects } from '../modules/updates/update-effect'
import type { MachineRepoDiscovery } from '../repo-discovery'
import type { SessionStore } from '../store'
import type { EffectsRunner } from './effects-runner'
import type { LiveServices } from './live-services'

export interface EffectExecutorDeps {
  /** The workspace's api services (its data composition's). */
  readonly services: ApiServices
  /** The workspace's live services, read per call (registered while they are composed). */
  live(): LiveServices
  readonly store: SessionStore
  readonly executors: EffectExecutorRegistry
  readonly runner: EffectsRunner
  readonly localRefresh: Pick<LocalRefreshFeed, 'on'>
  now(): number
  readonly approvals: Pick<ApprovalService, 'executor'>
  /** An answer typed at a session's menu, delivered on this machine process's link. */
  readonly deliverMenuText: DeliverMenuText
  readonly operations: OperationEngine
  /** Whether this server has the installation's services: the update operation kind is theirs. */
  readonly installed: boolean
  readonly discovery: MachineRepoDiscovery
}

/** Register every kind's executor; answers the update kind's port binding. */
export function registerEffectExecutors(deps: EffectExecutorDeps): {
  updateEffects: UpdateEffects
} {
  const { services, live, store } = deps
  // The effect kinds: each family registers its executors. An issue's git actions are machine
  // commands with no executor (POD-8067).
  // The issue commands that act on machines (POD-6414).
  registerIssueWorkEffects({ services, live, users: store.users, store })
  // Adding, publishing and removing an issue's artifacts (POD-6420).
  registerIssueArtifactEffects({ services, live, users: store.users })
  // Filing a task and starting its first agent at once (POD-6410).
  registerIssueStartEffect({ services, live, users: store.users, store })
  // Starting a session is an effect record too (POD-6398).
  registerSessionLaunchEffect({ services, live, users: store.users, store })
  // An agent's approval request is an effect record with a human gate (POD-6674).
  deps.executors.register(deps.approvals.executor())
  // Answering an agent's question, every way Podium answers (POD-6415).
  registerSessionAnswerEffect({
    services,
    live,
    store,
    users: store.users,
    deliverMenuText: deps.deliverMenuText,
    // The wait on a `session.answer` command's end (POD-8064): its question row's change.
    awaitAnswer: async (rowId, timeoutMs, signal) =>
      await awaitAnswerSettled(store, rowId, timeoutMs, signal),
  })
  // Moving a session to another machine (POD-6422).
  registerSessionHandoffEffect({ services, live, users: store.users, store })
  // Software update and server move start from effect records; the Operations engine is their
  // executor (ADR 12 D5 E3, POD-6358).
  const updateEffects = registerUpdateEffect({
    executors: deps.executors,
    runner: deps.runner,
    engine: deps.operations,
    installed: deps.installed,
  })
  registerServerMoveEffect({
    executors: deps.executors,
    engine: deps.operations,
    live,
    roleOf: async (userId) => await store.users.roleOf(userId),
  })
  // Scans on a machine (POD-6396).
  registerDiscoveryEffects({ services, live, discovery: deps.discovery })
  // A machine's update (POD-6417).
  registerMachineUpdateEffect({ live })
  return { updateEffects }
}
