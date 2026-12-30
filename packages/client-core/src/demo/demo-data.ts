import { BUNDLED_DESCRIPTORS } from '@podium/harness/browser'
import type { AgentKind, IssueProjection } from '@podium/model'
import {
  type AgentRuntimeState,
  actorUser,
  asIssueId,
  asMachineId,
  asSessionId,
  asUserId,
  DEFAULT_HARNESS_AGENT,
  type HostMetricsWire,
  type MachineQuotaWire,
  type MachineWire,
  type NoticeWire,
  type QuotaWindowHistoryWire,
  type QuotaWindowWire,
  type SessionId,
  type SessionMeta,
  type SessionMetaInput,
  type TranscriptItem,
  type UnbrandIds,
  type UsageBucketWire,
} from '@podium/model'
import type { DeviceSignInView, HostMemoryBreakdown } from '@podium/protocol'
import type { IssueViewModel } from '../replica'

/** A demo issue: the pool row plus its bodies, which the demo seeds as
 *  `issueBrief` and `issueDescription` records and panel records (POD-6921). */
export type DemoIssue = IssueViewModel &
  Partial<Pick<IssueProjection, 'brief' | 'panel' | 'activityNotes'>> & { description: string }

/**
 * Demo harness variety without a second hand-written list: the harnesses this
 * build knows, derived from the bundled descriptors — never literals — so a
 * reorder can never silently change the fixtures. The default is the named
 * product policy (`DEFAULT_HARNESS_AGENT`), not the registry's first row, so
 * the two can never drift (POD-4737).
 */
type IssueAgentKind = Exclude<AgentKind, 'shell'>
const ISSUE_AGENT_KINDS: readonly IssueAgentKind[] = BUNDLED_DESCRIPTORS.map(
  (d) => d.kind as IssueAgentKind,
)
function issueDefaultAgentKind(_value: string | null | undefined): IssueAgentKind {
  return DEFAULT_HARNESS_AGENT as IssueAgentKind
}

/**
 * THE SHARED DEMO FIXTURES (POD-5277) — the one home for both apps' demo mode.
 *
 * Fixture metadata for demo mode (`?demo=1`): realistic sessions and issues so
 * design work and store screenshots don't need a seeded backend. Never active
 * unless explicitly requested via the query param.
 *
 * Lives in client-core (product code, not test-support) because both apps'
 * demo providers seed the SAME kernel-backed replica from it: the phone's
 * `DemoProvider` and the web's `?demo=1` shell. One copy, or the two surfaces
 * drift and demo stops proving anything about the product.
 */

export function demoEnabled(): boolean {
  if (typeof window === 'undefined') return false
  try {
    if (new URLSearchParams(window.location.search).get('demo') === '1') return true
    // A page opened as the demo stays the demo: navigation inside the app drops
    // the parameter, and half of a demo would then ask a server.
    const opened = performance.getEntriesByType('navigation')[0]?.name
    return opened !== undefined && new URL(opened).searchParams.get('demo') === '1'
  } catch {
    return false
  }
}

const T0 = Date.now()
const min = (n: number) => new Date(T0 - n * 60_000).toISOString()

/**
 * Demo harness variety without literals (POD-4737). Defaults read the named
 * default (the registry's first row); the pools and the hibernation demo need
 * distinct harnesses, taken by registry position — today codex (5h pool,
 * history, hibernation session) plus claude-code (Weekly pool). Still two
 * distinct harnesses if the registry ever reorders, and never a second
 * hand-written harness list.
 */
const DEMO_POOL_HARNESSES = [ISSUE_AGENT_KINDS[1]!, ISSUE_AGENT_KINDS[0]!] as const

function session(
  partial: Partial<SessionMetaInput> & {
    sessionId: SessionId
    title: string
    activityAt?: string
    /** What the feed's entry is made from (`demo/agent-feed.ts`). */
    agentState?: AgentRuntimeState
  },
): SessionMeta {
  return {
    agentKind: issueDefaultAgentKind(undefined),
    cwd: '/home/dev/src/podium',
    status: 'live',
    createdAt: min(240),
    finalActivityAt: min(240),
    activityAt: min(3),
    origin: { kind: 'spawn' },
    archived: false,
    readAt: null,
    unread: false,
    ...partial,
  } as SessionMeta
}

