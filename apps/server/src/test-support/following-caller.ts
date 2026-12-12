/**
 * A TEST'S tRPC CALLER THAT FOLLOWS ITS STARTS (POD-8365): `appRouter.createCaller`, whose
 * `sessions.create`, `sessions.resume` and `messages.spawnAgent` follow their `session.launch`
 * record to its end, as a client app does, for a test that reads the session the start made.
 */
import { appRouter } from '../router'
import { followingStarts } from './session-run'

export function followingCaller(
  context: Parameters<typeof appRouter.createCaller>[0],
): ReturnType<typeof appRouter.createCaller> {
  const caller = appRouter.createCaller(context)
  // A test's context carries the machine process's registry, which the request side names only
  // by the parts it reads (`RequestRegistry`).
  const { registry } = context as unknown as { registry: Parameters<typeof followingStarts>[1] }
  return followingStarts(caller, registry)
}
