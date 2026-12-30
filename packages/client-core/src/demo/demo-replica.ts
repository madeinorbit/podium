import { BUNDLED_DESCRIPTORS } from '@podium/harness/browser'
import { machinePathBasename } from '@podium/model'
/**
 * Demo mode over the kernel facade (POD-5277) — the SAME data path as real use.
 *
 * The phone's demo mode used to build a legacy TanStack replica through the
 * old constructor and seed it via `applySnapshot`: a second writer path the
 * product no longer uses, which meant the demo surface and the product surface
 * could diverge silently. Now the fixtures are ROWS in the kernel's own
 * vocabulary (`EntityRecord`s keyed by kernel entity name), and the ordinary
 * `StoreProvider` runs over a `createKernelReplica` facade projecting them —
 * the exact object the pool readers (`attachMobilePool` / `attachWorklistPool`)
 * consume in production.
 *
 * What is stubbed is only the network: a tRPC surface that answers the handful
 * of reads the fixture flows make and resolves mutations without changing the
 * world. Each app owns its stub (the `MobileTrpc` and web `Trpc` types differ);
 * the rows below are shared.
 */

import {
  asRepoId,
  asUserId,
  checkoutRowId,
  issueBriefText,
  issueDepId,
  issueDescriptionText,
  issueUserStateRowId,
  machineAccessRowId,
  noticeRowId,
  pinRowId,
  SlimIssueProjection,
  type UserId,
} from '@podium/model'
import type { ActivityFeedEntry } from '@podium/protocol'
import type { EntityRecord } from '@podium/sync/replica'
import { memoryStorage } from '../replica/contract'
import { createKernelReplica, createSideCache, type KernelBackedReplica } from '../replica/kernel'
import { type FedSession, fixtureFeedEntry, storedSession } from './agent-feed'
import {
  DEMO_ISSUES,
  DEMO_MACHINES,
  DEMO_NOTICES,
  DEMO_QUESTION,
  DEMO_REPO_PATHS,
  DEMO_SESSIONS,
} from './demo-data'

/** The demo principal. Named rather than borrowed from a real id so nothing in
 *  a demo run can land under a person's namespace. */
export const DEMO_PRINCIPAL = asUserId('demo')

/** Every harness this build knows, installed; one of them signed out. */
const DEMO_INVENTORY = {
  os: 'darwin',
  arch: 'arm64',
  agents: BUNDLED_DESCRIPTORS.map(({ kind }, index) => ({
    kind,
    installed: true,
    login: { state: index === 1 ? 'out' : 'in' },
  })),
  tools: [],
}

const recordKey = (entity: string, entityId: string): string => `${entity}:${entityId}`

function put(
  records: Map<string, EntityRecord>,
  entity: string,
  entityId: string,
  value: unknown,
): void {
  records.set(recordKey(entity, entityId), {
    entity,
    entityId,
    value,
    provenance: { seq: 1 },
  })
}

/**
 * The demo fixtures as kernel entity rows: sessions plus the normalized issue
 * homes (projections, per-user markers, git states, repos, deps). Mirrors the
 * legacy `seedIssueFixtures` decomposition, but writes `EntityRecord`s the
 * kernel facade projects instead of TanStack snapshots.
 */
export function buildDemoEntityRecords(userId: UserId = DEMO_PRINCIPAL): EntityRecord[] {
  const records = new Map<string, EntityRecord>()
  for (const session of DEMO_SESSIONS) {
    put(records, 'session', session.sessionId, { ...storedSession(session) })
  }
  let panelId = 0
  const repos = new Map<string, { id: string; repoPath: string; prefix?: string; name: string }>()
  for (const issue of DEMO_ISSUES) {
    const source = issue as unknown as Record<string, unknown>
    const row: Record<string, unknown> = {}
    for (const key of Object.keys(SlimIssueProjection.shape)) {
      const value = source[key]
      if (value != null) row[key] = value
    }
    const repoId = issue.repoId ?? asRepoId(`fixture:${issue.repoPath}`)
    row.repoId = repoId
    row.intentOrigin = issue.intentOrigin
    row.isDraftVessel = issue.isDraftVessel
    put(records, 'issueProjection', issue.id, row)
    // The brief and description are records of their own (POD-6921).
    const brief = issueBriefText((issue as { brief?: unknown }).brief)
    if (brief) put(records, 'issueBrief', issue.id, { id: issue.id, text: brief })
    const description = issueDescriptionText(issue.description)
    if (description) put(records, 'issueDescription', issue.id, { id: issue.id, text: description })
    for (const [collection, kind] of [
      ['todos', 'issuePanelTodo'],
      ['artifacts', 'issuePanelArtifact'],
      ['deferred', 'issuePanelDeferred'],
    ] as const)
      for (const [position, item] of (issue.panel?.[collection] ?? []).entries()) {
        const id = `00000000-0000-4000-8000-${String(++panelId).padStart(12, '0')}`
        put(records, kind, id, { ...item, id, issueId: issue.id, position })
      }
    if (issue.activityNotes)
      put(records, 'issuePanelState', issue.id, {
        id: issue.id,
        text: issue.activityNotes,
        updatedAt: issue.notesUpdatedAt ?? issue.updatedAt,
      })
    put(records, 'issueUserState', issueUserStateRowId(userId, issue.id as never), {
      userId,
      entityId: issue.id,
      readAt: issue.readAt ?? null,
      tuckedAt: issue.tuckedAt ?? null,
    })
    // My pin is a pin record (POD-6692), never a field of the issue state.
    if (issue.pinned) {
      put(records, 'pin', pinRowId(userId, 'issue', issue.id), {
        userId,
        kind: 'issue',
        entityId: issue.id,
        pinnedAt: issue.createdAt,
      })
    }
    if (issue.gitState) put(records, 'issueGitState', issue.id, { ...issue.gitState, id: issue.id })
    const prefix = issue.prefix ?? issue.displayRef?.match(/^([A-Z][A-Z0-9]*)-/)?.[1]
    repos.set(repoId, {
      id: repoId,
      repoPath: issue.repoPath,
      ...(prefix === undefined ? {} : { prefix }),
      name: machinePathBasename(issue.repoPath) ?? issue.repoPath,
    })
    for (const dep of issue.deps ?? []) {
      const id = issueDepId(issue.id, dep.id, dep.type)
      put(records, 'issueDep', id, {
        id,
        fromId: issue.id,
        toId: dep.id,
        type: dep.type,
      })
    }
  }
  for (const repo of repos.values()) put(records, 'repo', repo.id, repo)
  // The machines and their checkouts: what New Task and Start Agent pick from.
  for (const machine of DEMO_MACHINES) {
    put(records, 'machine', machine.id, {
      id: machine.id,
      name: machine.name,
      loggedOutHarnesses: [],
      appVersion: machine.appVersion,
      updateChannel: machine.updateChannel,
      updateChannelOverride: machine.updateChannelOverride,
      targetVersion: machine.targetVersion,
      versionState: machine.versionState,
    })
    put(records, 'machineAccess', machineAccessRowId(userId, machine.id), {
      userId,
      machineId: machine.id,
      use: machine.use,
      owned: machine.owned === true,
      transferable: false,
      unowned: false,
      adoptable: false,
      supersedable: false,
      checkoutReach: 'all',
      hostname: machine.hostname,
      serviceAssignment: { server: false, agentExecution: true },
      inventory: DEMO_INVENTORY,
    })
    for (const path of DEMO_REPO_PATHS)
      put(records, 'checkout', checkoutRowId(machine.id, path), {
        machineId: machine.id,
        path,
        root: path,
        kind: 'repository',
        repoId: asRepoId(`fixture:${path}`),
        branch: 'main',
      })
  }
  put(records, 'pendingInteraction', DEMO_QUESTION.id, DEMO_QUESTION)
  for (const notice of DEMO_NOTICES)
    put(records, 'inboxNotice', noticeRowId(userId, notice.noticeId), {
      ...notice,
      recipientUserId: userId,
    })
  return [...records.values()]
}

