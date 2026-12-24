/**
 * POD-7176 — whose data the phone holds when the server gave no answer. The
 * markers are written by the producer itself (`preparePrincipalNamespace`, what
 * a replica opening writes), into the storage the phone web reads them from.
 */
import {
  forgetSignedInReplicas,
  rememberSignedInReplica,
  type ServerProfile,
} from '@podium/client-core/accounts'
import {
  preparePrincipalNamespace,
  REPLICA_KEY_PREFIX,
  replicaNamespaceKey,
} from '@podium/client-core/replica'
import { afterEach, describe, expect, it, vi } from 'vitest'

// AsyncStorage's CommonJS entry loads Flow-typed React Native under vitest, so
// every mobile test stands it in. On the phone web it IS localStorage: read
// the markers the producer wrote there.
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => Object.keys(window.localStorage),
    multiGet: async (keys: readonly string[]) =>
      keys.map((key) => [key, window.localStorage.getItem(key)] as const),
  },
}))

import { forgetRefusedWorkspace, heldOfflineStatus } from './held-offline'

const ALICE = replicaNamespaceKey({ syncBoundaryId: 'installation-a', memberId: 'mem_alice' })
const BOB = replicaNamespaceKey({ syncBoundaryId: 'installation-a', memberId: 'mem_bob' })

function openReplicaFor(principal: string): void {
  preparePrincipalNamespace({
    storage: window.localStorage,
    enumerateKeys: () => Object.keys(window.localStorage),
    basePrefix: REPLICA_KEY_PREFIX,
    principal,
  })
}

const verifiedProfile: ServerProfile = {
  id: 'saved-server',
  name: 'Saved server',
  httpOrigin: 'https://podium.example',
  instanceId: 'instance-a',
  mode: 'protected',
  transport: 'trusted-https',
  userId: 'mem_alice',
  memberId: 'mem_alice',
  syncBoundaryId: 'installation-a',
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
}

afterEach(() => window.localStorage.clear())

describe('heldOfflineStatus', () => {
  it('web: names the one member whose replica this browser holds', async () => {
    openReplicaFor(ALICE)
    await expect(heldOfflineStatus(undefined, { platform: 'web' })).resolves.toMatchObject({
      authed: true,
      syncBoundaryId: 'installation-a',
      memberId: 'mem_alice',
      userId: 'mem_alice',
    })
  })

  it('web: nothing held, or two members held, opens nothing', async () => {
    await expect(heldOfflineStatus(undefined, { platform: 'web' })).resolves.toBeUndefined()
    openReplicaFor(ALICE)
    openReplicaFor(BOB)
    await expect(heldOfflineStatus(undefined, { platform: 'web' })).resolves.toBeUndefined()
  })

  // POD-9211: on Podium Cloud the sync boundary is the workspace's id, and one browser holds a
  // replica for each workspace it opened.
  it('web: an address that names a workspace opens that one, or none', async () => {
    const open = (syncBoundaryId: string, memberId: string) => {
      const principal = replicaNamespaceKey({ syncBoundaryId, memberId })
      openReplicaFor(principal)
      rememberSignedInReplica(principal)
    }
    open('ws_team', 'mem_alice')
    const held = (workspaceId: string) =>
      heldOfflineStatus(undefined, { platform: 'web', workspaceId })
    // The only replica here is another workspace's: never shown under this address.
    await expect(held('ws_home')).resolves.toBeUndefined()
    open('ws_home', 'mem_alice_home')
    await expect(held('ws_home')).resolves.toMatchObject({
      syncBoundaryId: 'ws_home',
      memberId: 'mem_alice_home',
    })
    await expect(held('ws_team')).resolves.toMatchObject({ syncBoundaryId: 'ws_team' })
    // Two people of one workspace on a shared browser still fail closed.
    open('ws_team', 'mem_bob')
    await expect(held('ws_team')).resolves.toBeUndefined()
    // A sign-out keeps the replicas, which may hold unsent changes, and none of them opens offline
    // until its person opened it online again; nor does the next account bring them back.
    forgetSignedInReplicas()
    await expect(held('ws_home')).resolves.toBeUndefined()
    open('ws_other', 'mem_carol')
    await expect(held('ws_home')).resolves.toBeUndefined()
    await expect(heldOfflineStatus(undefined, { platform: 'web' })).resolves.toMatchObject({
      memberId: 'mem_carol',
    })
  })

  it('web: a refusal at a held workspace closes them all; one at an unknown address, none', async () => {
    const principal = replicaNamespaceKey({ syncBoundaryId: 'ws_team', memberId: 'mem_alice' })
    openReplicaFor(principal)
    rememberSignedInReplica(principal)
    const held = () => heldOfflineStatus(undefined, { platform: 'web', workspaceId: 'ws_team' })
    await forgetRefusedWorkspace('ws_mistyped')
    await expect(held()).resolves.toMatchObject({ memberId: 'mem_alice' })
    await forgetRefusedWorkspace('ws_team')
    await expect(held()).resolves.toBeUndefined()
  })

  it('native: only a profile a verified connection completed may open offline', async () => {
    openReplicaFor(BOB) // markers never name the member on native: the profile does
    await expect(heldOfflineStatus(verifiedProfile, { platform: 'ios' })).resolves.toMatchObject({
      memberId: 'mem_alice',
    })
    await expect(
      heldOfflineStatus({ ...verifiedProfile, instanceId: undefined }, { platform: 'ios' }),
    ).resolves.toBeUndefined()
    await expect(
      heldOfflineStatus({ ...verifiedProfile, signedOut: true }, { platform: 'android' }),
    ).resolves.toBeUndefined()
  })
})
