/**
 * WHAT AN ASSISTANT CONNECTION MAY REACH (POD-9275, POD-9313).
 *
 * WHAT ITS PERSON MAY, IN THE PROJECTS ALLOWED ON THE CONNECTION. An assistant is another way to
 * use Podium, so it reads and steers its person's tasks, whoever filed them. Two things bound it,
 * for reads and writes alike, and both are read from rows at every call:
 *
 *  - the member's rights as they are now (`memberCapability`, ADR 9 D5 A1);
 *  - the connection's repository list. A task in a repository that is not on it is refused.
 *
 * A connection whose person did not allow that (`allTasks` false: it was connected under the
 * narrower question) reaches only THE TASKS IT STARTED: the ones whose creator, which the server
 * stamps and no write changes, is this connection. Nothing the caller sends says so.
 *
 * This guard takes the place of the agent path of `guardIssueCommand`: an agent session reads the
 * whole workspace (ADR 3 Amendment 1 D20.2) and may confirm a write outside its scope with
 * `--outside-scope`. An assistant outside Podium gets neither, whatever the caller confirmed.
 *
 * WHICH COMMANDS. Closed lists: the reads and writes below. A command added to the issue table
 * is refused until someone adds it here. Deleting, settings, members and credentials are not on
 * them, and neither are board-wide reads (`list`, `search`, `events`): the task list asks for
 * the allowed repositories by id (`assistant-mcp/reads.ts`).
 *
 * `create` without a parent files an ordinary top-level task in the repository it names, as its
 * person would there. With one, the parent must be in reach.
 *
 * A REFUSAL SAYS LITTLE, since what an assistant reads goes to its vendor. An issue out of reach
 * and one that does not exist answer alike. A repository is named, never its path, which carries
 * a home folder and a user name; and only for a task this connection started itself.
 */

import { asMachineId, type IssueId, isIssueClosed } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { type ConnectionCommandPrincipal, connectionActor } from '../../command-principal'
import { authorize, checkIssueAccess, type IssueAction } from '../../issue-authz'
import type { IssueRow } from '../../store/types'
import type { IssueCommandAccess } from '../issues/command-ctx'
import { isIssueRefusal } from '../issues/service/refusal'
import { repoBaseName } from './repo-names'

/** Reads that name one issue by `id` and answer with it or its subtree. */
export const CONNECTION_READS: ReadonlySet<string> = new Set([
  'get',
  'children',
  'tree',
  'deck',
  'comments',
  'artifactRead',
  'epicStatus',
])

/** The name of an assistant's reply to a task; no issue command has it. */
export const CONNECTION_REPLY = 'reply'

/** The name of landing a task's branch; the merge record's own check asks it (POD-9320). */
export const CONNECTION_MERGE = 'merge'

/**
 * What an assistant's `update` may change: the fields `update_task` offers. The patch holds more
 * (the machine, the parent, the archive, the owner), and none of it is reached this way.
 */
export const CONNECTION_UPDATE_FIELDS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'priority',
  'stage',
])

/**
 * Writes on one task. `create` is decided on its own. `addComment`: why a task was
 * stopped, for the person (`stop_task`); it appends, signed as the connection's. `reply` is no
 * issue command: a reply goes out on the member's own paths (mail, the saved answer), so it is
 * decided here as the write on the task it is, before the member acts and again at delivery
 * (POD-9278). `merge` is no issue command either: `action`, which also rebases and opens pull
 * requests, stays refused.
 */
export const CONNECTION_WRITES: ReadonlySet<string> = new Set([
  'start',
  'addSession',
  'stop',
  'close',
  'addComment',
  'update',
  'setLabels',
  CONNECTION_REPLY,
  CONNECTION_MERGE,
])

/** What the guard reads of a command's definition. */
export interface ConnectionGuardedDef {
  readonly action: IssueAction
  readonly target?: (input: Record<string, unknown>) => string | undefined
}

const refuse = (message: string): TRPCError => new TRPCError({ code: 'FORBIDDEN', message })

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/**
 * Decide one issue command for a connection, or throw. Called on the raw input, before it is
 * parsed, at the point where the agent path decides.
 */
