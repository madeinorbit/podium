/**
 * Two workers of one Postgres-leg run get separate databases [POD-6980]: half 2 of the
 * pair, run beside `pg-test-isolation-1.test.ts`. See `test-support/pg-worker-isolation.ts`.
 */

import { describe, expect, it } from 'vitest'
import { testStoreEngine } from '../test-support/pg-test-database'
import {
  PARTNER_TIMEOUT_MS,
  pairCanRun,
  provePgWorkerIsolation,
} from '../test-support/pg-worker-isolation'

describe.skipIf(testStoreEngine() !== 'pg' || !pairCanRun())('postgres worker isolation', () => {
  it(
    'this worker sees only its own database, and the other worker only its own',
    async () => {
      await provePgWorkerIsolation('worker-2', 'worker-1')
    },
    PARTNER_TIMEOUT_MS * 2 + 10_000,
  )
})

it.runIf(testStoreEngine() !== 'pg')(
  'runs its Postgres database checks on the Postgres leg only',
  () => {
    expect(testStoreEngine()).toBe('sqlite')
  },
)
