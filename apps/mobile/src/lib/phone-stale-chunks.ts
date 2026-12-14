import { createLogger } from '@podium/logger'
import { refreshPhoneBuild } from './phone-service-worker'

const KEY = 'podium.phone.chunk-recovery.v1'
const COOLDOWN_MS = 10 * 60_000
const log = createLogger('mobile:reload')
let attempted = false

/** Old Metro modules can outlive a deployment. One fresh shell, never a reload loop. */
export function recoverStalePhoneChunk(
  error: unknown,
  version: string,
  options: {
    storage?: Pick<Storage, 'getItem' | 'setItem'>
    now?: () => number
    refresh?: () => Promise<unknown>
  } = {},
): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (!/Requiring unknown module\s+["']?\d+/i.test(message)) return false
  if (attempted) return false
  attempted = true
  let storage = options.storage
  const now = (options.now ?? Date.now)()
  try {
    storage ??= window.sessionStorage
    // Refuse automatic recovery if it cannot be bounded across documents.
    const previous = Number(storage.getItem(KEY))
    if (previous > 0 && now - previous < COOLDOWN_MS) {
      log.error('stale module recovery suppressed after recent attempt', { version })
      return false
    }
    storage.setItem(KEY, String(now))
  } catch {
    log.warn('stale module recovery needs working session storage', { version })
    return false
  }
  log.warn('stale Metro module; taking a fresh phone build once', { version })
  void (options.refresh ?? (() => refreshPhoneBuild(undefined, 'stale-module-recovery')))().catch(
    (err) => {
      log.error('stale module recovery failed', { err })
    },
  )
  return true
}

export function resetStaleChunkRecoveryForTests(): void {
  attempted = false
}
