/**
 * Bun child of the Core test cluster that runs the SYNC PROCESS (POD-7766): `PODIUM_SERVER_ROLES`
 * is `sync`. It starts through the production hand-over (`startServerProcess`), hosted on loopback
 * behind the fixture's trusted proxy hop as every other Core, and answers the cluster's commands a
 * Sync process can: dropping wake-up signals, the statements it executed, and a write attempted
 * through its own store connection.
 */
import { addSink, createConsoleSink } from '@podium/logger'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { startServerProcess } from '../server-process'
import { probeStatements } from '../store/executor/statement-probe'
import type { SyncProcessHandle } from '../sync-process'
import type { CoreTestCommand, CoreTestReply } from './core-test-cluster'

if (!process.send) throw new Error('Core test process requires an IPC parent')
process.once('disconnect', () => process.exit(1))
addSink(createConsoleSink({ minLevel: 'info' }))

const handle = (await startServerProcess({
  port: 0,
  mode: 'hosted',
  trustedProxyHops: 1,
  roles: ['sync'],
})) as SyncProcessHandle
if (!('status' in handle)) throw new Error('the sync role did not start the Sync process')

// Every statement this process executes, by its SQL, from here on (acceptance 6 and 7). The probe
// hub is the driver's, so a workspace store's probe sees every statement of the database.
const probeStore = await handle.database.workspace(SELF_HOSTED_WORKSPACE_ID)
let statements: string[] = []
probeStatements(probeStore as never, (observation) => {
  statements.push(observation.key)
})

let dropWakeUps = false
let dropped = 0
const wakeUps = handle.database.wakeUps
const receive = wakeUps.receive.bind(wakeUps)
wakeUps.receive = (workspaceId, signal) => {
  if (dropWakeUps) dropped++
  else receive(workspaceId, signal)
}

process.on('message', (command: CoreTestCommand) => {
  if (command.type === 'setWakeUpsDropped') {
    dropWakeUps = command.dropped
    process.send?.({
      type: 'wakeUpsDropped',
      id: command.id,
      count: dropped,
    } satisfies CoreTestReply)
    dropped = 0
    return
  }
  if (command.type === 'syncStatements') {
    const seen = statements
    if (command.reset) statements = []
    process.send?.({
      type: 'syncStatementsDone',
      id: command.id,
      value: seen,
    } satisfies CoreTestReply)
    return
  }
  if (command.type === 'syncWrite') {
    // A write through this process's own store connection: the engine must refuse it.
    void probeStore.sync
      .writeFeedIdentity({ feedId: 'sync-process-write', epoch: 'sync-process-epoch' }, Date.now())
      .then(
        () => process.send?.({ type: 'syncWriteDone', id: command.id } satisfies CoreTestReply),
        (error: unknown) =>
          process.send?.({
            type: 'syncWriteDone',
            id: command.id,
            error:
              error instanceof Error
                ? `${error.message} ${String(error.cause ?? '')}`
                : String(error),
          } satisfies CoreTestReply),
      )
  }
})

const stop = () => {
  void handle.close().then(
    () => process.exit(0),
    () => process.exit(1),
  )
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)

process.send({
  type: 'ready',
  port: handle.port,
  workspaceId: SELF_HOSTED_WORKSPACE_ID,
} satisfies CoreTestReply)
