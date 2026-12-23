import type { BlobStorage, PortableStateWriteFence } from '@podium/blob-store'
import type { SessionStore, StoreDatabase } from '../../store'
import { scheduleFileAudit } from './cleanup-refs'

interface FileJobDependencies {
  files: BlobStorage
  fence: PortableStateWriteFence
  /** Whether transcript mirroring is on: the workspace's raw copies are kept, audited and read. */
  auditTranscripts: boolean | ((store: SessionStore) => Promise<boolean>)
}

/** Live process dependencies only: no stored facts or workspace row cache. */
const storage = new WeakMap<StoreDatabase, FileJobDependencies>()

/** Both serving and worker compositions receive the very same backend and namespace. */
export function bindFileJobStorage(
  database: StoreDatabase,
  files: BlobStorage,
  fence: PortableStateWriteFence,
  auditTranscripts: FileJobDependencies['auditTranscripts'] = true,
): BlobStorage {
  storage.set(database, { files, fence, auditTranscripts })
  return {
    forWorkspace(workspace) {
      const source = files.forWorkspace(workspace)
      return {
        conditionalWrites: source.conditionalWrites,
        get: source.get.bind(source),
        head: source.head.bind(source),
        delete: source.delete.bind(source),
        list: source.list.bind(source),
        ...(source.abortUnfinishedUploads
          ? { abortUnfinishedUploads: source.abortUnfinishedUploads.bind(source) }
          : {}),
        put: async (key, body, options) => {
          await scheduleFileAudit(database, workspace)
          return await source.put(key, body, options)
        },
        copy: async (from, to, options) => {
          await scheduleFileAudit(database, workspace)
          return await source.copy(from, to, options)
        },
      }
    },
  }
}

/**
 * The workspace files of a composed process, or undefined in one composed without them (a test
 * store): the conversation item store reads pack files through it (POD-9058).
 */
export function boundFileStorage(database: StoreDatabase): BlobStorage | undefined {
  return storage.get(database)?.files
}

export function fileJobStorage(database: StoreDatabase): FileJobDependencies {
  const found = storage.get(database)
  if (!found) throw new Error('file cleanup requires its storage composition')
  return found
}

/** Whether the workspace keeps raw copies of its machines' transcripts (`transcriptLake`). */
export async function transcriptLakeOn(
  database: StoreDatabase,
  store: SessionStore,
): Promise<boolean> {
  const { auditTranscripts } = fileJobStorage(database)
  return typeof auditTranscripts === 'function' ? await auditTranscripts(store) : auditTranscripts
}

export function filePassFenced(error: unknown): boolean {
  return (
    error instanceof Error && /portable state is fenced for server transfer/.test(error.message)
  )
}
