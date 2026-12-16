/**
 * Pure wake-up poll policy shared by store composition and hot-path followers.
 * Keeping it outside the store lets hot paths read the configured poll period
 * without importing a repository module.
 */
export const DEFAULT_WAKE_UP_POLL_MS = 5_000
export const WAKE_UP_POLL_MS_ENV = 'PODIUM_WAKE_UP_POLL_MS'

/** The poll period from the environment, or the default. Refuses a value that is not one. */
export function wakeUpPollMsFromEnvironment(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[WAKE_UP_POLL_MS_ENV]?.trim()
  if (!raw) return DEFAULT_WAKE_UP_POLL_MS
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${WAKE_UP_POLL_MS_ENV} must be a whole number of milliseconds, got '${raw}'`)
  }
  return value
}