/**
 * A fresh in-memory kernel-backed replica seeded with the demo fixtures. One
 * per provider mount (never shared across mounts): the facade memoises
 * projections per instance, and the side cache holds per-mount ui-state.
 *
 * The rows sit in the cache from construction, so direct reads answer
 * immediately — but the pool's question indexes (`referenceSessions`,
 * `mentionIssues`, …) build from replica EVENTS. Publish the install with
 * {@link publishDemoSlice} once the pool has attached (see below).
 */
export function createDemoReplica(
  seed: readonly EntityRecord[] = buildDemoEntityRecords(),
): KernelBackedReplica & { readonly demoActivity: readonly ActivityFeedEntry[] } {
  const records = new Map<string, EntityRecord>()
  const demoActivity: ActivityFeedEntry[] = []
  for (const record of seed) {
    records.set(recordKey(record.entity, record.entityId), record)
    if (record.entity === 'session') {
      const entry = fixtureFeedEntry(record.value as FedSession)
      if (entry) demoActivity.push(entry)
    }
  }
  const replica = createKernelReplica({
    cache: {
      readCursor: () => null,
      readEntities: () => [...records.values()],
      read: (entity, entityId) => records.get(recordKey(entity, entityId)),
      durability: () => 'durable',
    },
    side: createSideCache({ storage: memoryStorage(), enumerateKeys: () => [] }),
  })
  return Object.assign(replica, { demoActivity })
}

const DEMO_SLICE_KINDS = [
  'sessions',
  'sessionUserStates',
  'machines',
  'issueProjections',
  'issueUserStates',
  'issueGitStates',
  'issueBriefs',
  'issueDescriptions',
  'issuePanelTodos',
  'issuePanelArtifacts',
  'issuePanelDeferreds',
  'issuePanelStates',

  'issueDeps',
  'repos',
  'pendingInteractions',
  'messageRecords',
  'conversations',
  'automations',
  'automationRuns',
  'effects',
  'userLayouts',
  'pins',
  'tabOrders',
  'userPreferences',
  'agentProfiles',
  'workflows',
  'workflowRevisions',
  'workflowBindings',
  'workflowRuns',
  'subscriptions',
  'instancePreferences',
  'machineAccess',
  'checkouts',
  'inboxNotices',
  'concertmasterEntries',
  'memoryFacts',
  'cloudMachines',
] as const

/**
 * Publish the seeded slice to the pool's event-fed indexes (POD-5277).
 *
 * In production these indexes fill from the bootstrap that lands AFTER the
 * pool attaches; a silently pre-seeded cache emits nothing, so the pool would
 * paint orders and summaries while every question answered empty. Call this
 * once the pool exists (its subscription strictly precedes its visibility):
 * the `bootstrap-installed` — the same signal a cold boot ends with — makes
 * the facade emit one addressed replace batch, and the row source enumerates
 * the seeded rows into a full publication. Idempotent: re-installing the
 * identical slice is absorbed without downstream churn.
 */
export function publishDemoSlice(replica: KernelBackedReplica): void {
  let entityCount = 0
  for (const kind of DEMO_SLICE_KINDS) entityCount += replica.rows(kind).length
  replica.onKernelEvent({
    type: 'bootstrap-installed',
    cause: 'cold-start',
    snapshotSeq: 1,
    entityCount,
    bufferedFramesApplied: 0,
  })
}
