/**
 * A self-hosted server in a process of its own, as `podium server` runs it: the parent with roles
 * `api` and `worker`, and its Sync, machine and background worker children (POD-8168). It prints
 * one JSON line, `{ "port": … }`, once it is ready, and runs until it is killed.
 *
 * For `server.machine-child.bun.test.ts`, which kills it and asks whether its children follow.
 */
import { startServer } from '../server'

const server = await startServer({
  port: 0,
  syncChild: 'child',
  machineChild: 'child',
  backgroundWorker: 'child',
  skipSyncWorkerForTests: true,
})
process.stdout.write(`${JSON.stringify({ port: server.port })}\n`)
