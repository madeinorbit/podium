/**
 * A SESSION'S NAME, WRITTEN AS A REQUEST WRITES IT (POD-8186), for a test that needs a named
 * session: one statement on the row through the api services (`SessionRows`), then the
 * registry's follower has read the change, so a resident copy shows the name as it would after
 * the wake-up.
 */

import type { SessionId } from '@podium/model'
import { type AgentNameOutcome, nameByAgent } from '../modules/sessions/naming'
import type { SessionWriter } from '../modules/sessions/session-lifecycle-types'
import type { SessionRegistry } from '../relay'

/**
 * Until the registry's follower has installed this session's row, as the wake-up of its change
 * makes it do. The feed's own pass may still be ahead: it waits for the wake-up, which a commit
 * publishes after it returns, and installs the same row again.
 */
export async function followerCaughtUp(reg: SessionRegistry, sessionId: SessionId): Promise<void> {
  await reg.sessionFollower.catchUp(sessionId)
}

/** A person names the session (`name` trimmed; empty clears it). */
export async function nameSessionRow(
  reg: SessionRegistry,
  input: { readonly sessionId: SessionId; readonly name: string },
  writer: SessionWriter = reg.modules.sessions.serverWriter,
): Promise<void> {
  await writer.commit({
    write: async (scope) =>
      await reg.services.sessionRows.rename(scope, input.sessionId, { name: input.name }),
  })
  await followerCaughtUp(reg, input.sessionId)
}

/** The agent names its own session: refused against a person's name. */
export async function agentNameRow(
  reg: SessionRegistry,
  input: { readonly sessionId: SessionId; readonly name: string },
  writer: SessionWriter = reg.modules.sessions.serverWriter,
): Promise<AgentNameOutcome> {
  const outcome = await nameByAgent(reg.services.sessionRows, writer, input)
  await followerCaughtUp(reg, input.sessionId)
  return outcome
}
