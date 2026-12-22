/**
 * THE SIGNED WORD OF A SERVER THAT MOVED TO PODIUM CLOUD (POD-9199).
 *
 * A machine that was online during the move was told over its live link. One that was offline finds
 * only the old address and its answer (`moved-notice.ts`), and an answer at an address proves
 * nothing about who gives it. So the server, while it still holds its update key, signs where its
 * workspace went. Every machine pinned that key when it paired, so it can tell the statement of its
 * own server from anybody else's.
 *
 * The bytes carry their own domain: a statement is never a key rotation (`update-key-trust.ts`)
 * or an update signature, and neither of those is a statement.
 */
import { verify } from 'node:crypto'
import { z } from 'zod'

const MOVE_CONTEXT = 'podium-workspace-move:v1'

export const MoveStatement = z.object({
  /**
   * Which kind of move it is, inside the signed bytes: each kind has its own rules for the address,
   * so a statement of one is never good for the other. `hosted`: to Podium Cloud. A machine refuses
   * a kind it does not know.
   */
  kind: z.literal('hosted'),
  /** The new server's API origin: what machines dial. */
  movedTo: z.string().regex(/^https?:\/\/[^\s/]+$/),
  /** The workspace's id there. */
  workspaceId: z.string().regex(/^[\w-]{1,128}$/),
  /** When the old server signed it (ISO). */
  at: z.string().datetime(),
  /** Ed25519 under the old server's update key, base64. */
  signature: z.string().min(1).max(256),
})
export type MoveStatement = z.infer<typeof MoveStatement>
export type MoveFacts = Omit<MoveStatement, 'signature'>

/** Domain-separated bytes the old server signs. No field can hold a line break. */
export function moveStatementPayload({ kind, movedTo, workspaceId, at }: MoveFacts): Buffer {
  return Buffer.from(`${MOVE_CONTEXT}\n${kind}\n${movedTo}\n${workspaceId}\n${at}\n`, 'utf8')
}

/** Did the holder of `publicKey` (SPKI DER, base64: a pinned update key) sign `statement`? */
export function verifyMoveStatement(publicKey: string, statement: MoveStatement): boolean {
  try {
    return verify(
      null,
      moveStatementPayload(statement),
      { key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' },
      Buffer.from(statement.signature, 'base64'),
    )
  } catch {
    return false
  }
}

/**
 * May a workspace move to this address? https, or plain http to this computer itself (development
 * and tests). The rule of a move's start and of a machine that follows one.
 */
export function movesTo(url: URL): boolean {
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  return url.protocol === 'https:' || (url.protocol === 'http:' && loopback)
}
