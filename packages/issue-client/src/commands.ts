import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { ISSUE_LISTING_LIMIT_DEFAULT, ISSUE_LISTING_LIMIT_MAX } from '@podium/commands'
import {
  CLOUD_PLACE,
  cloudPlaceFromFlags,
  HOST_REPOS,
  ISSUE_TYPES,
  type IssueDeck,
  type IssueId,
  type IssueLabelWire,
  type IssueReport,
  type IssueShowWire,
  type IssueTreeNode,
  type IssueTreeSession,
  isIssueStage,
  issueStatusLabel,
  issueStatusOf,
  machineByRef,
  machineRejectionMessage,
  machinesFor,
  type NameableMachine,
  pinRowId,
  RETIRED_ISSUE_TYPES,
  type SelectableMachine,
  type SessionId,
  structuralEligibility,
  subscriptionRowIdOf,
  type UserId,
} from '@podium/model'
import {
  bareSelfRefCount,
  ISSUE_EVENTS_DEFAULT_LIMIT,
  ISSUE_TREE_DEFAULT_MAX_DEPTH,
  ISSUE_TREE_DEFAULT_MAX_NODES,
  issueDisplayRef,
  type SyncSubmitTransport,
  selfRefNudge,
  submitNow,
  TITLE_RULE_TERSE,
} from '@podium/protocol'
import { z } from 'zod'
import {
  artifactFromText,
  type IssueCommandEnvironment,
  uploadArtifact,
} from './artifact-upload.js'
import type { IssueTrpc } from './client.js'
import {
  type CommandStatusClient,
  EXIT_NOT_ENDED,
  EXIT_USAGE,
  removeWorktree,
  startOutcome,
  waitSecondsOf,
} from './command-status.js'
import { renderIssueDeck } from './deck.js'
import { newMessageId, repeatUntilAnswered } from './send-once.js'

/**
 * THE `podium issue` COMMAND TABLE — A RENDERING LAYER OVER THE SHARED CONTRACTS.
 *
 * The same table backs two surfaces: the CLI renders it as verbs and help text, and
 * `apps/server/src/issue-mcp.ts` derives its MCP tool list from it. They are therefore
 * ONE exposure decision, not two, and the contracts say so — 59 of the 68 issue
 * commands declare `cli` and `mcp`; the other nine are web-UI-only.
 *
 * ## What POD-311 made shared, and what stays presentation
 *
 * SHARED: the command-name universe. `IssueTrpc['issues']` is keyed by
 * `@podium/commands`'s `ISSUE_COMMAND_NAMES`, which is now `Object.keys(
 * ISSUE_CONTRACTS)` rather than a hand-typed array in `@podium/protocol`. A verb
 * cannot call a proc that has no contract, and the check runs in both directions:
 * `commands.drift.test.ts` fails if this table reaches a proc whose contract does
 * not declare `cli`, AND if a contract declares `cli` that no verb reaches.
 * `apps/server/src/modules/issues/cli-surface.runtime.test.ts` then drives this table
 * against a REAL dispatcher, because a source scan cannot tell a wired surface from a
 * dead one.
 *
 * PRESENTATION, DELIBERATELY NOT SHARED: the `args` schemas below. They are not a
 * second declaration of a command's input — they are a different schema doing a
 * different job. They parse ARGV: `idArg` accepts a bare number so `show 10` works,
 * `cliBool` accepts `--claim`, `--claim true` and `--claim=false`, `label` takes a
 * comma string it splits before calling `setLabels` with an array. Deriving these from the wire input would either lose those
 * affordances or push argv coercion into the contract, where it does not belong. The
 * contract decides WHAT MAY BE CALLED; this table decides HOW A HUMAN TYPES IT.
 */

/** What a command returns: `text` is the human rendering; `data` is the structured
 *  payload (the tRPC result) that `--json` and MCP structured output serialize. */
export interface IssueCommandResult {
  text: string
  data?: unknown
  /** The process exit code when it is not 0 for a command that ran (POD-8015: a machine
   *  command that failed is 1, one that had not ended when the wait ran out is 75). */
  exitCode?: number
}

export interface IssueCommand {
  name: string
  summary: string
  args: z.ZodType
  /** Positional argv words mapped to these arg keys in order (flags still win),
   *  so `podium issue start 10` ≡ `podium issue start --id 10`. */
  positionals?: string[]
  /** Variadic tail: positionals beyond `positionals` join (comma-separated) into this
   *  arg key, so `show 1 2 3` ≡ `show 1 --ids 2,3`. An explicit flag wins. */
  restKey?: string
  /** The exit code of a usage error (an argument that does not parse); default 1. */
  usageExitCode?: number
  run(
    client: IssueTrpc,
    args: Record<string, unknown>,
    environment?: IssueCommandEnvironment,
  ): Promise<IssueCommandResult>
}

const repoArg = { repoPath: z.string() }
const optRepo = { repoPath: z.string().optional() }
/** `--assignee me|all|<member>` (POD-6296): resolved by the server. */
const assigneeArg = { assignee: z.string().min(1).optional() }
const ASSIGNEE_HELP =
  '--assignee me|all|<member id, email or name> narrows to one accountable person'

/** Issue references accept the internal `iss_…` id, the prefixed display id create
 *  prints (`POD-10`), or a bare/`#` seq (`10` / `#10`); MCP callers may pass the seq
 *  as a number. Resolution happens server-side (IssueService.resolveRef). */
const idArg = z.union([z.string(), z.number()]).transform((v) => String(v))

/** Boolean flag that also accepts an explicit value: `--claim`, `--claim true`,
 *  `--claim=false` (a bare flag parses to `true`; values arrive as strings). */
const cliBool = z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')])

/**
 * `--machine <name | id | cloud>` with the cloud's own options, as the issue commands take it
 * (docs/design/cloud-sandboxes.md 3.2). Nothing said: no fields.
 */
async function placeFromFlags(
  c: IssueTrpc,
  flags: Parameters<typeof cloudPlaceFromFlags>[0],
): Promise<Record<string, unknown>> {
  const cloud = cloudPlaceFromFlags(flags)
  if (cloud) return { machineId: CLOUD_PLACE, cloud }
  return flags.machine ? { machineId: await machineIdForRef(c, flags.machine as string) } : {}
}

/**
 * `--machine <name|id>` → the machine id the issue contracts take (POD-1386 / POD-1424).
 *
 * A human names a machine; `issues.machine_id` stores an id. Resolution goes
 * through `machineByRef` (@podium/model) — the SAME exact-match rule
 * `podium machine show` and `podium session handoff --to` use — so no two
 * surfaces can come to disagree about which host a name means. It is exact by
 * design: a wrong resolution starts real work on the wrong box, where it looks
 * like it worked.
 *
 * The list it resolves against is already scoped to what this caller may see, so
 * an id typed for a machine the caller cannot see is refused as unknown — which
 * is also the answer that leaks nothing about whether it exists.
 */
async function machineIdForRef(c: IssueTrpc, ref: string): Promise<string> {
  if (!c.machines) {
    throw new Error('this client cannot resolve machine names (no machines.list)')
  }
  const machines = (await c.machines.list.query({})) as (NameableMachine & SelectableMachine)[]
  const match = machineByRef(machines, ref)
  if (match) {
    // CAN IT ACTUALLY HOLD THE ISSUE (POD-2700 §2.3)? An issue's machine is
    // where its worktree is cut and its agents run, and until now this resolved
    // a name and stopped — so `podium issue create --machine source` cheerfully
    // homed work on the coordinator, exactly as the web did. Structural only:
    // an OFFLINE machine is a perfectly good home for work that starts when it
    // wakes, and refusing it here would be a new bug in place of the old one.
    //
    // The server refuses this too (`requireIssueHomeMachine`); this exists so
    // the human is told at the point they typed the name, with the list of
    // machines that would have worked — the shape `machineIdForRef`'s
    // unknown-machine refusal below already has.
    const rejection = structuralEligibility(match, HOST_REPOS)
    if (rejection === undefined) return match.id
    const eligible = machinesFor(machines, HOST_REPOS)
      .map((machine) => machine.name)
      .join(', ')
    throw new Error(
      `${machineRejectionMessage(match.name, rejection, 'hold an issue')}${
        eligible ? ` — try: ${eligible}` : ''
      }`,
    )
  }
  const known = machines.map((machine) => machine.name).join(', ')
  throw new Error(
    known
      ? `no visible machine named '${ref}' (visible: ${known}) — see \`podium machine list\``
      : `no visible machine named '${ref}' — see \`podium machine list\``,
  )
}

/**
 * ARTIFACT CONTENT AS THE `artifactRead` COMMAND ANSWERS IT — the bytes plus
 * enough of the entry to render them (POD-1999).
 */
interface ArtifactContentWire {
  index: number
  path: string
  title?: string
  addedAt: string
  artifactId: string
  entry: string
  files: { path: string; size: number }[]
  file: string
  contentType: string
  size: number
  url: string
  dataBase64: string
}

/** Content types whose bytes are worth printing into a terminal as-is. Anything
 *  else is offered as `--out`/URL rather than sprayed at the reader. */
function isPrintable(contentType: string): boolean {
  const type = contentType.split(';')[0]?.trim() ?? ''
  return (
    type.startsWith('text/') ||
    type === 'application/json' ||
    type === 'image/svg+xml' ||
    type === 'application/xml'
  )
}

/**
 * `artifact <id> --get <n|path>` — READ A STORED ARTIFACT BACK OUT (POD-1999).
 *
 * The bytes come from the SERVER's permanent snapshot, not from the worktree the
 * artifact was made in, so this answers for an agent that did not create it, on
 * a machine that is not the authoring one, after that worktree is gone.
 *
 * Text prints. Anything else would corrupt the terminal, so it reports what the
 * artifact is and the two ways to get it: `--out <path>` (written HERE, by this
 * process — on the MCP surface that means the server's disk) or the URL, which
 * also streams the files this command's size cap refuses.
 */
async function readArtifact(c: IssueTrpc, a: Record<string, unknown>): Promise<IssueCommandResult> {
  const ref = a.get as string
  const selector = /^\d+$/.test(ref) ? { index: Number(ref) } : { path: ref }
  const art = (await c.issues.artifactRead.query({
    id: a.id as string,
    ...selector,
    ...(a.file != null ? { file: a.file as string } : {}),
  })) as ArtifactContentWire
  const bytes = Buffer.from(art.dataBase64, 'base64')
  const { dataBase64: _bytes, ...meta } = art
  const siblings =
    art.files.length > 1
      ? `\n(bundle of ${art.files.length}: ${art.files
          .map((f) => f.path)
          .join(', ')} — read one with --file <rel>)`
      : ''
  if (a.out != null) {
    const dest = a.out as string
    await mkdir(dirname(resolve(dest)), { recursive: true })
    await writeFile(dest, bytes)
    return {
      text: `wrote ${art.file} (${art.size} bytes, ${art.contentType}) to ${dest}${siblings}`,
      data: { ...meta, out: dest },
    }
  }
  if (!isPrintable(art.contentType)) {
    return {
      text:
        `artifact ${art.index} ${art.title ? `"${art.title}" ` : ''}(${art.path}) → ${art.file}: ` +
        `${art.contentType}, ${art.size} bytes. Pass --out <path> to save it, or fetch ${art.url} ` +
        `from the server.${siblings}`,
      data: meta,
    }
  }
  const text = bytes.toString('utf8')
  return { text: text + siblings, data: { ...meta, text } }
}

function terminalEvidenceInput(a: Record<string, unknown>): Record<string, unknown> {
  if (a.terminalEvidence !== true) return {}
  return { terminalEvidence: true, sourceRoot: process.cwd() }
}

// The shared status vocabulary, preserving unfamiliar closing reasons.
function statusWord(i: { stage?: string; closedReason?: string | null }): string {
  if (!isIssueStage(i.stage)) return i.closedReason || i.stage || ''
  const row = { stage: i.stage, closedReason: i.closedReason }
  return i.closedReason && issueStatusOf(row) === 'done'
    ? issueStatusLabel(row).toLowerCase()
    : issueStatusOf(row)
}

