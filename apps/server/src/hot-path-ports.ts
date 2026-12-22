/** The repository reads hot paths are handed, as named ports (POD-3869,
 * POD-6155). They grant no new repository methods and import no runtime store
 * code; keeping them outside the hot-path modules arms the direct store-import
 * boundary (`checkHotPathStoreBoundary` in scripts/check-boundaries.ts). Every
 * read behind them asks the database.
 */
import type { PairingCodeStore } from './pairing-admission'
import type { SessionStore } from './store'
import type { WorkspaceWakeUps } from './store/workspace-wake-up'

export type { GrantRow } from './store/grants'
export type { MessagePageCursor } from './store/messages'
export type {
  IssueAccessRow,
  IssueRow,
  MessageRow,
  ObservationLeaseRecord,
  SessionRow,
} from './store/types'

export interface DaemonObservationStore {
  readonly observationCheckpoints: SessionStore['observationCheckpoints']
  /** A conversation change asks for a session's older history again (POD-9195). */
  readonly chatHistory: Pick<SessionStore['chatHistory'], 'reopen'>
}
export interface FeedVisibilityStore {
  readonly issues: Pick<
    SessionStore['issues'],
    'getIssue' | 'getIssues' | 'liveWorktreeIssuesOnMachines' | 'panel' | 'depsFromIssues'
  > &
    Partial<Pick<SessionStore['issues'], 'loadIssueAccess'>>
  readonly sessions: Pick<
    SessionStore['sessions'],
    'getSessions' | 'findSessionsByResumeValues' | 'findSessionsByIssueIds'
  >
  readonly automations: Pick<SessionStore['automations'], 'ownersOf' | 'runOwnersOf'>
  readonly effects: Pick<SessionStore['effects'], 'audiencesOf' | 'liveOnTargets'>
  /** The owners workflow-family rows are decided by (POD-6676). */
  readonly workflows: Pick<SessionStore['workflows'], 'visibilityFacts'>
  /** Admins read every instance-wide effect record (POD-6358). */
  readonly users: Pick<SessionStore['users'], 'activeAdminIds'>
  readonly grants: Pick<
    SessionStore['grants'],
    'loadForResource' | 'loadForResources' | 'loadForResourcesOfKinds' | 'listForResources'
  >
  readonly sync: Pick<SessionStore['sync'], 'changesWithPrior'>
  /** A machine's checkouts, re-sent when a member's access on it moves, its
   *  registered roots, which managers may read too, and each member's recorded
   *  reach on it (POD-6644). */
  readonly checkouts: Pick<
    SessionStore['checkouts'],
    'pathsOfMachines' | 'rootPathsOfMachines' | 'reachOfMachines' | 'lostOfMachines'
  >
}

export type { EffectAudience } from './store/effects'
export type { MemberAccessChange } from './store/users'
export type { WorkflowVisibilityFacts } from './store/workflows'

export interface DaemonAdmissionStore extends Pick<PairingCodeStore, 'workspaceId' | 'database'> {
  readonly machines: Pick<
    SessionStore['machines'],
    'getMachine' | 'getMachineByToken' | 'verifyMachineSignature'
  >
  readonly machinePairingCodes: Pick<SessionStore['machinePairingCodes'], 'peek'>
}

export type WorkspaceWakeUpSubscription = Pick<WorkspaceWakeUps, 'subscribe'>

export type MemberAccessWakeUpSubscriptions = Pick<WorkspaceWakeUps, 'subscribeMemberAccess'> &
  Partial<Pick<WorkspaceWakeUps, 'subscribeVisibility'>>

export type ActivityFeedWakeUpSubscriptions = Pick<
  WorkspaceWakeUps,
  | 'subscribeSavedReadings'
  | 'subscribeMachineLinks'
  | 'subscribeVisibility'
  | 'subscribeMemberAccess'
>

export type ActivityFeedSourceStore = Pick<SessionStore, 'workspaceId' | 'sync'> & {
  readonly database: { readonly wakeUps: ActivityFeedWakeUpSubscriptions }
}
