/**
 * `get_changes` (POD-9318): what a task changed, read now from the machine that holds the work.
 *
 * One kind of question, `git.read`, asked as the connection's member: the check that the member
 * may use the machine and that the folder is a known checkout is the one the app's git panel
 * passes. Nothing is kept: any process asks the machine through its link holder.
 *
 * WHAT IS COMPARED ({@link rangeOf}):
 *  - a task with a branch: its checkout, uncommitted work included, against the merge base with
 *    its parent branch; with the checkout gone, the branch itself;
 *  - a landed task: the commits its landing added, from the parent branch's own history on that
 *    machine. A landing that history does not show (made elsewhere, rewritten) is said, not
 *    guessed;
 *  - a task without a branch, which works in the repository's shared folder: the uncommitted changes
 *    there, with the note that they may be other work's too.
 *
 * A MACHINE THAT CANNOT ANSWER IS AN ANSWER: `available` false, with the reason, beside what
 * Podium knows by itself (whether it landed). git's own words are not passed on: they name folders.
 */

import { type MachineId, parsePorcelainStatus } from '@podium/model'
import { type GitReadOp, MACHINE_QUERY_KINDS, type MachineQueryReason } from '@podium/protocol'
import { isMachineQueryRefused } from '../machine-queries/refusal'
import {
  agentTextSchema,
  NULLABLE_COUNT,
  NULLABLE_TEXT,
  OFFSET_ARGUMENT,
  pageOf,
  READ_ONLY,
  resultWithAgentText,
  shownText,
  TASK_ARGUMENT,
} from './results'
import {
  issueUrl,
  literal,
  mergeView,
  quoted,
  readTask,
  type TaskReport,
  ToolRefusal,
  textResult,
} from './task-tools'
import type { AssistantTool, AssistantToolContext } from './tools'

/** The most files one answer lists. */
export const CHANGED_FILES_MAX = 200

type Scope = 'branch' | 'landed' | 'shared-folder'

export type UnavailableReason =
  | 'not-started'
  | 'machine-offline'
  | 'machine-busy'
  | 'machine-needs-update'
  | 'no-access'
  | 'machine-unknown'
  | 'landing-not-found'
  | 'shared-folder'
  | 'too-large'
  | 'git-failed'

/** Why the changes cannot be shown; its words are ours, for the assistant. */
class Unavailable extends Error {
  constructor(
    readonly reason: UnavailableReason,
    message: string,
  ) {
    super(message)
  }
}

export interface ChangedFile {
  readonly change: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked'
  /** Null for a binary file, and for an untracked one, whose lines nobody counted. */
  readonly added: number | null
  readonly removed: number | null
  readonly path: string
  readonly oldPath?: string
}

const CHANGE_OF: Record<string, ChangedFile['change']> = {
  A: 'added',
  C: 'added',
  D: 'deleted',
  R: 'renamed',
}

/** `git diff --raw --numstat -z`: the kinds first, then the counts. */
export function parseChangedFiles(output: string): ChangedFile[] {
  const fields = output.split('\0')
  const kinds = new Map<string, ChangedFile['change']>()
  const files: ChangedFile[] = []
  for (let at = 0; at < fields.length; at++) {
    const field = fields[at] ?? ''
    if (field.startsWith(':')) {
      const letter = field.split(' ').at(-1)?.charAt(0) ?? ''
      // A rename or a copy names the old path, then the new one.
      if (letter === 'R' || letter === 'C') at += 1
      at += 1
      kinds.set(fields[at] ?? '', CHANGE_OF[letter] ?? 'modified')
      continue
    }
    const counts = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field)
    if (!counts) continue
    const count = (text: string | undefined) => (text === '-' ? null : Number(text))
    let path = counts[3] ?? ''
    let oldPath: string | undefined
    if (path === '') {
      oldPath = fields[at + 1]
      path = fields[at + 2] ?? ''
      at += 2
    }
    const change = kinds.get(path) ?? 'modified'
    files.push({
      change,
      added: count(counts[1]),
      removed: count(counts[2]),
      path,
      ...(oldPath !== undefined && change === 'renamed' ? { oldPath } : {}),
    })
  }
  return files
}

/** The files `git status` lists as untracked; a new folder is one entry that ends in a slash. */
export function untrackedFiles(status: string): ChangedFile[] {
  return status
    .split('\n')
    .filter((line) => line.startsWith('?? '))
    .map((line) => ({ change: 'untracked', added: null, removed: null, path: line.slice(3) }))
}

