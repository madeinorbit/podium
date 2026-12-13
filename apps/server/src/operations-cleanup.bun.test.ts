import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backgroundWorkerCommand } from './background-worker'
import { machineChildCommand } from './machine-child'
import { OPERATIONS_CLEANUP } from './modules/operations/cleanup'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { type ServerHandle, startServer } from './server'
import { DATABASE_URL_ENV } from './store'

async function until(what: string, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 60_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(20)
  }
}

test('a canceled update finishes cleanup on SQLite after a machine-child restart, with only the worker running it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'operations-cleanup-'))
  const previous = { ...process.env }
  let server: ServerHandle | undefined
  let worker: Bun.Subprocess<'ignore', 'ignore', 'inherit'> | undefined
  let suspended: number | undefined
  const probe = Bun.serve({ port: 0, fetch: () => new Response('port probe') })
  const port = probe.port
  if (port === undefined) throw new Error('port probe failed')
  await probe.stop(true)
  process.env.PODIUM_STATE_DIR = root
  process.env.PODIUM_DEVELOPMENT = '1'
  process.env.PODIUM_MODE = 'all-in-one'
  process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
  delete process.env[DATABASE_URL_ENV]
  try {
    server = await startServer({
      port,
      syncChild: 'off',
      backgroundWorker: 'off',
      skipSyncWorkerForTests: true,
      machineChild: {
        command: () => {
          const command = machineChildCommand({
            location: join(root, 'podium.db'),
            publicPort: port,
          })
          return {
            ...command,
            args: [
              '--conditions=@podium/source',
              fileURLToPath(
                new URL('./test-support/operations-cleanup-machine.ts', import.meta.url),
              ),
            ],
          }
        },
      },
    })
    const parent = server
    const machine = parent.machineChild
    if (!machine) throw new Error('machine child missing')
    const store = await parent.database.workspace(SELF_HOSTED_WORKSPACE_ID)
    const operation = () => store.operations.get('op_cleanup_restart')
    const cleanupStatus = async () => {
      const cleanup = (await operation())?.operation?.details?.cleanup
      return cleanup && typeof cleanup === 'object' && 'status' in cleanup
        ? cleanup.status
        : undefined
    }
    const machinePid = () => {
      const pid = machine.status().pid
      if (pid === undefined) throw new Error('machine child pid missing')
      return pid
    }
    await until(
      'the canceled update and its durable retry',
      async () => (await operation())?.operation?.details?.cleanup !== undefined,
    )
    expect((await operation())?.state).toBe('canceled')
    expect((await operation())?.operation?.details?.cleanup).toMatchObject({ status: 'pending' })
    expect(
      (await server.database.jobs.get(store.workspaceId, OPERATIONS_CLEANUP.kind, ''))?.lane,
    ).toBe('worker')
    expect(server.hosts.live).toBeUndefined()
    expect(server.jobs().backgroundWorker).toBeUndefined()

    const original = machinePid()
    process.kill(original, 'SIGKILL')
    await until(
      'the machine child to restart',
      () => machine.status().ready && machine.status().pid !== original,
    )
    suspended = machinePid()
    await until('the restarted child’s fixture connection to close', () =>
      existsSync(join(root, `operations-cleanup-machine-${suspended}.ready`)),
    )
    process.kill(suspended, 'SIGSTOP')
    expect((await operation())?.operation?.details?.cleanup).toMatchObject({ status: 'pending' })

    // The production worker entry, on its own connection, with the live child suspended.
    const command = backgroundWorkerCommand({
      location: server.database.location,
      hostMachine: store.hostMachine,
    })
    worker = Bun.spawn([command.file, ...command.args], {
      env: command.env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'inherit',
    })
    await until('worker cleanup to finish', async () => (await cleanupStatus()) === 'complete')
    await until(
      'the cleanup job to finish atomically',
      async () =>
        (await parent.database.jobs.get(store.workspaceId, OPERATIONS_CLEANUP.kind, '')) ===
        undefined,
    )
    expect((await operation())?.state).toBe('canceled')
    expect(server.jobs().runners.every((runner) => runner.lane !== 'worker')).toBe(true)
  } finally {
    if (suspended) {
      try {
        process.kill(suspended, 'SIGCONT')
      } catch {
        // The supervisor may already have retired a stalled child.
      }
    }
    worker?.kill('SIGTERM')
    await worker?.exited
    await server?.close()
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env, previous)
    rmSync(root, { recursive: true, force: true })
  }
}, 180_000)
