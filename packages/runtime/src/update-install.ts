import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { createLogger } from '@podium/logger'
import { fsyncPath } from './fsync'
import { rescueOpencodeStores } from './opencode-store-rescue'

const log = createLogger('runtime:update-install')

/** Hard deadlock bound for extracting a downloaded headless bundle. */
export const BUNDLE_EXTRACT_TIMEOUT_MS = 2 * 60_000

export function oldBundlePath(installDir: string): string {
  return `${installDir}.old`
}

export function oldBundlePresent(installDir: string): boolean {
  return existsSync(oldBundlePath(installDir))
}

/**
 * Drop the retained `.old` sibling once the new parent has declared healthy
 * (spec §8 disposition 4). No-op when absent. It stays while OpenCode
 * conversations in it cannot be moved out.
 */
export function pruneOldBundle(installDir: string): void {
  try {
    rescueOpencodeStores(installDir)
  } catch (err) {
    log.error('keeping the previous bundle: its OpenCode conversations could not be moved out', {
      installDir,
      err,
    })
    return
  }
  rmSync(oldBundlePath(installDir), { recursive: true, force: true })
}

/**
 * Restore the retained `.old` bundle over the current install (parent rollback).
 * Throws when `.old` is missing so callers can report WHY via rollbackDecision.
 */
export function restoreOldBundle(installDir: string): void {
  const backup = oldBundlePath(installDir)
  if (!existsSync(backup)) {
    throw new Error(`rollback failed: no .old bundle at ${backup}`)
  }
  let rescued = true
  try {
    rescueOpencodeStores(installDir)
  } catch (err) {
    // The machine needs its working version back whatever happens to these.
    rescued = false
    log.error('OpenCode conversations could not be moved out of the failed bundle', { err })
  }
  const failed = `${installDir}.failed`
  rmSync(failed, { recursive: true, force: true })
  if (existsSync(installDir)) renameSync(installDir, failed)
  try {
    renameSync(backup, installDir)
  } catch (error) {
    if (existsSync(failed)) renameSync(failed, installDir)
    throw error
  }
  if (rescued) rmSync(failed, { recursive: true, force: true })
}

export interface SwapHeadlessBundleOptions {
  /**
   * When true (default), leave `<installDir>.old` in place for parent rollback.
   * Pass false only for callers that still own their own prune timing (none
   * remain after parent cutover; kept as an explicit opt-out for tests).
   */
  retainOld?: boolean
}

/**
 * Activate an already prepared complete payload. The caller owns authorization,
 * validation and installation usage; both feed updates and the cold-start bundle
 * source use this same rename/restore/predecessor boundary. Never roll back here
 * after the new payload has started: migrations belong to normal server startup.
 */
export function activatePreparedBundle(replacement: string, installDir: string): void {
  const backup = oldBundlePath(installDir)
  rescueOpencodeStores(installDir)
  if (existsSync(installDir)) {
    rmSync(backup, { recursive: true, force: true })
    renameSync(installDir, backup)
  }
  try {
    fsyncPath(dirname(installDir))
    renameSync(replacement, installDir)
  } catch (error) {
    if (!existsSync(installDir) && existsSync(backup)) {
      renameSync(backup, installDir)
      fsyncPath(dirname(installDir))
    }
    throw error
  }
  fsyncPath(dirname(installDir))
}

/**
 * Atomically replace an installed headless bundle with already-verified bytes.
 *
 * Shared by daemon grants and a server-only coordinator: both own the same
 * install shape and must have exactly the same staging, rollback, and timeout
 * behavior. The previous install is retained as `<dir>.old` until
 * {@link pruneOldBundle} runs after the new parent declares healthy.
 */
export async function swapHeadlessBundle(
  bytes: Uint8Array,
  installDir: string,
  options: SwapHeadlessBundleOptions = {},
): Promise<void> {
  const retainOld = options.retainOld !== false
  const stagingRoot = mkdtempSync(join(dirname(installDir), '.podium-grant-'))
  try {
    const tarball = join(stagingRoot, 'bundle.tar.gz')
    writeFileSync(tarball, bytes)
    const staged = join(stagingRoot, 'staged')
    mkdirSync(staged)
    await promisify(execFile)('tar', ['-xzf', tarball, '-C', staged], {
      timeout: BUNDLE_EXTRACT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      env: { ...process.env },
    })
    const replacement = join(staged, 'headless')
    if (!existsSync(replacement)) throw new Error('tarball did not contain a headless/ dir')

    activatePreparedBundle(replacement, installDir)
    if (!retainOld) pruneOldBundle(installDir)
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true })
  }
}
