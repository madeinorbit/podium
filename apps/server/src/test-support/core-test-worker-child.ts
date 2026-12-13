/**
 * A core-process test's background worker child (POD-7291): the production entry, with the
 * tests' job kinds defined first, as `scripts/cli.ts` answers `PODIUM_BACKGROUND_WORKER`.
 */
import { join } from 'node:path'
import { addSink, createConsoleSink } from '@podium/logger'
import { createFileSink } from '@podium/logger/node'
import { logDir } from '@podium/runtime/run-registry'
import { runBackgroundWorkerChildIfRequested } from '../background-worker'
import { defineCoreTestJobKinds } from './core-test-job-kinds'
import { defineCoreTestQueryKinds } from './core-test-machine-queries'
import { CORE_TEST_LOG_RECORDS_ENV, CORE_TEST_WORKER_RECORDS_FILE } from './core-test-on-demand'

addSink(createConsoleSink({ minLevel: 'info' }))
// Its records as NDJSON, for a test that asks whose workspace each names (POD-8104).
if (process.env[CORE_TEST_LOG_RECORDS_ENV] === '1')
  addSink(createFileSink({ path: join(logDir(), CORE_TEST_WORKER_RECORDS_FILE), minLevel: 'info' }))
defineCoreTestJobKinds()
defineCoreTestQueryKinds()
if (!(await runBackgroundWorkerChildIfRequested())) {
  throw new Error('the test worker child was started without PODIUM_BACKGROUND_WORKER')
}