const DEMO_MISSION_SESSIONS: SessionMeta[] = [
  session({
    sessionId: asSessionId('demo-mission-coord'),
    title: 'Check status and plan for landing PR 554',
    name: 'Check status and plan for landing PR 554',
    issueId: 'demo-mission-root',
    agentColor: 'rose',
    activityAt: min(1),
    agentState: {
      phase: 'working',
      since: min(31),
      nativeSubagentCount: 0,
      workingMsTotal: 1127538,
    },
  }),
  session({
    sessionId: asSessionId('demo-mission-gc-agent'),
    title: 'Worktree GC background job',
    name: 'Worktree GC background job',
    issueId: 'demo-mission-gc',
    agentColor: 'orange',
    activityAt: min(12),
    agentState: {
      phase: 'idle',
      since: min(12),
      nativeSubagentCount: 0,
      idle: { kind: 'approval' },
    },
    offer: {
      message:
        'Worktree GC is committed and verified\nFlipping worktreeGc.mode to auto applies it; a dirty tree always refuses and is reported.',
      actions: [
        { label: 'Merge it', prompt: 'Merge the branch to main.' },
        { label: 'Send back…', prompt: 'Do not merge yet. Address this feedback:', input: true },
      ],
      createdAt: min(12),
    },
  }),
  session({
    sessionId: asSessionId('demo-mission-hibernate-agent'),
    title: 'Load-pressure hibernation path',
    name: 'Load-pressure hibernation path',
    agentKind: DEMO_POOL_HARNESSES[0],
    issueId: 'demo-mission-hibernate',
    activityAt: min(64),
    agentState: { phase: 'idle', since: min(64), nativeSubagentCount: 0, idle: { kind: 'done' } },
  }),
  session({
    sessionId: asSessionId('demo-mission-archive-agent'),
    title: 'Archive frees the worktree',
    name: 'Archive frees the worktree',
    issueId: 'demo-mission-archive',
    status: 'hibernated',
    finalActivityAt: min(140),
    agentState: {
      phase: 'idle',
      since: min(140),
      nativeSubagentCount: 0,
      idle: { kind: 'done' },
      workingMsTotal: 601044,
    },
  }),
]

export const DEMO_SESSIONS: SessionMeta[] = [
  ...DEMO_MISSION_SESSIONS,
  session({
    sessionId: asSessionId('demo-auth'),
    title: 'Fix OAuth token refresh',
    name: 'Fix OAuth token refresh',
    agentColor: 'orange',
    issueId: 'demo-issue-auth',
    activityAt: min(2),
    agentState: {
      phase: 'needs_user',
      since: min(2),
      nativeSubagentCount: 1,
      need: {
        kind: 'question',
        summary: 'Should refresh tokens rotate on every use, or only on expiry?',
      },
    },
  }),
  session({
    sessionId: asSessionId('demo-perf'),
    title: 'Profile slow dashboard query',
    agentColor: 'cyan',
    issueId: 'demo-issue-header',
    name: 'claude — header polish',
    activityAt: min(11),
    agentState: {
      phase: 'idle',
      since: min(11),
      nativeSubagentCount: 0,
      idle: {
        kind: 'approval',
        summary: 'Plan ready: add covering index + cache warm-up on deploy.',
      },
    },
    offer: {
      message:
        'Login screen ready to merge\n43 tests green, header matches the mock; git chip stays on the dark recipe.',
      actions: [
        { label: '✓ Merge', prompt: 'Merge the branch to main.' },
        { label: 'Send back…', prompt: 'Do not merge yet. Address this feedback:', input: true },
      ],
      createdAt: min(4),
    },
  }),
  session({
    sessionId: asSessionId('demo-flaky'),
    title: 'Deflake payments e2e suite',
    agentColor: 'purple',
    activityAt: min(26),
    agentState: { phase: 'working', since: min(26), nativeSubagentCount: 3 },
  }),
  session({
    sessionId: asSessionId('demo-docs'),
    title: 'API reference overhaul',
    agentColor: 'green',
    finalActivityAt: min(95),
    status: 'hibernated',
    resumable: true,
    agentState: { phase: 'idle', since: min(95), nativeSubagentCount: 0, idle: { kind: 'done' } },
  }),
  session({
    sessionId: asSessionId('demo-migrate'),
    title: 'Migrate CI to blacksmith runners',
    agentColor: 'blue',
    activityAt: min(41),
    agentState: { phase: 'working', since: min(41), nativeSubagentCount: 1 },
    queuedMessageCount: 1,
  }),
]

