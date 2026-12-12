/**
 * THE PERSON MEMORY COMMANDS ON THE SYNC WRITE ENTRY POINT (POD-7746, design §8, G5).
 *
 * THE AGENT'S (`memory.write`, `memory.forget`) act for the CALLING session: the
 * memory they reach is that session's person's (its owner's), and in a lasting bot
 * its own too, resolved by the person-memory service from the session behind the
 * capability, never from the input. A caller with no session behind it is refused
 * before the handler. A session owned by someone else therefore never reaches the
 * person's memory: it reaches its own owner's.
 *
 * THE RECEIPT (G5). A fact saved by a Concertmaster session gets a "Remembered: …"
 * entry in that session's curated chat, written here by the server in the write's
 * own unit of work, so a receipt exists exactly when its fact does. A duplicate that
 * only reinforced a fact adds none: nothing new was remembered.
 *
 * THE PERSON'S (`memory.undo`) names a session and one of its receipts, and only
 * the human who may drive that session may: the gate is `mayReachSession`, as for
 * answering its asks (`concertmaster/sync-write.ts`). The undo itself acts on the
 * caller's own facts only.
 *
 * THE MEMORY SCREEN'S (POD-7748, design §10): `memory.edit`, `.pin`, `.correct`,
 * `.remove` and `.revert`, a person's only, on their own facts: the fact is looked
 * up as the caller's, and another person's answers as a missing one.
 */

import { memoryCommands } from '@podium/commands'
import { asSessionId, type SessionId } from '@podium/model'
import type { LiveBridgeServices } from '../../api-ports'
import type { ApiServices } from '../../api-services'
import type { CommandPrincipal } from '../../command-principal'
import type { MemoryFactRow } from '../../store/person-memory'
import { CONCERTMASTER_NOT_SERVED, ConcertmasterRefusal } from '../concertmaster/service'
import { SyncWriteRefused } from '../sync-write/entry'
import {
  NO_TARGET,
  refuseTarget,
  type SyncWriteRegistry,
  type SyncWriteTarget,
} from '../sync-write/registry'
import { MemoryRefusal, type PersonMemoryService } from './service'

export interface PersonMemorySyncDeps {
  /** The live Concertmaster (`machine_role_required` without M, the `liveBridge` port). */
  live(): Pick<LiveBridgeServices, 'concertmaster'>
  /** The workspace's database services (`api-services.ts`, POD-8187). */
  services(): Pick<ApiServices, 'personMemory' | 'sessionPrincipals'>
}

/** Memory is not composed into this server (a hand-built module set). */
export const PERSON_MEMORY_NOT_SERVED = 'Person memory is not available on this server.'

/** A fact as `podium memory` prints it: what the agent needs to name and judge it. */
export interface MemoryFactSummary {
  readonly id: string
  readonly text: string
  readonly tier: string
  /** `agent` (a bot's own) or `user` (the person's shared memory). */
  readonly scope: string
  readonly said: boolean
  /** The bot or session that learned it, when known. */
  readonly learnedBy: string | null
  readonly createdAt: string
}

export const memoryFactSummary = (fact: MemoryFactRow): MemoryFactSummary => ({
  id: fact.id,
  text: fact.text,
  tier: fact.tier,
  scope: fact.scope,
  said: fact.saidByPerson,
  learnedBy: fact.learnedByName,
  createdAt: fact.createdAt,
})

/** What `memory.write` answers. */
export interface MemoryWriteAnswer {
  readonly ok: true
  readonly outcome: 'saved' | 'reinforced'
  readonly fact: MemoryFactSummary
  readonly replaced: MemoryFactSummary | null
  readonly closeMatches: readonly MemoryFactSummary[]
  /** The receipt in a Concertmaster's chat, when the server added one. */
  readonly receiptEntryId: string | null
}

/** The session behind the call, from the capability; never from the input. */
const actorOf = (principal: CommandPrincipal): SessionId | undefined =>
  principal.kind === 'system' ? undefined : principal.capability.actorSessionId

const NO_ACTOR = refuseTarget({
  kind: 'unauthorized',
  message: '`podium memory` is only callable by an agent session (no actor bound)',
})

const PERSON_ONLY = refuseTarget({
  kind: 'unauthorized',
  message: 'Only the person a session works for can do this.',
})

/** One answer for a session that is missing and one the caller may not drive. */
const UNKNOWN_SESSION = refuseTarget({ kind: 'target-not-found', message: 'unknown session' })

/** The services' refusals as the entry point's. */
async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof MemoryRefusal || error instanceof ConcertmasterRefusal) {
      throw new SyncWriteRefused({ kind: error.kind, message: error.message }, { cause: error })
    }
    throw error
  }
}

