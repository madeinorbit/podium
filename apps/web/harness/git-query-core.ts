export * from '../../../packages/client-core/src/react/index'

/** The shipping client commands over a refusing machine-query transport. */
import { createCommands } from '@podium/client-core/commands'
import { asMachineId, asUserId } from '@podium/model'

const asks: unknown[] = []
Object.assign(window, { gitQueryAsks: asks })
const api = {
  machineQueries: {
    ask: {
      query: async (request: unknown) => {
        asks.push(request)
        return { ok: false, reason: 'machine-offline', message: 'The machine is offline.' }
      },
    },
  },
}
const commands = createCommands({
  api,
  fileMachine: () => asMachineId('laptop'),
  machineName: () => 'laptop',
  userId: asUserId('person'),
  ui: {},
  outbox: {},
  notices: { error: () => {} },
} as never)
export const useCommands = () => commands
export const useCheckoutSignal = () => undefined