/** Shared scaffolding for the demo proposals (POD-277's screening deck). */
function proposal(
  partial: Partial<UnbrandIds<DemoIssue>> & Pick<DemoIssue, 'id' | 'seq' | 'title' | 'description'>,
): DemoIssue {
  return {
    repoPath: '/home/dev/src/podium',
    displayRef: `POD-${partial.seq}`,
    prefix: 'POD',
    stage: 'proposed',
    worktreePath: null,
    branch: null,
    parentBranch: 'main',
    defaultAgent: issueDefaultAgentKind(undefined),
    defaultModel: 'auto',
    defaultEffort: 'auto',
    blockedByNotes: [],
    priority: 2,
    type: 'task',
    pinned: false,
    needsHuman: false,
    labels: [],
    deps: [],
    dependents: [],

    ready: true,
    blocked: false,
    deferred: false,
    childCount: 0,
    childDoneCount: 0,
    createdAt: min(300),
    updatedAt: min(300),
    archived: false,
    intentOrigin: 'agent',
    audience: 'human',
    isDraftVessel: false,
    readAt: null,
    ...partial,
  } as DemoIssue
}

/**
 * A MISSION, not a flat row [POD-592].
 *
 * Demo mode carried no parent/child edge at all, so the Flight Deck — the whole
 * point of tapping a Work row — had nothing to draw and could not be seen
 * without a live server. This is the smallest tree that exercises the spine's
 * real vocabulary: a running root with a coordinator, a blocked child that
 * names its blockers, two children with agents that stopped and asked, one
 * proposal nobody has accepted, and one done.
 */
function missionTask(
  partial: Partial<UnbrandIds<DemoIssue>> & Pick<DemoIssue, 'id' | 'seq' | 'title' | 'description'>,
): DemoIssue {
  return {
    ...proposal(partial),
    stage: 'backlog',
    intentOrigin: 'agent',
    ...partial,
  } as DemoIssue
}

/** Notices for the demo principal: one per look the inbox draws. */
export const DEMO_NOTICES: readonly Omit<NoticeWire, 'recipientUserId'>[] = [
  {
    noticeId: 'demo-mention',
    kind: 'mention',
    subjectKind: 'issue',
    subjectId: 'demo-issue-auth',
    title: 'Sam mentioned you on POD-87: OAuth refresh loop logs users out',
    body: '@Demo can you confirm the refresh window before this lands?',
    createdAt: min(12),
  },
  {
    noticeId: 'demo-credential',
    kind: 'credential-attention',
    subjectKind: 'credential',
    subjectId: 'demo-credential',
    title: 'Claude account "Work" needs you to sign in again',
    body: 'Its sign-in expired on build-server. Agents on that machine cannot start until you renew it.',
    createdAt: min(190),
  },
  {
    noticeId: 'demo-install',
    kind: 'harness-install-failing',
    subjectKind: 'machine',
    subjectId: 'demo-machine',
    title: 'Codex has not updated on build-server for three days',
    createdAt: min(2900),
    readAt: min(2800),
  },
]

