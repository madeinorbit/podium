import type { BlobStorage } from '@podium/blob-store'
import { bindFileJobStorage } from '../modules/files/job-storage'
import { defineUploadMoveJob } from '../modules/files/upload-move-job'
import { createJobKinds } from '../modules/jobs/kinds'
import type { SessionStore } from '../store'
import { testRunner } from './jobs'
import { testRecordWritingStores } from './record-writing-stores'

/** A real worker for upload service tests; requests never substitute their own file mover. */
export async function uploadMoveTestWorker(store: SessionStore, files: BlobStorage, start = true) {
  bindFileJobStorage(store.database, files, { runWriter: async (run) => await run() })
  await testRecordWritingStores(store.database).store(store.workspaceId)
  const kinds = createJobKinds()
  defineUploadMoveJob(kinds)
  const runner = testRunner({
    database: store.database,
    kinds,
    lane: 'worker',
    holder: 'upload-test-worker',
  })
  if (start) runner.start()
  return runner
}
