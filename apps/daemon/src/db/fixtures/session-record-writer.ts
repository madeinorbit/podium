/**
 * The session record kill test's writer (POD-7709). Opens the daemon database under its own
 * instance guard and rewrites one engine binding record through `createEngineJournal`, the way
 * the turn-open path does, as fast as it can, until the test kills it with SIGKILL. Each record
 * carries its own check (`n` and a padding of `n % 8192` characters), so a torn record shows.
 * Prints `writing` after its first write.
 */
import type { SessionId } from '@podium/model'
import { acquireStateRootLock } from '@podium/runtime/instance-guard'
import { createEngineJournal } from '../../session/journal'
import { openDaemonDatabase, openSessionRecordStore } from '..'

const [dir, stateDir, instanceUuid] = process.argv.slice(2)
if (!dir || !stateDir || !instanceUuid) {
  throw new Error('usage: session-record-writer <db dir> <state dir> <instance uuid>')
}

const SESSION = 'kill-test-session' as SessionId
// A killed predecessor left its guard record behind; a dead holder is displaced.
const guard = acquireStateRootLock({ stateDir, instanceUuid })
const db = openDaemonDatabase({ dir, guard })
const journal = createEngineJournal<{ sessionId: SessionId; n: number; pad: string }>({
  namespace: 'codex-app-servers',
  records: openSessionRecordStore(db),
})
// Carry on from the last stored record.
let n = journal.read(SESSION)?.n ?? 0
let announced = false
for (;;) {
  n += 1
  journal.write({ sessionId: SESSION, n, pad: 'x'.repeat(n % 8192) })
  if (!announced) {
    announced = true
    process.stdout.write('writing\n')
  }
}