const DEMO_MISSION: DemoIssue[] = [
  missionTask({
    id: asIssueId('demo-mission-root'),
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 554,
    title: 'Host resource lifecycle policy',
    description:
      'Closed work still leaves agent sessions and git worktrees on the host, so the board can look quiet while the machine stays overloaded. We need a safe lifecycle policy for when sessions stop and worktrees free.',
    stage: 'review',
    priority: 1,
    branch: 'issue/554-host-resource-lifecycle-policy',
    worktreePath: '/home/dev/src/podium/.worktrees/issue-554-host-resource-lifecycle-policy',
    childCount: 5,
    childDoneCount: 1,
    activityNotes:
      'Design is written and attached. Recommendation: treat process / worktree / branch as three resources released at three different points, ordered by how reversible each release is.',
    notesUpdatedAt: min(18),
    panel: {
      todos: [
        { text: 'Read the recommendation — the archive-vs-done decision is section 2', done: true },
        { text: 'Decide whether to file the six PRs as issues now or later', done: false },
      ],
      artifacts: [],
      deferred: [],
    },
    createdAt: min(2400),
    updatedAt: min(18),
  }),
  missionTask({
    id: asIssueId('demo-mission-readout'),
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 563,
    parentId: asIssueId('demo-mission-root'),
    title: 'Host pressure readout in top bar',
    description:
      'Surface load per core and agent count in the top bar so an overloaded machine is visible before it starts failing work.',
    blocked: true,
    ready: false,
    deps: [
      { id: asIssueId('demo-mission-gc'), type: 'blocked-by' },
      { id: asIssueId('demo-mission-hibernate'), type: 'blocked-by' },
    ],
    createdAt: min(2300),
    updatedAt: min(300),
  }),
  missionTask({
    id: asIssueId('demo-mission-gc'),
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 564,
    parentId: asIssueId('demo-mission-root'),
    title: 'Worktree GC background job',
    description:
      'Closed issues that were never archived keep their disk checkout forever, and sub-issues are outside the archive sweep entirely. Add a background job that proposes reclaimable checkouts.',
    stage: 'review',
    branch: 'issue/564-worktree-gc-background-job',
    gitState: {
      updatedAt: min(18),
      branch: 'issue/564-worktree-gc-background-job',
      ahead: 1,
      dirtyFiles: 0,
      shared: false,
    },
    activityNotes:
      'Done and committed (f5cc373). The background job finds closed issues whose checkout is still on disk — including sub-issues, which the archive sweep can never reach — and by default only PROPOSES them.',
    notesUpdatedAt: min(18),
    panel: {
      todos: [
        { text: 'worktreeGc setting: mode (off/propose/auto) + afterDays', done: true },
        { text: 'worktree-gc job proposes reclaimable checkouts', done: true },
        { text: 'Dirty tree refuses and is reported', done: true },
      ],
      artifacts: [],
      deferred: [],
    },
    dependents: [{ id: asIssueId('demo-mission-readout'), type: 'blocked-by' }],
    createdAt: min(2300),
    updatedAt: min(18),
  }),
  missionTask({
    id: asIssueId('demo-mission-unobserved'),
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 565,
    parentId: asIssueId('demo-mission-root'),
    title: 'Unobserved sessions in idle policy',
    description:
      'A session nobody has observed should not count against the idle policy the same way an abandoned one does.',
    stage: 'proposed',
    createdAt: min(2300),
    updatedAt: min(2300),
  }),
  missionTask({
    id: asIssueId('demo-mission-hibernate'),
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 566,
    parentId: asIssueId('demo-mission-root'),
    title: 'Load pressure hibernation trigger',
    description:
      'Hibernate sessions when the host is under sustained load per core, not only when a session has been idle long enough.',
    stage: 'review',
    branch: 'issue/566-load-pressure-hibernation-trigger',
    dependents: [{ id: asIssueId('demo-mission-readout'), type: 'blocked-by' }],
    createdAt: min(2300),
    updatedAt: min(64),
  }),
  missionTask({
    id: asIssueId('demo-mission-archive'),
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 567,
    parentId: asIssueId('demo-mission-root'),
    title: 'Archive frees the worktree',
    description:
      'Archiving an issue should free its checkout while keeping the branch, so the disk is reclaimed without losing work.',
    stage: 'done',
    ready: false,
    createdAt: min(2300),
    updatedAt: min(140),
  }),
]

