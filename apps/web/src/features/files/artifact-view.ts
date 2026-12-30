import { useHttpOrigin } from '@podium/client-core/react'
import type { FileScope } from '@podium/client-core/values'
import { RequestAnswer } from '@podium/client-graph/request-answer'
import { useEffect, useMemo } from 'react'
import { workspaceFetch } from '@/lib/workspace-request'
import { rawFileUrl } from './open-in-browser'

/**
 * The address an artifact is opened at (POD-9493): `/files/view/workspace/<workspace>/<token>/<path>`.
 *
 * The file's own `/files/artifact` address needs the signed-in cookie, which neither the
 * viewer's sandboxed frame nor another browser sends. This one carries its credential in the
 * path, so the page, everything it loads by a relative address, and a browser that never signed
 * in to Podium all open it. It is good for at least twelve hours.
 */
export async function fetchArtifactViewUrl(
  httpOrigin: string,
  rawUrl: string,
  fetcher: typeof fetch = workspaceFetch,
): Promise<string> {
  const response = await fetcher(`${rawUrl}?view=link`, { credentials: 'include' })
  if (!response.ok) throw new Error(`The artifact could not be opened (${response.status}).`)
  const { path } = (await response.json()) as { path: string }
  return `${httpOrigin.replace(/\/+$/, '')}${path}`
}

/** The view address of an artifact's file, asked for once per opening; idle for other files. */
export function useArtifactView(
  scope: FileScope,
  path: string,
): RequestAnswer<string> & { retry: () => void } {
  const httpOrigin = useHttpOrigin()
  const origin = httpOrigin || (typeof window === 'undefined' ? '' : window.location.origin)
  const rawUrl = scope.kind === 'artifact' ? rawFileUrl({ httpOrigin: origin, scope, path }) : null
  const request = useMemo(() => {
    const answer = new RequestAnswer<string>()
    const retry = (): void => {
      if (rawUrl) void answer.load(() => fetchArtifactViewUrl(origin, rawUrl))
    }
    return Object.assign(answer, { retry })
  }, [origin, rawUrl])
  useEffect(() => {
    request.retry()
    return () => request.close()
  }, [request])
  return request
}
