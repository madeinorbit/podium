/**
 * THE SIGNED-URL INVARIANT (POD-8495, POD-7368 Q5). A deleted workspace's files are deleted
 * `PODIUM_BLOB_DELETE_DELAY_DAYS` after its purge (`workspace.purge-blobs`), and the purge comes
 * after the suspension that stops every new signed URL of the workspace. For the file job's last
 * listing to come no earlier than the longest signed-URL lifetime after that suspension, so that
 * an upload through a URL issued before it cannot land after the listing, the delay must be at
 * least that lifetime. The server refuses to start otherwise.
 *
 * `PODIUM_SIGNED_URL_MAX_SECONDS` is the longest lifetime of a signed file URL the deployment
 * issues, in seconds; 0 (the default) while it issues none. Tests set both to 0.
 */
import { blobDeleteDelayDays } from './blob-delete-delay'

const DAY_SECONDS = 86_400

/** The longest signed file URL lifetime, in seconds. */
export function signedUrlMaxSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PODIUM_SIGNED_URL_MAX_SECONDS
  if (raw === undefined || raw === '') return 0
  const seconds = Number(raw)
  if (!Number.isSafeInteger(seconds) || seconds < 0) {
    throw new Error('PODIUM_SIGNED_URL_MAX_SECONDS must be a non-negative integer')
  }
  return seconds
}

/** Refuse a file delete delay shorter than the longest signed-URL lifetime. */
export function assertFileDelayCoversSignedUrls(env: NodeJS.ProcessEnv = process.env): void {
  const delaySeconds = blobDeleteDelayDays(env) * DAY_SECONDS
  const lifetime = signedUrlMaxSeconds(env)
  if (delaySeconds < lifetime) {
    throw new Error(
      `PODIUM_BLOB_DELETE_DELAY_DAYS (${delaySeconds} s) is shorter than the longest signed URL ` +
        `lifetime PODIUM_SIGNED_URL_MAX_SECONDS (${lifetime} s): an upload through a URL issued ` +
        "before a workspace's deletion could land after its files were deleted",
    )
  }
}
