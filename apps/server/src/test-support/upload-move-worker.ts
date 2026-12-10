import type { BlobStorage } from '@podium/blob-store'
import { recordWritingStores } from '../ledger-composition'
import { bindFileJobStorage } from '../modules/files/job-storage'
import { defineUploadMoveJob } from '../modules/files/upload-move-job'
import { createJobKinds } from '../modules/jobs/kinds'
import { JobRunner } from '../modules/jobs/runner'
import type { SessionStore } from '../store'

/** A real worker for upload service tests; requests never substitute their own file mover. */
export async function uploadMoveTestWorker(store: SessionStore, files: BlobStorage, start = true) {
  bindFileJobStorage(store.database, files, { runWriter: async (run) => await run() })
  await recordWritingStores(store.database, {
    now: Date.now,
    effectExecutors: { get: () => undefined },
  }).store(store.workspaceId)
  const kinds = createJobKinds()
  defineUploadMoveJob(kinds)
  const runner = new JobRunner({
    database: store.database,
    kinds,
    lane: 'worker',
    holder: 'upload-test-worker',
  })
  if (start) runner.start()
  return runner
}
