/**
 * THE MEMORY SCREEN'S READS (POD-7748, person memory design §10, G6): the CALLER's
 * own memory, a person only. An agent reads its person's memory through the relay
 * (`podium memory recall | show`, `relay-reads.ts`), never here.
 *
 *  - `preview`: "What agents see", the memory section exactly as a plain session
 *    of the person gets it, rendered by the memory prompt module, with its size
 *    and the person's switch and budget.
 *  - `search`: the screen's search, a request answer: the ids of the matching
 *    facts in one scope, faded ones and history included. The facts themselves
 *    are the synced `memoryFact` records the screen already holds.
 *  - `export`: every fact with its history and evidence, for Export JSON and
 *    Export Markdown.
 */

import { memorySearchInput } from '@podium/commands'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import type { FamilyState } from '../derived-family'
import { defineQuery } from '../query-table'
import { PERSON_MEMORY_NOT_SERVED } from './sync-write'

const q = defineQuery<FamilyState>()

function person(s: FamilyState) {
  if (s.principal?.kind !== 'user') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Only a person reads their own memory.' })
  }
  return s.principal.user
}

function served<T>(module: T | undefined): T {
  if (module === undefined) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: PERSON_MEMORY_NOT_SERVED })
  }
  return module
}

const nothing = z.object({}).passthrough().optional()

export const MEMORY_QUERIES = {
  preview: q(nothing, async (s) => await served(s.services.memoryPrompt).preview(person(s))),
  search: q(memorySearchInput, async (s, input) => {
    const hits = await served(s.services.personMemory).search(person(s), input)
    return { factIds: hits.map((fact) => fact.id) }
  }),
  export: q(nothing, async (s) => await served(s.services.personMemory).exportOf(person(s))),
} as const
