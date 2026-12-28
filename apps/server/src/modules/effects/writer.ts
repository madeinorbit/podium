/**
 * THE WRITER OF AN EFFECT RECORD, AS THEY ARE NOW (ADR 12 D5 E2).
 *
 * A record runs after its create, sometimes much later, so its run asks again
 * who wrote it: the account must still be active, at its current role, and an
 * agent writer (`actor: session:<id>`) must still exist, with its current
 * capability, and an outside assistant (`actor: connection:<id>`, POD-9275) must
 * still be connected. `undefined` means the writer may no longer act; the run
 * refuses. An assistant's record is never run as the member it acts for.
 */

import { asUserId, type SessionId, type WorkspaceId } from '@podium/model'
import {
  type CommandPrincipal,
  connectionOfActor,
  userCommandPrincipal,
} from '../../command-principal'
import type { EffectRow } from '../../store/effects'
import type { UsersRepository } from '../../store/users'
import type { AssistantConnectionService } from '../assistant-connections/service'
import type { SessionLifecycle } from '../sessions/lifecycle'

/** The refusal a run answers when its writer may no longer act. */
export const WRITER_NO_LONGER_ALLOWED = 'The writer may no longer do this.'

/** The writing agent, when an agent wrote it (`session:<id>`). */
export const writingAgentOf = (record: EffectRow): SessionId | undefined =>
  record.actor?.startsWith('session:')
    ? (record.actor.slice('session:'.length) as SessionId)
    : undefined

/** What the writer's check reads: the workspace and its sessions' principals. */
export interface WriterReads {
  readonly workspaceId: WorkspaceId
  readonly sessions: Pick<
    SessionLifecycle,
    'sessionRowExists' | 'principalFor' | 'capabilityForSession'
  >
}

/** Who an assistant's connection may act as now; nobody once it ended or is paused. */
export type ConnectionReads = Pick<AssistantConnectionService, 'resolvePrincipal'>

export async function writerPrincipalNow(
  modules: WriterReads,
  users: Pick<UsersRepository, 'get'>,
  record: EffectRow,
  connections: ConnectionReads,
): Promise<CommandPrincipal | undefined> {
  if (record.createdBy === null) return undefined
  const user = await users.get(record.createdBy)
  if (!user || user.disabledAt) return undefined
  const connection = connectionOfActor(record.actor)
  if (connection !== undefined) {
    const resolved = await connections.resolvePrincipal(connection)
    return resolved.ok ? resolved.principal : undefined
  }
  const agent = writingAgentOf(record)
  if (agent === undefined) {
    return userCommandPrincipal(modules.workspaceId, asUserId(user.id), user.role)
  }
  return await agentCommandPrincipal(modules, agent)
}

/** An agent session's principal as it is now; undefined when it is gone. */
export async function agentCommandPrincipal(
  modules: WriterReads,
  agent: SessionId,
): Promise<CommandPrincipal | undefined> {
  const sessions = modules.sessions
  if (!(await sessions.sessionRowExists(agent))) return undefined
  const principal = await sessions.principalFor(await sessions.capabilityForSession(agent))
  return principal.kind === 'system' ? undefined : principal
}
