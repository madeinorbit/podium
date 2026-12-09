/**
 * Machine queries on the server (POD-8022): what a feature declares and calls, the service that
 * asks, and the one tRPC query a client app asks through.
 */
export {
  createMachineQueryKinds,
  defineQueryKind,
  type MachineQueryKinds,
  type MayAskInput,
  machineQueryKinds,
  type ServerQueryKind,
} from './kinds'
export { MACHINE_QUERY_QUERIES, type MachineQueryResult } from './queries'
export { isMachineQueryRefused, MachineQueryRefused } from './refusal'
export {
  type AskOptions,
  type MachineLink,
  MachineQueryService,
  type MachineQueryServiceDeps,
} from './service'
