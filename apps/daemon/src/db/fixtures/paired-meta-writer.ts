/**
 * The kill test's writer (POD-7685). Opens the daemon database under its own instance guard and
 * rewrites two `daemon_meta` keys that must always agree, in one transaction each, as fast as
 * it can, until the test kills it with SIGKILL. Prints `writing` after its first commit.
 */
import { acquireStateRootLock } from '@podium/runtime/instance-guard'
import { openDaemonDatabase, readDaemonMeta, writeDaemonMeta } from '..'

const [dir, stateDir, instanceUuid] = process.argv.slice(2)
if (!dir || !stateDir || !instanceUuid) {
  throw new Error('usage: paired-meta-writer <db dir> <state dir> <instance uuid>')
}

// A killed predecessor left its guard record behind; a dead holder is displaced.
const guard = acquireStateRootLock({ stateDir, instanceUuid })
const db = openDaemonDatabase({ dir, guard })
// Values are `<n>:<padding>`; carry on from the last committed pair.
let n = Number((readDaemonMeta(db, 'pair_a') ?? '0').split(':')[0])
let announced = false
for (;;) {
  n += 1
  const value = `${n}:${'x'.repeat(n % 4096)}`
  db.transaction(() => {
    writeDaemonMeta(db, 'pair_a', value)
    writeDaemonMeta(db, 'pair_b', value)
  })
  if (!announced) {
    announced = true
    process.stdout.write('writing\n')
  }
}
