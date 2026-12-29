/**
 * THE QUERY DEFINITION CENSUS THE STORE AUDITS SHARE [POD-6148, POD-6227, POD-7014].
 *
 * Two audits build every repository query without running it: the query-plan
 * audit (`store/query-plan-audit.test.ts`) plans each statement, and the
 * workspace-scope audit (`store/workspace-scope-audit.test.ts`) reads which
 * workspace each one touches. Both need the same set, reached the same way, so
 * this module holds it once:
 *
 *   - `FAMILY_SHAPES`, the shapes each family is built at;
 *   - `reachMethodDefinitions`, which drives the methods that make their
 *     definitions on first use;
 *   - `keyedDefinitions`, which pairs every registered definition with its
 *     source site, and `builtStatements`, which builds each one;
 *   - the raw SQL census and its two lists (`RAW_SQL_PLANNED`, `RAW_SQL_EXEMPT`).
 *
 * ONE MODULE INSTANCE (see the query-plan audit): a file that uses this opens
 * one store and reaches each definition site exactly once.
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asIssueId, asMachineId, asRepoId, firstAdminMemberId } from '@podium/model'
import type { SqlDatabase } from '@podium/runtime/sqlite'
import { type PreparedDefinition, preparedDefinitions } from '@podium/sync/adapters/sqlite/prepared'
import { fixtureWriteScope } from '@podium/sync/testing'
import { exportedTables } from '../modules/workspace-package/tables'
import type { SessionStore } from '../store'
import { auditedCollectionShapes } from '../store/collections'
import { shapeOf } from '../store/executor/sync-drizzle'
import { type IssueListingShape, listingKey } from '../store/issue-listings'
import { LEGACY_WORKTREE_MIGRATION, WORKTREE_END_COLUMNS } from '../store/issues'
import { IMPLIED_JOB_CASES, tablePlan } from '../store/workspace-package'
// Loaded for its statements: only the hosted import's service and job import it (POD-9040).
import '../store/workspace-import'
import { purgeList, SELF_REFERENCE_COLUMNS } from '../store/workspace-purge'
import { issueRowFixture } from './issue-row'
import {
  censusScope,
  type QueryDefinitionSite,
  queryDefinitionSites,
  type RawSqlSite,
  rawSqlScope,
  rawSqlSites,
} from './prepared-census'
import {
  type BuiltStatement,
  definitionFrame,
  recordingDrizzle,
  siteContaining,
  statementsOf,
} from './query-plan-audit'

export const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../..')

export const SIZES = [1, 4] as const

/**
 * The shapes each family is audited at, keyed `file:name`. A family's key
 * comes from a finite domain; list each value whose SQL differs in a way the
 * plan can see (each optional filter on its own, each principal shape). A
 * family missing here fails the audit.
 */
/**
 * The issue listing shapes the reports use (POD-6191, `modules/issues/service/
 * reads.ts`), each scoped to a repository and filtered for a reader, and each
 * across every repository unrestricted; the search shape with every filter.
 */
const LISTING_BASES: readonly Omit<IssueListingShape, 'repo'>[] = [
  { live: false, order: 'repo-seq' },
  // `list`, the newest `limit` issues (POD-9010), and for one assignee.
  { live: false, limit: true, order: 'repo-seq-desc' },
  { live: false, assignee: true, limit: true, order: 'repo-seq-desc' },
  { live: true, state: 'ready', order: 'priority-seq' },
  { live: true, state: 'blocked', order: 'priority-seq' },
  { live: true, order: 'path-seq' },
  { live: true, parents: 1, order: 'path-seq' },
  { live: true, unarchived: true, parents: 1, order: 'path-seq' },
  { live: true, state: 'open', completeParent: true, order: 'path-seq' },
  { live: true, state: 'open', order: 'seq' },
  { live: true, state: 'open', updatedBefore: true, order: 'updated' },
  { live: false, state: 'open', parents: 1, order: 'repo-seq' },
  { live: true, state: 'ready', order: 'repo-seq' },
  {
    live: true,
    state: 'open',
    stage: true,
    priority: true,
    type: true,
    assignee: true,
    parent: true,
    label: true,
    text: true,
    order: 'priority-seq',
  },
  { live: true, deferred: true, order: 'priority-seq' },
  // `search` (POD-9010): its first `limit` hits, with no filter and with every one.
  { live: true, limit: true, order: 'priority-seq' },
  {
    live: true,
    state: 'open',
    stage: true,
    priority: true,
    type: true,
    assignee: true,
    parent: true,
    label: true,
    text: true,
    limit: true,
    order: 'priority-seq',
  },
  // A search page (POD-7108): the first, and one after a cursor.
  { live: true, text: true, limit: true, order: 'priority-seq' },
  { live: true, text: true, after: true, limit: true, order: 'priority-seq' },
  { live: true, unarchived: true, state: 'open', topLevel: true, order: 'seq' },
  { live: true, unarchived: true, state: 'closed', topLevel: true, order: 'path-seq' },
  { live: false, hasWorktree: true, order: 'path-seq' },
  { live: true, deferred: true, order: 'path-seq' },
  { live: true, unarchived: true, hasWorktree: true, order: 'path-seq' },
  { live: true, text: true, order: 'path-seq' },
]
const LISTING_KEYS = LISTING_BASES.flatMap((base) => [
  listingKey({ ...base, repo: true }),
  listingKey({ ...base, repo: false }),
])
const SCOPE_KEYS = [
  listingKey({ live: true, order: 'path-seq', repo: true }),
  listingKey({ live: true, order: 'path-seq', repo: false }),
]

/** A package family's shapes: each of `of`'s for every exported table, first and `|after`. */
function packageShapes(of: (table: string) => readonly string[]): string[] {
  return exportedTables().flatMap((table) =>
    of(table).flatMap((shape) => [shape, `${shape}|after`]),
  )
}

export const FAMILY_SHAPES: ReadonlyMap<string, readonly (string | number)[]> = new Map<
  string,
  readonly (string | number)[]