type Git = (op: GitReadOp, cwd: string, args?: Record<string, string>) => Promise<string>

const NEEDS_UPDATE: ReadonlySet<MachineQueryReason> = new Set([
  'machine-too-old',
  'unknown-kind',
  // An older daemon does not know the operation and calls the request malformed.
  'invalid',
])
const PASSING: ReadonlySet<MachineQueryReason> = new Set([
  'busy',
  'workspace-rate-limited',
  'timeout',
  'link-lost',
  'cancelled',
])

function unavailableOf(reason: MachineQueryReason, machine: string): Unavailable {
  if (reason === 'machine-offline')
    return new Unavailable(
      'machine-offline',
      `The work is on the machine ${machine}, which is offline. Its changes can be read when it is online again.`,
    )
  if (NEEDS_UPDATE.has(reason))
    return new Unavailable(
      'machine-needs-update',
      `The Podium on the machine ${machine} is too old to answer this. Update it, then ask again.`,
    )
  if (PASSING.has(reason))
    return new Unavailable(
      'machine-busy',
      `The machine ${machine} did not answer in time. Try again in a moment.`,
    )
  if (reason === 'forbidden')
    return new Unavailable(
      'no-access',
      `The person may not read this checkout on the machine ${machine}.`,
    )
  if (reason === 'result-too-large')
    return new Unavailable('too-large', 'This is too large to read at once.')
  return new Unavailable('git-failed', `git on the machine ${machine} could not answer.`)
}

function gitOf(ctx: AssistantToolContext, machineId: MachineId, machine: string): Git {
  return async (op, cwd, args) => {
    let answer: { ok: boolean; output: string }
    try {
      answer = await ctx.services.machineQueries.ask(
        MACHINE_QUERY_KINDS.gitRead,
        machineId,
        { op, cwd, ...(args ? { args } : {}) },
        { member: ctx.principal.onBehalfOf },
      )
    } catch (error) {
      if (isMachineQueryRefused(error)) throw unavailableOf(error.reason, machine)
      throw error
    }
    if (!answer.ok) throw unavailableOf('failed', machine)
    return answer.output
  }
}

interface Range {
  readonly scope: Scope
  readonly cwd: string
  readonly base: string
  /** The end of the range; absent: the checkout, with its uncommitted changes. */
  readonly to?: string
}

async function rangeOf(report: TaskReport, landed: boolean, git: Git): Promise<Range> {
  const { branch, parentBranch, worktreePath, repoPath } = report
  if (landed) {
    const tip =
      report.landedSha ??
      (branch
        ? (await git('revParseVerify', repoPath, { ref: branch }).catch(ignoreGit))?.trim()
        : undefined)
    const history = tip
      ? ((await git('branchReflog', repoPath, { branch: parentBranch }).catch(ignoreGit)) ?? '')
          .split('\n')
          .filter(Boolean)
      : []
    // Newest first: the entry after the landing is where the parent branch stood before it.
    const at = tip ? history.indexOf(tip) : -1
    const before = at < 0 ? undefined : history[at + 1]
    if (!tip || !before)
      throw new Unavailable(
        'landing-not-found',
        'The task landed, but the machine’s history no longer shows which commits it brought. The person can look at the branch history in Podium.',
      )
    return { scope: 'landed', cwd: repoPath, base: before, to: tip }
  }
  if (worktreePath) return { scope: 'branch', cwd: worktreePath, base: parentBranch }
  if (branch) return { scope: 'branch', cwd: repoPath, base: parentBranch, to: branch }
  if ((report.sessions ?? []).length === 0)
    throw new Unavailable(
      'not-started',
      'No agent has worked on this task yet, so it has no changes.',
    )
  return { scope: 'shared-folder', cwd: repoPath, base: 'HEAD' }
}

/** A read git itself failed is no value; a machine that cannot answer still ends the call. */
function ignoreGit(error: unknown): undefined {
  if (error instanceof Unavailable && error.reason === 'git-failed') return undefined
  throw error
}

