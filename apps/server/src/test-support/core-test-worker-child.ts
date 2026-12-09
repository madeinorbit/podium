/**
 * A core-process test's background worker child (POD-7291): the production entry, with the
 * tests' job kinds defined first, as `scripts/cli.ts` answers `PODIUM_BACKGROUND_WORKER`.
 */
import { addSink, createConsoleSink } from '@podium/logger'
import './core-test-telegram-api'
import { runBackgroundWorkerChildIfRequested } from '../background-worker'
import { defineCoreTestJobKinds } from './core-test-job-kinds'
import { defineCoreTestQueryKinds } from './core-test-machine-queries'

addSink(createConsoleSink({ minLevel: 'info' }))
defineCoreTestJobKinds()
defineCoreTestQueryKinds()
if (!(await runBackgroundWorkerChildIfRequested())) {
  throw new Error('the test worker child was started without PODIUM_BACKGROUND_WORKER')
}