>([
  ['apps/server/src/store/machine-reports.ts:writeValuesApplied', [1, 4, 256]],
  ['apps/server/src/store/blob-deletions.ts:remove', [...SIZES, 256]],
  ['apps/server/src/store/blob-deletions.ts:pending', [...SIZES, 512]],
  [
    'apps/server/src/store/file-audit.ts:referencesAmong',
    ['artifacts', 'pending-uploads', 'chat', 'chat-bodies', 'transcripts'].flatMap((root) =>
      [1, 4, 16, 64, 128].map((size) => `${root}|${size}`),
    ),
  ],
  ['apps/server/src/store/pending-uploads.ts:deleteUploadBatch', SIZES],
  // The workspace purge (POD-8495): one delete a table it batches through, one clear a table
  // that references itself.
  ['apps/server/src/store/workspace-purge.ts:purgeBatch', purgeList()],
  ['apps/server/src/store/workspace-purge.ts:clearSelfReferences', SELF_REFERENCE_COLUMNS],
  // The workspace package (POD-9039): a page, an insert and a fix-up of every table it carries.
  [
    'apps/server/src/store/workspace-package.ts:pageRows',
    exportedTables().flatMap((table) =>
      tablePlan(table).key.length === 0 ? [table] : [table, `${table}|after`],
    ),
  ],
  ['apps/server/src/store/workspace-package.ts:insertRows', exportedTables()],
  [
    'apps/server/src/store/workspace-package.ts:pageSelfReferences',
    packageShapes((t) => tablePlan(t).selfReferences.map((column) => `${t}.${column}`)),
  ],
  [
    'apps/server/src/store/workspace-package.ts:setSelfReferences',
    exportedTables().flatMap((t) => tablePlan(t).selfReferences.map((column) => `${t}.${column}`)),
  ],
  [
    'apps/server/src/store/workspace-package.ts:scheduleImpliedJobs',
    Object.keys(IMPLIED_JOB_CASES),
  ],
  ['apps/server/src/store/settings.ts:modelCatalogValues', SIZES],
  ['apps/server/src/store/quota-history.ts:readings', SIZES],
  // The collection fetch (POD-7085): every shape the record declarations can ask.
  ['apps/server/src/store/collections.ts:collectionRows', auditedCollectionShapes()],
  [
    'apps/server/src/store/settings-audit.ts:securityEventsNewestFirst',
    ['all', 'people', 'machines', 'credentials', 'comments'].flatMap((kind) =>
      [0, 1].flatMap((actor) => [0, 1].map((refused) => `${kind}|${actor}|${refused}`)),
    ),
  ],
  // The record builders' by-id reads (POD-6763).
  ['apps/server/src/store/automations.ts:liveAutomationsOfIds', SIZES],
  ['apps/server/src/store/automations.ts:liveRunsOfIds', SIZES],
  // The windowed kinds' reads (POD-6766).
  ['apps/server/src/store/messages.ts:confirmedChatTail', ['live|1', 'live|4', 'any|1', 'any|4']],
  ['apps/server/src/store/interactions.ts:onFeedInteractionsOfIds', SIZES],

  ['apps/server/src/store/sessions.ts:pinsOfUsers', SIZES],
  // The change capture's mappings (POD-6920): a captured row to its records.
  ['apps/server/src/store/sessions.ts:personalRecordKeysOfUsers', SIZES],
  ['apps/server/src/store/issues.ts:issuesOfLabels', SIZES],
  ['apps/server/src/store/workflows.ts:runIdsOfRevisions', SIZES],
  ['apps/server/src/store/sessions.ts:tabOrdersOfUsers', SIZES],

  ['apps/server/src/store/workflows.ts:workflowsOfIds', SIZES],
  ['apps/server/src/store/workflows.ts:revisionsOfIds', SIZES],
  ['apps/server/src/store/workflows.ts:runsOfIds', SIZES],
  ['apps/server/src/store/workflows.ts:stepsOfRuns', SIZES],
  ['apps/server/src/store/workflows.ts:assignedSessionsOfRuns', SIZES],
  ['apps/server/src/store/events.ts:relocateCheckpoints', SIZES],
  ['apps/server/src/store/events.ts:subscriptionsOfIds', SIZES],
  ['apps/server/src/store/checkouts.ts:checkoutsOfMachines', SIZES],
  ['apps/server/src/store/cloud-machines.ts:byMachines', SIZES],
  // The counters of this process's connected machines (POD-7688).
  ['apps/server/src/store/machine-nudges.ts:ofMachines', SIZES],
  ['apps/server/src/store/machine-pairing-codes.ts:deleteKeys', [1, 2, 4, 8, 16, 32, 64, 128]],
  ['apps/server/src/store/chatgpt-sign-in-attempts.ts:deleteKeys', [1, 2, 4, 8, 16, 32, 64, 128]],

  ['apps/server/src/store/effects.ts:effectsByIds', [...SIZES, 1024]],
  ['apps/server/src/store/effects.ts:liveEffectsOfIds', SIZES],
  ['apps/server/src/store/automations.ts:automationOwnersOfIds', SIZES],
  ['apps/server/src/store/automations.ts:runOwnersOfIds', SIZES],
  ['apps/server/src/store/effects.ts:audiencesOfIds', SIZES],
  [
    'apps/server/src/store/effects.ts:settleEffect',
    ['running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'],
  ],
  ['apps/server/src/store/effects.ts:effectsInStatus', ['pending', 'running']],
  ['apps/server/src/store/effects.ts:decideEffect', ['approve', 'deny']],
  ['apps/server/src/store/effects.ts:newestOnTargetIn', ['active', 'succeeded']],
  ['apps/server/src/store/effects.ts:liveOnTargetKeys', ['1x1', '2x4', '2x512', '4x512']],
  ['apps/server/src/store/user-layout.ts:layoutRowsPage', ['start', 'after']],
  ['apps/server/src/store/user-layout.ts:worktreesOfSessions', SIZES],
  ['apps/server/src/store/users.ts:insertInvite', ['id']],
  ['apps/server/src/store/conversations/registry.ts:segmentsWithPaths', SIZES],
  ['apps/server/src/store/conversations/registry.ts:parentsOf', SIZES],
  ['apps/server/src/store/conversations/registry.ts:nativeIdsOf', SIZES],
  ['apps/server/src/store/conversations/registry.ts:pathsOfNativeIds', SIZES],
  // The lake conversion's keyset pages (POD-7053): the first page and each later one.
  ['apps/server/src/store/conversations/mirror.ts:lakeConversionSegments', ['start', 'after']],
  ['apps/server/src/store/conversations/mirror.ts:lakeConversionArchived', ['start', 'after']],
  ['apps/server/src/store/transcript-costs.ts:costsOfIssues', SIZES],
  ['apps/server/src/store/grants.ts:grantsOfResources', SIZES],
  // The live drive check's read (POD-8449): the same list, less disabled members' edges.
  ['apps/server/src/store/grants.ts:actingGrantsOfResources', SIZES],
  // Credential management Task 4: the credentials a person was given, their
  // allowed machines, and the grants to a person or to all members.
  ['apps/server/src/store/credentials.ts:credentialsByIds', SIZES],
  ['apps/server/src/store/credentials.ts:allowedMachinesOfMany', SIZES],
  ['apps/server/src/store/credentials.ts:credentialsForRemoval', ['first', 'after']],
  ['apps/server/src/store/grants.ts:grantsToGrantees', SIZES],
  // A removed member's keys (POD-7594): their grants, chunked at 500.
  ['apps/server/src/store/grants.ts:deleteGrantsOfCredentials', SIZES],
  ['apps/server/src/store/grants.ts:ownersOfCredentials', SIZES],
  ['apps/server/src/store/grants.ts:reparentGrantsOnCredentials', SIZES],
  ['apps/server/src/store/grants.ts:deleteGrantsGivenOnCredentials', SIZES],
  ['apps/server/src/store/grants.ts:deleteGrantsGivenOnResource', SIZES],
  // The notice inbox (POD-6881): the open notices a record build names, chunked at 500.
  ['apps/server/src/store/notices.ts:openOfIds', SIZES],
  // A Concertmaster's conversation (POD-7211): the entries a record build names, chunked at 500.
  ['apps/server/src/store/concertmaster.ts:entriesOfIds', SIZES],
  // The session record's open-ask time and count (POD-7536, POD-7705).
  ['apps/server/src/store/concertmaster.ts:openAsksOfIds', SIZES],
  // Person memory (POD-7745): the facts a record build names, chunked at 500; recall's
  // two matches over current facts or all of them.
  ['apps/server/src/store/person-memory.ts:factsOfIds', SIZES],
  [
    'apps/server/src/store/person-memory.ts:recallFacts',
    ['fts|current', 'fts|all', 'substring|current', 'substring|all'],
  ],
  ['apps/server/src/store/grants.ts:grantsOfResourceKeys', ['1x1', '2x4', '4x512']],
  ['apps/server/src/store/grants.ts:audiencesOf', SIZES],
  ['apps/server/src/store/machines.ts:machinesByIds', SIZES],
  ['apps/server/src/store/machines.ts:logLevelTargetsOf', ['all', 'one']],
  ['apps/server/src/store/machines.ts:setLogLevelsOf', SIZES],
  // A machine's checkouts, its roots, and each member's reach and lost
  // checkouts on it, for a batch of machines (POD-6644).
  ['apps/server/src/store/checkouts.ts:pathsOfMachines', SIZES],
  ['apps/server/src/store/checkouts.ts:rootPathsOfMachines', SIZES],
  ['apps/server/src/store/checkouts.ts:reachOfMachines', SIZES],
  ['apps/server/src/store/checkouts.ts:lostOfMachines', SIZES],
  // Reach writes use bounded power-of-two shapes; include the padded maximum.
  ['apps/server/src/store/checkouts.ts:upsertReach', [1, 4, 512]],
  ['apps/server/src/store/checkouts.ts:deleteReach', [1, 4, 512]],
  ['apps/server/src/store/checkouts.ts:insertLost', [1, 4, 512]],
  ['apps/server/src/store/checkouts.ts:deleteLost', [1, 4, 512]],
  ['apps/server/src/store/users.ts:accountsByIds', SIZES],
  ['apps/server/src/store/assistant-connections.ts:connectionNames', SIZES],
  [
    'apps/server/src/store/issue-listings.ts:taskListing',
    [
      '1,open,plain',
      '4,open,createdBy+text+updatedSince+after',
      '4,closed,after',
      '4,any,updatedSince+after',
      '512,closed,createdBy',
    ],
  ],
  ['apps/server/src/store/issues.ts:worktreeOwnersOf', SIZES],
  ['apps/server/src/store/issues.ts:liveWorktreesOnMachines', SIZES],
  ['apps/server/src/store/issues.ts:issueClosureRowsOf', SIZES],
  ['apps/server/src/store/parking-facts.ts:factsOfMany', SIZES],
  ['apps/server/src/store/grants.ts:upsertGrant', ['set', 'keep']],
  ['apps/server/src/store/grants.ts:deleteGrantsOfResource', ['retain', 'all']],
  ['apps/server/src/store/sessions.ts:personalRecordKeys', SIZES],
  ['apps/server/src/store/sessions.ts:bindingOwnersOfIds', SIZES],
  ['apps/server/src/store/sessions.ts:bindingFactsOfIds', SIZES],
  ['apps/server/src/store/sessions.ts:sessionsOfIds', SIZES],
  ['apps/server/src/store/sessions.ts:stoppingOfIds', SIZES],
  ['apps/server/src/store/sessions.ts:liveSessionsOfResumeValues', SIZES],
  ['apps/server/src/store/sessions.ts:liveSessionsOfIssueIds', SIZES],
  ['apps/server/src/store/sessions.ts:liveSessionsOfIssueIdsForOwner', SIZES],
  ['apps/server/src/store/transcript-costs.ts:latestWindow', ['all', 'owner']],
  // A flight deck's seat columns, provenance, children and open asks (POD-7431).
  ['apps/server/src/store/sessions.ts:seatFactsOfIssueIds', SIZES],
  ['apps/server/src/store/sessions.ts:seatFactsOfIds', SIZES],
  ['apps/server/src/store/sessions.ts:agentStatesOfIds', SIZES],
  ['apps/server/src/store/sessions.ts:seatFactsOfResumeValues', SIZES],
  ['apps/server/src/store/issues.ts:liveIssuesStartedBy', SIZES],
  ['apps/server/src/store/issues.ts:liveUnarchivedChildRows', SIZES],
  ['apps/server/src/store/interactions.ts:openCountsOfSessions', SIZES],
  ['apps/server/src/store/sessions.ts:insertSessionOfShape', ['id']],
  [
    'apps/server/src/store/sessions.ts:updateSessionColumns',
    [
      'title|',
      'name,nameSource|nameSource:!',
      'cwd,machineId|machineId:=',
      'refIssueId,refLetter|refDraft:null,refIssueId:null',
      'conversationBinding|',
    ],
  ],
  ['apps/server/src/store/sessions.ts:offersOfIds', SIZES],
  ['apps/server/src/store/sessions.ts:draftTimesOfIds', SIZES],
  ['apps/server/src/store/observation-checkpoints.ts:boundLeasesOfIds', SIZES],
  ['apps/server/src/store/observation-checkpoints.ts:leasesOfIds', SIZES],
  // The set fence of a daemon attach's probes (POD-7574).
  ['apps/server/src/store/observation-checkpoints.ts:leaseIdentitiesOfIds', SIZES],
  ['apps/server/src/store/observation-checkpoints.ts:advanceLeaseGenerationsOfIds', SIZES],
  ['apps/server/src/store/conversations/registry.ts:podiumIdsOfSegments', SIZES],
  // The page reads of chat_items (POD-9054).
  ['apps/server/src/store/chat-items.ts:pageRows', ['newest', 'before', 'after', 'since']],
  ['apps/server/src/store/conversations/index.ts:curatedConversationsOf', SIZES],
  ['apps/server/src/store/conversations/index.ts:recordRows', SIZES],
  ['apps/server/src/store/conversations/index.ts:recordPage', ['start', 'after']],
  ['apps/server/src/store/machines.ts:scanDiagnostics', ['all', 'machine']],
  ['apps/server/src/store/issue-git-states.ts:byIds', SIZES],
  ['apps/server/src/store/saved-readings.ts:byIds', SIZES],
  ['apps/server/src/store/saved-readings.ts:agentStateByIds', SIZES],
  ['apps/server/src/store/saved-readings.ts:contextByIds', SIZES],
  ['apps/server/src/store/saved-readings.ts:presentByIds', SIZES],
  ['apps/server/src/store/saved-readings.ts:runningByIds', SIZES],
  ['apps/server/src/store/issue-git-states.ts:pageOf', ['start', 'after']],
  ['apps/server/src/store/issue-panel.ts:todoPage', ['start', 'after']],
  ['apps/server/src/store/issue-panel.ts:todoByIds', SIZES],
  ['apps/server/src/store/issue-panel.ts:todoOfIssues', SIZES],
  ['apps/server/src/store/issue-panel.ts:artifactPage', ['start', 'after']],
  ['apps/server/src/store/issue-panel.ts:artifactByIds', SIZES],
  ['apps/server/src/store/issue-panel.ts:artifactOfIssues', SIZES],
  ['apps/server/src/store/issue-panel.ts:deferredPage', ['start', 'after']],
  ['apps/server/src/store/issue-panel.ts:deferredByIds', SIZES],
  ['apps/server/src/store/issue-panel.ts:deferredOfIssues', SIZES],
  ['apps/server/src/store/issue-panel.ts:statePage', ['start', 'after']],
  ['apps/server/src/store/issue-panel.ts:stateByIds', SIZES],
  ['apps/server/src/store/issue-panel.ts:stateOfIssues', SIZES],
  ['apps/server/src/store/machines.ts:machineRecordPage', ['start', 'after']],
  ['apps/server/src/store/sessions.ts:liveSessionsOfStatuses', SIZES],
  ['apps/server/src/store/sessions.ts:liveSessionsOfBirthLetter', SIZES],
  ['apps/server/src/store/sessions.ts:liveSessionsReferencingIssues', SIZES],
  ['apps/server/src/store/sessions.ts:liveSessionsSpawnedBy', SIZES],
  ['apps/server/src/store/sessions.ts:readAtOfUserSessions', SIZES],
  ['apps/server/src/store/sessions.ts:snoozesOfUserSessions', SIZES],
  ['apps/server/src/store/events.ts:relationshipSubscriptionFor', SIZES],
  ['apps/server/src/store/events.ts:matchingSubscriptions', ['r|1', 'a|1', 'ra|4']],

  ['apps/server/src/store/machines.ts:rotateCredentialOf', ['null', 'key']],
  ['apps/server/src/store/issues.ts:issuesByIds', SIZES],
  ['apps/server/src/store/issues.ts:issueAccessByIds', SIZES],
  ['apps/server/src/store/issues.ts:issueAncestorEdges', SIZES],
  ['apps/server/src/store/issues.ts:issueUserStatesOf', SIZES],
  ['apps/server/src/store/issues.ts:issueRefsAtSeqsOf', SIZES],
  ['apps/server/src/store/issue-listings.ts:issueListing', LISTING_KEYS],
  ['apps/server/src/store/issue-listings.ts:issueCountGroups', SCOPE_KEYS],
  ['apps/server/src/store/issue-listings.ts:issueStatTotals', SCOPE_KEYS],
  ['apps/server/src/store/issue-listings.ts:deferralsOf', SCOPE_KEYS],
  ['apps/server/src/store/issue-listings.ts:labelsOfIssues', SIZES],
  ['apps/server/src/store/issue-listings.ts:depsFromIssues', SIZES],
  ['apps/server/src/store/issue-listings.ts:depsToIssues', SIZES],
  ['apps/server/src/store/issue-listings.ts:commentCountsOfIssues', SIZES],
  ['apps/server/src/store/issue-listings.ts:liveChildrenOf', SIZES],
  ['apps/server/src/store/issue-listings.ts:sortScopeOf', ['parent', 'top', 'top-unpinned']],
  ['apps/server/src/store/issues.ts:labelsNamed', SIZES],
  ['apps/server/src/store/issues.ts:patchLabel', ['color', 'description', 'color,description']],
  ['apps/server/src/store/issues.ts:commentSearch', ['all', 'limited']],
  ['apps/server/src/store/issues.ts:issueRowsPage', ['start', 'after']],
  ['apps/server/src/store/issues.ts:IssuesRepository.upsert', [shapeOf(issueRowFixture())]],
  [
    'apps/server/src/store/issues.ts:IssuesRepository.worktreeEnd',
    // Every nonempty subset, in the same column order as applyWorktreeEnd.
    WORKTREE_END_COLUMNS.reduce<string[]>((shapes, column) => {
      shapes.push(column, ...shapes.map((shape) => `${shape},${column}`))
      return shapes
    }, []),
  ],
  [
    'apps/server/src/store/events.ts:eventsSince',
    [
      'b0|k0|x0|r0|s0|asc',
      'b0|k0|x0|r0|s0|desc',
      'b1|k0|x0|r0|s0|desc',
      'b0|k2|x0|r0|s0|asc',
      'b0|k0|x2|r0|s0|asc',
      'b0|k0|x0|r1|s0|asc',
      'b0|k0|x0|r0|s1|asc',
      // One subject's page newest first below a cursor, bookkeeping kinds left out (POD-5832).
      'b1|k0|x1|r0|s1|desc',
    ],
  ],
  ['apps/server/src/store/messages.ts:insertMessage', ['id']],
  ['apps/server/src/store/messages.ts:messagesWithIds', SIZES],
  ['apps/server/src/store/messages.ts:attachmentMessagesOfItems', SIZES],
  ['apps/server/src/store/messages.ts:messagesAddressedTo', ['no-id', 'id']],
  ['apps/server/src/store/messages.ts:ledger', ['issue', 'session', 'both']],
  ['apps/server/src/store/messages.ts:waitingPages', SIZES],
  ['apps/server/src/store/messages.ts:waitingTargetsAmong', SIZES],
  [
    'apps/server/src/store/messages.ts:pendingSummaryOf',
    ['no-id', 'id', 'session', 'session-blank'],
  ],
  [
    'apps/server/src/store/messages.ts:pendingSendersOf',
    ['no-id', 'id', 'session', 'session-blank'],
  ],
  ['apps/server/src/store/messages.ts:pendingCountOf', ['no-id', 'id', 'session', 'session-blank']],
  ['apps/server/src/store/messages.ts:existingIdsAmong', SIZES],
  ['apps/server/src/store/messages.ts:receiptsAmong', SIZES],
  ['apps/server/src/store/messages.ts:sentAmong', SIZES],
  ['apps/server/src/store/messages.ts:communicatedSince', ['no-id', 'id']],
  ['apps/server/src/store/messages.ts:swapHarnessRef', ['null', 'text']],
  ['apps/server/src/store/messages.ts:openBoundTo', ['1', '4', '1|issue', '4|issue']],
  ['apps/server/src/store/messages.ts:waitingAddressPage', ['start', 'after']],
  ['apps/server/src/store/messages.ts:wakeCooldownsOf', SIZES],
  ['apps/server/src/store/messages.ts:pendingDeliveredToPage', ['start', 'after']],
  ['apps/server/src/store/messages.ts:delegationInStatusPage', ['start', 'after']],
  ['packages/sync/src/adapters/sqlite/sync-repository.ts:insertChangeRows', SIZES],
  ['packages/sync/src/adapters/sqlite/sync-repository.ts:upsertAccessMoves', SIZES],
  // POD-7766: the visibility heal's last move of every member held by a process.
  ['packages/sync/src/adapters/sqlite/sync-repository.ts:lastAccessMovesOf', SIZES],
  ['packages/sync/src/adapters/sqlite/sync-repository.ts:installedRowsOfKeys', SIZES],
  ['packages/sync/src/adapters/sqlite/sync-repository.ts:changesWithPrior', SIZES],
  // POD-7981: the rows a collapsed delta sends, read by seq.
  ['packages/sync/src/adapters/sqlite/sync-repository.ts:changesAt', SIZES],
  ['packages/sync/src/adapters/sqlite/sync-repository.ts:installedIdsUnderPrefixes', SIZES],
  [
    'packages/sync/src/adapters/sqlite/sync-repository.ts:serverTableQueries.queuedCounts',
    ['all', 'one', ...SIZES],
  ],
  [
    'packages/sync/src/adapters/sqlite/sync-repository.ts:serverTableQueries.queuedDeliveryOf',
    SIZES,
  ],
  [
    'apps/server/src/store/workflows.ts:workflowsWhere',
    ['a1|s0|r0', 'a0|s0|r0', 'a0|s1|r0', 'a0|s1|r1', 'a1|s0|r1'],
  ],
  ['apps/server/src/store/workflows.ts:insertRunSteps', SIZES],
  // The feed's visibility facts for a batch of workflow-family rows (POD-6676).
  ['apps/server/src/store/workflows.ts:workflowOwnersOfIds', SIZES],
  ['apps/server/src/store/workflows.ts:revisionWorkflowsOfIds', SIZES],
  ['apps/server/src/store/workflows.ts:bindingOwnersOfTargets', SIZES],
  ['apps/server/src/store/workflows.ts:runOwnersOfIds', SIZES],
  [
    'apps/server/src/store/conversations/index.ts:recentConversations',
    [
      'dated|any',
      'dated|posix',
      'dated|windows',
      'undated|any',
      'undated|posix',
      'undated|windows',
    ],
  ],
  [
    'apps/server/src/store/conversations/index.ts:searchConversations',
    ['fts|any', 'fts|posix', 'fts|windows', 'like|any', 'like|posix', 'like|windows'],
  ],
  ['apps/server/src/store/conversations/mirror.ts:segmentsToMirror', ['all', 'dirty']],
  // The search key table's DDL and its catch-up (POD-7022: the workspace column).
  [
    'apps/server/src/store/conversations/transcript-index.ts:createTranscriptKeys',
    ['table', 'drop'],
  ],
  [
    'apps/server/src/store/conversations/transcript-index.ts:catchUpKeys',
    ['all|owned', 'all|every', 'after-last|owned', 'after-last|every'],
  ],
])

