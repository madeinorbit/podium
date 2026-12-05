/**
 * THE BINDING OF THE SERVER'S TWO TABLES TO THE SYNC ADAPTER'S PORT (POD-3249).
 *
 * `SyncRepository` reads `queued_messages` and `upstream_outbox` but does not own
 * them, and `@podium/sync` may not import `apps/server`. It therefore takes them
 * as constructor arguments; this is the one place that pairing is written down,
 * so the six-odd construction sites do not each restate it and drift.
 *
 * The annotation is load-bearing: if a column the adapter reads is renamed or
 * dropped in `./schema.ts`, this assignment stops compiling here rather than
 * failing at runtime in the session inbox.
 */

import { QUEUED_MESSAGE_MAX_AGE_MS } from '@podium/protocol'
import type { SyncServerTables } from '@podium/sync'
import { sql } from 'drizzle-orm'
import { storeTables } from '../store/executor/sync-drizzle'
import { jobDeadlineNeeded } from '../store/job-deadline'
import { captureWrite } from '../sync/capture-pg'
import { queuedMessages, upstreamOutbox } from './schema'

/** The adapter's inbox writes take the server's capture wrapper the same way (POD-6989). */
export const syncServerTables: SyncServerTables = {
  queuedMessages,
  upstreamOutbox,
  captureWrite: (write) => captureWrite(write),
  queueDeadlineNeeded: (db) =>
    jobDeadlineNeeded(
      db,
      storeTables(db),
      'housekeeping.queued-messages-expiry',
      sql`${sql.placeholder('sessionId')}`,
      sql`CAST(${sql.placeholder('queuedAt')} AS bigint) + ${QUEUED_MESSAGE_MAX_AGE_MS}`,
    ),
}
