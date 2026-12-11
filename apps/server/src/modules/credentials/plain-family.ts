/** The credential commands on the plain path (ADR 12 D8). Routes: `trpc.ts`. */

import { asUserId, type HarnessAgent, type UserId } from '@podium/model'
import { resolveRole } from '@podium/runtime'
import { codexAuthorizerFor } from '../../codex-machine'
import { definePlainFamily } from '../plain-command/declare'
import { CREDENTIAL_COMMANDS_TRPC, type CredentialsState } from './commands'
import { DurableStops } from './durable-stops'
import { nativeLoginAttempt } from './native-login'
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
    // The list's machine controls, from rows (POD-8162): the machine list of the api services
    // and the latest login attempt's row.
    get nativeViews() {
      return {
        store: state.store,
        machineService: state.services.machines,
        nativeLogin: {
          attempt: async (owner: UserId, harness: HarnessAgent) =>
            await nativeLoginAttempt(state.store, owner, harness),
        },
        machineStanding: async () => await state.privateAccess.machineStanding(),
      }
    },
    confirmLinks: async () => await state.services.machines.confirmLinks(),
    resolveServerAi: async (): Promise<CodexServerAiMarker | undefined> => {
      if (!state.users) return undefined
      try {
        const viewer = asUserId(state.caller.userId)
        const role = resolveRole(await state.services.settings.getSettingsFor(viewer), 'background')
        // Rows (POD-8162): the api services' machines and `machine_links`.
        const machines = state.services.machines
        const authorize = await codexAuthorizerFor(
          { workspaceId: state.store.workspaceId, users: state.users, machines },
          viewer,
        )
        const connected = await machines.connectedSet()
        return assembleCodexServerAiMarker({
          role,
          authorize,
          listings: await machines.listMachines(),
          isOnline: (id) => connected.has(id),
          defaultMachineId: await machines.defaultMachine().catch(() => undefined),
          lastError: state.services.issues.gitWorkflow.backgroundLastError(),
        })
      } catch {
        return undefined
      }
    },
  }),
  commands: CREDENTIAL_COMMANDS_TRPC,
})