/** The machine that holds the work: the task's own, or the only one with its repository. */
async function machineOf(ctx: AssistantToolContext, report: TaskReport): Promise<MachineId> {
  if (report.machineId) return report.machineId as MachineId
  const holding = new Set(
    (await ctx.reads.repos())
      .filter((repo) => repo.path === report.repoPath)
      .map((repo) => repo.machineId),
  )
  const [only] = holding
  if (!only || holding.size !== 1)
    throw new Unavailable('machine-unknown', 'Podium does not know which machine holds this work.')
  return only
}

/** An untracked file as the diff that adds it, as the app shows one. */
async function untrackedDiff(
  ctx: AssistantToolContext,
  machineId: MachineId,
  machine: string,
  cwd: string,
  path: string,
): Promise<string> {
  if (path.endsWith('/')) return 'A new folder that git does not track yet; it has no diff.\n'
  try {
    const answer = await ctx.services.machineQueries.ask(
      MACHINE_QUERY_KINDS.fileRead,
      machineId,
      { root: cwd, path },
      { member: ctx.principal.onBehalfOf },
    )
    if (answer.binary) return 'A new binary file.\n'
    if (answer.tooLarge) throw unavailableOf('result-too-large', machine)
    if (!answer.ok || answer.content === undefined) throw unavailableOf('failed', machine)
    const lines = answer.content.replace(/\n$/, '').split('\n')
    return [
      '--- /dev/null',
      `+++ b/${path}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
      '',
    ].join('\n')
  } catch (error) {
    if (isMachineQueryRefused(error)) throw unavailableOf(error.reason, machine)
    throw error
  }
}

const countOf = (output: string | undefined): number | null => {
  const count = Number.parseInt(output ?? '', 10)
  return Number.isFinite(count) ? count : null
}

interface Read {
  readonly machine: string
  readonly scope: Scope
  readonly ahead: number | null
  readonly behind: number | null
  /** The last commit of what is shown. */
  readonly tip: string | null
  /** Files with changes no commit holds yet; null where only commits are shown. */
  readonly uncommitted: number | null
  readonly files: readonly ChangedFile[]
  /** The whole patch asked for; `tooLarge` instead when the machine cannot send it at once. */
  readonly diff?: string
  readonly diffTooLarge?: true
}

async function readChanges(
  ctx: AssistantToolContext,
  report: TaskReport,
  landed: boolean,
  want: { all: boolean; file?: string | undefined },
): Promise<Read> {
  const machineId = await machineOf(ctx, report)
  const machine = quoted(await ctx.services.machines.machineName(machineId), 80)
  const git = gitOf(ctx, machineId, machine)
  const range = await rangeOf(report, landed, git)
  // What lies there is any work's, and this connection reads only what it started.
  if (range.scope === 'shared-folder' && !ctx.principal.allTasks)
    throw new Unavailable(
      'shared-folder',
      'The task has no branch of its own: it works in the project’s shared folder, where other work’s changes lie too, and this assistant may read only the tasks it started. The person can allow all their tasks in Podium: Settings › Connections.',
    )
  const { cwd, base, to } = range
  const span = { base, ...(to ? { to } : {}) }
  const head = to ?? 'HEAD'
  const counted = async (from: string, until: string) =>
    range.scope === 'branch'
      ? countOf(await git('revListCount', cwd, { from, to: until }).catch(ignoreGit))
      : null
  const [tracked, status, ahead, behind, tip] = await Promise.all([
    git('changedFiles', cwd, span),
    to ? '' : git('statusProbe', cwd),
    counted(base, head),
    counted(head, base),
    git('revParseVerify', cwd, { ref: head }).catch(ignoreGit),
  ])
  const files = [...parseChangedFiles(tracked), ...untrackedFiles(status)]
  const read: Read = {
    machine,
    scope: range.scope,
    ahead,
    behind,
    tip: tip?.trim() || null,
    uncommitted: to ? null : parsePorcelainStatus(status).dirtyPaths.length,
    files,
  }
  if (want.file !== undefined) {
    const file = files.find((each) => each.path === want.file)
    if (!file)
      throw new ToolRefusal(
        `${report.displayRef} did not change ${literal(want.file)}; call get_changes with only the task to see the changed files`,
      )
    const diff =
      file.change === 'untracked'
        ? untrackedDiff(ctx, machineId, machine, cwd, file.path)
        : git('changesDiff', cwd, {
            ...span,
            path: file.path,
            ...(file.oldPath ? { oldPath: file.oldPath } : {}),
          })
    return { ...read, ...(await bounded(diff)) }
  }
  return want.all ? { ...read, ...(await bounded(git('changesDiff', cwd, span))) } : read
}

/** A patch too large to send leaves the list of files standing. */
async function bounded(diff: Promise<string>): Promise<Pick<Read, 'diff' | 'diffTooLarge'>> {
  try {
    return { diff: await diff }
  } catch (error) {
    if (error instanceof Unavailable && error.reason === 'too-large') return { diffTooLarge: true }
    throw error
  }
}

const SCOPE_WORDS: Record<Scope, string> = {
  branch: 'everything on the task’s branch, uncommitted work included',
  landed: 'the commits that landed',
  'shared-folder':
    'uncommitted changes in the repository’s shared folder; the task has no branch of its own, so other work’s changes may be among them',
}

const FILE_SCHEMA = {
  type: 'object',
  properties: {
    change: {
      type: 'string',
      enum: ['added', 'modified', 'deleted', 'renamed', 'untracked'],
      description: 'untracked: a new file the agent has not added to git yet.',
    },
    added: {
      ...NULLABLE_COUNT,
      description: 'Lines added; null when not counted (binary, untracked).',
    },
    removed: { ...NULLABLE_COUNT, description: 'Lines removed; null when not counted.' },
    agentText: agentTextSchema('The path in the repository, and the old path of a renamed file.'),
  },
  required: ['change', 'added', 'removed', 'agentText'],
} as const

export const GET_CHANGES_TOOL: AssistantTool = {
  name: 'get_changes',
  title: 'Show what a task changed',
  description:
    'What a task changed in the code: the changed files with added and removed lines, how far its branch is ahead of and behind its parent branch, and whether it landed. Use it for "what did it change?" and "can I see it?". Call it with only the task first; then with "file" for one file\'s diff, or "diff": true for all of it. It is read now from the machine that holds the work; when that machine is offline, "available" is false and "unavailable" says why. It changes nothing.',
  inputSchema: {
    type: 'object',
    properties: {
      task: TASK_ARGUMENT,
      file: {
        type: 'string',
        minLength: 1,
        maxLength: 4096,
        description: 'The path of one changed file, exactly as listed: its diff.',
      },
      diff: { type: 'boolean', default: false, description: 'True for the diff of every file.' },
      offset: OFFSET_ARGUMENT,
    },
    required: ['task'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string' },
      url: { type: 'string', description: 'The task in Podium.' },
      available: { type: 'boolean', description: 'Whether the changes could be read now.' },
      unavailable: {
        type: 'object',
        description: 'Why not, when available is false. Tell the person; it is not a fault.',
        properties: { reason: { type: 'string' }, detail: { type: 'string' } },
        required: ['reason', 'detail'],
      },
      scope: {
        type: ['string', 'null'],
        enum: ['branch', 'landed', 'shared-folder', null],
        description:
          'What is shown. branch: all of the task’s branch and its uncommitted work. landed: the commits that landed. shared-folder: uncommitted changes in a folder the task shares, perhaps not all its own.',
      },
      parentBranch: { ...NULLABLE_TEXT, description: 'The branch the task lands on.' },
      ahead: { ...NULLABLE_COUNT, description: 'Commits the parent branch does not have.' },
      behind: { ...NULLABLE_COUNT, description: 'Commits of the parent branch it does not have.' },
      tip: { ...NULLABLE_TEXT, description: 'The last commit of what is shown.' },
      uncommitted: {
        ...NULLABLE_COUNT,
        description:
          'Files with changes that are in no commit yet, among those shown; null when only commits are shown.',
      },
      landed: {
        type: ['boolean', 'null'],
        description: 'Whether it reached the parent branch; null when Podium does not know.',
      },
      totals: {
        type: ['object', 'null'],
        properties: {
          files: { type: 'integer' },
          added: { type: 'integer' },
          removed: { type: 'integer' },
        },
        required: ['files', 'added', 'removed'],
      },
      files: { type: 'array', items: FILE_SCHEMA },
      moreFiles: { type: 'integer', description: 'Changed files left out of the list.' },
      diff: {
        type: 'object',
        description: 'The diff asked for, one page of it.',
        properties: {
          tooLarge: { type: 'boolean', description: 'Too large to read: ask for one file.' },
          totalChars: { type: 'integer' },
          nextOffset: {
            ...NULLABLE_COUNT,
            description: 'Pass as "offset" for more; null: the end.',
          },
          agentText: agentTextSchema('The diff.'),
        },
        required: ['tooLarge', 'totalChars', 'nextOffset', 'agentText'],
      },
    },
    required: [
      'task',
      'url',
      'available',
      'scope',
      'parentBranch',
      'ahead',
      'behind',
      'tip',
      'uncommitted',
      'landed',
      'totals',
      'files',
      'moreFiles',
    ],
  },
  annotations: { title: 'Show what a task changed', ...READ_ONLY },
  async run(args, ctx) {
    const report = await readTask(ctx, String(args.task ?? ''))
    const ref = report.displayRef
    const merge = mergeView(report)
    const file = typeof args.file === 'string' ? args.file : undefined
    const known = {
      task: ref,
      url: issueUrl(ctx, ref),
      parentBranch: merge.parentBranch,
      landed: merge.merged,
    }
    let read: Read
    try {
      read = await readChanges(ctx, report, merge.merged === true, {
        all: args.diff === true,
        file,
      })
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error
      return textResult(
        [
          `The changes of ${ref} cannot be shown now: ${error.message}`,
          ...(merge.merged === true ? ['The task has landed.'] : []),
          known.url,
        ].join('\n'),
        {
          ...known,
          available: false,
          unavailable: { reason: error.reason, detail: error.message },
          scope: null,
          ahead: merge.ahead,
          behind: null,
          tip: null,
          uncommitted: null,
          totals: null,
          files: [],
          moreFiles: 0,
        },
      )
    }

    const sum = (key: 'added' | 'removed') =>
      read.files.reduce((total, each) => total + (each[key] ?? 0), 0)
    const totals = { files: read.files.length, added: sum('added'), removed: sum('removed') }
    const files = read.files.slice(0, CHANGED_FILES_MAX).map(({ path, oldPath, ...counts }) => ({
      ...counts,
      agentText: { path, ...(oldPath ? { oldPath } : {}) },
    }))
    const page =
      read.diff === undefined
        ? undefined
        : pageOf(
            (await shownText(ctx))(read.diff),
            typeof args.offset === 'number' ? args.offset : 0,
          )
    const structured = {
      ...known,
      available: true,
      scope: read.scope,
      ahead: read.ahead,
      behind: read.behind,
      tip: read.tip,
      uncommitted: read.uncommitted,
      totals,
      files,
      moreFiles: read.files.length - files.length,
      ...(page
        ? {
            diff: {
              tooLarge: false,
              totalChars: page.totalChars,
              nextOffset: page.nextOffset,
              agentText: { diff: page.text },
            },
          }
        : read.diffTooLarge
          ? { diff: { tooLarge: true, totalChars: 0, nextOffset: null, agentText: { diff: '' } } }
          : {}),
    }
    const parent = merge.parentBranch ? literal(merge.parentBranch) : 'its parent branch'
    const place =
      read.scope === 'landed'
        ? `Landed on ${parent}.`
        : read.ahead !== null
          ? `Not landed: ${read.ahead} ahead of ${parent}, ${read.behind ?? '?'} behind.`
          : null
    const untracked = read.files.filter((each) => each.change === 'untracked').length
    const words = [
      `${ref} changed ${totals.files} file${totals.files === 1 ? '' : 's'} (+${totals.added} −${totals.removed}): ${SCOPE_WORDS[read.scope]}. Read from ${read.machine}.`,
      ...(place ? [place] : []),
      ...(read.uncommitted ? [`${read.uncommitted} with changes not committed yet.`] : []),
      known.url,
      ...(page || read.diffTooLarge
        ? []
        : files.map(
            (each) =>
              `${each.change} +${each.added ?? '?'} −${each.removed ?? '?'} ${literal(each.agentText.path)}`,
          )),
      ...(structured.moreFiles > 0 ? [`… and ${structured.moreFiles} more files`] : []),
      ...(read.diffTooLarge ? ['The diff is too large to read at once; ask for one file.'] : []),
      ...(page && file === undefined && untracked > 0
        ? [`${untracked} untracked, not in this diff; ask for each with "file".`]
        : []),
      ...(page
        ? [
            page.nextOffset === null
              ? 'The diff ends here.'
              : `More of the diff: offset=${page.nextOffset} of ${page.totalChars} characters.`,
          ]
        : []),
    ].join('\n')
    return page
      ? resultWithAgentText(words, structured.diff?.agentText, structured)
      : textResult(words, structured)
  },
}
