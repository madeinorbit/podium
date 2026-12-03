/**
 * THE PERSON MEMORY COMMANDS (POD-7746, person memory design §8.1, §8.3, G5).
 *
 * Grok Bot's UpdateMemory and RecallMemory as one command, `podium memory`:
 *
 *  - THE AGENT, from inside its own session, through the relay only: `write`
 *    (save, reinforce or correct a fact) and `forget` (drop one). The memory
 *    they reach is the CALLING session's person's (`sessions.owner_user_id`),
 *    and in a lasting bot its own too, taken from the capability and never from
 *    the input. `recall` and `show` are the relay's reads (`memoryRecallInput`,
 *    `memoryShowInput`), served in the relay dispatch.
 *  - THE PERSON, over tRPC only: `undo` (the Undo on a Concertmaster chat's
 *    "Remembered: …" receipt, G5). It forgets the fact the write added, or for a
 *    correction restores the fact it replaced; the receipt alone names both.
 *
 * The inputs are shaped here and limited in the person-memory service, which
 * refuses in sentences an agent can act on (the `concertmaster` commands' rule).
 */

import { z } from 'zod'
import { type CommandDef, defineCommands } from '../framework'

/** `write`: one self-contained sentence, with Grok's tier and scope and Podium's G3/G4 flags. */
export const memoryWriteInput = z.object({
  text: z.string().max(4_000),
  /** `profile` | `log` (default) | `note`; checked by the service, which names the choices. */
  tier: z.string().max(40).optional(),
  /** `--shared`: the person's shared memory from a lasting bot (G2). */
  shared: z.boolean().optional(),
  /** `--said`: the person stated it (G4); default inferred. */
  said: z.boolean().optional(),
  /** `--replaces`: the fact this one corrects, by id or exact text (G3). */
  replaces: z.string().max(4_000).optional(),
})
export type MemoryWriteInput = z.infer<typeof memoryWriteInput>

/** `forget`: a fact by its exact recorded text, or its id. */
export const memoryForgetInput = z.object({ target: z.string().max(4_000) })
export type MemoryForgetInput = z.infer<typeof memoryForgetInput>

/** `memory.recall` (a read, on the relay): Grok's RecallMemory, parameter for parameter. */
export const memoryRecallInput = z.object({
  query: z.string().max(4_000),
  /** `agent` | `user` | `all` (default); checked by the service. */
  scope: z.string().max(40).optional(),
  /** Default 20, at most 50. */
  limit: z.number().int().optional(),
  /** Also faded facts and history, each labelled. */
  all: z.boolean().optional(),
})
export type MemoryRecallInput = z.infer<typeof memoryRecallInput>

/** `memory.show` (a read, on the relay): the memory section the calling session gets. */
export const memoryShowInput = z.object({}).passthrough()

/** `undo`: the person takes back what one receipt in a Concertmaster chat recorded. */
export const memoryUndoInput = z.object({
  sessionId: z.string().min(1).max(200),
  entryId: z.string().min(1).max(400),
})
export type MemoryUndoInput = z.infer<typeof memoryUndoInput>

const agentWrite = <In extends z.ZodTypeAny>(input: In, summary: string): CommandDef<In> => ({
  input,
  action: 'write',
  exposure: ['relay'],
  conflict: 'single-writer',
  visibility: 'personal',
  cli: { summary },
})

export const memoryCommands = defineCommands('memory', {
  write: agentWrite(memoryWriteInput, "Save a fact about the calling session's person."),
  forget: agentWrite(memoryForgetInput, 'Forget a fact by its exact text or id.'),
  undo: {
    input: memoryUndoInput,
    action: 'write',
    exposure: ['trpc'],
    conflict: 'single-writer',
    visibility: 'personal',
    cli: { summary: 'Undo what a memory receipt in a Concertmaster chat recorded.' },
  },
} satisfies Record<'write' | 'forget' | 'undo', CommandDef>)

export const MEMORY_SYNC_COMMANDS = ['memory.write', 'memory.forget', 'memory.undo'] as const
