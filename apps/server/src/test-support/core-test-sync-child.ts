/**
 * A core-process test's Sync child (POD-7767): the production entry, as `scripts/cli.ts` answers
 * `PODIUM_SYNC_CHILD`, in the same mode as the test cluster's parent process.
 */
import { addSink, createConsoleSink } from '@podium/logger'
import { runSyncChildIfRequested } from '../sync-child'

addSink(createConsoleSink({ minLevel: 'info' }))
if (
  !(await runSyncChildIfRequested(process.env, {
    mode: process.env.PODIUM_CORE_TEST_SELF_HOSTED === '1' ? 'self-hosted' : 'hosted',
  }))
) {
  throw new Error('the test Sync child was started without PODIUM_SYNC_CHILD')
}