/**
 * RAW SQL OUTSIDE THE REPOSITORIES [POD-6227]. A statement handed straight to
 * a database handle (`db.prepare(sql)`) is no `prepared(...)` definition, so
 * the census above never sees it. The raw census (`rawSqlSites`) lists every
 * such statement in the server's and the sync package's production source,
 * and each must be on one of these two lists, keyed `file:sql` (the SQL with
 * its whitespace folded):
 * - PLANNED: run against this database's schema, so the audit plans it like a
 *   repository query and the same lists explain a scan or a sort. The value
 *   says why it is raw rather than a repository query.
 * - EXEMPT (by key, by file, or by directory with a trailing `/`): not a
 *   query on the server's tables at run time, with the reason.
 * A raw statement added anywhere in that source fails the census until it is
 * listed, and a listed key with no site left fails it too.
 */
export const RAW_SQL_PLANNED: ReadonlyMap<string, string> = new Map([])

export const RAW_SQL_EXEMPT: ReadonlyMap<string, string> = new Map([
  [
    'apps/server/src/store/executor/',
    'The drivers: they prepare the statements the repositories built, which the audit plans at their definitions.',
  ],
  [
    'apps/server/src/migrations/',
    'Migration bookkeeping and boot repair (sqlite_master, the migration ledger, VACUUM INTO, quick_check): run once at boot or by a maintenance command before the server serves, on the schema the migrations are building.',
  ],
  [
    'packages/sync/src/adapters/mobile-sqlite/',
    "The phone replica's own database (its outbox and meta tables), not the server's.",
  ],
  [
    'apps/server/src/installation-identity-import.ts',
    'One-time data migration at boot, on the exclusive migration connection, behind its receipt (installation_identity_import_v1): meta and server_secrets by primary key.',
  ],
  [
    'apps/server/src/settings-config-import.ts',
    'One-time data migration at boot of the legacy config.json settings, on the exclusive migration connection, behind its receipt (settings_config_import_v1).',
  ],
  [
    'apps/server/src/enrollment-ledger-import.ts',
    'One-time data migration at boot of the legacy enrollment ledger file, on the exclusive migration connection, behind its marker (enrollment_ledger_imported).',
  ],
  [
    'apps/server/src/store/legacy-plaintext.ts',
    "Boot-only legacy step that destroys the old plaintext keys once the vault holds them, on the store's exclusive lane before the server serves, and skipped once its state row in meta says done with no old row left: meta by primary key, and accounts and workspace_secrets, both small tables. PRAGMAs and VACUUM are no queries.",
  ],
  [
    'apps/server/src/store/legacy-plaintext-jobs.ts',
    'Legacy plaintext cleanup job on its own connection in a worker thread: VACUUM of the file and the WAL checkpoint that folds the compacted copy back in, and the snapshot scrub over retained backups. PRAGMAs and VACUUM are no queries.',
  ],
  [
    'apps/server/src/store/native-login-transfer-sweep.ts',
    'Boot-only legacy sweep on the migration connection, before anything else opens the file: one count per secrets table of the leftover login transfer rows (small tables), and the delete with its secure_delete and WAL checkpoint PRAGMAs only when one is left.',
  ],
  [
    'apps/server/src/fingerprint-key-import.ts',
    'One-time data migration at boot of the legacy fingerprint key file, on the exclusive migration connection, behind its receipt (secret_fingerprint_import_v1).',
  ],
  [
    'apps/server/src/store.ts:SELECT 1 FROM sqlite_master WHERE name = ?',
    "Boot-only, once per open of a SQLite file: whether the conversations' search table and its triggers exist, by name in the schema catalogue (POD-7704). The catalogue is not a server table.",
  ],
  [
    'apps/server/src/modules/server-transfer/target-import.ts',
    "The server move's offline candidate verification (POD-9040/9041): reads the candidate SQLite file's sync_feed row and migration ledger by workspace key and ordered migration name before the new server opens it; never a serving request path.",
  ],
  [
    'apps/server/src/modules/workspace-package/installation.ts',
    "The server move's installation-section import (POD-9043): one explicit offline operation on the fresh target SQLite file before any server serves it; PRAGMAs, small identity and install tables by key, and install meta rows.",
  ],
  [
    'apps/server/src/live/relay.ts:input',
    "Not SQL: the session instruction registry's `prepare(input)`, which builds a session's start instructions.",
  ],
  [
    'apps/server/src/modules/sessions/instructions.ts:context',
    "Not SQL: an instruction provider's `prepare(context)`, which builds a session's start instructions.",
  ],
  [
    'apps/server/src/modules/messages/context-providers.ts:input',
    "Not SQL: a message context provider's `prepare(input)`, which builds the text put in front of one message (POD-7777).",
  ],
  [
    'apps/server/src/modules/workspace-import/service.ts:entries',
    "Not SQL: the transcript stage's `prepare(entries)`, which checks and writes the copied transcript plan (POD-9040).",
  ],
])

