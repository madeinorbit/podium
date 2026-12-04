/**
 * THE FLAG ON A SESSION THAT IS BEING STOPPED (POD-7591, POD-7594; POD-7880).
 *
 * A recovery interaction its watchers read: why the session stops, and whether now (its turn
 * cut) or at the end of its turn. A headless session has no terminal to recover in: its cut turn
 * and its next turn's refusal say why. The serving process raises the flag when it hands an
 * access stop over to the machine; withdrawing one (a re-enable) needs only the store, so a
 * background worker does it.
 */
import type { SessionId, UserId } from '@podium/model'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import { ACCESS_REFUSAL_MESSAGES, type AccessRefusal } from './access'
import { TURN_STOP_CEILING_MS } from './health'

export const STOP_NOW_SENTENCE =
  'The session was stopped, its current turn cut short; its conversation and worktree are kept.'
export const STOP_AT_END_SENTENCE = `The session stops at the end of its current turn, and in ${Math.round(TURN_STOP_CEILING_MS / 60_000)} minutes at the latest.`
const STOP_SENTENCES = [STOP_NOW_SENTENCE, STOP_AT_END_SENTENCE]
export const WITHDRAWN_FLAG = 'Choose another credential to continue.'
export const OWNER_DISABLED_FLAG = 'The person this session runs for was disabled.'
export const OWNER_REMOVED_FLAG = 'The person this session runs for was removed from the workspace.'

export type StopWhen = 'now' | 'at-turn-end'

export const stopSentence = (stops: StopWhen): string =>
  stops === 'now' ? STOP_NOW_SENTENCE : STOP_AT_END_SENTENCE

/** The flag of a session whose credential was removed or withdrawn. */
export function withdrawnFlagText(label: string, refusal: AccessRefusal, stops: StopWhen): string {
  const why =
    refusal === 'revoked'
      ? `The credential "${label}" this session runs on was removed.`
      : `This session may no longer use the credential "${label}": ${ACCESS_REFUSAL_MESSAGES[refusal]}`
  return `${why} ${stopSentence(stops)} ${WITHDRAWN_FLAG}`
}

/** The flag of a session whose person was removed or disabled. */
export function ownerLeftFlagText(change: 'removed' | 'disabled', stops: StopWhen): string {
  return `${change === 'removed' ? OWNER_REMOVED_FLAG : OWNER_DISABLED_FLAG} ${stopSentence(stops)}`
}

function flagPromptOf(row: { kind: string; payload: unknown }): string | undefined {
  const prompt = (row.payload as { prompt?: unknown } | null)?.prompt
  return row.kind === 'recovery' && typeof prompt === 'string' ? prompt : undefined
}

/** Close the stop flags among `rows` that carry `sentence`. */
async function closeStopFlags(
  store: Pick<SessionStore, 'interactions'>,
  rows: readonly { id: string; kind: string; payload: unknown }[],
  sentence: string,
  now: number,
): Promise<void> {
  const at = new Date(now).toISOString()
  for (const row of rows) {
    const prompt = flagPromptOf(row)
    if (!prompt?.includes(sentence) || !STOP_SENTENCES.some((s) => prompt.includes(s))) continue
    await asSystemWrite(async () => await store.interactions.close(row.id, 'superseded', at))
  }
}

/** A stop for a withdrawn credential will not happen: its flag on this session goes. */
export async function unflagWithdrawn(
  store: Pick<SessionStore, 'interactions'>,
  sessionId: SessionId,
  now: number,
): Promise<void> {
  await closeStopFlags(store, await store.interactions.listOpen(sessionId), WITHDRAWN_FLAG, now)
}

/**
 * The person was enabled again (POD-7594, final review nit): every open "was disabled" flag on
 * their sessions goes, running or not: a disable whose stop already ran left its flag on a
 * parked session.
 */
export async function unflagOwnerLeft(
  store: Pick<SessionStore, 'interactions' | 'sessions'>,
  memberId: UserId,
  now: number,
): Promise<void> {
  const open = (await store.interactions.listOpen()).filter((row) =>
    flagPromptOf(row)?.includes(OWNER_DISABLED_FLAG),
  )
  if (open.length === 0) return
  const owners = await store.sessions.getSessions(open.map((row) => row.sessionId))
  await closeStopFlags(
    store,
    open.filter((row) => owners.get(row.sessionId)?.ownerUserId === memberId),
    OWNER_DISABLED_FLAG,
    now,
  )
}
