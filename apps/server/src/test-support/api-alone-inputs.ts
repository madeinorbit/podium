/**
 * THE HAND-WRITTEN INPUTS OF THE API-ALONE HARNESS (POD-8185), by entry of `API_SURFACE`.
 *
 * A read (a tRPC query) of the driven set needs none: the harness builds its input from the
 * procedure's input schema and the fixtures (`api-alone.ts`, `inputFromSchema`). A write needs a
 * case here for EVERY branch that changes what it reaches, not only a minimal input: `startNow`,
 * `archived: true`, a parent-branch change, a credential with running sessions, a repository on
 * an online machine (design POD-8105, 3.3 item 5: review 1 found every miss on such a branch).
 * One family per block; the census (`api-surface.census.test.ts`) fails when a driven write has
 * no case here or a case names an entry that is not driven.
 *
 * Example, for the task that converts `layout.set`:
 *
 *   'trpc:layout.set': [
 *     { name: 'a layout', input: ({ userId }) => ({ userId, layout: { panes: [] } }) },
 *   ],
 */

import { asSessionId, asUserId, sessionUserStateRowId } from '@podium/model'
import { API_ALONE_WAKE_RUNTIME } from './api-alone-cloud'
import type { StoredSurfaceRecords } from './api-process-proof/seed-records'

/** What every case may name: rows the harness seeds before it copies the database. */
export interface ApiAloneFixtures {
  readonly workspaceId: string
  /** The machine paired through the machine process, linked to it and to the reference. */
  readonly machineId: string
  /** A session of that machine whose row says `live`; its `last_active_at` is 2026-12-01. */
  readonly sessionId: string
  /** A second session of that machine whose row says `live` (POD-8187: a lock's other agent). */
  readonly otherSessionId: string
  /** Shell continuation fixtures: running/parked, with the last turn errored. */
  readonly erroredShellId: string
  readonly parkedShellId: string
  /** A running claude-code agent of that machine whose turn errored (POD-8372). */
  readonly erroredAgentId: string
  /** Message targets (POD-8383): a running claude-code agent of that machine, and a hibernated
   *  one with a conversation to resume. */
  readonly mailAgentId: string
  readonly parkedAgentId: string
  /** Message targets (POD-8383): a running plain-terminal shell of that machine, and a hibernated
   *  one. */
  readonly mailShellId: string
  readonly parkedMailShellId: string
  /** A hibernated claude-code agent of that machine with no conversation to resume, on the issue
   *  `wakeSpawn`: a wake spawns a fresh agent in its place (POD-8388). */
  readonly unresumableAgentId: string
  /** Two messages of the person to a running agent of that machine (POD-8408): the first's row
   *  held by the machine's daemon, the second queued behind it, which no machine has had. */
  readonly heldMessageId: string
  readonly queuedMessageId: string
  /** A running Concertmaster, the feature on, with its agent's open asks #1 and #2 (POD-8408). */
  readonly concertmasterId: string
  /** An enabled one-off automation of the person in `/srv/repo`, fresh sessions, armed for
   *  {@link API_ALONE_AUTOMATION_RUN_AT}; the harness fires it (POD-8400). */
  readonly automationId: string
  /** A running session of that machine for the session-column cases, with an agent offer
   *  stamped {@link API_ALONE_OFFER_AT} (POD-8156). */
  readonly columnSessionId: string
  /** A running claude-code session of that machine with a conversation to resume: a cloud move's. */
  readonly movableSessionId: string
  /** The issues of `/srv/repo` the issue writes take, one per case that consumes it (POD-8156). */
  readonly issues: Readonly<Record<ApiAloneIssue, string>>
  /** The person the harness signs in: the session's owner. */
  readonly userId: string
  /** A second member (POD-8188). */
  readonly granteeId: string
  /** A sign-in of the signed-in person, shared with {@link granteeId} for `use`. */
  readonly sharedCredentialId: string
  /** The grantee's session on the machine, `live`, running on {@link sharedCredentialId}. */
  readonly granteeSessionId: string
  /** An issue the session's agent created on that machine (POD-8162). */
  readonly issueId: string
  /** Required inputs from the composed sync registry; only the full surface proof asks for them. */
  readonly surfaceInputs?: Readonly<Record<string, unknown>>
  /** Additional existing records for the complete surface proof, seeded before the copy. */
  readonly surface?: {
    readonly credentialId: string
    readonly workflowId: string
    readonly workflowRevisionId: string
    readonly workflowRuns: Readonly<
      Record<'adopt' | 'assignStep' | 'checkpoint' | 'retry' | 'skip', string>
    >
    readonly editCommentId: string
    readonly deleteCommentId: string
    readonly syncDeleteCommentId: string
    readonly issueMailId: string
    readonly replyMessageId: string
    readonly syncReplyMessageId: string
    readonly textRevisionId: number
    readonly artifactId: string
    readonly questionIssueId: string
    readonly destructiveIssueIds: Readonly<
      Record<
        'archive' | 'close' | 'delete' | 'attach' | 'duplicate' | 'promote' | 'supersede',
        string
      >
    >
    readonly moveIssueIds: { readonly target: string; readonly anchor: string }
    readonly subscriptionId: string
    readonly memoryFactIds: Readonly<
      Record<'correct' | 'edit' | 'forget' | 'pin' | 'remove' | 'undo', string>
    >
    readonly memoryUndoEntryId: string
    readonly records: StoredSurfaceRecords
    readonly cancelMessageId: string
    readonly continueAgentId: string
    /** Separate paired machine for handoff and a simulated uninstall after other rows. */
    readonly targetMachineId: string
  }
}

/**
 * THE ISSUES OF THE ISSUE WRITES (POD-8156), seeded through the machine process. `proposed` is
 * at stage `proposed`; `restore` is deleted with its session before the copy.
 */
export const API_ALONE_ISSUES = [
  'attach',
  'join',
  'claim',
  'archive',
  'close',
  'delete',
  'restore',
  'update',
  'updateClose',
  'proposed',
  'superseded',
  'successor',
  'duplicate',
  'canonical',
  'record',
  'stop',
  // The starts (POD-8364): a task started, one proposed, one never started, one whose
  // assistant is refreshed.
  'start',
  'startProposed',
  'unstarted',
  'assistant',
  // An agent spawned onto a task with a harness named, and onto one whose agent is `auto` with
  // none (POD-8364, POD-8373).
  'spawn',
  'spawnAuto',
  // The task of a parked agent that lost its conversation: a wake spawns onto it (POD-8388).
  'wakeSpawn',
] as const
export type ApiAloneIssue = (typeof API_ALONE_ISSUES)[number]

/** The issues with a running session of the person on them: the write reaches the session. */
export const ISSUES_WITH_A_SESSION: readonly ApiAloneIssue[] = [
  'archive',
  'close',
  'delete',
  'restore',
  'update',
  'updateClose',
  'superseded',
  'duplicate',
  'record',
  'stop',
]

/** The stamp of the seeded agent offers. */
export const API_ALONE_OFFER_AT = '2026-12-01T00:00:00.000Z'

export interface ApiAloneCase {
  /** The branch it drives, named in a failure. */
  readonly name: string
  readonly input: (fixtures: ApiAloneFixtures) => unknown
  /**
   * The session whose AGENT sends it (POD-8408): a `sync:` entry then reaches each process's
   * `sync.submit` as that agent's relay call does, with the session behind its capability.
   * Absent: the signed-in person sends it over HTTP.
   */
  readonly agent?: (fixtures: ApiAloneFixtures) => string
  /** A `sync:` entry's contract version (`sync.submit`'s `version`); 1 when absent. */
  readonly version?: number
  /** Expected new session runs; each must become live and emit the fake PTY's first frames. */
  readonly starts?: number
  /**
   * THE ANSWER'S PER-PROCESS VALUES (POD-8164: `perf.*`), by key of the answer's data: each one
   * present is replaced by `<per-process>` in both answers before they are compared, so the
   * harness compares everything but them (which keys are there, the status, the rows, the
   * change log) and says which it left out, and why.
   */
  readonly perProcess?: { readonly keys: readonly string[]; readonly why: string }
  /**
   * WHAT EACH PROCESS MUST ALSO SHOW, beyond agreeing with the other: a branch both break the
   * same way (the same 500) agrees too (POD-8373). Given one process's answer and the rows its
   * world added, by table (each row as JSON text), it names each thing missing.
   */
  readonly expect?: (shown: {
    readonly answer: { readonly status: number; readonly body: unknown }
    readonly added: Readonly<Record<string, readonly string[]>>
    /** Complete saved tables, including background jobs omitted from differential comparison. */
    readonly tables: Readonly<Record<string, readonly string[]>>
  }) => string[] | Promise<string[]>
}

/**
 * The machine command records `effects.wait` reads (POD-8164), seeded through the machine process
 * before the copy: one already ended, one nothing runs, one a case ends while it waits.
 */
export const WAIT_RECORDS = {
  ended: 'eff-api-alone-wait-ended',
  pending: 'eff-api-alone-wait-pending',
  endsWhileWaiting: 'eff-api-alone-wait-ends',
} as const