/**
 * How a census reads the repository: every path under a directory, and a file's text. Each
 * audit makes its own from `node:fs`, so the test file itself shows that it reads source it
 * does not import, which is what puts it in the shard whose inputs are the whole tree
 * (`scripts/server-test-shards.ts`, rule 2).
 */
export interface SourceTree {
  /** The repository path of every entry under `dir`, recursively, with `/` separators. */
  list(dir: string): string[]
  /** The text of the file at a repository path. */
  read(file: string): string
}

/**
 * Production sources that may define queries: the raw SQL census's production scope,
 * without spikes or the helper modules that call `prepared` to build another helper
 * rather than a definition site of their own.
 */
const DEFINITION_HELPERS: ReadonlySet<string> = new Set([
  'apps/server/src/store/executor/dialect-prepared.ts',
  'packages/sync/src/adapters/pg/dialect.ts',
])

const DEFINITION_CALL =
  /\b(?:prepared|preparedFamily|preparedGlobal|preparedAcross|dialectPrepared)\b/

function definitionSourcePaths(paths: readonly string[]): string[] {
  return rawSqlScope(paths).filter(
    (path) => !path.includes('/spike/') && !DEFINITION_HELPERS.has(path),
  )
}

function isDefinitionSource(path: string): boolean {
  return definitionSourcePaths([path]).length === 1
}

