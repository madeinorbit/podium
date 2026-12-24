/**
 * WHOSE WORKSPACES MAY OPEN OFFLINE ON PODIUM CLOUD (POD-9211).
 *
 * One browser keeps a replica for each workspace it opened, and one cookie
 * signs the person in to all of them. Signing out in one workspace erases that
 * workspace's replica only, and the account page's sign-out erases none, so a
 * replica is no proof that its person is still signed in here. Offline nobody
 * can be asked, so this record answers: the replicas opened since the last
 * sign-out. Every sign-out this browser sees empties it, and a workspace opened
 * online again is added again. No replica is erased, since one may hold changes
 * that were never sent.
 *
 * The account page empties the same key (podium-cloud apps/app/src/account/api.ts).
 */
export const HOSTED_SIGN_IN_KEY = 'podium.mobile.signed-in-workspaces.v1'

export function parseSignedInReplicas(saved: string | null): readonly string[] {
  try {
    const replicas: unknown = JSON.parse(saved ?? '[]')
    return Array.isArray(replicas) ? replicas.filter((key) => typeof key === 'string') : []
  } catch {
    return []
  }
}

/** The server named this member of this workspace: its replica may open offline. */
export function rememberSignedInReplica(principal: string): void {
  try {
    const saved = parseSignedInReplicas(window.localStorage.getItem(HOSTED_SIGN_IN_KEY))
    if (!saved.includes(principal))
      window.localStorage.setItem(HOSTED_SIGN_IN_KEY, JSON.stringify([...saved, principal]))
  } catch {
    // Without storage this workspace needs the network to open.
  }
}

/** Nobody is signed in on this browser any more. */
export function forgetSignedInReplicas(): void {
  try {
    window.localStorage.removeItem(HOSTED_SIGN_IN_KEY)
  } catch {
    // No storage, no replica to open either.
  }
}
