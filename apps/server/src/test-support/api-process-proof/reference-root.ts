/**
 * THE ONE-PROCESS REFERENCE OF THE API PROCESS PROOF (POD-8169, scenario 7): the hosted server
 * as `many-workspaces/server-root.ts` starts it, but with the `api` and `machine` roles in one
 * process (the test option, `apiAndMachineInOneProcessForTests`), as every server ran before the
 * split. The scenario times the same request against it and against the api pool. The cluster
 * starts it with `rootFile` and the role `worker` in `PODIUM_SERVER_ROLES`; the option adds
 * `api` and `machine`.
 *
 * It tells its parent its port over IPC once it serves (`ServerRootReady`), and stops on SIGTERM.
 */
import { addSink } from '@podium/logger'
import { createStdoutSink } from '@podium/logger/node'
import { startServer } from '../../server'
import type { ServerRootReady } from '../many-workspaces/server-root'

if (import.meta.main) {
  addSink(createStdoutSink({ minLevel: 'info' }))
  const before = performance.now()
  const handle = await startServer({
    port: 0,
    mode: 'hosted',
    identityWithoutSeamForTests: true,
    trustedProxyHops: 1,
    apiAndMachineInOneProcessForTests: true,
  })
  const startMs = performance.now() - before
  const stop = () => {
    void handle.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error)
        process.exit(1)
      },
    )
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  process.send?.({ type: 'ready', port: handle.port, startMs } satisfies ServerRootReady)
}
