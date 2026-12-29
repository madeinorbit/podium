/**
 * THE SESSION COMMAND GATE ON ROWS (POD-8065, POD-8158): may `principal` command this session,
 * decided from the database alone, so any process serves it, an api process with no session
 * object included. The same three checks as the command plane's {@link commandSessionTarget}:
 * the session's owner (sessions are private), an agent's issue scope, and machine `use` on the
 * session's machine, with the plane's prefix resolution and the plane's answers (absent, a
 * thrown {@link SessionGateRefusal}).
 */
import type { MachineId, SessionId, SessionMeta } from '@podium/model'
import { asIssueId, asSessionId } from '@podium/model'
import type { CommandPrincipal } from '../../command-principal'
import {
  checkMachineUse,
  type MachineOwnershipIndex,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import type { SessionRow, SessionStore } from '../../store'
import { DurableIssueAccessIndex } from '../issues/access-index'
import { commandSessionTarget } from './command-plane'
import type { SessionAccessDeps, SessionTargetRow } from './session-access'

/** What the gate reads: rows of sessions, issues, grants, repos and machines. */
export type SessionGateStore = Pick<
  SessionStore,
  'sessions' | 'issues' | 'grants' | 'repos' | 'machines'
>

/** The session's row, unless it is a tombstone. */
export async function liveSessionRow(
  store: Pick<SessionStore, 'sessions'>,
  id: string,
): Promise<SessionRow | undefined> {
  const row = await store.sessions.getSession(asSessionId(id))
  return row === undefined || row.deletedAt ? undefined : row
}

// A fresh start can lose no conversation only with positive proof. Missing
// references on a legacy row or after an identity collision are insufficient.
export const canStartFresh = (row: SessionRow): boolean =>
  row.conversationBinding === 'never' &&
  !row.resumeValue &&
  !row.hasTranscript &&
  row.originKind === 'spawn'

/** The fields the target gate reads, from the row. */
export const targetRowOf = (row: SessionRow): SessionTargetRow =>
  ({
    sessionId: row.id,
    cwd: row.cwd,
    ...(row.issueId ? { issueId: row.issueId } : {}),
    ...(row.spawnedBy ? { spawnedBy: row.spawnedBy } : {}),
    status: row.status,
    archived: row.archived,
    agentKind: row.agentKind,
    ...((row.resumeKind && row.resumeValue) || canStartFresh(row) ? { resumable: true } : {}),
  }) as SessionTargetRow

/** The session gate's reads, on rows: the owner, the session, a prefix, the issue index. */
export function rowSessionAccess(store: SessionGateStore): SessionAccessDeps {
  const issues = new DurableIssueAccessIndex(store.issues, store.grants, store.repos)
  return {
    ownerOf: async (id) => (await liveSessionRow(store, id))?.ownerUserId,
    sessionById: async (id) => {
      const row = await liveSessionRow(store, id)
      return row === undefined ? undefined : targetRowOf(row)
    },
    sessionIdsWithPrefix: async (prefix) =>
      (await store.sessions.sessionsWithIdPrefix(prefix))
        .filter((row) => !row.deletedAt)
        .map((row) => row.id),
    issues: {
      has: async (id) => await issues.has(asIssueId(id)),
      ancestorIds: async (id) => await issues.ancestorIds(asIssueId(id)),
      issueForCwd: async (cwd) => await issues.issueForCwd(cwd),
    },
  }
}

/** The workspace's machines and their grants as stored: what machine `use` decides on. */
export async function storedMachineOwnership(
  store: Pick<SessionStore, 'machines' | 'grants'>,
): Promise<MachineOwnershipIndex> {
  return await ownershipSnapshotFromMachines({
    ownershipRows: async () => await store.machines.listMachines(),
    grantsForMachines: async (ids) => await store.grants.listForResources('machine', ids),
  })
}

/** May `principal` use `machineId`, by the stored machines and grants. */
export async function mayUseMachineByRows(
  store: Pick<SessionStore, 'machines' | 'grants'>,
  principal: CommandPrincipal,
  machineId: MachineId,
): Promise<boolean> {
  return checkMachineUse(principal, machineId, await storedMachineOwnership(store)) === undefined
}

/**
 * THE PLANE'S GATE, ON ROWS: the session `principal` names (an exact id or an unambiguous
 * prefix) when it may command it with `proc`, with its machine; `undefined` when it is absent
 * or out of the principal's reach (one answer). A refusal past the owner check (an agent's
 * scope, machine `use`, an ambiguous prefix) throws {@link SessionGateRefusal} naming its
 * rule, as the plane's gate does.
 */
export async function rowSessionTarget(
  store: SessionGateStore,
  principal: CommandPrincipal,
  sessionId: SessionId,
  proc: string,
  overrideScope?: boolean,
): Promise<(SessionTargetRow & { readonly machineId: MachineId }) | undefined> {
  const gated = await commandSessionTarget(principal, sessionId, proc, {
    access: rowSessionAccess(store),
    ownership: await storedMachineOwnership(store),
    sessionById: async (id) => {
      const row = await liveSessionRow(store, id)
      return row === undefined
        ? undefined
        : ({ ...targetRowOf(row), machineId: row.machineId } as SessionMeta)
    },
    ...(overrideScope !== undefined ? { overrideScope } : {}),
  })
  const machineId = gated?.row?.machineId
  if (gated === undefined || machineId === undefined) return undefined
  return { ...gated.target, machineId }
}
