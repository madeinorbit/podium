/**
 * Machine queries on the server (POD-8022): what a feature declares and calls, the service that
 * asks, and the one tRPC query a client app asks through.
 */
export {
  createMachineQueryKinds,
  defineMachineControl,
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
  CONTROL_MAY_HAVE_HAPPENED,
  type ControlOutcome,
  type HolderRead,
  type MachineLink,
  MachineQueryService,
  type MachineQueryServiceDeps,
} from './service'
