/**
 * POD-9215: which replicas this page may open without a network. The markers, the account an
 * address last opened and the sign-in record are written by their own producers.
 */
import { forgetSignedInReplicas, HOSTED_SIGN_IN_KEY } from '@podium/client-core/accounts'
import { preparePrincipalNamespace, replicaNamespaceKey } from '@podium/client-core/replica'
import { afterEach, describe, expect, it } from 'vitest'
import { heldReplicas, webAccounts } from './accounts'
import { KERNEL_SIDE_CACHE_PREFIX } from './kernelReplica'
import { hasSyncedReplica } from './replica-presence'
import { resolveReplicaPrincipal } from './use-kernel-replica'

const API = 'https://api.example'
const of = (syncBoundaryId: string, memberId: string) =>
  replicaNamespaceKey({ syncBoundaryId, memberId })
const TEAM = of('ws_team', 'mem_alice')
const HOME = of('ws_home', 'mem_alice')

/** What opening an address online leaves in this browser. */
async function open(address: string, principal: string): Promise<void> {
  history.replaceState(null, '', address)
  await webAccounts(API).recordPrincipal(principal)
  preparePrincipalNamespace({
    storage: localStorage,
    enumerateKeys: () => Object.keys(localStorage),
    basePrefix: KERNEL_SIDE_CACHE_PREFIX,
    principal,
  })
}
const offlineAt = (address: string) => {
  history.replaceState(null, '', address)
  return resolveReplicaPrincipal({
    httpOrigin: API,
    fetchStatus: async () => {
      throw new TypeError('offline')
    },
  })
}

afterEach(() => {
  localStorage.clear()
  history.replaceState(null, '', '/')
})

describe('Podium Cloud', () => {
  it('opens the workspace the address names, and no other', async () => {
    await open('/w/team/issues', TEAM)
    await expect(offlineAt('/w/team')).resolves.toBe(TEAM)
    // The one replica held here is another workspace's.
    await expect(offlineAt('/w/home/issues')).rejects.toThrow('no authenticated principal')
    expect(hasSyncedReplica(API)).toBe(false)
    // An address without a workspace names none.
    await expect(offlineAt('/issues')).rejects.toThrow('no authenticated principal')

    await open('/w/home', HOME)
    await expect(offlineAt('/w/home/workspace')).resolves.toBe(HOME)
    await expect(offlineAt('/w/team/workspace')).resolves.toBe(TEAM)
    expect(hasSyncedReplica(API)).toBe(true)
  })

  it('opens a workspace again under the id a move put in the address', async () => {
    await open('/w/team/issues?workspaceId=ws_team', TEAM)
    await expect(offlineAt('/w/team/issues?workspaceId=ws_team')).resolves.toBe(TEAM)
    await expect(offlineAt('/w/team/issues?workspaceId=ws_home')).rejects.toThrow()
  })

  it('opens nothing after a sign-out, until its person opens it online again', async () => {
    await open('/w/team', TEAM)
    await open('/w/home', HOME)
    // What the account page does (podium-cloud apps/app/src/account/api.ts).
    localStorage.removeItem(HOSTED_SIGN_IN_KEY)
    await expect(offlineAt('/w/team')).rejects.toThrow('no authenticated principal')
    await expect(offlineAt('/w/home')).rejects.toThrow('no authenticated principal')
    // The next person opens their own workspace: the first one's stay closed.
    await open('/w/other', of('ws_other', 'mem_bob'))
    await expect(offlineAt('/w/team')).rejects.toThrow('no authenticated principal')
    await expect(offlineAt('/w/other')).resolves.toBe(of('ws_other', 'mem_bob'))
    await open('/w/team', TEAM)
    await expect(offlineAt('/w/team')).resolves.toBe(TEAM)
    await expect(offlineAt('/w/home')).rejects.toThrow('no authenticated principal')
  })
})

describe('a self-hosted server', () => {
  const ALICE = of('installation-a', 'mem_alice')
  it('opens its one workspace at any address, with no sign-in record', async () => {
    await open('/', ALICE)
    expect(localStorage.getItem(HOSTED_SIGN_IN_KEY)).toBeNull()
    forgetSignedInReplicas()
    for (const address of ['/workspace', '/issues', '/session/s1'])
      await expect(offlineAt(address)).resolves.toBe(ALICE)
    expect(hasSyncedReplica(API)).toBe(true)
  })

  it('still refuses to choose between two people', async () => {
    await open('/', ALICE)
    // A second person's marker, kept from before their account metadata.
    preparePrincipalNamespace({
      storage: localStorage,
      enumerateKeys: () => Object.keys(localStorage),
      basePrefix: KERNEL_SIDE_CACHE_PREFIX,
      principal: of('installation-a', 'mem_bob'),
    })
    expect(heldReplicas(API)).toHaveLength(2)
    await expect(offlineAt('/issues')).rejects.toThrow('ambiguous')
  })
})
