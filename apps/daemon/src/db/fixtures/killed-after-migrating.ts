/**
 * A daemon that dies in the one window the update receipt has to survive (POD-9188): its
 * migrations are committed and nothing has been written about them since.
 */
import { acquireStateRootLock } from '@podium/runtime/instance-guard'
import { openDaemonDatabaseAtStart } from '..'

const [dir, stateDir, instanceUuid] = process.argv.slice(2)
if (!dir || !stateDir || !instanceUuid) {
  throw new Error('usage: killed-after-migrating <db dir> <state dir> <instance uuid>')
}

openDaemonDatabaseAtStart({
  dir,
  guard: acquireStateRootLock({ stateDir, instanceUuid }),
  onMigrated: () => process.kill(process.pid, 'SIGKILL'),
})
