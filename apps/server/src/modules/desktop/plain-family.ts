/**
 * `desktop.act` and `desktop.frame` on the plain path, declared (POD-7526,
 * POD-7702): the person's side of a Concertmaster's desktop: start, stop, take
 * over, hand back, their input while they have taken over, and the screen's
 * newest picture. On the plain command path (ADR 12 D8): it asks the session's daemon
 * and writes nothing synced. The gate is the session's own person
 * (`mayReachSession`), checked in the service on every call. The agent's side
 * is the relay's `desktop.act` arm (`issues/relay-dispatch.ts`).
 *
 * The person's own browser sign-ins on a machine (POD-7732) are the machine query
 * `desktop.sign-in-summary` and the machine command `desktop.clear-sign-ins`
 * (POD-8075, `sign-ins.ts`).
 */

import { DESKTOP_CONTRACTS, type DesktopActInput, type DesktopFrameInput } from '@podium/commands'
import type { SessionId } from '@podium/model'
import type { DesktopActionResult, DesktopFramePicture } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import type { CommandPrincipal } from '../../command-principal'
import type { RegistryModules } from '../../relay'
import { definePlainFamily } from '../plain-command/declare'
import { DesktopRefusal, type DesktopService } from './service'

interface DesktopState {
  readonly modules: RegistryModules
  readonly principal?: CommandPrincipal
}

/** The service and the person's own gate, or the refusal for a caller who has neither. */
function person(state: DesktopState): {
  service: DesktopService
  mayDrive: (sessionId: SessionId) => Promise<boolean>
} {
  const service = state.modules.desktop
  const principal = state.principal
  if (service === undefined) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Desktop control is not available.' })
  }
  if (principal === undefined || principal.kind !== 'user') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Only a person drives a desktop from here.' })
  }
  return {
    service,
    mayDrive: async (sessionId) =>
      await state.modules.sessions.mayReachSession(principal.capability, sessionId),
  }
}

async function act(state: DesktopState, input: DesktopActInput): Promise<DesktopActionResult> {
  const { service, mayDrive } = person(state)
  return await refusalsAsTrpc(
    async () => await service.person(input.sessionId, input.action, mayDrive),
  )
}

/**
 * The newest picture of the screen (POD-7702): `null` while there is none.
 * `null`, not undefined, so the answer survives the JSON transport.
 */
async function frame(
  state: DesktopState,
  input: DesktopFrameInput,
): Promise<DesktopFramePicture | null> {
  const { service, mayDrive } = person(state)
  return await refusalsAsTrpc(async () => (await service.frame(input.sessionId, mayDrive)) ?? null)
}

async function refusalsAsTrpc<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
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

export const DESKTOP_COMMANDS_TRPC = {
  act: { contract: DESKTOP_CONTRACTS.act, handler: act },
  frame: { contract: DESKTOP_CONTRACTS.frame, handler: frame },
} as const

/** The desktop writes on the plain path: their declaration. */
export const DESKTOP_PLAIN_FAMILY = definePlainFamily({
  family: 'desktop',
  service: (state, principal): DesktopState => ({
    modules: state.modules,
    ...(principal ? { principal } : {}),
  }),
  commands: DESKTOP_COMMANDS_TRPC,
})
