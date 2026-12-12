/** Explicit legacy-bearer fixture for transport tests; production boot never enrolls machines. */
import { randomUUID } from 'node:crypto'
import { startServer as startUnenrolledServer } from '../server'

/**
 * A server whose registry the test drives: `api` and `machine` in this one process (POD-8168,
 * the test-only option) unless the test names its roles.
 */
export async function startServer(opts: Parameters<typeof startUnenrolledServer>[0] = {}) {
  const server = await startUnenrolledServer(
    opts.roles === undefined ? { apiAndMachineInOneProcessForTests: true, ...opts } : opts,
  )
  const machineToken = randomUUID()
  await server.registry.live.machines.ensureHostMachine('transport-test-host', machineToken)
  return Object.assign(server, { machineToken })
}
