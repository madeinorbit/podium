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
 *  - `show` is the memory section this session gets (§7.1), as the text its prompt
 *    holds: rendered by the memory prompt module (`MemoryPrompt.forSession`), so
 *    what the agent reads here is byte for byte what its launch and prime carry,
 *    and what the Memory screen's preview shows for a plain session (POD-7748).
 *    `''` when the session gets no section.
 */

import { memoryRecallInput } from '@podium/commands'
import type { SessionId } from '@podium/model'
import type { MemoryPrompt } from './prompt'
import type { PersonMemoryService } from './service'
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

/** `show`: the memory section this session gets, as rendered; `''` for none. */
export interface MemoryShowAnswer {
  readonly text: string
}

/** The memory read `proc` names, for the calling session; `undefined` for no such read. */
export async function memoryRelayRead(
  service: PersonMemoryService,
  prompt: Pick<MemoryPrompt, 'forSession'> | undefined,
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
    // Who the session works for is checked as for recall: a session with no person is refused.
    await service.writerOf(actor)
    return { text: (await prompt?.forSession(sessionId)) ?? '' }
  }
  return undefined
}
