import { definePlainFamily } from '../plain-command/declare'
import { PERF_COMMANDS_TRPC } from './commands'
import { perf } from './registry'

/**
 * The performance reports on the plain path (ADR 12 D8): their declaration.
 *
 * PER PROCESS BY NATURE (POD-8164): the registry is this process's singleton, the rings are its
 * own, and the daemon minutes are those of the daemons linked to it. No answer reaches another
 * process; each names the process that gave it (`answeringProcess`).
 */
export const PERF_PLAIN_FAMILY = definePlainFamily({
  family: 'perf',
  service: (state) => ({
    perf,
    ...(state.answeringProcess ? { process: state.answeringProcess } : {}),
    workspaceId: state.store.workspaceId,
    hosted: state.capabilities?.mode === 'hosted',
    feedPrincipal: state.feedPrincipal,
    // This process's rings (absent at level `off`) and the latest minutes of the daemons linked
    // to it. `loopMinutes` is a bound reader, not a value: the hosts service keeps updating its
    // map after this bundle is built.
    ...(state.loopAccounting ? { loopAccounting: state.loopAccounting } : {}),
    loopMinutes: () => state.linkedLoopMinutes?.() ?? {},
  }),
  commands: PERF_COMMANDS_TRPC,
})
