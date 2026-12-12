/** Shared by ordinary file deletion and the deleted workspace's blob purge. */
export function blobDeleteDelayDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PODIUM_BLOB_DELETE_DELAY_DAYS
  if (raw === undefined || raw === '') return 0
  const days = Number(raw)
  if (!Number.isSafeInteger(days) || days < 0 || !Number.isSafeInteger(days * 86_400_000)) {
    throw new Error('PODIUM_BLOB_DELETE_DELAY_DAYS must be a non-negative integer')
  }
  return days
}