/**
 * The repository sources the definition census covers: the repositories, and every
 * production server/sync file that defines a query, such as a module store.
 */
export function trackedSources(tree: SourceTree): string[] {
  const repositories = censusScope(
    ['apps/server/src/store', 'packages/sync/src/adapters/sqlite'].flatMap((dir) => tree.list(dir)),
  )
  const covered = new Set(repositories)
  const elsewhere = definitionSourcePaths([
    ...tree.list('apps/server/src'),
    ...tree.list('packages/sync/src'),
  ]).filter((file) => {
    if (covered.has(file)) return false
    const source = tree.read(file)
    return DEFINITION_CALL.test(source) && queryDefinitionSites(file, source).length > 0
  })
  return [...new Set([...repositories, ...elsewhere])].sort()
}

/** Every raw SQL statement in the server's and the sync package's production source [POD-6227]. */
export function rawSqlCensus(tree: SourceTree): RawSqlSite[] {
  const paths = ['apps/server/src', 'packages/sync/src'].flatMap((dir) => tree.list(dir))
  return rawSqlScope(paths).flatMap((file) => rawSqlSites(file, tree.read(file)))
}

export const rawKey = (site: RawSqlSite): string => `${site.file}:${site.sql}`

/** Why a raw statement is not planned, or undefined when nothing exempts it. */
export function rawExemption(site: RawSqlSite): string | undefined {
  const byKey = RAW_SQL_EXEMPT.get(rawKey(site))
  if (byKey !== undefined) return byKey
  for (const [key, reason] of RAW_SQL_EXEMPT) {
    if (key === site.file || (key.endsWith('/') && site.file.startsWith(key))) return reason
  }
  return undefined
}