/** An agent's write must apply in each process, not be refused the same way in both (POD-8408). */
function appliedForAgent(shown: {
  readonly answer: { readonly status: number; readonly body: unknown }
  readonly added: Readonly<Record<string, readonly string[]>>
}): string[] {
  const outcome = (shown.answer.body as { ok?: { outcome?: unknown } } | null)?.ok?.outcome
  return outcome === 'applied' ? [] : [`the write did not apply: ${JSON.stringify(shown.answer)}`]
}

/**
 * What a message to a session must show (POD-8383): a successful answer, its queued row, and the
 * machine command that carries it on (`session.deliver`), or wakes its session (`session.run`).
 */
function sentTo(
  answer: { readonly status: number; readonly body: unknown },
  added: Readonly<Record<string, readonly string[]>>,
  kind: 'session.deliver' | 'session.run',
): string[] {
  const data = (answer.body as { result?: { data?: { ok?: unknown } } } | null)?.result?.data
  const commands = (added.machine_commands ?? []).map(
    (text) => JSON.parse(text) as { kind?: unknown },
  )
  return [
    ...(answer.status === 200 && data?.ok === true
      ? []
      : [`the send did not succeed: ${answer.status} ${JSON.stringify(answer.body)}`]),
    ...((added.queued_messages ?? []).length === 1
      ? []
      : [`expected one queued row, got ${JSON.stringify(added.queued_messages ?? [])}`]),
    ...(commands.some((command) => command.kind === kind)
      ? []
      : [`no ${kind} command was created`]),
  ]
}

/** How many `session.retract` commands a case's world added (POD-8408). */
function retractsAdded(added: Readonly<Record<string, readonly string[]>>): number {
  return (added.machine_commands ?? [])
    .map((text) => JSON.parse(text) as { kind?: unknown })
    .filter((command) => command.kind === 'session.retract').length
}

/** A session id no row has. */
const ABSENT_SESSION = 'sess-api-alone-absent-0001'

/** An operation id no row has. */
const ABSENT_OPERATION = 'op_eff_api-alone-absent'

/** An issue id no row has, of the new-id shape. */
const ABSENT_ISSUE = 'iss_00000000-0000-4000-8000-0000000a1001'

/** A machine id no row has (POD-8196: the machine writes that would take the fixture's away). */
const ABSENT_MACHINE = 'machine-api-alone-absent-0001'

const MACHINE_SHARES: readonly ApiAloneCase[] = [
  {
    name: 'manage, to the second member',
    input: ({ machineId, granteeId }) => ({
      id: machineId,
      grantee: granteeId,
      verb: 'manage',
      acknowledgeSharedMachine: true,
    }),
  },
  {
    name: 'a machine that is not there',
    input: ({ granteeId }) => ({ id: ABSENT_MACHINE, grantee: granteeId, verb: 'see' }),
  },
]
const MACHINE_UNSHARES: readonly ApiAloneCase[] = [
  {
    name: 'the manage grant the share added',
    input: ({ machineId, granteeId }) => ({ id: machineId, grantee: granteeId, verb: 'manage' }),
  },
  {
    name: 'a grant that is not there',
    input: ({ machineId, granteeId }) => ({ id: machineId, grantee: granteeId, verb: 'manage' }),
  },
]
const MACHINE_ADOPTS: readonly ApiAloneCase[] = [
  { name: 'a machine that is not there', input: () => ({ id: ABSENT_MACHINE }) },
  { name: 'a machine that has an owner', input: ({ machineId }) => ({ id: machineId }) },
]
const MACHINE_TRANSFERS: readonly ApiAloneCase[] = [
  {
    name: 'a machine that is not there',
    input: ({ granteeId }) => ({ id: ABSENT_MACHINE, newOwnerUserId: granteeId }),
  },
]
const MACHINE_SUPERSEDES: readonly ApiAloneCase[] = [
  {
    name: 'a machine that is not there',
    input: ({ machineId }) => ({ id: ABSENT_MACHINE, replacementId: machineId }),
  },
  {
    name: 'by itself',
    input: ({ machineId }) => ({ id: machineId, replacementId: machineId }),
  },
]
const MACHINE_REVOKES: readonly ApiAloneCase[] = [
  { name: 'a machine that is not there', input: () => ({ id: ABSENT_MACHINE }) },
]

/** A cloud agent's request: what every case of `cloud.createAgent` starts from. */
const CLOUD_AGENT = {
  displayName: 'api-alone agent',
  repo: { provider: 'github', owner: 'example', name: 'api-alone' },
} as const

/**
 * A task's creation (POD-8364): filed and started at once on the machine, filed only, and filed
 * by a person with no machine named (the start places it).
 */
const ISSUE_CREATES: readonly ApiAloneCase[] = [
  {
    name: 'started at once on the machine',
    starts: 1,
    input: ({ machineId }) => ({
      repoPath: '/srv/repo',
      machineId,
      title: 'api-alone started at once',
      startNow: true,
    }),
  },
  {
    name: 'started at once, placed by the start',
    starts: 1,
    input: () => ({ repoPath: '/srv/repo', title: 'api-alone placed', startNow: true }),
  },
  {
    name: 'filed only',
    input: ({ machineId }) => ({
      repoPath: '/srv/repo',
      machineId,
      title: 'api-alone filed',
      startNow: false,
    }),
  },
]

/** A person's rename: a name, an empty name (cleared), and a session that is not there. */
const RENAMES: readonly ApiAloneCase[] = [
  {
    name: 'a person names it',
    input: ({ sessionId }) => ({ sessionId, name: '  Named by a person ' }),
  },
  { name: 'a person clears the name', input: ({ sessionId }) => ({ sessionId, name: '' }) },
  {
    name: 'a session that does not exist',
    input: () => ({ sessionId: ABSENT_SESSION, name: 'Nobody' }),
  },
]

/**
 * A person reads it (POD-8157), each branch of the mark-read rule against the row's
 * `last_active_at` (2026-12-01): a receipt observed before that activity (its own time), one
 * observed after it (now: the post-read grace), none (now), and a session that is not there.
 */
const MARK_READS: readonly ApiAloneCase[] = [
  {
    name: 'observed before the last activity',
    input: ({ sessionId }) => ({ sessionId, readAt: '2026-11-30T00:00:00.000Z' }),
  },
  {
    name: 'observed after the last activity',
    input: ({ sessionId }) => ({ sessionId, readAt: '2026-12-02T00:00:00.000Z' }),
  },
  { name: 'no observed time', input: ({ sessionId }) => ({ sessionId }) },
  { name: 'a session that does not exist', input: () => ({ sessionId: ABSENT_SESSION }) },
]

const MARK_UNREADS: readonly ApiAloneCase[] = [
  { name: 'a person marks it unread', input: ({ sessionId }) => ({ sessionId }) },
  { name: 'a session that does not exist', input: () => ({ sessionId: ABSENT_SESSION }) },
]

const SNOOZE_SETS: readonly ApiAloneCase[] = [
  { name: 'until the next message', input: ({ sessionId }) => ({ sessionId, until: null }) },
  {
    name: 'until a time',
    input: ({ sessionId }) => ({ sessionId, until: '2099-01-01T00:00:00.000Z' }),
  },
  {
    name: 'a session that does not exist',
    input: () => ({ sessionId: ABSENT_SESSION, until: null }),
  },
]

const SNOOZE_CLEARS: readonly ApiAloneCase[] = [
  { name: 'a person ends the snooze', input: ({ sessionId }) => ({ sessionId }) },
  { name: 'a session that does not exist', input: () => ({ sessionId: ABSENT_SESSION }) },
]

/**
 * A session's columns, by row (POD-8156): archive a running session (it is parked with it), the
 * same again, unarchive; a work state set and cleared; the offer dismissed by an old stamp, by
 * its own and again; and each against a session that is not there.
 */
const ARCHIVES: readonly ApiAloneCase[] = [
  {
    name: 'a running session archived',
    input: ({ columnSessionId }) => ({ sessionId: columnSessionId, archived: true }),
  },
  {
    name: 'archived again',
    input: ({ columnSessionId }) => ({ sessionId: columnSessionId, archived: true }),
  },
  {
    name: 'unarchived',
    input: ({ columnSessionId }) => ({ sessionId: columnSessionId, archived: false }),
  },
  {
    name: 'a session that does not exist',
    input: () => ({ sessionId: ABSENT_SESSION, archived: true }),
  },
]

const WORK_STATES: readonly ApiAloneCase[] = [
  {
    name: 'a work state',
    input: ({ columnSessionId }) => ({ sessionId: columnSessionId, workState: 'testing' }),
  },
  {
    name: 'cleared',
    input: ({ columnSessionId }) => ({ sessionId: columnSessionId, workState: null }),
  },
  {
    name: 'a session that does not exist',
    input: () => ({ sessionId: ABSENT_SESSION, workState: 'testing' }),
  },
]

const OFFER_DISMISSALS: readonly ApiAloneCase[] = [
  {
    name: 'an older offer',
    input: ({ columnSessionId }) => ({
      sessionId: columnSessionId,
      offerCreatedAt: '2026-11-30T00:00:00.000Z',
    }),
  },
  {
    name: 'the offer it shows',
    input: ({ columnSessionId }) => ({
      sessionId: columnSessionId,
      offerCreatedAt: API_ALONE_OFFER_AT,
    }),
  },
  {
    name: 'no offer any more',
    input: ({ columnSessionId }) => ({
      sessionId: columnSessionId,
      offerCreatedAt: API_ALONE_OFFER_AT,
    }),
  },
]