export const DEMO_ISSUES: DemoIssue[] = [
  ...DEMO_MISSION,
  proposal({
    id: asIssueId('demo-proposal-retry'),
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 301,
    priority: 1,
    type: 'task',
    labels: ['bug'],
    title: 'Transcript reconnect drops queued turns',
    description:
      'After a phone reconnect the composer clears but the queued turn never reaches the agent, so the operator retypes it.',
    brief:
      'Repro: background the app mid-turn, kill wifi, return. packages/client-core/src/engine/engine.ts drops the outbox entry when the socket re-handshakes with a newer cursor. Add a replay test in engine.test.ts before touching the flush path.',
    createdAt: min(90),
    updatedAt: min(90),
  }),
  proposal({
    id: asIssueId('demo-proposal-quota'),
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 298,
    type: 'task',
    labels: ['feature'],
    title: 'Quota strip on mobile Work',
    description:
      'The desktop shows per-harness quota; the phone has no way to see how much budget is left before starting more work.',
    brief:
      'Reuse the web quota viewmodel in packages/client-core/src/viewmodels; render as a two-row strip under the Work header. Mono micro type, no new colours.',
    createdAt: min(210),
    updatedAt: min(210),
  }),
  proposal({
    id: asIssueId('demo-proposal-cleanup'),
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 294,
    priority: 3,
    type: 'task',
    labels: ['chore'],
    title: 'Retire the legacy focus helpers',
    description:
      'Two focus-ranking helpers survive from before the shared store landed and now disagree with it in edge cases.',
    brief: 'Delete groupSessionsLegacy and its tests once mobile Work reads the store ordering.',
    blockedByNotes: ['demo-issue-header'],
    dependencyNote: 'waits on the session header work',
    createdAt: min(1400),
    updatedAt: min(1400),
  }),
  {
    id: asIssueId('demo-issue-auth'),
    displayRef: 'POD-87',
    childIds: [],
    memberSessionIds: [asSessionId('demo-auth')],
    tuckedAt: null,
    repoPath: '/home/dev/src/podium',
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 87,
    title: 'OAuth refresh loop logs users out',
    description:
      'Users report being logged out mid-session. Suspect the refresh token rotation races the concurrent tab.',
    stage: 'in_progress',
    worktreePath: null,
    branch: 'issue/87-oauth-refresh',
    parentBranch: 'main',
    defaultAgent: issueDefaultAgentKind(undefined),
    defaultModel: 'auto',
    defaultEffort: 'auto',
    blockedByNotes: [],
    priority: 1,
    type: 'task',
    pinned: false,
    needsHuman: true,
    asked: {
      question: 'Should refresh tokens rotate on every use, or only on expiry?',
      options: ['Rotate every use', 'Rotate on expiry only'],
    },
    labels: ['bug'],
    deps: [],
    dependents: [],
    panel: {
      todos: [
        { text: 'Reproduce the rotation race', done: true },
        { text: 'Add the grace-window guard', done: true },
        { text: 'Verify Safari multi-tab recovery', done: false },
      ],
      artifacts: [],
      deferred: [],
    },
    ready: true,
    blocked: false,
    deferred: false,
    childCount: 0,
    childDoneCount: 0,
    createdAt: min(600),
    updatedAt: min(20),
    archived: false,
    intentOrigin: 'human',
    audience: 'human',
    isDraftVessel: false,
    readAt: null,
  } as DemoIssue,
  {
    id: asIssueId('demo-issue-header'),
    displayRef: 'POD-121',
    childIds: [],
    memberSessionIds: [],
    tuckedAt: null,
    repoPath: '/home/dev/src/podium',
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 121,
    title: 'Session header redesign',
    description: 'Segmented mode switch, model token, overflow menu.',
    stage: 'review',
    worktreePath: null,
    branch: 'issue/121-session-header',
    parentBranch: 'main',
    defaultAgent: issueDefaultAgentKind(undefined),
    defaultModel: 'auto',
    defaultEffort: 'auto',
    blockedByNotes: [],
    priority: 2,
    type: 'task',
    pinned: false,
    needsHuman: false,
    labels: ['feature'],
    deps: [],
    dependents: [],

    ready: true,
    blocked: false,
    deferred: false,
    childCount: 2,
    childDoneCount: 1,
    createdAt: min(900),
    updatedAt: min(4),
    archived: false,
    intentOrigin: 'human',
    audience: 'human',
    isDraftVessel: false,
    readAt: null,
  } as DemoIssue,
  {
    id: asIssueId('demo-issue-ci'),
    displayRef: 'POD-118',
    childIds: [],
    memberSessionIds: [],
    tuckedAt: null,
    repoPath: '/home/dev/src/podium',
    owner: asUserId('demo-user'),
    visibility: 'personal',
    createdBy: { actor: actorUser(asUserId('demo-user')), onBehalfOf: asUserId('demo-user') },
    seq: 118,
    title: 'CI runner migration',
    description: 'Move CI to blacksmith runners.',
    stage: 'done',
    worktreePath: null,
    branch: null,
    parentBranch: 'main',
    defaultAgent: issueDefaultAgentKind(undefined),
    defaultModel: 'auto',
    defaultEffort: 'auto',
    blockedByNotes: [],
    priority: 2,
    type: 'task',
    pinned: false,
    needsHuman: false,
    labels: ['chore'],
    deps: [],
    dependents: [],

    ready: true,
    blocked: false,
    deferred: false,
    childCount: 0,
    childDoneCount: 0,
    createdAt: min(2000),
    updatedAt: min(30),
    closedAt: min(30),
    closedReason: 'merged to main · 52769669',
    archived: false,
    intentOrigin: 'human',
    audience: 'human',
    isDraftVessel: false,
    readAt: null,
  } as DemoIssue,
]

