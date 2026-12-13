/**
 * The session command plane's write on the plain path (ADR 12 D8, POD-6601).
 *
 * `sessions.uploadImage` puts bytes where the session will read them: held on
 * the server for an agent's next message (or a task not created yet), staged on
 * a headless agent's machine, or written to the session's machine by its
 * daemon. The plain front door keeps its routing checks. The shell arm submits
 * `effects.create` through `asSyncCommand` as the caller, then waits on the saved
 * `upload.place` record. Its failures are attachment refusals with a useful sentence.
 */

import { sessionCommandPlane } from '@podium/commands'
import type { PlainContext } from '../../write-contexts'
import { familyState } from '../derived-family'
import {
  type PlainCallSource,
  type PlainDefRegistration,
  trpcRequest,
} from '../plain-command/registry'
import { sessionCommandCtxOnRows } from './command-ctx-rows'
import {
  dispatchSessionCommand,
  SESSION_COMMAND_HANDLERS,
  type SessionCommandCtx,
} from './command-plane'

/** The plane's context of a tRPC call, on rows: no session object, in any process (POD-8161). */
async function planeOnRows(ctx: PlainContext, source: PlainCallSource): Promise<SessionCommandCtx> {
  const request = trpcRequest(ctx, source)
  const state = familyState(request)
  return await sessionCommandCtxOnRows(
    { store: state.store, services: state.services },
    request.capability,
    request.overrideScope,
  )
}

const UPLOAD = 'sessions.uploadImage'
const SWITCH = 'sessions.switchCredential'

export const SESSION_PLAIN_REGISTRATIONS: readonly PlainDefRegistration[] = [
  {
    name: UPLOAD,
    def: sessionCommandPlane.defs.uploadImage,
    handle: async (ctx, raw, source) => {
      const input = raw as Parameters<(typeof SESSION_COMMAND_HANDLERS)['uploadImage']>[1]
      return await SESSION_COMMAND_HANDLERS.uploadImage(await planeOnRows(ctx, source), input)
    },
  },
  // Another credential for a session's conversation (credential management §9):
  // a record write, a `switch` event and a restart through revival, none of
  // them a synced write the caller makes; the switch's session writes are the
  // server's (relay.ts).
  {
    name: SWITCH,
    def: sessionCommandPlane.defs.switchCredential,
    handle: async (ctx, raw, source) =>
      await dispatchSessionCommand(await planeOnRows(ctx, source), 'switchCredential', raw),
  },
]
