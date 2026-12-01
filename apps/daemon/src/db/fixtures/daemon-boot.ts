/**
 * Boots the real daemon the way the entry points do (`bootProcess` around `startDaemon`), for
 * the start-up tests of the daemon database (POD-7685). The test sets PODIUM_STATE_DIR, HOME,
 * PODIUM_DAEMON_DB and the logging mode; argv[2] is the daemon's runtime directory. The server URL leads
 * nowhere: these tests are about what happens before the daemon dials.
 */
import { bootProcess } from '@podium/runtime/boot'
import { startDaemon } from '../../daemon'

const runtimeDir = process.argv[2]
if (!runtimeDir) throw new Error('runtime directory is required')

await bootProcess({
  name: 'daemon',
  watchdog: false,
  start: () =>
    startDaemon({
      serverUrl: 'ws://127.0.0.1:9',
      machineToken: 'test',
      hooks: { port: 0, settingsDir: runtimeDir },
      agentRelay: { port: 0 },
      backend: 'none',
      discovery: { background: false, cachePath: ':memory:' },
    }),
  readyMessage: () => 'daemon-up',
})
