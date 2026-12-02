import type { ScreenState } from '@podium/client-core/ui'

/** Window controls belong to the existing engine. Session/process facts use
 * the core session reader and its normalized companions; machines use the
 * declared header source. Conversation rows are outside this schema. */
export interface SessionPaneRows {
  sessionPaneWindow: Pick<ScreenState, 'panelMode' | 'dockShells'>
}
declare module './source-registry' {
  interface PoolSourceRows extends SessionPaneRows {}
}
export const SESSION_PANE_ENTITIES = ['sessionPaneWindow'] as const
export const SESSION_PANE_SCHEMA = {
  sessionPaneWindow: {
    key: 'window',
    source: 'ui:screen',
    fields: ['panelMode', 'dockShells'],
    cold: 'never',
  },
  selection: {
    source: 'ui:screen',
    fields: ['selectedIssueId'],
    reader: 'worklist.selectedId',
  },
  session: {
    source: 'pool:session',
    reader: 'load',
    fields: [
      'sessionId',
      'status',
      'agentState',
      'offer',
      'concertmasterAskedAt',
      'issueId',
      'cwd',
      'machineId',
      'machineName',
      'condition',
      'handoffTarget',
      'name',
      'title',
      'displayRef',
      'agentKind',
      'headless',
      'concertmaster',
      'driverFamily',
      'transcriptAvailable',
      'attachKinds',
      'harnessPromptModeHints',
      'resumable',
      'neverBound',
      'exitCode',
      'spawnFailure',
      'observedModel',
      'observedEffort',
      'requestedModel',
      'requestedEffort',
      'observedMode',
      'launchPosture',
      'model',
      'effort',
      'configureFields',
      'credentialId',
      'effectiveAuth',
      'credentialMismatch',
      'snoozedUntil',
      'resume',
      'queuedMessageCount',
      'createdAt',
      'lastActiveAt',
      'archived',
      'readAt',
      'unread',
    ],
  },
  machine: { source: 'header:machine', relation: 'session.machine' },
  issue: {
    source: 'pool:issue',
    fields: ['branch', 'gitState'],
    relations: ['parent', 'worktree.issues'],
    summary: ['id', 'seq', 'archived', 'deletedAt', 'parentId', 'worktreePath'],
  },
  ownership: {
    explicit: 'session.issueId',
    fallback: 'worktree.issues over cwd path ancestors, nearest eligible path first',
    excludes: ['archived', 'deletedAt'],
    tie: 'inverse bucket order at the same path',
  },
} as const
export const SESSION_PANE_SUMMARIES = { issue: SESSION_PANE_SCHEMA.issue.summary }
