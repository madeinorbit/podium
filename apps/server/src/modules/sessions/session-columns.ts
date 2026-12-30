/**
 * WHO WRITES WHICH COLUMN OF A SESSION ROW (POD-8153; design POD-8105 2.4 to 2.8).
 *
 * A session's row is written column by column, never whole. A request (any api process, with
 * no session object in memory) and the machine process (which holds the workspace's running
 * sessions) both write it, at the same time, through different statements; neither may put
 * back a column the other changed. So every column has one owner, kept here:
 *
 *  - `request`: what a person or an agent decides through a request (a name, the archive mark,
 *    the issue, the lifecycle wish). Written by `SessionRows` (`session-rows.ts`). The machine
 *    process never names one in a statement: its writes drop them (`repository.ts`).
 *  - `machine`: what the machine and its daemon report (status, agent state, activity, the
 *    driver, the agent's title). Written by the machine process's session writes
 *    (`SessionRepository.persistDraftsUnlocked`). A request never names one, except in the
 *    statements of {@link REQUEST_STATEMENT_EXCEPTIONS}.
 *  - `both`: written from both sides, each statement with the condition in
 *    {@link BOTH_COLUMN_CONDITIONS} inside it.
 *  - `creation`: written once, by the insert that creates the row.
 *  - `tombstone`: written by the statements that delete and restore a session.
 *
 * THE RULE. A decision that must not be wrong is made in the statement (its WHERE) or re-reads
 * the row in its transaction. A cached request-owned field (the machine process's resident
 * object, installed by `SessionFollower`) may only be shown, never decided on.
 *
 * A NEW COLUMN is one line in {@link SESSION_COLUMN_OWNER} (the type fails until it has one)
 * and, when a request writes it, one `SessionRows` method.
 */

import type { sessions } from '../../migrations/schema'

/** A column of the `sessions` table, by its schema key. */
export type SessionsColumn = Exclude<keyof typeof sessions.$inferSelect, 'workspaceId'>

export type SessionColumnOwner = 'request' | 'machine' | 'both' | 'creation' | 'tombstone'

/** Every column of `sessions` and who writes it. A column without an owner does not compile. */
export const SESSION_COLUMN_OWNER = {
  // creation
  id: 'creation',
  ownerUserId: 'creation',
  agentKind: 'creation',
  model: 'creation',
  effort: 'creation',
  accountId: 'creation',
  loginHarness: 'creation',
  originKind: 'creation',
  conversationId: 'creation',
  durableLabel: 'creation',
  createdAt: 'creation',
  spawnedBy: 'creation',
  workflowRunId: 'creation',
  workflowStepId: 'creation',
  agentProfileId: 'creation',
  delegation: 'creation',
  createdByActorKind: 'creation',
  createdByActorId: 'creation',
  createdByOnBehalfOf: 'creation',
  // request
  name: 'request',
  nameSource: 'request',
  archived: 'request',
  workState: 'request',
  concertmaster: 'request',
  issueId: 'request',
  desired: 'request',
  desiredForce: 'request',
  revision: 'request',
  desiredByUser: 'request',
  desiredByAgent: 'request',
  // machine
  status: 'machine',
  exitCode: 'machine',
  spawnFailure: 'machine',
  asksUser: 'machine',
  hasTranscript: 'machine',
  // What became of the history from before the item store (POD-9060): the machine role writes
  // the daemon's report, for a session of that machine.
  historyState: 'machine',
  historyProblem: 'machine',
  // Written by the repository with every stop and start, whoever asks for it (POD-9451).
  finalActivityAt: 'machine',
  finalTurnFinishedAt: 'machine',
  finalStateJson: 'machine',
  startsWithPrompt: 'machine',
  agentColor: 'machine',
  observedModel: 'machine',
  observedEffort: 'machine',
  observedMode: 'machine',
  launchPostureJson: 'machine',
  effectiveAuth: 'machine',
  credentialMismatch: 'machine',
  boundDriverId: 'machine',
  boundDriverCapabilities: 'machine',
  selectedDriverId: 'machine',
  requestedDriverId: 'machine',
  requestedModel: 'machine',
  requestedEffort: 'machine',
  resumeKind: 'machine',
  resumeValue: 'machine',
  conversationBinding: 'machine',
  stoppedAt: 'machine',
  stopReason: 'machine',
  oomKilledAt: 'machine',
  terminalCols: 'machine',
  terminalRows: 'machine',
  lastResumedAt: 'machine',
  observedRevision: 'machine',
  lifecycleFailure: 'machine',
  title: 'machine',
  titleLocked: 'machine',
  // both
  machineId: 'both',
  cwd: 'both',
  handoffTargetMachineId: 'both',
  credentialId: 'both',
  refIssueId: 'both',
  refLetter: 'both',
  refDraft: 'both',
  stoppingJson: 'both',
  startWaitsOn: 'both',
  startRunJson: 'both',
  pendingConversationMoveJson: 'both',
  adoptMoveId: 'both',
  // Retired (POD-9453): read and written by nothing of this build, but for the NOT NULL
  // `last_active_at` of a new row.
  agentStateJson: 'machine',
  agentStateLive: 'machine',
  lastActiveAt: 'machine',
  workingMsTotal: 'machine',
  // tombstone
  deletedAt: 'tombstone',
  deletedByIssueId: 'tombstone',
  deletionSource: 'tombstone',
} as const satisfies Record<SessionsColumn, SessionColumnOwner>

