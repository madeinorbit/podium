/**
 * WHAT AN ASSISTANT CONNECTION MAY REACH (POD-9275).
 *
 * A connection has ADR 9's agent shape, with the `subtree` scope rooted at its home issue. This
 * guard takes the place of the agent path of `guardIssueCommand`, because two things differ:
 *
 *  1. READS are bounded too. An agent session may read outside its subtree, since it may
 *     address whatever its human sees (ADR 3 Amendment 1 D20.2). An assistant outside Podium
 *     gets no such view: the home issue's subtree IS its task list.
 *  2. There is no `--outside-scope`. A write outside the subtree is refused, never offered for
 *     confirmation, whatever the caller confirmed.
 *
 * And the intersection of ADR 9 D5 A1, at every call: the connection's own scope AND the
 * member's rights as they are now (`memberCapability`).
 *
 * WHICH COMMANDS. Closed lists: the reads and writes below. A command added to the issue table
 * is refused until someone adds it here. Board-wide reads (`list`, `search`, `events`) cannot
 * be bounded to the subtree and are not on the list.
 *
 * `create` files a sub-issue under an issue of the subtree. Without a parent it is allowed too,
 * because the registry files an agent's top-level issue as a proposal that starts nothing.
 *
 * THE HOME ISSUE ITSELF IS READ-ONLY to the connection. It is the person's switch: closing it
 * pauses the assistant.
 *
 * THE REPOSITORIES narrow on top: a new issue goes in a repository registered now and allowed
 * by the policy, and a write to a task in one that is no longer allowed is refused. A refusal
 * names the repository, never its path: the path carries a home folder and a user name, and
 * what an assistant reads goes to its vendor.
 */

import { asMachineId, type IssueId, isIssueClosed } from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { ConnectionCommandPrincipal } from '../../command-principal'
import { authorize, checkIssueAccess, type IssueAction } from '../../issue-authz'
import type { IssueCommandAccess } from '../issues/command-ctx'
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

/**
 * Writes on one task of the subtree. `create` is decided on its own. `addComment`: why a task was
 * stopped, for the person (`stop_task`); it appends, signed as the connection's. `reply` is no
 * issue command: a reply goes out on the member's own paths (mail, the saved answer), so it is
 * decided here as the write on the task it is, before the member acts and again at delivery
 * (POD-9278).
 */
export const CONNECTION_WRITES: ReadonlySet<string> = new Set([
  'start',
  'stop',
  'close',
  'addComment',
  CONNECTION_REPLY,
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
  const homeRepoPath = (await access.getMeta(principal.homeIssueId))?.repoPath ?? undefined

  if (creates) {
    await requireRepo(principal, access, text(input.repoPath), text(input.machineId))
    const parent = text(input.parentId)
    if (parent === undefined) return
    const parentId = await access.resolveRef(parent, homeRepoPath)
    // An unknown parent and one outside the subtree answer alike.
    if (!(await access.has(parentId))) throw outside(parent)
    await requireInSubtree(principal, access, parentId, parent)
    // Filing a child changes its parent: the member must be able to write it.
    await requireMember(principal, access, name, 'write', parentId)
    return
  }

  const ref = reads ? text(input.id) : def.target?.(input)
  if (ref === undefined) throw refuse(`'${name}' needs the id of one of this assistant's tasks`)
  const targetId = await access.resolveRef(ref, homeRepoPath)
  if (!(await access.has(targetId))) throw outside(ref)
  await requireInSubtree(principal, access, targetId, ref)
  if (reads) {
    await requireMember(principal, access, name, 'read', targetId)
    return
  }
  if (targetId === principal.homeIssueId) {
    throw refuse(
      `'${name}' on the home issue is the person's to do; an assistant changes only the tasks under it`,
    )
  }
  await requireMember(principal, access, name, def.action, targetId)
  const row = await access.getMeta(targetId)
  // Starting a closed issue reopens it, which is the person's to do. A start's run asks here
  // again, so one that waited for its machine cannot bring back a task stopped meanwhile.
  if (name === 'start' && row && isIssueClosed(row)) {
    throw refuse('this task is closed; the person can reopen it in Podium')
  }
  if (principal.repos !== null && !(row?.repoId && principal.repos.includes(row.repoId))) {
    throw notAllowedRepo(row?.repoPath)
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

const outside = (ref: string): TRPCError =>
  refuse(
    `issue ${JSON.stringify(ref)} is not one of this assistant's tasks; it reaches only its home issue and the tasks under it`,
  )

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

async function requireInSubtree(
  principal: ConnectionCommandPrincipal,
  access: IssueCommandAccess,
  id: string,
  ref: string,
): Promise<void> {
  if (id === principal.homeIssueId) return
  if ((await access.ancestorIds(id)).includes(principal.homeIssueId)) return
  throw outside(ref)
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