const SET_ISSUES: readonly ApiAloneCase[] = [
  {
    name: 'attached to a task',
    input: ({ columnSessionId, issues }) => ({
      sessionId: columnSessionId,
      issueId: issues.attach,
    }),
  },
  {
    name: 'detached',
    input: ({ columnSessionId }) => ({ sessionId: columnSessionId, issueId: null }),
  },
  {
    name: 'a session that does not exist',
    input: ({ issues }) => ({ sessionId: ABSENT_SESSION, issueId: issues.attach }),
  },
]

/** An issue write by id, with a replay identity per case. */
const byId = (issue: ApiAloneIssue, tag: string, extra: object = {}): ApiAloneCase => ({
  name: `the ${issue} task`,
  input: ({ issues }) => ({ id: issues[issue], mutationId: `mut_api_alone_${tag}`, ...extra }),
})

/** The same branches through a tRPC route: each case carries its mutation id (see rename). */
const throughRoute = (cases: readonly ApiAloneCase[], tag: string): ApiAloneCase[] =>
  cases.map((which, at) => ({
    ...which,
    input: (fixtures: ApiAloneFixtures) => ({
      ...(which.input(fixtures) as object),
      mutationId: `mut_api_alone_${tag}_${at}`,
    }),
  }))

/**
 * AN ISSUE'S SESSION IS A LAUNCH RECORD (POD-8400): its start or add-session writes one
 * `session.launch` with the issue, carrying the issue's part (the vetted selection; the issue's
 * own start also what it wrote, which a failure puts back), and the machine process runs it.
 */
const issueLaunch =
  (firstStart: boolean): NonNullable<ApiAloneCase['expect']> =>
  ({ answer, added }) => {
    const launches = (added.effects ?? [])
      .map((row) => JSON.parse(row) as Record<string, unknown>)
      .filter((row) => row.kind === 'session.launch')
    const launch = launches[0]
    const raw = launch?.input_json
    const input = (typeof raw === 'string' ? JSON.parse(raw) : raw) as
      | {
          spawnAgent?: {
            issueSession?: { launchSelection?: unknown; issueWorktree?: { issueStart?: true } }
          }
        }
      | undefined
    const issue = input?.spawnAgent?.issueSession
    return answer.status === 200 &&
      launches.length === 1 &&
      launch?.status === 'succeeded' &&
      issue?.launchSelection !== undefined &&
      (issue.issueWorktree?.issueStart === true) === firstStart
      ? []
      : [`the issue's session was not one launch record that ran: ${JSON.stringify(launches)}`]
  }

/** The former shared failure, retained once as an explicit driverless-machine case. */
export const NO_TERMINAL_DRIVER: ApiAloneCase = {
  name: 'a machine with no advertised terminal runtime driver',
  starts: 0,
  input: ({ issues }) => ({ issue: issues.spawnAuto, prompt: 'x' }),
  expect: ({ answer, added }) => {
    const data = (answer.body as { result?: { data?: { ok?: boolean } } } | null)?.result?.data
    const launches = (added.effects ?? [])
      .map((row) => JSON.parse(row) as Record<string, unknown>)
      .filter((row) => row.kind === 'session.launch')
    const launch = launches[0]
    const input = launch?.input_json
    const machineId = (typeof input === 'string' ? JSON.parse(input) : input)?.machineId
    return answer.status === 200 &&
      data?.ok === true &&
      launches.length === 1 &&
      Number(launch?.attempts) === 1 &&
      launch?.status === 'failed' &&
      launch?.error_code === 'refused' &&
      launch?.error_message ===
        `machine ${machineId} has no advertised terminal runtime driver for claude-code`
      ? []
      : [`the driverless launch was not refused once: ${JSON.stringify({ answer, launches })}`]
  },
}

/** The person's row of a session as a generic record: its id names the person and the session. */
const rowId = ({ userId, sessionId }: ApiAloneFixtures) =>
  sessionUserStateRowId(asUserId(userId), asSessionId(sessionId))

/** When the fixture automation is armed for: far enough ahead that no job fires it. */
export const API_ALONE_AUTOMATION_RUN_AT = '2031-01-01T09:00:00.000Z'

/**
 * A fresh occurrence writes its session and first run command in either process.
 * Its prompt is the session's first queued turn, never part of the command.
 */
export const AUTOMATION_FRESH_RUN: ApiAloneCase = {
  name: "a due one-off's fresh run",
  starts: 1,
  input: ({ automationId }) => automationId,
  expect: ({ answer, added }) => {
    const body = answer.body as {
      applied?: string
      runs?: { outcome?: string; sessionId?: string }[]
    } | null
    const sessionId = body?.runs?.[0]?.sessionId
    const starts = (added.machine_commands ?? [])
      .map((row) => JSON.parse(row) as { kind?: string; id?: string })
      .filter((row) => row.kind === 'session.run')
    const prompts = (added.messages ?? []).filter((row) => sessionId && row.includes(sessionId))
    return [
      ...(answer.status === 200 &&
      body?.applied === 'applied' &&
      body.runs?.[0]?.outcome === 'spawned'
        ? []
        : [`the occurrence did not spawn: ${JSON.stringify(answer)}`]),
      ...(sessionId &&
      starts.length === 1 &&
      starts[0]?.id === `session-run:${sessionId}:first-start`
        ? []
        : [`expected one first start for the occurrence: ${JSON.stringify(starts)}`]),
      ...(prompts.length === 1
        ? []
        : [`expected the run's prompt stored once: ${JSON.stringify(added.messages ?? [])}`]),
      ...((added.queued_messages ?? []).length === 1
        ? []
        : [
            `expected the prompt queued for the new session: ${JSON.stringify(added.queued_messages ?? [])}`,
          ]),
    ]
  },
}

/** An automation's creation: a cron one, a one-off, and a schedule the service refuses. */
const AUTOMATION_CREATES: readonly ApiAloneCase[] = [
  {
    name: 'a daily cron automation',
    input: () => ({
      name: 'api-alone daily',
      cron: '0 9 * * *',
      agentKind: 'claude-code',
      prompt: 'Summarize yesterday.',
    }),
  },
  {
    name: 'a one-off',
    input: () => ({
      name: 'api-alone once',
      scheduleKind: 'once',
      runAt: '2030-01-01T09:00:00.000Z',
      agentKind: 'claude-code',
      prompt: 'Once.',
    }),
  },
  {
    name: 'a schedule below the floor',
    input: () => ({
      name: 'api-alone every minute',
      cron: '* * * * *',
      agentKind: 'claude-code',
      prompt: 'Too often.',
    }),
  },
]

/** A person's workflow: global, a task scope that names no task, a blank name. */
const ABSENT_CREDENTIAL = 'cred_00000000-0000-4000-8000-000000000000'

/** The workflow creates, named per transport: one name is one active workflow per scope. */
const workflowCreates = (via: string): readonly ApiAloneCase[] => [
  { name: 'a global workflow', input: () => ({ scope: 'global', name: `${via} flow` }) },
  {
    name: 'a task scope that names no task',
    input: () => ({ scope: 'task', scopeRef: 'iss_api_alone_absent', name: `${via} task flow` }),
  },
  { name: 'a blank name', input: () => ({ scope: 'global', name: '   ' }) },
]

/** A lifecycle route on a session that does not exist: the plane's pinned answer, no write. */
const ABSENT_LIFECYCLE: readonly ApiAloneCase[] = [
  { name: 'a session that does not exist', input: () => ({ sessionId: ABSENT_SESSION }) },
]