export async function guardConnectionCommand(
  principal: ConnectionCommandPrincipal,
  access: IssueCommandAccess,
  name: string,
  def: ConnectionGuardedDef,
  rawInput: unknown,
): Promise<void> {
  const input = (rawInput ?? {}) as Record<string, unknown>
  const creates = name === 'create'
  const reads = CONNECTION_READS.has(name)
  if (!creates && !reads && !CONNECTION_WRITES.has(name)) {
    throw refuse(`'${name}' is not available to an assistant connection`)
  }
  // The connection's own role: `worker` never reaches a `manage` command.
  if (authorize(principal.capability, def.action) === 'forbidden') {
    throw refuse(`an assistant connection may not '${name}' issues`)
  }

  if (creates) {
    await requireRepo(principal, access, text(input.repoPath), text(input.machineId))
    const parent = text(input.parentId)
    if (parent === undefined) return
    const parentId = await resolved(principal, access, parent)
    // An unknown parent and one out of reach answer alike.
    await requireReach(principal, access, parentId, parent)
    // Filing a child changes its parent: the member must be able to write it.
    await requireMember(principal, access, name, 'write', parentId)
    return
  }

  if (name === 'update') {
    const patch = (input.patch ?? {}) as Record<string, unknown>
    const other = Object.keys(patch).find((key) => !CONNECTION_UPDATE_FIELDS.has(key))
    if (other !== undefined) throw refuse(`an assistant connection may not change '${other}'`)
  }
  const ref = reads ? text(input.id) : def.target?.(input)
  if (ref === undefined) throw refuse(`'${name}' needs the id of a task`)
  const targetId = await resolved(principal, access, ref)
  const row = await requireReach(principal, access, targetId, ref)
  if (reads) {
    await requireMember(principal, access, name, 'read', targetId)
    return
  }
  await requireMember(principal, access, name, def.action, targetId)
  // Starting a closed issue, or an agent on it, reopens it, which is the person's to do. A
  // start's run asks here again, so one that waited for its machine cannot bring back a task
  // stopped meanwhile.
  if ((name === 'start' || name === 'addSession') && isIssueClosed(row)) {
    throw refuse('this task is closed; the person can reopen it in Podium')
  }
}

/** May this connection steer `task` now? Throws the guard's refusal when not (POD-9278). */
export async function guardConnectionReply(
  principal: ConnectionCommandPrincipal,
  access: IssueCommandAccess,
  task: IssueId,
): Promise<void> {
  await guardConnectionCommand(
    principal,
    access,
    CONNECTION_REPLY,
    { action: 'write', target: () => task },
    {},
  )
}

const outside = (principal: ConnectionCommandPrincipal, ref: string): TRPCError =>
  refuse(
    principal.allTasks
      ? `issue ${JSON.stringify(ref)} is not one of the tasks this assistant may use; the person allows projects in Podium Settings › Connections`
      : `issue ${JSON.stringify(ref)} is not one of this assistant's tasks; it may use only the tasks it started, and the person can allow all their tasks in Podium Settings › Connections`,
  )

/**
 * The issue a caller's ref names. A bare number that several repositories have is refused as any
 * other issue out of reach: the tracker's own words would list where that number exists.
 */
async function resolved(
  principal: ConnectionCommandPrincipal,
  access: IssueCommandAccess,
  ref: string,
): Promise<IssueId> {
  try {
    return await access.resolveRef(ref)
  } catch (error) {
    if (isIssueRefusal(error)) throw outside(principal, ref)
    throw error
  }
}

const notAllowedRepo = (repoPath: string | undefined): TRPCError =>
  refuse(
    `repo ${repoPath ? JSON.stringify(repoBaseName(repoPath)) : '(none)'} is not one this assistant may use`,
  )

/** The repository a new task names: registered in this workspace now, and allowed. */
async function requireRepo(
  principal: ConnectionCommandPrincipal,
  access: IssueCommandAccess,
  repoPath: string | undefined,
  machineId: string | undefined,
): Promise<void> {
  const repoId =
    repoPath === undefined
      ? undefined
      : await access.registeredRepoIdOf(
          repoPath,
          machineId === undefined ? undefined : asMachineId(machineId),
        )
  if (repoId === undefined || (principal.repos !== null && !principal.repos.includes(repoId))) {
    throw notAllowedRepo(repoPath)
  }
}

/** The issue's row, when this connection may use it; else the refusal. One read by key. */
async function requireReach(
  principal: ConnectionCommandPrincipal,
  access: IssueCommandAccess,
  id: IssueId,
  ref: string,
): Promise<IssueRow> {
  const row = await access.getMeta(id)
  // A deleted task is gone for its person too; only they bring it back.
  if (!row || row.deletedAt) throw outside(principal, ref)
  const own = row.createdByActor === connectionActor(principal.connectionId)
  if (!own && !principal.allTasks) throw outside(principal, ref)
  if (principal.repos !== null && !(row.repoId && principal.repos.includes(row.repoId)))
    throw own ? notAllowedRepo(row.repoPath) : outside(principal, ref)
  return row
}

/** The member's own rights over this issue, as they are now (ADR 9 D5 A1). */
const requireMember = async (
  principal: ConnectionCommandPrincipal,
  access: IssueCommandAccess,
  name: string,
  action: IssueAction,
  targetId: string,
): Promise<void> =>
  await checkIssueAccess({ capability: principal.memberCapability }, access, name, action, targetId)