// One-line summary of an issue for list/ready/blocked output.
function line(i: {
  seq: number
  title: string
  priority?: number
  stage?: string
  closedReason?: string | null
  /** Sent on a shared instance only (POD-6296), so one-member output is unchanged. */
  assigneeName?: string
}): string {
  const p = i.priority != null ? `P${i.priority} ` : ''
  const s = i.stage ? `[${statusWord(i)}] ` : ''
  return `#${i.seq} ${p}${s}${i.title}${i.assigneeName ? ` · assignee: ${i.assigneeName}` : ''}`
}

/**
 * WHAT THE SENDER OF A STILL-PENDING MESSAGE NEEDS TO KNOW (POD-4778): it does
 * not have to poll. A message that ends undelivered tells its sender at its
 * next turn; `mail status` shows where it stands meanwhile. Every send verb —
 * `mail send`, `issue mail send`, `session send`, `agent spawn --prompt` —
 * says it the same way.
 */
export const pendingSendNote = (id: string): string =>
  `if it cannot be delivered you will be told at your next turn — 'podium mail status ${id}' shows where it is`

/**
 * The sender-facing outcome of a send, stated as what the LEDGER can actually
 * back (#834, POD-1663).
 *
 * Only `delivered` means the message is confirmed in the recipient's context;
 * anything else is durably captured and NOT yet confirmed, and a row can
 * legitimately stay that way — an fyi/oversized issue message renders as an
 * inbox POINTER, which is confirmed only by an inbox read that may never come.
 * POD-1663 is what reading "queued" as an outage cost; the verb distinguishes
 * "captured" from "confirmed" and says what happens if it never arrives.
 */
export function mailSendOutcomeText(ref: string, id: string, disposition?: string): string {
  const told = pendingSendNote(id)
  switch (disposition) {
    case 'delivered':
      return `mail DELIVERED to ${ref} (${id}) — confirmed in the recipient’s context`
    case 'held':
      return `mail QUEUED for ${ref} (${id}) — HELD for the issue’s next session (no live session right now); ${told}`
    case 'spawning':
      return `mail QUEUED for ${ref} (${id}) — waking a session to receive it; ${told}`
    default:
      // `queued`, and anything a future disposition adds: captured, unconfirmed.
      // Defaulting to the weaker claim is the point — a new disposition must not
      // inherit "sent" by falling through.
      return `mail QUEUED for ${ref} (${id}) — on its way, NOT yet confirmed; ${told}`
  }
}

/** A start's shared-machine warning (POD-6296), on its own line after the result. */
const warned = (i: { warning?: string }): string => (i.warning ? `\nWARNING: ${i.warning}` : '')

/**
 * A start that answered at once with its record (POD-8365), followed while its machine is there
 * ({@link startOutcome}): the answer with the start's result, or with the line it waits on.
 */
async function followed<T extends object>(
  c: unknown,
  answer: T & { effectId?: string },
): Promise<{ readonly i: T; readonly waiting?: string }> {
  if (typeof answer.effectId !== 'string') return { i: answer }
  const outcome = await startOutcome(c as CommandStatusClient, answer.effectId)
  return 'waiting' in outcome
    ? { i: answer, waiting: outcome.waiting }
    : { i: { ...answer, ...(outcome.result as object) } }
}

type Row = Parameters<typeof line>[0]
const listResult = (rows: Row[], empty: string): IssueCommandResult => ({
  text: rows.length ? rows.map(line).join('\n') : empty,
  data: rows,
})

/** `--limit` of `list` and `search` (POD-9010): how many issues to show. */
const limitArg = {
  limit: z.coerce.number().int().min(1).max(ISSUE_LISTING_LIMIT_MAX).optional(),
}

/**
 * A limited listing's rows and the line that says it was cut. The command asks the
 * server for one row more than it shows: that row only says there are more. `list`
 * shows the newest issues oldest first, so its extra row is the first; a search's is
 * the last.
 */
function limitedResult(
  rows: Row[],
  shown: number,
  extraAt: 'first' | 'last',
  empty: string,
  narrow: string,
): IssueCommandResult {
  if (rows.length <= shown) return listResult(rows, empty)
  const kept = extraAt === 'first' ? rows.slice(rows.length - shown) : rows.slice(0, shown)
  const result = listResult(kept, empty)
  return {
    ...result,
    text: `${result.text}\n(showing ${shown}; there are more: ${narrow})`,
  }
}

/** The slice of an issue wire the show renderer reads. */
/**
 * The issue as this client's `show` renderer reads it.
 *
 * Inventory §3 #8 marked this a 22-key hand restatement, and it was. The key
 * set now comes from {@link IssueShowWire} in `@podium/model` (POD-1141) and is
 * not repeated here; only the session element is this client's, because it
 * carries the version-skew tolerance documented on {@link ShowSession}.
 */
type ShowWire = IssueShowWire<ShowSession>

/** Compact session fields the show/tree renderers need. */
/**
 * The tree/show session line as this client reads it: the shared
 * {@link IssueTreeSession} definition plus five VERSION-SKEW keys.
 *
 * Inventory §2.1 #20 marks the old hand copy a drifted duplicate of #19, and it
 * was — it restated all eight shared keys. Those eight now come from
 * `@podium/model` and are not repeated here (POD-366).
 *
 * The three extra keys are kept deliberately rather than deleted with the copy.
 * The current server collapses `name`/`title` into `label` and what the agent does
 * into `state` before sending (modules/issues/service/reads.ts), so a
 * same-version server never populates them. But this client also runs against a
 * REMOTE relay, so it can meet an older server that still sends the unflattened
 * shape. Tightening the read here would be a behaviour change dressed as a
 * refactor, so the tolerance stays and is now documented as tolerance instead of
 * looking like part of the contract. Retiring it needs a version floor — out of
 * scope for POD-366.
 *
 * `observedModel`/`observedEffort` are the same kind of tolerance for POD-1262:
 * a same-version server resolves observed-over-requested inside
 * `toIssueTreeSession` and sends only `model`/`effort`, but a main-era server
 * sends both halves and expects this client to pick. Reading them here keeps
 * `podium issue tree` honest against both.
 */
type ShowSession = IssueTreeSession & {
  name?: string
  title?: string
  observedModel?: string
  observedEffort?: string
}

/** One comment as the show renderer prints it (issues.comments payload, #175). */
interface ShowComment {
  author: string
  body: string
  createdAt: string
}

/** Fetch an issue's comment thread via the lazy issues.comments proc (#175 —
 *  bodies no longer ride IssueReport). Best-effort: a server without the proc
 *  (pre-#175) or a fetch error just renders the issue without its thread. */
async function fetchComments(c: IssueTrpc, id: string): Promise<ShowComment[]> {
  try {
    return (await c.issues.comments.query({ id })) as ShowComment[]
  } catch {
    return []
  }
}

/**
 * Actionable session state for managers: process status when not live, else
 * what its agent does (`AgentState.state`, whose `blocked` is the spawn-check's word).
 */
export function sessionStateLabel(s: {
  status: string
  state?: string
  agentState?: { state?: string }
}): string {
  if (s.status === 'exited') return 'exited'
  if (s.status === 'hibernated') return 'hibernated'
  if (s.status === 'starting') return 'starting'
  // The server sends the shown status: `reconnecting` over a running session
  // whose machine it has no daemon link to (`shownSessionStatus`, ADR 12 D1).
  if (s.status === 'reconnecting') return 'reconnecting'
  // `issues.get` hands the session with its whole agent state, the tree with the word alone.
  const state = s.state ?? s.agentState?.state
  if (state) return state
  return s.status === 'live' ? 'unknown' : s.status
}

/** One compact session line for tree/show. */
function formatSessionLine(
  s: ShowSession & { coordinator?: boolean },
  opts?: { coordinatorSessionId?: SessionId | null },
): string {
  const id = s.displayRef ?? s.sessionId
  const label = s.label ?? s.name ?? (s.title && s.title !== s.agentKind ? s.title : undefined)
  const model = s.observedModel ?? s.model
  const effort = s.observedEffort ?? s.effort
  const isCoord =
    s.coordinator === true ||
    (opts?.coordinatorSessionId != null && opts.coordinatorSessionId === s.sessionId)
  const parts = [
    `session ${id}`,
    `harness=${s.agentKind}`,
    `model=${model ?? 'default'}`,
    `effort=${effort ?? 'default'}`,
    `context=${s.contextUsagePercent !== undefined ? `${s.contextUsagePercent}%` : 'unknown'}`,
    sessionStateLabel(s),
    isCoord ? 'coordinator' : null,
    label && label !== id ? `— ${label}` : null,
  ].filter(Boolean)
  return parts.join(' ')
}

/** Profile id → name for the issues about to be shown (POD-6107). One list
 *  read, and only when an issue has a profile; a client without the proc (or a
 *  failed read) prints the id instead. */
async function profileNamesFor(
  c: IssueTrpc,
  issues: ReadonlyArray<{ agentProfileId?: string | null }>,
): Promise<Map<string, string>> {
  if (!c.agentProfiles || !issues.some((i) => i.agentProfileId)) return new Map()
  try {
    const profiles = (await c.agentProfiles.list.query({})) as Array<{ id: string; name: string }>
    return new Map(profiles.map((p) => [p.id, p.name]))
  } catch {
    return new Map()
  }
}

/** The single-issue `show` rendering — shared verbatim by single and bulk show.
 *  `comments` is fetched separately (#175); empty ⇒ no comments section.
 *  Sessions list sibling agents on the issue. */
function renderShow(
  i: ShowWire,
  comments: ShowComment[] = [],
  profileNames: ReadonlyMap<string, string> = new Map(),
): string {
  const meta = [
    `stage=${i.stage} P${i.priority} ready=${i.ready} blocked=${i.blocked}`,
    i.closedReason ? `status=${statusWord(i)}` : null,
    i.assignee ? `assignee=${i.assignee}` : null,
    i.agentProfileId ? `profile=${profileNames.get(i.agentProfileId) ?? i.agentProfileId}` : null,
    i.defaultAgent || i.defaultModel || i.defaultEffort
      ? `agent=${i.defaultAgent ?? 'auto'} model=${i.defaultModel ?? 'auto'} effort=${i.defaultEffort ?? 'auto'}`
      : null,
    i.machineId ? `machine=${i.machineId}` : null,
    i.labels?.length ? `labels=${i.labels.join(',')}` : null,
    i.branch ? `branch=${i.branch}` : null,
    i.needsHuman ? `NEEDS HUMAN${i.humanQuestion ? `: ${i.humanQuestion}` : ''}` : null,
  ]
    .filter(Boolean)
    .join('\n')
  const sessions = i.sessions ?? []
  const sessionBlock = sessions.length
    ? `\n\nsessions (${sessions.length}):\n${sessions
        .map((s) => `  ${formatSessionLine(s, { coordinatorSessionId: i.coordinatorSessionId })}`)
        .join('\n')}`
    : ''
  const thread = comments.length
    ? `\n\ncomments (${comments.length}):\n${comments
        .map((cm) => `- ${cm.author} (${cm.createdAt}): ${cm.body}`)
        .join('\n')}`
    : ''
  const brief = i.brief ? `\n\nBrief:\n${i.brief}` : ''
  return `#${i.seq} ${i.title}\n${meta}${sessionBlock}\n\n${i.description}${brief}${thread}`
}

/** `--type` takes task | phase | decision (POD-6106). A retired type is refused
 *  with what it became, so a habitual `--type bug` says "use the label". */
/** D8 (POD-6101): an agent reads the acceptance criteria in prime, and again at
 *  the moment it hands the issue off — moving it to review or closing it done. */
export function acceptanceReminder(i: { acceptance?: string | null }): string {
  const text = i.acceptance?.trim()
  return text ? `\nAcceptance — confirm it is met:\n${text}` : ''
}

function issueTypeArg(raw: unknown): string | undefined {
  if (raw == null) return undefined
  const type = String(raw).trim().toLowerCase()
  if ((ISSUE_TYPES as readonly string[]).includes(type)) return type
  const retired = RETIRED_ISSUE_TYPES[type]
  if (retired) {
    const instead = retired.label
      ? `--type ${retired.type} --labels ${retired.label}`
      : `--type ${retired.type}`
    const why =
      type === 'epic'
        ? ' (any issue with children is a parent; the mission is the root)'
        : retired.label
          ? ` (${type} is a label now)`
          : ''
    throw new Error(`--type ${type} is retired${why}: use ${instead}`)
  }
  throw new Error(`--type must be one of ${ISSUE_TYPES.join(', ')} (got "${type}")`)
}

