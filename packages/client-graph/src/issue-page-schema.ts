import type { ReferentExit } from '@podium/client-core/values'
import type { FieldSpec } from './shared/schema'

export interface IssuePageSourceRows {
  issueExit: { kind: ReferentExit | undefined }
}
declare module './source-registry' {
  interface PoolSourceRows extends IssuePageSourceRows {}
}

const field = (type: FieldSpec['type'], optional = true): FieldSpec => ({
  type,
  optional,
  source: { schema: 'IssueProjection', arrivesOn: 'replica:issueProjections' },
})

/** Durable page values retain the canonical projection spellings. Documents
 * stay on the full row; menus need only the explicitly declared small summary. */
export const ISSUE_PAGE_FIELDS = {
  type: field('string', false),
  labels: field('object', false),
  // Its own synced record (POD-6921): `IssueModel.brief` reads the `issueBrief` record.
  brief: {
    type: 'string',
    optional: true,
    source: { schema: 'IssueBriefWire', arrivesOn: 'replica:issueBriefs', property: 'text' },
  },
  acceptance: field('string'),
  dependencyNote: field('string'),
  suggestedStage: field('string'),
  suggestedReason: field('string'),
  estimateMin: field('number'),
  dueAt: field('isoDate'),
  parentBranch: field('string', false),
  intentOrigin: field('string', false),
  asked: field('object'),
  supersededBy: field('id'),
  duplicateOf: field('id'),
  linearIdentifier: field('string'),
  linearUrl: field('string'),
  owner: field('id', false),
  visibility: field('string', false),
  createdBy: field('object', false),
  lastLifecycleActor: field('object'),
  // POD-6295: a description edit names the revision it was cut from, and an
  // assignee from before members keeps its old label as a note.
  revision: field('number'),
  legacyAssignee: field('string'),
} as const

const seatField = (type: FieldSpec['type'], property?: string): FieldSpec => ({
  type,
  optional: true,
  source: {
    schema: 'SessionMeta',
    arrivesOn: 'replica:sessions',
    ...(property ? { property } : {}),
  },
})
export const ISSUE_PAGE_SESSION_FIELDS = {
  name: { ...seatField('string'), nullable: true },
  title: seatField('string'),
  createdAt: seatField('isoDate'),
  stopReason: seatField('string'),
  handoffTarget: {
    ...seatField('string', 'handoffTargetMachineId'),
    note: 'The existing session-values join supplies the target machine name.',
  },
  createdBy: seatField('object'),
  machineId: seatField('id'),
  agentColor: seatField('string'),
  displayRef: {
    ...seatField('string', 'refSeq'),
    note: 'The existing session-values join formats the birth reference with its repo prefix.',
  },
  resumable: seatField('boolean'),
} as const

export const ISSUE_PAGE_SUMMARIES = {
  issue: [
    'seq',
    'title',
    'labels',
    'assignee',
    'repoId',
    'repoPath',
    'repoName',
    'stage',
    'parentId',
    'archived',
    'deletedAt',
    'closedReason',
    'owner',
    'createdBy',
    'deps',
    'worktreePath',
    'blocked',
    'blockedByNotes',
    'needsHuman',
    'isDraftVessel',
    'audience',
    'updatedAt',
    'deferUntil',
    'supersededBy',
    'duplicateOf',
    // The fallback list's shared close dialog names these concerns too.
    'asked',
    'gitState',
    'parentBranch',
  ],
  session: [
    'sessionId',
    'refIssueId',
    'issueId',
    'agentKind',
    'archived',
    'status',
    'lastActiveAt',
    'name',
    'title',
    'resume',
    'agentState',
    'offer',
    'concertmasterAskedAt',
    'handoffTarget',
    'stoppedAt',
  ],
} as const
