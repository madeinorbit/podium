/**
 * `desktop.act` — the person's side of a Concertmaster's desktop (POD-7526):
 * start, stop, take over, hand back, and their input while they have taken
 * over. Only the session's own human (`mayReachSession`); the agent's side is
 * the relay's `desktop.act` arm (`issues/relay-dispatch.ts`).
 */

import { SessionIdField } from '@podium/model'
import { DesktopAction, type DesktopActionResult } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import type { Capability } from '../../issue-authz'
import type { RegistryModules } from '../../relay'
import { DesktopRefusal } from './service'

export const DesktopActInput = z.object({ sessionId: SessionIdField, action: DesktopAction })

export async function desktopAct(
  modules: RegistryModules,
  capability: Capability,
  input: z.infer<typeof DesktopActInput>,
): Promise<DesktopActionResult> {
  const service = modules.desktop
  if (service === undefined) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Desktop control is not available.' })
  }
  try {
    return await service.person(
      input.sessionId,
      input.action,
      async (sessionId) => await modules.sessions.mayReachSession(capability, sessionId),
    )
  } catch (error) {
    if (error instanceof DesktopRefusal) {
      throw new TRPCError({
        code:
          error.kind === 'not-found'
            ? 'NOT_FOUND'
            : error.kind === 'invalid'
              ? 'BAD_REQUEST'
              : 'FORBIDDEN',
        message: error.message,
      })
    }
    throw error
  }
}