export const API_ALONE_INPUTS: Readonly<Record<string, readonly ApiAloneCase[]>> = {
  // A session's lifecycle wish, by row (POD-8158). The fixture daemon answers nothing, so a
  // driven stop or hibernate of the live session would only time out: those are driven against
  // real machines in `lifecycle-wish-across-processes.test.ts`. A resume of the live session is
  // acknowledged without an action by the process holding the link (M for A, C for itself), and
  // the route answers after that acknowledgement, so its rows are settled when compared.
  'trpc:sessions.stop': [
    ...ABSENT_LIFECYCLE,
    {
      name: 'a forced stop of a session that does not exist',
      input: () => ({ sessionId: ABSENT_SESSION, force: true }),
    },
  ],
  'trpc:sessions.hibernate': ABSENT_LIFECYCLE,
  'trpc:sessions.resurrect': [
    ...ABSENT_LIFECYCLE,
    {
      name: 'a resume of the live session',
      input: (fixtures) => ({ sessionId: fixtures.sessionId }),
    },
  ],
  // A provider call (no wish), to the harness's control plane: an id it does not know.
  'trpc:cloud.stop': [
    { name: 'a runtime that does not exist', input: () => ({ id: 'rt-absent' }) },
  ],
  'sync:records.session.edit': [
    {
      name: 'a session that does not exist',
      input: () => ({ id: ABSENT_SESSION, patch: { desired: 'stopped' }, expectedRevision: 0 }),
    },
    {
      name: 'a stop against a stale revision',
      input: (fixtures) => ({
        id: fixtures.sessionId,
        patch: { desired: 'stopped' },
        expectedRevision: 999,
      }),
    },
    {
      name: 'a wish without a desired state',
      input: (fixtures) => ({
        id: fixtures.sessionId,
        patch: { force: true },
        expectedRevision: 0,
      }),
    },
  ],
  // The session's name, by row (POD-8186).
  // The route mints a mutation id when the input carries none, each process its own: the
  // cases carry one, as an app's outbox does, so both processes record the same.
  'trpc:sessions.rename': RENAMES.map((which, at) => ({
    ...which,
    input: (fixtures: ApiAloneFixtures) => ({
      ...(which.input(fixtures) as object),
      mutationId: `mut_api_alone_rename_${at}`,
    }),
  })),
  'sync:sessions.rename': RENAMES,
  // The agent's own name is relay only: a person's submit is refused before the handler, the
  // same in every process. The relay arm is driven on the machine process (session-name test).
  'sync:sessions.title': [{ name: 'a person submits it', input: () => ({ name: 'Agent name' }) }],
  // A person's read mark and snooze, by row (POD-8157).
  'trpc:sessions.markRead': throughRoute(MARK_READS, 'mark_read'),
  'sync:sessions.markRead': MARK_READS,
  'trpc:sessions.markUnread': throughRoute(MARK_UNREADS, 'mark_unread'),
  'sync:sessions.markUnread': MARK_UNREADS,
  'trpc:snoozes.set': throughRoute(SNOOZE_SETS, 'snooze_set'),
  'sync:snoozes.set': SNOOZE_SETS,
  'trpc:snoozes.clear': throughRoute(SNOOZE_CLEARS, 'snooze_clear'),
  'sync:snoozes.clear': SNOOZE_CLEARS,
  'sync:records.sessionUserState.edit': [
    {
      name: 'a read mark',
      input: (fixtures) => ({ id: rowId(fixtures), patch: { readAt: '2026-12-03T00:00:00.000Z' } }),
    },
    {
      name: 'a snooze until the next message',
      input: (fixtures) => ({ id: rowId(fixtures), patch: { snoozedUntil: null } }),
    },
    {
      name: 'the snooze ended',
      input: (fixtures) => ({ id: rowId(fixtures), patch: {}, unset: ['snoozedUntil'] }),
    },
    {
      name: 'unread',
      input: (fixtures) => ({ id: rowId(fixtures), patch: { readAt: null } }),
    },
    {
      name: 'a session that does not exist',
      input: (fixtures) => ({
        id: rowId({ ...fixtures, sessionId: ABSENT_SESSION }),
        patch: { readAt: '2026-12-03T00:00:00.000Z' },
      }),
    },
  ],
  'sync:records.sessionUserState.remove': [
    { name: 'the person forgets the session', input: (fixtures) => ({ id: rowId(fixtures) }) },
    {
      name: 'a session that does not exist',
      input: (fixtures) => ({ id: rowId({ ...fixtures, sessionId: ABSENT_SESSION }) }),
    },
  ],
  // A session's transcript and context, asked of its machine (POD-8163). The schema's sample
  // (a limit and a time limit of 0) is refused before the read; these reach the query.
  'trpc:sessions.transcriptRead': [
    {
      name: 'the latest page',
      input: ({ sessionId }) => ({ sessionId, direction: 'before', limit: 50 }),
    },
    {
      name: 'a session that does not exist',
      input: () => ({ sessionId: ABSENT_SESSION, direction: 'before', limit: 50 }),
    },
  ],
  'trpc:sessions.contextRead': [
    {
      name: 'the summary',
      input: ({ sessionId }) => ({ sessionId, read: { intent: 'summary', timeoutMs: 5_000 } }),
    },
  ],
  // A session's columns, by row (POD-8156).
  'trpc:sessions.setArchived': throughRoute(ARCHIVES, 'archive'),
  'sync:sessions.setArchived': ARCHIVES,
  'trpc:sessions.setWorkState': throughRoute(WORK_STATES, 'work_state'),
  'sync:sessions.setWorkState': WORK_STATES,
  'trpc:sessions.dismissOffer': throughRoute(OFFER_DISMISSALS, 'dismiss_offer'),
  'sync:sessions.dismissOffer': OFFER_DISMISSALS,
  'sync:sessions.setIssueId': SET_ISSUES,
  // An issue's sessions, by row (POD-8156).
  'trpc:issues.attachSession': [
    {
      name: 'a session attached to a task',
      input: ({ columnSessionId, issues }) => ({
        sessionId: columnSessionId,
        targetId: issues.attach,
      }),
    },
    {
      name: 'attached to the task it is on',
      input: ({ columnSessionId, issues }) => ({
        sessionId: columnSessionId,
        targetId: issues.attach,
      }),
    },
    {
      name: 'a session that does not exist',
      input: ({ issues }) => ({ sessionId: ABSENT_SESSION, targetId: issues.attach }),
    },
  ],
  'trpc:issues.join': [byId('join', 'join')],
  'trpc:issues.claim': [
    { name: 'the person claims it', input: ({ issues }) => ({ id: issues.claim }) },
  ],
  'trpc:issues.archive': [byId('archive', 'archive_issue'), byId('archive', 'archive_again')],
  'trpc:issues.close': [byId('close', 'close'), byId('close', 'close_again')],
  'trpc:issues.delete': [byId('delete', 'delete')],
  'trpc:issues.restore': [byId('restore', 'restore')],
  'trpc:issues.update': [
    // A parent-branch change (POD-8188): the column, and after the commit one git-state machine
    // query; no timer and no in-flight map in the process that took the request.
    {
      name: 'parent branch moved',
      input: ({ issues }) => ({
        id: issues.update,
        patch: { parentBranch: 'api-alone-next' },
        mutationId: 'mut_api_alone_update_parent',
      }),
    },
    {
      name: 'archived',
      input: ({ issues }) => ({
        id: issues.update,
        patch: { archived: true },
        mutationId: 'mut_api_alone_update_archived',
      }),
    },
    {
      name: 'closed by its stage',
      input: ({ issues }) => ({
        id: issues.updateClose,
        patch: { stage: 'done' },
        mutationId: 'mut_api_alone_update_done',
      }),
    },
  ],
  'trpc:issues.promote': [byId('proposed', 'promote')],
  'trpc:issues.supersede': [
    {
      name: 'a task superseded by another',
      input: ({ issues }) => ({ oldId: issues.superseded, newId: issues.successor }),
    },
  ],
  'trpc:issues.duplicate': [
    {
      name: 'a task marked a duplicate',
      input: ({ issues }) => ({ id: issues.duplicate, canonicalId: issues.canonical }),
    },
  ],
  // A plain field names no revision; an archive and a close reach the session on it.
  'sync:records.issueProjection.edit': [
    {
      name: 'archived',
      input: ({ issues }) => ({ id: issues.record, patch: { archived: true } }),
    },
    {
      name: 'closed by its stage',
      input: ({ issues }) => ({ id: issues.record, patch: { stage: 'done' } }),
    },
  ],
  // ---- The database services on the data composition (POD-8187) ----
  // An automation: a cron one, a one-off, a bad schedule, and the three edits of one that is
  // not there (an automation's id is minted per process, so an edit names none both hold).
  'trpc:automations.create': AUTOMATION_CREATES,
  'sync:automations.create': AUTOMATION_CREATES,
  'trpc:automations.update': [
    {
      name: 'an automation that is not there',
      input: () => ({ id: 'auto_api_alone_absent', patch: { name: 'Renamed' } }),
    },
  ],
  'trpc:automations.setEnabled': [
    {
      name: 'an automation that is not there',
      input: () => ({ id: 'auto_api_alone_absent', enabled: false }),
    },
  ],
  'trpc:automations.remove': [
    { name: 'an automation that is not there', input: () => ({ id: 'auto_api_alone_absent' }) },
  ],
  // The person's layout: a key set, a key that is not a layout key, then the key cleared.
  'trpc:layout.set': [
    {
      name: 'a layout key',
      input: () => ({ values: { 'tips.enabled': false }, mutationId: 'mut_api_alone_layout_set' }),
    },
    {
      name: 'a key that is not a layout key',
      input: () => ({ values: { nope: 1 }, mutationId: 'mut_api_alone_layout_bad' }),
    },
  ],
  'trpc:layout.clear': [
    {
      name: 'the key cleared',
      input: () => ({ keys: ['tips.enabled'], mutationId: 'mut_api_alone_layout_clear' }),
    },
  ],
  // Login required: a wrong current password, and open mode without the acknowledgement.
  'trpc:auth.setLoginRequired': [
    {
      name: 'a wrong current password',
      input: () => ({ required: true, current: 'not-the-password' }),
    },
    {
      name: 'open mode without the acknowledgement',
      input: () => ({ required: false, current: 'not-the-password' }),
    },
  ],
  // Telemetry consent (each process's own config) and its id.
  'trpc:telemetry.set': [
    { name: 'usage off', input: () => ({ usage: 'off' }) },
    { name: 'crash reports on', input: () => ({ crash: 'on' }) },
    { name: 'neither named', input: () => ({}) },
  ],
  'trpc:telemetry.resetId': [{ name: 'a new id', input: () => ({}) }],
  // Setup's completion: without a password and without the acknowledgement (refused), and
  // with the acknowledgement (the host machine's enrollment by rows).
  'trpc:setup.complete': [
    {
      name: 'no password and no acknowledgement',
      input: () => ({ publicUrl: 'https://podium.example.test' }),
    },
    {
      name: 'no password, acknowledged',
      input: () => ({ publicUrl: 'https://podium.example.test', acknowledgeNoPassword: true }),
    },
  ],
  // A person's locks: acquired, renewed, stolen, released, a wait cancelled, a bad name.
  'trpc:lock.acquire': [
    { name: 'a free lock', input: () => ({ repoPath: '/srv/repo', name: 'api-alone-lock' }) },
    {
      name: 'the same lock again (renewed)',
      input: () => ({ repoPath: '/srv/repo', name: 'api-alone-lock', ttlSeconds: 600 }),
    },
    { name: 'a bad name', input: () => ({ repoPath: '/srv/repo', name: '' }) },
  ],
  'trpc:lock.renew': [
    { name: 'a held lock', input: () => ({ repoPath: '/srv/repo', name: 'api-alone-lock' }) },
    { name: 'a lock not held', input: () => ({ repoPath: '/srv/repo', name: 'api-alone-none' }) },
  ],
  'trpc:lock.steal': [
    { name: 'a held lock', input: () => ({ repoPath: '/srv/repo', name: 'api-alone-lock' }) },
  ],
  'trpc:lock.cancel': [
    { name: 'no wait to leave', input: () => ({ repoPath: '/srv/repo', name: 'api-alone-lock' }) },
  ],
  'trpc:lock.release': [
    { name: 'a held lock', input: () => ({ repoPath: '/srv/repo', name: 'api-alone-lock' }) },
    { name: 'a lock not held', input: () => ({ repoPath: '/srv/repo', name: 'api-alone-none' }) },
  ],
  // A person's workflow: global, a task scope that names no task, a blank name.
  'trpc:workflows.create': workflowCreates('trpc'),
  'sync:workflows.create': workflowCreates('sync'),
  // A client crash: stored, and a data event.
  // A process's own diagnostics (POD-8164): its rings, its counters, its id and roles.
  'trpc:perf.report': [
    {
      name: "a client's switch trace",
      input: ({ sessionId }) => ({
        switchId: 'api-alone-switch',
        startedAt: Date.now(),
        sessionId,
        mode: 'chat',
        cold: false,
        totalMs: 12,
        timedOut: false,
        marks: [{ name: 'painted', atMs: 12 }],
      }),
      perProcess: { keys: ['process'], why: 'the trace is kept in the ring of the process named' },
    },
  ],
  // The saved events of the machine process's recorders, read in any process (POD-8408): each
  // answer is cut at its own clock.
  'trpc:sessions.concurrencyHistory': [
    {
      name: "the fleet's working-agent count over the window",
      input: () => undefined,
      perProcess: {
        keys: ['sampledAt', 'buckets'],
        why: "the window and its buckets end at the answering process's clock",
      },
    },
  ],
  'trpc:sessions.activityHistory': [
    {
      name: "a session's phases over the window",
      input: ({ sessionId, mailAgentId }) => ({ sessionIds: [sessionId, mailAgentId] }),
      perProcess: { keys: ['sampledAt'], why: "the window ends at the answering process's clock" },
    },
  ],
  // The Concertmaster's agent writes its own conversation, on rows (POD-8408).
  'sync:concertmaster.say': [
    {
      name: 'a message to its person',
      agent: ({ concertmasterId }) => concertmasterId,
      input: () => ({ body: 'api-alone: the branch is ready' }),
      expect: appliedForAgent,
    },
  ],
  'sync:concertmaster.ack': [
    {
      name: "a receipt of its person's message",
      agent: ({ concertmasterId }) => concertmasterId,
      input: () => ({ body: 'on it' }),
      expect: appliedForAgent,
    },
  ],
  'sync:concertmaster.ask': [
    {
      name: 'a question to its person: its notice is a reaction on the row',
      agent: ({ concertmasterId }) => concertmasterId,
      input: () => ({ title: 'api-alone: merge now?' }),
      expect: appliedForAgent,
    },
    {
      name: 'a decision with its options',
      agent: ({ concertmasterId }) => concertmasterId,
      input: () => ({ kind: 'decision', title: 'api-alone: which one?', options: ['a', 'b'] }),
      expect: appliedForAgent,
    },
  ],
  'sync:concertmaster.update': [
    {
      name: "an open ask's words",
      agent: ({ concertmasterId }) => concertmasterId,
      // #3: the ask case's question. The writes run in name order (ack, ask, assign, resolve,
      // retract, say, update), so #1 is resolved by then.
      input: () => ({ number: 3, title: 'api-alone: merge now, or after the review?' }),
      expect: appliedForAgent,
    },
  ],
  'sync:concertmaster.resolve': [
    {
      name: 'an open ask answered in the chat',
      agent: ({ concertmasterId }) => concertmasterId,
      input: () => ({ number: 1, answer: 'main' }),
      expect: appliedForAgent,
    },
  ],
  'sync:concertmaster.retract': [
    {
      name: 'an open ask taken back',
      agent: ({ concertmasterId }) => concertmasterId,
      input: () => ({ number: 2, reason: 'not needed after all' }),
      expect: appliedForAgent,
    },
  ],
  'trpc:perf.snapshot': [
    {
      name: "the answering process's diagnostics",
      input: () => undefined,
      perProcess: {
        keys: [
          'process',
          'rpc',
          'phases',
          'clientSwitches',
          'sinceAt',
          'byPrincipal',
          'workspaceWrites',
          'loop',
        ],
        why: "every number is the answering process's own: its rings, its counters, its daemons",
      },
    },
  ],
  'trpc:perf.reset': [
    {
      name: "the answering process's registry",
      // `{}`, not undefined: a mutation without input is sent as `null`, which its input refuses.
      input: () => ({}),
      perProcess: { keys: ['process'], why: 'it resets the registry of the process named' },
    },
  ],
  // A client app's log level (POD-8164): saved, then pushed by the process holding the client
  // sockets (M for A, C for itself), which answers with the connections it reached (none here).
  'trpc:logs.setLevel': [
    { name: 'a raise of every client', input: () => ({ level: 'debug', ttlMs: 60_000 }) },
    {
      name: 'a raise of one role on one machine',
      input: ({ machineId }) => ({ level: 'debug', target: { role: 'web', machineId } }),
    },
    {
      name: 'a connection that is gone',
      input: () => ({ level: 'trace', target: { clientId: 'c404' } }),
    },
    { name: 'a reset', input: () => ({ level: null }) },
  ],
  // A daemon's log level (POD-8164): a machine setting, nudged to the link holder. The fixture
  // daemon holds no settings capability, so nothing is sent to it.
  'trpc:logs.setDaemonLevel': [
    { name: 'a raise of the fleet', input: () => ({ level: 'debug', ttlMs: 60_000 }) },
    {
      name: 'a raise of one machine',
      input: ({ machineId }) => ({ level: 'info', target: { machineId } }),
    },
    {
      name: 'a machine that is not there',
      input: () => ({ level: 'debug', target: { machineId: 'machine-api-alone-absent' } }),
    },
    {
      name: 'a reset of one machine',
      input: ({ machineId }) => ({ level: null, target: { machineId } }),
    },
  ],
  // An agent's wait (POD-8164): read from rows, then again at each change-log wake-up, until the
  // session settles or the time limit. A person is not the parent, so no claim is retired.
  'trpc:messages.awaitAgent': [
    {
      name: 'a session whose last turn errored (blocked at once)',
      input: ({ erroredShellId }) => ({ sessionId: erroredShellId, timeoutSeconds: 1 }),
    },
    {
      name: 'a running session (still working at its time limit)',
      input: ({ sessionId }) => ({ sessionId, timeoutSeconds: 1 }),
    },
    {
      name: 'a session no row has',
      input: () => ({ sessionId: ABSENT_SESSION, timeoutSeconds: 1 }),
    },
  ],
  // The claim an agent's await retires (POD-8164): only an agent retires it; a person's submit is
  // refused before the handler.
  'sync:mail.awaitObserved': [
    {
      name: 'a person submits it',
      input: ({ sessionId }) => ({
        mutationId: 'mut_api_alone_await_observed',
        input: { sessionId },
      }),
    },
  ],
  // A machine command's record, read until it ends or the wait's time is out (POD-8164): from rows,
  // woken by the change notice of any process. The record a case ends while it waits is driven by
  // `effectEndsWhileWaiting` in the test, which ends it in M for A and in C for C.
  'trpc:effects.wait': [
    {
      name: 'a record already ended',
      input: () => ({ id: WAIT_RECORDS.ended, waitMs: 20_000 }),
    },
    {
      name: 'a record that does not end in its time',
      input: () => ({ id: WAIT_RECORDS.pending, waitMs: 500 }),
    },
    {
      name: 'a record no row has',
      input: () => ({ id: 'eff-api-alone-wait-absent', waitMs: 500 }),
    },
  ],
  'trpc:logs.crash': [
    {
      name: 'a crash with no snapshot',
      input: () => ({
        origin: { role: 'web', v: '0.0.0-test' },
        err: { name: 'Error', message: 'api-alone crash' },
      }),
    },
  ],
  // Which server secrets are set: no input (its schema is not one the sampler reads).
  'trpc:settings.secretPresence': [{ name: 'every key', input: () => ({}) }],
  // A server secret: set, cleared, and cleared again.
  'trpc:settings.setSecret': [
    { name: 'a key', input: () => ({ key: 'integrations.linearApiKey', value: 'lin_api_test' }) },
  ],
  'trpc:settings.clearSecret': [
    { name: 'a key that is set', input: () => ({ key: 'integrations.linearApiKey' }) },
    { name: 'a key that is not set', input: () => ({ key: 'integrations.linearApiKey' }) },
  ],
  // A credential that is not there: renamed, and shared with a person and with all members.
  'trpc:credentials.rename': [
    {
      name: 'a credential that is not there',
      input: () => ({ credentialId: ABSENT_CREDENTIAL, label: 'renamed' }),
    },
  ],
  'trpc:credentials.share': [
    {
      name: 'with all members',
      input: () => ({
        credentialId: ABSENT_CREDENTIAL,
        grantee: 'all-members',
        verb: 'use',
        acknowledgeDisclosure: true,
      }),
    },
    {
      name: 'with a person, undisclosed',
      input: () => ({
        credentialId: ABSENT_CREDENTIAL,
        grantee: { userId: 'mem_api_alone_absent' },
        verb: 'manage',
        acknowledgeDisclosure: false,
      }),
    },
  ],
  // A sign-in taken back (POD-8188), in order: a verb the member does not hold (nothing stops),
  // their `use` while their session runs on it (it stops, the stop saved with the unshare),
  // the same again (nothing left to take), and a credential that is not there.
  'trpc:credentials.unshare': [
    {
      name: 'a verb the member does not hold',
      input: ({ sharedCredentialId, granteeId }) => ({
        credentialId: sharedCredentialId,
        grantee: { userId: granteeId },
        verb: 'manage',
      }),
    },
    {
      name: 'use, from a member whose session runs on it',
      input: ({ sharedCredentialId, granteeId }) => ({
        credentialId: sharedCredentialId,
        grantee: { userId: granteeId },
        verb: 'use',
      }),
    },
    {
      name: 'nothing left to take back',
      input: ({ sharedCredentialId, granteeId }) => ({
        credentialId: sharedCredentialId,
        grantee: { userId: granteeId },
      }),
    },
    {
      name: 'a credential that is not there',
      input: ({ granteeId }) => ({
        credentialId: ABSENT_CREDENTIAL,
        grantee: { userId: granteeId },
      }),
    },
  ],
  // The repository writes and a person's rescan (POD-8162): their fleet gate and default
  // machine read rows. The fixture's root takes a prefix and a base branch; a root not there is
  // removed. A new root under `/srv/found` is scanned on the fixture machine through the relay
  // (POD-8196: its origin names the repository); any other root the machine refuses to scan,
  // as an offline machine does, and the path names it (both processes alike).
  'trpc:repos.remove': [
    {
      name: 'a root that is not there',
      input: ({ machineId }) => ({ path: '/srv/absent', machineId }),
    },
  ],
  'trpc:repos.setPrefix': [
    {
      name: 'the fixture root',
      input: ({ machineId }) => ({ path: '/srv/repo', prefix: 'APIA', machineId }),
    },
    {
      name: 'a root that is not there',
      input: ({ machineId }) => ({ path: '/srv/absent', prefix: 'ABS', machineId }),
    },
  ],
  'trpc:repos.setDefaultParentBranch': [
    {
      name: 'the fixture root',
      input: ({ machineId }) => ({ path: '/srv/repo', branch: 'develop', machineId }),
    },
    {
      name: 'back to the instance default',
      input: ({ machineId }) => ({ path: '/srv/repo', branch: null, machineId }),
    },
  ],
  'trpc:repos.add': [
    { name: 'a new root', input: ({ machineId }) => ({ path: '/srv/added', machineId }) },
    {
      name: 'a root the machine scans',
      input: ({ machineId }) => ({ path: '/srv/found/added', machineId }),
    },
    { name: 'no machine named', input: () => ({ path: '/srv/found/default' }) },
    {
      name: 'a root already there',
      input: ({ machineId }) => ({ path: '/srv/found/added', machineId }),
    },
    { name: 'a relative path', input: ({ machineId }) => ({ path: 'srv/relative', machineId }) },
  ],
  'trpc:repos.addMany': [
    {
      name: 'two new roots',
      input: ({ machineId }) => ({ paths: ['/srv/many-a', '/srv/many-b'], machineId }),
    },
    {
      name: 'a scanned root, a refused one and a relative one',
      input: ({ machineId }) => ({
        paths: ['/srv/found/many', '/srv/many-c', 'srv/relative'],
        machineId,
      }),
    },
  ],
  'trpc:discovery.refreshRepos': [{ name: 'every machine', input: () => undefined }],
  // A folder or machine scan created through A as an effect record; M runs it and asks the
  // machine `checkout.scan` through its own link (POD-8196 acceptance 2).
  'trpc:discovery.scanFolder': [
    {
      name: 'a folder the machine scans',
      input: ({ machineId }) => ({ path: '/srv/found/tree', maxDepth: 2, machineId }),
    },
    { name: 'no machine named', input: () => ({ path: '/srv/found/other' }) },
    {
      name: 'a folder the machine refuses',
      input: ({ machineId }) => ({ path: '/srv/elsewhere', machineId }),
    },
  ],
  'trpc:discovery.scanMachine': [
    {
      name: 'a shallow scan the machine refuses',
      input: ({ machineId }) => ({ machineId, deep: false, atPath: '/srv/found/tree' }),
    },
  ],
  // The machine writes, on rows (POD-8188) and through the fleet sync path, which reads no
  // registry (POD-8196). The fixture machine stays as every later row needs it: a grant the
  // share adds the unshare takes back; ownership, revocation and supersession name a machine
  // that is not there; the assignment keeps agents running there.
  'trpc:machines.share': MACHINE_SHARES,
  'trpc:machines.unshare': MACHINE_UNSHARES,
  'trpc:machines.adopt': MACHINE_ADOPTS,
  'trpc:machines.transferOwnership': MACHINE_TRANSFERS,
  'trpc:machines.supersede': MACHINE_SUPERSEDES,
  'trpc:machines.revoke': MACHINE_REVOKES,
  'sync:machines.share': MACHINE_SHARES,
  'sync:machines.unshare': MACHINE_UNSHARES,
  'sync:machines.adopt': MACHINE_ADOPTS,
  'sync:machines.transferOwnership': MACHINE_TRANSFERS,
  'sync:machines.supersede': MACHINE_SUPERSEDES,
  'sync:machines.revoke': MACHINE_REVOKES,
  'sync:machines.setAssignment': [
    {
      name: 'agents only, on the fixture machine',
      input: ({ machineId }) => ({
        id: machineId,
        assignment: { server: false, agentExecution: true },
        requestId: 'api-alone-assignment-1',
      }),
    },
    {
      name: 'a machine that is not there',
      input: () => ({
        id: ABSENT_MACHINE,
        assignment: { server: false, agentExecution: true },
        requestId: 'api-alone-assignment-2',
      }),
    },
  ],
  // The same writes through `sync.submit` (POD-8196): the origin lookups run before the unit of
  // work, the row, the checkout roots and the machine's nudge commit in it.
  'sync:repos.add': [
    {
      name: 'a root the machine scans',
      input: ({ machineId }) => ({ path: '/srv/found/synced', machineId, prefix: 'sync' }),
    },
    {
      name: 'a root the machine refuses to scan',
      input: ({ machineId }) => ({ path: '/srv/synced', machineId }),
    },
  ],
  'sync:repos.addMany': [
    {
      name: 'a scanned root and a refused one',
      input: ({ machineId }) => ({
        paths: ['/srv/found/synced-many', '/srv/synced-many'],
        machineId,
      }),
    },
  ],
  'sync:repos.setPrefix': [
    {
      name: 'a root added through sync',
      input: ({ machineId }) => ({ path: '/srv/found/synced', prefix: 'SYNB', machineId }),
    },
  ],
  'sync:repos.setDefaultParentBranch': [
    {
      name: 'back to the instance default',
      input: ({ machineId }) => ({ path: '/srv/found/synced', branch: null, machineId }),
    },
    {
      name: 'a branch the machine cannot confirm',
      input: ({ machineId }) => ({ path: '/srv/found/synced', branch: 'develop', machineId }),
    },
  ],
  'sync:repos.remove': [
    {
      name: 'a root added through sync',
      input: ({ machineId }) => ({ path: '/srv/found/synced', machineId }),
    },
    { name: 'a root that is not there', input: () => ({ path: '/srv/absent-sync' }) },
  ],
  // A session's status and what a link names, from rows (POD-8162): the fixture session, its
  // short prefix, and one that is not there.
  'trpc:sessions.status': [
    { name: 'a running session', input: ({ sessionId }) => ({ ref: sessionId }) },
    { name: 'a session that does not exist', input: () => ({ ref: ABSENT_SESSION }) },
  ],
  'trpc:sessions.resolve': [
    { name: 'a full id', input: ({ sessionId }) => ({ identifier: sessionId }) },
    {
      name: 'a prefix both sessions share (ambiguous)',
      input: () => ({ identifier: 'sess-api-alone-' }),
    },
    { name: 'a session that does not exist', input: () => ({ identifier: ABSENT_SESSION }) },
  ],
  // The issue reads that read its sessions, from rows (POD-8162).
  'trpc:issues.get': [{ name: 'the fixture issue', input: ({ issueId }) => ({ id: issueId }) }],
  'trpc:issues.deck': [{ name: 'the fixture issue', input: ({ issueId }) => ({ id: issueId }) }],
  'trpc:issues.tree': [{ name: 'the fixture issue', input: ({ issueId }) => ({ id: issueId }) }],
  'trpc:issues.epicStatus': [
    { name: 'the fixture issue', input: ({ issueId }) => ({ id: issueId }) },
  ],
  'trpc:issues.markRead': [
    {
      name: 'the fixture issue',
      input: ({ issueId }) => ({ id: issueId, mutationId: 'mut_api_alone_issue_read' }),
    },
  ],
  // A person's mail, its policy reading machine ownership from rows (POD-8162): the inbox, of
  // every issue and of the fixture issue; the ledger of the issue and of the session; a message
  // that is not there, shown, asked after and dismissed, and its notice.
  'trpc:messages.inbox': [
    { name: 'every issue', input: () => ({}) },
    { name: 'the fixture issue', input: ({ issueId }) => ({ issue: issueId }) },
  ],
  'trpc:messages.ledger': [
    { name: 'the fixture issue', input: ({ issueId }) => ({ issueId }) },
    { name: 'the fixture session', input: ({ sessionId }) => ({ sessionId, limit: 10 }) },
  ],
  'trpc:messages.show': [
    { name: 'a message that is not there', input: () => ({ id: 'msg_api_alone_absent' }) },
  ],
  'trpc:messages.status': [
    { name: 'a message that is not there', input: () => ({ id: 'msg_api_alone_absent' }) },
  ],
  'trpc:messages.dismiss': [
    { name: 'a message that is not there', input: () => ({ id: 'msg_api_alone_absent' }) },
  ],
  'trpc:messages.dismissNotice': [
    { name: 'a notice that is not there', input: () => ({ id: 'msg_api_alone_absent' }) },
  ],
  // A person's notices: one that is not there, and all of them.
  'sync:notices.markRead': [
    { name: 'a notice that is not there', input: () => ({ id: 'ntc_api_alone_absent' }) },
  ],
  'sync:notices.markAllRead': [{ name: 'every notice', input: () => ({}) }],
  // THE SESSION COMMANDS CREATED FROM ROWS (POD-8161): each writes rows and a record or a
  // machine command in its request, and the machine process runs what it wrote. The fixture
  // daemon runs session.run through a fake PTY bind and first output (POD-8376).
  'trpc:sessions.create': [
    {
      // Outside a repository: in one, the start files a draft task whose id each world mints,
      // which every later issue read would show.
      name: 'an agent on the machine, outside a repository',
      starts: 1,
      input: ({ machineId }) => ({
        agentKind: 'claude-code',
        cwd: '/srv/scratch',
        machineId,
        mutationId: 'mut_api_alone_session_create',
      }),
    },
  ],
  'trpc:sessions.resume': [
    {
      name: 'a conversation on the machine, outside a repository',
      starts: 1,
      input: ({ machineId }) => ({
        agentKind: 'claude-code',
        cwd: '/srv/scratch',
        resume: { kind: 'session-id', value: 'conv-api-alone-resumed' },
        conversationId: 'conv-api-alone-resumed',
        machineId,
        mutationId: 'mut_api_alone_session_resume_live',
      }),
    },
    {
      name: 'a conversation on a machine that is not there',
      input: () => ({
        agentKind: 'claude-code',
        cwd: '/srv/repo',
        resume: { kind: 'session-id', value: 'conv-api-alone-absent' },
        conversationId: 'conv-api-alone-absent',
        machineId: 'mach-api-alone-absent',
        mutationId: 'mut_api_alone_session_resume',
      }),
    },
  ],
  'trpc:sessions.continue': [
    { name: 'a running agent whose turn did not error', input: ({ sessionId }) => ({ sessionId }) },
    {
      name: 'an errored running agent',
      input: ({ erroredAgentId }) => ({ sessionId: erroredAgentId }),
    },
    {
      name: 'an errored running shell',
      input: ({ erroredShellId }) => ({ sessionId: erroredShellId }),
    },
    {
      name: 'an errored parked shell',
      input: ({ parkedShellId }) => ({ sessionId: parkedShellId }),
    },
    { name: 'a session that does not exist', input: () => ({ sessionId: ABSENT_SESSION }) },
  ],
  'trpc:sessions.switchCredential': [
    {
      name: "to the harness's own login it already runs on",
      input: ({ sessionId }) => ({ sessionId, credentialId: null, whenBusy: 'wait' }),
    },
    {
      name: 'a session that does not exist',
      input: () => ({ sessionId: ABSENT_SESSION, credentialId: null, whenBusy: 'wait' }),
    },
  ],
  'trpc:sessions.uploadImage': [
    {
      name: "an agent session's file, held on the server",
      input: ({ sessionId }) => ({
        sessionId,
        filename: 'shot.png',
        mimeType: 'image/png',
        dataBase64: Buffer.from('api-alone image').toString('base64'),
      }),
    },
    {
      name: "a new task's file, held for its create",
      input: () => ({
        sessionId: ABSENT_SESSION,
        filename: 'draft.png',
        mimeType: 'image/png',
        dataBase64: Buffer.from('api-alone draft').toString('base64'),
        pending: true,
      }),
    },
  ],
  'trpc:sessions.answerAskUserQuestion': [
    {
      name: 'a session that does not exist',
      input: () => ({ sessionId: ABSENT_SESSION, skip: true }),
    },
  ],
  'trpc:shells.forWorktree': [
    {
      name: "the dock's shell of a worktree, on the machine",
      starts: 1,
      input: ({ machineId }) => ({ worktreePath: '/srv/repo', machineId }),
    },
    {
      name: 'a machine that is not there',
      input: () => ({ worktreePath: '/srv/repo', machineId: 'mach-api-alone-absent' }),
    },
  ],
  // The person's Concertmaster writes, on rows (POD-8161). The fixture turns the feature on for
  // its Concertmaster (POD-8408), so marking any other session would change what later cases
  // read: the case marks that Concertmaster again.
  'sync:concertmaster.assign': [
    {
      name: 'a session that is a Concertmaster already',
      input: ({ concertmasterId }) => ({ sessionId: concertmasterId, on: true }),
    },
    {
      name: 'a session that does not exist',
      input: () => ({ sessionId: ABSENT_SESSION, on: true }),
    },
  ],
  // An issue's stop is an effect record, created on rows now that the kinds are data (POD-8161);
  // its run stops the issue's session by row (POD-8156).
  'trpc:issues.stop': [byId('stop', 'issue_stop')],
  // THE STARTS (POD-8364). Each start mints its session, issue and record ids, each world its
  // own; the harness names them by creation order, so a later read compares them too. A start
  // that answers before its record ran is compared after M (and C) ran it.
  'trpc:issues.start': [
    { ...byId('start', 'start'), starts: 1, expect: issueLaunch(true) },
    // Started already: the projection, nothing spawned again.
    { ...byId('start', 'start_again'), starts: 0 },
    { ...byId('startProposed', 'start_proposed'), starts: 1 },
    { name: 'a task that does not exist', input: () => ({ id: ABSENT_ISSUE }) },
  ],
  'trpc:issues.addSession': [
    { ...byId('start', 'add_session'), starts: 1, expect: issueLaunch(false) },
    byId('unstarted', 'add_session_unstarted'),
  ],
  'trpc:issues.addShell': [
    { ...byId('start', 'add_shell'), starts: 1 },
    byId('unstarted', 'add_shell_unstarted'),
  ],
  // Podium's own model call, run on M (POD-8161 acceptance 5b): a task with no worktree answers
  // its projection; the started one asks its machine for git status and log first.
  'trpc:issues.refreshAssistant': [
    byId('assistant', 'assistant'),
    byId('start', 'assistant_started'),
  ],
  'trpc:issues.create': throughRoute(ISSUE_CREATES, 'issue_create'),
  // The direct row command refuses startNow: a synced start uses an issue.start effect.
  'sync:issues.create': ISSUE_CREATES.map(
    (which): ApiAloneCase => ({
      ...which,
      starts: 0,
      expect:
        which.starts === 1
          ? ({ answer }) => {
              const data = (
                answer.body as {
                  result?: {
                    data?: { outcome?: string; refusal?: { kind: string; message: string } }
                  }
                }
              ).result?.data
              return answer.status === 200 &&
                data?.outcome === 'rejected' &&
                data.refusal?.kind === 'invalid' &&
                data.refusal.message ===
                  'Start a new task with its agent through an issue.start effect record.'
                ? []
                : [`the row command did not require a start record: ${JSON.stringify(answer)}`]
            }
          : undefined,
    }),
  ),
  // A message to an agent, from its row (POD-8372, POD-8383): a running agent's turn is a queued
  // row and its delivery; a parked agent's wakes it with a run, which goes live on the machine.
  'trpc:messages.send': [
    {
      name: 'to a running agent',
      input: ({ mailAgentId }) => ({ to: mailAgentId, body: 'api-alone to a running agent' }),
      expect: ({ answer, added }) => sentTo(answer, added, 'session.deliver'),
    },
    {
      name: 'to a parked agent, which it wakes',
      starts: 1,
      input: ({ parkedAgentId }) => ({
        to: parkedAgentId,
        body: 'api-alone to a parked agent',
        lifecycle: 'wake',
      }),
      expect: ({ answer, added }) => sentTo(answer, added, 'session.run'),
    },
    {
      // No conversation to resume: the wake spawns a fresh agent on its task in its place, a
      // `session.launch` record on rows that names the message (POD-8388). The machine process
      // runs it, and the message is the new agent's first turn.
      name: 'to a parked agent with no conversation, which spawns one in its place',
      starts: 1,
      input: ({ unresumableAgentId }) => ({
        to: unresumableAgentId,
        body: 'api-alone to an agent with nothing to resume',
        lifecycle: 'wake',
      }),
      expect: ({ answer, added }) => {
        const data = (
          answer.body as {
            result?: {
              data?: { id?: unknown; ok?: boolean; queued?: boolean; disposition?: unknown }
            }
          } | null
        )?.result?.data
        const launches = (added.effects ?? [])
          .map((row) => JSON.parse(row) as Record<string, unknown>)
          .filter((row) => row.kind === 'session.launch')
        // Text on SQLite, a JSON value on Postgres.
        const input = launches[0]?.input_json
        const woke = (
          (typeof input === 'string' ? JSON.parse(input) : input) as {
            spawnAgent?: { wakeMessageId?: unknown }
          } | null
        )?.spawnAgent?.wakeMessageId
        return [
          // A rebuilt receipt can still say held while the machine runs the queued launch.
          // Its concrete launch, first-turn message and observed start prove the wake.
          ...(answer.status === 200 &&
          data?.ok === true &&
          data.queued === true &&
          (data.disposition === 'spawning' || data.disposition === 'held')
            ? []
            : [`the send did not accept the queued wake: ${JSON.stringify(answer.body)}`]),
          ...(launches.length === 1 && typeof woke === 'string' && woke === data?.id
            ? []
            : [`expected one launch naming the message, got ${JSON.stringify(launches)}`]),
          ...((added.queued_messages ?? []).length === 1
            ? []
            : [
                `expected the message queued for the new agent, got ${JSON.stringify(added.queued_messages ?? [])}`,
              ]),
        ]
      },
    },
    {
      // Typed into its terminal by the machine's `session.deliver`; whether a menu holds it is
      // the machine's to answer then.
      name: 'to a running shell',
      input: ({ mailShellId }) => ({ to: mailShellId, body: 'echo api-alone' }),
      expect: ({ answer, added }) => sentTo(answer, added, 'session.deliver'),
    },
    {
      name: 'to a parked shell, which it wakes',
      starts: 1,
      input: ({ parkedMailShellId }) => ({
        to: parkedMailShellId,
        body: 'echo api-alone parked',
        lifecycle: 'wake',
      }),
      expect: ({ answer, added }) => sentTo(answer, added, 'session.run'),
    },
  ],
  // A queued message taken back, from its rows (POD-8408): withdrawn here while no machine has
  // had its row, else a `session.retract` asks the machine, whose end settles it.
  'trpc:messages.cancel': [
    {
      name: 'a message no machine has had: withdrawn here',
      input: ({ queuedMessageId }) => ({ id: queuedMessageId }),
      // The answer is the stamped request (a unit of work); the withdrawal follows its commit,
      // so the saved message shows it.
      expect: ({ answer, added }) => {
        const id = (answer.body as { result?: { data?: { id?: unknown } } } | null)?.result?.data
          ?.id
        const cancelled = (added.messages ?? []).some(
          (row) => typeof id === 'string' && row.includes(id) && row.includes('"cancelled"'),
        )
        return [
          ...(answer.status === 200 && cancelled
            ? []
            : [`the message was not cancelled: ${answer.status} ${JSON.stringify(answer.body)}`]),
          ...(retractsAdded(added) === 0 ? [] : ['a withdrawal here asked the machine']),
        ]
      },
    },
    {
      name: "a message whose row the machine holds: the machine's retract",
      input: ({ heldMessageId }) => ({ id: heldMessageId }),
      expect: ({ answer, added }) => [
        ...(answer.status === 200
          ? []
          : [`the cancel failed: ${answer.status} ${JSON.stringify(answer.body)}`]),
        ...(retractsAdded(added) === 1
          ? []
          : [`expected one session.retract, got ${retractsAdded(added)}`]),
      ],
    },
  ],
  // An agent's spawn is a launch record on rows (POD-8161); the mail gate reads machine
  // ownership from rows (POD-8162).
  'trpc:messages.spawnAgent': [
    {
      name: 'onto a task, its harness named',
      starts: 1,
      input: ({ issues }) => ({ issue: issues.spawn, prompt: 'x', harness: 'claude-code' }),
    },
    {
      // The stored `auto` is no pick: the coding role's default runs (POD-8373; before, the
      // record's input failed to parse `agentKind: 'auto'`, a 500). It must reach a running
      // claude-code session, rather than agree on a later shared refusal (POD-8376).
      name: "onto a task whose agent is auto, no harness: the coding role's default",
      starts: 1,
      input: ({ issues }) => ({ issue: issues.spawnAuto, prompt: 'x' }),
      expect: ({ answer, added }) => {
        const data = (answer.body as { result?: { data?: { ok?: unknown } } } | null)?.result?.data
        const launches = (added.effects ?? [])
          .map((row) => JSON.parse(row) as Record<string, unknown>)
          .filter((row) => row.kind === 'session.launch')
        const launch = launches[0]
        // Text on SQLite, a JSON value on Postgres.
        const input = launch?.input_json
        const picked = (
          (typeof input === 'string' ? JSON.parse(input) : input) as { agentKind?: unknown } | null
        )?.agentKind
        return [
          ...(answer.status === 200 && data?.ok === true
            ? []
            : [`the spawn did not succeed: ${answer.status} ${JSON.stringify(answer.body)}`]),
          ...(launches.length === 1 &&
          picked === undefined &&
          Number(launch?.attempts) === 1 &&
          launch?.status === 'succeeded' &&
          (added.sessions ?? []).some((text) => {
            const session = JSON.parse(text)
            return session.agent_kind === 'claude-code' && session.status === 'live'
          })
            ? []
            : [
                `the spawn's launch did not run once to the role default, claude-code: ${JSON.stringify(launches)}`,
              ]),
        ]
      },
    },
    {
      name: 'onto a new task',
      starts: 1,
      input: () => ({
        newTitle: 'api-alone spawned task',
        repo: '/srv/repo',
        prompt: 'x',
        harness: 'claude-code',
      }),
    },
    {
      name: 'a task that does not exist',
      input: () => ({ issue: ABSENT_ISSUE, prompt: 'x', harness: 'claude-code' }),
    },
  ],
  // Provisioning through the harness's control plane, which answers with the request it got.
  'trpc:cloud.createAgent': [
    { name: 'a new agent of a repository', input: () => ({ ...CLOUD_AGENT }) },
    {
      name: 'seeded from a session, built from its row',
      input: ({ movableSessionId }) => ({
        ...CLOUD_AGENT,
        sourceSession: { sessionId: movableSessionId, agent: 'claude-code' },
      }),
    },
    {
      name: "a session's stated folder that is not its row's",
      input: ({ movableSessionId }) => ({
        ...CLOUD_AGENT,
        sourceSession: { sessionId: movableSessionId, agent: 'claude-code', cwd: '/elsewhere' },
      }),
    },
    {
      name: 'seeded from a session that does not exist',
      input: () => ({
        ...CLOUD_AGENT,
        sourceSession: { sessionId: ABSENT_SESSION, agent: 'claude-code' },
      }),
    },
  ],
  // An operation's rows in any process (POD-8127): a missing one is answered from the rows; a
  // start is a record the machine process runs (the update kind, its ports, its refusal).
  'trpc:operations.cancel': [
    { name: 'an operation that is not there', input: () => ({ id: ABSENT_OPERATION }) },
  ],
  'trpc:operations.action': [
    {
      name: 'an operation that is not there',
      input: () => ({ id: ABSENT_OPERATION, actionId: 'retry' }),
    },
  ],
  'trpc:operations.settleAsk': [
    {
      name: 'an operation that is not there',
      input: () => ({ id: ABSENT_OPERATION, actionId: 'ask' }),
    },
  ],
  'trpc:updates.start': [{ name: 'an update of this server', input: () => undefined }],
  'trpc:updates.retry': [
    { name: 'an update that is not on record', input: () => ({ id: ABSENT_OPERATION }) },
  ],
  'trpc:cloud.wake': [
    { name: "the workspace's runtime", input: () => ({ id: API_ALONE_WAKE_RUNTIME }) },
    { name: 'a runtime that does not exist', input: () => ({ id: 'rt-absent' }) },
  ],
  'trpc:cloud.moveSession': [
    {
      name: 'a copy, the local session kept',
      input: ({ movableSessionId }) => ({ sessionId: movableSessionId, repo: CLOUD_AGENT.repo }),
    },
    {
      // The local hibernate is the person's wish, by row (POD-8158), after the runtime exists.
      name: 'moved, the local session hibernated',
      input: ({ movableSessionId }) => ({
        sessionId: movableSessionId,
        repo: CLOUD_AGENT.repo,
        hibernateLocal: true,
      }),
    },
    {
      name: 'a session with no conversation to resume',
      input: ({ sessionId }) => ({ sessionId, repo: CLOUD_AGENT.repo }),
    },
    {
      name: 'a session that does not exist',
      input: () => ({ sessionId: ABSENT_SESSION, repo: CLOUD_AGENT.repo }),
    },
  ],
}