/** One node of the issues.tree payload (issue #82) as the CLI renders it. */

/**
 * One node of a tree payload as this client reads it.
 *
 * Inventory §3 #7 marked this a DRIFTED DUPLICATE of #6 `IssueTreeNode` — a hand
 * copy that dropped `id` and `type`. The thirteen shared keys now come from
 * {@link IssueTreeNode} in `@podium/model` (POD-1141).
 *
 * Two members are re-declared, and both are VERSION SKEW rather than contract:
 * this client also runs against a REMOTE relay, so it can meet an older server
 * that predates the compact `sessions` array. The current server
 * always sends it. Tightening the read to the server's required `sessions` would
 * be a behaviour change dressed as a refactor, so the tolerance stays — spelled
 * as tolerance instead of looking like part of the contract. `children` recurses
 * into THIS type so the tolerance holds all the way down.
 */
type TreeNode = Omit<IssueTreeNode<ShowSession>, 'sessions' | 'children'> & {
  /** Absent on older servers. */
  sessions?: ShowSession[]
  children: TreeNode[]
}

/**
 * PIN OR UNPIN A TASK FOR THE CALLER'S HUMAN (POD-6692): a pin is that person's
 * own `pin` record of the task (kind `issue`), never a field of it. One read
 * resolves the reference and names the human the caller acts for (an agent's,
 * or the person themself); the pin is then a generic record create or remove
 * on the sync write entry point, idempotent by key: pinning a pinned task, or
 * unpinning one that is not, changes nothing.
 */
async function setIssuePin(
  c: IssueTrpc,
  ref: string,
  pinned: boolean,
): Promise<{ id: IssueId; seq: number; pinned: boolean }> {
  const issue = (await c.issues.get.query({ id: ref })) as {
    id: IssueId
    seq: number
    viewerUserId?: UserId
  } | null
  if (!issue) throw new Error(`unknown issue ${ref}`)
  if (issue.viewerUserId === undefined) {
    throw new Error('update --pinned: a pin is a person’s own, and this caller acts for nobody')
  }
  const id = pinRowId(issue.viewerUserId, 'issue', issue.id)
  const transport = c as unknown as SyncSubmitTransport
  if (pinned) {
    await submitNow(transport, 'records.pin.create', {
      id,
      fields: { userId: issue.viewerUserId, kind: 'issue', entityId: issue.id },
    })
  } else {
    await submitNow(transport, 'records.pin.remove', { id })
  }
  return { id: issue.id, seq: issue.seq, pinned }
}

/** One of the caller's own subscriptions, as `issues.subscriptionList` lists it. */
type OwnSubscription = {
  id: string
  subscriberKind: 'session' | 'issue'
  subscriberId: string
  event: string
  sourceKind: string
  sourceRef: string
  enabled: boolean
  deliverNudge: boolean
  deliverNotify: boolean
  createdAt: string
}

/**
 * Every one of the caller's own subscriptions. The operator's listing comes one
 * page at a time (POD-6209); a caller that lists only its own gets all of it at
 * once, so a page that adds no new row ends the walk too.
 */
async function ownSubscriptions(c: IssueTrpc): Promise<OwnSubscription[]> {
  const PAGE = 500
  const byId = new Map<string, OwnSubscription>()
  let after: { createdAt: string; id: string } | undefined
  for (;;) {
    const page = (await c.issues.subscriptionList.query({
      ...(after ? { after } : {}),
      limit: PAGE,
    })) as OwnSubscription[]
    const before = byId.size
    for (const row of page) byId.set(row.id, row)
    const last = page.at(-1)
    if (page.length < PAGE || byId.size === before || !last) break
    after = { createdAt: last.createdAt, id: last.id }
  }
  return [...byId.values()]
}