export const DEMO_TRANSCRIPTS: Record<string, TranscriptItem[]> = {
  'demo-auth': [
    {
      id: asIssueId('t1'),
      role: 'user',
      text: 'The OAuth refresh loop is logging users out — see POD-87. Find the race and fix it.',
      ts: min(55),
    },
    {
      id: asIssueId('t2'),
      role: 'assistant',
      text: '## Refresh race found\n\nTwo tabs refresh concurrently; the second rotation invalidates the first tab’s **brand-new token**.\n\n| Option | Security | Multi-tab |\n| --- | :---: | ---: |\n| Grace window | Strong | Safe |\n| Rotate on expiry | Weaker | Safe |\n\n> Recommendation: keep rotation and add a 30-second grace window.\n\n- Guard rotation with a shared lock\n- Record `reuse_detected` for audit\n- Re-run the [auth suite](https://example.com/auth-ci)',
      ts: min(30),
    },
    {
      id: 't2-recap',
      role: 'system',
      systemKind: 'recap',
      text: '**While you were away:** the race was reproduced in two tabs.\n\n- Added a grace-window regression test\n- Preserved token-reuse audit logging',
      ts: min(26),
    },
    {
      id: 't2-envelope',
      role: 'user',
      text: '[podium message msg_demo · from issue:POD-121 · to your session · reply: podium mail reply msg_demo]\n**Dependency cleared.** The header work is ready for review.\n[a response was requested: reply when handled]\n[end podium message msg_demo]',
      ts: min(22),
    },
    {
      id: 't2-file',
      role: 'tool',
      text: '',
      toolName: 'SendUserFile',
      toolTitle: 'Review bundle',
      toolPaths: ['reports/auth-race.md'],
      ts: min(18),
    },
    {
      id: asIssueId('t3'),
      role: 'tool',
      text: '',
      toolName: 'Bash',
      toolTitle: 'Run auth integration tests',
      toolResult: '14 passed',
      toolUseId: 'x1',
      ts: min(12),
    },
    {
      id: asIssueId('t4'),
      role: 'tool',
      text: '',
      toolName: 'AskUserQuestion',
      toolInputJson: JSON.stringify({
        questions: [
          {
            question: 'Should refresh tokens rotate on every use, or only on expiry?',
            options: [
              {
                label: 'Rotate every use (recommended)',
                description: 'Best security; needs the 30s grace window to fix multi-tab.',
              },
              {
                label: 'Rotate on expiry only',
                description: 'Simpler; slightly weaker against token theft.',
              },
            ],
          },
        ],
      }),
      ts: min(2),
    },
  ],
  // A long read with everything a transcript can hold, on the hibernated session.
  'demo-docs': [
    {
      id: 'd1',
      role: 'user',
      text: 'Rewrite the API reference. Keep every endpoint, and show me the auth change as a diff before you touch the generated files.',
      ts: min(60 * 27),
    },
    {
      id: 'd2',
      role: 'tool',
      text: '',
      toolName: 'Bash',
      toolInput: 'rg --files docs/api | sort | head -40',
      toolResult: 'docs/api/auth.md\ndocs/api/sessions.md\ndocs/api/webhooks.md',
      toolUseId: 'dx1',
      durationMs: 420,
      ts: min(60 * 27 - 1),
    },
    {
      id: 'd3',
      role: 'tool',
      text: '',
      toolName: 'Bash',
      toolInput: 'bun run docs:check --strict --all-workspaces',
      toolResult: 'Error: Exit code 1\n3 broken links in docs/api/webhooks.md',
      toolUseId: 'dx2',
      durationMs: 5_200,
      ts: min(60 * 27 - 2),
    },
    {
      id: 'd4',
      role: 'assistant',
      text: "The reference is split by resource now. The client setup looks like this:\n\n```ts\nimport { createClient } from '@podium/sdk'\n\nconst client = createClient({ baseUrl: process.env.PODIUM_URL, token: process.env.PODIUM_TOKEN, retries: 3 })\nfor await (const session of client.sessions.list({ status: 'live' })) console.log(session.title)\n```\n\nThe auth change as a diff:\n\n```diff\n@@ -12,3 +12,4 @@\n-const token = readToken()\n+const token = await refreshToken({ graceSeconds: 30 })\n+audit('token_rotated')\n```\n\n| Endpoint | Method | Auth | Rate limit | Since | Notes |\n| --- | --- | --- | --- | --- | --- |\n| /v1/sessions | GET | token | 60 per minute | 1.0 | Paged by cursor |\n| /v1/sessions/{id}/messages | POST | token | 30 per minute | 1.2 | Queued while the agent works |\n\n![Reference overview](https://example.com/reference-overview.png)\n\nSee the [style guide](https://example.com/style) and `docs/api/a-very-long-generated-file-name-that-does-not-fit-on-a-phone.generated.md`.",
      ts: min(60 * 26),
    },
    {
      id: 'd5',
      role: 'user',
      text: 'Looks right. Fix the broken links and stop there.',
      ts: min(100),
    },
    {
      id: 'd6',
      role: 'assistant',
      text: '1. Fixed the three links in `webhooks.md`\n2. Left the generated files alone\n   - they are rebuilt on release\n\nNothing else is open.',
      ts: min(95),
    },
  ],
}

