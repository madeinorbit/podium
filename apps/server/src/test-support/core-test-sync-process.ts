/**
 * Bun child of the Core test cluster that runs the SYNC PROCESS (POD-7766): `PODIUM_SERVER_ROLES`
 * is `sync`. It starts through the production hand-over (`startServerProcess`), on loopback in
 * the cluster's mode behind its trusted proxy hop, and answers the cluster's commands a
 * Sync process can: dropping wake-up signals, the statements it executed, a write attempted
 * through its own store connection, and its log tail (`feedTail`).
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

const selfHosted = process.env.PODIUM_CORE_TEST_SELF_HOSTED === '1'
const handle = (await startServerProcess({
  port: 0,
  mode: selfHosted ? 'self-hosted' : 'hosted',
  // Match the writer fixture: this cluster uses each workspace's self-built identity core.
  ...(selfHosted ? {} : { identityWithoutSeamForTests: true as const }),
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

// Count the log tail's subscriptions to the workspace's log wake-up (POD-7288): the tail is
// its only subscriber in a Sync process.
const subscribe = wakeUps.subscribe.bind(wakeUps)
let tailSubscriptions = 0
wakeUps.subscribe = (workspaceId, listener) => {
  const unsubscribe = subscribe(workspaceId, listener)
  if (workspaceId !== SELF_HOSTED_WORKSPACE_ID) return unsubscribe
  tailSubscriptions++
  let active = true
  return () => {
    if (active) tailSubscriptions--
    active = false
    unsubscribe()
  }
}

process.on('message', (command: CoreTestCommand) => {
  if (command.type === 'feedTail') {
    const tail = handle.status().tails[SELF_HOSTED_WORKSPACE_ID]
    process.send?.({
      type: 'feedTailState',
      id: command.id,
      state: {
        following: tail?.following ?? false,
        reads: tail?.reads ?? 0,
        position: tail?.position ?? null,
        wakeUpSubscriptions: tailSubscriptions,
      },
    } satisfies CoreTestReply)
    return
  }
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
