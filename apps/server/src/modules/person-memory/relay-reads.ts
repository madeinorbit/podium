/**
 * THE RELAY'S MEMORY READS (POD-7746): `podium memory recall` and `podium memory show`.
 *
 * Both act for the CALLING session, as the writes do (`sync-write.ts`): the memory
 * they read is that session's person's, and in a lasting bot its own too. Neither
 * reinforces anything (design §6.3).
 *
 *  - `recall` is Grok's RecallMemory (§4.10, design §7.2): the query, the scope
 *    (`agent` | `user` | `all`, default `all`), the limit (default 20, at most 50),
 *    and `all` for faded facts and history, each labelled.
 *  - `show` is the memory section this session gets (§7.1), as its rows: the bot's
 *    own profile, the shared profile and the recent slice, by retention.
 */

import { memoryRecallInput } from '@podium/commands'
import type { SessionId } from '@podium/model'
import type { MemorySectionFact, PersonMemoryService } from './service'
import { type MemoryFactSummary, memoryFactSummary } from './sync-write'

/** One recall hit as the CLI prints it. */
export interface MemoryRecallLine extends MemoryFactSummary {
  /** With `--all`: `history` for a replaced fact, `faded` for a faded one. */
  readonly label: 'history' | 'faded' | null
}

export interface MemoryRecallAnswer {
  readonly scope: string
  readonly facts: readonly MemoryRecallLine[]
}

/** A section row as `show` prints it, with its retention now (0..1). */
export interface MemoryShowLine extends MemoryFactSummary {
  readonly retention: number
}

export interface MemoryShowAnswer {
  /** Whether the session is a lasting bot, so it has a memory of its own. */
  readonly bot: boolean
  readonly botProfile: readonly MemoryShowLine[]
  readonly sharedProfile: readonly MemoryShowLine[]
  readonly recent: readonly MemoryShowLine[]
}

const showLine = (fact: MemorySectionFact): MemoryShowLine => ({
  ...memoryFactSummary(fact),
  retention: fact.retention,
})

/** The memory read `proc` names, for the calling session; `undefined` for no such read. */
export async function memoryRelayRead(
  service: PersonMemoryService,
  sessionId: SessionId,
  proc: string,
  input: unknown,
): Promise<MemoryRecallAnswer | MemoryShowAnswer | undefined> {
  const actor = { kind: 'session', sessionId } as const
  if (proc === 'recall') {
    const ask = memoryRecallInput.parse(input ?? {})
    const scope = ask.scope ?? 'all'
    const hits = await service.recall(actor, {
      query: ask.query,
      scope,
      ...(ask.limit !== undefined ? { limit: ask.limit } : {}),
      ...(ask.all !== undefined ? { all: ask.all } : {}),
    })
    return {
      scope,
      facts: hits.map((hit) => ({ ...memoryFactSummary(hit.fact), label: hit.label })),
    }
  }
  if (proc === 'show') {
    const section = await service.section(actor)
    return {
      bot: section.botId !== null,
      botProfile: section.botProfile.map(showLine),
      sharedProfile: section.sharedProfile.map(showLine),
      recent: section.recent.map(showLine),
    }
  }
  return undefined
}