/** The open question of `demo-auth` as its driver reports it: without this
 *  record its card can only wait, and never be answered. */
export const DEMO_QUESTION = {
  id: 'demo-question-auth',
  sessionId: asSessionId('demo-auth'),
  askedAt: min(2),
  source: 'hook',
  answerable: 'keystroke-emulated',
  fingerprint: 'demo-question-auth',
  kind: 'question',
  status: 'asked',
  payload: {
    v: 1,
    questions: [
      {
        question: 'Should refresh tokens rotate on every use, or only on expiry?',
        options: [
          {
            label: 'Rotate every use (recommended)',
            description: 'Best security; needs the 30s grace window to fix multi-tab.',
          },
          {
            label: 'Rotate on expiry only',
            description: 'Simpler; slightly weaker against token theft.',
          },
        ],
        multiSelect: false,
        previewLayout: false,
      },
    ],
  },
} as const

// ---------------------------------------------------------------------------
// Pulse fixtures [POD-662]
// ---------------------------------------------------------------------------

/**
 * The three feeds the Pulse tab reads, as fixtures.
 *
 * Host metrics are here rather than on the replica because they are STREAM
 * plane: they arrive over the socket, and demo mode has no socket at all. The
 * other two are polled tRPC reads, stubbed alongside the rest of the demo
 * network in MobileClientProvider.
 */
export const DEMO_HOST_METRICS: HostMetricsWire[] = [
  {
    hostname: 'studio',
    machineId: asMachineId('demo-machine'),
    sampledAt: min(0),
    memory: {
      totalBytes: 64 * 1024 ** 3,
      availableBytes: 28 * 1024 ** 3,
      swapTotalBytes: 8 * 1024 ** 3,
      swapFreeBytes: 7 * 1024 ** 3,
    },
    load: { one: 4.8, five: 4.1, fifteen: 3.6, cpuCount: 8 },
  },
]

/** The projects checked out on every demo machine. */
export const DEMO_REPO_PATHS = ['/home/dev/src/podium', '/home/dev/src/payments-api'] as const

export const DEMO_MACHINES: MachineWire[] = [
  {
    id: asMachineId('demo-machine'),
    name: 'Studio',
    hostname: 'studio',
    online: true,
    lastSeenAt: min(0),
    use: 'granted',
    owned: true,
    updateChannel: 'stable',
    updateChannelOverride: null,
    appVersion: '0.4.8',
    versionState: 'current',
    targetVersion: '0.4.8',
  },
  {
    id: asMachineId('demo-travel-machine'),
    name: 'Travel Mac',
    hostname: 'travel-mac',
    online: false,
    lastSeenAt: min(190),
    use: 'granted',
    owned: true,
    updateChannel: 'stable',
    updateChannelOverride: null,
    appVersion: '0.4.7',
    versionState: 'behind',
    targetVersion: '0.4.8',
  },
]

export const DEMO_MEMORY_BREAKDOWNS: Partial<Record<MachineWire['id'], HostMemoryBreakdown>> = {
  [asMachineId('demo-machine')]: {
    hostname: 'studio',
    sampledAt: min(0),
    supported: true,
    memory: DEMO_HOST_METRICS[0]?.memory ?? {
      totalBytes: 0,
      availableBytes: 0,
      swapTotalBytes: 0,
      swapFreeBytes: 0,
    },
    disk: {
      path: '/Users/dev',
      totalBytes: 2 * 1024 ** 4,
      usedBytes: Math.round(1.18 * 1024 ** 4),
      availableBytes: Math.round(0.76 * 1024 ** 4),
    },
    agents: [],
    projects: [],
    otherBytes: 0,
  },
}

const quotaWindow = (
  key: string,
  label: string,
  usedPercent: number,
  resetsInMinutes: number,
  windowMinutes: number,
): QuotaWindowWire => ({
  key,
  label,
  usedPercent,
  resetsAt: new Date(Date.now() + resetsInMinutes * 60_000).toISOString(),
  windowMinutes,
})

