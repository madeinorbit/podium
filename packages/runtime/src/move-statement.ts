/**
 * THE SIGNED WORD OF A SERVER THAT MOVED (POD-9199).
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

/**
 * The `error` of the old address's answer after a move to an own machine. Not `workspace-moved`:
 * client apps read that as a move to Podium Cloud.
 */
export const SERVER_MOVED = 'server-moved'

const signed = {
  /** When the old server signed it (ISO). */
  at: z.string().datetime(),
  /** Ed25519 under the old server's update key, base64. */
  signature: z.string().min(1).max(256),
}

/**
 * Which kind of move it is, inside the signed bytes: each kind has its own rules for the address,
 * so a statement of one is never good for the other. A machine refuses a kind it does not know.
 */
export const HostedMoveStatement = z.object({
  /** To Podium Cloud. */
  kind: z.literal('hosted'),
  /** The API origin: what machines dial. */
  movedTo: z.string().regex(/^https?:\/\/[^\s/]+$/),
  /** The workspace's id there. */
  workspaceId: z.string().regex(/^[\w-]{1,128}$/),
  ...signed,
})
export type HostedMoveStatement = z.infer<typeof HostedMoveStatement>

export const OwnMoveStatement = z.object({
  /** To one of the workspace's own machines. */
  kind: z.literal('machine'),
  /** The server's new public address. */
  movedTo: z
    .string()
    .max(2048)
    .regex(/^https?:\/\/\S+$/),
  ...signed,
})
export type OwnMoveStatement = z.infer<typeof OwnMoveStatement>

export const MoveStatement = z.discriminatedUnion('kind', [HostedMoveStatement, OwnMoveStatement])
export type MoveStatement = z.infer<typeof MoveStatement>
/** What is signed: a statement without its signature. */
export type MoveFacts = Omit<HostedMoveStatement, 'signature'> | Omit<OwnMoveStatement, 'signature'>

/** Domain-separated bytes the old server signs. No field can hold a line break. */
export function moveStatementPayload(facts: MoveFacts): Buffer {
  const workspaceId = facts.kind === 'hosted' ? facts.workspaceId : ''
  return Buffer.from(
    `${MOVE_CONTEXT}\n${facts.kind}\n${facts.movedTo}\n${workspaceId}\n${facts.at}\n`,
    'utf8',
  )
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
 * May a workspace move to Podium Cloud at this address? https, or plain http to this computer
 * itself (development and tests). The rule of a hosted move's start and of a machine that follows
 * one. An own server's address may be plain http, as everywhere (`validatePublicUrl`).
 */
export function movesTo(url: URL): boolean {
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  return url.protocol === 'https:' || (url.protocol === 'http:' && loopback)
}
