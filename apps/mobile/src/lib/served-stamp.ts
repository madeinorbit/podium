/**
 * Which phone build is being served now, from the stamp file beside it. Apart
 * from `served-build.ts` because the service worker's registration asks too.
 */
import { appVersion } from './logging'

/** The stamp file the built dist carries, as far as this comparison cares. */
export interface ServedBuild {
  appVersion?: string
}

/** Where the served phone dist keeps its stamp, on the origin that served us. */
export const SERVED_BUILD_STAMP_URL = '/mobile/podium-build.json'

/**
 * The version an unstamped build honestly reports. It means "I do not know what
 * I am", which can never be the basis for telling someone their page is old.
 */
const UNSTAMPED = 'dev'

export function servesNewerBuild(pageVersion: string, served: ServedBuild | undefined): boolean {
  if (!served?.appVersion) return false
  if (!pageVersion || pageVersion === UNSTAMPED) return false
  return served.appVersion !== pageVersion
}

/**
 * Read the served dist's stamp. `no-store` because the whole question is what
 * the server has RIGHT NOW; a cached answer would be the old build agreeing
 * with itself. Any failure is silence — an unreachable stamp is not evidence of
 * a new build, and a phone with no signal must not sprout a banner.
 */
export async function readServedBuild(
  fetchImpl: typeof fetch | undefined = typeof fetch === 'undefined' ? undefined : fetch,
  url: string = SERVED_BUILD_STAMP_URL,
): Promise<ServedBuild | undefined> {
  if (!fetchImpl) return undefined
  try {
    const response = await fetchImpl(url, { cache: 'no-store' })
    if (!response.ok) return undefined
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return undefined
    const version = (body as { appVersion?: unknown }).appVersion
    return typeof version === 'string' ? { appVersion: version } : {}
  } catch {
    return undefined
  }
}

/** This page is the build being served now, so a newer worker holds nothing it lacks. */
export async function runsServedBuild(): Promise<boolean> {
  const page = appVersion()
  return page !== UNSTAMPED && (await readServedBuild())?.appVersion === page
}
