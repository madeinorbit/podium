import { definePlainFamily } from '../plain-command/declare'
import { LOGS_COMMANDS_TRPC } from './registry'

/** Log ingestion on the plain path (ADR 12 D8): its declaration. */
export const LOGS_PLAIN_FAMILY = definePlainFamily({
  family: 'logs',
  // The emitter is `Pick`ed to the crash tier's entry point by `LogsState`, so
  // the widening a reviewer sees here is exactly what the handler can do.
  // Every command here runs in any process (POD-8164): a level is a saved row that the
  // processes holding client sockets and daemon links act on.
  service: (state) => ({
    ingest: state.services.logs,
    levels: state.services.clientLogLevels,
    fleetLevels: state.services.fleetLogLevels,
    telemetry: state.telemetry?.emitter,
  }),
  commands: LOGS_COMMANDS_TRPC,
})
