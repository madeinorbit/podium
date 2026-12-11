/** The credential commands on the plain path (ADR 12 D8). Routes: `trpc.ts`. */

import { asUserId } from '@podium/model'
import { resolveRole } from '@podium/runtime'
import { codexAuthorizerFor } from '../../codex-machine'
import { definePlainFamily } from '../plain-command/declare'
import { CREDENTIAL_COMMANDS_TRPC, type CredentialsState } from './commands'
import { DurableStops } from './durable-stops'
import { assembleCodexServerAiMarker, type CodexServerAiMarker } from './server-ai-status'

export const CREDENTIALS_PLAIN_FAMILY = definePlainFamily({
  family: 'credentials',
  // The credential rows are the store's. The health and native login members read the machine
  // process's links: read when a command uses them (POD-8187), so `add`, `rename`, `share` and
  // the ChatGPT sign-in run in any process.
  service: (state): CredentialsState => ({
    store: state.store,
    callerUserId: asUserId(state.caller.userId),
    get health() {
      return state.modules.credentialHealth
    },
    // Rows only (POD-8361): a renewal's notices and its sessions' restarts, in any process.
    renewal: state.services.credentialRenewal,
    // Rows only: an unshare's stops are saved in its own transaction, in any process (POD-8188).
    stops: new DurableStops({ store: state.store }),
    // Rows only (POD-8189): a sign-in with ChatGPT and its machine's listener, in any process.
    chatgpt: state.services.chatgptSignIn,
    get chatgptKeeper() {
      return state.modules.chatgptPlan.keeper
    },
    signInStore: state.store,
    get native() {
      return {
        store: state.store,
        machineService: state.modules.machines,
        nativeLogin: state.modules.nativeLogin,
        loginPropagation: state.modules.loginPropagation,
        machineStanding: async () => await state.privateAccess.machineStanding(),
      }
    },
    resolveServerAi: async (): Promise<CodexServerAiMarker | undefined> => {
      if (!state.users) return undefined
      try {
        const viewer = asUserId(state.caller.userId)
        const role = resolveRole(await state.services.settings.getSettingsFor(viewer), 'background')
        const authorize = await codexAuthorizerFor(
          {
            workspaceId: state.modules.workspaceId,
            users: state.users,
            machines: state.modules.machines,
          },
          viewer,
        )
        return assembleCodexServerAiMarker({
          role,
          authorize,
          listings: await state.modules.machines.listMachines(),
          isOnline: (id) => state.modules.machines.hasDaemon(id),
          defaultMachineId: await state.modules.machines.defaultMachine().catch(() => undefined),
          lastError: state.services.issues.gitWorkflow.backgroundLastError(),
        })
      } catch {
        return undefined
      }
    },
  }),
  commands: CREDENTIAL_COMMANDS_TRPC,
})