/** Run, ignoring the outcome: a definition registers before its statement runs. */
async function attempt(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch {
    // The statement may refuse on these planted rows; the definition was made.
  }
}

/**
 * Reach the definitions made inside a method rather than at module level.
 *
 * `IssuesRepository` and `ReposRepository` define their writes inside the
 * method that invalidates their read cache first (see `issueWrites` and
 * `repoWrites`), and `MessagesRepository` defines one status write per move.
 * Such a definition is made the first time its method reaches it, so the
 * audit drives each method once, with rows planted to take the branch that
 * holds it. A new method-level definition that this does not reach fails the
 * coverage check by name.
 */
export async function reachMethodDefinitions(
  target: SessionStore,
  database: SqlDatabase,
): Promise<void> {
  // The full-text tables are made at runtime when search is enabled, not by a migration.
  await target.conversations.ensureFts(true)
  const machineId = asMachineId(target.hostMachine!.id)
  const ownerUserId = await firstAdminMemberId(target)
  const now = new Date().toISOString()
  database
    .prepare(
      'INSERT INTO machines (workspace_id, id, name, hostname, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(target.workspaceId, machineId, 'audit', 'audit', 'audit-token-hash', now, now)
  const auditIssue = (over: Parameters<typeof issueRowFixture>[0]) =>
    issueRowFixture({
      machineId,
      ownerUserId,
      createdByOnBehalfOf: null,
      parentId: null,
      supersededBy: null,
      duplicateOf: null,
      coordinatorSessionId: null,
      startedBySession: null,
      humanQuestionAskedBy: null,
      ...over,
    })
  await attempt(() =>
    target.repos.addRepo('/audit/one', machineId, 'https://example.invalid/one.git', 'AUD'),
  )
  const issue = auditIssue({
    id: 'iss_audit',
    stage: 'review',
    repoPath: '/audit/repo',
    repoId: 'repo_audit',
  })
  await attempt(() => target.issues.upsertIssue(fixtureWriteScope(), issue))
  await attempt(() =>
    target.issues.applyWorktreeEnd(
      asIssueId(issue.id),
      { stage: { wrote: issue.stage, to: 'in_progress' } },
      now,
    ),
  )
  // Two rows with no repo id and one seq: the legacy collision `renumberCollidingIssueSeqs`
  // repairs. A write through the repository resolves the repo id, so they are planted.
  database.exec(`
    CREATE TEMP TABLE audit_issue AS SELECT * FROM issues WHERE id = 'iss_audit';
    UPDATE audit_issue SET id = 'iss_audit_a', repo_id = NULL, seq = 7, repo_path = '/audit/one';
    INSERT INTO issues SELECT * FROM audit_issue;
    UPDATE audit_issue SET id = 'iss_audit_b';
    INSERT INTO issues SELECT * FROM audit_issue;
    DROP TABLE audit_issue;
  `)
  await attempt(() => target.issues.renumberCollidingIssueSeqs())
  // A row under the path whose repo id differs: the one `assignRepoIdToIssuesUnder` moves.
  await attempt(() =>
    target.issues.assignRepoIdToIssuesUnder(asRepoId('repo_audit_other'), '/audit/repo'),
  )
  // Boot already ran the legacy backfill and left its receipt; remove it so the backfill runs again.
  database.prepare('DELETE FROM meta WHERE key = ?').run(LEGACY_WORKTREE_MIGRATION)
  await attempt(() => target.issues.backfillLegacyWorktreeMachineIds(machineId))
  await attempt(() => target.issues.deleteIssue('iss_audit_b'))

  await attempt(() => target.repos.addRepo('/audit/two', machineId))
  await attempt(() => target.repos.setRepoPrefix(machineId, '/audit/two', 'AUDB'))
  // A row stored with a trailing slash: `updateRepoOrigin` renames it to the normalized path.
  database
    .prepare(
      'INSERT OR IGNORE INTO repos (workspace_id, machine_id, path, added_at) VALUES (?, ?, ?, ?)',
    )
    .run(target.workspaceId, machineId, '/audit/three/', new Date().toISOString())
  await attempt(() =>
    target.repos.updateRepoOrigin(machineId, '/audit/three', 'https://example.invalid/three.git'),
  )
  // A repo on its path-derived id, with a prefix: gaining an origin re-keys the prefix.
  await attempt(() => target.repos.addRepo('/audit/four', machineId))
  await attempt(() =>
    target.repos.updateRepoOrigin(machineId, '/audit/four', 'https://example.invalid/four.git'),
  )
  // A base branch set on a path-derived id whose origin already has a prefix
  // row elsewhere: gaining that origin carries the base branch across.
  await attempt(() => target.repos.addRepo('/audit/five', machineId))
  await attempt(() => target.repos.setRepoDefaultParentBranch(machineId, '/audit/five', 'develop'))
  await attempt(() =>
    target.repos.addRepo('/audit/six', machineId, 'https://example.invalid/five.git', 'AUDF'),
  )
  await attempt(() =>
    target.repos.updateRepoOrigin(machineId, '/audit/five', 'https://example.invalid/five.git'),
  )
  await attempt(() => target.repos.removeRepo('/audit/one', machineId))

  await attempt(() =>
    target.messages.addMessage(fixtureWriteScope(), {
      id: 'msg_audit',
      threadId: 'msg_audit',
      fromKind: 'operator',
      fromId: null,
      toKind: 'issue',
      toId: 'iss_audit',
      body: 'audit',
      createdAt: issue.createdAt,
      deliveryStatus: 'stored',
    } as unknown as Parameters<typeof target.messages.addMessage>[1]),
  )
  await attempt(() => target.messages.markCancelled(fixtureWriteScope(), 'msg_audit'))

  // Two `ReposRepository` methods each define the same statement into one slot
  // (`insertPrefixIfAbsent`, `deleteRow`), so whichever runs first makes it and
  // the other site is never evaluated. Empty those two slots and run the other
  // method. (Not a second store: every definition site must run exactly once,
  // because a site evaluated again later may report a different position.)
  const repoWrites = (target.repos as unknown as { repoWrites: Record<string, unknown> }).repoWrites
  delete repoWrites.insertPrefixIfAbsent
  delete repoWrites.deleteRow
  await attempt(() =>
    target.repos.ensurePrefixForRepoId(asRepoId('repo_audit_prefix'), 'auditprefix'),
  )
  await attempt(() => target.repos.removeRepo('/audit/two', machineId))
}

/** A query builder that is not a statement: a subquery another definition embeds. */
export function isFragment(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  if (typeof (value as { getSQL?: unknown }).getSQL === 'function') return true
  const parts = Object.values(value)
  return parts.length > 0 && parts.every(isFragment)
}

/** A definition the audit checks, by the key its lists use. */
export interface KeyedDefinition {
  readonly key: string
  readonly definition: PreparedDefinition
}

/**
 * Every registered definition paired with its source site, plus the coverage
 * facts: sites never reached, and definitions no site accounts for.
 *
 * A definition is paired with the site whose call spans the source line its
 * stack names (`siteContaining`), so the pairing of one definition does not
 * depend on any other, on the order the engine reports positions in, or on a
 * column [POD-7064]. `unmapped` lists each definition whose frame lands in a
 * census file but on no site, or on a site of the other kind (a family on a
 * plain definition, or the reverse): either means the frame is not where the
 * call is, and a census that took it would key the definition wrongly.
 */
export function keyedDefinitions(
  sources: readonly string[],
  tree: SourceTree,
  definitions: readonly PreparedDefinition[] = preparedDefinitions(),
): {
  sites: QueryDefinitionSite[]
  keyed: KeyedDefinition[]
  unregisteredSites: string[]
  unmapped: string[]
  untracked: string[]
} {
  const sites = sources.flatMap((file) => queryDefinitionSites(file, tree.read(file)))
  const sourceSet = new Set(sources)
  const sitesByFile = new Map<string, QueryDefinitionSite[]>()
  for (const site of sites)
    sitesByFile.set(site.file, [...(sitesByFile.get(site.file) ?? []), site])
  const unmapped = new Set<string>()
  const untracked = new Set<string>()
  const registered = new Set<QueryDefinitionSite>()
  const keyed: KeyedDefinition[] = []
  for (const definition of definitions) {
    const frame = definitionFrame(definition.site, REPO_ROOT)
    if (!frame) continue
    const at = `${frame.file}:${frame.line}:${frame.column}`
    const fileSites = sitesByFile.get(frame.file)
    if (!fileSites) {
      if (sourceSet.has(frame.file)) {
        unmapped.add(`${at}: a ${definition.kind} definition in a tracked file with no site`)
      } else if (isDefinitionSource(frame.file)) {
        untracked.add(`${at}: a ${definition.kind} definition in an untracked file`)
      }
      continue
    }
    const site = siteContaining(fileSites, frame.line)
    if (!site) {
      unmapped.add(`${at}: a ${definition.kind} definition on no definition site`)
      continue
    }
    if (site.kind !== definition.kind) {
      unmapped.add(`${at}: a ${definition.kind} definition on ${site.kind} site ${site.name}`)
      continue
    }
    registered.add(site)
    keyed.push({ key: `${site.file}:${site.name}`, definition })
  }
  return {
    sites,
    keyed,
    unregisteredSites: sites
      .filter((site) => !registered.has(site))
      .map((site) => `${site.file}:${site.startLine} ${site.name}`),
    unmapped: [...unmapped],
    untracked: [...untracked],
  }
}

/** One statement a definition built, at one of its shapes. */
export interface BuiltDefinitionStatement {
  readonly key: string
  readonly shape: string | number | undefined
  readonly definition: PreparedDefinition
  readonly statement: BuiltStatement
}

/**
 * Build each definition at each of its shapes on a drizzle instance that
 * records instead of running, and collect every statement (once per key and
 * SQL text), with what could not be built.
 */
export function builtStatements(
  keyed: readonly KeyedDefinition[],
  shapesOf: (key: string) => readonly (string | number)[] | undefined = (key) =>
    FAMILY_SHAPES.get(key),
): {
  built: BuiltDefinitionStatement[]
  fragments: string[]
  missingShapes: string[]
  buildErrors: string[]
} {
  const recording = recordingDrizzle()
  const built: BuiltDefinitionStatement[] = []
  const fragments = new Set<string>()
  const missingShapes = new Set<string>()
  const buildErrors: string[] = []
  const seen = new Set<string>()
  for (const { key, definition } of keyed) {
    if (definition.kind === 'family' && shapesOf(key) === undefined) missingShapes.add(key)
    const shapes: readonly (string | number | undefined)[] =
      definition.kind === 'family' ? (shapesOf(key) ?? []) : [undefined]
    for (const shape of shapes) {
      let result: unknown
      let statements: BuiltStatement[]
      try {
        result = (definition.build as (db: unknown, key: unknown) => unknown)(recording, shape)
        statements = statementsOf(result)
      } catch (error) {
        buildErrors.push(`${key} [${String(shape)}]: ${(error as Error).message}`)
        continue
      }
      if (statements.length === 0) {
        if (isFragment(result)) fragments.add(key)
        else buildErrors.push(`${key} [${String(shape)}]: built no statement`)
      }
      for (const statement of statements) {
        const dedupe = `${key}\u0000${statement.sql}`
        if (seen.has(dedupe)) continue
        seen.add(dedupe)
        built.push({ key, shape, definition, statement })
      }
    }
  }
  return {
    built,
    fragments: [...fragments],
    missingShapes: [...missingShapes],
    buildErrors,
  }
}
