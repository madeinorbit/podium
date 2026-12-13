/**
 * THE CURATED SESSION NAME SLOT AND ITS PROVENANCE (POD-1396, from POD-1385's
 * god-object audit).
 *
 * One rule, and it is the whole reason this is a module rather than two
 * setters: **a user-set name is sovereign.** `nameSource` records who wrote the
 * name, and that stamp decides every subsequent write:
 *
 *   nameSource 'user'      an agent can NEVER overwrite it. Refused, forever.
 *   nameSource 'agent'     an agent MAY retitle its own earlier name as the
 *                          work becomes clear.
 *   nameSource undefined   nobody has named it; an agent may.
 *
 * Clearing (name = '') also clears the source, so the session becomes unnamed
 * again and an agent may name it — the prime will ask it to.
 *
 * WHY IT IS ONE JOB. The two entry points look like independent setters and are
 * not: they write the SAME slot and are only distinguishable by the provenance
 * rule between them. Splitting them leaves the rule with no home and invites a
 * third writer that honours neither. `normalizeAgentName` belongs here for the
 * same reason — it is the agent path's half of the contract, and `createSession`
 * needs it for a spawner-prescribed name before any session object exists.
 *
 * REFUSAL IS A RETURNED REASON, NEVER A THROW. The CLI prints it and the agent
 * carries on; an exception here would abort a turn over a naming collision.
 */

import { RENAME_REJECTIONS } from '@podium/commands'
import type { SessionId } from '@podium/model'
import { MAX_AGENT_TITLE_LENGTH } from '@podium/protocol'
import type { SessionWriter } from './session-lifecycle-types'
import type { SessionRows } from './session-rows'

export type AgentNameResult = { ok: true; name: string } | { ok: false; reason: string }

/**
 * Collapse whitespace, reject empty / over-long. Shared by the agent self-title
 * path and createSession's spawner-prescribed name.
 *
 * Exported as a free function because `createSession` validates a name BEFORE a
 * Session object exists to mutate — it has no instance to reach through.
 */
export function normalizeAgentName(name: string): AgentNameResult {
  const clean = name.trim().replace(/\s+/g, ' ')
  if (!clean) return { ok: false, reason: 'title is empty' }
  if (clean.length > MAX_AGENT_TITLE_LENGTH) {
    return {
      ok: false,
      reason: `title exceeds ${MAX_AGENT_TITLE_LENGTH} characters — a session title is 3–5 words`,
    }
  }
  return { ok: true, name: clean }
}

/** What an agent's naming answers: the saved name, or the refusal the CLI prints. */
export type AgentNameOutcome =
  | { readonly ok: true; readonly name: string; readonly reason?: undefined }
  | { readonly ok: false; readonly reason: string; readonly name?: string }

/**
 * The AGENT names its own session — `podium session title "…"`, relayed as `sessions.title`
 * and bound to the calling session by the capability — or an agent renames one through
 * `sessions.rename`.
 *
 * Writes the same curated `name` slot the user writes, so it wins in the UI over the derived
 * `title`, but stamped 'agent', and REFUSED when the user already named it: the refusal is the
 * row statement's own condition (`SessionRows.setAgentName`), so two processes cannot both
 * pass a check and then write.
 */
export async function nameByAgent(
  rows: Pick<SessionRows, 'setAgentName'>,
  writer: SessionWriter,
  { sessionId, name }: { readonly sessionId: SessionId; readonly name: string },
): Promise<AgentNameOutcome> {
  const norm = normalizeAgentName(name)
  if (!norm.ok) return { ok: false, reason: norm.reason }
  const saved = (
    await writer.commit({
      write: async (scope) => await rows.setAgentName(scope, sessionId, { name: norm.name }),
    })
  ).result
  if (saved === 'absent') return { ok: false, reason: 'session not found' }
  // User-set names are sovereign: refused, never thrown, never overwritten.
  if ('userNamed' in saved) {
    return {
      ok: false,
      name: saved.userNamed,
      reason: RENAME_REJECTIONS.namedByUser(saved.userNamed),
    }
  }
  return { ok: true, name: saved.name }
}