export function registerPersonMemoryCommands(
  registry: SyncWriteRegistry,
  deps: PersonMemorySyncDeps,
): void {
  const memory = (): PersonMemoryService => {
    const found = deps.services().personMemory
    if (found === undefined) {
      throw new SyncWriteRefused({ kind: 'unauthorized', message: PERSON_MEMORY_NOT_SERVED })
    }
    return found
  }

  const agentTarget = (_input: unknown, { principal }: { principal: CommandPrincipal }) =>
    actorOf(principal) === undefined ? NO_ACTOR : NO_TARGET

  const actor = (principal: CommandPrincipal): SessionId => {
    const sessionId = actorOf(principal)
    if (sessionId === undefined) throw new SyncWriteRefused(NO_ACTOR.syncWriteRefused)
    return sessionId
  }

  registry.register({
    name: 'memory.write',
    def: memoryCommands.defs.write,
    target: agentTarget,
    handle: async (ctx, input): Promise<MemoryWriteAnswer> =>
      await refusing(async () => {
        const sessionId = actor(ctx.principal)
        const result = await memory().write(
          { kind: 'session', sessionId },
          {
            text: input.text,
            ...(input.tier !== undefined ? { tier: input.tier } : {}),
            // `--shared` names the person's shared memory; without it the
            // service's default holds: a bot's own, an ordinary session's shared (G2).
            ...(input.shared === true ? { scope: 'user' } : {}),
            ...(input.said !== undefined ? { said: input.said } : {}),
            ...(input.replaces !== undefined ? { replaces: input.replaces } : {}),
          },
        )
        const receipt =
          result.outcome === 'saved'
            ? ((await deps.live().concertmaster?.remembered(sessionId, {
                factId: result.fact.id,
                replacedFactId: result.replaced?.id ?? null,
                text: result.fact.text,
              })) ?? null)
            : null
        return {
          ok: true,
          outcome: result.outcome,
          fact: memoryFactSummary(result.fact),
          replaced: result.replaced === null ? null : memoryFactSummary(result.replaced),
          closeMatches: result.closeMatches.map(memoryFactSummary),
          receiptEntryId: receipt?.entryId ?? null,
        }
      }),
  })

  registry.register({
    name: 'memory.forget',
    def: memoryCommands.defs.forget,
    target: agentTarget,
    handle: async (ctx, input) =>
      await refusing(async () => {
        const fact = await memory().forget(
          { kind: 'session', sessionId: actor(ctx.principal) },
          input.target,
        )
        return { ok: true, fact: memoryFactSummary(fact) }
      }),
  })

  /** A person acting on their own facts: anything else is refused here. */
  const ownFacts = (_input: unknown, { principal }: { principal: CommandPrincipal }) =>
    principal.kind === 'user' ? NO_TARGET : PERSON_ONLY

  const person = (principal: CommandPrincipal) => {
    if (principal.kind !== 'user') throw new SyncWriteRefused(PERSON_ONLY.syncWriteRefused)
    return principal.user
  }

  registry.register({
    name: 'memory.edit',
    def: memoryCommands.defs.edit,
    target: ownFacts,
    handle: async (ctx, input) =>
      await refusing(async () => {
        const fact = await memory().editText(person(ctx.principal), input.factId, input.text)
        return { ok: true, fact: memoryFactSummary(fact) }
      }),
  })

  registry.register({
    name: 'memory.pin',
    def: memoryCommands.defs.pin,
    target: ownFacts,
    handle: async (ctx, input) =>
      await refusing(async () => {
        const fact = await memory().pin(person(ctx.principal), input.factId, input.pinned)
        return { ok: true, fact: memoryFactSummary(fact) }
      }),
  })

  registry.register({
    name: 'memory.correct',
    def: memoryCommands.defs.correct,
    target: ownFacts,
    handle: async (ctx, input) =>
      await refusing(async () => {
        const result = await memory().correct(person(ctx.principal), input.factId, input.text)
        return {
          ok: true,
          fact: memoryFactSummary(result.fact),
          replaced: result.replaced === null ? null : memoryFactSummary(result.replaced),
        }
      }),
  })

  registry.register({
    name: 'memory.remove',
    def: memoryCommands.defs.remove,
    target: ownFacts,
    handle: async (ctx, input) =>
      await refusing(async () => {
        const userId = person(ctx.principal)
        const fact = await memory().forget({ kind: 'person', userId }, input.factId)
        return { ok: true, fact: memoryFactSummary(fact) }
      }),
  })

  registry.register({
    name: 'memory.revert',
    def: memoryCommands.defs.revert,
    target: ownFacts,
    handle: async (ctx, input) =>
      await refusing(async () => {
        const result = await memory().undoWrite(person(ctx.principal), {
          factId: input.factId,
          replacedFactId: input.replacedFactId ?? null,
        })
        return {
          ok: true,
          forgotten: result.forgotten === null ? null : memoryFactSummary(result.forgotten),
          restored: result.restored === null ? null : memoryFactSummary(result.restored),
        }
      }),
  })

  /** A person, and a session they may drive: anything else is refused here. */
  const personTarget = async (
    input: { sessionId: string },
    { principal }: { principal: CommandPrincipal },
  ): Promise<SyncWriteTarget> => {
    if (principal.kind !== 'user') return PERSON_ONLY
    const sessionId = asSessionId(input.sessionId)
    return (await deps
      .services()
      .sessionPrincipals.mayReachSession(principal.capability, sessionId))
      ? NO_TARGET
      : UNKNOWN_SESSION
  }

  registry.register({
    name: 'memory.undo',
    def: memoryCommands.defs.undo,
    target: personTarget,
    handle: async (ctx, input) =>
      await refusing(async () => {
        if (ctx.principal.kind !== 'user') throw new SyncWriteRefused(PERSON_ONLY.syncWriteRefused)
        const person = ctx.principal.user
        const concertmaster = deps.live().concertmaster
        if (concertmaster === undefined) {
          throw new SyncWriteRefused({ kind: 'unauthorized', message: CONCERTMASTER_NOT_SERVED })
        }
        const result = await concertmaster.undoRemembered(
          { sessionId: asSessionId(input.sessionId), entryId: input.entryId },
          async (facts) => {
            await memory().undoWrite(person, facts)
          },
        )
        return { ok: true, ...result }
      }),
  })
}