/** The columns of one owner. */
export function columnsOwnedBy(owner: SessionColumnOwner): readonly SessionsColumn[] {
  return (Object.keys(SESSION_COLUMN_OWNER) as SessionsColumn[]).filter(
    (column) => SESSION_COLUMN_OWNER[column] === owner,
  )
}

/**
 * THE CONDITION EACH `both` COLUMN CARRIES, per side. The machine side's are applied by
 * `SessionRepository` to every write of the column (compare-and-set against what the object
 * last committed, or the machine it believes it is on); a `condition-failed` answer installs
 * the row's value into the object and its committed baseline.
 */
export const BOTH_COLUMN_CONDITIONS: Record<
  BothColumn,
  { readonly request: string; readonly machine: string }
> = {
  machineId: {
    request:
      'written at insert; moved only by the hand-off end handler WHERE machine_id = <source>',
    machine: 'WHERE machine_id = <the machine the object is on>',
  },
  cwd: {
    request:
      'the issue start restamps running sessions WHERE machine_id = <the machine it read in its transaction>',
    machine:
      'WHERE machine_id = <the reporting machine>: a late report from a hand-off source fails',
  },
  handoffTargetMachineId: {
    request: 'set WHERE handoff_target_machine_id IS NULL',
    machine: 'cleared or set WHERE handoff_target_machine_id = <the value the object holds>',
  },
  credentialId: {
    request: 'the credential switch: no condition',
    machine: 'WHERE credential_id = <the value the object holds> (the first credential: IS NULL)',
  },
  refIssueId: {
    request: 'the allocation: WHERE ref_issue_id IS NULL AND ref_draft IS NULL',
    machine: 'the same allocation statement (`SessionRows.allocateRef`)',
  },
  refLetter: {
    request: 'with ref_issue_id, in the allocation',
    machine: 'with ref_issue_id, in the allocation',
  },
  refDraft: {
    request: 'the allocation: WHERE ref_issue_id IS NULL AND ref_draft IS NULL',
    machine: 'the same allocation statement',
  },
  stoppingJson: {
    request:
      'the open access stop, written in the transaction that saves its command; never in the object',
    machine: 'cleared in the transaction that ends the command, after re-reading that it names it',
  },
  startWaitsOn: {
    request:
      'written with the row by the start that creates its clone; a later step WHERE start_waits_on IS NULL; a stop or delete WHERE start_waits_on = <the command it cancels>',
    machine:
      'cleared by the end handler of the command it names, WHERE start_waits_on = <that command>; never in the object',
  },
  startRunJson: {
    request: 'written with start_waits_on, in the same statement',
    machine: 'cleared with start_waits_on, in the same statement; never in the object',
  },
  pendingConversationMoveJson: {
    request:
      'the credential switch (`SessionRows.switchCredential`, with the credential): WHERE it still holds the value read in the same transaction; never in the object',
    machine:
      "cleared, or moved on to the account the run placed the conversation for, by a succeeded `session.run`'s end WHERE it still holds what that end read; never in the object",
  },
  adoptMoveId: {
    request:
      'written by the end of a move whose target kept the session (`target-kept`), with the re-home, WHERE machine_id = <the source>; never in the object',
    machine:
      "cleared by a succeeded `session.run`'s end WHERE adopt_move_id = <the move the run carried>; never in the object",
  },
}

/** The `both` columns. */
export type BothColumn = {
  [K in SessionsColumn]: (typeof SESSION_COLUMN_OWNER)[K] extends 'both' ? K : never
}[SessionsColumn]

/**
 * THE NAMED EXCEPTIONS (design 2.5, fact 5 of POD-8153). A request may write a machine-owned
 * column only in the statement that tombstones the row, or on a row already tombstoned; the
 * condition names `deleted_at` (or `deleted_by_issue_id`, set only on a tombstone). Each entry
 * is a prepared statement of `store/sessions.ts`, by its constant's name, with the
 * machine-owned columns it may set. Any other request statement that names a machine-owned
 * column fails `session-columns.test.ts`.
 */
