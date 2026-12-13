/**
 * EVERY REACTION THE SERVER DECLARES (POD-7842; POD-7833 design D2): importing a module that
 * declares one with `defineReaction` registers it, and its job kind, with the server.
 *
 * The ledger composition (`ledger-composition.ts`), which every writing process builds its
 * Ledger on, imports this file, so every process that can write a record knows every reaction:
 * the serving processes, a worker-only process and the background worker child. A new
 * reaction's module goes here. A module listed here must not import the ledger composition.
 *
 */
import '../lock/reactions'
import '../interactions/reactions'
import '../sessions/reactions'
import '../concertmaster/reactions'
import '../concertmaster/ask-attention'
import '../messages/reactions'
import '../housekeeping/reactions'
import '../notices/reactions'
import '../credentials/reactions'
import { type ReactionRegistry, reactions } from './define'

/** The server's reaction registry, with every reaction declared. */
export const serverReactions: ReactionRegistry = reactions