export const ISSUE_COMMANDS: IssueCommand[] = [
  {
    name: 'ready',
    summary: `List issues ready to work (open, not deferred, unblocked). On a shared instance the default is your own person's tasks (an agent's: the person it acts for); ${ASSIGNEE_HELP}.`,
    args: z.strictObject({ ...optRepo, ...assigneeArg }),
    async run(c, a) {
      const rows = (await c.issues.ready.query(
        a as { repoPath?: string; assignee?: string },
      )) as Row[]
      return listResult(rows, '(no ready issues)')
    },
  },
  {
    name: 'blocked',
    summary: 'List issues blocked by an open dependency.',
    args: z.strictObject(optRepo),
    async run(c, a) {
      const rows = (await c.issues.blocked.query(a as { repoPath?: string })) as Row[]
      return listResult(rows, '(no blocked issues)')
    },
  },
  {
    name: 'list',
    summary: `List the repo's newest issues (--limit, default ${ISSUE_LISTING_LIMIT_DEFAULT}, at most ${ISSUE_LISTING_LIMIT_MAX}), everyone's by default; ${ASSIGNEE_HELP}. Use search to find older ones.`,
    args: z.strictObject({ ...optRepo, ...assigneeArg, ...limitArg }),
    async run(c, a) {
      const shown = (a.limit as number | undefined) ?? ISSUE_LISTING_LIMIT_DEFAULT
      const rows = (await c.issues.list.query({
        ...(a as { repoPath?: string; assignee?: string }),
        limit: shown + 1,
      })) as Row[]
      return limitedResult(
        rows,
        shown,
        'first',
        '(no issues)',
        'these are the newest; use search --text … to find older ones',
      )
    },
  },
  {
    name: 'show',
    summary:
      'Show issues in full: show <id> [<id>...] or show --ids a,b,c. One call surveys many issues (each rendered like single show), including every agent currently on the issue with actual harness/model/effort/context/state/coordinator.',
    args: z.strictObject({ id: idArg.optional(), ids: z.string().optional() }),
    positionals: ['id'],
    restKey: 'ids',
    async run(c, a) {
      const refs = [
        ...(a.id != null ? [String(a.id)] : []),
        ...(a.ids
          ? String(a.ids)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : []),
      ]
      if (refs.length === 0) throw new Error('show needs at least one issue id')
      // Exactly one id keeps the historical contract: unknown issue THROWS
      // (non-zero exit) and data is the single issue object, not a 1-array.
      if (refs.length === 1) {
        const i = (await c.issues.get.query({ id: refs[0]! })) as ShowWire | null
        if (!i) throw new Error(`unknown issue ${refs[0]}`)
        // #175: the thread comes from the lazy comments proc (the wire only
        // carries commentCount); data keeps embedding it for --json consumers.
        const comments = await fetchComments(c, i.id)
        return {
          text: renderShow(i, comments, await profileNamesFor(c, [i])),
          data: { ...i, comments },
        }
      }
      // Bulk: per-id failures (unknown/ambiguous ref) become an inline error
      // entry instead of failing the whole call — a 24-child survey should not
      // die on one stale ref. data = array (issue wires ⊕ {ref,error} entries).
      const results = await Promise.all(
        refs.map(
          async (
            ref,
          ): Promise<(ShowWire & { comments: ShowComment[] }) | { ref: string; error: string }> => {
            try {
              const i = (await c.issues.get.query({ id: ref })) as ShowWire | null
              if (!i) return { ref, error: `unknown issue ${ref}` }
              return { ...i, comments: await fetchComments(c, i.id) }
            } catch (err) {
              return { ref, error: err instanceof Error ? err.message : String(err) }
            }
          },
        ),
      )
      const names = await profileNamesFor(
        c,
        results.filter((r): r is ShowWire & { comments: ShowComment[] } => 'seq' in r),
      )
      const text = results
        .map((r) =>
          'error' in r && !('seq' in r)
            ? `${r.ref}: ERROR ${r.error}`
            : renderShow(r as ShowWire, (r as { comments?: ShowComment[] }).comments ?? [], names),
        )
        .join('\n\n')
      return { text, data: results }
    },
  },
  {
    name: 'tree',
    summary:
      'Whole epic in ONE call: tree <id> [--max-depth n] [--max-nodes n] — the issue + all descendants (default depth ≤3, ≤100 nodes; raise with the flags) with stage/priority/assignee/branch/needs-human/blocking deps, a description snippet, and every agent’s actual harness/model/effort/context/state/coordinator. Prefer this over per-child show when surveying an epic — check sessions before spawn.',
    args: z.strictObject({
      id: idArg,
      maxDepth: z.coerce.number().int().min(0).max(20).optional(),
      maxNodes: z.coerce.number().int().min(1).max(1000).optional(),
      ...assigneeArg,
    }),
    positionals: ['id'],
    async run(c, a) {
      const t = (await c.issues.tree.query({
        id: a.id as string,
        ...(a.assignee ? { assignee: a.assignee as string } : {}),
        ...(a.maxDepth != null ? { maxDepth: a.maxDepth as number } : {}),
        ...(a.maxNodes != null ? { maxNodes: a.maxNodes as number } : {}),
      })) as {
        root: TreeNode
        totalNodes: number
        omitted: number
        // Absent on older servers — fall back to the shared defaults so the
        // footer still names a cap rather than `undefined`.
        maxDepth?: number
        maxNodes?: number
        assigneeHidden?: number
      }
      const out: string[] = []
      const walk = (n: TreeNode, depth: number): void => {
        const pad = '  '.repeat(depth)
        const status = n.closed
          ? statusWord(n).toUpperCase()
          : n.blocked
            ? 'BLOCKED'
            : n.ready
              ? 'READY'
              : n.stage
        const extras = [
          n.assignee ? `assignee=${n.assigneeName ?? n.assignee}` : null,
          n.branch ? `branch=${n.branch}` : null,
          n.blocksDeps.length ? `waits-on=${n.blocksDeps.map((s) => `#${s}`).join(',')}` : null,
          n.needsHuman ? `NEEDS HUMAN${n.humanQuestion ? `: ${n.humanQuestion}` : ''}` : null,
        ].filter(Boolean)
        out.push(
          `${pad}#${n.seq} P${n.priority} [${statusWord(n)}] ${n.title} — ${status}${extras.length ? ` (${extras.join(' ')})` : ''}`,
        )
        if (n.description) out.push(`${pad}    ${n.description}`)
        // Sessions nest under their issue so sibling agents are visible before spawn.
        for (const s of n.sessions ?? []) {
          out.push(`${pad}    ${formatSessionLine(s)}`)
        }
        for (const ch of n.children) walk(ch, depth + 1)
        if (n.omittedChildren > 0) out.push(`${'  '.repeat(depth + 1)}(+${n.omittedChildren} more)`)
      }
      walk(t.root, 0)
      if (t.assigneeHidden)
        out.push(
          '',
          `${t.assigneeHidden} issue${t.assigneeHidden === 1 ? '' : 's'} with another assignee hidden by --assignee ${a.assignee}.`,
        )
      // A capped tree used to just end (POD-1342): nothing said the walk stopped
      // early, so `(+3 more)` deep in the output was the only hint and an empty
      // branch looked like a leaf. Name the cap that bit and the exact rerun.
      const maxDepth = t.maxDepth ?? ISSUE_TREE_DEFAULT_MAX_DEPTH
      const maxNodes = t.maxNodes ?? ISSUE_TREE_DEFAULT_MAX_NODES
      if (t.omitted > 0) {
        const hitNodes = t.totalNodes >= maxNodes
        // The server stops walking AT the cap, so nobody knows the true subtree
        // size — the raised caps are a guess and the rerun may truncate again.
        // Hence `More:`, not `Full tree:`: a completeness promise this cannot
        // keep would recreate the very silent miss this footer exists to kill.
        // The guess is at least informed — `totalNodes + omitted` is a hard
        // lower bound on the real size, so leaning on it converges in far fewer
        // escalations than blind doubling. Both clamped to the proc's own input
        // bounds so the suggested command is always one the server accepts.
        const nextNodes = Math.min(1000, Math.max(maxNodes * 4, (t.totalNodes + t.omitted) * 2))
        const truncationNotice = `TRUNCATED: ${t.totalNodes} nodes shown, ${t.omitted} child issue${t.omitted === 1 ? '' : 's'} omitted by the ${hitNodes ? `node cap (--max-nodes ${maxNodes})` : `depth cap (--max-depth ${maxDepth})`}.`
        out.push(
          '',
          truncationNotice,
          `  More: podium issue tree ${a.id} --max-depth ${Math.min(20, maxDepth + 3)} --max-nodes ${nextNodes}`,
        )
        out.unshift(truncationNotice, '')
      }
      return { text: out.join('\n'), data: t }
    },
  },
  {
    name: 'deck',
    summary: `The user’s flight deck: deck <id> [--json] — ordered phases and tasks, shared state words, session seats, unmet blockers, proposals and leaf task counts. Everyone's tasks by default; ${ASSIGNEE_HELP} (counts stay the mission's).`,
    args: z.strictObject({ id: idArg, ...assigneeArg }),
    positionals: ['id'],
    async run(c, a) {
      const deck = (await c.issues.deck.query({
        id: a.id as string,
        ...(a.assignee ? { assignee: a.assignee as string } : {}),
      })) as IssueDeck
      return { text: renderIssueDeck(deck), data: deck }
    },
  },
  {
    name: 'create',
    summary: `Create an issue: create --title "…". Agent top-level discoveries land in Proposed; sub-issues are internal decomposition. Description is human-facing; use --brief for technical detail. --type task (default): a unit of work. --type phase: one of two or more sequential stages of its parent, shown as a section on the deck. It only groups: put its tasks under it with --parent-id <phase>, it reads done when they are, and it takes no blocked-by edge (link the tasks instead). Whoever coordinates it is the phase lead. A new sibling lands at the top of the deck: order phases with move <id> --after <ref>. Without --start a task is only filed (Not started); start it later with start <id>. --type decision: a question only the user closes; it blocks what waits on it. Creating a sub-issue under your own issue claims its coordinator seat if the seat is empty. ${TITLE_RULE_TERSE}`,
    args: z.strictObject({
      ...repoArg,
      title: z.string().min(1),
      description: z.string().optional(),
      brief: z.string().optional(),
      priority: z.coerce.number().int().min(0).max(4).optional(),
      type: z.string().optional(),
      parentId: idArg.optional(),
      audience: z.enum(['human', 'agent']).optional(),
      agent: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      effort: z.string().min(1).optional(),
      profile: z.string().min(1).optional(),
      machine: z.string().min(1).optional(),
      sandbox: z.string().min(1).optional(),
      size: z.string().min(1).optional(),
      provider: z.string().min(1).optional(),
      assignee: z.string().optional(),
      labels: z.string().optional(),
      // POD-6106: an agent applies only existing labels; this adds missing ones.
      createLabel: z.boolean().optional(),
      parentBranch: z.string().optional(),
      start: z.boolean().optional(),
    }),
    async run(c, a) {
      // `--machine` takes a NAME as well as an id (POD-1386). It used to pass the
      // raw string through as `machineId`, which meant a caller had to know a uuid
      // that nothing printed; `podium machine list` prints the names.
      const place = await placeFromFlags(c, a)
      const type = issueTypeArg(a.type)
      const created = (await c.issues.create.mutate({
        repoPath: a.repoPath as string,
        title: a.title as string,
        startNow: a.start === true,
        ...(a.description ? { description: a.description as string } : {}),
        ...(a.brief ? { brief: a.brief as string } : {}),
        ...(a.priority != null ? { priority: a.priority as number } : {}),
        ...(type ? { type: type as never } : {}),
        ...(a.parentId ? { parentId: a.parentId as string } : {}),
        ...(a.audience ? { audience: a.audience as 'human' | 'agent' } : {}),
        ...(a.agent ? { defaultAgent: a.agent as string } : {}),
        ...(a.model ? { defaultModel: a.model as string } : {}),
        ...(a.effort ? { defaultEffort: a.effort as string } : {}),
        ...(a.profile ? { agentProfile: a.profile as string } : {}),
        ...place,
        ...(a.assignee ? { assignee: a.assignee as string } : {}),
        // --labels is comma-separated on the CLI; the proc takes an array.
        ...(a.labels
          ? {
              labels: (a.labels as string)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : {}),
        ...(a.createLabel ? { createLabels: true } : {}),
        ...(a.parentBranch ? { parentBranch: a.parentBranch as string } : {}),
      })) as {
        seq: number
        title: string
        displayRef?: string
        worktreePath?: string | null
        warning?: string
        coordinator?: string
        effectId?: string
      }
      const { i, waiting } = await followed(c, created)
      const started =
        a.start === true && i.worktreePath
          ? ` (started in ${i.worktreePath})`
          : waiting
            ? `\n  start: ${waiting}`
            : ''
      const coordinator = i.coordinator ? `\n${i.coordinator}` : ''
      const warn = i.warning ? `\n⚠ ${i.warning}` : ''
      // Print PREFIX-seq as one token (`POD-12`). `#seq` is ambiguous across
      // repos; the prefixed form is the id callers should copy into later flags.
      return {
        text: `created ${issueDisplayRef(i)} ${i.title}${started}${coordinator}${warn}`,
        data: i,
      }
    },
  },
  {
    name: 'start',
    summary:
      "Start an issue: create its worktree+branch, claim it, spawn its agent. start <id> [--agent claude-code] [--model <slug>] [--effort low|medium|high] [--profile <name>] [--machine <name|id|cloud>] [--sandbox task|own|parent|<id>] [--size small|medium|large] [--provider <id>] [--credential <label | id | none>] [--force-unknown-model]. --credential picks the login or key the session runs on: a credential label (any case) or id you can use, or `none` for the harness's own login; without it your default for the harness applies, and it is not stored on the issue. --profile/--model/--effort take the same values as create/update and PERSIST onto the issue, so later sessions on it run the same; without them the issue's stored model/effort is used (`auto` = the CLI default). An unknown model or effort is refused before anything is created. --machine HOMES the issue on that machine (see `podium machine list`) — its worktree, branch and agent all live there from now on. `--machine cloud` runs it in a cloud sandbox instead; --sandbox, --size and --provider choose which. It answers once the start ran; when the issue's machine is away it answers at once with what the start waits for and how to follow it (`podium command show <id> --wait`).",
    args: z.strictObject({
      id: idArg,
      agent: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      effort: z.string().min(1).optional(),
      profile: z.string().min(1).optional(),
      machine: z.string().min(1).optional(),
      sandbox: z.string().min(1).optional(),
      size: z.string().min(1).optional(),
      provider: z.string().min(1).optional(),
      credential: z.string().min(1).optional(),
      forceUnknownModel: z.boolean().optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      // `--machine` HOMES the issue rather than passing a one-shot placement, and
      // that is the honest model: `issues.machine_id` is where an issue lives, and
      // every later spawn on it (`agent spawn --issue`) must land in the SAME
      // worktree. A per-start override would let the pin and the worktree disagree
      // — one issue with two homes — which is the divergence this whole issue is
      // about. So resolve the name, write the pin, then start.
      const place = await placeFromFlags(c, a)
      if (Object.keys(place).length > 0) {
        await c.issues.update.mutate({ id: a.id as string, patch: place })
      }
      const answer = (await c.issues.start.mutate({
        id: a.id as string,
        ...(a.agent ? { agentKind: a.agent as string } : {}),
        ...(a.model ? { defaultModel: a.model as string } : {}),
        ...(a.effort ? { defaultEffort: a.effort as string } : {}),
        ...(a.profile ? { agentProfile: a.profile as string } : {}),
        ...(a.credential ? { credential: a.credential as string } : {}),
        ...(a.forceUnknownModel ? { forceUnknownModel: true } : {}),
      })) as {
        seq: number
        worktreePath?: string | null
        branch?: string | null
        agentId?: string
        harness?: string
        model?: string | null
        effort?: string | null
        machine?: string
        warning?: string
        effectId?: string
      }
      const { i, waiting } = await followed(c, answer)
      if (waiting) return { text: `starting #${i.seq}: ${waiting}${warned(i)}`, data: i }
      const placement = i.agentId
        ? `\n  ${i.agentId} (${i.harness ?? 'unknown'}) model=${i.model ?? 'default'} effort=${i.effort ?? 'default'} machine=${i.machine ?? 'unknown'}`
        : ''
      return {
        text: `started #${i.seq} (${i.branch ?? '?'} @ ${i.worktreePath ?? '?'})${placement}${warned(i)}`,
        data: i,
      }
    },
  },
  {
    name: 'update',
    summary: `Update fields on an issue: update <id> --<field> <value> … (see --help for flags). Retitling: ${TITLE_RULE_TERSE}`,
    args: z.strictObject({
      id: idArg,
      stage: z.string().optional(),
      priority: z.coerce.number().int().min(0).max(4).optional(),
      assignee: z.string().optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      brief: z.string().optional(),
      type: z.string().optional(),
      agent: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      effort: z.string().min(1).optional(),
      // Agent profile by name (POD-6107); 'none' clears it.
      profile: z.string().min(1).optional(),
      machine: z.string().min(1).optional(),
      sandbox: z.string().min(1).optional(),
      size: z.string().min(1).optional(),
      provider: z.string().min(1).optional(),
      // Where its sub-tasks run in the cloud (POD-9345); 'none' leaves it to the tasks above.
      subtaskSandbox: z.enum(['task', 'parent', 'none']).optional(),
      parentId: z.string().optional(),
      parentBranch: z.string().optional(),
      acceptance: z.string().optional(),
      dueAt: z.string().optional(),
      deferUntil: z.string().optional(),
      closedReason: z.string().optional(),
      // `--pinned` (POD-6692) is not a field of the task: it creates or removes
      // the caller's human's own `pin` record of it (see {@link setIssuePin}).
      pinned: cliBool.optional(),
      // Manual sidebar order (POD-168): fractional key, ascending = top of the
      // row's sibling scope. Normally written by the sidebar drag; exposed here
      // so agents/scripts can reorder too.
      sortKey: z.string().optional(),
      estimateMin: z.coerce.number().int().optional(),
      // Closing through update (`--stage done`, `--closed-reason`) takes close's guard.
      confirmInterrupt: z.boolean().optional(),
      // The revision the edit was cut from (POD-6295), from `show --json`: a
      // task that has moved on since refuses the write, naming its current
      // revision, so nobody's description or brief is overwritten unseen.
      expectedRevision: z.coerce.number().int().positive().optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      const patch: Record<string, unknown> = {}
      const passthrough = [
        'stage',
        'priority',
        'assignee',
        'title',
        'description',
        'brief',
        'type',
        'parentId',
        'parentBranch',
        'acceptance',
        'dueAt',
        'deferUntil',
        'closedReason',
        'sortKey',
        'estimateMin',
      ]
      for (const k of passthrough) if (a[k] != null) patch[k] = a[k]
      if (a.type != null) patch.type = issueTypeArg(a.type)
      if (a.agent != null) patch.defaultAgent = a.agent
      if (a.model != null) patch.defaultModel = a.model
      if (a.effort != null) patch.defaultEffort = a.effort
      if (a.profile != null) patch.agentProfile = a.profile === 'none' ? null : a.profile
      // 'none' clears the pin (back to repo-affinity routing).
      const cloud = cloudPlaceFromFlags(a)
      if (cloud) Object.assign(patch, { machineId: CLOUD_PLACE, cloud })
      else if (a.machine != null) patch.machineId = a.machine === 'none' ? null : a.machine
      if (a.subtaskSandbox != null)
        patch.subtaskSandbox = a.subtaskSandbox === 'none' ? null : a.subtaskSandbox
      const pinned = a.pinned as boolean | undefined
      // An empty patch is a caller mistake (typo'd/absent flags), not a success (#345).
      if (Object.keys(patch).length === 0 && pinned === undefined) {
        throw new Error('update: no fields given — nothing changed (see update --help for flags)')
      }
      if (Object.keys(patch).length === 0) {
        const pin = await setIssuePin(c, a.id as string, pinned!)
        return { text: `${pinned ? 'pinned' : 'unpinned'} #${pin.seq}`, data: pin }
      }
      const i = (await c.issues.update.mutate({
        id: a.id as string,
        patch: patch as never,
        ...(a.confirmInterrupt ? { confirmInterrupt: true } : {}),
        ...(a.expectedRevision != null ? { expectedRevision: a.expectedRevision as number } : {}),
      })) as { seq: number; acceptance?: string | null }
      if (pinned !== undefined) await setIssuePin(c, a.id as string, pinned)
      const handoff = patch.stage === 'review' || patch.stage === 'done'
      return { text: `updated #${i.seq}${handoff ? acceptanceReminder(i) : ''}`, data: i }
    },
  },
  {
    name: 'attach',
    summary: `Re-home THIS session onto an issue: attach --id <issue> (existing, may be outside your scope), attach --subissue "<title>" --confirm-rehome (decomposition: a child of your current issue — the parent cannot ship without it), or attach --spinoff "<title>" --confirm-rehome (work discovered en route that the current issue can close WITHOUT: a new top-level issue keeping a discovered-from edge). Litmus: could the current issue close honestly with the new work untouched? Then --spinoff, not --subissue. A native subagent must not self-attach; its parent attaches it. Draft moves and self-attach no-ops need no confirmation. An abandoned empty draft is cleaned up. ${TITLE_RULE_TERSE}`,
    args: z.strictObject({
      id: idArg.optional(),
      subissue: z.string().min(1).optional(),
      spinoff: z.string().min(1).optional(),
      confirmRehome: z.boolean().optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      if (!a.id && !a.subissue && !a.spinoff) {
        throw new Error('attach needs --id <issue>, --subissue "<title>" or --spinoff "<title>"')
      }
      if (a.subissue && a.spinoff) throw new Error('attach takes --subissue or --spinoff, not both')
      // sessionId is stamped server-side from the relay context (the daemon knows
      // which session is calling); it is never taken from agent-supplied input.
      const i = (await c.issues.attachSession.mutate({
        ...(a.id ? { targetId: a.id as string } : {}),
        ...(a.subissue ? { newSubissue: { title: a.subissue as string } } : {}),
        ...(a.spinoff ? { newSpinoff: { title: a.spinoff as string } } : {}),
        ...(a.confirmRehome ? { confirmRehome: true } : {}),
      } as never)) as { seq: number; title: string }
      return { text: `attached to #${i.seq} ${i.title}`, data: i }
    },
  },
  {
    name: 'promote',
    summary: 'Approve a proposed issue into Backlog (operator only): promote <id>.',
    args: z.strictObject({ id: idArg }),
    positionals: ['id'],
    async run(c, a) {
      const i = (await c.issues.promote.mutate({ id: a.id as string })) as { seq: number }
      return { text: `promoted #${i.seq} to backlog`, data: i }
    },
  },
  {
    name: 'placement',
    summary:
      'Decide where discovered work lives (operator only): placement <id> --own|--mission --origin <ref>.',
    args: z.strictObject({
      id: idArg,
      own: z.boolean().optional(),
      mission: z.boolean().optional(),
      origin: z.string(),
    }),
    positionals: ['id'],
    async run(c, a) {
      if (Boolean(a.own) === Boolean(a.mission)) {
        throw new Error('placement takes --own or --mission, not both and not neither')
      }
      const placement = a.own ? 'own' : 'mission'
      const i = (await c.issues.setPlacement.mutate({
        id: a.id as string,
        placement,
        originId: a.origin as string,
      })) as { seq: number }
      return {
        text:
          placement === 'own'
            ? `#${i.seq} now runs on its own (discovered from ${a.origin as string})`
            : `#${i.seq} is now part of ${a.origin as string}`,
        data: i,
      }
    },
  },
  {
    name: 'close',
    summary:
      'Close an issue: close <id> [--reason done|cancelled|duplicate|superseded] [--note "handoff"] [--confirm-interrupt]. `wontfix` is the old name for `cancelled` and is still accepted. Closing stops every session on the issue at once, so a close by an agent is refused while one of them is still working unless it passes --confirm-interrupt.',
    args: z.strictObject({
      id: idArg,
      reason: z.string().optional(),
      note: z.string().optional(),
      confirmInterrupt: z.boolean().optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      // Completion note first: it must land even if close then fails, and the
      // close broadcast should follow the note so watchers read a complete issue.
      if (a.note) {
        await c.issues.addComment.mutate({
          id: a.id as string,
          body: `[completion-note] ${a.note as string}`,
        })
      }
      const i = (await c.issues.close.mutate({
        id: a.id as string,
        ...(a.reason ? { reason: a.reason as string } : {}),
        ...(a.confirmInterrupt ? { confirmInterrupt: true } : {}),
      })) as { seq: number; acceptance?: string | null }
      const done = a.reason == null || a.reason === 'done'
      return {
        text: `closed #${i.seq}${a.note ? ' (completion note recorded)' : ''}${done ? acceptanceReminder(i) : ''}`,
        data: i,
      }
    },
  },
  {
    name: 'claim',
    summary:
      'Claim an issue (in_progress): claim <id> [--assignee me|<member id>]. A person claiming becomes its assignee (or names one); an agent claiming starts work and never changes the assignee.',
    args: z.strictObject({ id: idArg, assignee: z.string().optional() }),
    positionals: ['id'],
    async run(c, a) {
      const i = (await c.issues.claim.mutate({
        id: a.id as string,
        ...(a.assignee ? { assignee: a.assignee as string } : {}),
      })) as { seq: number }
      return { text: `claimed #${i.seq}`, data: i }
    },
  },
  {
    name: 'coordinator',
    summary:
      'Set the issue coordinator session: coordinator <id> --claim | --set <sessionId> | --clear. Claim it when you orchestrate other agents or phases on the issue: sessions on it and below it then ask you by issue mail instead of the user.',
    args: z.strictObject({
      id: idArg,
      claim: cliBool.optional(),
      set: z.string().optional(),
      clear: cliBool.optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      const modes = [a.claim === true, a.set != null, a.clear === true].filter(Boolean).length
      if (modes !== 1) {
        throw new Error('exactly one of --claim, --set <sessionId>, --clear is required')
      }
      const i = (await c.issues.setCoordinator.mutate({
        id: a.id as string,
        ...(a.claim === true
          ? { claim: true }
          : a.clear === true
            ? { sessionId: null }
            : { sessionId: a.set as string }),
      })) as { seq: number; coordinatorSessionId?: SessionId }
      const who = i.coordinatorSessionId ? i.coordinatorSessionId : '(cleared)'
      return { text: `coordinator #${i.seq}: ${who}`, data: i }
    },
  },
  {
    name: 'archive',
    summary:
      'Archive an issue: archive <id>. Agents may archive inside their subtree; use --outside-scope elsewhere.',
    args: z.strictObject({ id: idArg }),
    positionals: ['id'],
    async run(c, a) {
      const i = (await c.issues.archive.mutate({ id: a.id as string })) as { seq: number }
      return { text: `archived #${i.seq}`, data: i }
    },
  },
  {
    name: 'action',
    summary: 'Run a git action on an issue: action <id> <kind: rebase|pr|merge>.',
    args: z.strictObject({ id: idArg, kind: z.enum(['rebase', 'pr', 'merge']) }),
    positionals: ['id', 'kind'],
    async run(c, a) {
      const r = (await c.issues.action.mutate({
        id: a.id as string,
        kind: a.kind as 'rebase' | 'pr' | 'merge',
      })) as { ok: boolean; output: string; waiting?: boolean }
      // Still waiting for its machine, or still running there (POD-8067): not a failure, and
      // nothing is done yet; the output names the record to cancel or follow.
      if (r.waiting) {
        return {
          text: `${a.kind}: STILL WAITING\n${r.output}`.trim(),
          data: r,
          exitCode: EXIT_NOT_ENDED,
        }
      }
      return { text: `${a.kind}: ${r.ok ? 'OK' : 'FAILED'}\n${r.output}`.trim(), data: r }
    },
  },
  {
    name: 'cleanup',
    summary:
      "Remove a closed issue's worktree and delete its merged branch: cleanup <id>. Guarded: refuses unless the issue is closed, the branch is fully merged into its parent, and the worktree is clean (never --force / -D).",
    args: z.strictObject({ id: idArg }),
    positionals: ['id'],
    async run(c, a) {
      const r = (await c.issues.cleanup.mutate({ id: a.id as string })) as {
        ok: boolean
        output: string
      }
      return { text: `cleanup: ${r.ok ? 'OK' : 'REFUSED'}\n${r.output}`.trim(), data: r }
    },
  },
  {
    name: 'remove-worktree',
    summary:
      "Ask for a closed issue's worktree to be removed from its machine: remove-worktree <id> [--force] [--wait[=seconds]] [--json]. The server checks it as for its own removal (no session running there, …) and says why when it refuses; the machine keeps a worktree with changes unless --force discards the working copy (the branch is kept). --wait follows it (60 s without a value). Exit 0 removed, 1 failed/cancelled/expired, 75 not ended in time, 2 usage. Follow later with `podium command show <command id>`.",
    args: z.strictObject({
      id: idArg,
      force: z.boolean().optional(),
      wait: z.union([z.boolean(), z.string()]).optional(),
    }),
    positionals: ['id'],
    usageExitCode: EXIT_USAGE,
    async run(c, a) {
      const wait = waitSecondsOf(a.wait)
      const issue = (await c.issues.get.query({ id: a.id as string })) as { id: string } | null
      if (!issue) throw new Error(`unknown issue ${String(a.id)}`)
      return await removeWorktree(
        c as unknown as CommandStatusClient,
        issue.id,
        wait,
        () => `eff_${globalThis.crypto.randomUUID()}`,
        a.force === true,
      )
    },
  },
  {
    name: 'stop',
    summary:
      'Stop every session on an issue and free its worktree (branch + transcripts kept): stop <id> [--force] [--outside-scope]. Reversible — resume recreates the worktree from the branch. Refuses unsaved working-tree changes without --force. Outside your subtree needs --outside-scope.',
    args: z.strictObject({
      id: idArg,
      force: z.boolean().optional(),
      outsideScope: z.boolean().optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      const r = (await c.issues.stop.mutate({
        id: a.id as string,
        ...(a.force === true ? { force: true } : {}),
      })) as {
        ok: boolean
        reason?: string
        stopped: string[]
        worktreeFreed: boolean
      }
      const n = r.stopped?.length ?? 0
      const text = [
        `stopped ${n} session${n === 1 ? '' : 's'}`,
        r.worktreeFreed ? 'worktree freed (branch kept)' : 'worktree left in place',
        r.reason,
      ]
        .filter(Boolean)
        .join('; ')
      return { text, data: r }
    },
  },
  {
    name: 'add-session',
    summary:
      "Spawn another agent session in a started issue's worktree: add-session <id> [--agent claude-code] [--credential <label | id | none>] [--force-unknown-model]. Model/effort follow the issue defaults (update --model/--effort). --credential picks the login or key the session runs on: a credential label (any case) or id you can use, or `none` for the harness's own login; without it your default for the harness applies.",
    args: z.strictObject({
      id: idArg,
      agent: z.string().optional(),
      credential: z.string().min(1).optional(),
      forceUnknownModel: z.boolean().optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      const { i, waiting } = await followed(
        c,
        (await c.issues.addSession.mutate({
          id: a.id as string,
          ...(a.agent ? { agentKind: a.agent as string } : {}),
          ...(a.credential ? { credential: a.credential as string } : {}),
          ...(a.forceUnknownModel ? { forceUnknownModel: true } : {}),
        })) as { seq: number; warning?: string; effectId?: string },
      )
      return {
        text: waiting
          ? `session for #${i.seq}: ${waiting}${warned(i)}`
          : `session added to #${i.seq}${warned(i)}`,
        data: i,
      }
    },
  },
  {
    name: 'add-shell',
    summary: "Spawn a shell in a started issue's worktree: add-shell <id>.",
    args: z.strictObject({ id: idArg }),
    positionals: ['id'],
    async run(c, a) {
      const { i, waiting } = await followed(
        c,
        (await c.issues.addShell.mutate({ id: a.id as string })) as {
          seq: number
          warning?: string
          effectId?: string
        },
      )
      return {
        text: waiting
          ? `shell for #${i.seq}: ${waiting}${warned(i)}`
          : `shell added to #${i.seq}${warned(i)}`,
        data: i,
      }
    },
  },
  {
    name: 'dep-add',
    summary:
      'Add a dependency, <from> depends on <to>: dep-add <fromId> <toId> [--type blocked-by|related|discovered-from|supersedes|duplicates] (default blocked-by: <from> waits for <to>). A blocked-by edge joins two tasks; a phase is refused at either end.',
    args: z.strictObject({ fromId: idArg, toId: idArg, type: z.string().optional() }),
    positionals: ['fromId', 'toId'],
    async run(c, a) {
      const i = (await c.issues.depAdd.mutate({
        fromId: a.fromId as string,
        toId: a.toId as string,
        ...(a.type ? { type: a.type as string } : {}),
      })) as unknown
      return { text: `dep added ${a.fromId} -> ${a.toId}`, data: i }
    },
  },
  {
    name: 'comment',
    summary: 'Add a comment: comment <id> --body "…". The author is whoever is signed in.',
    args: z.strictObject({
      id: idArg,
      body: z.string().min(1),
    }),
    positionals: ['id'],
    async run(c, a) {
      const i = (await c.issues.addComment.mutate({
        id: a.id as string,
        body: a.body as string,
      })) as { seq: number }
      return { text: `commented on #${i.seq}`, data: i }
    },
  },
  {
    // One dispatcher command (the registry is a flat single-word table; the sub-verb
    // rides in as the first positional): mail send <id> --body "…" · mail inbox [<id>]
    // · mail claim <msgId> · mail pending [<id>].
    name: 'mail',
    summary:
      'Agent mail addressed to an issue: mail send <id> --body "…" · mail inbox [<id>] · mail claim <msgId> · mail pending [<id>].',
    args: z.strictObject({
      sub: z.enum(['send', 'inbox', 'claim', 'pending']),
      ref: idArg.optional(),
      body: z.string().optional(),
    }),
    positionals: ['sub', 'ref'],
    async run(c, a) {
      const ref = a.ref as string | undefined
      switch (a.sub as string) {
        case 'send': {
          if (!ref) throw new Error('mail send needs an issue id: mail send <id> --body "…"')
          if (!a.body) throw new Error('mail send needs --body')
          // One id for every attempt (POD-4763): a repeat after a relay timeout
          // is the same message, never a second one.
          const messageId = newMessageId()
          const m = (await repeatUntilAnswered(() =>
            c.issues.mailSend.mutate({ id: ref, body: a.body as string, messageId }),
          )) as {
            id: string
            issueId: IssueId
            ok?: boolean
            disposition?: string
            reason?: string
          }
          // Tell the sender what ACTUALLY happened (#834): held / dead_letter are
          // never a silent "sent". A dead-letter throws so the exit code is nonzero.
          if (m.ok === false || m.disposition === 'dead_letter') {
            throw new Error(m.reason ?? `mail to ${ref} could not be delivered`)
          }
          return { text: mailSendOutcomeText(ref, m.id, m.disposition), data: m }
        }
        case 'inbox': {
          const msgs = (await c.issues.mailInbox.mutate(ref ? { id: ref } : {})) as {
            id: string
            fromAuthor: string
            body: string
            createdAt: string
            status: string
            wasUnread: boolean
          }[]
          return {
            text: msgs.length
              ? msgs
                  .map(
                    (m) =>
                      `${m.wasUnread ? '*' : ' '} ${m.id} ${m.fromAuthor} ${m.createdAt}${m.status === 'claimed' ? ' [claimed]' : ''}\n  ${m.body}`,
                  )
                  .join('\n')
              : '(no mail)',
            data: msgs,
          }
        }
        case 'claim': {
          if (!ref) throw new Error('mail claim needs a message id: mail claim <msgId>')
          const r = (await c.issues.mailClaim.mutate({ messageId: ref })) as {
            claimed: boolean
            message: { id: string; claimedBy: string | null }
          }
          return {
            text: r.claimed
              ? `claimed ${ref}`
              : `already claimed${r.message.claimedBy ? ` by ${r.message.claimedBy}` : ''}: ${ref}`,
            data: r,
          }
        }
        case 'pending': {
          const p = (await c.issues.mailPending.query(ref ? { id: ref } : {})) as {
            unread: number
          }
          return { text: `${p.unread} unread`, data: p }
        }
        default:
          throw new Error(`unknown mail subcommand: ${a.sub}`)
      }
    },
  },
  {
    // Event subscriptions (Phase B): THIS agent asks to be told when an event fires.
    // subscription add <event> --source-kind relationship|issue|session --source-ref <ref>
    //   [--nudge] [--notify] · subscription list · subscription remove <id>.
    name: 'subscription',
    summary:
      'Subscribe THIS agent to events: subscription add <event> --source-kind relationship|issue|session --source-ref <ref> [--nudge] [--notify] · subscription list · subscription remove <id>. Events: issue.closed, issue.stage_changed:review, session.finished/errored/waiting, issue.mail (receive other people’s mail to that task as input; without it their task mail is only in the task’s mailbox). Relationship refs: my-children, my-subtree.',
    args: z.strictObject({
      sub: z.enum(['add', 'remove', 'list']),
      ref: z.string().optional(),
      sourceKind: z.enum(['relationship', 'issue', 'session']).optional(),
      sourceRef: z.string().optional(),
      nudge: z.boolean().optional(),
      notify: z.boolean().optional(),
    }),
    positionals: ['sub', 'ref'],
    async run(c, a) {
      switch (a.sub as string) {
        case 'add': {
          if (!a.ref)
            throw new Error(
              'subscription add needs an event: subscription add <event> --source-kind … --source-ref …',
            )
          if (!a.sourceKind || !a.sourceRef)
            throw new Error('subscription add needs --source-kind and --source-ref')
          const deliver =
            a.nudge != null || a.notify != null
              ? {
                  ...(a.nudge != null ? { nudge: a.nudge as boolean } : {}),
                  ...(a.notify != null ? { notify: a.notify as boolean } : {}),
                }
              : undefined
          const s = (await c.issues.subscriptionAdd.mutate({
            event: a.ref as string,
            source: { kind: a.sourceKind as never, ref: a.sourceRef as string },
            ...(deliver ? { deliver } : {}),
          })) as { id: string; event: string; sourceKind: string; sourceRef: string }
          return {
            text: `subscribed ${s.id}: ${s.event} <- ${s.sourceKind}:${s.sourceRef}`,
            data: s,
          }
        }
        case 'remove': {
          if (!a.ref) throw new Error('subscription remove needs an id: subscription remove <id>')
          // A subscription is a synced record keyed by its subscriber (POD-6676):
          // find it among the caller's own, then remove it as a generic record.
          const id = a.ref as string
          const own = await ownSubscriptions(c)
          const found = own.find((row) => row.id === id)
          if (!found) return { text: `no such subscription: ${id}`, data: { removed: false } }
          await submitNow(c as unknown as SyncSubmitTransport, 'records.subscription.remove', {
            id: subscriptionRowIdOf(found),
          })
          return { text: `removed ${id}`, data: { removed: true } }
        }
        case 'list': {
          const rows = await ownSubscriptions(c)
          const fmt = (s: (typeof rows)[number]) => {
            const deliver =
              [s.deliverNudge && 'nudge', s.deliverNotify && 'notify'].filter(Boolean).join(',') ||
              'none'
            return `${s.id} ${s.event} <- ${s.sourceKind}:${s.sourceRef}${s.enabled ? '' : ' (disabled)'} [${deliver}]`
          }
          return {
            text: rows.length ? rows.map(fmt).join('\n') : '(no subscriptions)',
            data: rows,
          }
        }
        default:
          throw new Error(`unknown subscription subcommand: ${a.sub}`)
      }
    },
  },
  {
    name: 'search',
    summary: `Search issues: search <text> or --text, plus --status --priority --type --label --assignee …; everyone's by default; ${ASSIGNEE_HELP}. Shows the first --limit hits (default ${ISSUE_LISTING_LIMIT_DEFAULT}, at most ${ISSUE_LISTING_LIMIT_MAX}).`,
    args: z.strictObject({
      ...optRepo,
      ...assigneeArg,
      ...limitArg,
      text: z.string().optional(),
      status: z.string().optional(),
      priority: z.coerce.number().int().optional(),
      type: z.string().optional(),
      label: z.string().optional(),
    }),
    // `search scroll` ≡ `search --text scroll` (POD-9010): the word was dropped before, and
    // the search ran with no filter at all.
    positionals: ['text'],
    async run(c, a) {
      const shown = (a.limit as number | undefined) ?? ISSUE_LISTING_LIMIT_DEFAULT
      const rows = (await c.issues.search.query({ ...a, limit: shown + 1 } as never)) as Row[]
      return limitedResult(
        rows,
        shown,
        'last',
        '(no matches)',
        'narrow the search or raise --limit',
      )
    },
  },
  {
    name: 'stats',
    summary: 'Project stats (total/open/closed/ready/blocked/deferred).',
    args: z.strictObject(optRepo),
    async run(c, a) {
      const s = (await c.issues.stats.query(a as { repoPath?: string })) as Record<string, number>
      return {
        text: Object.entries(s)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n'),
        data: s,
      }
    },
  },
  {
    name: 'delete',
    summary: 'Soft-delete an issue and tombstone its sessions (maintainer): delete <id>.',
    args: z.strictObject({ id: idArg }),
    positionals: ['id'],
    async run(c, a) {
      const r = (await c.issues.delete.mutate({ id: a.id as string })) as unknown
      return { text: `deleted ${a.id}`, data: r }
    },
  },
  {
    name: 'restore',
    summary: 'Restore an issue and its sessions as exited records: restore <id>.',
    args: z.strictObject({ id: idArg }),
    positionals: ['id'],
    async run(c, a) {
      const r = (await c.issues.restore.mutate({ id: a.id as string })) as unknown
      return { text: `restored ${a.id}`, data: r }
    },
  },
  {
    name: 'label',
    summary:
      "Set an issue's labels (replaces): label <id> --labels a,b,c. Use labels from `podium issue labels`; --create-label adds ones that do not exist yet.",
    args: z.strictObject({ id: idArg, labels: z.string(), createLabel: z.boolean().optional() }),
    positionals: ['id'],
    async run(c, a) {
      const labels = String(a.labels)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const w = (await c.issues.setLabels.mutate({
        id: a.id as string,
        labels,
        ...(a.createLabel ? { createLabels: true } : {}),
      })) as {
        labels: string[]
      }
      return { text: `labels: ${w.labels.join(', ') || '(none)'}`, data: w }
    },
  },
  {
    name: 'share',
    summary: 'Share an issue with a user: share <id> <grantee> --verb read|write|manage.',
    args: z.strictObject({
      id: idArg,
      grantee: z.string(),
      verb: z.enum(['read', 'write', 'manage']).default('read'),
    }),
    positionals: ['id', 'grantee'],
    async run(c, a) {
      const data = await c.issues.share.mutate({
        id: a.id as string,
        grantee: a.grantee as string,
        verb: a.verb as 'read' | 'write' | 'manage',
      })
      return { text: 'shared ' + String(a.id) + ' with ' + String(a.grantee), data }
    },
  },
  {
    name: 'unshare',
    summary: 'Revoke issue sharing: unshare <id> <grantee> --verb read|write|manage.',
    args: z.strictObject({
      id: idArg,
      grantee: z.string(),
      verb: z.enum(['read', 'write', 'manage']).default('read'),
    }),
    positionals: ['id', 'grantee'],
    async run(c, a) {
      const data = await c.issues.unshare.mutate({
        id: a.id as string,
        grantee: a.grantee as string,
        verb: a.verb as 'read' | 'write' | 'manage',
      })
      return { text: 'unshared ' + String(a.id) + ' from ' + String(a.grantee), data }
    },
  },
  {
    name: 'defer',
    summary: 'Defer an issue until a date: defer <id> --until 2026-07-01.',
    args: z.strictObject({ id: idArg, until: z.string() }),
    positionals: ['id'],
    async run(c, a) {
      const i = (await c.issues.defer.mutate({
        id: a.id as string,
        until: a.until as string,
      })) as unknown
      return { text: `deferred ${a.id} until ${a.until}`, data: i }
    },
  },
  {
    name: 'undefer',
    summary: "End an issue's snooze: undefer <id> (floats it back to the top of WORK).",
    args: z.strictObject({ id: idArg }),
    positionals: ['id'],
    async run(c, a) {
      const i = (await c.issues.undefer.mutate({ id: a.id as string })) as unknown
      return { text: `undeferred ${a.id}`, data: i }
    },
  },
  {
    name: 'needs-human',
    summary:
      'Flag an issue as needing a human decision: needs-human <id> [--question "…"] ' +
      '[--options "Yes|No|Later"] [--asked-by <sessionId>]. Options are |-separated ' +
      'suggested answers rendered as chips — in the Task dock on web, the Tray on ' +
      'mobile. asked-by defaults to your own ' +
      'session and is server-authoritative: agents may not attribute to another session ' +
      '(operator-only).',
    args: z.strictObject({
      id: idArg,
      question: z.string().optional(),
      options: z.string().optional(),
      'asked-by': z.string().optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      const options = a.options
        ? String(a.options)
            .split('|')
            .map((s) => s.trim())
            .filter(Boolean)
        : []
      const i = (await c.issues.setNeedsHuman.mutate({
        id: a.id as string,
        ...(a.question ? { question: a.question as string } : {}),
        ...(options.length > 0 ? { options } : {}),
        ...(a['asked-by'] ? { askedBy: a['asked-by'] as string } : {}),
      })) as unknown
      return { text: `flagged ${a.id} for human`, data: i }
    },
  },
  {
    name: 'answer-question',
    summary:
      "Answer an issue's pending needs-human question and clear the flag: " +
      'answer-question <id> <answer>. Delivered to the asking session (menu digits ' +
      'when a native menu is up, chat message otherwise); fails without clearing ' +
      'when it cannot be delivered.',
    args: z.strictObject({ id: idArg, answer: z.string() }),
    positionals: ['id', 'answer'],
    async run(c, a) {
      const r = (await c.issues.answerQuestion.mutate({
        id: a.id as string,
        answer: a.answer as string,
      })) as { deliveredVia?: string }
      return { text: `answered ${a.id} (via ${r.deliveredVia ?? 'unknown'})`, data: r }
    },
  },
  {
    name: 'clear-needs-human',
    summary: 'Clear the needs-human flag: clear-needs-human <id>.',
    args: z.strictObject({ id: idArg }),
    positionals: ['id'],
    async run(c, a) {
      const i = (await c.issues.clearNeedsHuman.mutate({ id: a.id as string })) as unknown
      return { text: `cleared needs-human on ${a.id}`, data: i }
    },
  },
  {
    name: 'supersede',
    summary:
      'Supersede <old> with <new>: supersede <oldId> <newId>. Agents: in-subtree, or confirm with --outside-scope.',
    args: z.strictObject({ oldId: idArg, newId: idArg }),
    positionals: ['oldId', 'newId'],
    async run(c, a) {
      const i = (await c.issues.supersede.mutate({
        oldId: a.oldId as string,
        newId: a.newId as string,
      })) as unknown
      return { text: `${a.oldId} superseded by ${a.newId}`, data: i }
    },
  },
  {
    name: 'duplicate',
    summary:
      'Mark a duplicate: duplicate <id> <canonicalId>. Agents: in-subtree, or confirm with --outside-scope.',
    args: z.strictObject({ id: idArg, canonicalId: idArg }),
    positionals: ['id', 'canonicalId'],
    async run(c, a) {
      const i = (await c.issues.duplicate.mutate({
        id: a.id as string,
        canonicalId: a.canonicalId as string,
      })) as unknown
      return { text: `${a.id} marked duplicate of ${a.canonicalId}`, data: i }
    },
  },
  {
    name: 'dep-remove',
    summary:
      'Remove a dependency: dep-remove <fromId> <toId> [--type]. Agents: in-subtree, or confirm with --outside-scope.',
    args: z.strictObject({ fromId: idArg, toId: idArg, type: z.string().optional() }),
    positionals: ['fromId', 'toId'],
    async run(c, a) {
      const i = (await c.issues.depRemove.mutate({
        fromId: a.fromId as string,
        toId: a.toId as string,
        ...(a.type ? { type: a.type as string } : {}),
      })) as unknown
      return { text: `dep removed ${a.fromId} -> ${a.toId}`, data: i }
    },
  },
  {
    name: 'move',
    summary:
      'Reorder siblings: move <id> --before <ref> | --after <ref>. Both issues must share a parent (and repository at the top level). Agents: confirm outside your subtree with --outside-scope.',
    args: z.strictObject({ id: idArg, before: idArg.optional(), after: idArg.optional() }),
    positionals: ['id'],
    async run(c, a) {
      if ((a.before !== undefined) === (a.after !== undefined)) {
        throw new Error('pass exactly one of --before or --after')
      }
      const i = await c.issues.move.mutate({
        id: a.id as string,
        ...(a.before !== undefined ? { before: a.before as string } : {}),
        ...(a.after !== undefined ? { after: a.after as string } : {}),
      })
      return {
        text: `${a.id} moved ${a.before !== undefined ? `before ${a.before}` : `after ${a.after}`}`,
        data: i,
      }
    },
  },
  {
    name: 'reparent',
    summary:
      "Set/clear an issue's parent: reparent <id> [--parentId <id>] (omit parentId to clear). Agents: in-subtree, or confirm with --outside-scope.",
    args: z.strictObject({ id: idArg, parentId: idArg.optional() }),
    positionals: ['id', 'parentId'],
    async run(c, a) {
      const i = (await c.issues.reparent.mutate({
        id: a.id as string,
        parentId: (a.parentId as string) ?? null,
      })) as unknown
      return {
        text: a.parentId ? `${a.id} parented to ${a.parentId}` : `${a.id} unparented`,
        data: i,
      }
    },
  },
  {
    name: 'find-duplicates',
    summary: 'Find likely duplicate issues (Jaccard) [--threshold].',
    args: z.strictObject({ ...optRepo, threshold: z.coerce.number().optional() }),
    async run(c, a) {
      const ds = (await c.issues.findDuplicates.query(a as never)) as {
        a: string
        b: string
        score: number
      }[]
      return {
        text: ds.length
          ? ds.map((d) => `${d.a} ~ ${d.b} (${d.score.toFixed(2)})`).join('\n')
          : '(no duplicates)',
        data: ds,
      }
    },
  },
  {
    name: 'graph',
    summary: 'Dependency graph (nodes + edges).',
    args: z.strictObject(optRepo),
    async run(c, a) {
      const g = (await c.issues.graph.query(a as { repoPath?: string })) as {
        nodes: { seq: number; title: string }[]
        edges: { from: string; to: string; type: string }[]
      }
      return { text: `${g.nodes.length} nodes, ${g.edges.length} edges`, data: g }
    },
  },
  {
    name: 'doctor',
    summary: 'Health check (cycles, dangling deps, stale count).',
    args: z.strictObject(optRepo),
    async run(c, a) {
      const d = (await c.issues.doctor.query(a as { repoPath?: string })) as {
        cycles: string[][]
        danglingDeps: unknown[]
        staleCount: number
      }
      return {
        text: `cycles: ${d.cycles.length}, dangling: ${d.danglingDeps.length}, stale: ${d.staleCount}`,
        data: d,
      }
    },
  },
  {
    name: 'preflight',
    summary: 'Pre-PR check (ok if no cycles/dangling deps).',
    args: z.strictObject(optRepo),
    async run(c, a) {
      const p = (await c.issues.preflight.query(a as { repoPath?: string })) as { ok: boolean }
      return { text: p.ok ? 'preflight: OK' : 'preflight: FAIL (run doctor)', data: p }
    },
  },
  {
    name: 'seat',
    summary:
      'Your seat: whether you talk to the user (questions, offers) or which coordinator you ask instead, by issue mail.',
    args: z.strictObject({}),
    async run(c) {
      const seat = (await c.issues.seat.query({})) as { text: string }
      return { text: seat.text, data: seat }
    },
  },
  {
    name: 'stale',
    summary: 'Issues with no activity in N days (--days 30).',
    args: z.strictObject({ ...optRepo, days: z.coerce.number().optional() }),
    async run(c, a) {
      const rows = (await c.issues.stale.query(a as never)) as Row[]
      return listResult(rows, '(none stale)')
    },
  },
  {
    name: 'orphans',
    summary: 'Open issues referenced in commits (implemented-but-open).',
    args: z.strictObject(repoArg),
    async run(c, a) {
      const rows = (await c.issues.orphans.query({ repoPath: a.repoPath as string })) as {
        seq: number
        title: string
        ref: string
      }[]
      return {
        text: rows.length
          ? rows.map((r) => `#${r.seq} ${r.title} (${r.ref})`).join('\n')
          : '(no orphans)',
        data: rows,
      }
    },
  },
  {
    name: 'labels',
    summary:
      'The label vocabulary: labels. Apply them with create/label --labels; a new label needs --create-label.',
    args: z.strictObject({}),
    async run(c) {
      const rows = (await c.issues.labelList.query({})) as IssueLabelWire[]
      return {
        text: rows.length
          ? rows
              .map((l) =>
                [l.name, l.color ? `(${l.color})` : '', l.description ? `— ${l.description}` : '']
                  .filter(Boolean)
                  .join(' '),
              )
              .join('\n')
          : '(no labels yet)',
        data: rows,
      }
    },
  },
  {
    name: 'count',
    summary: 'Counts grouped by stage/priority/type/assignee.',
    args: z.strictObject(optRepo),
    async run(c, a) {
      const ct = (await c.issues.count.query(a as { repoPath?: string })) as {
        byStage: Record<string, number>
        byType: Record<string, number>
      }
      return {
        text: `by stage: ${JSON.stringify(ct.byStage)}\nby type: ${JSON.stringify(ct.byType)}`,
        data: ct,
      }
    },
  },
  {
    name: 'prime',
    summary:
      "Print this session's issue context (bound issue + children/blockers, or ready-work lobby). On a shared instance it names the person you act for, the task's assignee and your scope, and the lobby lists your person's ready work unless --assignee says otherwise.",
    args: z.strictObject({ ...optRepo, ...assigneeArg }),
    async run(c, a) {
      const text = (await c.issues.prime.query(
        a as { repoPath?: string; assignee?: string },
      )) as string
      return { text, data: { prime: text } }
    },
  },
  {
    name: 'events',
    summary: `Event log since a cursor: events --since <id> [--kind a,b] [--subject POD-12] [--limit n]. Returns at most ${ISSUE_EVENTS_DEFAULT_LIMIT} events per call; page with --since <last id>.`,
    args: z.strictObject({
      since: z.coerce.number().int().min(0).default(0),
      kind: z.string().optional(),
      subject: z.string().optional(),
      repoPath: z.string().optional(),
      limit: z.coerce.number().int().optional(),
    }),
    async run(c, a) {
      const kinds = a.kind
        ? String(a.kind)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined
      // Send the limit explicitly even when unset: a full page is how we detect
      // truncation, so the CLI must KNOW the cap the server applied (POD-1342).
      const limit = (a.limit as number | undefined) ?? ISSUE_EVENTS_DEFAULT_LIMIT
      const rows = (await c.issues.events.query({
        since: a.since as number,
        ...(kinds?.length ? { kinds } : {}),
        ...(a.repoPath ? { repoPath: a.repoPath as string } : {}),
        ...(a.subject ? { subject: a.subject as string } : {}),
        limit,
      })) as { id: number; ts: string; kind: string; subject: string; payload: unknown }[]
      const lines = rows.map(
        (e) => `[${e.id}] ${e.ts} ${e.kind} ${e.subject} ${JSON.stringify(e.payload)}`,
      )
      // A full page means there are probably more: without this the log simply
      // stopped at 200 with no sign the tail was cut off.
      if (rows.length >= limit) {
        const next = [
          `podium issue events --since ${rows[rows.length - 1]!.id}`,
          kinds?.length ? `--kind ${kinds.join(',')}` : '',
          a.subject ? `--subject ${a.subject as string}` : '',
          a.limit != null ? `--limit ${limit}` : '',
        ]
          .filter(Boolean)
          .join(' ')
        const truncationNotice = `TRUNCATED: hit the ${limit}-event limit; there may be more.`
        lines.push('', truncationNotice, `  Next page: ${next}`)
        lines.unshift(truncationNotice, '')
      }
      return { text: lines.length ? lines.join('\n') : '(no events)', data: rows }
    },
  },
  {
    name: 'state',
    summary:
      'One-paragraph "where things stand" the USER reads in the issue sidebar — update whenever the situation changes: state <id> [--set "…"]. No flags = print.',
    args: z.strictObject({ id: idArg, set: z.string().optional() }),
    positionals: ['id'],
    async run(c, a) {
      // The seam is structural, so this reads `unknown` and casts at the use site
      // like every other body here — but the cast PICKS its four members off
      // `IssueReport` instead of respelling their types. Both procedures answer with
      // the wire issue, so a hand-written copy would be a second declaration of
      // the same four fields, free to drift from the wire without anything saying
      // so (`scripts/representation-audit.ts`). The optionality is unchanged: all
      // three tail members are `.optional()` on the wire too.
      const i = (
        a.set != null
          ? await c.issues.setState.mutate({ id: a.id as string, text: a.set as string })
          : await c.issues.get.query({ id: a.id as string })
      ) as Pick<IssueReport, 'seq' | 'displayRef' | 'activityNotes' | 'notesUpdatedAt'> | null
      if (!i) throw new Error(`unknown issue ${a.id}`)
      // Self-reference nudge (POD-389): the state paragraph is read inside this
      // issue's own sidebar panel, so naming the issue in it is pure redundancy.
      // Advisory — the state is already saved; this only says how to write it.
      const ref = i.displayRef ?? `#${i.seq}`
      const nudge =
        a.set != null && bareSelfRefCount(a.set as string, ref) > 0
          ? `\n\n${selfRefNudge(ref, 'state paragraph')}`
          : ''
      return {
        text: i.activityNotes
          ? `${i.activityNotes}${i.notesUpdatedAt ? `\n(updated ${i.notesUpdatedAt})` : ''}${nudge}`
          : `(no state posted)${nudge}`,
        data: i.activityNotes
          ? { text: i.activityNotes, updatedAt: i.notesUpdatedAt ?? null }
          : null,
      }
    },
  },
  {
    name: 'todo',
    summary:
      'Human-facing todo list shown to the USER in the issue sidebar (keep it updated so they know what is left): todo <id> [--add "…"] [--done n] [--undone n] [--remove n] [--clear]. No flags = print it.',
    args: z.strictObject({
      id: idArg,
      add: z.string().optional(),
      done: z.coerce.number().int().min(1).optional(),
      undone: z.coerce.number().int().min(1).optional(),
      remove: z.coerce.number().int().min(1).optional(),
      clear: z.boolean().optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      const op =
        a.add != null
          ? { op: 'todo-add', text: a.add, itemId: crypto.randomUUID() }
          : a.done != null
            ? { op: 'todo-done', index: a.done }
            : a.undone != null
              ? { op: 'todo-undone', index: a.undone }
              : a.remove != null
                ? { op: 'todo-remove', index: a.remove }
                : a.clear === true
                  ? { op: 'todo-clear' }
                  : null
      const i = (
        op
          ? await c.issues.panelApply.mutate({ id: a.id as string, ...op } as never)
          : await c.issues.get.query({ id: a.id as string })
      ) as {
        seq: number
        panel?: { todos: { text: string; done: boolean }[] }
      } | null
      if (!i) throw new Error(`unknown issue ${a.id}`)
      const todos = i.panel?.todos ?? []
      const text = todos.length
        ? todos.map((t, n) => `${n + 1}. [${t.done ? 'x' : ' '}] ${t.text}`).join('\n')
        : '(no human todos)'
      return { text, data: todos }
    },
  },
  {
    name: 'artifact',
    summary:
      'Attach review files to the issue: artifact <id> --add <local-file-or-directory> [--name <stable-name>] [--title "…"], or --add - --name report.md for stdin, or --content "…" --name report.md for generated text. Files are uploaded to permanent server storage; no worktree or commit is required. Relative files resolve from the CLI current directory; absolute sources use their basename as the attachment name. Re-add the same name to replace a snapshot. Directories preserve HTML and sibling assets. In-process MCP accepts --content; its --add reads only the owning worktree through the daemon. --terminal-evidence preserves the older acknowledged raster screenshot path. --get <n|name> [--file <member>] [--out <path>] reads a stored artifact. --remove n deletes it. No flags lists attachments.',
    args: z.strictObject({
      id: idArg,
      add: z.string().optional(),
      content: z.string().optional(),
      name: z.string().min(1).optional(),
      title: z.string().optional(),
      remove: z.coerce.number().int().min(1).optional(),
      terminalEvidence: z.boolean().optional(),
      /** Which artifact to read back: the printed 1-based index, or its path. */
      get: z.union([z.string(), z.number()]).transform(String).optional(),
      /** One member of a bundle artifact; default is the bundle's entry file. */
      file: z.string().optional(),
      /** Write the bytes here instead of printing them — required for binaries.
       *  The file lands on the machine RUNNING the command, not the server's. */
      out: z.string().optional(),
    }),
    positionals: ['id'],
    async run(c, a, environment) {
      if ([a.add, a.content, a.get, a.remove].filter((value) => value != null).length > 1) {
        throw new Error('choose one of --add, --content, --get or --remove')
      }
      if (a.name != null && a.add == null && a.content == null)
        throw new Error('--name requires --add or --content')
      if (a.title != null && a.add == null && a.content == null)
        throw new Error('--title requires --add or --content')
      if (a.content != null && !a.name) throw new Error('--content requires --name <filename>')
      if (a.terminalEvidence === true && a.content != null)
        throw new Error('--terminal-evidence only applies to --add')
      if (a.terminalEvidence === true && a.add == null)
        throw new Error('--terminal-evidence only applies to --add')
      if (a.get != null) return readArtifact(c, a)
      if (a.file != null || a.out != null) {
        throw new Error('--file and --out only apply to --get')
      }
      if (a.terminalEvidence === true && a.add == null) {
        throw new Error('--terminal-evidence only applies to --add')
      }
      const op =
        a.add != null
          ? {
              op: 'artifact-add',
              path: a.add,
              ...(a.title ? { title: a.title as string } : {}),
              ...terminalEvidenceInput(a),
            }
          : a.remove != null
            ? { op: 'artifact-remove', index: a.remove }
            : null
      const source =
        a.content != null
          ? artifactFromText(a.name as string, a.content as string)
          : a.add != null && a.terminalEvidence !== true && environment?.readArtifactSource
            ? await environment.readArtifactSource(a.add as string, a.name as string | undefined)
            : undefined
      if (a.add === '-' && !source)
        throw new Error('stdin is available in the CLI; use --content --name for MCP')
      if (a.name != null && !source)
        throw new Error('--name is available with CLI uploads or --content')
      const i = (
        source
          ? await uploadArtifact(c, a.id as string, source, a.title as string | undefined)
          : op
            ? await c.issues.panelApply.mutate({ id: a.id as string, ...op } as never)
            : await c.issues.get.query({ id: a.id as string })
      ) as {
        seq: number
        panel?: {
          artifacts: {
            path: string
            title?: string
            addedAt: string
          }[]
        }
      } | null
      if (!i) throw new Error(`unknown issue ${a.id}`)
      const arts = i.panel?.artifacts ?? []
      // Git tracking is deliberately not reported (POD-1284): the bytes live in
      // the server's permanent store, so an uncommitted source file is normal.
      const text = arts.length
        ? arts.map((x, n) => `${n + 1}. ${x.title ? `${x.title} — ` : ''}${x.path}`).join('\n')
        : '(no artifacts)'
      return { text, data: arts }
    },
  },
  {
    name: 'deferred',
    summary:
      'Deferred-work list for the USER to decide on (shown in the issue sidebar): deferred <id> [--add "…"] [--remove n]. No flags = print.',
    args: z.strictObject({
      id: idArg,
      add: z.string().optional(),
      remove: z.coerce.number().int().min(1).optional(),
    }),
    positionals: ['id'],
    async run(c, a) {
      const op =
        a.add != null
          ? { op: 'deferred-add', text: a.add, itemId: crypto.randomUUID() }
          : a.remove != null
            ? { op: 'deferred-remove', index: a.remove }
            : null
      const i = (
        op
          ? await c.issues.panelApply.mutate({ id: a.id as string, ...op } as never)
          : await c.issues.get.query({ id: a.id as string })
      ) as {
        seq: number
        panel?: { deferred: { text: string; addedAt: string }[] }
      } | null
      if (!i) throw new Error(`unknown issue ${a.id}`)
      const items = i.panel?.deferred ?? []
      const text = items.length
        ? items.map((x, n) => `${n + 1}. ${x.text}`).join('\n')
        : '(no deferred work)'
      return { text, data: items }
    },
  },
  {
    name: 'children',
    summary:
      'List subissues of an issue/epic with ready/blocked status: children <id> [--recursive].',
    args: z.strictObject({ id: idArg, recursive: z.boolean().optional() }),
    positionals: ['id'],
    async run(c, a) {
      const rows = (await c.issues.children.query({
        id: a.id as string,
        ...(a.recursive === true ? { recursive: true } : {}),
      })) as (Row & { ready: boolean; blocked: boolean; closedReason?: string })[]
      const mark = (r: (typeof rows)[number]) =>
        r.stage === 'done' || r.closedReason
          ? statusWord(r).toUpperCase()
          : r.blocked
            ? 'BLOCKED'
            : r.ready
              ? 'READY'
              : (r.stage ?? '')
      return {
        text: rows.length
          ? rows.map((r) => `${line(r)} — ${mark(r)}`).join('\n')
          : '(no subissues)',
        data: rows,
      }
    },
  },
  {
    name: 'deps',
    summary:
      "Dependency status within a set of issues: deps [<id>] — an issue/epic's subtree (root included), or the whole repo without an id. Shows per issue what it waits on (open/closed) and what waits on it.",
    args: z.strictObject({ id: idArg.optional(), ...optRepo }),
    positionals: ['id'],
    async run(c, a) {
      const entries = (await c.issues.depReport.query({
        ...(a.id ? { id: a.id as string } : {}),
        ...(a.repoPath ? { repoPath: a.repoPath as string } : {}),
      })) as {
        seq: number
        title: string
        stage: string
        closedReason?: string | null
        priority: number
        closed: boolean
        blocked: boolean
        ready: boolean
        deps: { seq: number; title: string; type: string; closed: boolean }[]
        dependents: { seq: number; title: string; type: string; closed: boolean }[]
      }[]
      const edge = (r: { seq: number; type: string; closed: boolean }) =>
        `#${r.seq} (${r.closed ? 'closed' : 'open'}${r.type === 'blocked-by' ? '' : `, ${r.type}`})`
      const text = entries
        .map((e) => {
          const status = e.closed
            ? statusWord(e).toUpperCase()
            : e.blocked
              ? 'BLOCKED'
              : e.ready
                ? 'READY'
                : e.stage
          const lines = [`${line(e)} — ${status}`]
          if (e.deps.length) lines.push(`  waits on: ${e.deps.map(edge).join(', ')}`)
          if (e.dependents.length) lines.push(`  blocks: ${e.dependents.map(edge).join(', ')}`)
          return lines.join('\n')
        })
        .join('\n')
      return { text: text || '(no issues in set)', data: entries }
    },
  },
  {
    name: 'epic-status',
    summary: 'Epic completion: epic-status <id>.',
    args: z.strictObject({ id: idArg }),
    positionals: ['id'],
    async run(c, a) {
      const e = (await c.issues.epicStatus.query({ id: a.id as string })) as {
        childCount: number
        childDoneCount: number
        complete: boolean
      }
      return {
        text: `${e.childDoneCount}/${e.childCount} done${e.complete ? ' (complete)' : ''}`,
        data: e,
      }
    },
  },
]