export const REQUEST_STATEMENT_EXCEPTIONS: Readonly<
  Record<
    string,
    {
      readonly columns: readonly SessionsColumn[]
      readonly condition: string
      readonly why: string
    }
  >
> = {
  restoreSessionsOfIssue: {
    columns: ['status', 'exitCode'],
    condition: 'deleted_by_issue_id = ?: only rows an issue deletion tombstoned',
    why: 'a restored tombstone comes back as honestly exited: its runtime was killed',
  },
}

/**
 * THE STATEMENTS OF `store/sessions.ts` THAT ARE THE MACHINE SIDE'S, not a request's: they may
 * name machine-owned columns. `updateSessionColumns` is the column write every side uses; its
 * callers are held to the table at runtime (`SessionRepository`) and by `SessionRows`'s scan.
 */
export const MACHINE_SIDE_STATEMENTS: ReadonlySet<string> = new Set(['updateSessionColumns'])

/** One UPDATE of `sessions` found in a source file, by the constant it is prepared in. */
export interface SessionUpdateStatement {
  readonly name: string
  readonly columns: readonly string[]
}

/**
 * Every `.update(t.sessions)` statement of a source file with the keys its `.set({ … })`
 * names. A statement is attributed to the nearest top-level `const <name>` above it. The keys are read
 * from the object literal's top level (`key:` or a shorthand `key,`).
 */
export function sessionUpdateStatements(source: string): SessionUpdateStatement[] {
  const out: SessionUpdateStatement[] = []
  const update = /\.update\(t\.sessions\)/g
  for (let match = update.exec(source); match !== null; match = update.exec(source)) {
    const before = source.slice(0, match.index)
    const names = [...before.matchAll(/^(?:export\s+)?(?:const|function)\s+([A-Za-z0-9_]+)/gm)]
    const name = names.at(-1)?.[1] ?? '<unnamed>'
    const setAt = source.indexOf('.set(', match.index)
    const columns: string[] = []
    if (setAt >= 0) {
      const open = source.indexOf('(', setAt) + 1
      let depth = 1
      let end = open
      while (end < source.length && depth > 0) {
        const char = source[end]
        if (char === '(' || char === '{' || char === '[') depth++
        else if (char === ')' || char === '}' || char === ']') depth--
        end++
      }
      const body = source.slice(open, end - 1).trim()
      if (body.startsWith('{')) {
        for (const segment of topLevelSegments(body.slice(1, -1))) {
          const colon = topLevelIndexOf(segment, ':')
          const key = (colon < 0 ? segment : segment.slice(0, colon)).trim()
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) columns.push(key)
        }
      } else {
        columns.push('<computed>')
      }
    }
    out.push({ name, columns })
  }
  return out
}

/** `text` split on its commas outside brackets, parentheses and template literals. */
function topLevelSegments(text: string): string[] {
  const segments: string[] = []
  let depth = 0
  let inTemplate = false
  let current = ''
  for (const char of text) {
    if (char === '`') inTemplate = !inTemplate
    else if (!inTemplate && '{(['.includes(char)) depth++
    else if (!inTemplate && '})]'.includes(char)) depth--
    if (char === ',' && depth === 0 && !inTemplate) {
      segments.push(current)
      current = ''
    } else current += char
  }
  if (current.trim() !== '') segments.push(current)
  return segments
}

/** The first `needle` of `text` outside brackets, parentheses and template literals, or -1. */
function topLevelIndexOf(text: string, needle: string): number {
  let depth = 0
  let inTemplate = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index] as string
    if (char === '`') inTemplate = !inTemplate
    else if (!inTemplate && '{(['.includes(char)) depth++
    else if (!inTemplate && '})]'.includes(char)) depth--
    else if (char === needle && depth === 0 && !inTemplate) return index
  }
  return -1
}

/**
 * The request statements of `source` that name a machine-owned column outside the named
 * exceptions, as `name: column` lines. Empty is the rule held.
 */
export function requestStatementViolations(
  source: string,
  exceptions: typeof REQUEST_STATEMENT_EXCEPTIONS = REQUEST_STATEMENT_EXCEPTIONS,
): string[] {
  const violations: string[] = []
  for (const statement of sessionUpdateStatements(source)) {
    if (MACHINE_SIDE_STATEMENTS.has(statement.name)) continue
    const allowed = new Set<string>(exceptions[statement.name]?.columns ?? [])
    for (const column of statement.columns) {
      const owner = (SESSION_COLUMN_OWNER as Record<string, SessionColumnOwner | undefined>)[column]
      if (owner === undefined) violations.push(`${statement.name}: ${column} (not a column)`)
      else if (owner === 'machine' && !allowed.has(column))
        violations.push(`${statement.name}: ${column}`)
    }
  }
  return violations
}
