import type { MachineId, SessionId, UserId } from '@podium/model'
import { type CommandPrincipal, onBehalfOfUser } from './command-principal'
import { mayReachPrivate } from './issue-authz'
import {
  type AsyncMachineRowSource,
  checkMachineUse,
  ownershipSnapshotFromMachines,
} from './machine-access'
import type { SessionsRepository } from './store/sessions'

/** The private-class rule itself: the owner, and only the owner. ONE rule
 *  for sessions everywhere (POD-6283): this is `mayReachPrivate`, which the
 *  session commands, drive gates, relay and mail paths call too, and which the
 *  model's `authorize()` decides as its `private` target class. */
export function isPrivateOwner(
  human: UserId | null | undefined,
  owner: UserId | null | undefined,
): boolean {
  return mayReachPrivate(human, { id: 'session', owner })
}

/** Owner-only reach to private sessions, independent of transport and account role. */
export interface SessionReach {
  /** The person whose sessions the caller reaches: the user, or an agent's delegating human. */
  readonly owner: UserId
  /** The caller may reach this session. */
  reaches(sessionId: SessionId): Promise<boolean>
  /** Which of these sessions the caller may reach, in one batched owner read. */
  reachable(sessionIds: readonly SessionId[]): Promise<ReadonlySet<SessionId>>
}

/** The SessionReach batch rule, also used by views outside the derived query builder. */
export async function ownedSessionIds(
  sessions: Pick<SessionsRepository, 'getSessions'>,
  owner: UserId | null,
  sessionIds: readonly SessionId[],
): Promise<ReadonlySet<SessionId>> {
  const unique = [...new Set(sessionIds)]
  if (owner === null || unique.length === 0) return new Set()
  const rows = await sessions.getSessions(unique)
  return new Set(unique.filter((id) => isPrivateOwner(owner, rows.get(id)?.ownerUserId)))
}

export interface PrivateResourceDeps {
  /** The session row's own owner, or undefined when there is no such session. */
  sessionOwnerUserId(sessionId: SessionId): Promise<UserId | undefined>
  machines: AsyncMachineRowSource & { defaultMachine(): Promise<MachineId> }
}

/** Private-resource decisions bound to ONE caller. */
export interface PrivateResourceAccess {
  /** The caller is the session's owner. A missing session answers false, the
   *  same as somebody else's, so a refusal reads as absence. */
  ownsSession(sessionId: SessionId): Promise<boolean>
  /** The caller may read checkouts on this machine (the default machine when
   *  none is named): it holds `use` there. */
  mayReadMachineFiles(machineId?: MachineId): Promise<boolean>
  /**
   * The caller's standing on each machine it may run on (POD-6300): `custody`
   * where it looks after the machine (its native logins are the caller's),
   * `use` where it only holds a `use` grant on someone else's. Machines it may
   * not run on are absent. The admin role's `manage`/`see` adds nothing here.
   */
  machineStanding(): Promise<ReadonlyMap<MachineId, 'custody' | 'use'>>
}

const NOBODY: PrivateResourceAccess = {
  ownsSession: async () => false,
  mayReadMachineFiles: async () => false,
  machineStanding: async () => new Map(),
}

export function privateResourceAccess(
  deps: PrivateResourceDeps,
  principal: CommandPrincipal | undefined,
): PrivateResourceAccess {
  if (!principal || principal.kind === 'system') return NOBODY
  const human = onBehalfOfUser(principal)
  return {
    ownsSession: async (sessionId) =>
      isPrivateOwner(human, await deps.sessionOwnerUserId(sessionId)),
    mayReadMachineFiles: async (machineId) => {
      const target = machineId ?? (await deps.machines.defaultMachine())
      const ownership = await ownershipSnapshotFromMachines(deps.machines)
      return checkMachineUse(principal, target, ownership) === undefined
    },
    machineStanding: async () => {
      const ownership = await ownershipSnapshotFromMachines(deps.machines)
      const standing = new Map<MachineId, 'custody' | 'use'>()
      for (const row of await deps.machines.ownershipRows()) {
        if (checkMachineUse(principal, row.id, ownership) !== undefined) continue
        standing.set(
          row.id,
          human !== null && ownership.rowFor(row.id)?.owner === human ? 'custody' : 'use',
        )
      }
      return standing
    },
  }
}
