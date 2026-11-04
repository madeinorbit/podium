/**
 * NO SESSION CARRIES THE SERVER'S SECRETS (POD-6344).
 *
 * A self-hosted server started with PODIUM_PASSWORD set (the headless
 * first-admin seed in docs/configuration.md) passed that password to every
 * agent session: the daemon hands each session its own environment, and in
 * all-in-one mode the daemon's environment IS the server's. A delegated or
 * prompt-injected agent could print it.
 *
 * This boots a real server and daemon in one process, the all-in-one shape,
 * with the secrets set before boot, and has each spawned session write its own
 * environ to a file. The server still consumes the seed: the variable stays
 * set in this process for the whole test, so only the spawn boundary can keep
 * it off the child.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'
import { afterAll, describe, expect, it } from 'vitest'
import { startDaemon } from '../../apps/daemon/src/daemon'
import { startServer } from '../../apps/server/src/test-support/enrolled-server'
import { applyHarnessEnv, reapHarnessSessions } from './harness-env'

const ISOLATION_PORT = 9929
reapHarnessSessions(ISOLATION_PORT)
applyHarnessEnv(ISOLATION_PORT)
afterAll(() => reapHarnessSessions(ISOLATION_PORT))

const PASSWORD = 'first-admin-seed-6344'
const CLOUD_TOKEN = 'cloud-internal-token-6344'

/** Each session writes its whole environ here, keyed by its session id. */
const dumpDir = mkdtempSync(join(tmpdir(), 'podium-env-dump-'))
afterAll(() => rmSync(dumpDir, { recursive: true, force: true }))
/** Claude's hook settings also land as `<sessionId>.json`: keep them apart. */
const hooksDir = join(dumpDir, 'hooks')
mkdirSync(hooksDir)
const FIXTURE = join(dumpDir, 'dump-env.mjs')
writeFileSync(
  FIXTURE,
  [
    "import { writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(dumpDir)} + '/' + process.env.PODIUM_SESSION_ID + '.json', JSON.stringify(Object.fromEntries(Object.entries(process.env))))`,
    'setInterval(() => {}, 1000)',
  ].join('\n'),
)

async function waitFor(
  pred: () => boolean | Promise<boolean>,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const start = Date.now()
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor: timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

describe('e2e: server-only secrets never reach a session', () => {
  it('a server started with PODIUM_PASSWORD spawns sessions without it', async () => {
    const saved = {
      PODIUM_PASSWORD: process.env.PODIUM_PASSWORD,
      PODIUM_CLOUD_INTERNAL_TOKEN: process.env.PODIUM_CLOUD_INTERNAL_TOKEN,
    }
    process.env.PODIUM_PASSWORD = PASSWORD
    process.env.PODIUM_CLOUD_INTERNAL_TOKEN = CLOUD_TOKEN
    const srv = await startServer()
    const machineId = readOrCreateLocalMachineId()
    // The transport fixture enrolls the host as a server only; agents need it
    // assigned to run them too.
    await srv.registry.modules.machines.changeAssignment(
      asMachineId(machineId),
      { server: true, agentExecution: true },
      'session-env-secrets',
    )
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${srv.port}`,
      machineToken: srv.machineToken,
      machineId,
      identityDir: dumpDir,
      launch: () => ({ cmd: process.execPath, args: [FIXTURE], cwd: dumpDir }),
      // A durable process is required for every spawn (POD-4617).
      backend: 'host',
      discovery: { background: false, cachePath: join(dumpDir, 'discovery.db'), homeDir: dumpDir },
      metrics: { background: false },
      hooks: { port: 0, settingsDir: hooksDir },
      agentRelay: { port: 0 },
    })
    const sessions = srv.registry.modules.sessions
    try {
      await waitFor(
        async () =>
          (await srv.registry.modules.machines.listMachines()).find((m) => m.id === machineId)
            ?.online === true,
        15_000,
        'machine online',
      )
      // The seed is live for the whole run: the server consumed it at boot and
      // the shared process environment still holds it.
      expect(process.env.PODIUM_PASSWORD).toBe(PASSWORD)
      for (const agentKind of ['claude-code', 'shell'] as const) {
        const { sessionId } = await sessions.createSession({ agentKind, cwd: dumpDir })
        const file = join(dumpDir, `${sessionId}.json`)
        await waitFor(
          () => {
            const refused = sessions.sessions.get(sessionId as never)?.spawnFailure
            if (refused) throw new Error(`${agentKind} spawn refused: ${refused}`)
            return existsSync(file)
          },
          20_000,
          `${agentKind} session to write its environ`,
        )
        let environ: Record<string, string> | undefined
        // The fixture writes the file in one call; a partial read retries.
        await waitFor(
          () => {
            try {
              environ = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
              return true
            } catch {
              return false
            }
          },
          5_000,
          `${agentKind} environ to parse`,
        )
        // The dump came out of Podium's spawn path for this session.
        expect(
          environ?.PODIUM_SESSION_ID,
          `${agentKind} environ keys: ${Object.keys(environ ?? {}).join(',')}`,
        ).toBe(sessionId)
        expect(environ, agentKind).not.toHaveProperty('PODIUM_PASSWORD')
        expect(environ, agentKind).not.toHaveProperty('PODIUM_CLOUD_INTERNAL_TOKEN')
        expect(JSON.stringify(environ), agentKind).not.toContain(PASSWORD)
      }
    } finally {
      await daemon.close({ reapSessions: true })
      await srv.close()
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }, 90_000)
})
