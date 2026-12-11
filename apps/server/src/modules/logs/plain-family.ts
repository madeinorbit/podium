import { definePlainFamily } from '../plain-command/declare'
import { LOGS_COMMANDS_TRPC } from './registry'

/** Log ingestion on the plain path (ADR 12 D8): its declaration. */
export const LOGS_PLAIN_FAMILY = definePlainFamily({
  family: 'logs',
  // The emitter is `Pick`ed to the crash tier's entry point by `LogsState`, so
  // the widening a reviewer sees here is exactly what the handler can do.
  // The log level directors hold the connected clients and daemons: the machine process's, read
  // only by the commands that set a level (POD-8187). A crash stores in any process.
  service: (state) => ({
    ingest: state.services.logs,
    get levels() {
      return state.modules.clientLogLevels
    },
    get fleetLevels() {
      return state.modules.fleetLogLevels
    },
    telemetry: state.telemetry?.emitter,
  }),
  commands: LOGS_COMMANDS_TRPC,
})
