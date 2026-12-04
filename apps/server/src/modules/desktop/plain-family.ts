/**
 * `desktop.act` and `desktop.frame` on the plain path, declared (POD-7526,
 * POD-7702): the person's side of a Concertmaster's desktop: start, stop, take
 * over, hand back, their input while they have taken over, and the screen's
 * newest picture. On the plain command path (ADR 12 D8): it asks the session's daemon
 * and writes nothing synced. The gate is the session's own person
 * (`mayReachSession`), checked in the service on every call. The agent's side
 * is the relay's `desktop.act` arm (`issues/relay-dispatch.ts`).
 *
 * `desktop.browser` and `desktop.clearBrowser` (POD-7732): the person's own
 * browser sign-ins on a machine they may use, for its settings' Browser row.
 */

import {
  DESKTOP_CONTRACTS,
  type DesktopActInput,
  type DesktopBrowserInput,
  type DesktopFrameInput,
} from '@podium/commands'
import type { SessionId } from '@podium/model'
import type {
  DesktopActionResult,
  DesktopBrowserSummary,
  DesktopFramePicture,
} from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { checkMachineVerb, ownershipSnapshotFromMachines } from '../../machine-access'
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

/**
 * The caller's own sign-ins on a machine (POD-7732). Only a person, never an
 * agent, and only on a machine they may use: `checkMachineVerb('use')`, read
 * live. Every other caller, an admin included, gets the unknown-machine answer.
 */
async function browser(
  state: DesktopState,
  input: DesktopBrowserInput,
  op: 'summary' | 'clear',
): Promise<DesktopBrowserSummary> {
  const service = state.modules.desktop
  const principal = state.principal
  if (service === undefined) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Desktop control is not available.' })
  }
  if (principal === undefined || principal.kind !== 'user') {
    throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${input.machineId}'` })
  }
  return await refusalsAsTrpc(
    async () =>
      await service.browser(input.machineId, onBehalfOfUser(principal), op, async (machineId) => {
        const ownership = await ownershipSnapshotFromMachines(state.modules.machines)
        return checkMachineVerb(principal, machineId, ownership, 'use') === undefined
      }),
  )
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
  browser: {
    contract: DESKTOP_CONTRACTS.browser,
    handler: async (state: DesktopState, input: DesktopBrowserInput) =>
      await browser(state, input, 'summary'),
  },
  clearBrowser: {
    contract: DESKTOP_CONTRACTS.clearBrowser,
    handler: async (state: DesktopState, input: DesktopBrowserInput) =>
      await browser(state, input, 'clear'),
  },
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
