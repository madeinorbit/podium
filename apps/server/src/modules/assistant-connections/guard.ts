/**
 * WHAT AN ASSISTANT CONNECTION MAY REACH (POD-6313, design §2.1).
 *
 * A connection runs as ADR 9's agent shape with Podium's existing `subtree`
 * scope rooted at its home issue. The issue command layer already enforces that
 * scope for WRITES to an existing issue. Two things differ for a connection, and
 * this guard is where they live — it runs in place of the agent path of
 * `guardIssueCommand` whenever the principal is a connection:
 *
 *  1. READS are bounded too. An agent session may read outside its subtree
 *     because ADR 3 Amendment 1 D20.2 lets it address whatever its human can
 *     see. An assistant outside Podium gets no such ambient view: the home
 *     issue's subtree IS its task list (design §2.1, "Ownership"), so a read
 *     names an issue in that subtree or is refused.
 *  2. There is no `--outside-scope`. A connection cannot knowingly confirm a
 *     write outside its subtree; it is refused, never asked to confirm.
 *
 * And the intersection of ADR 9 D5 A1, at every call: the connection's own
 * scope AND the member's CURRENT rights (`memberCapability`, resolved from the
 * live account row by `resolvePrincipal`). A task reparented under the home
 * issue that the member cannot write is still refused.
 *
 * WHICH COMMANDS. Fail closed: a query is allowed only if it is one of the
 * single-issue reads below and names its issue; a mutation only if its
 * definition names an existing target issue, or it is `create`. Board-wide
 * queries (`list`, `search`, `events`, …) and target-less mutations are refused,
 * because they cannot be bounded to the subtree. `create` is additive: a
 * sub-issue must be filed under an issue inside the subtree, and a top-level
 * create stays allowed because the registry already makes it an inert proposal
 * (registry.ts `create`, [spec:SP-6144]).
 *
 * THE HOME ISSUE ITSELF IS READ-ONLY to the connection. It is the person's
 * control surface — closing it pauses the assistant — so the connection reads
 * it and files tasks under it, and changes only the tasks.
 *
 * The repo allowlist narrows on top: a new issue must be in an allowed repo,
 * and a write to an existing task outside the allowlist is refused. A refusal
 * names the repo by its name, never its absolute path (POD-6348).
 */

import { TRPCError } from '@trpc/server'
import type { ConnectionCommandPrincipal } from '../../command-principal'
import { authorize, checkIssueAccess, type IssueAction } from '../../issue-authz'
import type { IssueCommandAccess } from '../issues/command-ctx'
import { repoBaseName } from './repo-names'

/** Reads that name exactly one issue by `id` and return that issue or its
 *  subtree. Anything else that is a query is refused for a connection. */
const SUBTREE_READS: ReadonlySet<string> = new Set([
  'get',
  'children',
  'tree',
  'deck',
  'comments',
  'artifactRead',
  'epicStatus',
])

/** The guard's view of a command definition. */
export interface ConnectionGuardedDef {
  readonly kind: 'query' | 'mutation' | 'subscription'
  readonly action: IssueAction
  readonly target?: (input: Record<string, unknown>) => string | undefined
}

const refuse = (message: string): TRPCError => new TRPCError({ code: 'FORBIDDEN', message })

function outsideSubtree(id: string): TRPCError {
  return refuse(
    `issue ${JSON.stringify(id)} is outside this assistant's tasks; an assistant connection reaches only its home issue and the tasks under it`,
  )
}

/** The raw target ref the command names, or `undefined` when it names none. */
function rawTargetOf(
  name: string,
  def: ConnectionGuardedDef,
  input: Record<string, unknown>,
): string | undefined {
  if (def.kind === 'query') {
    if (!SUBTREE_READS.has(name)) return undefined
    return typeof input.id === 'string' ? input.id : undefined
  }
  return def.target?.(input)
}

/**
 * Decide one issue command for a connection principal, or throw. Called from
 * `guardIssueCommand`, before the input is parsed, on the raw input — the same
 * point the agent path decides at.
 */
export async function guardConnectionCommand(
  principal: ConnectionCommandPrincipal,
  access: IssueCommandAccess,
  name: string,
  def: ConnectionGuardedDef,
  rawInput: unknown,
): Promise<void> {
  // The connection's own role first: `worker` never reaches a `manage` command.
  if (authorize(principal.capability, def.action) === 'forbidden') {
    throw refuse(`an assistant connection may not '${name}' issues`)
  }
  const input = (rawInput ?? {}) as Record<string, unknown>
  const scopeRepoPath = (await access.getMeta(principal.homeIssueId))?.repoPath ?? undefined

  if (name === 'create') {
    const repoPath = typeof input.repoPath === 'string' ? input.repoPath : undefined
    if (
      principal.repos !== null &&
      (repoPath === undefined || !principal.repos.includes(repoPath))
    ) {
      throw refuse(
        `repo ${repoPath === undefined ? '(none)' : JSON.stringify(repoBaseName(repoPath))} is not one this assistant may use`,
      )
    }
    const rawParent = typeof input.parentId === 'string' ? input.parentId : undefined
    // Top-level: allowed, and forced into an inert proposal by the registry.
    if (rawParent === undefined) return
    // The registry answers an unknown parent itself (nothing persists), so only
    // a parent that exists is checked here.
    const parentId = await access.resolveRef(rawParent, scopeRepoPath).catch(() => undefined)
    if (parentId === undefined || !(await access.has(parentId))) return
    await requireInSubtree(principal, access, parentId)
    // Filing a child changes the parent: the member must be able to write it.
    await checkIssueAccess(
      { capability: principal.memberCapability },
      access,
      name,
      'write',
      parentId,
    )
    return
  }

  const rawTarget = rawTargetOf(name, def, input)
  if (rawTarget === undefined) {
    throw refuse(
      `'${name}' is not available to an assistant connection; it reaches only its home issue and the tasks under it`,
    )
  }
  const targetId = await access.resolveRef(rawTarget, scopeRepoPath)
  // A nonexistent target is the command's own NOT_FOUND, exactly as for agents.
  if (!(await access.has(targetId))) return
  await requireInSubtree(principal, access, targetId)
  if (def.action !== 'read' && targetId === principal.homeIssueId) {
    throw refuse(
      `'${name}' on the home issue is the person's to do; an assistant connection changes only the tasks under it`,
    )
  }
  // The member's CURRENT rights over this very issue (ADR 9 D5 A1).
  await checkIssueAccess(
    { capability: principal.memberCapability },
    access,
    name,
    def.action,
    targetId,
  )
  if (def.action !== 'read' && principal.repos !== null) {
    const repoPath = (await access.getMeta(targetId))?.repoPath
    if (repoPath == null || !principal.repos.includes(repoPath)) {
      throw refuse(
        `issue ${JSON.stringify(targetId)} is in repo ${repoPath == null ? '(none)' : JSON.stringify(repoBaseName(repoPath))}, which this assistant may not use`,
      )
    }
  }
}

async function requireInSubtree(
  principal: ConnectionCommandPrincipal,
  access: IssueCommandAccess,
  id: string,
): Promise<void> {
  if (id === principal.homeIssueId) return
  if ((await access.ancestorIds(id)).includes(principal.homeIssueId)) return
  throw outsideSubtree(id)
}
