// LEGACY(remove-after: 2027-03): takes the per-session record files of daemons before POD-7709 into the session_records table; removing it drops the engine adopt, the credential marker and the recorded posture of a session that ran across that update.
/**
 * THE OLD SESSION RECORD FILES (POD-7709).
 *
 * Before POD-7709 each session record was a file `<state folder>/<namespace>/<session id>.json`
 * (the session id URI-encoded), written in place by `createEngineJournal`. At the first start
 * after the update, {@link importLegacySessionRecordFiles}:
 *
 * 1. reads every such file of the namespaces below; one that cannot be read or parsed as a JSON
 *    object is skipped and counted, never fatal (it was already unreadable to the old daemon);
 * 2. stores every readable record in one transaction whose commit waits for the disk; a record
 *    already in the table is replaced, so a file an older daemon wrote after a downgrade wins;
 * 3. only then removes the files it took in and the ones it skipped, then each emptied folder.
 *
 * A failure in step 2 (a full disk) is logged and leaves every file in place for the next start.
 * A second start finds no files and takes in nothing.
 */
import { readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createLogger } from '@podium/logger'
import type { SessionRecordInput, SessionRecordStore } from '../db'

const log = createLogger('daemon:session-records')

/**
 * Every namespace that ever wrote a record file: the engine families' `journalNamespace`
 * (packages/harness/src/driver/families/<family>/engine-facts.ts), the credential markers
 * (`host-runtime.ts`) and the postures (`session-posture-store.ts`). Fixed on purpose: these are
 * the folders the daemons before POD-7709 wrote, whatever later code names its namespaces.
 */
export const LEGACY_RECORD_NAMESPACES: readonly string[] = [
  'claude-engines',
  'opencode-servers',
  'opencode2-servers',
  'codex-app-servers',
  'grok-acp-servers',
  'session-access',
  'session-posture',
]

export interface LegacyRecordImport {
  /** Records taken into the table. */
  readonly imported: number
  /** Files that could not be read or parsed, removed without being taken in. */
  readonly skipped: number
}

export function importLegacySessionRecordFiles(
  records: SessionRecordStore,
  stateDir: string,
  namespaces: readonly string[] = LEGACY_RECORD_NAMESPACES,
): LegacyRecordImport {
  const taken: SessionRecordInput[] = []
  const takenFiles: string[] = []
  const skippedFiles: string[] = []
  const folders: string[] = []
  for (const namespace of namespaces) {
    const folder = join(stateDir, namespace)
    let names: string[]
    try {
      names = readdirSync(folder)
    } catch {
      continue // no folder: nothing was ever written in this namespace
    }
    folders.push(folder)
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const file = join(folder, name)
      const record = readRecordFile(file, name)
      if (!record) {
        skippedFiles.push(file)
        continue
      }
      taken.push({ namespace, sessionId: record.sessionId, body: record.body })
      takenFiles.push(file)
    }
  }
  if (taken.length === 0 && skippedFiles.length === 0) {
    removeEmptyFolders(folders)
    return { imported: 0, skipped: 0 }
  }
  try {
    records.writeAll(taken)
  } catch (err) {
    log.error('could not take the old session record files into the daemon database', {
      err,
      files: taken.length,
    })
    return { imported: 0, skipped: skippedFiles.length }
  }
  for (const file of [...takenFiles, ...skippedFiles]) {
    try {
      rmSync(file, { force: true })
    } catch (err) {
      log.warn('could not remove an old session record file', { err, file })
    }
  }
  removeEmptyFolders(folders)
  log.info('took the old session record files into the daemon database', {
    imported: taken.length,
    skipped: skippedFiles.length,
    ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
  })
  return { imported: taken.length, skipped: skippedFiles.length }
}

function readRecordFile(
  file: string,
  name: string,
): { sessionId: string; body: string } | undefined {
  let sessionId: string
  try {
    sessionId = decodeURIComponent(name.slice(0, -'.json'.length))
  } catch {
    return undefined
  }
  if (sessionId === '') return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return { sessionId, body: JSON.stringify(parsed) }
  } catch {
    return undefined
  }
}

function removeEmptyFolders(folders: readonly string[]): void {
  for (const folder of folders) {
    try {
      rmdirSync(folder) // refuses a folder that still holds something
    } catch {
      // A file left behind (one that could not be removed, or not a record): keep the folder.
    }
  }
}
