/**
 * THE FAMILIES ON THE SYNC WRITE ENTRY POINT (POD-6412, plan Task 16).
 *
 * The writes that are not queued by the apps, moved onto `sync.submit` one family
 * at a time through the sync family builder (`family.ts`). This file only composes
 * them, and names the set so a test can hold the composed registry equal to it.
 * The queued commands are `outbox-commands.ts`.
 */

import {
  CONCERTMASTER_SYNC_COMMANDS,
  MEMORY_SYNC_COMMANDS,
  NOTICE_SYNC_COMMANDS,
} from '@podium/commands'
import { APPROVAL_REQUEST_COMMAND, registerApprovalRequest } from '../approvals/request-sync-write'
import { AUTOMATION_SYNC_FAMILY } from '../automations/sync-write'
import { registerConcertmasterCommands } from '../concertmaster/sync-write'
import { CONVERSATION_SYNC_FAMILY } from '../conversations/sync-write'
import { FLEET_SYNC_COMMANDS, type FleetSyncDeps, registerFleetCommands } from '../fleet/sync-write'
import {
  MAIL_AWAIT_OBSERVED,
  MAIL_SYNC_COMMANDS,
  MAIL_SYNC_FAMILY,
  registerMailAwaitObserved,
} from '../messages/sync-write'
import { registerNoticeCommands } from '../notices/sync-write'
import { registerPersonMemoryCommands } from '../person-memory/sync-write'
import { OFFER_SYNC_COMMANDS, registerOfferCommands } from '../sessions/offer-sync-write'
import { registerSessionFamilyCommands } from '../sessions/sync-write'
import { registerSessionTitle, SESSION_TITLE_COMMAND } from '../sessions/title-sync-write'
import { registerShellCommands, SHELL_SYNC_COMMANDS } from '../shells/sync-write'
import { SUPERAGENT_SYNC_FAMILY } from '../superagent/sync-write'
import { WORKFLOW_SYNC_FAMILY } from '../workflows/sync-write'
import { registerSyncFamily, type SyncFamilyDeps } from './family'
import type { SyncWriteRegistry } from './registry'

/** Every command registered here, by wire name. */
export const FAMILY_COMMAND_NAMES = [
  'automations.create',
  'automations.update',
  'automations.setEnabled',
  'automations.remove',
  'conversations.setMeta',
  // The session command plane's immediate writes (POD-6416).
  'sessions.setIssueId',
  'sessions.continue',
  'workflows.create',
  'workflows.revise',
  'workflows.fork',
  'workflows.publish',
  'workflows.checkpoint',
  'workflows.assignStep',
  'workflows.skip',
  'workflows.retry',
  'workflows.adopt',
  // The machine and repository writes (POD-6417).
  ...FLEET_SYNC_COMMANDS,
  // The superagent's thread writes (POD-6419).
  'superagent.sendTurn',
  'superagent.interruptTurn',
  'superagent.openInTerminal',
  'superagent.clear',
  'superagent.restart',
  'superagent.ensureSession',
  'superagent.startBtw',
  'superagent.concierge',
  // An agent's action offer, on its own session (POD-6419).
  ...OFFER_SYNC_COMMANDS,
  // An agent's name for its own session (POD-6601).
  SESSION_TITLE_COMMAND,
  // An agent's approval request, on its own session (POD-6603).
  APPROVAL_REQUEST_COMMAND,
  // The dock shell for a worktree; its start is an effect record (POD-6419).
  ...SHELL_SYNC_COMMANDS,
  // Agent mail, and the claim an agent's await retires (POD-6525).
  ...MAIL_SYNC_COMMANDS,
  MAIL_AWAIT_OBSERVED,
  // A person's read marks on their own notices (POD-6881).
  ...NOTICE_SYNC_COMMANDS,
  // A Concertmaster's curated conversation: its agent's, and its person's (POD-7211).
  ...CONCERTMASTER_SYNC_COMMANDS,
  // Person memory: an agent's `podium memory` writes, and its person's Undo (POD-7746).
  ...MEMORY_SYNC_COMMANDS,
] as const

/** What the families need beyond the shared deps. */
export interface FamilyCommandDeps extends SyncFamilyDeps {
  readonly fleet: Omit<FleetSyncDeps, 'modules' | 'roleOf'>
}

export function registerFamilyCommands(registry: SyncWriteRegistry, deps: FamilyCommandDeps): void {
  registerSyncFamily(registry, AUTOMATION_SYNC_FAMILY, deps)
  registerSyncFamily(registry, WORKFLOW_SYNC_FAMILY, deps)
  registerSyncFamily(registry, CONVERSATION_SYNC_FAMILY, deps)
  registerSyncFamily(registry, SUPERAGENT_SYNC_FAMILY, deps)
  registerSyncFamily(registry, MAIL_SYNC_FAMILY, deps)
  registerMailAwaitObserved(registry, deps)
  registerSessionFamilyCommands(registry, deps)
  registerOfferCommands(registry, deps)
  registerSessionTitle(registry, deps)
  registerApprovalRequest(registry, deps)
  registerShellCommands(registry, deps)
  registerFleetCommands(registry, { ...deps.fleet, modules: deps.modules, roleOf: deps.roleOf })
  registerNoticeCommands(registry, { notices: () => deps.modules().notices })
  registerConcertmasterCommands(registry, deps)
  registerPersonMemoryCommands(registry, deps)
}
