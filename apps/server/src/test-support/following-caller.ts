/**
 * A TEST'S tRPC CALLER THAT FOLLOWS ITS STARTS (POD-8365): `appRouter.createCaller`, whose
 * `sessions.create`, `sessions.resume` and `messages.spawnAgent` follow their `session.launch`
 * record to its end, as a client app does, for a test that reads the session the start made.
 */
import type { SessionRegistry } from '../live/relay'
import { appRouter } from '../router'
import { followingStarts } from './session-run'

export function followingCaller(
  registry: SessionRegistry,
  context: Parameters<typeof appRouter.createCaller>[0],
): ReturnType<typeof appRouter.createCaller> {
  const caller = appRouter.createCaller(context)
  // The fixture follows starts with its registry, separate from the request's data-only context.
  return followingStarts(caller, registry)
}