export const DEMO_QUOTA: MachineQuotaWire[] = [
  {
    machineId: asMachineId('demo-machine'),
    machineName: 'studio',
    hostname: 'studio',
    agents: [
      {
        agent: DEMO_POOL_HARNESSES[0],
        status: 'ok',
        account: { email: 'dev@example.com', plan: 'Pro' },
        windows: [quotaWindow('5h', '5-hour', 38, 199, 300)],
        fetchedAt: min(0),
      },
      {
        agent: DEMO_POOL_HARNESSES[1],
        status: 'ok',
        account: { email: 'dev@example.com', plan: 'Max' },
        windows: [quotaWindow('weekly', 'Weekly', 19, 3_100, 10_080)],
        fetchedAt: min(0),
      },
    ],
  },
]

export const DEMO_QUOTA_HISTORY: QuotaWindowHistoryWire[] = Array.from(
  { length: 6 },
  (_, index) => {
    const end = T0 - (5 - index) * 7 * 24 * 60 * 60_000
    return {
      accountKey: `${DEMO_POOL_HARNESSES[0]}::dev@example.com`,
      agent: DEMO_POOL_HARNESSES[0],
      windowKey: 'weekly',
      label: 'Weekly',
      plan: 'Pro',
      startedAt: new Date(end - 7 * 24 * 60 * 60_000).toISOString(),
      resetsAt: new Date(end).toISOString(),
      windowMinutes: 10_080,
      firstSeenAt: new Date(end - 7 * 24 * 60 * 60_000).toISOString(),
      lastSeenAt: new Date(end - 15 * 60_000).toISOString(),
      firstPercent: 3,
      peakPercent: [54, 72, 88, 61, 93, 38][index] ?? 0,
      lastPercent: [54, 72, 88, 61, 93, 38][index] ?? 0,
      sampleCount: 120,
      closed: index < 5,
      partial: false,
      source: 'live',
    }
  },
)

export const DEMO_MOBILE_SESSIONS: DeviceSignInView[] = [
  {
    id: 'demo_current_mobile_session',
    kind: 'phone',
    deviceName: 'iPhone 16 Pro',
    platform: 'ios',
    createdAt: min(14 * 24 * 60),
    expiresAt: new Date(T0 + 20 * 24 * 60 * 60_000).toISOString(),
    lastSeenAt: min(0),
    current: true,
  },
  {
    id: 'demo_other_mobile_session',
    kind: 'phone',
    deviceName: 'iPad mini',
    platform: 'ios',
    createdAt: min(32 * 24 * 60),
    expiresAt: new Date(T0 + 8 * 24 * 60 * 60_000).toISOString(),
    lastSeenAt: min(95),
    current: false,
  },
]

/**
 * A week of hourly buckets with a plausible working rhythm — heavier on
 * weekdays, a late-night Friday spike, one idle day — so the trace chart and
 * the per-day bars have a shape to read rather than a flat wall.
 */
const startOfDay = (d: Date): number => {
  const copy = new Date(d)
  copy.setHours(0, 0, 0, 0)
  return copy.getTime()
}

export const DEMO_USAGE_BUCKETS: UsageBucketWire[] = (() => {
  const out: UsageBucketWire[] = []
  const hourMs = 3_600_000
  const top = Math.floor(Date.now() / hourMs) * hourMs
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  for (let h = 0; h < 7 * 24; h++) {
    const at = top - h * hourMs
    const d = new Date(at)
    // Idle for one whole LOCAL day — counting back in 24h chunks from "now"
    // straddles two calendar days and leaves both of them partly active, which
    // makes the fixture's own "N active days" line disagree with its chart.
    const daysBack = Math.round((today.getTime() - startOfDay(d)) / (24 * hourMs))
    if (daysBack === 3) continue
    const hour = d.getHours()
    const active = hour >= 8 && hour <= 23 ? 1 : hour >= 0 && hour <= 2 ? 0.35 : 0
    if (active === 0) continue
    // A deterministic wobble — a fixture must render the same chart twice.
    const wobble = 0.55 + ((h * 37) % 90) / 100
    const scale = active * wobble
    const claude = Math.round(1_400 * scale)
    out.push({
      hour: new Date(at).toISOString(),
      model: 'claude-opus-4-6',
      inputTokens: claude,
      outputTokens: Math.round(claude * 0.9),
      cacheReadTokens: Math.round(claude * 46),
      cacheCreationTokens: Math.round(claude * 3.1),
      messages: Math.max(1, Math.round(9 * scale)),
    })
    out.push({
      hour: new Date(at).toISOString(),
      model: 'gpt-5.6-sol',
      inputTokens: Math.round(claude * 1.8),
      outputTokens: Math.round(claude * 1.1),
      cacheReadTokens: Math.round(claude * 61),
      cacheCreationTokens: 0,
      messages: Math.max(1, Math.round(13 * scale)),
    })
  }
  return out
})()
