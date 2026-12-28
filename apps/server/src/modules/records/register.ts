/**
 * EVERY GENERIC RECORD KIND ON THE SYNC WRITE ENTRY POINT (ADR 12 D3, POD-6391).
 *
 * One line per kind `@podium/commands` declares in `SYNCED_KINDS`;
 * `records.test.ts` holds the composed registry equal to the declared commands,
 * so a declared kind without an adapter fails there rather than as a client
 * write that `sync.submit` calls unknown.
 */

import { asSessionId, asUserId } from '@podium/model'
import type { ApiServices } from '../../api-services'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { mayReachPrivate } from '../../issue-authz'
import type { SessionStore } from '../../store'
import { registerAgentProfileRecord } from '../agent-profiles/records'
import { effectKinds } from '../effects/kind-table'
import type { EffectKindContext } from '../effects/kinds'
import { registerSubscriptionRecord } from '../issues/subscription-record'
import { sandboxSetupChanged } from '../machines/sandbox-setup'
import { registerInstancePreferencesRecord } from '../settings/instance-record'
import type { SyncWriteRegistry } from '../sync-write/registry'
import { registerUserRecords } from '../user-records/records'
import { registerWorkflowBindingRecord } from '../workflows/binding-record'
import { registerEffectRecord } from './effect-record'
import { registerIssueRecord } from './issue-record'
import { registerIssueUserStateRecord } from './issue-user-state-record'
import { registerMachineRecord } from './machine-record'
import { registerRetiredCursor } from './retired-cursor'

export interface RecordCommandDeps {
  /** The store, read per call: pins and tab orders are its rows (POD-6673). */
  store(): SessionStore
  /** The workspace's API services: record reads, writes and checks use rows in every process. */
  services(): ApiServices
  /** What an effect kind's request half reads (POD-8161): a gated record's decision. */
  kindContext(): EffectKindContext
}

export function registerRecordCommands(registry: SyncWriteRegistry, deps: RecordCommandDeps): void {
  registerRetiredCursor(registry)
  registerIssueRecord(registry, deps)
  registerIssueUserStateRecord(registry, deps)
  // `records.session.*` is the api services' (POD-8158, `api-services.ts`).
  registerUserRecords(registry, {
    sessions: () => deps.store().sessions,
    settings: () => deps.services().settings,
    sandboxSetupChanged: (user) => sandboxSetupChanged(deps.store(), user),

    roleOf: async (user) => await deps.store().users.roleOf(user),
    issueExists: async (issueId) => await deps.services().issues.reports.has(issueId),
    issuePinChanged: async (userId, issueId, pinned) =>
      await deps.services().issues.attention.recordIssuePin(issueId, userId, pinned),
    canReadSession: async (principal: CommandPrincipal, sessionId: string) =>
      principal.kind !== 'system' &&
      mayReachPrivate(onBehalfOfUser(principal), {
        id: sessionId,
        owner: (await deps.services().sessionPrincipals.sessionOwner(asSessionId(sessionId)))
          ?.owner,
      }),
  })
  registerEffectRecord(registry, {
    get: async (id) => await deps.services().effects.get(id),
    effectKinds,
    kindContext: deps.kindContext,
  })
  // Agent profiles, trigger subscriptions and workflow bindings (POD-6676).
  registerAgentProfileRecord(registry, deps)
  registerSubscriptionRecord(registry, {
    services: deps.services,
    sessionOwner: async (sessionId) =>
      (await deps.store().sessions.getSessions([sessionId])).get(sessionId)?.ownerUserId,
    issueOwner: async (issueId) =>
      (
        await deps
          .services()
          .issues.reports.getMeta(issueId)
          .catch(() => null)
      )?.ownerUserId,
  })
  registerWorkflowBindingRecord(registry, {
    services: deps.services,
    roleOf: async (user) => await deps.store().users.roleOf(asUserId(user)),
  })
  // The instance settings (POD-6677): an admin's edits, leaf by leaf.
  registerInstancePreferencesRecord(registry, {
    settings: () => deps.services().settings,
    roleOf: async (user) => await deps.store().users.roleOf(user),
  })
  registerMachineRecord(registry, deps)
}
