/**
 * WHICH WORKSPACE A HOSTED PHONE ADDRESS MEANS, WITH AND WITHOUT A NETWORK (POD-9211).
 *
 * The phone's screens need `?workspaceId=`. Online, `HostedWorkspaceEntry` asks
 * the account's directory what `/mobile?workspace=<name>` or a bare `/mobile`
 * means and opens the page again with the id. Offline nobody can be asked, so
 * the page goes by what this browser learned from the directory before.
 */
const NAMES_KEY = 'podium.mobile.workspace-names.v1'

type Names = Pick<Storage, 'getItem' | 'setItem'>

/** Keep Expo's /mobile base and the requested screen; never route it under /w/. */
export function mobileWorkspaceUrl(current: string, workspaceId: string): string {
  const url = new URL(current)
  url.searchParams.delete('workspace')
  url.searchParams.set('workspaceId', workspaceId)
  return url.href
}

function readNames(storage: Names): Record<string, unknown> {
  try {
    const names: unknown = JSON.parse(storage.getItem(NAMES_KEY) ?? '{}')
    return names && typeof names === 'object' && !Array.isArray(names)
      ? (names as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** The directory's own answer: this name was this workspace. */
export function rememberWorkspaceName(
  slug: string,
  workspaceId: string,
  storage: Names = window.localStorage,
): void {
  try {
    storage.setItem(NAMES_KEY, JSON.stringify({ ...readNames(storage), [slug]: workspaceId }))
  } catch {
    // Without storage the name needs the network, as it did the first time.
  }
}

export function rememberedWorkspaceId(
  slug: string,
  storage: Names = window.localStorage,
): string | undefined {
  const names = readNames(storage)
  const id = Object.hasOwn(names, slug) ? names[slug] : undefined
  return typeof id === 'string' ? id : undefined
}
