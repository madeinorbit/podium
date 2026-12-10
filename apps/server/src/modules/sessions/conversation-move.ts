/**
 * A CREDENTIAL SWITCH THE NEXT START PLACES (POD-8118): `sessions.pending_conversation_move_json`.
 *
 * A switch of a session's login saves what its conversation needs to follow: the account it is
 * still under (`fromAccount`, a credential id or `none`), the account it goes to (`toAccount`,
 * so a later switch never reads as the same move) and, for Codex, the model provider the new
 * login runs on. The next `session.run` (a wake, or the restart at a turn's end) reads it at
 * the hand-over and adds both to its conversation plan; a succeeded run's end clears it WHERE
 * the column still holds the text that run carried, so a switch that arrived during the run
 * stays for the next start.
 *
 * The text is compared whole, so it has ONE spelling: {@link conversationMoveJson} writes the
 * keys in a fixed order, and the end rebuilds the same text from the plan the run carried. A
 * switch saved while a run placed an earlier one is moved on by that run's end: the
 * conversation is then under the account the run placed it for ({@link planConversationMove}).
 * Database only; every role imports it.
 */

import { codexModelProviderChange } from '@podium/harness/metadata'
import type { AgentKind, CredentialId } from '@podium/model'
import type { SessionStore } from '../../store'

/** The account name of the harness's own login on the wire. */
export const NO_CREDENTIAL = 'none'

/** The account a credential is on the wire (`none`: the harness's own login). */
export const accountOf = (credentialId: CredentialId | null | undefined): string =>
  credentialId ?? NO_CREDENTIAL

/** The credential an account names (`null`: the harness's own login). */
export const credentialOfAccount = (account: string): CredentialId | null =>
  account === NO_CREDENTIAL ? null : (account as CredentialId)

/** What a switch saves for the next start. */
export interface ConversationMove {
  /** The account the conversation is still under (`none`: the harness's own login). */
  readonly fromAccount: string
  /** The account the switch moves it to: the credential the row names. */
  readonly toAccount: string
  /** The model provider the conversation must record for the new login (Codex). */
  readonly modelProvider?: string
}

/** The one spelling of a move in the column. */
export function conversationMoveJson(move: ConversationMove): string {
  return JSON.stringify({
    fromAccount: move.fromAccount,
    toAccount: move.toAccount,
    ...(move.modelProvider !== undefined ? { modelProvider: move.modelProvider } : {}),
  })
}

/** The move a column holds, or undefined for none (or a value that does not read as one). */
export function parseConversationMove(
  json: string | null | undefined,
): ConversationMove | undefined {
  if (!json) return undefined
  try {
    const value = JSON.parse(json) as {
      fromAccount?: unknown
      toAccount?: unknown
      modelProvider?: unknown
    }
    if (typeof value?.fromAccount !== 'string' || value.fromAccount === '') return undefined
    if (typeof value.toAccount !== 'string' || value.toAccount === '') return undefined
    return {
      fromAccount: value.fromAccount,
      toAccount: value.toAccount,
      ...(typeof value.modelProvider === 'string' && value.modelProvider !== ''
        ? { modelProvider: value.modelProvider }
        : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * The move a conversation under `fromAccount` needs to run on `to`: null when it is already
 * there; for Codex, the model provider the new login records when the provider changes.
 */
export async function planConversationMove(
  store: Pick<SessionStore, 'credentials'>,
  harness: AgentKind,
  fromAccount: string,
  to: CredentialId | null,
): Promise<ConversationMove | null> {
  if (fromAccount === accountOf(to)) return null
  const typeOf = async (id: CredentialId | null) =>
    id ? (await store.credentials.get(id))?.type : undefined
  const modelProvider = await codexModelProviderChange(harness, async () => ({
    from: await typeOf(credentialOfAccount(fromAccount)),
    to: await typeOf(to),
  }))
  return {
    fromAccount,
    toAccount: accountOf(to),
    ...(modelProvider !== undefined ? { modelProvider } : {}),
  }
}
