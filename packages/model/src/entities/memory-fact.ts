/**
 * A FACT ABOUT THE PERSON (POD-7745, person memory design §5.1, §9.2).
 *
 * One self-contained sentence an agent learned about the person, in one tier
 * (`profile`, `log`, `note`) and one scope (`agent`: one lasting bot's own
 * memory; `user`: the person's shared memory). It belongs to one person in one
 * workspace (G9), and only that person's devices receive it: the feed id names
 * its owner first ({@link memoryFactRowId}), and the record's class is
 * per-user state. A fact replaced by a correction (`replacedBy`) is history:
 * kept, never shown to agents.
 *
 * Synced as the record `memoryFact`, loaded on demand: the Memory screen reads
 * the person's collection (`memoryFact.ofOwner`), and that read holds it.
 */

import { z } from 'zod'
import { asUserId, type UserId, UserIdField } from '../ids'
import { joinKeyParts, splitKeyParts } from '../ids/keys'

/** One fact as a client sees it (synced record `memoryFact`). */
export const MemoryFactWire = z.object({
  /** The fact's own id, `m…`: what `forget`, `--replaces` and the prompt name it by. */
  factId: z.string().min(1),
  ownerUserId: UserIdField,
  /** `agent` | `user`; open, so an older client still lists a later scope (team). */
  scope: z.string(),
  /** `agent` scope: the lasting bot's session id. */
  botId: z.string().optional(),
  text: z.string(),
  /** `profile` | `log` | `note`. */
  tier: z.string(),
  /** The person said it (G4); otherwise an agent inferred it. */
  saidByPerson: z.boolean(),
  /** The session that wrote it, and its name (a bot's name, or the session's title). */
  learnedBySessionId: z.string().optional(),
  learnedByName: z.string().optional(),
  createdAt: z.string(),
  /** Fading state (§6): absent half-life and fade time on a profile fact. Epoch ms. */
  halfLifeMs: z.number().optional(),
  reinforcedAtMs: z.number(),
  fadesAtMs: z.number().optional(),
  /** History (G3): the fact that replaced this one, and when. */
  replacedBy: z.string().optional(),
  validUntil: z.string().optional(),
  /** The person put it in the profile from the Memory screen (G6). */
  pinned: z.boolean(),
})
export type MemoryFactWire = z.infer<typeof MemoryFactWire>

const ROW_SEP = '\n'

/** The feed id names the owner, so per-user visibility reads it from the id. */
export function memoryFactRowId(ownerUserId: string, factId: string): string {
  return joinKeyParts(ROW_SEP, [ownerUserId, factId])
}

/** Inverse of {@link memoryFactRowId}. Throws on a malformed id. */
export function parseMemoryFactRowId(id: string): { userId: UserId; factId: string } {
  const [user, fact] = splitKeyParts(ROW_SEP, id, 2) as [string, string]
  if (user === '' || fact === '') {
    throw new Error(`malformed memory fact row id: ${JSON.stringify(id)}`)
  }
  return { userId: asUserId(user), factId: fact }
}
